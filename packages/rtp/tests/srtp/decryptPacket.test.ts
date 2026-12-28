import { RtpHeader, SrtpSession } from "../../src";
import { ExtensionProfiles } from "../../src/rtp/rtp";

const profiles = [
  { name: "AES-CM", profile: 0x0001, saltLength: 14 },
  { name: "AES-GCM", profile: 0x0007, saltLength: 12 },
] as const;

describe("SrtpSession.decryptPacket", () => {
  test.each(profiles)(
    "a decrypted packet keeps no reference to the encrypted datagram ($name)",
    ({ profile, saltLength }) => {
      // Arrange
      const key = Buffer.alloc(16, 1);
      const salt = Buffer.alloc(saltLength, 2);
      const config = {
        profile,
        keys: {
          localMasterKey: key,
          localMasterSalt: salt,
          remoteMasterKey: key,
          remoteMasterSalt: salt,
        },
      };
      const extensions = [
        { id: 1, payload: Buffer.from("mid") },
        { id: 2, payload: Buffer.from([0x12, 0x34]) },
      ];
      const encrypted = new SrtpSession(config).encrypt(
        Buffer.alloc(1000, 7),
        new RtpHeader({
          ssrc: 5000,
          payloadType: 96,
          extension: true,
          extensionProfile: ExtensionProfiles.OneByte,
          extensions,
        }),
      );
      // 共有プールではなく、専用の ArrayBuffer に置いた受信データグラム
      const datagram = Buffer.allocUnsafeSlow(encrypted.length);
      encrypted.copy(datagram);

      // Act: 復号する
      const packet = new SrtpSession(config).decryptPacket(datagram);

      // Assert: payload も拡張も、データグラムのメモリを参照しない
      expect(packet.header.extensions).toHaveLength(extensions.length);
      expect(packet.payload.buffer).not.toBe(datagram.buffer);
      for (const { payload } of packet.header.extensions) {
        expect(payload.buffer).not.toBe(datagram.buffer);
        // 共有プールの一部でもない (数バイトがプール全体を保持しない)
        expect(payload.buffer.byteLength).toBe(payload.length);
      }

      // Act: データグラムを上書きする
      datagram.fill(0);

      // Assert: 拡張の値は変わらない
      expect(packet.header.extensions).toEqual(extensions);
    },
  );
});
