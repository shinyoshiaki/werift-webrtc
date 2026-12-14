---
ide:
  viewer: review-document
  version: 1
  title: "Sans-I/O なファイルにマーカーを付け、I/O の持ち込みを test:small で止める"
  dock: right
  baseCommit: "58ea3e3548bdab37f5b3abc0984585b2a3257633"
---
# Sans-I/O なファイルにマーカーを付け、I/O の持ち込みを `test:small` で止める

このチケットでは、`packages/*/src` のうち I/O を持たず、固定版 scriptc 0.4.11 の `--lib` でライブラリとしてビルドできる 48 ファイルの 1 行目に `// werift:sans-io` を付けました。scriptc は、TypeScript をネイティブのライブラリにコンパイルするツールです。マーカー付きのファイルにタイマーや、マーカーのないモジュールの import を足すと、`npm run test:small` の最初の段階で止まります。scriptc でビルドできるかは手動の `npm run sans-io:scriptc` で確かめ、ルートの `AGENTS.md`（Do 14）でその性質を保つよう宣言しました。

この文書はチケット全体を説明します。目的、条件の定義、検査の仕組み、マーカーの対象、決定事項、完了条件の充足状況、レビューでの変遷を順に扱います。対象は develop `9e3a91b34` 以降のコミットです。本体は `c1f0450f1` で、その後に文書の更新と、CI を通すための E2E ハーネスの修正が続きます。ハーネスの修正は Sans-I/O とは独立した変更なので、5.1 で分けて説明します。

## 1. 目的: 「純粋なファイル」を印で見分け、崩れたら検査で止める

werift のプロトコル層には、パケットの parse / serialize、replay window、輻輳制御（GCC）の推定器など、I/O を持たない純粋なロジックが多くあります。ただ、同じディレクトリに socket・timer・`Event` 通知・`crypto`・ログを使うファイルが混ざっていて、どれが純粋かはコードを読まないと分かりません。チケットの狙いは次の 3 つです（[docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:20](review-file:docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:20)）。

1. 今その性質を満たしているファイルに、先頭のコメントで印を付ける。
2. `AGENTS.md` で、印の付いたファイルはその性質を保つと宣言する。
3. 宣言が形だけにならないよう、検査で機械的に確かめる。

PR の作成と後続チケットの起票は対象外です。純粋でないファイルを書き換えて条件を満たすようにする作業も、このチケットでは行いません（決定 3）。それらは後続プランにまとめました。

## 2. 条件: 固定版 scriptc の `--lib` でビルドできること

マーカーの条件は「固定版 scriptc の `--lib` でビルドできること」に一本化しました（決定 5、[AGENTS.md:32](review-diff:AGENTS.md:commit:c1f0450f1:32)）。具体的には、`npm run sans-io:scriptc` が次の 2 点を確かめます。

- `scriptc coverage --tier static-only` で、到達するコード（reached）にも到達しないコード（unreached）にも error がない。
- パッケージごとの facade が `scriptc build --lib` でビルドできる。facade は、マーカー付きファイルの関数を数値・バイト列の引数で包み、ライブラリの export として呼び出すファイルです。

ただし scriptc は約 550MB のダウンロードと Node 24 以上を必要とするため、CI では実行しません。そこで、I/O を持ち込む典型的な変更は CI の静的検査 `sans-io:check` で先に止めます。二つの検査の分担は次のとおりです。

| 種類 | `sans-io:check`（CI、`test:small` の先頭） | `sans-io:scriptc`（手動、Node 24+） |
| --- | --- | --- |
| I/O（socket、file、`process`、`fetch`）、timer、`Event`、ログ、`console` | 違反 | — |
| `async` / `await` / `Promise`、動的 `import()` / `require()`、`eval` / `Function` / `Reflect` / `.constructor` | 違反 | — |
| Node builtin の実行時 import（`crypto` の cipher / HMAC / hash を含む）、npm パッケージ | 違反（`import type` は可） | — |
| `Date`、`Math.random()`、`performance`、Web `crypto`、`crypto` の乱数 export の named import | 許可 | ビルドできれば可。`performance.timeOrigin` は lowering がなく不可 |
| マーカーのないファイルや、全部入りの barrel の実行時 import | 違反 | — |
| マーカー付き barrel（`index.ts` / `sansio.ts` / `imports/*.ts`）の `export … from` 以外の文 | 違反（型宣言も含む） | — |
| scriptc が lower できない構文（generator、`any[]`、一部の class 継承など） | — | 違反 |

