// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { randomBytes } from "crypto";
/* eslint-disable @typescript-eslint/ban-ts-comment */
import { binaryData } from "../imports/commonSansIo";
import { DOWNGRADE_TLS12_SENTINEL } from "../version";

const { decode, encode, types } = binaryData;

export class DtlsRandom {
  public gmt_unix_time: number;
  public random_bytes: Buffer<ArrayBuffer>;

  static readonly spec = {
    gmt_unix_time: types.uint32be,
    random_bytes: types.buffer(28),
  };

  constructor(
    gmt_unix_time = Math.floor(Date.now() / 1000),
    random_bytes: Buffer<ArrayBufferLike> = randomBytes(28),
  ) {
    this.gmt_unix_time = gmt_unix_time;
    // Copy into an ArrayBuffer-backed Buffer so the public property stays non-shared.
    this.random_bytes = Buffer.from(random_bytes);
  }

  static deSerialize(buf: Buffer) {
    return new DtlsRandom(
      //@ts-expect-error
      ...Object.values(decode(buf, DtlsRandom.spec)),
    );
  }

  static from(spec: binaryData.Decoded<typeof DtlsRandom.spec>) {
    //@ts-expect-error
    return new DtlsRandom(...Object.values(spec));
  }

  serialize() {
    return encode(this, DtlsRandom.spec);
  }

  /** Full 32-byte Random (gmt_unix_time || random_bytes). */
  static bytes32(random: {
    gmt_unix_time: number;
    random_bytes: Buffer;
  }): Buffer {
    const b = Buffer.alloc(32);
    b.writeUInt32BE(random.gmt_unix_time >>> 0, 0);
    random.random_bytes.copy(b, 4);
    return b;
  }

  /** Full 32-byte Random (gmt_unix_time || random_bytes). */
  toBuffer32(): Buffer {
    return DtlsRandom.bytes32(this);
  }

  /**
   * RFC 8446 §4.1.3 / RFC 9147: TLS 1.3-capable server negotiating TLS 1.2
   * MUST set the last 8 bytes of ServerHello.Random to DOWNGRD\\x01.
   * Mutates `random_bytes` in place (must run before ServerHello is sent and
   * before the same Random is used in the PRF).
   */
  applyTls12DowngradeSentinel(): void {
    if (this.random_bytes.length < 8) {
      throw new Error(
        "DtlsRandom.random_bytes too short for downgrade sentinel",
      );
    }
    DOWNGRADE_TLS12_SENTINEL.copy(
      this.random_bytes,
      this.random_bytes.length - 8,
    );
  }
}
