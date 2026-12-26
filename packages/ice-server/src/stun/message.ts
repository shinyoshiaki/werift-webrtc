// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";

import { crc32 } from "../../../common/src/sansio";

import {
  ATTRIBUTES_BY_NAME,
  ATTRIBUTES_BY_TYPE,
  type AttributeKey,
  type AttributePair,
  AttributeRepository,
  packXorAddress,
  type RawAttribute,
  unpackXorAddress,
} from "./attributes";
import {
  COOKIE,
  type classes,
  FINGERPRINT_LENGTH,
  FINGERPRINT_XOR,
  HEADER_LENGTH,
  INTEGRITY_LENGTH,
  INTEGRITY_SHA256_MIN_VALUE_LENGTH,
  INTEGRITY_SHA256_VALUE_LENGTH,
  isStunMessage,
  type MessageIntegrityAlgorithm,
  type MessageIntegrityMode,
  type methods,
} from "./const";

/**
 * One STUN attribute in on-wire order (known or comprehension-optional raw).
 * RFC 8489 HMAC covers attributes that precede MESSAGE-INTEGRITY, so unknown
 * optional attributes must sit in this list before integrity — not in a trailing dump.
 * Internal: not part of the ice-server / ice public API.
 * @internal
 */
export type WireAttribute =
  | {
      kind: "known";
      name: AttributeKey;
      value: unknown;
    }
  | {
      kind: "raw";
      type: number;
      value: Buffer;
    };

/**
 * Wire-order attribute state of one {@link Message}, held by the message
 * itself (a private field, so it is neither an own enumerable property nor
 * part of `toJSON()`).
 * @internal
 */
export type MessageWireState = {
  /** Every attribute in wire order (known and raw). */
  wire: WireAttribute[];
  /** The live `rawAttributes` array. */
  raw: RawAttribute[];
};

function wireAttributesOf(message: Message): WireAttribute[] {
  return Message.wireStateOf(message).wire;
}

function setMessageWireAttributes(
  message: Message,
  wireAttributes: WireAttribute[],
) {
  Message.wireStateOf(message).wire = wireAttributes;
}

function rawAttributeListOf(message: Message): RawAttribute[] {
  return Message.wireStateOf(message).raw;
}

function setRawAttributeList(message: Message, list: RawAttribute[]) {
  Message.wireStateOf(message).raw = list;
}

/** Point the live rawAttributes array at the current wire raw buffers. */
function bindRawAttributesFromWire(message: Message) {
  const list: RawAttribute[] = [];
  for (const attribute of wireAttributesOf(message)) {
    if (attribute.kind === "raw") {
      list.push({
        type: attribute.type,
        value: attribute.value,
        length: attribute.value.length,
      });
    }
  }
  setRawAttributeList(message, list);
}

/** HMAC-SHA1 length of MESSAGE-INTEGRITY (RFC 8489 §14.5). */
const INTEGRITY_SHA1_VALUE_LENGTH = INTEGRITY_LENGTH - 4;

/**
 * Whether `length` is an allowed MESSAGE-INTEGRITY-SHA256 value length:
 * 16 to 32 bytes in steps of 4 (RFC 8489 §14.6).
 */
export function isValidIntegritySha256Length(length: number) {
  return (
    Number.isInteger(length) &&
    length >= INTEGRITY_SHA256_MIN_VALUE_LENGTH &&
    length <= INTEGRITY_SHA256_VALUE_LENGTH &&
    length % 4 === 0
  );
}

/**
 * A STUN short-term (or long-term) credential key for MESSAGE-INTEGRITY and
 * MESSAGE-INTEGRITY-SHA256. It prepares the HMAC key once, so signing or
 * verifying a message does not convert the key bytes again. Anywhere a key
 * `Buffer` is accepted, a `StunIntegrityKey` can be passed instead; keep one
 * per credential and make a new one when the credential changes (an ICE
 * restart changes the passwords).
 */
export class StunIntegrityKey {
  /** The key bytes (a copy of the input). */
  readonly bytes: Buffer;
  private readonly sha1Pads: HmacKeyPads;
  private readonly sha256Pads: HmacKeyPads;

