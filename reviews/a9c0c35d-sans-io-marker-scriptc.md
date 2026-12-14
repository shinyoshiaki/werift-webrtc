---
ide:
  viewer: review-document
  version: 1
  title: "Sans-I/O マーカーと scriptc ライブラリビルド検証"
  dock: right
  baseCommit: 0e75bff9f40945e275d62f88b8d9b074420d898a
---
# Sans-I/O マーカーと scriptc ライブラリビルド検証のレビュー解説

## 1. 概要

`packages/*/src` のうち、I/O を持たず固定版 scriptc（0.4.11）の `--lib` でビルドできるファイル **48 件**の 1 行目に `// werift:sans-io` マーカーを付けました。マーカー付きファイルがその性質を保つよう、CI で動く静的検査（`sans-io:check`）、手動の scriptc ビルド検査（`sans-io:scriptc`）、`AGENTS.md` の宣言を追加しています。

マーカーの条件は「固定版 scriptc の `--lib` でビルドできること」に一本化しました（追加要件）。時刻・乱数は静的検査では禁止せず、`--lib` ビルドが通れば許可します。timer・`Event`・ログ・非同期は引き続き禁止です。

今回の再レビュー（iteration 2）で、`packages/sctp/src/sctp.ts` に SCTP burst テストの性能比を安定させる変更が入っています。マーカーとは無関係な変更なので、4 章で分けて扱います。

## 2. 主要変更

### 2.1 Before / After: 「Sans-I/O」の保証の仕組み

