import { afterEach, describe, expect, test, vi } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { Dtls13Connection } from "../../../src/engine/v1_3/connection";
import { FRAGMENT_TTL_MS } from "../../../src/engine/v1_3/types";
import { HandshakeType } from "../../../src/handshake/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { certPem, keyPem } from "../../fixture";

/**
 * Fragment buffer accounting of the DTLS 1.3 engine: a partial message
 * reserves its full length; expiry (FRAGMENT_TTL_MS from the first fragment)
 * frees it.
 */
describe("security bounds: fragment TTL accounting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("expired incomplete fragments free reserved bytes", async () => {
    // Arrange: 前提を準備する
    const transport = await UdpTransport.init("udp4");
    const server = new Dtls13Connection(
      {
        transport,
        cert: certPem,
        key: keyPem,
        addressValidation: "none",
      },
      SessionType.SERVER,
    );
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const total = 100;
    const fragment = (message_seq: number, fill: number) =>
      new FragmentedHandshake(
        HandshakeType.certificate_11,
        total,
        message_seq,
        0,
        40,
        Buffer.alloc(40, fill),
      );

    // Act: 前半だけの断片を再構成に渡す
    const incomplete = server.reassemble(fragment(0, 0xab), 2);

    // Assert: 未完成のまま全長分を確保する
    expect(incomplete).toEqual({ complete: null, buffered: true });
    expect(server.reassembler.size).toBe(1);
    expect(server.reassembler.bufferedBytes).toBe(total);

    // Act: 寿命を過ぎてから期限切れの掃除を行う
    now += FRAGMENT_TTL_MS + 1;
    server.evictExpiredFragments();

    // Assert: エントリと確保バイト数が解放される
    expect(server.reassembler.size).toBe(0);
    expect(server.reassembler.bufferedBytes).toBe(0);

    // Act: 別メッセージの断片を渡す
    const next = server.reassemble(fragment(1, 0xcd), 2);

    // Assert: 新しいエントリだけが全長分を確保する
    expect(next.complete).toBeNull();
    expect(server.reassembler.bufferedBytes).toBe(total);

    server.close();
  });
});
