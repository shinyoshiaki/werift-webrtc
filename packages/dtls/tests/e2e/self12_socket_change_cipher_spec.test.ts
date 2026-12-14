import { describe, expect, test } from "vitest";
import { createDtlsPair } from "../utils";

/** 共通 Arrange: 自分の Flight5 を送り終えて相手の CCS を待つ DTLS 1.2 client */
const arrangeClientWaitingForCcs = (flight = 5) => {
  const pair = createDtlsPair();
  const client = pair.client as any;
  client.dtls.flight = flight;
  const receiveCcs = (body: number[], epoch: number) =>
    client.handleLegacy12ChangeCipherSpec(Buffer.from(body), epoch, undefined);
  const expectedFinishedEpoch = () =>
    client.dtls.remoteChangeCipherSpecEpoch as number;
  return { pair, receiveCcs, expectedFinishedEpoch };
};

describe("DTLS 1.2 ChangeCipherSpec acceptance", () => {
  test("only a well-formed epoch-0 ChangeCipherSpec received after this side's flight starts the peer's epoch 1", async () => {
    // Arrange: CCS を待つ client と、まだ自分のフライトを送っていない client
    const waiting = arrangeClientWaitingForCcs();
    const early = arrangeClientWaitingForCcs(1);

    // Act: 本文が 1 でない CCS、epoch 1 を名乗る CCS、自分のフライト前の CCS を受け取る
    waiting.receiveCcs([2], 0);
    waiting.receiveCcs([1, 1], 0);
    waiting.receiveCcs([1], 1);
    early.receiveCcs([1], 0);

    // Assert: どれも Finished を受け付ける epoch を進めない
    expect(waiting.expectedFinishedEpoch()).toBe(0);
    expect(early.expectedFinishedEpoch()).toBe(0);

    // Act: 自分のフライト後に epoch 0 の正しい CCS（本文 01）を受け取る
    waiting.receiveCcs([1], 0);

    // Assert: 相手の Finished は epoch 1 で受け付ける
    expect(waiting.expectedFinishedEpoch()).toBe(1);

    for (const { pair } of [waiting, early]) {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  });
});
