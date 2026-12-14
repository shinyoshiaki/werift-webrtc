---
ide:
  viewer: review-document
  version: 1
  title: "マーカー付きファイルに I/O を足すと test:small が止まる"
  dock: right
  baseCommit: "c1f0450f15b127b70cdf96d679d25d28e3d33a48"
---
# マーカー付きファイルに I/O を足すと `test:small` が止まる

`packages/*/src` のうち、I/O を持たず、固定版 scriptc 0.4.11 の `--lib` でライブラリとしてビルドできる 48 ファイルの 1 行目に `// werift:sans-io` を付けました。scriptc は TypeScript をネイティブライブラリにコンパイルするツールです。マーカー付きファイルにタイマーやマーカーのないモジュールの import を足すと、`npm run test:small` の最初の段階（`sans-io:check`）で止まるようになりました。時刻・乱数は静的検査では止めず、手動の `npm run sans-io:scriptc` の `--lib` ビルドで判定します。

この文書は、develop `9e3a91b34` に 1 コミット（`c1f0450f1`）でリベースした後の状態を説明します。以前の版にあった SCTP の変更は、最終差分に含まれていません（6 章）。

## 1. 同じ編集が、以前は素通りし、今は検査で止まる

例として、マーカー付きの `packages/rtp/src/srtp/replay.ts` に、次の 3 行を足すとします。`imports/common` からのログ関数の import、`setTimeout`、`Date.now()` です。下の図は、この編集が検証コマンドをどう流れるかを比べています。

<style>
.sxf{display:grid;grid-template-columns:1fr 1fr;gap:14px;font:13px/1.5 var(--review-font);color:var(--review-fg);margin:6px 0}
.sxf .col{border:1px solid var(--review-border);border-radius:8px;padding:10px;background:var(--review-surface)}
.sxf h4{margin:0 0 8px;font-size:13px}
.sxf .st{border:1px solid var(--review-border);border-radius:6px;padding:6px 8px;margin:0 0 4px;background:var(--review-bg)}
.sxf .ar{text-align:center;color:var(--review-muted);margin:0 0 4px;font-size:12px}
.sxf code{font-family:var(--review-mono);font-size:12px}
.sxf .same{color:var(--review-muted)}
.sxf .bad{border-color:var(--review-danger);box-shadow:inset 4px 0 0 var(--review-danger)}
.sxf .new{border-color:var(--review-success);box-shadow:inset 4px 0 0 var(--review-success)}
.sxf .acc{border-color:var(--review-accent);box-shadow:inset 4px 0 0 var(--review-accent)}
.sxf .tag{display:inline-block;font-size:11px;padding:0 6px;border-radius:9px;margin-left:4px;color:var(--review-bg)}
.sxf .tbad{background:var(--review-danger)}.sxf .tok{background:var(--review-success)}.sxf .tacc{background:var(--review-accent)}
.sxf .leg{grid-column:1/3;font-size:12px;color:var(--review-muted)}
</style>
<div class="sxf">
<div class="col"><h4>Before（develop）</h4>
<div class="st same">編集: <code>replay.ts</code> に <code>import { debug } from "../imports/common"</code> / <code>setTimeout</code> / <code>Date.now()</code></div>
<div class="ar">▼ npm run test:small</div>
<div class="st same"><code>test:small</code> = <code>npm run test --workspaces</code></div>
<div class="ar">▼</div>
<div class="st same">各パッケージの vitest（挙動のテストだけ）</div>
<div class="ar">▼</div>
<div class="st bad">exit 0<span class="tag tbad">素通り</span><br>どのファイルが I/O を持たないかの印も検査もなく、性質が崩れても誰も気付かない</div>
</div>
<div class="col"><h4>After（このチケット）</h4>
<div class="st same">編集: 同じ 3 行</div>
<div class="ar">▼ npm run test:small</div>
<div class="st new"><code>sans-io:check</code><span class="tag tok">追加</span><br>3 行目: マーカーのない <code>imports/common.ts</code> の実行時 import → 違反<br>6 行目: global <code>setTimeout</code>（timer） → 違反<br><code>Date.now()</code> → 違反にしない（scriptc に任せる）</div>
<div class="ar">▼</div>
<div class="st new">exit 1<span class="tag tok">停止</span> — <code>test:sans-io</code> とワークスペースのテストへ進まない</div>
<div class="ar">▼ 手動（Node 24+）: npm run sans-io:scriptc</div>
<div class="st acc"><code>coverage --tier static-only</code> → facade の網羅確認 → <code>build --lib</code><span class="tag tacc">時刻・乱数の判定</span><br><code>Date.now()</code> は通る / <code>performance.timeOrigin</code> は落ちる</div>
</div>
<div class="leg">赤: 問題が見逃される経路。緑: このチケットで足した検査。青: 時刻・乱数の可否を決める手動の検査。灰: 変わらない部分。結果は <code>test:small</code> の先頭で分かれる。</div>
</div>

