import { describe, expect, test } from "vitest";
import { EncryptedExtensions } from "../../../src/handshake/message/tls13/encryptedExtensions";
import { KeyUpdate } from "../../../src/handshake/message/tls13/keyUpdate";
import { NewSessionTicket } from "../../../src/handshake/message/tls13/newSessionTicket";

describe("TLS 1.3 message codec after Sans-I/O cleanup", () => {
  test("EncryptedExtensions / KeyUpdate / NewSessionTicket keep their wire bytes", () => {
    // Arrange: 空の EncryptedExtensions、KeyUpdate 0/1、NewSessionTicket
    const encryptedExtensions = new EncryptedExtensions();
    const keyUpdate = new KeyUpdate(true);
    const ticket = new NewSessionTicket(
      86400,
      0x11223344,
      Buffer.from([1, 2]),
      Buffer.from("t"),
    );

    // Act: 直列化して読み直す
    const encryptedExtensionsBytes = encryptedExtensions.serialize();
    const keyUpdateBytes = keyUpdate.serialize();
    const ticketBytes = ticket.serialize();
    const parsedTicket = NewSessionTicket.deSerialize(ticketBytes);

    // Assert: 既存のバイト列と一致し、読み直しでも値が保たれる
    expect(encryptedExtensionsBytes.toString("hex")).toBe("0000");
    expect(keyUpdateBytes).toEqual(Buffer.from([1]));
    expect(ticketBytes.toString("hex")).toBe(
      "00015180112233440201020001740000",
    );
    expect(KeyUpdate.deSerialize(Buffer.from([0])).requestUpdate).toBe(false);
    expect(parsedTicket.ticket.toString()).toBe("t");
    expect(parsedTicket.ticketNonce).toEqual(Buffer.from([1, 2]));
  });
});
