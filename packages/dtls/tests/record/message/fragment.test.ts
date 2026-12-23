import { HandshakeType } from "../../../src/handshake/const";
import { ClientHello } from "../../../src/handshake/message/client/hello";
import { getObjectSummary } from "../../../src/objectSummary";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { createClientHelloFragmentRaw } from "../../utils";

test("record/message/fragment", () => {
  const raw = createClientHelloFragmentRaw();
  const c = FragmentedHandshake.deSerialize(raw);
  expect(raw).toEqual(c.serialize());
  expect(c.length).toBe(0x29);
  expect(c.fragment_length).toBe(0x29);
  expect(c.msg_type).toBe(HandshakeType.client_hello_1);
  const message = ClientHello.deSerialize(c.fragment);
  expect(message.clientVersion).toEqual({ major: 0xfe, minor: 0xfd });
  expect(message.random).toEqual({
    gmt_unix_time: 3056586332,
    random_bytes: Buffer.from([
      0x42, 0x54, 0xff, 0x86, 0xe1, 0x24, 0x41, 0x91, 0x42, 0x62, 0x15, 0xad,
      0x16, 0xc9, 0x15, 0x8d, 0x95, 0x71, 0x8a, 0xbb, 0x22, 0xd7, 0x47, 0xec,
      0xd8, 0x3d, 0xdc, 0x4b,
    ]),
  });
});

describe("FragmentedHandshake.summary", () => {
  test("matches the former getObjectSummary output for a received fragment", () => {
    // Arrange
    const fragment = FragmentedHandshake.deSerialize(
      createClientHelloFragmentRaw(),
    );

    // Act: 明示的なフィールドで作る summary を取得する
    const summary = fragment.summary;

    // Assert: 変更前の getObjectSummary(this) と同じキー・値・順序になる
    expect(summary).toEqual(getObjectSummary(fragment));
    expect(Object.keys(summary)).toEqual(
      Object.keys(getObjectSummary(fragment)),
    );
    expect(summary.fragment).toMatch(/^0xfe,0xfd,0xb6,/);
  });

  test("omits unset fields like the former getObjectSummary", () => {
    // Arrange: msg_type と fragment だけを設定した空の fragment
    const fragment = FragmentedHandshake.createEmpty();
    fragment.msg_type = HandshakeType.finished_20;
    fragment.fragment = Buffer.from([1, 2]);

    // Act: summary を取得する
    const summary = fragment.summary;

    // Assert: undefined のフィールドは含まれず、変更前と一致する
    expect(summary).toEqual({ msg_type: 20, fragment: "0x01,0x02" });
    expect(summary).toEqual(getObjectSummary(fragment));
    expect(FragmentedHandshake.createEmpty().summary).toEqual({});
  });
});