  constructor(bytes: Buffer) {
    this.bytes = Buffer.from(bytes);
    this.sha1Pads = hmacKeyPads("sha1", this.bytes);
    this.sha256Pads = hmacKeyPads("sha256", this.bytes);
  }

  /** The ICE short-term credential key: the UTF-8 bytes of `password`. */
  static fromPassword(password: string) {
    return new StunIntegrityKey(Buffer.from(password, "utf8"));
  }

  /** HMAC of `data` with this key. */
  hmac(algorithm: MessageIntegrityAlgorithm, data: Buffer) {
    const pads = algorithm === "sha1" ? this.sha1Pads : this.sha256Pads;
    const inner = createHash(algorithm).update(pads.ipad).update(data).digest();
    return createHash(algorithm).update(pads.opad).update(inner).digest();
  }
}

interface HmacKeyPads {
  readonly ipad: Buffer;
  readonly opad: Buffer;
}

/** Precomputes the inner/outer HMAC pads of a key (RFC 2104, 64-byte block). */
function hmacKeyPads(
  algorithm: MessageIntegrityAlgorithm,
  bytes: Buffer,
): HmacKeyPads {
  const blockSize = 64;
  const key =
    bytes.length > blockSize
      ? createHash(algorithm).update(bytes).digest()
      : bytes;
  const ipad = Buffer.alloc(blockSize, 0x36);
  const opad = Buffer.alloc(blockSize, 0x5c);
  for (let i = 0; i < key.length; i++) {
    ipad[i] ^= key[i];
    opad[i] ^= key[i];
  }
  return { ipad, opad };
}

/** A STUN integrity key: raw key bytes or a prepared `StunIntegrityKey`. */
export type StunIntegrityKeyInput = Buffer | StunIntegrityKey;

