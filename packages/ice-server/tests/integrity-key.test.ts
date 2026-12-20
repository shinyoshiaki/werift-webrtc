import { createSecretKey } from "node:crypto";
import { describe, expect, it } from "vitest";

import { classes, methods } from "../src/stun/const";
import { Message, parseMessage, StunIntegrityKey } from "../src/stun/message";
import {
  bindingResponse,
  integrityKey,
  wrongIntegrityKey,
} from "./messageIntegrityUtils";

/** A Binding response with a fixed transaction ID, signed with `sign`. */
const signedResponse = (sign: (message: Message) => Message) =>
  sign(
    new Message(
      methods.BINDING,
      classes.RESPONSE,
      Buffer.alloc(12, 7),
    ).setAttribute("XOR-MAPPED-ADDRESS", ["192.0.2.50", 5000]),
  ).bytes;

/**
 * `StunIntegrityKey` prepares the HMAC key once. Signing and verifying with
 * it must give exactly what the raw key bytes give.
 */
describe("StunIntegrityKey", () => {
  it.each(["sha1", "sha256", "both"] as const)(
    "%s: 署名は Buffer の鍵と同じバイト列になり、どちらの鍵でも検証できる",
    (mode) => {
      // Arrange: 同じ鍵の Buffer と StunIntegrityKey
      const prepared = new StunIntegrityKey(integrityKey);

      // Act: それぞれで署名する
      const withBuffer = signedResponse((m) =>
        m.addIntegrity(integrityKey, mode).addFingerprint(),
      );
      const withPrepared = signedResponse((m) =>
        m.addIntegrity(prepared, mode).addFingerprint(),
      );

      // Assert: 同じバイト列で、どちらの鍵でも検証でき、違う鍵では検証できない
      expect(withPrepared).toEqual(withBuffer);
      expect(parseMessage(withBuffer, prepared)).toBeDefined();
      expect(parseMessage(withPrepared, integrityKey)).toBeDefined();
      expect(
        parseMessage(withPrepared, new StunIntegrityKey(wrongIntegrityKey)),
      ).toBeUndefined();
    },
  );

  it("fromPassword は UTF-8 のバイト列を鍵にし、元の Buffer を書き換えても影響しない", () => {
    // Arrange: パスワードの Buffer から作った鍵
    const bytes = Buffer.from("pässwörd", "utf8");
    const fromBytes = new StunIntegrityKey(bytes);
    const fromPassword = StunIntegrityKey.fromPassword("pässwörd");

    // Act: 元の Buffer を書き換えてから署名する
    bytes.fill(0);
    const signed = bindingResponse().addMessageIntegrity(fromBytes).bytes;

    // Assert: 鍵は作成時点のバイト列のまま
    expect(fromPassword.bytes).toEqual(Buffer.from("pässwörd", "utf8"));
    expect(parseMessage(signed, fromPassword)).toBeDefined();
  });
});

/**
 * `Message` signing / `parseMessage` accept a `StunIntegrityKey` in addition
 * to the key bytes; anything else still goes to `createHmac` as before the
 * prepared key existed (untyped callers passing a Uint8Array, a string or a
 * KeyObject).
 */
describe("non-Buffer integrity keys", () => {
  it("non-Buffer keys createHmac accepts still sign and verify", () => {
    // Arrange: Buffer の鍵と、同じバイト列の Uint8Array・文字列・KeyObject
    const keys: [string, unknown][] = [
      ["Uint8Array", new Uint8Array(integrityKey)],
      ["string", integrityKey.toString("latin1")],
      ["KeyObject", createSecretKey(integrityKey)],
    ];
    const withBuffer = signedResponse((m) =>
      m.addIntegrity(integrityKey, "both").addFingerprint(),
    );

    for (const [label, key] of keys) {
      // Act: Buffer 以外の鍵で署名する
      const signed = signedResponse((m) =>
        m.addIntegrity(key as Buffer, "both").addFingerprint(),
      );

      // Assert: Buffer の鍵と同じ署名になり、その鍵で検証できる
      expect(signed, label).toEqual(withBuffer);
      expect(parseMessage(withBuffer, key as Buffer), label).toBeDefined();
    }
  });
});
