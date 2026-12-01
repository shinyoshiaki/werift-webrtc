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
