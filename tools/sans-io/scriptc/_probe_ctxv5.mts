// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createHmac } from "crypto";

import { CipherAesCtr } from "../../../packages/rtp/src/srtp/cipher/ctr.ts";
import { CipherAesGcm } from "../../../packages/rtp/src/srtp/cipher/gcm.ts";
import type { SrtpAesProvider } from "../../../packages/rtp/src/srtp/cipher/provider.ts";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
  type SrtpProfile,
} from "../../../packages/rtp/src/srtp/const.ts";

export class Context {
  public masterKey: Buffer;
  public masterSalt: Buffer;
  public profile: SrtpProfile;

  srtpSSRCStates: { [ssrc: number]: SrtpSsrcState } = {};
  srtpSessionKey: Buffer;
  srtpSessionSalt: Buffer;
  srtpSessionAuthTag: Buffer;
  srtpSessionAuth: ReturnType<typeof createHmac>;
  srtcpSSRCStates: { [ssrc: number]: SrtcpSSRCState } = {};
  srtcpSessionKey: Buffer;
  srtcpSessionSalt: Buffer;
  srtcpSessionAuthTag: Buffer;
  srtcpSessionAuth: ReturnType<typeof createHmac>;

  cipher: CipherAesCtr | CipherAesGcm;
  /** AES implementation (injected so the context stays Sans-I/O). */
  protected readonly aes: SrtpAesProvider;

  constructor(
    masterKey: Buffer,
    masterSalt: Buffer,
    profile: SrtpProfile,
    aes: SrtpAesProvider,
  ) {
    this.aes = aes;
    this.masterKey = masterKey;
    this.masterSalt = masterSalt;
    this.profile = profile;
    {
      // AES-ECB plaintext require 16byte
      // so need to padding to 14 byte
      const diff = 14 - masterSalt.length;
      if (diff > 0) {
        this.masterSalt = Buffer.concat([masterSalt, Buffer.alloc(diff)]);
      }
    }

    this.srtpSessionKey = this.generateSessionKey(0);
    this.srtpSessionSalt = this.generateSessionSalt(2);
    this.srtpSessionAuthTag = this.generateSessionAuthTag(1);
    this.srtpSessionAuth = createHmac("sha1", this.srtpSessionAuthTag);

    this.srtcpSessionKey = this.generateSessionKey(3);
    this.srtcpSessionSalt = this.generateSessionSalt(5);
    this.srtcpSessionAuthTag = this.generateSessionAuthTag(4);
    this.srtcpSessionAuth = createHmac("sha1", this.srtcpSessionAuthTag);

    switch (profile) {
      case ProtectionProfileAes128CmHmacSha1_80:
        this.cipher = new CipherAesCtr(
          this.srtpSessionKey,
          this.srtpSessionSalt,
          this.srtcpSessionKey,
          this.srtcpSessionSalt,
          this.srtpSessionAuthTag,
          this.srtcpSessionAuthTag,
          aes,
        );
        break;
      case ProtectionProfileAeadAes128Gcm:
        this.cipher = new CipherAesGcm(
          this.srtpSessionKey,
          this.srtpSessionSalt,
          this.srtcpSessionKey,
          this.srtcpSessionSalt,
          aes,
        );
        break;
    }
  }

  /**
   * The AES-CM KDF input block (RFC 3711 §4.3.1, key_derivation_rate 0):
   * master salt XOR (label << 48), followed by a 16-bit block counter.
   */
  private kdfBlock(label: number, counter: number): Buffer {
    const block = Buffer.alloc(this.masterSalt.length + 2);
    this.masterSalt.copy(block, 0);
    block[this.masterSalt.length - 7] ^= label;
    block.writeUInt16BE(counter, this.masterSalt.length);
    return block;
  }

  generateSessionKey(label: number) {
    return this.aes.ecbEncryptBlock(this.masterKey, this.kdfBlock(label, 0));
  }

  generateSessionSalt(label: number) {
    return this.aes
      .ecbEncryptBlock(this.masterKey, this.kdfBlock(label, 0))
      .subarray(0, 14);
  }

  generateSessionAuthTag(label: number) {
    const firstRun = this.aes.ecbEncryptBlock(this.masterKey, this.kdfBlock(label, 0));
    const secondRun = this.aes.ecbEncryptBlock(this.masterKey, this.kdfBlock(label, 1));
    return Buffer.concat([firstRun, secondRun.subarray(0, 4)]);
  }

}

export interface SrtpSsrcState {
  ssrc: number;
  /** ROC of the highest accepted packet index (RFC 3711 ROC) */
  rolloverCounter: number;
  /** whether the highest accepted packet index has been initialized */
  rolloverHasProcessed?: boolean;
  /** sequence number of the highest accepted packet index (RFC 3711 s_l) */
  lastSequenceNumber: number;
}

export type SrtcpSSRCState = {
  srtcpIndex: number;
  ssrc: number;
};

export class SrtpRolloverCounterOverflowError extends Error {
  constructor(ssrc: number) {
    super(
      `SRTP rollover counter exhausted for ssrc ${ssrc}, re-keying required`,
    );
    this.name = "SrtpRolloverCounterOverflowError";
  }
}

const SequenceNumberCycle = 0x10000;
const HalfSequenceNumberCycle = 0x8000;
const MaxRolloverCounter = 0xffffffff;

/** 48bit packet index (fits in Number.MAX_SAFE_INTEGER) */
const packetIndex = (rolloverCounter: number, sequenceNumber: number) =>
  rolloverCounter * SequenceNumberCycle + sequenceNumber;

/** RFC 3711 Appendix A. may return -1 or 2^32 */
const guessRolloverCounter = (sequenceNumber: number, s: SrtpSsrcState) => {
  if (!s.rolloverHasProcessed) {
    return 0;
  }
  const { rolloverCounter, lastSequenceNumber } = s;
  if (lastSequenceNumber < HalfSequenceNumberCycle) {
    return sequenceNumber - lastSequenceNumber > HalfSequenceNumberCycle
      ? rolloverCounter - 1
      : rolloverCounter;
  }
  return lastSequenceNumber - HalfSequenceNumberCycle > sequenceNumber
    ? rolloverCounter + 1
    : rolloverCounter;
};