export function parseMessage(
  data: Buffer,
  integrityKey?: StunIntegrityKeyInput,
): Message | undefined {
  if (!isStunMessage(data)) {
    return undefined;
  }

  const messageType = data.readUInt16BE(0);
  const transactionId = Buffer.from(
    data.slice(HEADER_LENGTH - 12, HEADER_LENGTH),
  );

  const attributeRepository = new AttributeRepository();
  const wireAttributes: WireAttribute[] = [];
  const alternateServers: unknown[] = [];
  // When integrityKey is provided, MESSAGE-INTEGRITY or
  // MESSAGE-INTEGRITY-SHA256 must be present and valid (RFC 8489 short-term
  // credentials / RFC 7675 authenticated consent responses). Both are checked
  // where they appear and decided after the loop: with both present only
  // MESSAGE-INTEGRITY-SHA256 counts (RFC 8489 §9.1.4).
  let integrityValid: boolean | undefined;
  let integritySha256Valid: boolean | undefined;
  let sawIntegrity = false;
  let sawIntegritySha256 = false;

  for (let pos = HEADER_LENGTH; pos < data.length; ) {
    if (pos + 4 > data.length) {
      return undefined;
    }

    const attrType = data.readUInt16BE(pos);
    const attrLen = data.readUInt16BE(pos + 2);
    const valueStart = pos + 4;
    const valueEnd = valueStart + attrLen;

    if (valueEnd > data.length) {
      return undefined;
    }

    const payload = data.slice(valueStart, valueEnd);
    const padLen = paddingLength(attrLen);
    if (valueEnd + padLen > data.length) {
      return undefined;
    }

    // RFC 8489 §14.5/§14.6: attributes after MESSAGE-INTEGRITY are not covered
    // by the HMAC and must be ignored, except MESSAGE-INTEGRITY-SHA256 and
    // FINGERPRINT (after MESSAGE-INTEGRITY-SHA256 only FINGERPRINT).
    const attrNameOnWire = ATTRIBUTES_BY_TYPE[attrType]?.[1];
    if (
      (sawIntegritySha256 && attrNameOnWire !== "FINGERPRINT") ||
      (sawIntegrity &&
        attrNameOnWire !== "FINGERPRINT" &&
        attrNameOnWire !== "MESSAGE-INTEGRITY-SHA256")
    ) {
      pos = valueEnd + padLen;
      continue;
    }
    if (attrNameOnWire === "MESSAGE-INTEGRITY") sawIntegrity = true;
    if (attrNameOnWire === "MESSAGE-INTEGRITY-SHA256")
      sawIntegritySha256 = true;

    const attribute = ATTRIBUTES_BY_TYPE[attrType];
    if (attribute) {
      const [, attrName, , attrUnpack] = attribute;
      let value: unknown;
      try {
        value =
          attrUnpack.name === unpackXorAddress.name
            ? attrUnpack(payload, transactionId)
            : attrUnpack(payload);
      } catch {
        return undefined;
      }
      attributeRepository.setAttribute(attrName as AttributeKey, value);
      wireAttributes.push({
        kind: "known",
        name: attrName as AttributeKey,
        value,
      });
      if (attrName === "ALTERNATE-SERVER") {
        // Repeatable (RFC 8489 §14.15, e.g. one per address family); the
        // repository only keeps the last one.
        alternateServers.push(value);
      }

      if (attrName === "FINGERPRINT") {
        const fingerprint = messageFingerprint(data.slice(0, pos));
        if (value !== fingerprint) {
          return undefined;
        }
      } else if (attrName === "MESSAGE-INTEGRITY" && integrityKey) {
        integrityValid = integrityMatches(
          payload,
          computeIntegrity(
            data.slice(0, pos),
            integrityKey,
            "sha1",
            INTEGRITY_SHA1_VALUE_LENGTH,
          ),
        );
      } else if (attrName === "MESSAGE-INTEGRITY-SHA256" && integrityKey) {
        // A truncation outside 16..32 / not a multiple of 4 is malformed
        // (RFC 8489 §14.6).
        if (!isValidIntegritySha256Length(attrLen)) {
          return undefined;
        }
        integritySha256Valid = integrityMatches(
          payload,
          computeIntegrity(data.slice(0, pos), integrityKey, "sha256", attrLen),
        );
      }
    } else {
      wireAttributes.push({
        kind: "raw",
        type: attrType,
        value: Buffer.from(payload),
      });
    }

    pos = valueEnd + padLen;
  }

  // Reject unsigned or forged messages when the caller required
  // authentication. MESSAGE-INTEGRITY-SHA256 takes precedence: a message
  // carrying both is verified with it alone (RFC 8489 §9.1.4).
  if (integrityKey) {
    const verified = sawIntegritySha256 ? integritySha256Valid : integrityValid;
    if (!verified) {
      return undefined;
    }
  }

  const message = new Message(
    (messageType & 0x3eef) as methods,
    (messageType & 0x0110) as classes,
    transactionId,
    attributeRepository.getAttributes(),
    [],
    alternateServers as [string, number][],
  );
  setMessageWireAttributes(message, wireAttributes);
  bindRawAttributesFromWire(message);
  return message;
}

export class Message extends AttributeRepository {
  public messageMethod: methods;
  public messageClass: classes;
  public transactionId: Buffer;
  /** Every ALTERNATE-SERVER attribute, in wire order. */
  public alternateServers: [string, number][];
  #wireState: MessageWireState = { wire: [], raw: [] };
  #fixedBytes?: Buffer<ArrayBuffer>;

  /** @internal The wire-order attribute state of `message`. */
  static wireStateOf(message: Message): MessageWireState {
    return message.#wireState;
  }

  constructor(
    messageMethod: methods,
    messageClass: classes,
    transactionId: Buffer = randomBytes(12),
    attributes: AttributePair[] = [],
    rawAttributes: RawAttribute[] = [],
    alternateServers: [string, number][] = [],
  ) {
    super(attributes);
    this.messageMethod = messageMethod;
    this.messageClass = messageClass;
    this.transactionId = transactionId;
    this.alternateServers = alternateServers;
    setRawAttributeList(this, rawAttributes);
    setMessageWireAttributes(this, [
      ...attributes.map(
        ([name, value]): WireAttribute => ({
          kind: "known",
          name,
          value,
        }),
      ),
      ...rawAttributes.map(
        (attribute): WireAttribute => ({
          kind: "raw",
          type: attribute.type,
          value: attribute.value,
        }),
      ),
    ]);
  }

