import type { SeededRandom } from "../../../../pbt/src";

export type SendMessageKind =
  | "string"
  | "buffer"
  | "uint8array"
  | "arraybuffer"
  | "offset-uint8array"
  | "offset-dataview";

export interface SendMessage {
  kind: SendMessageKind;
  value: Buffer | string | ArrayBuffer | ArrayBufferView;
  expectedText?: string;
  expectedBytes: Buffer;
  byteLength: number;
  isString: boolean;
  isEmpty: boolean;
  /** Overwrite the caller's underlying storage after send() to test snapshotting. */
  overwrite: (byte: number) => void;
}

const STRING_CHARS = ["a", "Z", "0", "é", "世", "界", "😀", "-", " "];

const randomBytes = (random: SeededRandom, length: number) =>
  Buffer.from(Array.from({ length }, () => random.int(0, 256)));

/**
 * Draw one DataChannel send input: a random kind (string, Buffer, Uint8Array,
 * ArrayBuffer, offset Uint8Array or offset DataView), a size including empty,
 * and the expected received form and bytes. `overwrite` lets the property
 * mutate the caller's storage right after send().
 */
export function drawSendMessage(random: SeededRandom): SendMessage {
  const kind = random.pick([
    "string",
    "buffer",
    "uint8array",
    "arraybuffer",
    "offset-uint8array",
    "offset-dataview",
  ] as const);
  const isEmpty = random.chance(0.12);

  if (kind === "string") {
    let text = "";
    if (!isEmpty) {
      const length = random.int(1, 40);
      for (let i = 0; i < length; i++) {
        text += random.pick(STRING_CHARS);
      }
    }
    const expectedBytes = Buffer.from(text, "utf8");
    return {
      kind,
      value: text,
      expectedText: text,
      expectedBytes,
      byteLength: expectedBytes.length,
      isString: true,
      isEmpty: text.length === 0,
      overwrite: () => {},
    };
  }

  const length = isEmpty
    ? 0
    : random.chance(0.25)
      ? random.int(1200, 1800)
      : random.int(1, 80);
  const payload = randomBytes(random, length);
  const makeOffsetView = (prefixLength: number, suffixLength: number) => {
    const backing = new Uint8Array(length + prefixLength + suffixLength);
    for (let i = 0; i < backing.length; i++) {
      backing[i] = random.int(0, 256);
    }
    backing.set(payload, prefixLength);
    return backing;
  };

  let value: Buffer | Uint8Array | ArrayBuffer | DataView;
  let overwrite: (byte: number) => void;
  switch (kind) {
    case "buffer": {
      const buffer = Buffer.from(payload);
      value = buffer;
      overwrite = (byte) => buffer.fill(byte);
      break;
    }
    case "uint8array": {
      const view = Uint8Array.from(payload);
      value = view;
      overwrite = (byte) => view.fill(byte);
      break;
    }
    case "arraybuffer": {
      const backing = new Uint8Array(payload);
      value = backing.buffer;
      overwrite = (byte) => backing.fill(byte);
      break;
    }
    case "offset-uint8array": {
      const prefix = random.int(1, 8);
      const suffix = random.int(1, 8);
      const backing = makeOffsetView(prefix, suffix);
      value = new Uint8Array(backing.buffer, prefix, length);
      overwrite = (byte) => backing.fill(byte);
      break;
    }
    default: {
      const prefix = random.int(1, 8);
      const suffix = random.int(1, 8);
      const backing = makeOffsetView(prefix, suffix);
      value = new DataView(backing.buffer, prefix, length);
      overwrite = (byte) => backing.fill(byte);
      break;
    }
  }

  return {
    kind,
    value,
    expectedBytes: Buffer.from(payload),
    byteLength: length,
    isString: false,
    isEmpty: length === 0,
    overwrite,
  };
}
