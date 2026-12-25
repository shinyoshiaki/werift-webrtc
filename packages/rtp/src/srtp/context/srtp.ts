// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtpHeader } from "../../rtp/rtp";
import { CipherAesGcm } from "../cipher/gcm";
import type { SrtpAesProvider } from "../cipher/provider";
import { ProtectionProfileAeadAes128Gcm, type SrtpProfile } from "../const";
import {
  SrtpAuthenticationError,
  SrtpReplayError,
  SrtpRolloverCounterOverflowError,
} from "../error";
import { parseSrtpRtpHeader } from "../packet";
import { SrtpReplayWindow } from "../replay";
import { Context } from "./context";

export class SrtpContext extends Context {
  /** Receive-side replay windows (RFC 3711 §3.3.2), per SSRC. */
  /** @internal */
  readonly rtpReplayWindows: { [ssrc: number]: SrtpReplayWindow } = {};

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    super(masterKey, masterSalt, profile, aes);
  }

  // A packet is handled in steps, so that the native library
  // (native/slices/srtp.mts) can run the cipher on the payload outside this
  // code: plan (state and header only) -> cipher -> commit.

  /**
   * Plans the protection of a packet: its ROC, with the send state advanced.
   * @throws {SrtpRolloverCounterOverflowError}
   */
  planRtpProtection(ssrc: number, sequenceNumber: number): number {
    const s = this.getSrtpSsrcState(ssrc);
    const roc = this.estimateRolloverCounter(sequenceNumber, s);
    this.commitPacketIndex(sequenceNumber, roc, s);
    return roc;
  }

  /**
   * Plans the unprotection of a received packet without changing any state:
   * nothing about the packet is authenticated yet.
   * @throws {SrtpAuthenticationError} malformed, or its ROC is exhausted
   * @throws {SrtpReplayError}
   */
  planRtpUnprotection(packet: Buffer): SrtpUnprotectionPlan {
    const header = parseSrtpRtpHeader(packet, this.rtpAuthTagLength);
    const ssrc = header.ssrc;
    const s = this.srtpSSRCStates[ssrc];
    let rolloverCounter = 0;
    try {
      if (s) {
        rolloverCounter = this.estimateRolloverCounter(
          header.sequenceNumber,
          s,
        );
      }
    } catch (error) {
      if (error instanceof SrtpRolloverCounterOverflowError) {
        throw new SrtpAuthenticationError(error.message);
      }
      throw error;
    }
    const index = rolloverCounter * 0x10000 + header.sequenceNumber;
    const replay = this.rtpReplayWindows[ssrc];
    if (replay && !replay.check(index)) throw srtpReplayError(ssrc, index);
    return { header, rolloverCounter, index };
  }

  /**
   * Accepts a packet that was authenticated and decrypted: records its index
   * and advances the ROC. RFC 3711 §3.3.2. A new SSRC gets its state only
   * here, so forged packets with arbitrary SSRCs cannot grow it.
   * @throws {SrtpReplayError} the same index was accepted after the plan
   */
  commitRtpUnprotection(ssrc: number, index: number): void {
    let replay = this.rtpReplayWindows[ssrc];
    if (!replay) {
      replay = new SrtpReplayWindow();
      this.rtpReplayWindows[ssrc] = replay;
    } else if (!replay.check(index)) {
      throw srtpReplayError(ssrc, index);
    }
    replay.accept(index);
    this.commitPacketIndex(
      index % 0x10000,
      Math.floor(index / 0x10000),
      this.getSrtpSsrcState(ssrc),
    );
  }

  encryptRtp(payload: Buffer, header: RtpHeader) {
    // Not planRtpProtection: a header that cannot be serialized must not
    // advance the state.
    const s = this.getSrtpSsrcState(header.ssrc);
    const roc = this.estimateRolloverCounter(header.sequenceNumber, s);

    // Narrowed to one cipher class before the call: an RtpHeader passed to a
    // method of the CipherAesCtr | CipherAesGcm union makes the Sans-I/O
    // scriptc --lib build fail (SC4005).
    const cipher = this.cipher;
    const enc =
      cipher instanceof CipherAesGcm
        ? cipher.encryptRtp(header, payload, roc)
        : cipher.encryptRtp(header, payload, roc);
    this.commitPacketIndex(header.sequenceNumber, roc, s);
    return enc;
  }

  /** The decrypted packet (header, payload, padding) and its header. */
  decryptRtp(cipherText: Buffer): [Buffer, RtpHeader] {
    const [payload, header] = this.openRtp(cipherText);
    const headerBuffer = cipherText.subarray(0, header.payloadOffset);
    return [Buffer.concat([headerBuffer, payload]), header];
  }

  /**
   * Authenticate and decrypt a packet without rebuilding it: the payload
   * (padding included) and the header, whose extensions are views of
   * `cipherText`.
   * @internal
   */
  openRtp(cipherText: Buffer): [Buffer, RtpHeader] {
    const { header, rolloverCounter, index } =
      this.planRtpUnprotection(cipherText);
    // Narrowed per cipher class for scriptc --lib (see encryptRtp).
    const cipher = this.cipher;
    const payload =
      cipher instanceof CipherAesGcm
        ? cipher.openRtp(cipherText, rolloverCounter, header)
        : cipher.openRtp(cipherText, rolloverCounter, header);
    // Recheck after authentication: another plan may have accepted this index.
    this.commitRtpUnprotection(header.ssrc, index);
    return [payload, header];
  }

  private get rtpAuthTagLength() {
    return this.profile === ProtectionProfileAeadAes128Gcm ? 16 : 10;
  }
}

/** What the cipher step needs to know about a received SRTP packet. */
export interface SrtpUnprotectionPlan {
  /** Not authenticated yet; its padding is unknown until the decryption. */
  header: RtpHeader;
  rolloverCounter: number;
  /** ROC * 2^16 + SEQ */
  index: number;
}

const srtpReplayError = (ssrc: number, index: number) =>
  new SrtpReplayError(`SRTP replay rejected (ssrc=${ssrc} index=${index})`);