After の 2 件の違反は、`check.mjs` を一時 fixture に対して実際に実行したときの出力です。`runtime import of non-Sans-I/O module "../imports/common" (packages/rtp/src/imports/common.ts has no marker)` と ``global `setTimeout` (timer)`` が返り、`Date.now()` に違反はありませんでした。

- `test:small` の並び（`sans-io:check` → `test:sans-io` → `test:workspaces`）は [package.json:43](review-diff:package.json:commit:c1f0450f1:43) で確認できます。
- 実行時 import の判定は [tools/sans-io/check.mjs:491](review-file:tools/sans-io/check.mjs:491) にあります。ここでは乱数の import だけを通し、マーカーのない import を [tools/sans-io/check.mjs:513](review-file:tools/sans-io/check.mjs:513) で違反にします。
- 禁止 API の検出は [tools/sans-io/check.mjs:387](review-file:tools/sans-io/check.mjs:387) の `findForbiddenApis` です。`Date["now"]` のような角括弧の参照も対象にします。ローカル変数が同じ名前を隠している場合は誤検出しません。

## 2. マーカーの条件は scriptc の `--lib` ビルドで決める

ルール本文は [AGENTS.md:32](review-diff:AGENTS.md:commit:c1f0450f1:32) の Do 14 です。条件は「`npm run sans-io:scriptc` が通ること」、つまり static-only coverage で error がなく、パッケージの facade が `scriptc build --lib` でビルドできることです。facade は、マーカー付きファイルの関数を数値・バイト列の引数で包み、ライブラリの export として呼び出すファイルです。静的検査は、CI で速く動く補助の検査という位置付けです。

| 種類 | `sans-io:check`（CI） | `sans-io:scriptc`（手動） |
| --- | --- | --- |
| I/O（socket、file、`process`、`fetch`）、timer、`Event`、ログ、`console` | 違反 | — |
| `async` / `await` / `Promise`、動的 `import()` / `require()`、`eval` / `Function` / `Reflect` / `.constructor` | 違反 | — |
| Node builtin の実行時 import（`crypto` の cipher / HMAC / hash を含む）、npm パッケージ | 違反（`import type` は可） | — |
| `Date`、`Math.random()`、`performance`、Web `crypto`、`crypto` の乱数 export の named import | 許可 | ビルドできれば可。`performance.timeOrigin` は lowering がなく不可 |
| マーカーのないファイルや、全部入りの barrel の実行時 import | 違反 | — |
| マーカー付き barrel（`index.ts` / `sansio.ts` / `imports/*.ts`）の `export … from` 以外の文 | 違反（型宣言も含む） | — |
| scriptc が lower できない構文（generator、`any[]`、一部の class 継承など） | — | 違反 |

barrel は、ほかのモジュールをまとめて re-export するファイルです。従来の全部入りの barrel（`common/src/index.ts` など）には I/O を持つモジュールも入っているため、マーカー付きファイルからは import できません。マーカー付きファイルが barrel を使うときは、re-export だけを含むマーカー付きの barrel に限ります。barrel の判定は [tools/sans-io/check.mjs:524](review-file:tools/sans-io/check.mjs:524) にあります。

scriptc の版は [tools/sans-io/scriptc.mjs:35](review-file:tools/sans-io/scriptc.mjs:35) で `0.4.11` に固定しています。Node 24 未満では、理由を表示して exit 1 で終わります。

## 3. 変更の構成

コミットは、開発者が編集してから検査結果が出るまでの順に並べると次のとおりです。

