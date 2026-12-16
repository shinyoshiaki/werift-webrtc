/**
 * Issue #927: DTLS を運ぶ carrier (`createIceTransport` / `IceSpedTransport`) と
 * fingerprint 比較の単体テスト。association の置き換え (RFC 8842 section 3.1)
 * を carrier 単位で確かめる。
 */
import { describe, expect, it } from "vitest";

import type { Connection } from "../../../ice/src";
import { CandidatePair, CandidatePairState } from "../../../ice/src";
import { Candidate } from "../../../ice/src/candidate";
import {
  connectionDatagramEvent,
  type IceDatagramContext,
} from "../../../ice/src/internal/datagram";
import { Event } from "../../src/imports/common";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../../src/transport/dtls-fingerprint";
import { createIceTransport } from "../../src/transport/dtls-ice-transport";
import { IceSpedTransport } from "../../src/transport/sped";

/** 送信を記録する pair。`sentOnPair` はこの pair の protocol へ直接送られた分。 */
function createPair(host: string, port: number) {
  const sentOnPair: { data: Buffer; addr: [string, number] }[] = [];
  const protocol = {
    type: "udp",
    localCandidate: new Candidate("f", 1, "udp", 1, "1.2.3.4", 1, "host"),
    sendData: async (data: Buffer, addr: [string, number]) => {
      sentOnPair.push({ data: Buffer.from(data), addr });
    },
  } as any;
  const pair = new CandidatePair(
    protocol,
    new Candidate("r", 1, "udp", 1, host, port, "host"),
    true,
  );
  pair.requestsReceived = 1;
  pair.updateState(CandidatePairState.SUCCEEDED);
  pair.nominated = true;
  return { pair, protocol, sentOnPair };
}

function createIceStub(generation = 1) {
  const sentOnIce: Buffer[] = [];
  const ice = {
    generation,
    nominated: undefined as CandidatePair | undefined,
    checkList: [] as CandidatePair[],
    state: "connected",
    applicationDataReady: true,
    stateChanged: new Event<[string]>(),
    canSendApplicationData: () => ice.nominated !== undefined,
    send: async (data: Buffer) => {
      sentOnIce.push(Buffer.from(data));
    },
  };
  return Object.assign(ice, { sentOnIce }) as typeof ice &
    Connection & {
      sentOnIce: Buffer[];
    };
}

const dtls = Buffer.from([22, 1, 2, 3]);

