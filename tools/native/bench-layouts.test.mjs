import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLayoutArgs, parseTable, summarize } from "./bench-layouts.mjs";

test("ベンチマークの表から、名前と列ごとの時間を読む", () => {
  // Arrange
  const text = [
    "us per packet          calling thread   driver, 1 each",
    "Binding                          4.05             7.10",
    "client -> peer                   1.05             4.45",
    "",
  ].join("\n");

  // Act: 見出しと空行を含む出力を読む
  const table = parseTable(text);

  // Assert: 時間のある行だけが、列の順で返る
  assert.deepEqual(table, [
    { name: "Binding", times: [4.05, 7.1] },
    { name: "client -> peer", times: [1.05, 4.45] },
  ]);
});

test("配置ごとの最速の回を取り、配置の間の中央値を比べる", () => {
  // Arrange: 配置 1 の 2 回目は、ほかの負荷で遅い
  const run = (side, layout, time) => ({
    side,
    layout,
    table: [{ name: "relay", times: [time] }],
  });
  const runs = [
    ...[run("baseline", 1, 1), run("baseline", 1, 9)],
    ...[run("baseline", 2, 2), run("baseline", 3, 4)],
    ...[run("current", 1, 1), run("current", 2, 3), run("current", 3, 5)],
  ];

  // Act: 配置ごとの代表を選び、両方の版を比べる
  const [row] = summarize(runs);

  // Assert: 遅い回は配置の代表にならず、比は中央値どうしの比になる
  assert.deepEqual(row.baseline, { median: 2, min: 1, max: 4 });
  assert.deepEqual(row.current, { median: 3, min: 1, max: 5 });
  assert.equal(row.ratio, 1.5);
});

test("比較元のない指定と、不正な例の名前・秒数を拒否する", () => {
  // Act / Assert: 既定値は bench_turn と 120 秒
  assert.deepEqual(parseLayoutArgs(["/tmp/base"]), {
    baseline: "/tmp/base",
    example: "bench_turn",
    seconds: 120,
    args: [],
  });
  // Act / Assert: 残りの引数は、ベンチマークに渡す
  assert.deepEqual(
    parseLayoutArgs(["/b", "bench_turn", "60", "calling-thread"]).args,
    ["calling-thread"],
  );
  // Act / Assert: 使い方を示して失敗する
  for (const argv of [
    [],
    ["/b", "../x"],
    ["/b", "x", "0"],
    ["/b", "x", "abc"],
  ]) {
    assert.throws(() => parseLayoutArgs(argv), /usage/);
  }
});
