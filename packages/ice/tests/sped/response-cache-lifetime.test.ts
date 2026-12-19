import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, test, vi } from "vitest";

import { CandidatePairState } from "../../src";
import {
  connectivityCheckLifetimeMs,
  connectivityCheckReplayCacheTtlMs,
  connectivityCheckTransactionOptions,
} from "../../src/connectivityCheck";
import { decodeSpedData } from "../../src/internal/sped";
import { DTLS_IN_STUN_DATA } from "../../src/sped/draft00/constants";
import { classes, methods } from "../../src/stun/const";
import { Message, parseMessage } from "../../src/stun/message";
import { getRawAttributeValue } from "../../src/stun/rawAttributeValue";
import { createTestConnection } from "../utils";
import { attachTestSped, SpedProtocolMock, spedPair } from "./helpers";

/**
 * Sender and receiver use independent connectivityCheckRto configurations.
 * The receiver has retransmissions: 0 (a 3 s cache under the old local-config
 * TTL rule), while the sender uses the default schedule and retransmits the
 * same Binding Request at 3.5 s and 5.5 s after the first send. The first
 * response is lost; the retransmissions must still receive the exact cached
 * response bytes (the same L1 datagram, no duplicate round-robin advance).
 */
describe("SPED Binding Response replay cache lifetime across peers", () => {
  test("a receiver with retransmissions: 0 replays the same response for a default-schedule peer after response loss", async () => {
    // Arrange: 受信側は最小設定、送信側は既定設定の独立な二者。
    const receiver = createTestConnection(true, {
      connectivityCheckRto: { initialMs: 1, maxMs: 1, retransmissions: 0 },
    });
    const sender = createTestConnection(true);
    const senderPolicy = connectivityCheckTransactionOptions({
      transport: "udp",
      load: 1,
      config: sender.options.connectivityCheckRto,
    });
    const sendTimes = [0];
    {
      let at = 0;
      let wait = senderPolicy.responseTimeout;
      for (let i = 0; i < senderPolicy.retransmissions; i++) {
        at += wait;
        sendTimes.push(at);
        wait = Math.min(wait * 2, senderPolicy.maxResponseTimeout);
      }
    }
    const receiverTtl = connectivityCheckReplayCacheTtlMs();
    expect(sendTimes[sendTimes.length - 1]).toBe(5500);
    expect(connectivityCheckLifetimeMs(senderPolicy)).toBe(7500);
    expect(receiverTtl).toBeGreaterThanOrEqual(
      connectivityCheckLifetimeMs(senderPolicy),
    );
    expect(
      connectivityCheckLifetimeMs(
        connectivityCheckTransactionOptions({
          transport: "udp",
          load: 1,
          config: receiver.options.connectivityCheckRto,
        }),
      ),
    ).toBeLessThanOrEqual(receiverTtl);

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
      // Act: 最初の応答を失ったものとして、同じ transaction id の要求を
      // 送信側の再送時刻 0 / 3.5 / 5.5 秒に受信側へ届ける。
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);
      const firstResponse = responses[0]!;
      now += 3500;
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);
      now += 2000;
      protocol.onRequestReceived.execute(
        request,
        ["1.2.3.4", 9],
        request.bytes,
      );
      await delay(20);

      // Assert: 3.5 秒・5.5 秒の再送でも同一の応答バイト (同じ L1) を返す。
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
      // 送信側の最後の再送時刻 + 応答待ち (5.5 + 2.0 = 7.5 秒) が TTL 内。
      expect(now - 1_000_000).toBe(5500);
      expect(receiverTtl).toBeGreaterThan(7500);
    } finally {
      nowSpy.mockRestore();
      await receiver.close();
      await sender.close();
    }
  });
});
