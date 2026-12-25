import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, test, vi } from "vitest";

import { CandidatePairState } from "../../src";
import { CONNECTIVITY_CHECK_MAX_TIMEOUT_MS } from "../../src/connectivityCheck";
import { decodeSpedData } from "../../src/internal/sped";
import { DTLS_IN_STUN_DATA } from "../../src/sped/draft00/constants";
import { classes, methods } from "../../src/stun/const";
import { Message, parseMessage } from "../../src/stun/message";
import { getRawAttributeValue } from "../../src/stun/rawAttributeValue";
import { createTestConnection } from "../utils";
import { attachTestSped, SpedProtocolMock, spedPair } from "./helpers";

/**
 * A nomination resends the same Binding Request until its timeout. Sender and
 * receiver are configured independently: a receiver with a short
 * `connectivityCheckTiming` must still replay the exact cached response bytes
 * (the same L1 datagram, no duplicate round-robin advance) to a peer that
 * uses the longest timeout and lost every earlier response.
 */
describe("SPED Binding Response replay cache lifetime across peers", () => {
  test("a receiver with a short timeout replays the same response to a peer with the longest one", async () => {
    // Arrange: 受信側は最小の設定。
    const receiver = createTestConnection(true, {
      connectivityCheckTiming: { intervalMs: 1, timeoutMs: 1 },
    });
    const firstL1 = Buffer.from([22, 1, 1, 1]);
    const secondL1 = Buffer.from([22, 2, 2, 2]);
    const handle = attachTestSped(receiver);
    handle.session.replaceL1([firstL1, secondL1]);
    const protocol = new SpedProtocolMock();
    const responses: Buffer[] = [];
    protocol.sendStun = async (message: Message) => {
      responses.push(Buffer.from(message.bytes));
    };
    (receiver as any).ensureProtocol(protocol);
    const pair = spedPair(protocol, "host", "1.2.3.4", 9);
    pair.updateState(CandidatePairState.WAITING);
    receiver.checkList.push(pair);
    (receiver as any).earlyChecksDone = true;

    const request = new Message(methods.BINDING, classes.REQUEST);
    request
      .setAttribute("USERNAME", `${receiver.localUsername}:remote`)
      .setAttribute("PRIORITY", 1)
      .setAttribute("ICE-CONTROLLED", 1n)
      .appendRawAttribute(DTLS_IN_STUN_DATA, Buffer.alloc(0))
      .addMessageIntegrity(Buffer.from(receiver.localPassword))
      .addFingerprint();
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      // Act: 応答を失い続けたものとして、同じ transaction id の要求を
      // 0 / 7.4 / 60 秒 (設定できる最長の期限) に受信側へ届ける。
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);
      const firstResponse = responses[0]!;
      now += 7400;
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);
      now += CONNECTIVITY_CHECK_MAX_TIMEOUT_MS - 7400;
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);

      // Assert: 7.4 秒・60 秒の再送でも同一の応答バイト (同じ L1) を返す。
      expect(responses.length).toBeGreaterThanOrEqual(3);
      expect(responses[1]!.equals(firstResponse)).toBe(true);
      expect(responses[2]!.equals(firstResponse)).toBe(true);
      const response = parseMessage(firstResponse)!;
      expect(response.messageClass).toBe(classes.RESPONSE);
      const data = decodeSpedData(
        getRawAttributeValue(response, DTLS_IN_STUN_DATA)!,
      );
      expect(data.kind).toBe("datagram");
      if (data.kind === "datagram") {
        expect(data.bytes.equals(firstL1)).toBe(true);
      }
      expect((receiver as any).spedBindingCache.size).toBeGreaterThan(0);
    } finally {
      nowSpy.mockRestore();
      await receiver.close();
    }
  });
});
