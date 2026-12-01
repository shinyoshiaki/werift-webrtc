import { describe, expect, test } from "vitest";
import { SessionType } from "../../src/cipher/suites/abstract";
import {
  DTLS12_MAX_RECORD_SEQUENCE,
  DtlsContext,
} from "../../src/context/dtls";
import { HandshakeType } from "../../src/handshake/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";

/** 共通 Arrange: client flight の `message_seq` ごとの空の handshake メッセージ */
const clientFlightTypes: Record<number, number> = {
  3: HandshakeType.certificate_11,
  4: HandshakeType.client_key_exchange_16,
  5: HandshakeType.certificate_verify_15,
};
const handshakeWithSeq = (messageSeq: number) =>
  new FragmentedHandshake(
    clientFlightTypes[messageSeq],
    0,
    messageSeq,
    0,
    0,
    Buffer.alloc(0),
  );

describe("DtlsContext record sequence numbers", () => {
  test("the 48-bit record sequence number of an epoch does not wrap", () => {
    // Arrange: epoch 0 の最後の番号まで使った context
    const dtls = new DtlsContext({} as any, SessionType.SERVER);
    dtls.continueRecordSequenceFrom(0, DTLS12_MAX_RECORD_SEQUENCE);

    // Act / Assert: 最後の番号は振れ、その次は（書けない番号を作らず）例外になる
    expect(dtls.nextRecordSequenceNumber(0)).toBe(DTLS12_MAX_RECORD_SEQUENCE);
    expect(() => dtls.nextRecordSequenceNumber(0)).toThrow(
      "record sequence numbers of epoch 0 exhausted",
    );
  });

  test("continueRecordSequenceFrom never moves the numbering of an epoch back", () => {
    // Arrange: epoch 0 の番号を 10 まで使った context
    const dtls = new DtlsContext({} as any, SessionType.CLIENT);
    dtls.continueRecordSequenceFrom(0, 10);

    // Act: より小さい番号からの続番を指示する
    dtls.continueRecordSequenceFrom(0, 3);

    // Assert: 番号は戻らず 10 から続き、別の epoch は影響を受けない
    expect(dtls.nextRecordSequenceNumber(0)).toBe(10);
    expect(dtls.nextRecordSequenceNumber(1)).toBe(0);
  });
});

describe("DtlsContext received flight range", () => {
  test("receivedRange tells whether the received messages of a flight form a contiguous message_seq range", () => {
    // Arrange: flight 5 で message_seq 3 と 5 だけを受け取った context（4 が欠落）
    const dtls = new DtlsContext({} as any, SessionType.SERVER);
    dtls.bufferHandshakeCache(
      [handshakeWithSeq(5), handshakeWithSeq(3)],
      false,
      5,
    );

    // Act / Assert: 3..5 は欠番があり未完了、並びは message_seq 順
    const gap = dtls.receivedRange(5, 3, 5);
    expect(gap.complete).toBe(false);
    expect(gap.messages.map((h) => h.message_seq)).toEqual([3, 5]);

    // Act: 欠落していた 4 が届く
    dtls.bufferHandshakeCache([handshakeWithSeq(4)], false, 5);

    // Assert: 3..5 が連続してそろう
    expect(dtls.receivedRange(5, 3, 5).complete).toBe(true);
  });
});
