import { describe, expect, test } from "vitest";

import { StunKeyCache } from "../../src/internal/stunKeyCache";
import { classes, methods } from "../../src/stun/const";
import { Message, parseMessage } from "../../src/stun/message";
import { createTestConnection } from "../utils";

/** A Binding request signed with `key`, as wire bytes. */
const signedRequest = (key: Parameters<Message["addMessageIntegrity"]>[0]) =>
  new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", "remote:local")
    .addMessageIntegrity(key)
    .addFingerprint().bytes;

describe("StunKeyCache", () => {
  test("同じパスワードには同じ鍵を返し、変わったパスワードには新しい鍵を作る", () => {
    // Arrange: 空のキャッシュ
    const cache = new StunKeyCache();

    // Act: 同じパスワードを 2 回、別のパスワードを 1 回引く
    const first = cache.get("password-1");
    const again = cache.get("password-1");
    const other = cache.get("password-2");

    // Assert: 同じパスワードは同じ鍵、別のパスワードは別の鍵
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    expect(other.bytes.toString()).toBe("password-2");
  });

  test("古いパスワードは上限を超えると捨てられ、次に引くと作り直す", () => {
    // Arrange: 1 つ目のパスワードの鍵を作ったキャッシュ
    const cache = new StunKeyCache();
    const first = cache.get("p0");

    // Act: 上限を超える数のパスワードを引いてから、1 つ目をもう一度引く
    for (let i = 1; i <= 4; i++) cache.get(`p${i}`);
    const rebuilt = cache.get("p0");

    // Assert: 捨てられた鍵は作り直され、同じ鍵バイトになる
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.bytes).toEqual(first.bytes);
  });

  test("ICE restart でパスワードが変わると、新しいパスワードで署名・検証し、古いパスワードの署名は通らない", async () => {
    // Arrange: パスワードの鍵を使い始めた ICE agent
    const connection = createTestConnection(true);
    const keys = (connection as any).stunKeys as StunKeyCache;
    const oldPassword = connection.localPassword;
    const signedWithOld = signedRequest(keys.get(oldPassword));

    try {
      // Act: ICE restart で新しい資格情報に入れ替える
      await connection.restart();
      const newPassword = connection.localPassword;
      const signedWithNew = signedRequest(keys.get(newPassword));

      // Assert: パスワードは変わり、新しい鍵の署名は新しいパスワードでだけ通る
      expect(newPassword).not.toBe(oldPassword);
      expect(
        parseMessage(signedWithNew, Buffer.from(newPassword, "utf8")),
      ).toBeDefined();
      expect(
        parseMessage(signedWithNew, Buffer.from(oldPassword, "utf8")),
      ).toBeUndefined();
      // Assert: 古いパスワードの署名は新しいパスワードの鍵では通らない
      expect(
        parseMessage(signedWithOld, keys.get(newPassword)),
      ).toBeUndefined();
    } finally {
      await connection.close();
    }
  });
});
