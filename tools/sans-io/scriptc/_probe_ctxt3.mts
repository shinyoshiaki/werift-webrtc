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

  generateSessionKey(label: number) {
    let sessionKey = Buffer.from(this.masterSalt);

    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionKey.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionKey[j] = sessionKey[j] ^ labelAndIndexOverKdr[i];
    }

    sessionKey = Buffer.concat([sessionKey, Buffer.from([0x00, 0x00])]);
    return this.aes.ecbEncryptBlock(this.masterKey, sessionKey);
  }

  generateSessionSalt(label: number) {
    let sessionSalt: Buffer = Buffer.from(this.masterSalt);
    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionSalt.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionSalt[j] = sessionSalt[j] ^ labelAndIndexOverKdr[i];
    }
    sessionSalt = Buffer.concat([sessionSalt, Buffer.from([0x00, 0x00])]);
    sessionSalt = this.aes.ecbEncryptBlock(this.masterKey, sessionSalt);
    return sessionSalt.subarray(0, 14);
  }

  generateSessionAuthTag(label: number) {
    const sessionAuthTag = Buffer.from(this.masterSalt);
    const labelAndIndexOverKdr = Buffer.from([
      label,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    for (
      let i = labelAndIndexOverKdr.length - 1, j = sessionAuthTag.length - 1;
      i >= 0;
      i--, j--
    ) {
      sessionAuthTag[j] = sessionAuthTag[j] ^ labelAndIndexOverKdr[i];
    }
    let firstRun: Buffer = Buffer.concat([
      sessionAuthTag,
      Buffer.from([0x00, 0x00]),
    ]);
    let secondRun: Buffer = Buffer.concat([
      sessionAuthTag,
      Buffer.from([0x00, 0x01]),
    ]);
    firstRun = this.aes.ecbEncryptBlock(this.masterKey, firstRun);
    secondRun = this.aes.ecbEncryptBlock(this.masterKey, secondRun);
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
