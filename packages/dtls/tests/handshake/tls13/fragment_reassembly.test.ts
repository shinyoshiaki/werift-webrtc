import { afterEach, describe, expect, test, vi } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { Dtls13Connection } from "../../../src/engine/v1_3/connection";
import {
  MAX_FRAGMENT_BUFFER_BYTES,
  MAX_FRAGMENT_BUFFER_MESSAGES,
  MAX_FRAGMENT_RANGES_PER_MESSAGE,
  MAX_HS_MESSAGE_BYTES,
} from "../../../src/engine/v1_3/types";
import { HandshakeType } from "../../../src/handshake/const";
import { DtlsRandom } from "../../../src/handshake/random";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { certPem, keyPem } from "../../fixture";
import {
  connectDtls13PairedPair,
  createDtls13Reassembler,
  createLargeClientHelloHandshake,
  dtls13Engine,
  echoBothWays,
  encryptedHandshakeRecord,
  fragmentHandshake,
  seededLoss,
  settlePairedTransport,
  sliceHandshake,
} from "../../utils";

/**
 * DTLS 1.3 handshake reassembly (src/engine/v1_3/record-rx.ts `reassemble`,
 * the shared `HandshakeReassembler`): a peer that retransmits, duplicates or
 * re-fragments is never cut off, and abusive input stays within the limits.
 */
