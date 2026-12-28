import { vi } from "vitest";
import type { SctpAssociation } from "../src/sctp";
import type { SCTP } from "../src/socket";
import type { SCTP as BaselineSCTP } from "./baseline/sctp";

/** The parts of a `SctpAssociation` (`src/association/`). */
const PARTS = [
  "context",
  "rtt",
  "congestion",
  "receiver",
  "outbound",
  "sender",
  "reset",
  "transmission",
] as const;

/** The part of `association` that has the member `key`, or itself. */
function ownerOf(association: any, key: PropertyKey): any {
  const { waiters } = association.outbound;
  for (const part of [...PARTS.map((name) => association[name]), waiters]) {
    if (key in part && !(key in Object.prototype)) return part;
  }
  return association;
}

/**
 * Arrange / Act: a `SctpAssociation` with the members of its parts, private
 * ones too, as if they were its own. Reads, writes and `vi.spyOn` act on the
 * part that has the member.
 */
export function associationInternals(association: SctpAssociation): any {
  return new Proxy(association as any, {
    get(target, key) {
      const owner = ownerOf(target, key);
      const value = Reflect.get(owner, key);
      return typeof value === "function" && !vi.isMockFunction(value)
        ? value.bind(owner)
        : value;
    },
    set: (target, key, value) => Reflect.set(ownerOf(target, key), key, value),
    has: (target, key) => key in ownerOf(target, key),
    getOwnPropertyDescriptor: (target, key) =>
      Reflect.getOwnPropertyDescriptor(ownerOf(target, key), key),
    defineProperty: (target, key, descriptor) =>
      Reflect.defineProperty(ownerOf(target, key), key, descriptor),
    deleteProperty: (target, key) =>
      Reflect.deleteProperty(ownerOf(target, key), key),
  });
}

/**
 * Arrange / Act: the internals of an endpoint. State is read and written on
 * its `SctpAssociation` or the part that has it; a protocol step (`transmit()`, `timer3Expired()`,
 * `receiveSackChunk(...)`) runs as an operation of the `SCTP`, so its events
 * and packets go out as in production. When the step left sends pending in the
 * transport, the result is the promise of their completion. `handleData` and
 * `transport` are those of the `SCTP`. The frozen SCTP (`baseline/`) has no
 * association: it is returned itself.
 */
export function internalsOf(sctp: SCTP | BaselineSCTP): any {
  const host = sctp as any;
  if (!host.association) return host;
  const association = associationInternals(host.association);
  return new Proxy(association, {
    get(_, key) {
      if (key === "handleData") return (data: Buffer) => host.handleData(data);
      if (key === "transport") return host.transport;
      const value = Reflect.get(association, key);
      if (typeof value !== "function" || vi.isMockFunction(value)) return value;
      return (...args: unknown[]) => {
        let result: unknown;
        const outcome = host.operate(() => {
          result = value(...args);
        });
        return outcome ? host.settle(outcome) : result;
      };
    },
  });
}
