import * as dgram from "node:dgram";
import type { Options } from "multicast-dns";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMulticastDns, MdnsLookup } from "../../src/dns/lookup";
import { trackUncaught } from "./interfaceEnumerationUtils";

// multicast-dns は exclusive を渡せないため、werift が渡す socket の bind で付ける。
let crash: ReturnType<typeof trackUncaught>;
beforeEach(() => {
  crash = trackUncaught();
});
afterEach(() => crash.dispose());

/** `options` で mDNS socket を作り、socket の bind に渡された引数を返す。 */
function bindArguments(options: Options) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const bind = vi.spyOn(socket, "bind").mockReturnValue(socket);
  createMulticastDns({ ...options, socket }).destroy();
  return bind.mock.calls.map(([target]) => target);
}

describe("mDNS socket bind", () => {
  test("binds exclusively with the port, bind and interface options of multicast-dns", () => {
    // Act / Assert: 既定は 0.0.0.0:5353。
    const exclusive = true;
    expect(bindArguments({})).toEqual([
      { port: 5353, address: "0.0.0.0", exclusive },
    ]);

    // Act / Assert: port / bind の指定を使い、multicast: false でも bind する。
    expect(
      bindArguments({ port: 5454, bind: "127.0.0.1", multicast: false }),
    ).toEqual([{ port: 5454, address: "127.0.0.1", exclusive }]);

    // Act / Assert: bind が undefined なら interface を使う。
    expect(bindArguments({ bind: undefined, interface: "127.0.0.1" })).toEqual([
      { port: 5353, address: "127.0.0.1", exclusive },
    ]);

    // Act / Assert: bind: false と port: 0 では bind しない。
    expect(bindArguments({ bind: false })).toEqual([]);
    expect(bindArguments({ port: 0 })).toEqual([]);
  });

  test('"ready" is emitted only once the socket listens', async () => {
    // Arrange: ready の時点の socket の状態を記録する。
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const events: string[] = [];
    socket.once("listening", () => events.push("listening"));
    const instance = createMulticastDns({
      socket,
      port: 20000 + (process.pid % 20000),
      bind: "127.0.0.1",
      multicast: false,
    });

    // Act: ready を待つ。
    const address = await new Promise<string>((resolve) =>
      instance.once("ready", () => {
        events.push("ready");
        resolve(socket.address().address);
      }),
    );

    // Assert: bind が済んでから ready になる。
    expect(address).toBe("127.0.0.1");
    expect(events).toEqual(["listening", "ready"]);
    await new Promise<void>((resolve) => instance.destroy(resolve));
  });

  test('a failed bind emits "error" and never "ready"', async () => {
    // Arrange: 使用中のポートを用意する。
    const used = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => used.bind(0, "127.0.0.1", resolve));
    const instance = createMulticastDns({
      port: used.address().port,
      bind: "127.0.0.1",
      reuseAddr: false,
    });
    const ready = vi.fn();
    instance.on("ready", ready);

    try {
      // Act: bind の失敗を待つ。
      const error = await new Promise((resolve) =>
        instance.once("error", resolve),
      );
      await new Promise((resolve) => setImmediate(resolve));

      // Assert: ready は出ない。
      expect(error).toMatchObject({ code: "EADDRINUSE" });
      expect(ready).not.toHaveBeenCalled();
    } finally {
      instance.destroy();
      used.close();
    }
  });

  test.each([
    { code: "EADDRINUSE", bind: "127.0.0.1" },
    // multicast-dns 自身は warning にしかしないエラー。
    { code: "EADDRNOTAVAIL", bind: "192.0.2.1" },
  ])(
    "a bind failing with $code rejects pending and later lookups",
    async ({ code, bind }) => {
      // Arrange: 使用中のポートを用意する。
      const used = dgram.createSocket("udp4");
      await new Promise<void>((resolve) => used.bind(0, "127.0.0.1", resolve));
      const { port } = used.address();
      const lookup = new MdnsLookup(() =>
        createMulticastDns({ port, bind, reuseAddr: false }),
      );

      try {
        // Act / Assert: bind の失敗が待機中の lookup を reject する。
        await expect(lookup.lookup("a.local")).rejects.toMatchObject({
          message: "mDNS lookup unavailable",
          cause: { code },
        });

        // Act / Assert: 以後の lookup も待たずに reject し、uncaught は起きない。
        await expect(lookup.lookup("b.local")).rejects.toThrow("unavailable");
        expect(crash.uncaught).toEqual([]);
      } finally {
        lookup.close();
        used.close();
      }
    },
  );
});
