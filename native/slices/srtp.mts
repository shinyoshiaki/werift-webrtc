// SRTP / SRTCP slice. This side keeps the state (ROC, SRTCP index, replay
// windows) and computes the IV of each packet; the host runs the cipher on the
// payload in place, so no payload is read back into this code. A packet is
// handled in steps: plan -> cipher (host) -> commit (received packets only).
// No exception may leave an export (scriptc aborts the process on one).

import type {
  SrtpAesProvider,
  SrtpKeyHandle,
} from "../../packages/rtp/src/srtp/cipher/provider.ts";
import {
  keyLength,
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  type SrtpProfile,
  saltLength,
} from "../../packages/rtp/src/srtp/const.ts";
import { SrtcpContext } from "../../packages/rtp/src/srtp/context/srtcp.ts";
import { SrtpContext } from "../../packages/rtp/src/srtp/context/srtp.ts";
import {
  SrtcpIndexOverflowError,
  SrtpReplayError,
  SrtpRolloverCounterOverflowError,
} from "../../packages/rtp/src/srtp/error.ts";
import {
  parseSrtpRtpHeader,
  srtpPaddingSize,
} from "../../packages/rtp/src/srtp/packet.ts";
import {
  encodeSrtpPlan,
  encodeSrtpSessionKeys,
  HostCryptoOperation,
  SrtpStatus,
} from "../generated/schema.mts";
import { errorMessage, setLastError } from "./library.mts";

/** Runs a crypto operation in the host; returns the length of its result, -1 on failure. */
declare function hostCrypto(
  operation: number,
  key: Uint8Array,
  input: Uint8Array,
): number;
/** Up to 6 bytes of the last result from `offset`, as a big-endian integer. */
declare function hostCryptoRead(offset: number): number;

/** AES for the key derivation only. The packet operations are the host's. */
class HostKeyDerivation implements SrtpAesProvider {
  importKey(): SrtpKeyHandle {
    throw new Error("packet keys are used by the host");
  }

  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer {
    const length = hostCrypto(HostCryptoOperation.aes128Ecb, key, block);
    if (length !== 16) throw new Error("the host could not derive the keys");
    const out = Buffer.alloc(16);
    out.writeUIntBE(hostCryptoRead(0), 0, 6);
    out.writeUIntBE(hostCryptoRead(6), 6, 6);
    out.writeUIntBE(hostCryptoRead(12), 12, 4);
    return out;
  }

  ctr(): Buffer {
    throw new Error("packets are encrypted by the host");
  }

  gcmSeal(): { ciphertext: Buffer; tag: Buffer } {
    throw new Error("packets are encrypted by the host");
  }

  gcmOpen(): Buffer | undefined {
    throw new Error("packets are decrypted by the host");
  }

  hmacSha1(): Buffer {
    throw new Error("packets are authenticated by the host");
  }
}

interface Session {
  localRtp: SrtpContext;
  localRtcp: SrtcpContext;
  remoteRtp: SrtpContext;
  remoteRtcp: SrtcpContext;
}

/**
 * Module state because the C ABI has no object handles: the host names a
 * session by number. The embedder enters an instance from one thread only.
 */
const sessions = new Map<number, Session>();
let nextSessionId = 1;

const NO_IV = Buffer.alloc(16);

function rejected(status: number): Buffer {
  return encodeSrtpPlan(status, false, 0, 0, 0, 0, NO_IV);
}

/**
 * `keyExhausted` (ROC or SRTCP index) comes from protecting only. A received packet that would need
 * an exhausted ROC is `failed`: it is not authenticated yet, so it must not
 * make the host rekey.
 */
function statusOf(error: unknown): number {
  if (error instanceof SrtpReplayError) return SrtpStatus.replayed;
  if (error instanceof SrtpRolloverCounterOverflowError) {
    return SrtpStatus.keyExhausted;
  }
  if (error instanceof SrtcpIndexOverflowError) return SrtpStatus.keyExhausted;
  return SrtpStatus.failed;
}

export function srtpNew(
  profile: number,
  localKey: Uint8Array,
  localSalt: Uint8Array,
  remoteKey: Uint8Array,
  remoteSalt: Uint8Array,
): number {
  try {
    let known: SrtpProfile;
    if (profile === ProtectionProfileAes128CmHmacSha1_80) {
      known = ProtectionProfileAes128CmHmacSha1_80;
    } else if (profile === ProtectionProfileAeadAes128Gcm) {
      known = ProtectionProfileAeadAes128Gcm;
    } else {
      throw new Error("unknown SRTP protection profile");
    }
    const aes = new HostKeyDerivation();
    const lk = Buffer.from(localKey);
    const ls = Buffer.from(localSalt);
    const rk = Buffer.from(remoteKey);
    const rs = Buffer.from(remoteSalt);
    const key = keyLength(known);
    const salt = saltLength(known);
    if (
      lk.length !== key ||
      rk.length !== key ||
      ls.length !== salt ||
      rs.length !== salt
    ) {
      throw new Error("invalid SRTP master key or salt length");
    }
    const session: Session = {
      localRtp: new SrtpContext(lk, ls, known, aes),
      localRtcp: new SrtcpContext(lk, ls, known, aes),
      remoteRtp: new SrtpContext(rk, rs, known, aes),
      remoteRtcp: new SrtcpContext(rk, rs, known, aes),
    };
    const id = nextSessionId++;
    sessions.set(id, session);
    setLastError("");
    return id;
  } catch (error) {
    setLastError(errorMessage(error));
    return 0;
  }
}