時刻・乱数は当初、静的検査で禁止していました。しかしレビューで `Date()` や `const { random } = Math` の取りこぼしが続けて見つかりました。さらに scriptc で実測すると、`Date.now()` / `Math.random()` / `randomBytes` は `--lib` で通る一方、`performance.timeOrigin` は落ちました。API ごとに可否が分かれるため、禁止リストを保守するのをやめ、`--lib` ビルドで判定することにしました（[docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:454](review-file:docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:454)）。timer は時刻の読み取りではなく、コールバックを非同期に実行するものです。`--lib` は非同期を扱わないため、timer は禁止のままにしています。

## 3. 仕組み: 同じ編集が、以前は素通りし、今は検査で止まる

例として、マーカー付きの `packages/rtp/src/srtp/replay.ts` に 3 行を足すとします。`imports/common` からのログ関数の import、`setTimeout`、`Date.now()` です。下の図は、この編集が検証コマンドをどう流れるかを比べています。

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
<div class="st bad">exit 0<span class="tag tbad">素通り</span><br>純粋なファイルを示す印も検査もなく、性質が崩れても誰も気付かない</div>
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
- 実行時 import の判定は [tools/sans-io/check.mjs:491](review-file:tools/sans-io/check.mjs:491) にあります。ここでは `crypto` の乱数 export だけを通し、マーカーのない import を [tools/sans-io/check.mjs:513](review-file:tools/sans-io/check.mjs:513) で違反にします。
- 禁止 API の検出は [tools/sans-io/check.mjs:387](review-file:tools/sans-io/check.mjs:387) の `findForbiddenApis` です。型の位置やローカル変数で隠された名前は対象外にし、`o["setTimeout"]` のような角括弧の固定キーは対象にします。

### 3.1 import の閉包と 2 種類の barrel

マーカー付きファイルは、実行時に import するファイルもすべてマーカー付きでなければなりません。この関係をたどった全体を、ここでは閉包と呼びます。最大の障害は barrel（ほかのモジュールをまとめて re-export するファイル）です。全部入りの `imports/common.ts` を 1 行 import すると、`log.ts` や `event.ts` までモジュールグラフに入ってしまいます。

<style>
.sxb{display:grid;grid-template-columns:1fr 1fr;gap:14px;font:13px/1.5 var(--review-font);color:var(--review-fg);margin:6px 0}
.sxb .col{border:1px solid var(--review-border);border-radius:8px;padding:10px;background:var(--review-surface)}
.sxb h4{margin:0 0 8px;font-size:13px}
.sxb .row{display:flex;align-items:center;gap:6px;margin:0 0 6px;flex-wrap:wrap}
.sxb .n{border:1px solid var(--review-border);border-radius:6px;padding:3px 7px;background:var(--review-bg);font-family:var(--review-mono);font-size:12px}
.sxb .m{border-color:var(--review-success);box-shadow:inset 3px 0 0 var(--review-success)}
.sxb .x{border-color:var(--review-danger);box-shadow:inset 3px 0 0 var(--review-danger)}
.sxb .f{border-style:dashed;border-color:var(--review-accent)}
.sxb .a{color:var(--review-muted)}
.sxb .ok{color:var(--review-success);font-weight:600}.sxb .ng{color:var(--review-danger);font-weight:600}
.sxb .leg{grid-column:1/3;font-size:12px;color:var(--review-muted)}
</style>
<div class="sxb">
<div class="col"><h4>全部入りの barrel 経由（違反）</h4>
<div class="row"><span class="n m">rtp/src/rtcp/rr.ts（仮にマーカー付き）</span><span class="a">→</span><span class="n x">imports/common.ts</span></div>
<div class="row"><span class="a">↳ re-export</span><span class="n x">common/src/index.ts</span><span class="a">→</span><span class="n x">log.ts</span><span class="n x">event.ts</span><span class="n x">transport.ts</span></div>
<div class="row"><span class="ng">sans-io:check: マーカーのない import で違反</span></div>
<div class="row a">scriptc でも <code>log.ts</code> / <code>event.ts</code> が blocker になる（調査では 90 ファイルがこれだけで失敗）</div>
</div>
<div class="col"><h4>Sans-I/O barrel 経由（後続 A で追加。検査はこのチケットで対応済み）</h4>
<div class="row"><span class="n m">rtp/src/rtcp/rr.ts</span><span class="a">→</span><span class="n m f">imports/commonSansIo.ts</span></div>
<div class="row"><span class="a">↳ re-export のみ</span><span class="n m f">common/src/sansio.ts</span><span class="a">→</span><span class="n m">binary</span><span class="n m">binaryData</span><span class="n m">number</span></div>
<div class="row"><span class="ok">sans-io:check: マーカー付きなら通る</span></div>
<div class="row a">barrel に <code>export … from</code> 以外の文があると違反。re-export 先もマーカー付きであることを確認する</div>
</div>
<div class="leg">緑の枠: マーカー付き。赤の枠: マーカーなし。破線: 後続 A で追加する予定の barrel（このチケットでは未作成）。分かれ目は、import 先の barrel にマーカーがあるかどうか。</div>
</div>

