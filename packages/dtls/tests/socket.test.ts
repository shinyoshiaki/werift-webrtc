import { UdpTransport } from "../../common/src";
import { DtlsSocket } from "../src";
import { SessionType } from "../src/cipher/suites/abstract";
import { DtlsRandom } from "../src/handshake/random";
import { certPem, keyPem } from "./fixture";
import { createDtlsPair } from "./utils";

describe("socket", () => {
  test("TestExportKeyingMaterial", async () => {
    const exportLabel = "EXTRACTOR-dtls_srtp";

    const expectedServerKey = Buffer.from([
      0x61, 0x09, 0x9d, 0x7d, 0xcb, 0x08, 0x52, 0x2c, 0xe7, 0x7b,
    ]);
    const expectedClientKey = Buffer.from([
      0x87, 0xf0, 0x40, 0x02, 0xf6, 0x1c, 0xf1, 0xfe, 0x8c, 0x77,
    ]);
    const rand = Buffer.alloc(28);

    const socket = new DtlsSocket(
      {
        transport: await UdpTransport.init("udp4"),
        key: keyPem,
        cert: certPem,
      },
      SessionType.SERVER,
    );
    socket.cipher.localRandom = new DtlsRandom(500, rand);
    socket.cipher.remoteRandom = new DtlsRandom(1000, rand);
    socket.cipher.masterSecret = Buffer.from([]);
    socket.cipher.cipherSuite = 0xc02b;

    expect(socket.exportKeyingMaterial(exportLabel, 10)).toEqual(
      expectedServerKey,
    );

    socket.sessionType = SessionType.CLIENT;
    expect(socket.exportKeyingMaterial(exportLabel, 10)).toEqual(
      expectedClientKey,
    );
  });
});

describe("waitForReady", () => {
  /** 共通 Arrange: 接続前の DTLS 1.2 client（waitForReady の待ちを直接使う） */
  const arrangeWaiter = () => {
    const { client } = createDtlsPair();
    return (client as any).waitForReady as (
      condition: () => boolean,
    ) => Promise<void>;
  };

  test("resolves when the condition becomes true during the last sleep", async () => {
    // Arrange: 最後の条件確認（約 3.6 s）より後、期限（約 4.5 s）より前に満たされる条件
    const waitForReady = arrangeWaiter();
    const start = Date.now();

    // Act: 約 4.0 s 後に満たされる条件で待つ
    const result = await waitForReady(() => Date.now() - start >= 4_000).then(
      () => "resolved",
      (e: Error) => e.message,
    );

    // Assert: 期限の直前にもう一度確認して resolve する（timeout にしない）
    expect(result).toBe("resolved");
  }, 10_000);

  test("rejects with a timeout when the condition never holds", async () => {
    // Arrange: 満たされない条件
    const waitForReady = arrangeWaiter();

    // Act: 期限まで待つ
    const result = await waitForReady(() => false).then(
      () => "resolved",
      (e: Error) => e.message,
    );

    // Assert: 期限切れで reject する
    expect(result).toBe("waitForReady timeout");
  }, 10_000);
});
