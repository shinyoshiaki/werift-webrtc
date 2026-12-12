import { describe, expect, test } from "vitest";

import { PasswordAlgorithm } from "../../../ice-server/src";
import { classes, methods } from "../../src/stun/const";
import { Message, parseMessage } from "../../src/stun/message";
import {
  createLocalTurnServer,
  createMd5OnlyPasswordAlgorithmsChallenge,
  createSignedTurnSuccessResponse,
  createTurnClientPair,
  createTurnCredentialHarness,
  exchangeOverTurnRequests,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
  turnTestIntegrityKey,
} from "../utils";

/**
 * Acceptance test of ticket 089c03ba: a TURN server that offers
 * PASSWORD-ALGORITHMS used to stop werift at the first Allocate (401); werift
 * now negotiates as RFC 8489 §9.2.5 says and relays data, and still signs
 * RFC 5389 style for servers without it (coturn, pion/turn). Real werift-ice-server
 * on loopback (RFC 8489 §9.2.4); the cookie-less MD5-only challenge of the
 * original report is scripted, as no server in the repository sends it.
 */
describe("acceptance: TURN long-term credentials follow RFC 8489 §9.2", () => {
  test.each([
    {
      mode: "SHA-256, MD5 (werift-ice-server の既定)",
      passwordAlgorithms: undefined,
      algorithm: PasswordAlgorithm.SHA256,
      integrity: "MESSAGE-INTEGRITY-SHA256",
      cookie: "obMatJos2gAAA",
    },
    {
      mode: "MD5 だけ",
      passwordAlgorithms: [PasswordAlgorithm.MD5],
      algorithm: PasswordAlgorithm.MD5,
      integrity: "MESSAGE-INTEGRITY-SHA256",
      cookie: "obMatJos2gAAA",
    },
    {
      mode: "なし (coturn / pion/turn と同じ RFC 5389 形式)",
      passwordAlgorithms: [],
      algorithm: undefined,
      integrity: "MESSAGE-INTEGRITY",
      cookie: "obMatJos2AAAA",
    },
  ])(
    "PASSWORD-ALGORITHMS $mode: 9章: allocation し、Refresh / CreatePermission / ChannelBind を経てデータが届く",
    async ({ passwordAlgorithms, algorithm, integrity, cookie }) => {
      // Arrange: ローカルの werift-ice-server と、そこに allocation する TURN client 2 つ
      const server = await createLocalTurnServer("127.0.0.1", {
        passwordAlgorithms,
      });
      const { sender, receiver } = await createTurnClientPair(
        {
          address: server.address!,
          username: TURN_TEST_USERNAME,
          password: TURN_TEST_PASSWORD,
        },
        "udp",
      );

      try {
        // Act: 認証付きの Refresh を送る
        const refresh = new Message(
          methods.REFRESH,
          classes.REQUEST,
        ).setAttribute("LIFETIME", 600);
        const [response] = await sender.requestWithRetry(
          refresh,
          sender.server,
        );

        // Assert: サーバーの NONCE は nonce cookie で始まり、提供された一覧の最初の algorithm を選んでいる
        expect(sender.nonce?.toString().startsWith(cookie)).toBe(true);
        expect(sender.passwordAlgorithm?.algorithm).toBe(algorithm);
        // Assert: request と、それを受け付けたサーバーの応答は、その algorithm に合った同じ integrity 属性で署名されている
        expect(refresh.attributesKeys).toContain(integrity);
        expect(response.attributesKeys).toContain(integrity);

        // Act / Assert: CreatePermission / ChannelBind を経て、relay 経由でデータが届く
        await expect(
          exchangeOverTurnRequests(sender, receiver, "over-relay"),
        ).resolves.toBe("over-relay");
      } finally {
        await sender.close();
        await receiver.close();
        await server.close();
      }
    },
  );

  test("1章: cookie なしで MD5 だけを挙げる challenge (下流が使うサーバーの形) でも Allocate が 1 回の再試行で成功する", async () => {
    // Arrange: 未認証 Allocate には報告と同じ形の 401、認証付きには MESSAGE-INTEGRITY-SHA256 付きの成功を返すサーバー
    const harness = createTurnCredentialHarness({ authenticated: false });
    harness.answer = (request, index) =>
      parseMessage(harness.requests[index].bytes, turnTestIntegrityKey())
        ? createSignedTurnSuccessResponse(
            request,
            turnTestIntegrityKey(),
            "sha256",
          )
        : createMd5OnlyPasswordAlgorithmsChallenge(request, 401, harness.nonce);

    try {
      // Act: allocation を作る (修正前はここで 401 の TransactionFailed になった)
      await harness.turn.connectionMade();

      // Assert: relay を得て、再試行は MD5 を選んで PASSWORD-ALGORITHM と MESSAGE-INTEGRITY-SHA256 で署名した
      expect(harness.turn.relayedAddress).toBeDefined();
      const retry = parseMessage(
        harness.requestsOf(methods.ALLOCATE)[1].bytes,
        turnTestIntegrityKey(),
      );
      expect(retry?.getAttributeValue("PASSWORD-ALGORITHM")).toEqual(
        Buffer.from([0, 1, 0, 0]),
      );
      expect(retry?.attributesKeys).toContain("MESSAGE-INTEGRITY-SHA256");
    } finally {
      await harness.turn.close();
    }
  });
});
