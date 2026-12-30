// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RtcpHeader } from "../../rtcp/header";
import { CipherAesGcm } from "../cipher/gcm";
import type { SrtpAesProvider } from "../cipher/provider";
import { ProtectionProfileAeadAes128Gcm, type SrtpProfile } from "../const";
import {
  SrtcpIndexOverflowError,
  SrtpAuthenticationError,
  SrtpReplayError,
} from "../error";
import { parseSrtcpHeader, readSrtcpTrailer } from "../packet";
import { SrtpReplayWindow } from "../replay";
import { Context, maxSrtcpIndex } from "./context";

export class SrtcpContext extends Context {
  /** Receive-side replay windows (RFC 3711 §3.3.2), per SSRC. */
  /** @internal */
  readonly rtcpReplayWindows: { [ssrc: number]: SrtpReplayWindow } = {};

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    super(masterKey, masterSalt, profile, aes);
  }

  // Plan -> cipher -> commit, as in SrtpContext.

  /**
   * Plans the protection of a packet: its SRTCP index, taken from the state.
   * The index never wraps: SSRC and index make the IV, so reusing one under
   * the same key breaks AES-GCM and AES-CM (RFC 3711 §9.2, RFC 7714 §9).
   * @throws {SrtcpIndexOverflowError} the last index was used; the state stays
   */
  planRtcpProtection(ssrc: number): number {
    const s = this.getSrtcpSsrcState(ssrc);
    if (s.srtcpIndex >= maxSrtcpIndex) {
      throw new SrtcpIndexOverflowError(ssrc);
    }
    s.srtcpIndex++;
    return s.srtcpIndex;
  }

  /**
   * Plans the unprotection of a received packet without changing any state.
   * @throws {SrtpAuthenticationError} malformed
   * @throws {SrtpReplayError}
   */
  planRtcpUnprotection(packet: Buffer): SrtcpUnprotectionPlan {
    // RFC 3711 §3.3.2: the E-flag + 31-bit SRTCP index trails the packet
    // (before the auth tag for AES-CM, after the AEAD tag for AES-GCM).
    const gcm = this.profile === ProtectionProfileAeadAes128Gcm;
    const tagLength = gcm ? srtcpAeadTagLength : srtcpAuthTagLength;
    const indexOffset =
      packet.length - srtcpIndexSize - (gcm ? 0 : srtcpAuthTagLength);
    if (indexOffset >= 8) {
      const ssrc = packet.readUInt32BE(4);
      const trailer = readSrtcpTrailer(packet, indexOffset);
      const replay = this.rtcpReplayWindows[ssrc];
      if (replay && !replay.check(trailer.index)) {
        throw srtcpReplayError(ssrc, trailer.index);
      }
      const header = parseSrtcpHeader(packet, tagLength, srtcpIndexSize);
      return {
        header,
        ssrc,
        index: trailer.index,
        encrypted: trailer.encrypted,
      };
    }
    // Too short to carry an index.
    throw new SrtpAuthenticationError("Failed to authenticate SRTCP packet");
  }

  /**
   * Accepts a packet that was authenticated and decrypted. A new SSRC gets its
   * window only here (see SrtpContext).
   * @throws {SrtpReplayError} the same index was accepted after the plan
   */
  commitRtcpUnprotection(ssrc: number, index: number): void {
    let replay = this.rtcpReplayWindows[ssrc];
    if (!replay) {
      replay = new SrtpReplayWindow();
      this.rtcpReplayWindows[ssrc] = replay;
    } else if (!replay.check(index)) {
      throw srtcpReplayError(ssrc, index);
    }
    replay.accept(index);
  }

  encryptRTCP(rawRtcp: Buffer) {
    const index = this.planRtcpProtection(rawRtcp.readUInt32BE(4));
    return this.cipher.encryptRTCP(rawRtcp, index);
  }

  decryptRTCP(encrypted: Buffer): [Buffer, RtcpHeader] {
    const { header, ssrc, index } = this.planRtcpUnprotection(encrypted);
    // Narrowed per cipher class for scriptc --lib (see SrtpContext.encryptRtp).
    const cipher = this.cipher;
    const dec =
      cipher instanceof CipherAesGcm
        ? cipher.decryptRTCP(encrypted, header)
        : cipher.decryptRTCP(encrypted, header);
    this.commitRtcpUnprotection(ssrc, index);
    return dec;
  }
}

/** What the cipher step needs to know about a received SRTCP packet. */
export interface SrtcpUnprotectionPlan {
  header: RtcpHeader;
  ssrc: number;
  index: number;
  /** E-flag: false when the packet is only authenticated. */
  encrypted: boolean;
}

const srtcpReplayError = (ssrc: number, index: number) =>
  new SrtpReplayError(`SRTCP replay rejected (ssrc=${ssrc} index=${index})`);

const srtcpIndexSize = 4;
/** HMAC-SHA1-80 tag length of the AES-CM SRTCP profile. */
const srtcpAuthTagLength = 10;
/** GCM tag length of the AEAD SRTCP profile. */
const srtcpAeadTagLength = 16;