- barrel の判定は [tools/sans-io/check.mjs:524](review-file:tools/sans-io/check.mjs:524) にあり、re-export 以外の文を違反にします。
- 2 種類の barrel の使い分けは [AGENTS.md:35](review-diff:AGENTS.md:commit:c1f0450f1:35) に書きました。Sans-I/O barrel に足すモジュールは、単体で `--tier static-only` を通るものに限ります。barrel の構成員が 1 つでもビルドできないと、その barrel を使う全員が `--lib` で落ちるためです（チケット 3.6 の実測）。

## 4. マーカーの対象: 候補 55 件から 48 件へ

<style>
.sxn{font:13px/1.5 var(--review-font);color:var(--review-fg);margin:6px 0}
.sxn .r{display:grid;grid-template-columns:230px 1fr;align-items:center;gap:8px;margin:0 0 6px}
.sxn .bar{height:22px;border-radius:4px;display:flex;align-items:center;padding-left:6px;color:var(--review-bg);font-size:12px;font-weight:600;white-space:nowrap}
.sxn .b0{background:var(--review-muted)}.sxn .b1{background:var(--review-accent)}.sxn .b2{background:var(--review-danger)}.sxn .b3{background:var(--review-success)}
.sxn .cap{font-size:12px;color:var(--review-muted)}
</style>
<div class="sxn">
<div class="r"><span>直接の I/O 参照がないファイル（調査）</span><div class="bar b0" style="width:100%">202</div></div>
<div class="r"><span>static-only coverage と I/O 判定を通った候補</span><div class="bar b1" style="width:27.2%">55</div></div>
<div class="r"><span>実装時の検査で除外</span><div class="bar b2" style="width:4%">−8</div></div>
<div class="r"><span>時刻・乱数の再判定で追加</span><div class="bar b3" style="width:2%">+1</div></div>
<div class="r"><span>マーカー付き（最終）</span><div class="bar b3" style="width:23.8%">48</div></div>
<div class="cap">棒の長さはファイル数に比例する。除外と追加の内訳は下の箇条書き。</div>
</div>

- **パッケージ別**: common 3、dtls 8、ice 2、ice-server 1、rtp 17、sctp 2、webrtc 15 です。マーカーの下に空行を 1 行入れ、既存のヘッダーコメントはそのまま残しています。例: [packages/common/src/number.ts:1](review-diff:packages/common/src/number.ts:commit:c1f0450f1:1)。
- **除外した 8 件**: どれも I/O は持たず、`--lib` の条件だけを満たしません。理由は [docs/design/sans-io-followup-plan.md:63](review-file:docs/design/sans-io-followup-plan.md:63) の表にあります。例えば `common/src/queue.ts` は coverage を通りますが、generator があるため `--lib` で SC4005 になります。4 件は到達しないコードの blocker でした。チケットの調査では見逃していましたが、これは `--fail-on blockers` の exit code に表れないためです。`scriptc.mjs` は JSON の診断を読んで判定します。
- **追加した 1 件**: `webrtc/src/media/sender/senderReportHistory.ts` です。時刻を引数で受け取る純粋なロジックで、チケットの調査後に develop から入りました。facade の [tools/sans-io/scriptc/webrtc.entry.mts:116](review-file:tools/sans-io/scriptc/webrtc.entry.mts:116) にある `senderReportRttSec` から呼ばれ、ビルドされます。
- **再判定で付けなかった 4 件**: 時刻・乱数を許可したことで静的検査を通るようになりましたが、別の blocker が残っています（`common/src/binary.ts` の `any[]` など）。詳細は [docs/design/sans-io-followup-plan.md:93](review-file:docs/design/sans-io-followup-plan.md:93) です。

