import { resolveAnswerCodecs } from "../../../src/negotiation/answerCodecs";
import { h264, rtx } from "./answerCodecsUtils";

const base = "profile-level-id=42e01f;packetization-mode=1";
const extended = `${base};level-asymmetry-allowed=1`;
const high = "profile-level-id=640c1f;packetization-mode=1";

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );

const resolve = (answer: ReturnType<typeof h264>[]) => {
  const configured = [h264(base, 98), rtx(99, 98)];
  return resolveAnswerCodecs({
    kind: "video",
    offered: configured,
    configured,
    source: undefined,
    remoteCodecs: answer,
    direction: "sendrecv",
  });
};

describe("resolveAnswerCodecs: the send set follows the answer's order", () => {
  test("answer の先頭の互換 format (同じ profile / mode で fmtp が増えた PT 110) が、後ろの完全一致 PT 98 より先に選ばれる", () => {
    // Arrange: 構成・offer は PT 98。answer は PT 110 (互換)、PT 98 (完全一致) の順
    const answer = [h264(extended, 110), h264(base, 98)];

    // Act
    const { send } = resolve(answer);

    // Assert: 送信集合は answer の順で、先頭は PT 110
    expect(send.map((codec) => codec.payloadType)).toEqual([110, 98]);
  });

  test("互換 format・非互換 format・RTX の全順列で、送信集合は answer の順の送信可能な format と RTX になる", () => {
    // Arrange: 互換 2 つ (PT 98 / 110)、非互換 (High, PT 111)、PT 98 の RTX (PT 99) を並べ替える
    const codecs = [
      h264(base, 98),
      h264(extended, 110),
      h264(high, 111),
      rtx(99, 98),
    ];
    for (const answer of permutations(codecs)) {
      // Act
      const { send } = resolve(answer);

      // Assert: High は送信集合に入らず、残りは answer の順のまま。RTX は PT 98 がある限り入る
      const expected = answer
        .filter((codec) => codec.payloadType !== 111)
        .map((codec) => codec.payloadType);
      expect(send.map((codec) => codec.payloadType)).toEqual(expected);
    }
  });
});
