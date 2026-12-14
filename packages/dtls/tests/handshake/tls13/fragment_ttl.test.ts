import { afterEach, describe, expect, test, vi } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { Dtls13Connection } from "../../../src/engine/v1_3/connection";
import {
  AUTHENTICATED_FRAGMENT_TTL_MS,
  FRAGMENT_TTL_MS,
} from "../../../src/engine/v1_3/types";
import { HandshakeType } from "../../../src/handshake/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { computeDtlsRtoMs } from "../../../src/retransmission";
import { certPem, keyPem } from "../../fixture";
import { dtls13Options } from "../../hybrid13";
import {
  connectDtlsPair,
  createDtlsPair,
  dtls13Engine,
  observeDtlsPair,
  waitUntil,
} from "../../utils";

/**
 * Fragment buffer accounting of the DTLS 1.3 engine: a partial message
 * reserves its full length; expiry (from the first fragment: FRAGMENT_TTL_MS
 * at epoch 0, AUTHENTICATED_FRAGMENT_TTL_MS in an authenticated epoch) frees
 * it.
 */
describe("security bounds: fragment TTL accounting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("expired incomplete epoch-0 fragments free reserved bytes", async () => {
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
    const incomplete = server.reassemble(fragment(0, 0xab), 0);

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
    const next = server.reassemble(fragment(1, 0xcd), 0);

    // Assert: 新しいエントリだけが全長分を確保する
    expect(next.complete).toBeNull();
    expect(server.reassembler.bufferedBytes).toBe(total);

    server.close();
  });

  test("AUTHENTICATED_FRAGMENT_TTL_MS covers werift's whole retransmission schedule", async () => {
    // Arrange: RTT 未知（初期 RTO）の DTLS 1.3 接続
    const transport = await UdpTransport.init("udp4");
    const connection = new Dtls13Connection(
      { transport, cert: certPem, key: keyPem, addressValidation: "none" },
      SessionType.SERVER,
    );
    try {
      // Act: 初回送信から再送が尽きて失敗するまでの RTO を合計する
      let span = 0;
      for (let count = 0; count <= connection.maxRetransmit; count++) {
        span += computeDtlsRtoMs({
          rttMs: 0,
          retransmitCount: count,
          useSrtpProfile: false,
        });
      }

      // Assert: 再送が続く間（363 秒）は ACK 済みの断片を持つ部分メッセージが失効しない
      expect(span).toBe(363_000);
      expect(AUTHENTICATED_FRAGMENT_TTL_MS).toBeGreaterThan(span);
    } finally {
      connection.close();
      transport.close();
    }
  });

  test("an authenticated partial message outlives FRAGMENT_TTL_MS and expires after AUTHENTICATED_FRAGMENT_TTL_MS", async () => {
    // Arrange: 認証済みの epoch 2 で前半だけ届いた部分メッセージ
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
    const half = (start: number, fill: number) =>
      new FragmentedHandshake(
        HandshakeType.certificate_11,
        total,
        0,
        start,
        50,
        Buffer.alloc(50, fill),
      );
    server.reassemble(half(0, 0xab), 2);
    try {
      // Act: epoch 0 の寿命を過ぎてから掃除する
      now += FRAGMENT_TTL_MS + 1;
      server.evictExpiredFragments();
      const sizeAfterShortTtl = server.reassembler.size;
      // Act: 認証済み epoch の寿命も過ぎてから掃除する
      now += AUTHENTICATED_FRAGMENT_TTL_MS;
      server.evictExpiredFragments();

      // Assert: ACK 済みの断片は epoch 0 の寿命では消えず、認証済み epoch の寿命を過ぎると消える
      expect(sizeAfterShortTtl).toBe(1);
      expect(server.reassembler.size).toBe(0);
      expect(server.reassembler.bufferedBytes).toBe(0);
    } finally {
      server.close();
    }
  });

  test("an authenticated partial message whose missing fragment arrives after FRAGMENT_TTL_MS still completes", async () => {
    // Arrange: mtu 300 で server の暗号化フライト（Certificate など）を複数 datagram に分ける。
    // 各送信回（epoch 0 の ServerHello から始まる）の 4 番目の datagram（Certificate の途中）を落とし続け、
    // client が残りの断片を受けて ACK し、server の再送待ちがその 1 datagram 分だけになるまで待つ
    let offset = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const pair = createDtlsPair({
      client: dtls13Options(undefined, { mtu: 300 }),
      server: dtls13Options(undefined, { mtu: 300 }),
    });
    const client = dtls13Engine(pair.client);
    const server = dtls13Engine(pair.server);
    let dropping = true;
    let indexInRound = 0;
    let firstRoundRecords = 0;
    pair.serverTransport.impair = (data) => {
      if (data[0] === 22 && data.readUInt16BE(3) === 0) indexInRound = 0;
      const index = indexInRound++;
      return dropping && index === 3 ? [] : [data];
    };
    const seen = observeDtlsPair(pair);
    const connected = connectDtlsPair(pair);
    try {
      // Act: 部分 ACK で server の再送待ちが減るまで待つ（client は受けた断片を ACK 済み）
      await waitUntil(() => {
        firstRoundRecords = Math.max(
          firstRoundRecords,
          server.pendingFlightRecords.length,
        );
        return (
          client.reassembler.size > 0 &&
          server.pendingFlightRecords.length > 0 &&
          server.pendingFlightRecords.length < firstRoundRecords
        );
      }, 10_000);
      // Act: 時計を FRAGMENT_TTL_MS より進めてから、落としていた datagram を通す（次の再送で届く）
      offset += FRAGMENT_TTL_MS + 5_000;
      dropping = false;
      await connected;

      // Assert: ACK 済みの断片が失効せず、遅れて届いた残りでハンドシェイクが終わる
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      expect(pair.client.isDtls13).toBe(true);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 30_000);
});
