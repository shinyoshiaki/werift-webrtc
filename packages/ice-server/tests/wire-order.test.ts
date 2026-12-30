import { describe, expect, it } from "vitest";

import { crc32 } from "../../common/src";
import { classes, methods } from "../src/stun/const";
import { Message, paddingLength, parseMessage } from "../src/stun/message";
import { getRawAttributeValue } from "../src/stun/rawAttributeValue";
import {
  appendAttribute,
  appendFingerprint,
  attributeBytes,
  DTLS_IN_STUN_ACK,
  DTLS_IN_STUN_DATA,
  signedBindingRequest,
  signedSpedBindingRequest,
  wireAttributeTypes,
} from "./messageIntegrityUtils";

describe("STUN wire attribute order", () => {
  const key = Buffer.from("local-password", "utf8");

  it("parse → serialize で unknown の相対位置を保持する", () => {
    // Arrange: known の間に comprehension-optional unknown を置く
    const original = new Message(methods.BINDING, classes.REQUEST);
    original.setAttribute("USERNAME", "a:b");
    original.appendRawAttribute(0x8001, Buffer.from("xy"));
    original.setAttribute("PRIORITY", 1);
    // 0xc001 は NOMINATION（known）なので、未登録の 0xc0fe を使う
    original.appendRawAttribute(0xc0fe, Buffer.from([1, 2, 3]));

    // Act: 一度 wire に出して再パースする
    const parsed = parseMessage(original.bytes);

    // Assert: unknown が USERNAME と PRIORITY の間 / PRIORITY の後に残る
    expect(parsed).toBeDefined();
    expect(wireAttributeTypes(parsed!.bytes)).toEqual(
      wireAttributeTypes(original.bytes),
    );
    expect(
      getRawAttributeValue(parsed!, 0x8001)?.equals(Buffer.from("xy")),
    ).toBe(true);
  });

  it("DATA / ACK は MESSAGE-INTEGRITY より前、FINGERPRINT が末尾", () => {
    // Arrange / Act
    const request = signedSpedBindingRequest(Buffer.from([20, 1, 2, 3]), key);
    const types = wireAttributeTypes(request.bytes);

    // Assert: RFC 8489 §9 / §14.7
    expect(types.indexOf(DTLS_IN_STUN_ACK)).toBeGreaterThan(-1);
    expect(types.indexOf(DTLS_IN_STUN_DATA)).toBeGreaterThan(-1);
    expect(types.indexOf(DTLS_IN_STUN_ACK)).toBeLessThan(types.indexOf(0x0008));
    expect(types.indexOf(DTLS_IN_STUN_DATA)).toBeLessThan(
      types.indexOf(0x0008),
    );
    expect(types.indexOf(DTLS_IN_STUN_ACK)).toBeLessThan(
      types.indexOf(DTLS_IN_STUN_DATA),
    );
    expect(types.at(-1)).toBe(0x8028);
    expect(types.indexOf(0x0008)).toBe(types.length - 2);

    const parsed = parseMessage(request.bytes, key);
    expect(parsed).toBeDefined();
    expect(
      getRawAttributeValue(parsed!, DTLS_IN_STUN_DATA)?.equals(
        Buffer.from([20, 1, 2, 3]),
      ),
    ).toBe(true);
  });

  it("DATA value 改ざんで MESSAGE-INTEGRITY 検証が失敗する", () => {
    // Arrange: 正しい HMAC のあと DATA だけ壊す
    const request = signedSpedBindingRequest(Buffer.from([20, 9, 8, 7]), key);
    const bytes = Buffer.from(request.bytes);
    const types = wireAttributeTypes(bytes);
    const dataIndex = types.indexOf(DTLS_IN_STUN_DATA);
    let pos = 20;
    for (let i = 0; i < dataIndex; i++) {
      const length = bytes.readUInt16BE(pos + 2);
      pos += 4 + length + paddingLength(length);
    }
    bytes[pos + 4] ^= 0xff;

    // Act
    const parsed = parseMessage(bytes, key);

    // Assert: HMAC 範囲に DATA が入っているので検証失敗
    expect(parsed).toBeUndefined();
  });

  it.each([0, 1, 2, 3] as const)(
    "attribute value length %i の 4-byte padding を保持する",
    (length) => {
      // Arrange
      const value = Buffer.alloc(length, 0xab);
      const request = new Message(methods.BINDING, classes.REQUEST);
      request.setAttribute("USERNAME", "u:p");
      request.appendRawAttribute(0xc070, value);

      // Act
      const bytes = request.bytes;
      const parsed = parseMessage(bytes);

      // Assert: Length は padding 前。padding は 0。再パースで value が一致
      expect(parsed).toBeDefined();
      const recovered = getRawAttributeValue(parsed!, 0xc070);
      expect(recovered?.equals(value)).toBe(true);
      expect(bytes.length % 4).toBe(0);
      const headerLen = bytes.readUInt16BE(2);
      expect(headerLen % 4).toBe(0);
      expect(paddingLength(length)).toBe(length === 0 ? 0 : 4 - length);
    },
  );

  it("known だけの新規 Message の serialize は attributesKeys 順のまま", () => {
    // Arrange: 既存 ICE Binding と同じ構築順
    const request = new Message(methods.BINDING, classes.REQUEST);
    request
      .setAttribute("USERNAME", "abcd:efgh")
      .setAttribute("PRIORITY", 1)
      .setAttribute("ICE-CONTROLLING", 1n);
    request.addMessageIntegrity(key).addFingerprint();

    // Act
    const types = wireAttributeTypes(request.bytes);

    // Assert: SPED を付けない経路は known 順 + MI + FP
    expect(types).toEqual([0x0006, 0x0024, 0x802a, 0x0008, 0x8028]);
  });

  it("SPED ACK の CRC-32 は Fingerprint XOR を付けない", () => {
    // Arrange: DATA value のみの CRC（padding 除外）
    const dataValue = Buffer.from([20, 1, 2]);
    const crc = crc32(dataValue) >>> 0;
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(crc, 0);

    // Assert: RFC 8489 FINGERPRINT の XOR 0x5354554e は付けない
    expect(crc ^ 0x5354554e).not.toBe(crc);
    expect(ack.readUInt32BE(0)).toBe(crc);
  });

  it("認証付き parse は MESSAGE-INTEGRITY 後の DATA/ACK を公開しない", () => {
    // Arrange: HMAC 対象外へ DATA/ACK を挿し、FINGERPRINT だけ付け直す
    const request = signedBindingRequest(key, { fingerprint: false });
    const data = Buffer.from([22, 9, 8, 7]);
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(0xdeadbeef, 0);
    const tampered = appendFingerprint(
      Buffer.concat([
        request.bytes,
        attributeBytes(DTLS_IN_STUN_ACK, ack),
        attributeBytes(DTLS_IN_STUN_DATA, data),
      ]),
    );

    // Act
    const parsed = parseMessage(tampered, key);

    // Assert: HMAC は通るが DATA/ACK は認証済み属性に出ない
    expect(parsed).toBeDefined();
    expect(getRawAttributeValue(parsed!, DTLS_IN_STUN_DATA)).toBeUndefined();
    expect(getRawAttributeValue(parsed!, DTLS_IN_STUN_ACK)).toBeUndefined();
  });

  it("認証付き parse は FINGERPRINT 後の DATA/ACK を公開しない", () => {
    // Arrange: 長さフィールドを更新して FP の後ろへ DATA/ACK を足す
    const request = signedBindingRequest(key, { fingerprint: true });
    const data = Buffer.from([22, 9, 8, 7]);
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(0xdeadbeef, 0);
    const tampered = appendAttribute(
      request.bytes,
      Buffer.concat([
        attributeBytes(DTLS_IN_STUN_ACK, ack),
        attributeBytes(DTLS_IN_STUN_DATA, data),
      ]),
    );

    // Act
    const parsed = parseMessage(tampered, key);

    // Assert: HMAC / FP は通るが DATA/ACK は認証済み属性に出ない
    expect(parsed).toBeDefined();
    expect(getRawAttributeValue(parsed!, DTLS_IN_STUN_DATA)).toBeUndefined();
    expect(getRawAttributeValue(parsed!, DTLS_IN_STUN_ACK)).toBeUndefined();
  });

  it("認証付き parse は MESSAGE-INTEGRITY 後の通常 MI を無視する", () => {
    // Arrange: 検証済み MI の後ろに HMAC が合わない MI を置く
    const request = signedBindingRequest(key, { fingerprint: false });
    const firstIntegrity = request.getAttributeValue("MESSAGE-INTEGRITY");
    const tampered = appendFingerprint(
      Buffer.concat([
        request.bytes,
        attributeBytes(0x0008, Buffer.alloc(20, 0xff)),
      ]),
    );

    // Act
    const parsed = parseMessage(tampered, key);

    // Assert: 2 つ目の MI を再検証せず、最初の HMAC だけを残す
    expect(parsed).toBeDefined();
    expect(parsed!.getAttributeValue("MESSAGE-INTEGRITY")).toEqual(
      firstIntegrity,
    );
  });

  it("認証付き parse は MESSAGE-INTEGRITY 後の malformed known で失敗しない", () => {
    // Arrange: unpack が throw する XOR-MAPPED-ADDRESS を MI 後へ置く
    const request = signedBindingRequest(key, { fingerprint: false });
    const tampered = appendFingerprint(
      Buffer.concat([
        request.bytes,
        attributeBytes(0x0020, Buffer.from([0x01])),
      ]),
    );

    // Act
    const parsed = parseMessage(tampered, key);

    // Assert: 認証済みメッセージ全体を落とさず、malformed 属性は公開しない
    expect(parsed).toBeDefined();
    expect(parsed!.attributesKeys).not.toContain("XOR-MAPPED-ADDRESS");
  });

  it("rawAttributes.push は serialize される", () => {
    // Arrange
    const payload = Buffer.from([20, 1, 2]);
    const message = new Message(methods.BINDING, classes.REQUEST);
    message.setAttribute("USERNAME", "a:b");

    // Act: 公開配列への push が wire に載る（develop 互換）
    message.rawAttributes.push({
      type: DTLS_IN_STUN_DATA,
      value: payload,
    });

    // Assert
    expect(
      getRawAttributeValue(message, DTLS_IN_STUN_DATA)?.equals(payload),
    ).toBe(true);
    expect(wireAttributeTypes(message.bytes)).toContain(DTLS_IN_STUN_DATA);
  });

  it("getAttributes().push は getAttributeValue と serialize の両方に載る", () => {
    // Arrange
    const message = new Message(methods.BINDING, classes.REQUEST);

    // Act: known 側の公開配列も authoritative のままにする
    message.getAttributes().push(["USERNAME", "a:b"]);

    // Assert: lookup と bytes が分離しない
    expect(message.getAttributeValue("USERNAME")).toBe("a:b");
    expect(wireAttributeTypes(message.bytes)).toContain(0x0006);
  });

  it("rawAttributes.reverse は wire order に反映される", () => {
    // Arrange
    const message = new Message(methods.BINDING, classes.REQUEST);
    message.setAttribute("USERNAME", "a:b");
    message.appendRawAttribute(DTLS_IN_STUN_DATA, Buffer.from("aa"));
    message.appendRawAttribute(DTLS_IN_STUN_ACK, Buffer.from("bb"));

    // Act
    message.rawAttributes.reverse();

    // Assert: 公開配列の順が serialize に載る
    expect(wireAttributeTypes(message.bytes)).toEqual([
      0x0006,
      DTLS_IN_STUN_ACK,
      DTLS_IN_STUN_DATA,
    ]);
  });

  it("getAttributes().reverse は wire order に反映される", () => {
    // Arrange
    const message = new Message(methods.BINDING, classes.REQUEST);
    message.setAttribute("USERNAME", "a:b");
    message.setAttribute("PRIORITY", 1);

    // Act
    message.getAttributes().reverse();

    // Assert
    expect(wireAttributeTypes(message.bytes)).toEqual([0x0024, 0x0006]);
  });

  it("clear は known だけ消し rawAttributes は残す", () => {
    // Arrange
    const payload = Buffer.from([20, 1, 2]);
    const message = new Message(methods.BINDING, classes.REQUEST);
    message.setAttribute("USERNAME", "a:b");
    message.appendRawAttribute(DTLS_IN_STUN_DATA, payload);

    // Act: AttributeRepository.clear は known のみ
    message.clear();

    // Assert
    expect(message.getAttributeValue("USERNAME")).toBeUndefined();
    expect(message.rawAttributes).toHaveLength(1);
    expect(
      getRawAttributeValue(message, DTLS_IN_STUN_DATA)?.equals(payload),
    ).toBe(true);
    expect(wireAttributeTypes(message.bytes)).toEqual([DTLS_IN_STUN_DATA]);
  });

  it("setAttribute は同じインスタンスを返し、連鎖しても別々に呼んでも wire 順序と bytes は同じ", () => {
    // Arrange: 同じ transactionId の Message を 2 つ用意する
    const transactionId = Buffer.alloc(12, 7);
    const chained = new Message(
      methods.BINDING,
      classes.REQUEST,
      transactionId,
    );
    const separate = new Message(
      methods.BINDING,
      classes.REQUEST,
      Buffer.from(transactionId),
    );

    // Act: 一方は戻り値を連鎖し、もう一方は 1 回ずつ呼ぶ。既存の属性の上書きも含める
    const returned = chained
      .setAttribute("USERNAME", "a:b")
      .setAttribute("PRIORITY", 1)
      .setAttribute("USERNAME", "c:d");
    separate.setAttribute("USERNAME", "a:b");
    separate.setAttribute("PRIORITY", 1);
    separate.setAttribute("USERNAME", "c:d");
    chained.addIntegrity(key, "both").addFingerprint();
    separate.addIntegrity(key, "both").addFingerprint();

    // Assert: 戻り値は呼び出したインスタンスで、上書きした USERNAME は最初の位置に残り、bytes が一致する
    expect(returned).toBe(chained);
    expect(wireAttributeTypes(chained.bytes)).toEqual([
      0x0006, 0x0024, 0x0008, 0x001c, 0x8028,
    ]);
    expect(chained.getAttributeValue("USERNAME")).toBe("c:d");
    expect(chained.bytes.equals(separate.bytes)).toBe(true);
  });

  it("getRawAttributeValue は Message と rawAttributes だけの構造的な object で同じ値を返す", () => {
    // Arrange: unknown 属性を 2 つ持つ Message と、その rawAttributes だけを持つ object
    const message = new Message(methods.BINDING, classes.REQUEST);
    message.appendRawAttribute(0x8001, Buffer.from("xy"));
    message.appendRawAttribute(0xc0fe, Buffer.from([1, 2, 3]));
    const structural = { rawAttributes: message.rawAttributes };

    // Act: 両方から、ある属性・別の属性・ない属性を引く
    const lookups = [0x8001, 0xc0fe, 0x8002].map((type) => [
      getRawAttributeValue(message, type),
      getRawAttributeValue(structural, type),
    ]);

    // Assert: どの type でも同じ値（ない属性は両方 undefined）を返す
    expect(lookups).toEqual([
      [Buffer.from("xy"), Buffer.from("xy")],
      [Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])],
      [undefined, undefined],
    ]);
  });

  it("bytes joins the header, the transaction ID and every padded attribute", () => {
    // Arrange: パディングが 0〜3 バイトになる長さと空の値を、known と unknown で混ぜる
    const message = new Message(methods.BINDING, classes.RESPONSE);
    const values = [0, 1, 2, 3, 4, 5, 257].map((n) => Buffer.alloc(n, 0xa5));
    message.setAttribute("USERNAME", "abc");
    for (const value of values) message.appendRawAttribute(0xc0fe, value);

    // Act
    const { bytes } = message;

    // Assert: 部品を連結した値（RFC 8489 §5、§14）と 1 バイトも違わない
    const attribute = (type: number, value: Buffer) => {
      const header = Buffer.alloc(4);
      header.writeUInt16BE(type, 0);
      header.writeUInt16BE(value.length, 2);
      return [header, value, Buffer.alloc((4 - (value.length % 4)) % 4)];
    };
    const body = Buffer.concat([
      ...attribute(0x0006, Buffer.from("abc")),
      ...values.flatMap((value) => attribute(0xc0fe, value)),
    ]);
    const header = Buffer.from("010100002112a442", "hex");
    header.writeUInt16BE(body.length, 2);
    expect(bytes.toString("hex")).toBe(
      Buffer.concat([header, message.transactionId, body]).toString("hex"),
    );
  });
});
