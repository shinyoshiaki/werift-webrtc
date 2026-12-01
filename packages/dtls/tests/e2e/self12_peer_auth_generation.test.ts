import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import {
  createDtlsPair,
  deliverWithRxGeneration,
  isChangeCipherSpecDatagram,
  isFlight6Datagram,
  observeDtlsPair,
  sendEachRecordAlone,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * DTLS 1.2 peer authentication × ICE RX generations: application data held
 * until the peer's Finished is verified never crosses a generation switch,
 * and a Finished handler of an old generation that resumes after its wait
 * neither verifies, alerts nor connects.
 */

/**
 * Shared Arrange: a pair whose client receives with an RX generation, and
 * whose server Flight6 is held so application data overtakes it.
 */
const arrangeHeldEarlyData = () => {
  const pair = createDtlsPair();
  // server は各 record を別の datagram で送る（Flight6 の CCS と Finished を別々に届けられる）
  sendEachRecordAlone(pair.serverTransport);
  let generation = 1;
  pair.client.setExpectedRxGeneration(() => generation);
  deliverWithRxGeneration(pair.clientTransport, () => generation);
  let held: Buffer[] | undefined = [];
  pair.serverTransport.impair = (data) => {
    if (held && isFlight6Datagram(data)) {
      held.push(data);
      return [];
    }
    return [data];
  };
  const seen = observeDtlsPair(pair);
  return {
    pair,
    seen,
    setGeneration: (g: number) => {
      generation = g;
    },
    /** Deliver the held Flight6 in the current generation. */
    releaseFlight6: () => {
      const datagrams = held ?? [];
      held = undefined;
      for (const d of datagrams)
        pair.clientTransport.onData(d, pair.serverTransport.address);
    },
    /** Stop holding and return the held Flight6 datagrams undelivered. */
    takeFlight6: () => {
      const datagrams = held ?? [];
      held = undefined;
      return datagrams;
    },
  };
};

/** RX generations in which `socket` handed a Finished to its handshake. */
const recordProcessedFinished = (socket: unknown) => {
  const generations: (number | undefined)[] = [];
  const target = socket as {
    processLegacy12Handshake: (
      handshake: FragmentedHandshake,
      epoch: number,
      peer: unknown,
      meta?: { rxGeneration?: number },
    ) => void;
  };
  const process = target.processLegacy12Handshake.bind(target);
  target.processLegacy12Handshake = (handshake, epoch, peer, meta) => {
    if (handshake.msg_type === HandshakeType.finished_20) {
      generations.push(meta?.rxGeneration);
    }
    process(handshake, epoch, peer, meta);
  };
  return generations;
};

describe("e2e/self12 peer auth: RX generation boundaries", () => {
  test.each([true, false])(
    "data held in an old generation is not delivered after a generation switch (clearEarlyDataBuffer=%s)",
    async (clear) => {
      // Arrange: 世代 1 で Finished より先にアプリデータを client に保留させる
      const { pair, seen, setGeneration, releaseFlight6 } =
        arrangeHeldEarlyData();
      void pair.client.connect();
      await waitUntil(() => seen.serverConnected);
      await pair.server.send(Buffer.from("old-generation"));
      await new Promise((r) => setTimeout(r, 50));

      // Act: 世代を 2 に進め（SPED リセット相当で保留を破棄する場合も含む）、
      // 世代 2 で Flight6 を届けて接続させ、その後のデータを送る
      setGeneration(2);
      if (clear) pair.client.clearEarlyDataBuffer();
      releaseFlight6();
      await waitUntil(() => seen.clientConnected);
      await pair.server.send(Buffer.from("new-generation"));
      await waitUntil(() => seen.clientData.length > 0);
      await new Promise((r) => setTimeout(r, 50));

      // Assert: 旧世代の保留データは配送されず、新世代のデータだけが届く
      expect(seen.clientConnected).toBe(true);
      expect(seen.clientData.map((d) => d.toString())).toEqual([
        "new-generation",
      ]);
    },
  );

  test("a generation switch inside onData stops the delivery of the remaining held data", async () => {
    // Arrange: 世代 1 で 2 件のアプリデータを保留させ、1 件目の onData で世代を進める
    const { pair, seen, setGeneration, releaseFlight6 } =
      arrangeHeldEarlyData();
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    await pair.server.send(Buffer.from("first"));
    await pair.server.send(Buffer.from("second"));
    await new Promise((r) => setTimeout(r, 50));
    pair.client.onData.subscribe(() => setGeneration(2));

    // Act: 世代 1 のまま Flight6 を届けて接続させる
    releaseFlight6();
    await waitUntil(() => seen.clientConnected);
    await new Promise((r) => setTimeout(r, 50));

    // Assert: 1 件目の配送中に世代が変わり、2 件目は配送されない
    expect(seen.clientData.map((d) => d.toString())).toEqual(["first"]);
  });

  test("a server Finished handler of an old generation that resumes after its wait does not verify, alert or connect", async () => {
    // Arrange: certificateRequest の server に世代つき受信をさせ、client の
    // Finished を誤らせたうえで CertificateVerify を保留する（Finished は欠落待ちになる）
    const pair = createDtlsPair({ server: { certificateRequest: true } });
    let generation = 1;
    pair.server.setExpectedRxGeneration(() => generation);
    const rx = deliverWithRxGeneration(pair.serverTransport, () => generation);
    const cipher = (pair.client as any).cipher as {
      verifyData: (b: Buffer) => Buffer;
    };
    const verifyData = cipher.verifyData.bind(cipher);
    cipher.verifyData = (buf) => {
      const data = Buffer.from(verifyData(buf));
      data[0] ^= 0xff;
      return data;
    };
    let heldCv: Buffer | undefined;
    let blockClient = false;
    pair.clientTransport.impair = (data) => {
      if (blockClient) return [];
      const hasCv = parsePacket(data).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch === 0 &&
          FragmentedHandshake.deSerialize(p.fragment).msg_type ===
            HandshakeType.certificate_verify_15,
      );
      if (hasCv && !heldCv) {
        heldCv = data;
        return [];
      }
      return [data];
    };
    const seen = observeDtlsPair(pair);
    void pair.client.connect();
    await waitUntil(() => !!heldCv);
    await new Promise((r) => setTimeout(r, 150));
    const sentBefore = pair.serverTransport.sent.length;

    // Act: 世代を 2 に進めて client の再送を止め、保留した CV だけを世代 2 で届ける
    // （世代 1 の Finished 処理の待機条件が満たされ、正常に復帰する）
    generation = 2;
    blockClient = true;
    rx.inject(heldCv as Buffer, 2);
    await new Promise((r) => setTimeout(r, 1000));

    // Assert: 旧世代の処理は検証・alert・Flight6・接続のいずれにも進まない
    const sentAfter = sentRecords(pair.serverTransport.sent.slice(sentBefore));
    expect(seen.serverErrors).toEqual([]);
    expect(seen.serverConnected).toBe(false);
    expect(sentAfter.some((r) => r.contentType === ContentType.alert)).toBe(
      false,
    );
    expect(
      sentAfter.some((r) => r.contentType === ContentType.changeCipherSpec),
    ).toBe(false);
  });

  test("a Finished held before its ChangeCipherSpec in an old generation is not processed after a generation switch", async () => {
    // Arrange: 世代 1 で server の Finished を CCS より先に client へ届けて保留させる
    const { pair, seen, setGeneration, takeFlight6 } = arrangeHeldEarlyData();
    const processed = recordProcessedFinished(pair.client);
    void pair.client.connect();
    await waitUntil(() => seen.serverConnected);
    const flight6 = takeFlight6();
    const ccs = flight6.filter(isChangeCipherSpecDatagram);
    const finished = flight6.filter((d) => !isChangeCipherSpecDatagram(d));
    for (const d of finished)
      pair.clientTransport.onData(d, pair.serverTransport.address);

    // Act: 世代を 2 に進めてから CCS を届け、以後の再送で接続させる
    setGeneration(2);
    for (const d of ccs)
      pair.clientTransport.onData(d, pair.serverTransport.address);
    await waitUntil(() => seen.clientConnected, 5000);

    // Assert: 世代 1 で保留した Finished は処理されず、世代 2 で再送された Finished で接続する
    expect(finished.length).toBeGreaterThan(0);
    expect(ccs.length).toBeGreaterThan(0);
    expect(processed).not.toContain(1);
    expect(processed).toContain(2);
    expect(seen.clientConnected).toBe(true);
    expect(seen.clientErrors).toEqual([]);
  }, 10_000);
});