describe("DTLS 1.3 fragment reassembly", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A partial fragment (`[start, end)` of a `length`-byte message) whose
   * message_seq is `seqAhead` past the next one `receiver` expects.
   */
  const futureFragment = (
    receiver: Parameters<typeof dtls13Engine>[0],
    { seqAhead = 3, length = 600, start = 0, end = 200, msg_type = 4 } = {},
  ) => {
    const message_seq = dtls13Engine(receiver).nextReceiveSeq + seqAhead;
    const body = Buffer.alloc(length, 0x5a);
    return sliceHandshake(
      new FragmentedHandshake(msg_type, length, message_seq, 0, length, body),
      start,
      end,
    );
  };

  test("a connected pair survives the same encrypted fragment retransmitted 70 times", async () => {
    // Arrange
    const pair = await connectDtls13PairedPair();
    const fragment = futureFragment(pair.server);
    try {
      // Act
      // 同じ断片を、毎回新しいレコード番号で暗号化して 70 回送る（再送の重複）
      for (let i = 0; i < 70; i++) {
        await pair.clientTransport.send(
          encryptedHandshakeRecord(pair.client, fragment),
        );
      }
      await settlePairedTransport();
      const echoed = await echoBothWays(pair, pair.seen);

      // Assert
      // 切断されずにデータが往復する（旧実装は 64 断片目で HandshakeFailure を送って切断していた）
      expect(pair.seen.serverErrors).toEqual([]);
      expect(pair.seen.clientErrors).toEqual([]);
      expect(echoed.server?.toString()).toBe("ping");
      expect(echoed.client?.toString()).toBe("ping");
      // 重複は 1 範囲にまとまり、部分メッセージは 1 件だけ残る
      expect(dtls13Engine(pair.server).reassembler.size).toBe(1);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a fragment of an already processed message is not buffered and is re-ACKed once per datagram", async () => {
    // Arrange
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    const processedSeq = server.nextReceiveSeq - 1;
    const fragment = futureFragment(pair.server, {
      seqAhead: -1,
      msg_type: HandshakeType.finished_20,
    });
    expect(fragment.message_seq).toBe(processedSeq);
    const sendAck = vi.spyOn(server, "sendAck");
    try {
      // Act
      // 処理済みメッセージ（client Finished）の断片を 5 レコード、1 datagram にまとめて送る
      const datagram = Buffer.concat(
        Array.from({ length: 5 }, () =>
          encryptedHandshakeRecord(pair.client, fragment),
        ),
      );
      await pair.clientTransport.send(datagram);
      await settlePairedTransport();

      // Assert
      // バッファに入らず、ACK は datagram あたり 1 回だけ送られる
      expect(server.reassembler.size).toBe(0);
      expect(sendAck).toHaveBeenCalledTimes(1);
      expect(pair.seen.serverErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a fragmented new ClientHello1 of an unassociated server is still reassembled", async () => {
    // Arrange
    const transport = await UdpTransport.init("udp4");
    const server = new Dtls13Connection(
      {
        transport,
        cert: certPem,
        key: keyPem,
        addressValidation: "dtls-cookie",
      },
      SessionType.SERVER,
    );
    // 先行する別の送信元の ClientHello1 を処理済みにした状態（cookie 交換前）
    server.nextReceiveSeq = 1;
    server.hsPhase = "wait_client_hello";
    const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
    const [first] = fragmentHandshake(hello, 200);
    try {
      // Act
      // message_seq 0 の新しい ClientHello1 の先頭断片を受ける
      await server.processHandshakeBytes(first!.serialize(), 0);

      // Assert
      // 別の送信元の新しい試行なので、処理済み扱いにせず再構成に回す
      expect(server.reassembler.size).toBe(1);
    } finally {
      server.close();
    }
  });

  test.each([
    ["fragments with a gap after every byte", "gaps"],
    ["more incomplete messages than the buffer holds", "messages"],
  ] as const)(
    "abusive input (%s) does not cut the connection and the buffer stays within its limits",
    async (_, kind) => {
      // Arrange
      const pair = await connectDtls13PairedPair();
      const server = dtls13Engine(pair.server);
      const fragments =
        kind === "gaps"
          ? Array.from(
              { length: MAX_FRAGMENT_RANGES_PER_MESSAGE * 3 },
              (_, i) =>
                futureFragment(pair.server, {
                  length: 4096,
                  start: i * 2,
                  end: i * 2 + 1,
                }),
            )
          : Array.from({ length: MAX_FRAGMENT_BUFFER_MESSAGES * 3 }, (_, i) =>
              futureFragment(pair.server, {
                seqAhead: 3 + i,
                length: MAX_HS_MESSAGE_BYTES,
                end: 100,
              }),
            );
      let maxSize = 0;
      let maxBytes = 0;
      const add = server.reassembler.addFrom.bind(server.reassembler);
      vi.spyOn(server.reassembler, "addFrom").mockImplementation((...args) => {
        const result = add(...args);
        maxSize = Math.max(maxSize, server.reassembler.size);
        maxBytes = Math.max(maxBytes, server.reassembler.bufferedBytes);
        return result;
      });
      try {
        // Act
        // 範囲を細かく空けた断片、または未完了メッセージを大量に送る
        for (const fragment of fragments) {
          await pair.clientTransport.send(
            encryptedHandshakeRecord(pair.client, fragment),
          );
        }
        await settlePairedTransport();
        const echoed = await echoBothWays(pair, pair.seen);

        // Assert
        // 接続は切れずにデータが往復する
        expect(pair.seen.serverErrors).toEqual([]);
        expect(echoed.server?.toString()).toBe("ping");
        // バッファは常に上限（8 件 / 128 KiB）の内側にある
        expect(maxSize).toBeGreaterThan(0);
        expect(maxSize).toBeLessThanOrEqual(MAX_FRAGMENT_BUFFER_MESSAGES);
        expect(maxBytes).toBeLessThanOrEqual(MAX_FRAGMENT_BUFFER_BYTES);
      } finally {
        pair.client.close();
        pair.server.close();
      }
    },
  );

  test.each([60, 100, 256, 576, 1200])(
    "the hybrid ClientHello / ServerHello fit the range limit under loss, reordering, duplicates and re-fragmentation (mtu %i)",
    (mtu) => {
      // Arrange
      // hybrid の ClientHello（約 1.5 KB）と ServerHello（約 1.2 KB）の大きさ
      const messages = [1600, 1250].map((length, seq) => {
        const body = Buffer.alloc(length);
        for (let i = 0; i < length; i++) body[i] = (i * 31 + seq) & 0xff;
        return new FragmentedHandshake(
          seq === 0
            ? HandshakeType.client_hello_1
            : HandshakeType.server_hello_2,
          length,
          seq,
          0,
          length,
          body,
        );
      });
      // epoch 0 の平文レコード（13 B）とハンドシェイクヘッダ（12 B）を除いた断片長
      const fragmentSizes = [mtu - 25, Math.max(10, mtu - 41), mtu - 25 + 7];

      for (const [index, message] of messages.entries()) {
        const reassembler = createDtls13Reassembler();
        const lose = seededLoss(0.3, mtu * 10 + index);
        let completed: FragmentedHandshake | undefined;
        let discarded = false;

        // Act
        // 送信ごとに境界を変えて、ロス・逆順・重複を混ぜた再送を完成するまで繰り返す
        for (let round = 0; round < 30 && !completed; round++) {
          const size = fragmentSizes[round % fragmentSizes.length]!;
          const sent = fragmentHandshake(message, size).filter(() => !lose());
          const delivered = [...sent.reverse(), ...sent.slice(0, 3)];
          for (const fragment of delivered) {
            const sizeBefore = completed ? 0 : reassembler.size;
            const result = reassembler.add(fragment);
            if (result) {
              completed = result;
              break;
            }
            if (sizeBefore === 1 && reassembler.size === 0) discarded = true;
          }
        }

        // Assert
        // 範囲数の上限で破棄されることなく、元のメッセージが完成する
        expect(discarded).toBe(false);
        expect(completed?.serialize()).toEqual(message.serialize());
      }
    },
  );
});
