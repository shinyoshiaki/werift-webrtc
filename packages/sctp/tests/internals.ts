import { vi } from "vitest";
import type { SCTP } from "../src/socket";
import type { SCTP as BaselineSCTP } from "./baseline/sctp";

/**
 * Arrange / Act: the internals of an endpoint. State is read and written on
 * its `SctpAssociation`; a protocol step (`transmit()`, `timer3Expired()`,
 * `receiveSackChunk(...)`) runs as an operation of the `SCTP`, so its events
 * and packets go out as in production. When the step left sends pending in the
 * transport, the result is the promise of their completion. `handleData` and
 * `transport` are those of the `SCTP`. The frozen SCTP (`baseline/`) has no
 * association: it is returned itself.
 */
export function internalsOf(sctp: SCTP | BaselineSCTP): any {
  const host = sctp as any;
  if (!host.association) return host;
  return new Proxy(host.association, {
    get(association, key) {
      if (key === "handleData") return (data: Buffer) => host.handleData(data);
      if (key === "transport") return host.transport;
      const value = Reflect.get(association, key);
      if (typeof value !== "function" || vi.isMockFunction(value)) return value;
      return (...args: unknown[]) => {
        let result: unknown;
        const outcome = host.operate(() => {
          result = value.apply(association, args);
        });
        return outcome ? host.settle(outcome) : result;
      };
    },
  });
}
