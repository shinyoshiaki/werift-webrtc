import { describe, expect, test } from "vitest";

import { SCTP_STATE } from "../src";
import { AbortChunk, ErrorChunk } from "../src/chunk";
import { createMockSctp, disposeMockSctp, internalsOf } from "./utils";

describe("a received ABORT records its first error cause code", () => {
  test.each<[string, number[], number | null]>([
    ["with User-Initiated Abort", [ErrorChunk.CODE.UserInitiatedAbort], 12],
    ["without a cause", [], null],
  ])("%s", async (_, causes, expected) => {
    // Arrange: 確立済みの association と、エラー原因付き / なしの ABORT
    const { sctp } = createMockSctp({ established: true });
    const abort = new AbortChunk();
    abort.params = causes.map((code) => [code, Buffer.alloc(0)]);
    try {
      expect(sctp.peerAbortCauseCode).toBeUndefined();

      // Act: 相手から ABORT を受け取る
      await internalsOf(sctp).receiveChunk(abort);

      // Assert: association は閉じ、最初の原因コード（無ければ null）を保持する
      expect(sctp.associationState).toBe(SCTP_STATE.CLOSED);
      expect(sctp.peerAbortCauseCode).toBe(expected);
    } finally {
      await disposeMockSctp(sctp);
    }
  });
});