1. **マーカー（48 件）**: common 3、dtls 8、ice 2、ice-server 1、rtp 17、sctp 2、webrtc 15。例: [packages/common/src/number.ts:1](review-diff:packages/common/src/number.ts:commit:c1f0450f1:1)。マーカーの下に空行を 1 行入れ、既存のヘッダーコメントは残しています。
2. **静的検査** [tools/sans-io/check.mjs](review-diff:tools/sans-io/check.mjs:commit:c1f0450f1): TypeScript の AST を使う検査で、新しい依存はありません。約 0.12 秒で終わります。テストは [tools/sans-io/check.test.mjs](review-diff:tools/sans-io/check.test.mjs:commit:c1f0450f1) の 18 件で、Arrange 用の共通処理は [tools/sans-io/testUtil.mjs](review-file:tools/sans-io/testUtil.mjs) にあります。
3. **scriptc 検査** [tools/sans-io/scriptc.mjs](review-diff:tools/sans-io/scriptc.mjs:commit:c1f0450f1): 静的検査を実行してから、マーカー付きファイルと facade に static-only coverage をかけます。facade がマーカー付きファイルをすべて呼んでいるかも確認し、パッケージごとに `build --lib` で `.lib.a` を作ります。
4. **facade**: `tools/sans-io/scriptc/<pkg>.entry.mts` / `.exports.json` を 7 パッケージ分用意しました。例えば `senderReportHistory.ts` は [tools/sans-io/scriptc/webrtc.entry.mts:116](review-file:tools/sans-io/scriptc/webrtc.entry.mts:116) の `senderReportRttSec` を通してビルドされます。facade 用の [tools/sans-io/scriptc/tsconfig.json](review-file:tools/sans-io/scriptc/tsconfig.json) は `strictNullChecks` を有効にしています。これがないと scriptc がルートの tsconfig を読んでビルドを拒否します。
5. **AGENTS.md**: ルートには、Do 14、Don't（マーカーを黙って外さない）、Commands、Validation を追加しました（[AGENTS.md](review-diff:AGENTS.md:commit:c1f0450f1)）。ice-server / rtp / webrtc の `AGENTS.md` には、ルートの規約を指す 1 行を足しています。
6. **後続プラン** [docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md): マーカーを付けられなかったファイルの理由と、後続 A〜E（Sans-I/O barrel、log の注入、scriptc 固有の blocker、暗号 provider、`node:net`）を記録しています。

公開 API と実行時の挙動は変わりません。マーカーはコメントで、生成ドキュメント（`doc/`）にも差分は出ません。

## 4. マーカーを付けなかったファイル

チケットの調査では 55 件を候補にしていましたが、8 件は `--lib` の条件を満たさないため外しました。理由は [docs/design/sans-io-followup-plan.md:63](review-file:docs/design/sans-io-followup-plan.md:63) の表にあります。例えば `common/src/queue.ts` は coverage を通りますが、generator があるため `--lib` で SC4005 になります。後続 A で Sans-I/O barrel を作る前に、このファイルを直す必要があります。そうしないと、その barrel を import するファイルがすべて `--lib` で落ちます。

時刻・乱数の扱いを `--lib` 判定に変えた後、未マーカーのファイルを全件判定し直しました。新たにマーカーを付けたのは `webrtc/src/media/sender/senderReportHistory.ts` の 1 件だけです。静的検査を通るようになった残り 4 件（`common/src/binary.ts` など）は、時刻・乱数以外の blocker があるため付けていません（[docs/design/sans-io-followup-plan.md:93](review-file:docs/design/sans-io-followup-plan.md:93)）。

## 5. 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 条件を `--lib` ビルドに一本化する | `Date.now()` や `randomBytes` は `--lib` で通る。一律に禁止すると、条件を満たすファイルまで落とす | 時刻・乱数を静的検査で全面禁止する |
| timer は静的検査で禁止を続ける | timer はコールバックを非同期に呼ぶ。`--lib` は非同期を扱わない | 時刻と同様に scriptc に任せる |
| coverage は `--tier static-only` で実行する | 既定の `auto` は、`--lib` で落ちる dynamic tier を warning にして見逃す | 既定の tier |
| facade 経由でビルドする | ファイル単体の coverage では、export の本体が解析されないことがある（`dtls/src/helper.ts` で確認） | ファイル単体の coverage だけで判定する |
| scriptc は手動実行にし、CI では実行しない | 初回に約 550MB をダウンロードする。代わりに Validation で手動実行と PR への記録を義務付ける | CI / nightly で実行する |
| `--fail-on blockers` の終了コードではなく JSON を読む | 到達しないコードに blocker があっても exit 0 になる。チケットの調査ではこれで 4 件を見逃した | 終了コードだけで判定する |

## 6. リベースと SCTP の扱い