<style>
.sx{display:grid;grid-template-columns:1fr 1fr;gap:12px;font:13px/1.5 system-ui,sans-serif;margin:8px 0}
.sx .c{border:1px solid #8886;border-radius:8px;padding:10px}
.sx h4{margin:0 0 6px;font-size:13px}
.sx .b{border-left:4px solid #d33}
.sx .a{border-left:4px solid #2a9d4b}
.sx .n{padding:3px 6px;margin:3px 0;border-radius:4px;background:#8882}
.sx .bad{background:#d333;border:1px solid #d33}
.sx .ok{background:#2a9d4b33;border:1px solid #2a9d4b}
.sx .cap{grid-column:1/3;font-size:12px;opacity:.8}
</style>
<div class="sx">
<div class="c b"><h4>Before: 性質はコードを読まないと分からない</h4>
<div class="n">packages/rtp/src/srtp/replay.ts（純粋）</div>
<div class="n bad">packages/rtp/src/srtp/srtp.ts（node:crypto・Event）</div>
<div class="n">同じディレクトリに混在、見分ける手段なし</div>
<div class="n bad">I/O を足しても CI は何も言わない</div></div>
<div class="c a"><h4>After: マーカー + 3 層の検査</h4>
<div class="n ok">1 行目 // werift:sans-io</div>
<div class="n ok">sans-io:check（CI, test:small）: マーカー位置・実行時 import 閉包・禁止グローバル</div>
<div class="n ok">sans-io:scriptc（手動）: coverage --tier static-only + build --lib</div>
<div class="n ok">AGENTS.md Do 12 / Don't: 性質の維持を宣言</div></div>
<div class="cap">赤は問題のある状態、緑は今回の追加。マーカー付きファイルは、実行時に import するファイルもすべてマーカー付きでなければなりません。</div>
</div>

### 2.2 変更点

- **マーカー付与（48 件）**: common 3、dtls 8、ice 2、ice-server 1、rtp 17、sctp 2、webrtc 15。例: [packages/webrtc/src/media/sender/senderReportHistory.ts:1](review-diff:packages/webrtc/src/media/sender/senderReportHistory.ts:1)、[packages/common/src/number.ts:1](review-file:packages/common/src/number.ts:1)。
- **静的検査** [tools/sans-io/check.mjs:1](review-file:tools/sans-io/check.mjs:1): TypeScript AST でマーカー位置（1 行目のみ）、実行時 import の閉包、禁止グローバル（timer / `process` / `console` / `fetch` / `Reflect` など）、`async`、動的 `import()` を検査します。時刻・乱数 API は禁止しません。`node:crypto` は乱数 export の named import だけ許可し、`import type` は可です。テストは [tools/sans-io/check.test.mjs:1](review-file:tools/sans-io/check.test.mjs:1)（18 件）。
- **scriptc 検査** [tools/sans-io/scriptc.mjs:1](review-file:tools/sans-io/scriptc.mjs:1): `SCRIPTC_VERSION = "0.4.11"` を固定し、マーカー付きファイルと各 facade に `coverage --tier static-only` をかけ、facade がマーカー付きファイルを網羅しているかを確認し、パッケージごとに `build --lib` を実行します。
- **facade** `tools/sans-io/scriptc/<pkg>.entry.mts` / `<pkg>.exports.json`: 各パッケージのマーカー付きファイルを C ABI 向けの数値・バイト列関数で包みます。最新の変更は [tools/sans-io/scriptc/webrtc.entry.mts](review-diff:tools/sans-io/scriptc/webrtc.entry.mts) で、`senderReportHistory` を追加しました。
- **AGENTS.md** [AGENTS.md:28](review-diff:AGENTS.md:28): Do 12、Don't（マーカーを黙って外さない）、Commands、Validation を追加しました。パッケージ側の `AGENTS.md`（ice-server / rtp / webrtc）にも 1 行ずつ追加しています。
- **後続プラン** [docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md): マーカーが付かなかったファイルを、2 barrel 方式などで将来対応する計画です。
- **配線**: `package.json` の `sans-io:check` / `sans-io:scriptc` / `test:sans-io` を追加し、`test:small` の先頭で静的検査を実行します。

## 3. 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 条件を scriptc `--lib` ビルド可否に一本化 | 時刻・乱数は `--lib` で通る場合があり、一律禁止だと適格なファイルを落とす | 時刻・乱数を静的検査で全面禁止 |
| `--tier static-only` を必須化 | 既定の `auto` は `--lib` で落ちる dynamic tier を warning にして見逃す | 既定 tier の coverage |
| ファイル単体の coverage だけでは判定しない | export 本体が解析されないことがある（例: `dtls/src/helper.ts`） | 単体 coverage のみ |
| scriptc は手動実行・CI 非実行 | 初回に約 550MB をダウンロードする | CI / nightly で実行 |
| `node:crypto` は実行時 import 禁止 | 暗号実装は呼び出し側から注入する | hash / HMAC の許可 |

## 4. レビュアーが確認すべき点・リスク

1. **スコープ外の SCTP 変更**: 最新コミット [packages/sctp/src/sctp.ts:204](review-diff:packages/sctp/src/sctp.ts:204) は、`sentQueueMayHaveGapState` / `sentQueueMayHaveRetransmit` の 2 つのフラグで、SACK 処理と `transmitOnce` の走査を省略します。目的は、`burst.test.ts` の処理時間比（上限 8）が 8.18 で失敗する問題の解消です（develop でも 8.36 で失敗）。マーカーとは無関係で、フラグの更新漏れがあると再送・reneging の処理を取りこぼします。フラグを立てる箇所（[packages/sctp/src/sctp.ts:970](review-diff:packages/sctp/src/sctp.ts:970)、[packages/sctp/src/sctp.ts:1347](review-diff:packages/sctp/src/sctp.ts:1347)、[packages/sctp/src/sctp.ts:1570](review-diff:packages/sctp/src/sctp.ts:1570)、[packages/sctp/src/sctp.ts:1809](review-diff:packages/sctp/src/sctp.ts:1809)）を重点的に見てください。別チケットへの分離も検討してください。
2. **マーカーの偽陽性**: 静的検査は `o["con"+"structor"]` のような実行時の名前構築を検出できません。これは scriptc の static-only coverage とレビューで補います。
3. **scriptc は CI 外**: マーカー付与後に scriptc ビルドが壊れても、CI は検出しません。`AGENTS.md` の Validation で手動実行を義務づけています。
4. **公開 API・実行時挙動**: マーカーはコメントだけで、公開 API は変わりません。`senderReportHistory.ts` は develop 側の新規ファイルで、このブランチではマーカーのみ追加しています。
5. **diff の見え方**: `main` との差分には develop 側の大量の変更が混ざります。ticket の差分は develop `739bf515e` を基準に見てください。

## 5. 検証結果

この文書の作成時（headCommit `0e75bff9f`）に、自分で実行したものは次のとおりです。

- `npm run sans-io:check`: 成功（48 件のマーカー付きファイル OK）。
- `node --test tools/sans-io/check.test.mjs`: 18 件中 18 件成功。

次のものは実行しておらず、成否を確認していません。

- `npm run sans-io:scriptc`（Node 24+ と大容量ダウンロードが必要）。
- `npm run test:small` の全体、および SCTP `burst.test.ts` の再実行。

最新コミットの目的は `test:small` の成功確認ですが、その結果はこの文書では確認していません。チケット本文の記録を参照してください。