マーカー付きファイルの一覧は、どの文書にも書いていません。マーカーそのものが正であり、一覧は `npm run sans-io:check` で列挙できます。

## 5. 変更の構成

コミット `c1f0450f1` の中身を、開発者が編集してから検査結果が出るまでの順に並べます。

1. **マーカー（48 ファイル）**: 1 行目の文面は全ファイルで同じです。`/** */` ではなく `//` にしたので、TypeDoc の生成物は変わりません。
2. **静的検査** [tools/sans-io/check.mjs](review-diff:tools/sans-io/check.mjs:commit:c1f0450f1): ルートの devDependency にある `typescript` の AST を使うので、依存は増えていません。Node 22.18 以上で動き、約 0.12 秒で終わります。
3. **静的検査のテスト** [tools/sans-io/check.test.mjs](review-file:tools/sans-io/check.test.mjs): 20 件で、Arrange / Act / Assert の形で書き、コメントは日本語です。Arrange の共通処理は [tools/sans-io/testUtil.mjs](review-file:tools/sans-io/testUtil.mjs) にまとめました。最後のテストは、リポジトリ自体が検査を通ることを確かめます。BOM 付きのマーカーと、1 行目にあるマーカーに似た行（`//werift:sans-io` は違反、`// werift:sans-iox` は別の語）の判定は [tools/sans-io/check.mjs:139](review-file:tools/sans-io/check.mjs:139) の `hasMarker` にあります。分割代入による `constructor` / `__proto__` の取り出しも違反にします。
4. **scriptc 検査** [tools/sans-io/scriptc.mjs](review-diff:tools/sans-io/scriptc.mjs:commit:c1f0450f1): バージョンは [tools/sans-io/scriptc.mjs:35](review-file:tools/sans-io/scriptc.mjs:35) で `0.4.11` に固定し、`npx --yes` で起動します。devDependencies には入れていません。処理は「静的検査 → 全マーカー付きファイルと facade の static-only coverage → facade の網羅確認 → パッケージごとの `build --lib`」の順です。出力は `os.tmpdir()` 配下に置きます。Node 24 未満では理由を表示して exit 1 で終わります。 並列の coverage の前に `scriptc --version` を 1 回だけ直列に実行して、npx のキャッシュを温めます。キャッシュが空のときに並列起動が同時にインストールして競合するのを防ぐためです。
5. **facade**: `tools/sans-io/scriptc/<pkg>.entry.mts` / `.exports.json` を 7 パッケージ分用意しました。class のインスタンスは ABI を越えられないので、facade の中で生成し、数値やバイト列で返します。[tools/sans-io/scriptc/tsconfig.json](review-file:tools/sans-io/scriptc/tsconfig.json) では `strictNullChecks` を有効にしています。これがないと scriptc はルートの tsconfig を読み、ビルドを拒否します。
6. **配線**: [package.json](review-diff:package.json:commit:c1f0450f1) に `sans-io:check` / `test:sans-io` / `sans-io:scriptc` / `test:workspaces` を追加しました。`test:small` は `run-s` でこれらを順につなぐ形に変えています。
7. **AGENTS.md**: ルートの変更は次のとおりです。
   - Do 14 を追加した（[AGENTS.md:32](review-diff:AGENTS.md:commit:c1f0450f1:32)）。
   - Do 3 に `Event` 規約の例外を追記した（[AGENTS.md:20](review-diff:AGENTS.md:commit:c1f0450f1:20)）。
   - Don't に、マーカーを黙って外さないことを追加した（[AGENTS.md:47](review-diff:AGENTS.md:commit:c1f0450f1:47)）。
   - Commands の表と、Validation の手動 scriptc 実行・PR への記録を追加した（[AGENTS.md:90](review-diff:AGENTS.md:commit:c1f0450f1:90)）。
   - rtp / webrtc / ice-server の `AGENTS.md` には、ルートの規約を指す 1 行を足した（例: [packages/rtp/AGENTS.md:18](review-diff:packages/rtp/AGENTS.md:commit:c1f0450f1:18)）。common / ice / dtls / sctp には新しく作っていない。
