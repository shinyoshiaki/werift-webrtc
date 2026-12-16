---
ide:
  viewer: review-document
  version: 1
  title: "npm run ci は並列レーンで約210秒になった"
  dock: right
  baseCommit: "b5cd520c98dbc86feab1d6158a65cd0d1f24e79b"
---
# npm run ci は直列 1100 秒から、並列レーンで約 210 秒になった

`npm run ci` はこれまで `run-s` で静的検査・build・全パッケージのテストを 1 本ずつ実行していました。今回の変更では、独立した作業を並列にし、重複していた型検査と再ビルドを CI から外しました。テストの内容は削っていません。ticket の記録では、16 CPU のコンテナで約 1100 秒が 212 / 212 / 203 秒（3 回連続成功）になっています。

## 実行の流れの変更

<div style="display:grid;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:6px;padding:10px">
<b style="color:#c0392b">Before: run-s で全部直列（約 1100 秒）</b>
<div style="display:flex;gap:2px;margin-top:6px;height:26px;color:#fff;font-size:11px;line-height:26px;text-align:center">
<div style="flex:2;background:#888">lint/type/doc</div><div style="flex:1;background:#888">build</div><div style="flex:12;background:#c0392b">test:small（dtls 392 + webrtc 325 + 他）</div><div style="flex:4;background:#c0392b">e2e 140</div>
</div></div>
<div style="border:1px solid #27ae60;border-radius:6px;padding:10px">
<b style="color:#27ae60">After: scripts/ci.mjs のフェーズ制（約 210 秒）</b>
<div style="margin-top:6px;display:grid;gap:3px;color:#fff;font-size:11px;text-align:center">
<div style="display:flex;gap:2px"><div style="flex:1;background:#888;padding:3px">静的検査 レーン1: lint:imports → doc:check</div><div style="flex:1;background:#888;padding:3px">レーン2: type:all</div></div>
<div style="background:#888;padding:3px">build（required）→ import-test（test:ci）</div>
<div style="display:flex;gap:2px"><div style="flex:1;background:#27ae60;padding:3px">webrtc</div><div style="flex:1;background:#27ae60;padding:3px">dtls → ice → rtp → sctp → common</div><div style="flex:1;background:#27ae60;padding:3px">ice-server → e2e → pbt</div></div>
</div></div>
</div>

図の注記: 灰色は変更前後で内容が同じ作業、赤は直列で長く待っていた部分、緑は並列レーンに分けた部分です。build が失敗するとテストは走りません。

## 主要変更

- オーケストレーター: [scripts/ci.mjs:57](review-file:scripts/ci.mjs:57) が `TEST_LANES` で 3 本のテストレーンを定義し、[scripts/ci.mjs:119](review-file:scripts/ci.mjs:119) の `createPlan` が 静的検査 → build + import-test → テストの 3 フェーズを組み立てます。ルート [package.json:24](review-diff:package.json:24) の `ci` はこのスクリプトを呼ぶだけになりました。
- スケジューラ: [scripts/ci-scheduler.mjs:125](review-file:scripts/ci-scheduler.mjs:125) の `runPhase` がレーンを `limit` 本ずつ動かし、1 本が失敗しても他は続けます。`required` の step（build）が失敗したときだけ後続を skip します（[scripts/ci-scheduler.mjs:186](review-file:scripts/ci-scheduler.mjs:186)）。出力は step ごとにまとめて表示し、最後に [scripts/ci-scheduler.mjs:217](review-file:scripts/ci-scheduler.mjs:217) の `report` が一覧と失敗 step の末尾を出して、失敗時は exit 1 にします。
- `test:ci` の追加: `pbt` / `rtp` / `sctp` / `import-test` の `test` は `test:ci` を呼ぶ形に変わり、`test` は従来の動作のままです（例: [packages/rtp/package.json](review-diff:packages/rtp/package.json)、[import-test/package.json](review-diff:import-test/package.json)）。CI では `type:all` 済みの型検査と、import-test の webrtc / sctp 再ビルドを省きます。
- ファイル並列化: [packages/dtls/vitest.config.mts](review-diff:packages/dtls/vitest.config.mts) と [packages/webrtc/vitest.config.mts](review-diff:packages/webrtc/vitest.config.mts) は、`WERIFT_CI_PARALLEL`（ci.mjs が設定）があるときだけワーカー数を増やします。dtls は `max(2, CPU/4)`、webrtc は `max(3, CPU*3/8)` です。ローカルの `npm test` は従来どおり dtls が直列、webrtc が 3 ワーカーです。
- [scripts/hoist-imports.mjs](review-diff:scripts/hoist-imports.mjs): `doc:check` が `doc` ディレクトリを作り直している最中に `lint:imports` が走査しても落ちないよう、ENOENT だけを無視するようにしました。
- テスト: [packages/pbt/tests/ciScheduler.test.ts](review-file:packages/pbt/tests/ciScheduler.test.ts) がスケジューラを property test し、[packages/pbt/tests/hoistImports.test.ts](review-file:packages/pbt/tests/hoistImports.test.ts) が走査の ENOENT 扱いを確かめます。
- ドキュメント: [AGENTS.md](review-diff:AGENTS.md) の Commands 表と Maintenance、`pbt` / `rtp` の `AGENTS.md`、[changelog.md](review-diff:changelog.md) の Unreleased に追記しました。

## 判断理由

- `npm-run-all2` の `run-p` は使いませんでした。出力が混ざり、失敗時に要約が出ないためです（ticket の調査結果）。依存を足さず Node 標準の `spawn` で実装しています。
- import-test はルートの `node_modules` を `npm install` で更新するため、テストレーンと重ねず、build の直後に直列で置きました（[scripts/ci.mjs:143](review-file:scripts/ci.mjs:143)）。
- 並列度は CPU 数に比例させ、4 vCPU の GitHub Actions ではレーン 1 本ずつ（従来同様）に抑えます（[scripts/ci.mjs:160](review-file:scripts/ci.mjs:160)）。
- `ice-server` と `e2e` は Playwright のインストーラが同じディレクトリに同時に書かないよう、同じレーンに入れました。

## レビュアーが確認すべき点

- 新しい `test` script を持つ workspace を `TEST_LANES` に足し忘れると `npm run ci` が失敗します（[scripts/ci.mjs:121](review-file:scripts/ci.mjs:121)）。意図した仕様で、AGENTS.md にも書きました。
- 並列化で dtls / webrtc のタイマー依存テストが不安定にならないか。ticket の記録では連続成功していますが、GitHub Actions（4 vCPU）での複数回実行は私の側では確認していません。
- import-test の失敗はテストを止めません。最終的には summary と exit 1 で検出されます。
- 公開 API の変更はありません。`npm run ci` の内部動作とテスト設定のみです。

## 検証結果

- ticket の「実施結果」に、16 CPU コンテナで `npm run ci` が 212 / 212 / 203 秒で 3 回成功し、dtls 単体が 392 → 約 98 秒、webrtc 単体が 325 → 約 148 秒になったと記録されています。
- この解説の作成時には、テストやビルドは再実行していません。上の数値は ticket の記録とコード差分の読解に基づきます。
