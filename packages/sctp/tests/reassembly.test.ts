import { describe, expect, test } from "vitest";
import { createDataChunk, createEstablishedMockSctp } from "./utils";

/** Every order of `items`. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

/** Arrange: message "abc" (TSN 101-103), then "de" (TSN 104-105). */
const createFragments = (unordered: boolean) =>
  (
    [
      { ssn: 0, data: "a", fragment: "first" },
      { ssn: 0, data: "b", fragment: "middle" },
      { ssn: 0, data: "c", fragment: "last" },
      { ssn: 1, data: "d", fragment: "first" },
      { ssn: 1, data: "e", fragment: "last" },
    ] as const
  ).map((each, i) => createDataChunk({ ...each, tsn: 101 + i, unordered }));

describe("SCTP reassembly", () => {
  test.each([{ unordered: false }, { unordered: true }])(
    "fragments in any order complete each message once, with the fragment that completes it (unordered: $unordered)",
    ({ unordered }) => {
      for (const order of permutations([0, 1, 2, 3, 4])) {
        // Arrange: 2 つのメッセージの断片と、確立済みの association
        const { sctp, internal } = createEstablishedMockSctp();
        const fragments = createFragments(unordered);
        const received: string[] = [];
        sctp.onReceive.subscribe((_stream, _ppId, data) => {
          received.push(data.toString());
        });
        const arrived = new Set<number>();
        const expected: string[] = [];

        for (const index of order) {
          // Act: 断片を 1 つ受け取る
          internal.receiveDataChunk(fragments[index]);

          // Assert: 全断片がそろった時点で（順序ありなら前のメッセージの後に）1 回だけ届く
          arrived.add(index);
          const first = [0, 1, 2].every((i) => arrived.has(i));
          const second = [3, 4].every((i) => arrived.has(i));
          if (first && !expected.includes("abc")) expected.push("abc");
          if (second && (unordered || first) && !expected.includes("de")) {
            expected.push("de");
          }
          expect(received, `order ${order}, after ${index}`).toEqual(expected);
        }
        expect(received).toHaveLength(2);
      }
    },
  );
});