8. **後続プラン** [docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md): 第 1 段階の結果と、後続 A〜E を記録しています。後続 A〜E は [docs/design/sans-io-followup-plan.md:112](review-file:docs/design/sans-io-followup-plan.md:112) から始まり、実施順は [docs/design/sans-io-followup-plan.md:191](review-file:docs/design/sans-io-followup-plan.md:191) にあります。
   - A: Sans-I/O barrel の追加
   - B: log の注入
   - C: scriptc 固有の blocker の解消
   - D: 暗号 provider の注入
   - E: `node:net` の除去

公開 API と実行時の挙動は変わりません。`.gitignore` と `knip.json` も変更していません。

### 5.1 CI を通すための E2E ハーネスの修正（Sans-I/O とは独立）

チケット実行用のコンテナでは、HOME の下の `.local/share`、`.config`、`.cache` が root 所有になっています。そのため `npm run ci` が、Sans-I/O と関係のない 2 か所で失敗しました。どちらも開発機と GitHub Actions では起きません。

- **Chrome が起動しない**: `e2e/` の Chromium E2E で、Chrome が `~/.local/share/applications` を作れませんでした。crashpad が `--database is required` で止まり、プロセスは SIGTRAP で終了しました。
- **ブラウザを入れられない**: ice-server の Chrome E2E では、共有の installer が全パッケージ分のブラウザを既定の `~/.cache/ms-playwright` に入れようとして EACCES になりました。

最初の修正は CI 対応の自動実行で入りました。そこでは XDG の差し替えが無条件で、未設定のときも常に `e2e/.cache/xdg/*` を使っていました。確認レビューの指摘を受けて、使えないときだけ差し替えるように直しています。

