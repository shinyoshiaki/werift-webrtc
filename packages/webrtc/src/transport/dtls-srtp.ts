import { debug } from "../imports/common";
import type { DtlsSocket } from "../imports/dtls";
import { SrtcpSession, type SrtpProfile, SrtpSession } from "../imports/rtp";
import {
  keyLength,
  type RtcpPacket,
  RtcpPacketConverter,
  RtpPacket,
  SrtpAuthenticationError,
  saltLength,
} from "../imports/rtpSansIo";

const log = debug("werift:packages/webrtc/src/transport/dtls-srtp.ts");
const rtcpLog = debug("werift-rtp:packages/rtp/src/rtcp/rtcp.ts");

/** Internal: SRTP master keys and salts of one transport. */
export interface SrtpKeyMaterial {
  profile: SrtpProfile;
  localKey: Buffer;
  localSalt: Buffer;
  remoteKey: Buffer;
  remoteSalt: Buffer;
}

function sessionsFromKeys({
  profile,
  localKey,
  localSalt,
  remoteKey,
  remoteSalt,
}: SrtpKeyMaterial) {
  const config = {
    keys: {
      localMasterKey: localKey,
      localMasterSalt: localSalt,
      remoteMasterKey: remoteKey,
      remoteMasterSalt: remoteSalt,
    },
    profile,
  };
  return { srtp: new SrtpSession(config), srtcp: new SrtcpSession(config) };
}

/** @internal Derive SRTP/SRTCP sessions from the negotiated DTLS-SRTP keys. */
export function createSrtpSessions(dtls: DtlsSocket) {
  const profile = dtls.srtp.srtpProfile;
  if (!profile) {
    throw new Error("need srtpProfile");
  }
  log("selected SRTP Profile", profile);

  return sessionsFromKeys({
    profile,
    ...dtls.extractSessionKeys(keyLength(profile), saltLength(profile)),
  });
}

/**
 * @internal SRTP / SRTCP keys of a DTLS association and the read / write
 * permissions they are used under. Keys alone never grant access: reading
 * needs peer (SDP fingerprint) authentication, writing needs it too unless
 * the WARP early-server policy allows 0.5-RTT output.
 */
export class SrtpAccess {
  private sessions?: { srtp: SrtpSession; srtcp: SrtcpSession };
  private readable = false;
  private writable = false;

  get keysInstalled(): boolean {
    return this.sessions !== undefined;
  }

  /** Decrypting and delivering inbound media is allowed. */
  get canRead(): boolean {
    return this.readable;
  }

  /** Encrypting and sending media is allowed. */
  get canWrite(): boolean {
    return this.writable;
  }

  /** Derive the sessions from `dtls` once; later calls return the same pair. */
  installKeys(dtls: DtlsSocket): { srtp: SrtpSession; srtcp: SrtcpSession } {
    this.sessions ??= createSrtpSessions(dtls);
    return this.sessions;
  }

  /**
   * SDP HPKE: the sessions of keys that do not come from DTLS. Installed once
   * per transport, so a key never starts a second packet counter.
   */
  installExternalKeys(keys: SrtpKeyMaterial) {
    if (this.sessions) throw new Error("SRTP keys are already installed");
    this.sessions = sessionsFromKeys(keys);
    return this.sessions;
  }

  /**
   * Derive the sessions again from the association `dtls` switched to (a
   * DTLS 1.2 peer restart or a completed local renegotiation): new keys, a
   * fresh rollover counter and replay window. No-op before the first
   * {@link installKeys}. The permissions are kept; a failure revokes them.
   */
  reinstallKeys(
    dtls: DtlsSocket,
  ): { srtp: SrtpSession; srtcp: SrtcpSession } | undefined {
    if (!this.sessions) return undefined;
    try {
      this.sessions = createSrtpSessions(dtls);
    } catch (error) {
      log("re-keying SRTP failed", error);
      this.revoke();
      throw error;
    }
    return this.sessions;
  }

  /** Re-derive both permissions from key availability and the auth state. */
  update({
    peerAuthenticated,
    earlyServerWriteAllowed,
  }: {
    peerAuthenticated: boolean;
    earlyServerWriteAllowed: boolean;
  }): void {
    this.readable = this.keysInstalled && peerAuthenticated;
    this.writable =
      this.keysInstalled && (peerAuthenticated || earlyServerWriteAllowed);
  }

  /** Stop reading and writing until the next {@link update}. */
  revoke(): void {
    this.readable = false;
    this.writable = false;
  }

  /**
   * Drops the SRTP keys and both permissions for a new DTLS association.
   * @see tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts "a new DTLS association drops the SRTP keys and both permissions"
   * @see tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts "R: a new association's reset drops every readiness milestone, timestamp, SRTP key and permission, and a waiter is released only by a milestone reached again"
   */
  reset(): void {
    this.sessions = undefined;
    this.revoke();
  }

  /** Stop writing (early output withdrawn) until the next {@link update}. */
  revokeWrite(): void {
    this.writable = false;
  }
}

/**
 * @internal Decrypt and parse one SRTCP datagram. Packets failing
 * authentication or parsing are dropped (undefined); other errors propagate.
 */
export function decryptRtcp(
  srtcp: SrtcpSession,
  data: Buffer,
): RtcpPacket[] | undefined {
  let dec: Buffer;
  try {
    dec = srtcp.decrypt(data);
  } catch (error) {
    if (error instanceof SrtpAuthenticationError) {
      log("dropping invalid SRTCP packet", error);
      return;
    }
    throw error;
  }
  try {
    return RtcpPacketConverter.deSerialize(dec, rtcpLog);
  } catch (error) {
    log("dropping malformed SRTCP packet", error);
    return;
  }
}

/** @internal SRTP counterpart of {@link decryptRtcp}. */
export function decryptRtp(
  srtp: SrtpSession,
  data: Buffer,
): RtpPacket | undefined {
  let dec: Buffer;
  try {
    dec = srtp.decrypt(data);
  } catch (error) {
    if (error instanceof SrtpAuthenticationError) {
      log("dropping invalid SRTP packet", error);
      return;
    }
    throw error;
  }
  try {
    return RtpPacket.deSerialize(dec);
  } catch (error) {
    log("dropping malformed SRTP packet", error);
    return;
  }
}
