import { afterEach, describe, expect, test, vi } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { Dtls13Connection } from "../../../src/engine/v1_3/connection";
import {
  MAX_ACK_RECORD_NUMBERS,
  MAX_FRAGMENT_BUFFER_BYTES,
  MAX_FRAGMENT_BUFFER_MESSAGES,
  MAX_FRAGMENT_RANGES_PER_MESSAGE,
  MAX_HS_MESSAGE_BYTES,
} from "../../../src/engine/v1_3/types";
import { HandshakeType } from "../../../src/handshake/const";
import { DtlsAck } from "../../../src/handshake/message/tls13/ack";
import { DtlsRandom } from "../../../src/handshake/random";
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { serializePlaintextRecord } from "../../../src/record/v1_3/record";
import { certPem, keyPem } from "../../fixture";
import { dtls13Options } from "../../hybrid13";
import {
  connectDtls13PairedPair,
  connectDtlsPair,
  createDtls13Reassembler,
  createDtlsPair,
  createLargeClientHelloHandshake,
  dtls13Engine,
  echoBothWays,
  encryptedHandshakeRecord,
  encryptedHandshakeRecordWithNumber,
  fragmentHandshake,
  seededLoss,
  settlePairedTransport,
  sliceHandshake,
  waitUntil,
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

  test("a record whose fragment the full buffer refused is not ACKed, and the content retransmitted in a new record is buffered once a slot frees", async () => {
    // Arrange
    // 部分メッセージで満杯（8 件）の server と、9 件目の断片を運ぶ暗号化レコード
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    await fillBuffer(pair, MAX_FRAGMENT_BUFFER_MESSAGES);
    const fragment = futureFragment(pair.server, {
      seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES,
    });
    const target = encryptedHandshakeRecordWithNumber(pair.client, [fragment]);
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
      // 1 件分を空け、同じレコード（同じレコード番号）を再送する
      await freeOneSlot(pair, 3);
      const sizeAfterFree = server.reassembler.size;
      await pair.clientTransport.send(target.record);
      await settlePairedTransport();
      const sizeAfterReplay = server.reassembler.size;
      // 送信側の再送と同じく、同じ内容を新しいレコード番号で送る（RFC 9147 §5.2）
      const resent = encryptedHandshakeRecordWithNumber(pair.client, [
        fragment,
      ]);
      await pair.clientTransport.send(resent.record);
      await settlePairedTransport();
      const echoed = await echoBothWays(pair, pair.seen);

      // Assert
      // 満杯のときは断片を捨て、そのレコードを ACK 対象にしない
      expect(sizeWhenFull).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(ackedWhenFull).toBe(false);
      expect(sizeAfterFree).toBe(MAX_FRAGMENT_BUFFER_MESSAGES - 1);
      // 同じレコード番号の再受信は replay として捨てる（RFC 9147 §4.5.1）
      expect(sizeAfterReplay).toBe(MAX_FRAGMENT_BUFFER_MESSAGES - 1);
      expect(
        server.wasHandshakeRecordAccepted(target.epoch, target.sequenceNumber),
      ).toBe(false);
      // 新しいレコード番号の再送は空いた枠に入り、ACK 対象になる
      expect(server.reassembler.size).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(
        server.wasHandshakeRecordAccepted(resent.epoch, resent.sequenceNumber),
      ).toBe(true);
      // 接続は保たれる
      expect(pair.seen.serverErrors).toEqual([]);
      expect(echoed.server?.toString()).toBe("ping");
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a record with two fragments, one refused by the full buffer, is not ACKed and its content retransmitted in a new record buffers both", async () => {
    // Arrange
    // 部分メッセージ 7 件の server と、8 件目・9 件目の断片を 1 レコードに入れた暗号化レコード
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    await fillBuffer(pair, MAX_FRAGMENT_BUFFER_MESSAGES - 1);
    const fragments = [
      futureFragment(pair.server, {
        seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES - 1,
      }),
      futureFragment(pair.server, {
        seqAhead: 3 + MAX_FRAGMENT_BUFFER_MESSAGES,
      }),
    ];
    const target = encryptedHandshakeRecordWithNumber(pair.client, fragments);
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
      // 1 件分を空けてから、同じ内容を新しいレコード番号で再送する（RFC 9147 §5.2）
      await freeOneSlot(pair, 3);
      const resent = encryptedHandshakeRecordWithNumber(pair.client, fragments);
      await pair.clientTransport.send(resent.record);
      await settlePairedTransport();

      // Assert
      // 一部の断片を捨てたレコードは ACK 対象にしない
      expect(sizeAfterFirst).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(ackedAfterFirst).toBe(false);
      // 再送で両方の断片がバッファに入り（1 つ目は重複としてまとまる）、新しいレコードが ACK 対象になる
      expect(server.reassembler.size).toBe(MAX_FRAGMENT_BUFFER_MESSAGES);
      expect(
        server.wasHandshakeRecordAccepted(resent.epoch, resent.sequenceNumber),
      ).toBe(true);
      expect(
        server.wasHandshakeRecordAccepted(target.epoch, target.sequenceNumber),
      ).toBe(false);
      expect(pair.seen.serverErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a retransmitted flight uses new record numbers, and an ACK of the earlier numbers still acknowledges it", async () => {
    // Arrange
    // 接続済みの組で、server から client への送信（ACK）をすべて落とす
    const pair = await connectDtls13PairedPair();
    const client = dtls13Engine(pair.client);
    const server = dtls13Engine(pair.server);
    pair.serverTransport.impair = () => [];
    const onKeyUpdate = vi.spyOn(server, "onKeyUpdate");
    try {
      // Act
      // KeyUpdate を送り（ACK は届かない）、タイマーを待たずに再送する
      await client.keyUpdate(false);
      await settlePairedTransport();
      const [first] = client.pendingFlightRecords.map((r) => ({ ...r }));
      await client.doRetransmit();
      await settlePairedTransport();
      const [second] = client.pendingFlightRecords.map((r) => ({ ...r }));
      // 最初の送信のレコード番号だけを並べた ACK を遅れて受け取る
      client.handleAck(new DtlsAck([first!]).serialize(), client.readEpoch);

      // Assert
      // 再送は同じ epoch の新しいレコード番号で送られる（RFC 9147 §5.2）
      expect(second!.epoch).toBe(first!.epoch);
      expect(second!.sequenceNumber).toBeGreaterThan(first!.sequenceNumber);
      // server は両方のレコードを受け取ったが、KeyUpdate は一度だけ処理する（2 回目は再 ACK のみ）
      expect(
        server.wasHandshakeRecordAccepted(first!.epoch, first!.sequenceNumber),
      ).toBe(true);
      expect(
        server.wasHandshakeRecordAccepted(
          second!.epoch,
          second!.sequenceNumber,
        ),
      ).toBe(true);
      expect(onKeyUpdate).toHaveBeenCalledTimes(1);
      // 古い番号の ACK でも再送待ちのレコードが確認済みになる
      expect(client.pendingFlightRecords).toEqual([]);
      expect(pair.seen.serverErrors).toEqual([]);
      expect(pair.seen.clientErrors).toEqual([]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a retransmitted record whose epoch lost its write keys is resent under its old record number", async () => {
    // Arrange
    // 接続済みの組で server からの送信（ACK）を落とし、client の KeyUpdate を再送待ちにする
    const pair = await connectDtls13PairedPair();
    const client = dtls13Engine(pair.client);
    pair.serverTransport.impair = () => [];
    try {
      await client.keyUpdate(false);
      await settlePairedTransport();
      const [first] = client.pendingFlightRecords.map((r) => ({ ...r }));
      const epoch = client.epochs.get(first!.epoch)!;
      const writeKeys = epoch.writeKeys;
      epoch.writeKeys = undefined;

      // Act
      // その epoch の書き込み鍵がない状態で再送する
      await client.doRetransmit();
      epoch.writeKeys = writeKeys;

      // Assert
      // 新しい番号で保護し直せないので、元のレコードを元の番号のまま送る
      expect(client.pendingFlightRecords).toEqual([first]);
    } finally {
      pair.client.close();
      pair.server.close();
    }
  });

  test("a retransmitted ServerHello uses new epoch-0 record numbers", async () => {
    // Arrange
    // server からの送信をすべて落とし、server に ServerHello を再送待ちのまま持たせる
    const pair = createDtlsPair({
      client: dtls13Options(undefined),
      server: dtls13Options(undefined),
    });
    const server = dtls13Engine(pair.server);
    pair.serverTransport.impair = () => [];
    const connected = connectDtlsPair(pair);
    const recordNumbers = () =>
      server.pendingServerHello!.map((d) => d.bytes.readUIntBE(5, 6));
    try {
      await waitUntil(() => !!server.pendingServerHello);
      const before = recordNumbers();

      // Act
      // タイマーを待たずに再送し、その後は server からの送信を通す
      await server.doRetransmit();
      const after = recordNumbers();
      pair.serverTransport.impair = undefined;
      await connected;

      // Assert
      // ServerHello も新しいレコード番号で送り直し（RFC 9147 §5.2）、ハンドシェイクが完了する
      expect(after.every((n) => !before.includes(n))).toBe(true);
      expect(Math.min(...after)).toBeGreaterThan(Math.max(...before));
      expect(pair.client.isDtls13).toBe(true);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  });

  test("an epoch-0 fragment whose range goes beyond its message length is dropped without an alert", async () => {
    // Arrange
    // cookie 交換前の server と、範囲が全長を超える壊れた断片ヘッダの ClientHello 断片
    const transport = await UdpTransport.init("udp4");
    const sent: Buffer[] = [];
    const send = transport.send.bind(transport);
    transport.send = (async (data: Buffer, addr?: unknown) => {
      sent.push(Buffer.from(data));
      return send(data, addr as never);
    }) as typeof transport.send;
    const server = new Dtls13Connection(
      {
        transport,
        cert: certPem,
        key: keyPem,
        addressValidation: "dtls-cookie",
      },
      SessionType.SERVER,
    );
    const errors: Error[] = [];
    server.onError.subscribe((e) => errors.push(e));
    const broken = new FragmentedHandshake(
      HandshakeType.client_hello_1,
      10,
      0,
      5,
      10,
      Buffer.alloc(10, 1),
    );
    const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
    const source: [string, number] = ["127.0.0.1", 50_001];
    try {
      // Act
      // 壊れた断片を送り、続けて正しい ClientHello を送る
      await server.handleDatagram(
        serializePlaintextRecord(
          ContentType.handshake,
          0,
          0,
          broken.serialize(),
        ),
        source,
      );
      const sentAfterBroken = sent.length;
      for (const [i, fragment] of fragmentHandshake(hello, 1000).entries()) {
        await server.handleDatagram(
          serializePlaintextRecord(
            ContentType.handshake,
            0,
            1 + i,
            fragment.serialize(),
          ),
          source,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert
      // 壊れた断片には alert を返さず黙って捨て、正しい ClientHello には応答する（HRR）
      expect(sentAfterBroken).toBe(0);
      expect(errors).toEqual([]);
      expect(sent.length).toBeGreaterThan(0);
    } finally {
      server.close();
      transport.close();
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

  test("a replayed datagram of more records than one ACK holds is re-ACKed in several ACKs that list every record, on every retransmission", async () => {
    // Arrange
    const pair = await connectDtls13PairedPair();
    const server = dtls13Engine(pair.server);
    const fragment = futureFragment(pair.server, {
      seqAhead: -1,
      msg_type: HandshakeType.finished_20,
      length: 8,
      start: 0,
      end: 1,
    });
    // 処理済みメッセージの断片を載せた暗号化レコード 33 件（1 つの ACK の上限 32 件を超える）を 1 datagram に入れる
    const count = MAX_ACK_RECORD_NUMBERS + 1;
    const records = Array.from({ length: count }, () =>
      encryptedHandshakeRecordWithNumber(pair.client, [fragment]),
    );
    const datagram = Buffer.concat(records.map((r) => r.record));
    expect(datagram.length).toBeLessThanOrEqual(1200);
    // 1 回目の datagram で 33 件を受理済みにしておく
    await pair.clientTransport.send(datagram);
    await settlePairedTransport();
    // 実際に送られた ACK に載ったレコード番号（sendAck が返した件数ぶん、古い順）を集める
    const acked: string[][] = [];
    const originalSendAck = server.sendAck.bind(server);
    vi.spyOn(server, "sendAck").mockImplementation(async (opts) => {
      const queued = [...server.receivedRecordNumbers].sort((a, b) =>
        a.epoch !== b.epoch
          ? a.epoch - b.epoch
          : a.sequenceNumber - b.sequenceNumber,
      );
      const sent = await originalSendAck(opts);
      acked[acked.length - 1]!.push(
        ...queued.slice(0, sent).map((r) => `${r.epoch}:${r.sequenceNumber}`),
      );
      return sent;
    });
    const all = records.map((r) => `${r.epoch}:${r.sequenceNumber}`);
    try {
      // Act
      // 同じ datagram（同じバイト・同じレコード番号）を 2 回続けて再送する
      for (let round = 0; round < 2; round++) {
        acked.push([]);
        await pair.clientTransport.send(datagram);
        await settlePairedTransport();
      }

      // Assert
      // どちらの再送でも、末尾のレコード番号を含む 33 件すべてが実際に送った ACK に載る
      for (const round of acked) {
        expect([...round].sort()).toEqual([...all].sort());
      }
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

  /** A DTLS 1.3 server engine before any ClientHello (cookie exchange on). */
  const unassociatedServer = async (
    peerIdentityMode: "datagram-address" | "authenticated-single-peer",
  ) => {
    const transport = await UdpTransport.init("udp4");
    const server = new Dtls13Connection(
      {
        transport,
        cert: certPem,
        key: keyPem,
        addressValidation: "dtls-cookie",
        peerIdentityMode,
      },
      SessionType.SERVER,
    );
    return { transport, server };
  };

  /** An epoch-0 plaintext record carrying one handshake fragment. */
  const epoch0Record = (
    fragment: FragmentedHandshake,
    sequenceNumber: number,
  ) =>
    serializePlaintextRecord(
      ContentType.handshake,
      0,
      sequenceNumber,
      fragment.serialize(),
    );

  test("an unassociated server reassembles same-shaped ClientHellos of two sources apart", async () => {
    // Arrange
    // cookie 交換前の UDP server と、同じ型・message_seq・全長で中身の違う 2 つの ClientHello
    const { transport, server } = await unassociatedServer("datagram-address");
    const helloA = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    const helloB = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    const [a1, a2, ...aRest] = fragmentHandshake(helloA, 1000);
    const [b1] = fragmentHandshake(helloB, 1000);
    const sourceA: [string, number] = ["127.0.0.1", 50_001];
    const sourceB: [string, number] = ["127.0.0.2", 50_002];
    try {
      // Act
      // A の先頭断片 → B の先頭断片（範囲が重なり中身が違う）→ B の完全版 → A の残りの断片
      await server.handleDatagram(epoch0Record(a1!, 0), sourceA);
      await server.handleDatagram(epoch0Record(b1!, 0), sourceB);
      const sizeWithBoth = server.reassembler.size;
      await server.handleDatagram(epoch0Record(helloB, 1), sourceB);
      const sizeAfterCompleteB = server.reassembler.size;
      for (const [i, fragment] of [a2!, ...aRest].entries()) {
        await server.handleDatagram(epoch0Record(fragment, 1 + i), sourceA);
      }

      // Assert
      // 送信元ごとに別の部分メッセージとして持ち、食い違いで捨てない
      expect(sizeWithBoth).toBe(2);
      // B の完全版は B の部分メッセージだけを置き換え、A の受信済み断片は残る
      expect(sizeAfterCompleteB).toBe(1);
      // A は残りの断片で ClientHello を完成させる（部分メッセージがなくなる）
      expect(server.reassembler.size).toBe(0);
    } finally {
      server.close();
      transport.close();
    }
  });

  /** Count the datagrams `transport` sends (the server's HRR / ServerHello). */
  const countSends = (transport: UdpTransport) => {
    const sent: Buffer[] = [];
    const send = transport.send.bind(transport);
    transport.send = (async (data: Buffer, addr?: unknown) => {
      sent.push(Buffer.from(data));
      return send(data, addr as never);
    }) as typeof transport.send;
    return sent;
  };

  test("a new ClientHello from the same source replaces its contradicting partial ClientHello without waiting for it to expire", async () => {
    // Arrange
    // cookie 交換前の UDP server。送信元 A は断片化した CH1 の先頭だけを送ったまま（残りは失われた）、
    // 送信元 C の部分 ClientHello もある
    const { transport, server } = await unassociatedServer("datagram-address");
    const sent = countSends(transport);
    const clientHellos: Buffer[] = [];
    const onClientHello = server.onClientHello.bind(server);
    vi.spyOn(server, "onClientHello").mockImplementation(
      async (body, messageSeq) => {
        clientHellos.push(Buffer.from(body));
        return onClientHello(body, messageSeq);
      },
    );
    const oldHello = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    const newHello = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    const otherHello = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    expect(newHello.length).toBe(oldHello.length);
    const sourceA: [string, number] = ["127.0.0.1", 50_001];
    const sourceC: [string, number] = ["127.0.0.3", 50_003];
    const [old1] = fragmentHandshake(oldHello, 1000);
    const [c1] = fragmentHandshake(otherHello, 1000);
    await server.handleDatagram(epoch0Record(old1!, 0), sourceA);
    await server.handleDatagram(epoch0Record(c1!, 0), sourceC);
    try {
      // Act
      // A が同じアドレスから、別の中身で同じ長さの新しい CH1 を全断片送る（再接続）
      for (const [i, fragment] of fragmentHandshake(newHello, 1000).entries()) {
        await server.handleDatagram(epoch0Record(fragment, 1 + i), sourceA);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert
      // 古い部分 ClientHello の失効（30 秒）を待たずに、新しい CH1 だけ（古い断片との混合ではない）が完成し、
      // server が応答する（HRR）
      expect(clientHellos).toHaveLength(1);
      expect(clientHellos[0]!.equals(newHello.fragment)).toBe(true);
      expect(sent.length).toBeGreaterThan(0);
      // 別の送信元 C の部分 ClientHello はそのまま残る
      expect(server.reassembler.size).toBe(1);
    } finally {
      server.close();
      transport.close();
    }
  });

  test("a spoofed contradicting fragment does not stop the source's complete ClientHello resend", async () => {
    // Arrange
    // 送信元 A が断片化した CH1 を送る途中で、A を偽装した攻撃者が食い違う断片を送る
    const { transport, server } = await unassociatedServer("datagram-address");
    const sent = countSends(transport);
    const clientHellos: Buffer[] = [];
    const onClientHello = server.onClientHello.bind(server);
    vi.spyOn(server, "onClientHello").mockImplementation(
      async (body, messageSeq) => {
        clientHellos.push(Buffer.from(body));
        return onClientHello(body, messageSeq);
      },
    );
    const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
    const forged = createLargeClientHelloHandshake({
      random: new DtlsRandom(),
    });
    const fragments = fragmentHandshake(hello, 1000);
    const [forged1] = fragmentHandshake(forged, 1000);
    const sourceA: [string, number] = ["127.0.0.1", 50_001];
    try {
      // Act
      // 正当な先頭断片 → 偽装した食い違う断片 → 正当な残りの断片
      await server.handleDatagram(epoch0Record(fragments[0]!, 0), sourceA);
      await server.handleDatagram(epoch0Record(forged1!, 100), sourceA);
      for (const [i, fragment] of fragments.slice(1).entries()) {
        await server.handleDatagram(epoch0Record(fragment, 1 + i), sourceA);
      }
      const sentBeforeResend = sent.length;
      // A は epoch 0 の断片の ACK を受けないので、CH1 の全断片を再送する
      for (const [i, fragment] of fragments.entries()) {
        await server.handleDatagram(epoch0Record(fragment, 10 + i), sourceA);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert
      // 妨害された回の中身は問わない（偽装した断片が空いた範囲を埋めるのは以前から可能）が、
      // 全断片の再送は塞がれずに完成し、server が応答する
      // （修正前は、食い違う部分メッセージが残ると失効するまで 30 秒塞がれた）
      expect(sent.length).toBeGreaterThan(sentBeforeResend);
      expect(clientHellos.at(-1)!.equals(hello.fragment)).toBe(true);
      expect(server.reassembler.size).toBe(0);
    } finally {
      server.close();
      transport.close();
    }
  });

  test("over ICE (authenticated-single-peer) the fragments of one ClientHello from two addresses are reassembled together", async () => {
    // Arrange
    // ICE と同じ authenticated-single-peer の server と、2 断片の ClientHello
    const { transport, server } = await unassociatedServer(
      "authenticated-single-peer",
    );
    const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
    const [first, ...rest] = fragmentHandshake(hello, 1000);
    try {
      // Act
      // nominated pair が切り替わった想定で、先頭断片と残りを別のアドレスから届ける
      await server.handleDatagram(epoch0Record(first!, 0), [
        "127.0.0.1",
        50_001,
      ]);
      const sizeAfterFirst = server.reassembler.size;
      for (const [i, fragment] of rest.entries()) {
        await server.handleDatagram(epoch0Record(fragment, 1 + i), [
          "127.0.0.2",
          50_002,
        ]);
      }

      // Assert
      // 同じトランスポートの断片としてまとめ、ClientHello が完成する
      expect(sizeAfterFirst).toBe(1);
      expect(rest.length).toBeGreaterThan(0);
      expect(server.reassembler.size).toBe(0);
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