describe("e2e/self12 peer auth: Flight6 resend for a repeated client Finished", () => {
  test("only a copy from the current RX generation makes the connected server resend Flight6", async () => {
    // Arrange: server が RX 世代付きで受信する接続済みのペアと、client の Flight5 の Finished datagram
    const pair = createDtlsPair();
    let generation = 1;
    pair.server.setExpectedRxGeneration(() => generation);
    const rx = deliverWithRxGeneration(pair.serverTransport, () => generation);
    const seen = observeDtlsPair(pair);
    void pair.client.connect().catch(() => {});
    await waitUntil(() => seen.clientConnected && seen.serverConnected);
    const clientFinished = pair.clientTransport.sent.filter((d) =>
      parsePacket(d).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch > 0,
      ),
    );
    expect(clientFinished.length).toBeGreaterThan(0);
    const ccsSent = () =>
      pair.serverTransport.sent.filter(isChangeCipherSpecDatagram).length;
    const before = ccsSent();

    // Act: 世代を進め、旧世代の Finished の複製を server に届ける
    generation = 2;
    for (const d of clientFinished) rx.inject(d, 1);
    await new Promise((r) => setTimeout(r, 50));
    // Assert: 旧世代の複製では Flight6 を再送しない
    expect(ccsSent()).toBe(before);

    // Act: 現行世代の Finished の複製を届ける
    for (const d of clientFinished) rx.inject(d, 2);
    await waitUntil(() => ccsSent() > before, 1000);
    // Assert: 現行世代の複製には Flight6 を 1 回再送し、エラーは出ない
    expect(ccsSent()).toBe(before + 1);
    expect(seen.serverErrors).toEqual([]);
    expect(seen.clientErrors).toEqual([]);
  });
});
