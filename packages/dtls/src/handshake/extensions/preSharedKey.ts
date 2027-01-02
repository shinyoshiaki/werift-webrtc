// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { Extension } from "../../typings/domain";
import { EXT_PRE_SHARED_KEY, EXT_PSK_KEY_EXCHANGE_MODES } from "./ids";

/** PskKeyExchangeMode psk_dhe_ke (RFC 8446 §4.2.9): PSK with (EC)DHE. */
export const PSK_DHE_KE_MODE = 1;
/** Binder length of a SHA-256 PSK. */
export const PSK_BINDER_LENGTH = 32;

/** psk_key_exchange_modes offering psk_dhe_ke only (never psk_ke). */
export function pskKeyExchangeModesExtension(): Extension {
  return {
    type: EXT_PSK_KEY_EXCHANGE_MODES,
    data: Buffer.from([1, PSK_DHE_KE_MODE]),
  };
}

/**
 * Modes of a psk_key_exchange_modes extension.
 * @see tests/pbt/preSharedKey/preSharedKeyProperty.test.ts "a list that breaks one rule is rejected, and only then"
 */
export function parsePskKeyExchangeModes(data: Buffer): number[] {
  if (data.length < 2 || data.length !== 1 + data[0]) {
    throw new Error("psk_key_exchange_modes: invalid length");
  }
  const modes: number[] = [];
  for (let i = 1; i < data.length; i++) modes.push(data[i]);
  return modes;
}

/** ClientHello pre_shared_key (OfferedPsks, RFC 8446 §4.2.11). */
export class OfferedPsks {
  identities: { identity: Buffer; obfuscatedTicketAge: number }[];
  binders: Buffer[];

  constructor(
    identities: { identity: Buffer; obfuscatedTicketAge: number }[],
    binders: Buffer[],
  ) {
    this.identities = identities;
    this.binders = binders;
  }

  /**
   * One external PSK (obfuscated_ticket_age 0) with a zero binder, to be
   * replaced once the truncated ClientHello is known.
   */
  static forExternalPsk(identity: Buffer): OfferedPsks {
    return new OfferedPsks(
      [{ identity, obfuscatedTicketAge: 0 }],
      [Buffer.alloc(PSK_BINDER_LENGTH)],
    );
  }

  /**
   * Strict decode: no trailing bytes, one binder per identity.
   * @see tests/pbt/preSharedKey/preSharedKeyProperty.test.ts "a list that breaks one rule is rejected, and only then"
   */
  static fromData(data: Buffer): OfferedPsks {
    if (data.length < 2) throw new Error("pre_shared_key: truncated");
    const identitiesEnd = 2 + data.readUInt16BE(0);
    if (identitiesEnd + 2 > data.length) {
      throw new Error("pre_shared_key: identities truncated");
    }
    const identities: { identity: Buffer; obfuscatedTicketAge: number }[] = [];
    let offset = 2;
    while (offset < identitiesEnd) {
      if (offset + 2 > identitiesEnd) {
        throw new Error("pre_shared_key: identity truncated");
      }
      const length = data.readUInt16BE(offset);
      offset += 2;
      if (length < 1 || offset + length + 4 > identitiesEnd) {
        throw new Error("pre_shared_key: invalid identity length");
      }
      identities.push({
        identity: Buffer.from(data.subarray(offset, offset + length)),
        obfuscatedTicketAge: data.readUInt32BE(offset + length),
      });
      offset += length + 4;
    }
    const bindersLength = data.readUInt16BE(identitiesEnd);
    offset = identitiesEnd + 2;
    if (offset + bindersLength !== data.length) {
      throw new Error("pre_shared_key: invalid binders length");
    }
    const binders: Buffer[] = [];
    while (offset < data.length) {
      const length = data[offset];
      offset += 1;
      if (length < 32 || offset + length > data.length) {
        throw new Error("pre_shared_key: invalid binder length");
      }
      binders.push(Buffer.from(data.subarray(offset, offset + length)));
      offset += length;
    }
    if (identities.length === 0 || identities.length !== binders.length) {
      throw new Error("pre_shared_key: identities and binders do not match");
    }
    return new OfferedPsks(identities, binders);
  }

  /** Bytes of the trailing PskBinderEntry list, its length prefix included. */
  get bindersLength(): number {
    let length = 2;
    for (const binder of this.binders) length += 1 + binder.length;
    return length;
  }

  serializeData(): Buffer {
    const parts: Buffer[] = [];
    let identitiesLength = 0;
    for (const { identity, obfuscatedTicketAge } of this.identities) {
      const entry = Buffer.alloc(2 + identity.length + 4);
      entry.writeUInt16BE(identity.length, 0);
      identity.copy(entry, 2);
      entry.writeUInt32BE(obfuscatedTicketAge >>> 0, 2 + identity.length);
      parts.push(entry);
      identitiesLength += entry.length;
    }
    const identitiesHeader = Buffer.alloc(2);
    identitiesHeader.writeUInt16BE(identitiesLength, 0);
    parts.unshift(identitiesHeader);
    const bindersHeader = Buffer.alloc(2);
    bindersHeader.writeUInt16BE(this.bindersLength - 2, 0);
    parts.push(bindersHeader);
    for (const binder of this.binders) {
      parts.push(Buffer.from([binder.length]), binder);
    }
    return Buffer.concat(parts);
  }

  get extension(): Extension {
    return { type: EXT_PRE_SHARED_KEY, data: this.serializeData() };
  }
}

/** ServerHello pre_shared_key (selected_identity). */
export function selectedPskExtension(index: number): Extension {
  const data = Buffer.alloc(2);
  data.writeUInt16BE(index, 0);
  return { type: EXT_PRE_SHARED_KEY, data };
}

export function parseSelectedPsk(data: Buffer): number {
  if (data.length !== 2) {
    throw new Error("pre_shared_key: invalid selected_identity");
  }
  return data.readUInt16BE(0);
}