describe("issue 927 carrier: pin / retire", () => {
  it("a retired IceTransport sends over the pair pinned before the selection was cleared, and receives nothing", async () => {
    // Arrange: nominated pair を pin してから ICE restart で選択が消える
    const ice = createIceStub();
    const { pair, protocol, sentOnPair } = createPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = createIceTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    (carrier as any).pin();
    ice.nominated = undefined;

    // Act: 置き換えられる association の carrier を retire し、送信と受信を試す
    (carrier as any).retire();
    await carrier.send(Buffer.from("close_notify"));
    connectionDatagramEvent(ice).execute({
      bytes: dtls,
      source: pair.remoteAddr,
      protocol,
      pair,
      generation: 1,
      authenticated: true,
    });

    // Assert: 送信は pin した pair へ直接届き ICE には流れず、受信は無い
    expect(sentOnPair.map((s) => s.data.toString())).toEqual(["close_notify"]);
    expect(sentOnPair[0]!.addr).toEqual(pair.remoteAddr);
    expect(ice.sentOnIce.length).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("pin() alone leaves an IceTransport sending over ICE", async () => {
    // Arrange: 選択済みの pair がある carrier
    const ice = createIceStub();
    const { pair, sentOnPair } = createPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = createIceTransport(ice);

    // Act: pin() だけ呼んで送信する (description が commit されない場合)
    (carrier as any).pin();
    await carrier.send(Buffer.from("x"));

    // Assert: 送信は従来どおり ICE 経由で、pin した pair へは直接送られない
    expect(ice.sentOnIce.length).toBe(1);
    expect(sentOnPair).toHaveLength(0);
  });

  it("a retired IceSpedTransport sends over the pinned pair and receives nothing", async () => {
    // Arrange: pin 後に選択が消えた SPED carrier
    const ice = createIceStub();
    const { pair, protocol, sentOnPair } = createPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = new IceSpedTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    carrier.pin();
    ice.nominated = undefined;

    // Act: retire して send / sendAndWait と受信を試す
    carrier.retire();
    await carrier.send(Buffer.from("abort"));
    await carrier.sendAndWait(Buffer.from("close_notify"));
    await carrier.sendMediaAndWait(Buffer.from("srtp"));
    connectionDatagramEvent(ice).execute({
      bytes: dtls,
      source: pair.remoteAddr,
      protocol,
      pair,
      generation: 1,
      authenticated: true,
    });

    // Assert: DTLS record は pin した pair へ届き、メディアは捨てられ、受信は無い
    expect(sentOnPair.map((s) => s.data.toString())).toEqual([
      "abort",
      "close_notify",
    ]);
    expect(ice.sentOnIce.length).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("pin() alone leaves an IceSpedTransport sending over ICE", async () => {
    // Arrange: 選択済みの pair がある SPED carrier
    const ice = createIceStub();
    const { pair, sentOnPair } = createPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = new IceSpedTransport(ice);

    // Act: pin() だけ呼んで送信する
    carrier.pin();
    await carrier.send(Buffer.from("x"));

    // Assert: 送信は従来どおり ICE 経由
    expect(ice.sentOnIce.length).toBe(1);
    expect(sentOnPair).toHaveLength(0);
  });
});

describe("issue 927 carrier: previous selected pair", () => {
  const previousPairDatagram = (ice: Connection): IceDatagramContext => {
    const { pair, protocol } = createPair("8.8.8.8", 8);
    return {
      bytes: dtls,
      source: pair.remoteAddr,
      protocol,
      pair,
      generation: (ice as any).generation - 1,
      authenticated: true,
      fromPreviousSelectedPair: true,
    };
  };

  it("the first association's carrier accepts DTLS from the previous selected pair", () => {
    // Arrange: 既定 (最初の association) の carrier
    const ice = createIceStub(2);
    const carrier = createIceTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);

    // Act: ICE restart 後に旧 pair から DTLS が届く
    connectionDatagramEvent(ice).execute(previousPairDatagram(ice));

    // Assert: 受け取る
    expect(received).toHaveLength(1);
  });

  it("a new association's carrier drops previous selected pair DTLS until it delivers DTLS on a current pair", () => {
    // Arrange: handover で作られた carrier (acceptPreviousSelectedPair: false)
    const ice = createIceStub(2);
    const carrier = createIceTransport(ice, {
      acceptPreviousSelectedPair: false,
    });
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    const { pair, protocol } = createPair("9.9.9.9", 9);
    const datagram = connectionDatagramEvent(ice);

    // Act: 旧 pair の DTLS、現世代の認証済み pair の DTLS、再び旧 pair の DTLS
    datagram.execute(previousPairDatagram(ice));
    const afterFirst = received.length;
    datagram.execute({
      bytes: dtls,
      source: pair.remoteAddr,
      protocol,
      pair,
      generation: 2,
      authenticated: true,
    });
    const afterCurrent = received.length;
    datagram.execute(previousPairDatagram(ice));

    // Assert: 最初の旧 pair は捨て、現世代で一度届けた後の旧 pair は受け取る
    expect(afterFirst).toBe(0);
    expect(afterCurrent).toBe(1);
    expect(received).toHaveLength(2);
  });
});

describe("issue 927 carrier: fingerprint comparison", () => {
  const sha256 = "AB:CD:EF:01";
  const sha1 = "12:34:56:78";

  it("sameFingerprintSet ignores case, colons, order and duplicates", () => {
    // Arrange: 同じ証明書集合の別表記
    const a = [
      { algorithm: "sha-256", value: sha256 },
      { algorithm: "sha-1", value: sha1 },
    ];
    const b = [
      { algorithm: "SHA-1", value: "12345678" },
      { algorithm: "SHA-256", value: "abcdef01" },
      { algorithm: "SHA-256", value: "abcdef01" },
    ];

    // Act: 比較する
    const same = sameFingerprintSet(a, b);
    const differentValue = sameFingerprintSet(a, [
      { algorithm: "sha-256", value: "AB:CD:EF:02" },
      { algorithm: "sha-1", value: sha1 },
    ]);
    const subset = sameFingerprintSet(a, [a[0]!]);

    // Assert: 表記・順序・重複によらず同じ集合だけ true
    expect(same).toBe(true);
    expect(differentValue).toBe(false);
    expect(subset).toBe(false);
  });

  it("hasSupportedFingerprint needs a supported algorithm with a value", () => {
    // Arrange / Act: 対応する/しない algorithm と空の値の組み合わせ
    const supported = hasSupportedFingerprint([
      { algorithm: "md5", value: sha1 },
      { algorithm: "SHA-256", value: sha256 },
    ]);
    const unsupportedOnly = hasSupportedFingerprint([
      { algorithm: "md5", value: sha1 },
    ]);
    const emptyValue = hasSupportedFingerprint([
      { algorithm: "sha-256", value: "" },
    ]);
    const none = hasSupportedFingerprint([]);

    // Assert: 対応 algorithm かつ値ありのときだけ true
    expect(supported).toBe(true);
    expect(unsupportedOnly).toBe(false);
    expect(emptyValue).toBe(false);
    expect(none).toBe(false);
  });
});