<style>
.sxh{display:grid;grid-template-columns:1fr 1fr;gap:14px;font:13px/1.5 var(--review-font);color:var(--review-fg);margin:6px 0}
.sxh .col{border:1px solid var(--review-border);border-radius:8px;padding:10px;background:var(--review-surface)}
.sxh h4{margin:0 0 8px;font-size:13px}
.sxh table{border-collapse:collapse;width:100%;font-size:12px}
.sxh th,.sxh td{border:1px solid var(--review-border);padding:4px 6px;text-align:left;vertical-align:top}
.sxh code{font-family:var(--review-mono);font-size:11px}
.sxh .bad{background:color-mix(in srgb,var(--review-danger) 18%,transparent)}
.sxh .ok{background:color-mix(in srgb,var(--review-success) 18%,transparent)}
.sxh .leg{grid-column:1/3;font-size:12px;color:var(--review-muted)}
</style>
<div class="sxh">
<div class="col"><h4>自動の CI 修正（afe5eade9）: XDG 未設定のとき</h4>
<table><tr><th>環境</th><th>既定パス</th><th>Chrome が使う XDG</th></tr>
<tr><td>開発機 / GitHub Actions</td><td>書き込める</td><td class="bad"><code>e2e/.cache/xdg/*</code> に差し替え（不要な変更）</td></tr>
<tr><td>コンテナ（HOME 下が root 所有）</td><td>書き込めない</td><td class="ok"><code>e2e/.cache/xdg/*</code></td></tr></table>
</div>
<div class="col"><h4>レビュー後: <code>canUseDirectory</code> で既定パスを確かめる</h4>
<table><tr><th>環境</th><th>既定パス</th><th>Chrome が使う XDG</th></tr>
<tr><td>開発機 / GitHub Actions</td><td>書き込める</td><td class="ok">env を変えない（既定パスのまま）</td></tr>
<tr><td>コンテナ（HOME 下が root 所有）</td><td>書き込めない</td><td class="ok"><code>e2e/.cache/xdg/*</code> に差し替え、警告を出す</td></tr></table>
</div>
<div class="leg">赤: 必要のない環境まで起動環境が変わる。緑: 意図どおり。分かれ目は、未設定のときに既定パス（<code>$HOME/.local/share</code> / <code>$HOME/.config</code> / <code>$HOME/.cache</code>）を調べるかどうか。設定済みで書き込めないパスの扱いは両方とも同じ（差し替え）。</div>
</div>

- 判定は [e2e/ensure-browser.js:44](review-diff:e2e/ensure-browser.js:44) の `ensureXdgDirectory` です。既定パスの確認には、何も作らない [scripts/writable-directory.js:47](review-file:scripts/writable-directory.js:47) の `canUseDirectory` を使います。
- テストは [e2e/tools/tests/ensureBrowser.test.js](review-diff:e2e/tools/tests/ensureBrowser.test.js) にあります。「未設定で既定パスが使えるなら env を変えず、何も作らない」「未設定で既定パスの親がファイルなら、そのキーだけ差し替える」に加え、書き込み可・検索不可のディレクトリの 2 件を足しました。
- このコンテナで実際に実行すると、3 つのキーとも `/home/ubuntu/...` が書き込めないと判定され、`e2e/.cache/xdg/*` に切り替わりました。
- 「使える」とは、書き込みと検索ができること（`W_OK | X_OK`）です。書き込み権限だけでは、Chrome は配下のディレクトリを作ることも開くこともできません。0666 のディレクトリがその例です。設定済みのパスと既定パスのそれぞれで、この状態を差し替えるテストがあります。この 2 件は、`W_OK` だけで判定する以前の helper では失敗します。
- 書き込めないとみなすエラーコード（EACCES / EEXIST / ENOTDIR / EPERM / EROFS）は、共通の [scripts/writable-directory.js](review-file:scripts/writable-directory.js) にまとめました。e2e と ice-server で同じ扱いになり、ファイルのパスを渡しても ice-server 側が例外で落ちなくなりました。
- ice-server の [packages/ice-server/chrome-e2e/ensure-browser.js](review-diff:packages/ice-server/chrome-e2e/ensure-browser.js) は `WERIFT_PLAYWRIGHT_PACKAGE_DIR` に自分のディレクトリを渡します。共有の installer は、それを受けて自分のパッケージの Chromium だけを入れます（[scripts/install-playwright-browsers.js](review-diff:scripts/install-playwright-browsers.js)）。以前は `PLAYWRIGHT_BROWSERS_PATH` を全体に設定していたため、ほかのパッケージの分まで ice-server のキャッシュに入っていました。環境変数なしで実行する `npm run install:browsers` の挙動は変わりません。
- 対象外: `examples/turn-loopback/chrome-e2e` も同じ installer を呼びますが、`test:small` / `ci` では動かないため触っていません。

## 6. 決定事項

| 決定 | 内容 | 主な理由 | 採らなかった案 |
| --- | --- | --- | --- |
| 1 | `node:crypto` の実行時 import は禁止（`import type` は可） | AES を使う SRTP / DTLS は `--lib` で `createCipheriv` が SC4005 になり、許可しても条件を満たせない。暗号は interface で注入する | hash / HMAC の許可 |
| 2 | 静的検査は `test:small` に入れ、scriptc は手動 | 静的検査は依存がなく 0.2 秒で終わる。scriptc は約 550MB のダウンロードと Node 24 が必要で、experimental な crash もある | CI や nightly での scriptc 実行 |
| 3 | 純粋でないファイルの書き換えは後続 A〜E に回す | このチケットの差分はコメント・ツール・文書の追加と、CI を通すための E2E ハーネスの修正（5.1）だけで、パッケージのコードは変えない。書き換えには e2e / WPT までの検証が要る | 同じチケットで書き換える |
| 4 | 後続 A は 2 barrel 方式。静的検査は今からマーカー付き barrel を許可する | 書き換えは import の specifier だけで済み、公開 API（実行時 export 44 個）も変わらない | import を個々のファイル（leaf）へ書き換える方式 |
| 5 | 条件を `--lib` ビルドに一本化し、時刻・乱数もそれで判定する | 時刻・乱数は API によって `--lib` の可否が分かれる。禁止リストを保守すると取りこぼしが続く | 時刻・乱数を静的検査で全面禁止する |

ほかに、coverage は必ず `--tier static-only` で実行します。既定の `auto` では、`--lib` で落ちる dynamic tier を warning として見逃すためです。また、ファイル単体の coverage だけでなく facade 経由でもビルドします。単体では export の本体が解析されないことがあるためで、`dtls/src/helper.ts` で確認しました。

## 7. 完了条件の充足状況

チケットの完了条件（[docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:465](review-file:docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md:465)）ごとに、根拠と確認した時点を対応させます。「リベース後」は 2026-12-14、develop `9e3a91b34` の上、Node v24.24.0 での実行です。

| 完了条件 | 根拠 | 状態 |
| --- | --- | --- |
| 候補 55 件の 1 行目にマーカーがあり、除外したものは理由を記録 | 47 件に付与し、8 件の除外理由をプランに記録 | 満たす |
| `sans-io:check` が通る | 48 ファイル、違反 0 | リベース後に確認 |
| `test:sans-io` が通り、正常系・異常系を Arrange / Act / Assert で書いている | 20 / 20 成功 | 2026-12-14 のレビュー修正後に確認 |
| `test:small` が check → test:sans-io → workspaces の順で動き、通る | 順序は `package.json:43` のとおり。キュー経由で exit 0（ice-server の Chrome E2E を含む全ワークスペースが成功） | 2026-12-14 のレビュー修正後に確認 |
| `sans-io:scriptc` が Node 24+ で通る | coverage の blocker 0、7 パッケージの `.lib.a` を生成 | 2026-12-14 のレビュー修正後に確認 |
| Node 24 未満では理由を表示して exit 1 | `npx node@22`（v22.23.5）で確認 | 2026-11-13 に確認。リベース後は未確認 |
| ルート `AGENTS.md` の宣言、`Event` の例外、Commands、Validation、プランへの参照、パッケージ `AGENTS.md` からの参照 | 5 章の 7 のリンク先 | 満たす |
| `npm run format` 後もマーカーが 1 行目にある | 48 ファイルとも残った | 2026-11-13 に確認 |
| `npm run type` が通り、`npm run doc` にマーカー由来の差分がない | `type` はリベース後に exit 0。`doc` は webrtc の typedoc を一時ディレクトリに生成して比較 | `type` はリベース後、`doc` は 2026-11-13 に確認 |
| 追加要件: Do で条件を `--lib` と定義し、時刻・乱数を違反にしない検査とテストがあり、再判定とマーカー付与、facade からの呼び出しを済ませた | Do 14、`check.test.mjs` の時刻・乱数の正常系と `crypto` の異常系、`senderReportHistory.ts` | 満たす |
| 後続プランが 4.5 の構成を持ち、実測値と A〜E の各項目があり、マーカーの一覧を重複して書いていない | プランの 1〜5 章 | 満たす |

**`test:small` の注**: リベース直後の実行では、ice-server の Chrome E2E がブラウザを入れる段階で失敗しました（5.1 の 2 つ目の原因）。5.1 の修正後は、`test:small` 全体が 1 回の実行で exit 0 になりました。同じ実行で `sans-io:scriptc` と e2e の `npm run test:tools`（19 件）も成功しています。`e2e/` の Chromium E2E は `test:small` に含まれないので、`npm run ci` で確認します。自動修正の後の CI（2026-12-14）は成功しましたが、レビュー修正後の `npm run ci` はまだ実行していません。

**表記のずれ**: チケットの追加要件にあった「ルート `AGENTS.md` Do 12」は、develop で Do の項目が増えたため、現在の番号（Do 14）に直しました。

## 8. レビューでの変遷

確認レビューで受けた指摘と、その対応です。

1. **静的検査の取りこぼし（1 回目）**: `Date["now"]()` のような角括弧の参照と、re-export のない `index.ts` に置いたコードを検出していませんでした。角括弧の固定キーを検出対象にし、barrel のパスには常に内容の制約をかけるようにしました。
2. **barrel の型宣言（2 回目）**: barrel に独自の `interface` / `type` を置いても通っていました。barrel で許可する文を `export … from` だけに限りました。
3. **`Date()` と分割代入（3 回目）**: 時刻・乱数の表記を禁止リストで追う方式の限界が見えました。ユーザーの指示で条件を `--lib` ビルドに一本化し（決定 5）、時刻・乱数の規則は静的検査から外しました。
4. **プランの件数**: プランの件数表が 48 件・webrtc 15 件と合っていなかったので直しました。あわせて、後続 A・B の乱数に関する古い記述を決定 5 に合わせました。
5. **SCTP の時間比テスト**: `test:small` で sctp の `burst.test.ts`（処理時間比 8 未満）が develop でも失敗していました。このチケットで `sctp.ts` の走査を省く修正を入れましたが、develop にも別チケット（16df0c0c）で同じ目的の修正（[packages/sctp/src/sctp.ts:287](review-file:packages/sctp/src/sctp.ts:287) の `renegingCandidateCount` / `retransmitCount`）が入っていました。develop を取り込むときのコンフリクト解消（`8b048d85e`）で develop 側を採ったため、最終差分に SCTP の変更はありません。チケット 4.4 とプランの検証表に、このことを追記しています。
6. **E2E ハーネスの修正（5.1）**: XDG の差し替えが無条件だった点、`isWritableDirectory` の扱いが e2e と ice-server で違った点、ice-server がほかのパッケージのブラウザまで自分のキャッシュに入れていた点を直しました。チケットとこの文書には、スコープと理由を書いています。次の確認レビューで、書き込み権限だけで「使える」と判定していた点が指摘されたので、検索権限も確かめるようにしました。あわせて、任意の指摘も直しました。`hasMarker` の BOM と境界、分割代入による `constructor` / `__proto__`、scriptc の npx キャッシュの事前起動です。

**develop へのリベース**: ブランチには、ticket のコミット 14 件と develop からの merge 20 件がありました。古い develop を土台にしたコミットを 1 件ずつ再適用すると、merge で解消済みの衝突を各段階で解き直すことになります。そこで、ticket の差分を develop `9e3a91b34` の上に 1 コミット（`c1f0450f1`）で適用しました。このコミットのツリーは、develop と旧ブランチ先端の 3-way merge の結果と一致します。旧ブランチは `backup/a9c0c35d-before-rebase-20261214` に残しています。

## 9. 残るリスク

- **scriptc は CI で実行しない。** マーカー付きファイルが `--lib` でビルドできなくなっても、CI は検出しません。時刻・乱数は静的検査を通るため、例えば `performance.timeOrigin` を足しても CI は通ります。マーカー付きファイルを変えたら `npm run sans-io:scriptc` を手動で実行し、結果を PR に記録してください（Validation）。見直す条件は、scriptc 1.0 の公開か、マーカー付きファイルの大幅な増加です。そのときに Node 24 の CI job を検討します。
- **scriptc は experimental（0.4.x）。** バージョンを上げると、診断コードも対応範囲も変わります。`SCRIPTC_VERSION` を変えたら、除外理由と時刻・乱数の判定をやり直します。
- **静的検査は、実行時に組み立てる名前を追えない。** `o["con" + "structor"]` のような書き方は検出できないので、scriptc の static-only coverage とレビューで補います。
- **GitHub Actions での XDG の扱いは手元で確かめていない。** 既定パスが書き込める環境では env を変えないことをテストで固定しましたが、GitHub Actions のランナー上では実行していません。PR の CI で確認します。
- **ほとんどのファイルはまだ対象外。** マーカーが付いているのは定数、parse 補助、GCC 推定器が中心です。RTP / RTCP パケットや DTLS メッセージは、全部入りの barrel を経由しているため対象外で、後続 A が前提になります。
- **差分の見方。** `main` との比較には develop の変更が混ざります。このチケットの変更は、develop `9e3a91b34` 以降のコミットで確認してください。Sans-I/O の差分は `tools/sans-io/`、`packages/*/src` のマーカー、`AGENTS.md`、`package.json`、文書です。ハーネスの差分は `e2e/`、`scripts/`、`packages/ice-server/chrome-e2e/` なので、分けて見られます。