  toJSON() {
    return this.json;
  }

  get json() {
    return {
      messageMethod: this.messageMethod,
      messageClass: this.messageClass,
      attributes: this.attributes,
      rawAttributes: this.rawAttributes.map((attribute) => ({
        type: attribute.type,
        length: attribute.value.length,
      })),
    };
  }

  get transactionIdHex() {
    return this.transactionId.toString("hex");
  }

  /**
   * Unknown (not in ATTRIBUTES) attributes in wire order.
   * Live array: `push` / `reverse` / in-place edits are serialized.
   */
  get rawAttributes(): RawAttribute[] {
    return rawAttributeListOf(this);
  }

  set rawAttributes(value: RawAttribute[]) {
    setRawAttributeList(this, value);
    this.reconcileWireFromPublicArrays();
  }

  appendRawAttribute(type: number, value: Buffer) {
    const copied = Buffer.from(value);
    rawAttributeListOf(this).push({
      type,
      value: copied,
      length: copied.length,
    });
    const raw: WireAttribute = {
      kind: "raw",
      type,
      value: copied,
    };
    const wire = wireAttributesOf(this);
    const insertAt = integrityBoundaryIndex(wire);
    wire.splice(insertAt, 0, raw);
    return this;
  }

  get unknownAttributeTypes() {
    return this.rawAttributes.map((attribute) => attribute.type);
  }

  override setAttribute(key: AttributeKey, value: any) {
    const wire = wireAttributesOf(this);
    const existing = wire.find(
      (attribute) => attribute.kind === "known" && attribute.name === key,
    );
    if (existing && existing.kind === "known") {
      existing.value = value;
    } else {
      wire.push({ kind: "known", name: key, value });
    }
    // Return `this` rather than the super call's result: scriptc types that
    // as `AttributeRepository`, which it cannot place where `Message` is
    // expected (SC1090). Both are the same instance.
    super.setAttribute(key, value);
    return this;
  }

  /**
   * @internal Send exactly `bytes` (default: the current serialization) from
   * now on, whatever the attributes become: a retransmission repeats the
   * first send and a cached response is replayed byte for byte, without
   * computing MESSAGE-INTEGRITY / FINGERPRINT again.
   * @see tests/message-integrity.test.ts "fixBytes keeps the bytes a message is sent with"
   */
  fixBytes(bytes: Buffer = this.bytes): this {
    this.#fixedBytes = Buffer.from(bytes);
    return this;
  }

  /**
   * @internal Serialize the attributes again (undo {@link fixBytes}), e.g. to
   * sign a retried request anew.
   * @see tests/message-integrity.test.ts "fixBytes keeps the bytes a message is sent with"
   */
  releaseBytes(): this {
    this.#fixedBytes = undefined;
    return this;
  }

