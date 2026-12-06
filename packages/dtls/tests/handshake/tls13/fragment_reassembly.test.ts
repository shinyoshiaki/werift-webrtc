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
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { serializePlaintextRecord } from "../../../src/record/v1_3/record";
import { certPem, keyPem } from "../../fixture";
import {
  connectDtls13PairedPair,
  createDtls13Reassembler,
  createLargeClientHelloHandshake,
  dtls13Engine,
  echoBothWays,
  encryptedHandshakeRecord,
  encryptedHandshakeRecordWithNumber,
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

  /** Fill the server's buffer with partial messages seqAhead 3.. (one record each). */
  const fillBuffer = async (
    pair: Awaited<ReturnType<typeof connectDtls13PairedPair>>,
    count: number,
  ) => {
    for (let i = 0; i < count; i++) {
      await pair.clientTransport.send(
        encryptedHandshakeRecord(
          pair.client,
          futureFragment(pair.server, { seqAhead: 3 + i }),
        ),
      );
    }
    await settlePairedTransport();
  };

  /** Free one buffer slot: the unfragmented message `seqAhead` removes its partial copy. */
  const freeOneSlot = async (
    pair: Awaited<ReturnType<typeof connectDtls13PairedPair>>,
    seqAhead: number,
  ) => {
    await pair.clientTransport.send(
      encryptedHandshakeRecord(
        pair.client,
        futureFragment(pair.server, { seqAhead, start: 0, end: 600 }),
      ),
    );
    await settlePairedTransport();
  };

  test("a record whose fragment the full buffer refused is not ACKed, and its retransmission with the same record number is buffered once a slot frees", async () => {
    // Arrange
    // 部分メッセージで満杯（8 件）の server と、9 件目の断片を運ぶ暗号化レコード
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    await fillBuffer(pair, MAX_FRAGMENT_BUFFER_MESSAGES);
    const target = encryptedHandshakeRecordWithNumber(pair.client, [
      futureFragment(pair.server, {
        seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES,
      }),
    ]);
    try {
      // Act
      // 満杯の状態でレコードを送る
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();
      const sizeWhenFull = server.reassembler.size;
      const ackedWhenFull = server.wasHandshakeRecordAccepted(
        target.epoch,
        target.sequenceNumber,
      );
      // 1 件分を空けてから、同じレコード（同じレコード番号・同じバイト列）を再送する
      await freeOneSlot(pair, 3);
      const sizeAfterFree = server.reassembler.size;
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();
      const echoed = await echoBothWays(pair, pair.seen);

      // Assert
      // 満杯のときは断片を捨て、そのレコードを ACK 対象にしない
      expect(sizeWhenFull).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(ackedWhenFull).toBe(false);
      // 再送は replay として捨てられず、空いた枠に入って ACK 対象になる
      expect(sizeAfterFree).toBe(MAX_FRAGMENT_BUFFER_MESSAGES - 1);
      expect(server.reassembler.size).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(
        server.wasHandshakeRecordAccepted(target.epoch, target.sequenceNumber),
      ).toBe(true);
      // 接続は保たれる
      expect(pair.seen.serverErrors).toEqual([]);
      expect(echoed.server?.toString()).toBe("ping");
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a record with two fragments, one refused by the full buffer, is not ACKed and its retransmission buffers both", async () => {
    // Arrange
    // 部分メッセージ 7 件の server と、8 件目・9 件目の断片を 1 レコードに入れた暗号化レコード
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    await fillBuffer(pair, MAX_FRAGMENT_BUFFER_MESSAGES - 1);
    const target = encryptedHandshakeRecordWithNumber(pair.client, [
      futureFragment(pair.server, {
        seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES - 1,
      }),
      futureFragment(pair.server, {
        seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES,
      }),
    ]);
    try {
      // Act
      // 1 つ目だけが入り 2 つ目が満杯で捨てられる状態でレコードを送る
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();
      const sizeAfterFirst = server.reassembler.size;
      const ackedAfterFirst = server.wasHandshakeRecordAccepted(
        target.epoch,
        target.sequenceNumber,
      );
      // 1 件分を空けてから同じレコードを再送する
      await freeOneSlot(pair, 3);
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();

      // Assert
      // 一部の断片を捨てたレコードは ACK 対象にしない
      expect(sizeAfterFirst).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(ackedAfterFirst).toBe(false);
      // 再送で両方の断片がバッファに入り（1 つ目は重複としてまとまる）、レコードが ACK 対象になる
      expect(server.reassembler.size).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(
        server.wasHandshakeRecordAccepted(target.epoch, target.sequenceNumber),
      ).toBe(true);
      expect(pair.seen.serverErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a record with an empty fragment of a partial message is ACKed", async () => {
    // Arrange
    // 未処理の message_seq で長さ 0 の断片と通常の断片を 1 レコードに入れる
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    const target = encryptedHandshakeRecordWithNumber(pair.client, [
      futureFragment(pair.server, { start: 100, end: 100 }),
      futureFragment(pair.server, { seqAhead: 4 }),
    ]);
    try {
      // Act
      // レコードを送る
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();

      // Assert
      // 空の断片は何も捨てていないので、レコードは ACK 対象になる
      expect(
        server.wasHandshakeRecordAccepted(target.epoch, target.sequenceNumber),
      ).toBe(true);
      expect(server.reassembler.size).toBe(1);
      expect(pair.seen.serverErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("an authenticated fragment of a processed message with a range beyond its length is fatal", async () => {
    // Arrange
    // 処理済みの message_seq で、length=1・offset=1・fragment_length=1（範囲外）の断片
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    const broken = new FragmentedHandshake(
      HandshakeType.finished_20,
      1,
      server.nextReceiveSeq - 1,
      1,
      1,
      Buffer.from([0]),
    );
    const sendAck = vi.spyOn(server, "sendAck");
    try {
      // Act
      // 暗号化レコードで送る
      await pair.clientTransport.send(
        encryptedHandshakeRecord(pair.client, broken),
      );
      await settlePairedTransport();

      // Assert
      // 処理済みの重複扱い（再 ACK）にせず、構造不正として致命的エラーで終わる
      expect(pair.seen.serverErrors.length).toBeGreaterThan(0);
      expect(server.closed).toBe(true);
      expect(sendAck).not.toHaveBeenCalled();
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

  test("a datagram of replayed handshake records with the same record numbers is re-ACKed once, listing every record", async () => {
    // Arrange
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    const fragment = futureFragment(pair.server, {
      seqAhead: -1,
      msg_type: HandshakeType.finished_20,
    });
    // 処理済みメッセージの断片を載せた暗号化レコード 3 件（番号付き）
    const records = Array.from({ length: 3 }, () =>
      encryptedHandshakeRecordWithNumber(pair.client, [fragment]),
    );
    const datagram = Buffer.concat(records.map((r) => r.record));
    // 1 回目の datagram で 3 件を受理済み（ACK 済み）にしておく
    await pair.clientTransport.send(datagram);
    await settlePairedTransport();
    const ackedLists: { epoch: number; sequenceNumber: number }[][] = [];
    const originalSendAck = server.sendAck.bind(server);
    vi.spyOn(server, "sendAck").mockImplementation(async (opts) => {
      ackedLists.push(
        server.receivedRecordNumbers.map(({ epoch, sequenceNumber }) => ({
          epoch,
          sequenceNumber,
        })),
      );
      return originalSendAck(opts);
    });
    try {
      // Act
      // 同じ datagram（同じバイト・同じレコード番号）をそのまま再送する
      await pair.clientTransport.send(datagram);
      await settlePairedTransport();

      // Assert
      // replay の 3 件は datagram の終わりに 1 回の ACK へまとめられ、3 件すべてを含む
      expect(ackedLists).toHaveLength(1);
      expect(ackedLists[0]).toEqual(
        expect.arrayContaining(
          records.map(({ epoch, sequenceNumber }) => ({
            epoch,
            sequenceNumber,
          })),
        ),
      );
      expect(pair.seen.serverErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("an epoch-0 ClientHello record the full buffer refused is reassembled when it is resent with the same record number", async () => {
    // Arrange
    // cookie 交換前の server と、別の送信元の部分 ClientHello で満杯（8 件）の再構成バッファ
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
    for (let i = 0; i < MAX_FRAGMENT_BUFFER_MESSAGES; i++) {
      const length = 600 + i;
      const partial = sliceHandshake(
        new FragmentedHandshake(
          HandshakeType.client_hello_1,
          length,
          0,
          0,
          length,
          Buffer.alloc(length, 0x5a),
        ),
        0,
        200,
      );
      await server.handleDatagram(
        serializePlaintextRecord(
          ContentType.handshake,
          0,
          i,
          partial.serialize(),
        ),
        ["127.0.0.2", 40_000 + i],
      );
    }
    const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
    const [first] = fragmentHandshake(hello, 200);
    const target = serializePlaintextRecord(
      ContentType.handshake,
      0,
      100,
      first!.serialize(),
    );
    const source: [string, number] = ["127.0.0.1", 50_000];
    try {
      // Act
      // 満杯の状態で ClientHello の先頭断片を運ぶ epoch 0 のレコードを送る
      await server.handleDatagram(target, source);
      const sizeWhenFull = server.reassembler.size;
      // 部分メッセージが失効して枠が空いた後、同じレコード（同じレコード番号・同じバイト列）を再送する
      server.reassembler.clear();
      await server.handleDatagram(target, source);

      // Assert
      // 満杯のときは捨て、再送は replay として捨てられずに再構成に回る（epoch 0 は replay window を使わない）
      expect(sizeWhenFull).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(server.reassembler.size).toBe(1);
    } finally {
      server.close();
      transport.close();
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
