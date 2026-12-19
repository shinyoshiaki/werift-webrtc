import { describe, expect, test } from "vitest";

import { parseMessage, type TurnServerProtocolOptions } from "../src";
import {
  createTurnCredentialServer,
  credentialKey,
  makeAllocateRequest,
  PasswordAlgorithm,
  passwordAlgorithmValue,
  type SignOptions,
  signRequest,
  TURN_CREDENTIALS,
} from "./turnCredentialUtils";

const SHA256_AND_MD5 = Buffer.from([0, 2, 0, 0, 0, 1, 0, 0]);

describe("TURN long-term credentials of RFC 8489 §9.2.4", () => {
  test("401 は Password algorithms bit 付きの nonce cookie と PASSWORD-ALGORITHMS (SHA-256, MD5) を返す", () => {
    // Arrange: 既定の TURN サーバー
    const server = createTurnCredentialServer();

    // Act: 認証なしの Allocate を送る
    const { message } = server.send(makeAllocateRequest());

    // Assert: REALM、Password algorithms bit だけが立った nonce cookie で始まる NONCE、優先順の PASSWORD-ALGORITHMS が返る
    expect(message.getAttributeValue("ERROR-CODE")[0]).toBe(401);
    expect(message.getAttributeValue("REALM")).toBe(TURN_CREDENTIALS.realm);
    expect(message.getAttributeValue("NONCE").toString()).toMatch(
      /^obMatJos2gAAA[0-9a-f]{32}$/,
    );
    expect(message.getAttributeValue("PASSWORD-ALGORITHMS")).toEqual(
      SHA256_AND_MD5,
    );
  });

  test("passwordAlgorithms: [] では feature bit のない nonce cookie を使い、PASSWORD-ALGORITHMS を返さない", () => {
    // Arrange: Password algorithms を無効にした TURN サーバー
    const server = createTurnCredentialServer({ passwordAlgorithms: [] });

    // Act: 認証なしの Allocate を送る
    const { message } = server.send(makeAllocateRequest());

    // Assert: cookie は全 bit 0 で、PASSWORD-ALGORITHMS は付かない
    expect(message.getAttributeValue("NONCE").toString()).toMatch(
      /^obMatJos2AAAA/,
    );
    expect(message.attributesKeys).not.toContain("PASSWORD-ALGORITHMS");
  });

  test.each([
    {
      name: "PASSWORD-ALGORITHM(S) のない RFC 5389 形式 (MD5 / MESSAGE-INTEGRITY)",
      sign: { integrity: "sha1" as const },
      key: PasswordAlgorithm.MD5,
      responseIntegrity: "MESSAGE-INTEGRITY",
      otherIntegrity: "MESSAGE-INTEGRITY-SHA256",
    },
    {
      name: "PASSWORD-ALGORITHM が SHA-256",
      sign: {
        integrity: "sha256" as const,
        passwordAlgorithms: SHA256_AND_MD5,
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.SHA256),
      },
      key: PasswordAlgorithm.SHA256,
      responseIntegrity: "MESSAGE-INTEGRITY-SHA256",
      otherIntegrity: "MESSAGE-INTEGRITY",
    },
    {
      name: "PASSWORD-ALGORITHM が MD5",
      sign: {
        integrity: "sha256" as const,
        passwordAlgorithms: SHA256_AND_MD5,
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
      key: PasswordAlgorithm.MD5,
      responseIntegrity: "MESSAGE-INTEGRITY-SHA256",
      otherIntegrity: "MESSAGE-INTEGRITY",
    },
  ])(
    "$name の Allocate を受け付け、その鍵で署名した成功を返す",
    ({ sign, key, responseIntegrity, otherIntegrity }) => {
      // Arrange: 401 で NONCE を受け取る
      const server = createTurnCredentialServer();
      const nonce = server
        .send(makeAllocateRequest())
        .message.getAttributeValue("NONCE");

      // Act: algorithm に合った鍵で署名した Allocate を送る
      const { bytes, message } = server.send(
        signRequest(makeAllocateRequest(), {
          nonce,
          key: credentialKey(key),
          ...sign,
        }),
      );

      // Assert: 成功し、応答はその鍵で検証でき、PASSWORD-ALGORITHM(S) のない request にだけ MESSAGE-INTEGRITY で答える
      expect(message.messageClass).toBe(0x0100);
      expect(parseMessage(bytes, credentialKey(key))).toBeDefined();
      expect(message.attributesKeys).toContain(responseIntegrity);
      expect(message.attributesKeys).not.toContain(otherIntegrity);
    },
  );

  test.each([
    {
      name: "PASSWORD-ALGORITHM だけ",
      sign: {
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
    },
    {
      name: "PASSWORD-ALGORITHMS だけ",
      sign: { passwordAlgorithms: SHA256_AND_MD5 },
    },
    {
      name: "送ったものと違う PASSWORD-ALGORITHMS",
      sign: {
        passwordAlgorithms: Buffer.from([0, 1, 0, 0]),
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
    },
    {
      name: "同じ長さで順序の違う PASSWORD-ALGORITHMS",
      sign: {
        passwordAlgorithms: Buffer.from([0, 1, 0, 0, 0, 2, 0, 0]),
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
    },
    {
      name: "送ったものの後ろに項目を足した PASSWORD-ALGORITHMS",
      sign: {
        passwordAlgorithms: Buffer.concat([
          SHA256_AND_MD5,
          Buffer.from([0, 1, 0, 0]),
        ]),
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
    },
    {
      name: "一覧にない PASSWORD-ALGORITHM",
      sign: {
        passwordAlgorithms: SHA256_AND_MD5,
        passwordAlgorithm: passwordAlgorithmValue(0x1234),
      },
    },
    {
      name: "MD5 だけを提供するサーバーへの SHA-256 の PASSWORD-ALGORITHM",
      server: { passwordAlgorithms: [PasswordAlgorithm.MD5] },
      sign: {
        passwordAlgorithms: Buffer.from([0, 1, 0, 0]),
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.SHA256),
      },
    },
    { name: "USERNAME なし", sign: { omit: ["USERNAME" as const] } },
    { name: "REALM なし", sign: { omit: ["REALM" as const] } },
    { name: "NONCE なし", sign: { omit: ["NONCE" as const] } },
  ] as {
    name: string;
    server?: TurnServerProtocolOptions;
    sign: Partial<SignOptions>;
  }[])(
    "$name の署名付き request には署名なしの 400 を返す",
    ({ server: options, sign }) => {
      // Arrange: 401 で NONCE を受け取る
      const server = createTurnCredentialServer(options);
      const nonce = server
        .send(makeAllocateRequest())
        .message.getAttributeValue("NONCE");

      // Act: 条件を満たさない署名付き Allocate を送る
      const { message } = server.send(
        signRequest(makeAllocateRequest(), {
          nonce,
          key: credentialKey(PasswordAlgorithm.MD5),
          integrity: "sha256",
          ...sign,
        }),
      );

      // Assert: 400 で、REALM・NONCE・署名を含まない
      expect(message.getAttributeValue("ERROR-CODE")[0]).toBe(400);
      for (const name of [
        "REALM",
        "NONCE",
        "MESSAGE-INTEGRITY",
        "MESSAGE-INTEGRITY-SHA256",
      ]) {
        expect(message.attributesKeys).not.toContain(name);
      }
    },
  );

  test.each([
    {
      name: "知らない USERNAME",
      sign: { username: "nobody" },
      code: 401,
    },
    {
      name: "別の鍵の MESSAGE-INTEGRITY-SHA256",
      sign: {
        integrity: "sha256" as const,
        key: credentialKey(PasswordAlgorithm.SHA256),
        passwordAlgorithms: SHA256_AND_MD5,
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.MD5),
      },
      code: 401,
    },
    { name: "発行していない NONCE", nonce: "obMatJos2gAAAunknown", code: 438 },
  ])(
    "$name の request には REALM・新しい NONCE・PASSWORD-ALGORITHMS 付きの $code を返す",
    ({ sign = {}, nonce: forged, code }) => {
      // Arrange: 401 で NONCE を受け取る
      const server = createTurnCredentialServer();
      const issued = server
        .send(makeAllocateRequest())
        .message.getAttributeValue("NONCE");

      // Act: 認証できない Allocate を送る
      const { message } = server.send(
        signRequest(makeAllocateRequest(), {
          nonce: forged ? Buffer.from(forged) : issued,
          key: credentialKey(PasswordAlgorithm.MD5),
          ...sign,
        }),
      );

      // Assert: クライアントがやり直せる challenge になっている
      expect(message.getAttributeValue("ERROR-CODE")[0]).toBe(code);
      expect(message.getAttributeValue("REALM")).toBe(TURN_CREDENTIALS.realm);
      expect(message.getAttributeValue("NONCE").toString()).toMatch(
        /^obMatJos2gAAA/,
      );
      expect(message.getAttributeValue("PASSWORD-ALGORITHMS")).toEqual(
        SHA256_AND_MD5,
      );
    },
  );

  test.each([
    { name: "PASSWORD-ALGORITHM(S) なし", sign: {} },
    {
      name: "PASSWORD-ALGORITHM が SHA-256",
      sign: {
        integrity: "sha256" as const,
        passwordAlgorithms: SHA256_AND_MD5,
        passwordAlgorithm: passwordAlgorithmValue(PasswordAlgorithm.SHA256),
      },
    },
  ] as { name: string; sign: Partial<SignOptions> }[])(
    "getPassword を指定しないサーバーは $name の正しく署名された Allocate に 401 を返す",
    ({ sign }) => {
      // Arrange: getPassword のないサーバーから 401 で NONCE を受け取る
      const server = createTurnCredentialServer({ getPassword: undefined });
      const nonce = server
        .send(makeAllocateRequest())
        .message.getAttributeValue("NONCE");

      // Act: TURN_CREDENTIALS の鍵で正しく署名した Allocate を送る
      const { message } = server.send(
        signRequest(makeAllocateRequest(), {
          nonce,
          key: credentialKey(
            sign.passwordAlgorithm
              ? PasswordAlgorithm.SHA256
              : PasswordAlgorithm.MD5,
          ),
          ...sign,
        }),
      );

      // Assert: パスワードが分からないので、従来どおり認証に失敗して新しい NONCE 付きの 401 になる
      expect(message.getAttributeValue("ERROR-CODE")[0]).toBe(401);
      expect(message.getAttributeValue("NONCE")).toBeDefined();
    },
  );
});
