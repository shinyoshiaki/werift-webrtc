import { AlertDesc, AlertLevel, ContentType } from "../../src/record/const";
import { DtlsPlaintext } from "../../src/record/message/plaintext";
import {
  type Dtls12ReceiveState,
  parsePacket,
  parsePlainText,
} from "../../src/record/receive";

/** socket も鍵も持たない association（epoch 0） */
const createState = (): Dtls12ReceiveState => ({
  options: {},
  sessionId: "session",
  epoch: 0,
  remoteEpoch: 0,
});

/** 復号は恒等変換 */
const identityOpener = { decryptPacket: (pkt: DtlsPlaintext) => pkt.fragment };

const record = (contentType: number, fragment: Buffer, epoch = 0) =>
  new DtlsPlaintext(
    {
      contentType,
      protocolVersion: { major: 254, minor: 253 },
      epoch,
      sequenceNumber: 1,
      contentLen: fragment.length,
    },
    fragment,
  );

describe("DtlsContext なしの parsePlainText", () => {
  test("datagram の record を順に読み、認証済みの record だけが remoteEpoch を進める", () => {
    // Arrange: epoch 0 の ChangeCipherSpec と epoch 1 の application data
    const state = createState();
    const datagram = Buffer.concat([
      record(ContentType.changeCipherSpec, Buffer.from([1])).serialize(),
      record(ContentType.applicationData, Buffer.from("data"), 1).serialize(),
    ]);

    // Act: ログの callback を渡さずに読む
    const messages = parsePacket(datagram).flatMap(
      parsePlainText(state, identityOpener),
    );

    // Assert: 種類・本文・remoteEpoch
    expect(messages).toEqual([
      { type: ContentType.changeCipherSpec, data: undefined },
      { type: ContentType.applicationData, data: Buffer.from("data") },
    ]);
    expect(state.remoteEpoch).toBe(1);
  });

  test("ログは渡した callback に sessionId 付きで届く", () => {
    // Arrange
    const log = vi.fn();
    const err = vi.fn();
    const parse = parsePlainText(createState(), identityOpener, { log, err });

    // Act: ChangeCipherSpec（log）と alert（err）
    parse(record(ContentType.changeCipherSpec, Buffer.from([1])));
    parse(
      record(
        ContentType.alert,
        Buffer.from([AlertLevel.warning, AlertDesc.UserCanceled]),
      ),
    );

    // Assert: 引数は debug にそのまま渡せる並び
    expect(log.mock.calls).toEqual([["session", "change cipher spec"]]);
    expect(err.mock.calls).toEqual([
      [
        "session",
        "ContentType.alert",
        expect.objectContaining({ level: 1, description: 90 }),
        "UserCanceled",
      ],
    ]);
  });
});