  get bytes() {
    if (this.#fixedBytes) return this.#fixedBytes;
    const attributes = this.serializedAttributes;
    let bodyLength = 0;
    for (const { value } of attributes) {
      bodyLength += 4 + value.length + paddingLength(value.length);
    }
    const idEnd = 8 + this.transactionId.length;

    // One zero-filled buffer: the attribute padding is already in it.
    // Test: tests/wire-order.test.ts "bytes joins the header, the transaction ID and every padded attribute"
    const bytes = Buffer.alloc(idEnd + bodyLength);
    bytes.writeUInt16BE(this.messageMethod | this.messageClass, 0);
    bytes.writeUInt16BE(bodyLength, 2);
    bytes.writeUInt32BE(COOKIE, 4);
    this.transactionId.copy(bytes, 8);
    let offset = idEnd;
    for (const { type, value } of attributes) {
      bytes.writeUInt16BE(type, offset);
      bytes.writeUInt16BE(value.length, offset + 2);
      value.copy(bytes, offset + 4);
      offset += 4 + value.length + paddingLength(value.length);
    }
    return bytes;
  }

  /**
   * Integrity attribute this message is signed with: MESSAGE-INTEGRITY-SHA256
   * when present (it takes precedence, RFC 8489 §9.1.4), otherwise
   * MESSAGE-INTEGRITY, otherwise undefined. A parsed message only keeps the
   * integrity attributes parseMessage accepted in their RFC 8489 positions.
   */
  get integrityAlgorithm(): MessageIntegrityAlgorithm | undefined {
    const keys = this.attributesKeys;
    if (keys.includes("MESSAGE-INTEGRITY-SHA256")) return "sha256";
    if (keys.includes("MESSAGE-INTEGRITY")) return "sha1";
    return undefined;
  }

  /** Add MESSAGE-INTEGRITY (HMAC-SHA1) over the current attributes. */
  addMessageIntegrity(key: StunIntegrityKeyInput) {
    // MESSAGE-INTEGRITY precedes MESSAGE-INTEGRITY-SHA256 (RFC 8489 §14.6).
    if (this.attributesKeys.includes("MESSAGE-INTEGRITY-SHA256")) {
      throw new Error(
        "MESSAGE-INTEGRITY must be added before MESSAGE-INTEGRITY-SHA256",
      );
    }
    this.setAttribute("MESSAGE-INTEGRITY", this.messageIntegrity(key));
    return this;
  }

  /** HMAC-SHA1 MESSAGE-INTEGRITY value for the current attributes. */
  messageIntegrity(key: StunIntegrityKeyInput) {
    return computeIntegrity(
      this.bytes,
      key,
      "sha1",
      INTEGRITY_SHA1_VALUE_LENGTH,
    );
  }

  /**
   * Add MESSAGE-INTEGRITY-SHA256 (HMAC-SHA256, RFC 8489 §14.6) over the
   * current attributes, including a preceding MESSAGE-INTEGRITY.
   * `length` truncates the HMAC: 16 to 32 bytes in steps of 4.
   */
  addMessageIntegritySha256(
    key: StunIntegrityKeyInput,
    length: number = INTEGRITY_SHA256_VALUE_LENGTH,
  ) {
    if (!isValidIntegritySha256Length(length)) {
      throw new RangeError(
        `MESSAGE-INTEGRITY-SHA256 length must be 16..32 in steps of 4: ${length}`,
      );
    }
    // Only FINGERPRINT may follow MESSAGE-INTEGRITY-SHA256 (RFC 8489 §14.6).
    if (this.attributesKeys.includes("FINGERPRINT")) {
      throw new Error(
        "MESSAGE-INTEGRITY-SHA256 must be added before FINGERPRINT",
      );
    }
    this.setAttribute(
      "MESSAGE-INTEGRITY-SHA256",
      computeIntegrity(this.bytes, key, "sha256", length),
    );
    return this;
  }

  /**
   * Sign with the short-term credential `key` using the integrity attributes
   * `mode` selects (`"sha1"` = MESSAGE-INTEGRITY, `"sha256"` =
   * MESSAGE-INTEGRITY-SHA256, `"both"` = both in RFC 8489 order). Chain
   * `addFingerprint()` afterwards.
   */
  addIntegrity(
    key: StunIntegrityKeyInput,
    mode: MessageIntegrityMode = "sha1",
  ) {
    if (mode === "sha1" || mode === "both") {
      this.addMessageIntegrity(key);
    }
    if (mode === "sha256" || mode === "both") {
      this.addMessageIntegritySha256(key);
    }
    return this;
  }

  addFingerprint() {
    this.setAttribute("FINGERPRINT", messageFingerprint(this.bytes));
    return this;
  }

  private get serializedAttributes() {
    this.reconcileWireFromPublicArrays();
    return wireAttributesOf(this).map((attribute) => {
      if (attribute.kind === "raw") {
        return { type: attribute.type, value: Buffer.from(attribute.value) };
      }
      const [attrType, , attrPack] = ATTRIBUTES_BY_NAME[attribute.name];
      const value =
        attrPack.name === packXorAddress.name
          ? attrPack(attribute.value, this.transactionId)
          : attrPack(attribute.value);
      return { type: attrType, value };
    });
  }

  /**
   * Public arrays are membership and order within each kind. Mixed known/raw
   * slots from parse / appendRawAttribute stay; `reverse` fills those slots
   * in public-array order. `clear()` only empties known attributes.
   */
  private reconcileWireFromPublicArrays() {
    const wire = wireAttributesOf(this);
    const knownQueue: WireAttribute[] = this.attributes.map(
      ([name, value]) => ({
        kind: "known",
        name,
        value,
      }),
    );
    const rawQueue: WireAttribute[] = rawAttributeListOf(this).map((raw) => ({
      kind: "raw",
      type: raw.type,
      value: raw.value,
    }));

    const kept: WireAttribute[] = [];
    for (const attribute of wire) {
      if (attribute.kind === "known") {
        const next = knownQueue.shift();
        if (next) {
          kept.push(next);
        }
        continue;
      }
      const next = rawQueue.shift();
      if (next) {
        kept.push(next);
      }
    }

    for (const extra of knownQueue) {
      kept.splice(integrityBoundaryIndex(kept), 0, extra);
    }
    for (const extra of rawQueue) {
      kept.splice(integrityBoundaryIndex(kept), 0, extra);
    }

    setMessageWireAttributes(this, kept);
  }
}

/** Insert raw attributes before MESSAGE-INTEGRITY / FINGERPRINT when present. */
function integrityBoundaryIndex(wire: WireAttribute[]): number {
  const index = wire.findIndex(
    (attribute) =>
      attribute.kind === "known" &&
      (attribute.name === "MESSAGE-INTEGRITY" ||
        attribute.name === "MESSAGE-INTEGRITY-SHA256" ||
        attribute.name === "FINGERPRINT"),
  );
  return index < 0 ? wire.length : index;
}

const setBodyLength = (data: Buffer, length: number) => {
  const output = Buffer.alloc(data.length);
  data.copy(output, 0, 0, 2);
  output.writeUInt16BE(length, 2);
  data.copy(output, 4, 4);
  return output;
};

function messageFingerprint(data: Buffer) {
  const checkData = setBodyLength(
    data,
    data.length - HEADER_LENGTH + FINGERPRINT_LENGTH,
  );
  return (crc32(checkData) ^ FINGERPRINT_XOR) >>> 0;
}

/**
 * HMAC over `data` (the message up to the integrity attribute) with the
 * header length rewritten to end right after an integrity attribute of
 * `length` value bytes, truncated to `length` (RFC 8489 §14.5 / §14.6).
 */
function computeIntegrity(
  data: Buffer,
  key: StunIntegrityKeyInput,
  algorithm: MessageIntegrityAlgorithm,
  length: number,
) {
  const checkData = setBodyLength(
    data,
    data.length - HEADER_LENGTH + 4 + length + paddingLength(length),
  );
  // Anything but a prepared key goes to createHmac as before (a Buffer, and
  // also a Uint8Array / string / KeyObject from untyped callers).
  // Test: tests/integrity-key.test.ts "non-Buffer keys createHmac accepts still sign and verify"
  let mac: Buffer<ArrayBuffer>;
  if (Buffer.isBuffer(key)) {
    mac = createHmac(algorithm, key).update(checkData).digest();
  } else if (key instanceof StunIntegrityKey) {
    mac = key.hmac(algorithm, checkData);
  } else {
    mac = createHmac(algorithm, key as Buffer)
      .update(checkData)
      .digest();
  }
  return mac.subarray(0, length);
}

/** Constant-time comparison of a received and a computed integrity value. */
function integrityMatches(received: Buffer, expected: Buffer) {
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

export function paddingLength(length: number) {
  const rest = length % 4;
  return rest === 0 ? 0 : 4 - rest;
}
