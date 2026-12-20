import { StunProtocol } from "../../src/stun/protocol";
import { createLoopbackStunProtocol } from "../utils";

describe("StunProtocol transport errors", () => {
  test("a UDP socket error does not escape as an uncaught exception", async () => {
    // Arrange: loopback に bind した StunProtocol を用意する。
    const protocol = await createLoopbackStunProtocol();
    const error = Object.assign(new Error("recvmsg ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });

    try {
      // Act: Bun が ICMP port unreachable で出す error 相当を socket に emit する。
      const emit = () => protocol.transport.socket.emit("error", error);

      // Assert: 例外にならず、transport は開いたまま使える。
      expect(emit).not.toThrow();
      expect(protocol.transport.closed).toBe(false);
    } finally {
      await protocol.close();
    }
  });
});

describe("StunProtocol.sendData with a transport that throws synchronously", () => {
  test("a confirmed send that throws a path-broken error reports the broken path and resolves for an IP address, as a rejection does", async () => {
    // Arrange: 確認付きの送信で同期的に EHOSTUNREACH を投げる transport
    const protocol = new StunProtocol();
    const error = Object.assign(new Error("unreachable"), {
      code: "EHOSTUNREACH",
    });
    (protocol as any).transport = {
      closed: false,
      send: () => {
        throw error;
      },
    };
    const broken: unknown[] = [];
    protocol.onPathBroken.subscribe((addr, err) => broken.push([addr, err]));

    // Act: IP アドレス宛てにデータを送る（最初の送信は確認付き）
    const sending = protocol.sendData(Buffer.from("x"), ["192.0.2.1", 9]);

    // Assert: 例外は投げられず resolve し、経路断が通知される
    await expect(sending).resolves.toBeUndefined();
    expect(broken).toEqual([[["192.0.2.1", 9], error]]);
  });
});
