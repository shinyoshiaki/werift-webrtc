import { describe, expect, test, vi } from "vitest";

import { classes, methods } from "../../src/stun/const";
import { Message, StunIntegrityKey } from "../../src/stun/message";
import { StunProtocol } from "../../src/stun/protocol";
import { transactionIntegrityKey } from "../../src/stun/transaction";
import type { TransactionRequestOptions } from "../../src/types/model";
import { createConnectedPair, createTestConnection } from "../utils";

/**
 * The ICE agent signs and verifies with a prepared (cached) STUN key, but
 * `Protocol.request` keeps its public signature: implementations receive the
 * key bytes as a fresh `Buffer`, as before the key cache, and the prepared key
 * travels in the options only for werift's own protocols.
 */
describe("prepared STUN integrity key", () => {
  test("the prepared key is used only when its bytes equal integrityKey", () => {
    // Arrange: 同じパスワードの Buffer と前計算した鍵、別のパスワードの Buffer
    const prepared = StunIntegrityKey.fromPassword("remote-password");
    const same = Buffer.from("remote-password", "utf8");
    const other = Buffer.from("other-password", "utf8");

    // Act: 3 通りの組み合わせで署名・検証に使う鍵を選ぶ
    const matched = transactionIntegrityKey({
      integrityKey: same,
      preparedIntegrityKey: prepared,
    });
    const mismatched = transactionIntegrityKey({
      integrityKey: other,
      preparedIntegrityKey: prepared,
    });
    const unsigned = transactionIntegrityKey({
      preparedIntegrityKey: prepared,
    });

    // Assert: 一致したときだけ前計算した鍵、違えば渡された Buffer、鍵なしなら署名しない
    expect(matched).toBe(prepared);
    expect(mismatched).toBe(other);
    expect(unsigned).toBeUndefined();
  });

  test("a request signed with a matching prepared key has the bytes of one signed with the Buffer", async () => {
    // Arrange: 同じトランザクション ID の 2 つの要求と、送信を記録するだけの StunProtocol
    const protocol = new StunProtocol();
    const sent: Buffer[] = [];
    (protocol as any).transport = {
      closed: false,
      addressFamily: 4,
      send: (data: Buffer) => {
        sent.push(Buffer.from(data));
        return Promise.resolve();
      },
    };
    const transactionId = Buffer.alloc(12, 3);
    const request = () =>
      new Message(methods.BINDING, classes.REQUEST, transactionId).setAttribute(
        "USERNAME",
        "remote:local",
      );
    const key = Buffer.from("remote-password", "utf8");
    const options = { retransmissions: 0, responseTimeout: 1 };

    // Act: Buffer だけで署名した要求と、一致する前計算鍵を添えた要求を送る
    await protocol
      .request(request(), ["127.0.0.1", 9], key, options)
      .catch(() => undefined);
    await protocol
      .request(request(), ["127.0.0.1", 9], key, {
        ...options,
        preparedIntegrityKey: StunIntegrityKey.fromPassword("remote-password"),
      })
      .catch(() => undefined);

    // Assert: 2 つの要求は同じバイト列で署名される
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  test("Protocol.request receives the remote password bytes as a fresh Buffer on every connectivity and consent check", async () => {
    // Arrange: request の第 3 引数を記録する spy
    const request = vi.spyOn(StunProtocol.prototype, "request");
    try {
      // Act: 2 つの ICE agent を接続する
      const { a, b } = await createConnectedPair();
      try {
        const signed = request.mock.calls.filter(
          (args) => args[2] !== undefined,
        );
        const keys = signed.map((args) => args[2]);

        // Assert: 鍵は毎回新しい Buffer で、相手のパスワードの UTF-8 バイト列
        expect(keys.length).toBeGreaterThan(0);
        for (const key of keys) {
          expect(Buffer.isBuffer(key)).toBe(true);
          expect([a.remotePassword, b.remotePassword]).toContain(
            key!.toString("utf8"),
          );
        }
        expect(new Set(keys).size).toBe(keys.length);
        // Assert: どの要求にも同じバイト列の前計算鍵が添えられている
        for (const [, , key, options] of signed) {
          expect(
            (options as TransactionRequestOptions).preparedIntegrityKey?.bytes,
          ).toEqual(key);
        }
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    } finally {
      request.mockRestore();
    }
  });

  test("writing to the prepared key's bytes does not change the password bytes of later requests", async () => {
    // Arrange: 接続前の ICE agent と、1 回目の check に渡される引数
    const connection = createTestConnection(true);
    const internals = connection as unknown as {
      integrityRequestArgs(
        password: string,
        options: TransactionRequestOptions,
      ): [Buffer, TransactionRequestOptions];
    };
    try {
      const [, options] = internals.integrityRequestArgs("remote-password", {});

      // Act: Protocol の実装が前計算鍵の bytes を壊した後に、次の check の引数を作る
      options.preparedIntegrityKey!.bytes.fill(0);
      const [key, next] = internals.integrityRequestArgs("remote-password", {});

      // Assert: パスワードのバイト列は元のままで、署名にも正しい鍵が選ばれる
      expect(key.toString("utf8")).toBe("remote-password");
      expect(transactionIntegrityKey({ ...next, integrityKey: key })).toBe(key);
    } finally {
      await connection.close();
    }
  });
});