export function srtpFree(id: number): void {
  sessions.delete(id);
}

export function srtpSessionKeys(id: number, remote: boolean): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return Buffer.alloc(0);
  const context = remote ? session.remoteRtp : session.localRtp;
  return encodeSrtpSessionKeys(
    context.srtpSessionKey,
    context.srtpSessionAuthTag,
    context.srtcpSessionKey,
    context.srtcpSessionAuthTag,
  );
}

export function srtpPlanProtectRtp(id: number, packet: Uint8Array): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return rejected(SrtpStatus.unknownSession);
  try {
    const context = session.localRtp;
    const header = parseSrtpRtpHeader(Buffer.from(packet), 0);
    const ssrc = header.ssrc;
    const sequenceNumber = header.sequenceNumber;
    const roc = context.planRtpProtection(ssrc, sequenceNumber);
    return encodeSrtpPlan(
      SrtpStatus.ok,
      header.padding,
      header.payloadOffset,
      ssrc,
      roc,
      roc * 0x10000 + sequenceNumber,
      context.cipher.rtpIv(ssrc, sequenceNumber, roc),
    );
  } catch (error) {
    return rejected(statusOf(error));
  }
}

export function srtpPlanUnprotectRtp(
  id: number,
  packet: Uint8Array,
): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return rejected(SrtpStatus.unknownSession);
  try {
    const context = session.remoteRtp;
    const plan = context.planRtpUnprotection(Buffer.from(packet));
    const header = plan.header;
    const ssrc = header.ssrc;
    const roc = plan.rolloverCounter;
    return encodeSrtpPlan(
      SrtpStatus.ok,
      header.padding,
      header.payloadOffset,
      ssrc,
      roc,
      plan.index,
      context.cipher.rtpIv(ssrc, header.sequenceNumber, roc),
    );
  } catch (error) {
    return rejected(statusOf(error));
  }
}

export function srtpCommitUnprotectRtp(
  id: number,
  ssrc: number,
  index: number,
  padded: boolean,
  payloadLength: number,
  lastOctet: number,
): number {
  const session = sessions.get(id);
  if (session === undefined) return SrtpStatus.unknownSession;
  try {
    if (padded && srtpPaddingSize(payloadLength, lastOctet) === 0) {
      return SrtpStatus.failed;
    }
    session.remoteRtp.commitRtpUnprotection(ssrc, index);
    return SrtpStatus.ok;
  } catch (error) {
    return statusOf(error);
  }
}

export function srtpPlanProtectRtcp(
  id: number,
  packet: Uint8Array,
): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return rejected(SrtpStatus.unknownSession);
  try {
    if (packet.length < 8) return rejected(SrtpStatus.failed);
    const context = session.localRtcp;
    const ssrc = Buffer.from(packet).readUInt32BE(4);
    const index = context.planRtcpProtection(ssrc);
    const iv = context.cipher.rtcpIv(ssrc, index);
    return encodeSrtpPlan(SrtpStatus.ok, true, 8, ssrc, 0, index, iv);
  } catch (error) {
    return rejected(statusOf(error));
  }
}

export function srtpPlanUnprotectRtcp(
  id: number,
  packet: Uint8Array,
): Uint8Array {
  const session = sessions.get(id);
  if (session === undefined) return rejected(SrtpStatus.unknownSession);
  try {
    const context = session.remoteRtcp;
    const plan = context.planRtcpUnprotection(Buffer.from(packet));
    const iv = context.cipher.rtcpIv(plan.ssrc, plan.index);
    return encodeSrtpPlan(
      SrtpStatus.ok,
      plan.encrypted,
      8,
      plan.ssrc,
      0,
      plan.index,
      iv,
    );
  } catch (error) {
    return rejected(statusOf(error));
  }
}

export function srtpCommitUnprotectRtcp(
  id: number,
  ssrc: number,
  index: number,
): number {
  const session = sessions.get(id);
  if (session === undefined) return SrtpStatus.unknownSession;
  try {
    session.remoteRtcp.commitRtcpUnprotection(ssrc, index);
    return SrtpStatus.ok;
  } catch (error) {
    return statusOf(error);
  }
}
