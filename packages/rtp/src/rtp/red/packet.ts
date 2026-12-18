// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { BitStream } from "../../imports/commonSansIo";

type Log = (message: string, detail?: unknown) => void;

// rfc2198

// 0                   1                    2                   3
// 0 1 2 3 4 5 6 7 8 9 0 1 2 3  4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |F|   block PT  |  timestamp offset         |   block length    |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

// 0 1 2 3 4 5 6 7
// +-+-+-+-+-+-+-+-+
// |0|   Block PT  |
// +-+-+-+-+-+-+-+-+

export class Red {
  header!: RedHeader;
  blocks: {
    block: Buffer;
    blockPT: number;
    /**14bit */
    timestampOffset?: number;
  }[] = [];

  static deSerialize(buffer: Buffer): Red;
  static deSerialize(buffer: ArrayBuffer): Red;
  static deSerialize(bufferOrArrayBuffer: unknown) {
    const buf =
      bufferOrArrayBuffer instanceof ArrayBuffer
        ? Buffer.from(bufferOrArrayBuffer)
        : (bufferOrArrayBuffer as Buffer);

    const red = new Red();
    let offset = 0;
    [red.header, offset] = RedHeader.deSerialize(buf);

    // RFC 2198: F=1 blocks always carry timestamp offset + block length,
    // including timestampOffset=0. Do not gate on truthiness of offset.
    red.header.fields.forEach(
      ({ fBit, blockLength, timestampOffset, blockPT }) => {
        if (fBit === 1) {
          const length = blockLength ?? 0;
          if (offset + length > buf.length) {
            throw new Error("RED block truncated");
          }
          const block = buf.subarray(offset, offset + length);
          red.blocks.push({ block, blockPT, timestampOffset });
          offset += length;
        } else {
          const block = buf.subarray(offset);
          red.blocks.push({ block, blockPT });
        }
      },
    );

    return red;
  }

  serialize(log?: Log) {
    this.header = new RedHeader();

    for (const { timestampOffset, blockPT, block } of this.blocks) {
      // timestampOffset=0 is a valid redundant block (same timestamp as primary).
      if (timestampOffset != null) {
        this.header.fields.push({
          fBit: 1,
          blockPT,
          blockLength: block.length,
          timestampOffset,
        });
      } else {
        this.header.fields.push({ fBit: 0, blockPT });
      }
    }

    let buf = this.header.serialize(log);
    for (const { block } of this.blocks) {
      buf = Buffer.concat([buf, block]);
    }

    return buf;
  }
}

export class RedHeader {
  fields: RedHeaderField[] = [];

  static deSerialize(buf: Buffer) {
    if (buf.length < 1) {
      throw new Error("RED payload truncated: need 1 byte, got 0");
    }
    let offset = 0;
    const header = new RedHeader();

    for (;;) {
      if (offset >= buf.length) {
        throw new Error("RED header truncated");
      }

      const bitStream = new BitStream(buf.subarray(offset));
      const fBit = bitStream.readBits(1);
      const blockPT = bitStream.readBits(7);

      offset++;

      if (fBit === 0) {
        header.fields.push({ fBit, blockPT });
        break;
      }

      if (offset + 3 > buf.length) {
        throw new Error("RED header truncated");
      }
      const timestampOffset = bitStream.readBits(14);
      const blockLength = bitStream.readBits(10);
      header.fields.push({ fBit, blockPT, timestampOffset, blockLength });

      offset += 3;
    }

    return [header, offset] as const;
  }

  serialize(log?: Log) {
    let buf = Buffer.alloc(0);
    for (const field of this.fields) {
      try {
        if (field.fBit === 1 || field.blockLength != null) {
          const bitStream = new BitStream(Buffer.alloc(4))
            .writeBits(1, field.fBit)
            .writeBits(7, field.blockPT)
            .writeBits(14, field.timestampOffset ?? 0)
            .writeBits(10, field.blockLength ?? 0);
          buf = Buffer.concat([buf, bitStream.uint8Array]);
        } else {
          const bitStream = new BitStream(Buffer.alloc(1))
            .writeBits(1, 0)
            .writeBits(7, field.blockPT);
          buf = Buffer.concat([buf, bitStream.uint8Array]);
        }
      } catch (error) {
        log?.(error instanceof Error ? error.message : String(error));
      }
    }
    return buf;
  }
}

interface RedHeaderField {
  /**ヘッダーの最初のビットは、別のヘッダーブロックが続くかどうかを示す。 1の場合は、さらにヘッダーブロックが続き、0の場合は、これが最後のヘッダーブロックとなります。 */
  fBit: number;
  blockPT: number;
  /**14bit */
  timestampOffset?: number;
  /**10bit */
  blockLength?: number;
}
