import type { SeededRandom } from "../../../../pbt/src";

export type SendMessageKind =
  | "string"
  | "buffer"
  | "uint8array"
  | "arraybuffer"
  | "offset-uint8array"
  | "offset-dataview"
  | "offset-uint16array";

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

export const SEND_MESSAGE_KINDS = [
  "string",
  "buffer",
  "uint8array",
  "arraybuffer",
  "offset-uint8array",
  "offset-dataview",
  "offset-uint16array",
] as const satisfies readonly SendMessageKind[];

/**
 * Build a string of exactly `byteLength` UTF-8 bytes from 3-byte and 1-byte
 * characters, so `text.length * 3` is above `byteLength` and the sender's
 * "fits without measuring" shortcut is not taken near a limit.
 */
const stringOfBytes = (random: SeededRandom, byteLength: number) => {
  let text = "";
  let remaining = byteLength;
  while (remaining > 0) {
    if (remaining >= 3 && random.chance(0.6)) {
      text += random.pick(["世", "界", "€"]);
      remaining -= 3;
    } else {
      text += "a";
      remaining -= 1;
    }
  }
  return text;
};

/**
 * Draw one DataChannel send input: a random kind (string, Buffer, Uint8Array,
 * ArrayBuffer, offset Uint8Array / DataView / Uint16Array), a size including
 * empty, and the expected received form and bytes. `overwrite` lets the
 * property mutate the caller's storage right after send(). With `limit` (the
 * peer's max-message-size) the size is sometimes `limit - 1` or `limit`, the
 * largest sizes send() must accept; `byteLength` overrides the size.
 */
export function drawSendMessage(
  random: SeededRandom,
  options: { limit?: number; byteLength?: number } = {},
): SendMessage {
  const kind = random.pick(SEND_MESSAGE_KINDS);
  const boundary =
    options.byteLength ??
    (options.limit != undefined && random.chance(0.15)
      ? options.limit - random.int(0, 2)
      : undefined);
  const isEmpty = boundary == undefined ? random.chance(0.12) : boundary === 0;

  if (kind === "string") {
    let text = "";
    if (boundary != undefined) {
      text = stringOfBytes(random, boundary);
    } else if (!isEmpty) {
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

  let length =
    boundary ??
    (isEmpty
      ? 0
      : random.chance(0.25)
        ? random.int(1200, 1800)
        : random.int(1, 80));
  // A Uint16Array view covers whole 2-byte elements.
  if (kind === "offset-uint16array" && length % 2 === 1) {
    length = boundary != undefined ? length - 1 : length + 1;
  }
  const payload = randomBytes(random, length);
  const makeOffsetView = (prefixLength: number, suffixLength: number) => {
    const backing = new Uint8Array(length + prefixLength + suffixLength);
    for (let i = 0; i < backing.length; i++) {
      backing[i] = random.int(0, 256);
    }
    backing.set(payload, prefixLength);
    return backing;
  };

  let value: Buffer | Uint8Array | Uint16Array | ArrayBuffer | DataView;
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
    case "offset-uint16array": {
      // byteOffset of a Uint16Array must be a multiple of 2
      const prefix = random.int(1, 4) * 2;
      const suffix = random.int(1, 4) * 2;
      const backing = makeOffsetView(prefix, suffix);
      value = new Uint16Array(backing.buffer, prefix, length / 2);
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

/** A send() call that must be rejected without changing any state. */
export interface RejectedSend {
  label: string;
  value: unknown;
  /** `type`: develop's TypeError; `size`: max-message-size exceeded. */
  reason: "type" | "size";
}

const UNSUPPORTED_INPUTS: (() => { label: string; value: unknown })[] = [
  () => ({ label: "Blob", value: new Blob(["abc"]) }),
  () => ({ label: "null", value: null }),
  () => ({ label: "undefined", value: undefined }),
  () => ({ label: "number", value: 3 }),
  () => ({ label: "object", value: {} }),
  () => ({ label: "array", value: [1, 2] }),
  () => ({ label: "length object", value: { length: 2, 0: 1, 1: 2 } }),
  () => ({ label: "boolean", value: true }),
];

/**
 * Draw an input send() must reject: an unsupported value (Blob, null,
 * undefined, number, plain or array-like object, array, boolean), or, with
 * `limit`, a message of any supported kind one or more bytes over it.
 */
export function drawRejectedSend(
  random: SeededRandom,
  options: { limit?: number } = {},
): RejectedSend {
  if (options.limit != undefined && random.chance(0.5)) {
    const over = random.chance(0.5) ? 1 : random.int(2, 4096);
    let message = drawSendMessage(random, {
      byteLength: options.limit + over,
    });
    // A Uint16Array cannot hold an odd byte count, so it rounds down to the
    // limit; draw again until the input is over the limit.
    while (message.byteLength <= options.limit) {
      message = drawSendMessage(random, { byteLength: options.limit + over });
    }
    return {
      label: `${message.kind} of ${message.byteLength} bytes`,
      value: message.value,
      reason: "size",
    };
  }
  const { label, value } = random.pick(UNSUPPORTED_INPUTS)();
  return { label, value, reason: "type" };
}
