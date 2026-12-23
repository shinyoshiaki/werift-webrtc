import { HandshakeType } from "../../../../src/handshake/const";
import { ServerHelloDone } from "../../../../src/handshake/message/server/helloDone";

describe("handshake_message_server_helloDone", () => {
  test("deSerialize -> serialize round trip of the empty body", () => {
    // Act: 空の body を読み、書き戻す
    const message = ServerHelloDone.deSerialize(Buffer.alloc(0));
    const serialized = message.serialize();

    // Assert: 空の body に戻り、msg_type は ServerHelloDone のまま
    expect(serialized).toEqual(Buffer.alloc(0));
    expect(message.msgType).toBe(HandshakeType.server_hello_done_14);
    expect(message).toEqual(ServerHelloDone.createEmpty());
  });

  test("toFragment wraps the empty body", () => {
    // Arrange
    const message = ServerHelloDone.createEmpty();
    message.messageSeq = 3;

    // Act: handshake fragment にする
    const fragment = message.toFragment();

    // Assert: 長さ 0 の ServerHelloDone fragment になる
    expect(fragment.msg_type).toBe(HandshakeType.server_hello_done_14);
    expect(fragment.message_seq).toBe(3);
    expect(fragment.length).toBe(0);
    expect(fragment.serialize()).toEqual(
      Buffer.from([14, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0]),
    );
  });
});
