// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtpHeader } from "../../rtp/rtp";
import { CipherAesGcm } from "../cipher/gcm";
import type { SrtpAesProvider } from "../cipher/provider";
import { ProtectionProfileAeadAes128Gcm, type SrtpProfile } from "../const";
import { SrtpAuthenticationError, SrtpReplayError } from "../error";
import { parseSrtpRtpHeader } from "../packet";
import { SrtpReplayWindow } from "../replay";
import {
  Context,
  SrtpRolloverCounterOverflowError,
  type SrtpSsrcState,
} from "./context";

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

  encryptRtp(payload: Buffer, header: RtpHeader) {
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
    const header = parseSrtpRtpHeader(cipherText, this.rtpAuthTagLength);

    const existingState = this.srtpSSRCStates[header.ssrc];
    // A field-by-field copy: object spread has no scriptc --lib lowering.
    const nextState: SrtpSsrcState = existingState
      ? {
          ssrc: existingState.ssrc,
          rolloverCounter: existingState.rolloverCounter,
          rolloverHasProcessed: existingState.rolloverHasProcessed,
          lastSequenceNumber: existingState.lastSequenceNumber,
        }
      : {
          ssrc: header.ssrc,
          rolloverCounter: 0,
          lastSequenceNumber: 0,
        };
    let roc: number;
    try {
      roc = this.estimateRolloverCounter(header.sequenceNumber, nextState);
    } catch (error) {
      if (error instanceof SrtpRolloverCounterOverflowError) {
        throw new SrtpAuthenticationError(error.message);
      }
      throw error;
    }

    // RFC 3711 §3.3.2: reject replayed / too-old packets by packet index.
    // A new SSRC gets its window only after authentication, so forged
    // packets with arbitrary SSRCs cannot grow receiver state.
    const index = roc * 0x10000 + header.sequenceNumber;
    const existingReplay = this.rtpReplayWindows[header.ssrc];
    if (existingReplay && !existingReplay.check(index)) {
      throw new SrtpReplayError(
        `SRTP replay rejected (ssrc=${header.ssrc} index=${index})`,
      );
    }

    // Narrowed per cipher class for scriptc --lib (see encryptRtp).
    const cipher = this.cipher;
    const payload =
      cipher instanceof CipherAesGcm
        ? cipher.openRtp(cipherText, roc, header)
        : cipher.openRtp(cipherText, roc, header);
    const replay = existingReplay ?? new SrtpReplayWindow();
    replay.accept(index);
    this.rtpReplayWindows[header.ssrc] = replay;
    this.commitPacketIndex(header.sequenceNumber, roc, nextState);
    if (existingState) {
      // Field by field rather than Object.assign (no scriptc --lib lowering).
      existingState.rolloverCounter = nextState.rolloverCounter;
      existingState.rolloverHasProcessed = nextState.rolloverHasProcessed;
      existingState.lastSequenceNumber = nextState.lastSequenceNumber;
    } else {
      this.srtpSSRCStates[header.ssrc] = nextState;
    }

    return [payload, header];
  }

  private get rtpAuthTagLength() {
    return this.profile === ProtectionProfileAeadAes128Gcm ? 16 : 10;
  }
}
