import { describe, expect, test } from "vitest";
import { SessionType } from "../../src/cipher/suites/abstract";
import {
  DTLS12_MAX_RECORD_SEQUENCE,
  DtlsContext,
} from "../../src/context/dtls";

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
});