**ticket ブランチを 1 コミットにまとめた。** ブランチには、ticket のコミット 14 件と develop からの merge 20 件がありました。そのままリベースすると、最初の ticket コミットで `AGENTS.md` など 6 ファイルが衝突しました。これらのコミットは古い develop を土台にしています。衝突はその後の merge で解消済みでしたが、1 件ずつ再適用すると各段階で同じ衝突をもう一度解く必要があります。そこで、ticket の差分（最後の merge 時点の develop との差分）を develop `9e3a91b34` の上に 1 コミットで適用しました。このコミットのツリーは、develop と旧ブランチ先端の 3-way merge の結果と一致します。旧ブランチは `backup/a9c0c35d-before-rebase-20261214` に残しています。

**SCTP の性能修正は最終差分に含まれない。** 以前の版のこの文書では、`packages/sctp/src/sctp.ts` のフラグによる走査の省略を「スコープ外の変更」として扱っていました。develop には、別チケット（16df0c0c）で同じ目的の修正が先に入っていました。SACK ごとの `sentQueue` 全走査を、[packages/sctp/src/sctp.ts:287](review-file:packages/sctp/src/sctp.ts:287) の `renegingCandidateCount` と `retransmitCount` のカウンタで省く修正です。develop を取り込んだときのコンフリクト解消（`8b048d85e`）で develop 側を採ったため、このチケットのフラグは残っていません。リベース直後のコミットメッセージに SCTP の項目が残っていたので、その行を削除しました（ツリーは同じです）。チケット 4.4 と後続プランの検証表にも、同じ内容を追記しました（[docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md](review-diff:docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md)、[docs/design/sans-io-followup-plan.md](review-diff:docs/design/sans-io-followup-plan.md)）。

## 7. 検証結果

いずれもリベース後の HEAD（ツリーは `c1f0450f1` と同じ）、Node v24.24.0 で実行しました。

| 検査 | 期待 | 結果 |
| --- | --- | --- |
| `npm run sans-io:check` | 違反 0 | 48 ファイル OK（0.12 秒） |
| `npm run test:sans-io` | 全件成功 | 18 / 18 成功 |
| `npm run type`（キュー経由） | 成功 | exit 0 |
| `npm run sans-io:scriptc`（キュー経由） | coverage blocker 0、7 パッケージの `.lib.a` | blocker 0、`common` `dtls` `ice` `ice-server` `rtp` `sctp` `webrtc` の `.lib.a` を生成 |
| `npm run test:small`（キュー経由） | exit 0 | **exit 1**。9 ワークスペースのうち、ice-server 以外は成功。sctp の `tests/burst.test.ts`（処理時間比 8 未満）も成功 |
| ice-server の `npm run chrome-e2e` を再実行（`XDG_CACHE_HOME` を書き込める一時ディレクトリにして、キュー経由） | 成功 | 2 ファイル 4 テスト成功 |
| 一時 fixture に対する `checkSansIo`（1 章の例） | import と timer の 2 件が違反、`Date.now()` は違反にしない | そのとおり |

`test:small` の失敗は、ice-server の Chrome E2E がブラウザを入れる段階で起きました。`/home/ubuntu/.cache` が root 所有になっていて `~/.cache/ms-playwright` を作れず、テストに入る前に終了しています。develop 側の新しい変更は ice-server に触れていません。キャッシュ先を変えた再実行は成功しましたが、`test:small` 全体が 1 回で exit 0 になったことは確認していません。

## 8. 残るリスク

- **scriptc は CI で実行しない。** マーカー付きファイルが `--lib` でビルドできなくなっても、CI は検出しません。静的検査は時刻・乱数を通すため、例えば `performance.timeOrigin` を足しても CI は通ります。Validation の規約どおり、マーカー付きファイルを変えたら `npm run sans-io:scriptc` を手動で実行し、結果を PR に記録してください。
- **静的検査は名前の動的な組み立てを追えない。** `o["con" + "structor"]` のように実行時に作る名前は検出できません。これは scriptc の static-only coverage とレビューで補います。
- **Node 22 での動作。** 2026-11-13 に `npx node@22` で確認しました。`sans-io:check` は通り、`sans-io:scriptc` は理由を表示して exit 1 で終わりました。リベース後には再確認していません。
- **差分の見方。** `main` との比較には develop の変更が混ざります。このチケットの変更は、コミット `c1f0450f1`（親は develop `9e3a91b34`）で確認してください。
