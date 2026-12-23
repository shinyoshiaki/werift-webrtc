---
ide:
  viewer: review-document
  version: 1
  title: "werift:sans-io 対応（T1/T2/T3/T4/計画1）のレビュー解説"
  dock: right
  baseCommit: "f86a8fb15d196b36bb49bb61eb87f404f64f7ef5"
---
# 更なる werift:sans-io 対応（T1 / T2 / T3 / T4 / 計画 1）のレビュー解説

## 1. 概要

`// werift:sans-io` マーカー付きファイルを 3 件増やし（ice `candidate.ts`・`internal/checkMessages.ts`、dtls `engine/v1_3/types.ts`）、scriptc の確認を CI に載せ、未マーカーファイルを区分 A〜D に分ける棚卸しスクリプトを追加しました。再レビューの追加要件として、`sans-io:scriptc` に失敗 export の自動絞り込み（`--bisect <pkg>`、T3）と、facade の export 単位の網羅検査（T4）も入っています。公開 API は変えていません。第 3 回の再レビュー対応では、facade の許可リストの自己整合チェックと nit 4 件を直しました（10 章）。

マーカー付きファイルが壊れても気付かずにマージされる状態、着手のたびに使い捨てスクリプトで棚卸しをする状態、位置のない SC4005 を手作業で絞る状態を、先に解消するための変更です。

## 2. 全体マップ

<svg viewBox="0 0 620 230" role="img" aria-label="変更の全体マップ" style="width:100%;max-width:620px">
  <defs>
    <marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g>
    <rect x="10" y="20" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="20" y="38" font-size="12" fill="currentColor">3 計画 1 局所修正</text>
    <text x="20" y="54" font-size="11" fill="currentColor">ice / dtls の 3 ファイル</text>
  </g>
  <g>
    <rect x="220" y="20" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="230" y="38" font-size="12" fill="currentColor">4 T1 scriptc CI</text>
    <text x="230" y="54" font-size="11" fill="currentColor">sans-io-scriptc.yml</text>
  </g>
  <g>
    <rect x="430" y="20" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="440" y="38" font-size="12" fill="currentColor">5 T2 棚卸し</text>
    <text x="440" y="54" font-size="11" fill="currentColor">inventory.mjs</text>
  </g>
  <g>
    <rect x="220" y="95" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="230" y="113" font-size="12" fill="currentColor">check.mjs / scriptc.mjs</text>
    <text x="230" y="129" font-size="11" fill="currentColor">既存の静的検査と build</text>
  </g>
  <g>
    <rect x="10" y="170" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="20" y="188" font-size="12" fill="currentColor">6 T3 --bisect</text>
    <text x="20" y="204" font-size="11" fill="currentColor">findMinimalFailingExports</text>
  </g>
  <g>
    <rect x="430" y="170" width="180" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="440" y="188" font-size="12" fill="currentColor">7 T4 facade 網羅</text>
    <text x="440" y="204" font-size="11" fill="currentColor">checkFacade + allow.json</text>
  </g>
  <path d="M100 64V80H260V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
  <path d="M310 64V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
  <path d="M520 64V80H360V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
  <path d="M100 170V155H260V139" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a1)"/>
  <path d="M520 170V155H360V139" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a1)"/>
</svg>

3 件の修正が既存の検査を通ること、CI がその検査を実行すること、棚卸しが検査の関数を再利用することを黒線で示しています。緑線は再レビューで足した T3 / T4 で、どちらも `scriptc.mjs` の中の機能です。

## 3. 計画 1: 3 ファイルの局所修正

結論: full barrel（`imports/common`）から `isIPv4` / `debug` を取っていることだけが原因だった 3 件を、Sans-I/O barrel への切り替えと関数の切り出しで閉じました。

<svg viewBox="0 0 620 190" role="img" aria-label="計画 1 の Before / After" style="width:100%;max-width:620px">
  <defs>
    <marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g>
    <rect x="10" y="20" width="170" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="20" y="38" font-size="12" fill="currentColor">1 candidate.ts</text>
    <text x="20" y="54" font-size="11" fill="currentColor">isIPv4 を import</text>
  </g>
  <g>
    <rect x="10" y="110" width="170" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="20" y="128" font-size="12" fill="currentColor">2 engine/v1_3/types.ts</text>
    <text x="20" y="144" font-size="11" fill="currentColor">log の定義</text>
  </g>
  <g>
    <rect x="250" y="20" width="150" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="260" y="38" font-size="12" fill="currentColor">imports/common</text>
    <text x="260" y="54" font-size="11" fill="currentColor">full barrel</text>
  </g>
  <g>
    <rect x="250" y="110" width="150" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="260" y="128" font-size="12" fill="currentColor">engine/v1_3/log.ts</text>
    <text x="260" y="144" font-size="11" fill="currentColor">新規。debug だけ持つ</text>
  </g>
  <g>
    <rect x="450" y="20" width="160" height="44" rx="6" fill="none" stroke="currentColor"/>
    <text x="460" y="38" font-size="12" fill="currentColor">imports/commonSansIo</text>
    <text x="460" y="54" font-size="11" fill="currentColor">Sans-I/O barrel</text>
  </g>
  <path d="M180 42H250" fill="none" stroke="#d33" stroke-dasharray="6 4" marker-end="url(#a2)"/>
  <path d="M180 36C300 0 380 0 450 36" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a2)"/>
  <path d="M180 132H250" fill="none" stroke="#d33" stroke-dasharray="6 4"/>
  <path d="M250 132H180" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a2)"/>
  <g transform="translate(410 105)">
    <line x1="0" y1="10" x2="24" y2="10" stroke="#d33" stroke-dasharray="6 4"/><text x="30" y="14" font-size="11" fill="currentColor">消えた経路</text>
    <line x1="0" y1="30" x2="24" y2="30" stroke="#2a2" stroke-width="2"/><text x="30" y="34" font-size="11" fill="currentColor">足した経路</text>
  </g>
</svg>

① `candidate.ts` は `isIPv4` の import 元を `commonSansIo` に替え、先頭にマーカーを付けました。`fromSdp` では `kwargs as any` の添字代入を、型付きの `CandidateSdpFields` への代入に変えています。scriptc が `assignment to non-array elements`（SC1090）を出していたのが理由です。キー名は `related_address` から `relatedAddress` のように camelCase になりましたが、内部の一時オブジェクトだけです。
[packages/ice/src/candidate.ts:86](review-diff:packages/ice/src/candidate.ts:86)

② `engine/v1_3/types.ts` から `log` を消し、新規の `log.ts` に移しました。`types.ts` はマーカーを得て、`log` を使う 5 ファイルは import 元を `./log` に変えています。`log` は同じ `debug("werift-dtls : packages/dtls/src/engine/v1_3")` のままなので、ログの名前空間は変わりません。
[packages/dtls/src/engine/v1_3/types.ts:1](review-diff:packages/dtls/src/engine/v1_3/types.ts:1)
[packages/dtls/src/engine/v1_3/log.ts:1](review-diff:packages/dtls/src/engine/v1_3/log.ts:1)

③ `internal/checkMessages.ts` はマーカーを足しただけで、コードは変えていません。
[packages/ice/src/internal/checkMessages.ts:1](review-diff:packages/ice/src/internal/checkMessages.ts:1)

確認方法: SDP の往復を確かめる property test を追加しました。
[packages/ice/tests/pbt/candidateSdp/candidateSdpProperty.test.ts:1](review-file:packages/ice/tests/pbt/candidateSdp/candidateSdpProperty.test.ts:1)
[packages/ice/tests/pbt/candidateSdp/generator.ts:1](review-file:packages/ice/tests/pbt/candidateSdp/generator.ts:1)
[packages/ice/tests/pbt/suites.ts:1](review-diff:packages/ice/tests/pbt/suites.ts:1)

scriptc の facade にも 3 件を呼ぶ記述を足しています（`--lib` はマーカーなしのファイルも型検査するため、閉包の確認に必要です）。
[tools/sans-io/scriptc/ice.entry.mts:1](review-diff:tools/sans-io/scriptc/ice.entry.mts:1)
[tools/sans-io/scriptc/dtls.entry.mts:1](review-diff:tools/sans-io/scriptc/dtls.entry.mts:1)

差分の読み順: `candidate.ts` → `log.ts` → `types.ts` → 呼び出し側 5 ファイル → facade。

## 4. T1: scriptc の CI job

結論: `npm run sans-io:scriptc` を、関係するパスの変更時だけ GitHub Actions で実行します。必須チェックにはしていません。

<svg viewBox="0 0 620 120" role="img" aria-label="CI job の流れ" style="width:100%;max-width:620px">
  <defs>
    <marker id="a3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g><rect x="10" y="20" width="130" height="44" rx="6" fill="none" stroke="currentColor"/><text x="20" y="38" font-size="12" fill="currentColor">1 on.paths</text><text x="20" y="54" font-size="11" fill="currentColor">src などの変更</text></g>
  <g><rect x="170" y="20" width="130" height="44" rx="6" fill="none" stroke="currentColor"/><text x="180" y="38" font-size="12" fill="currentColor">2 npm ci</text><text x="180" y="54" font-size="11" fill="currentColor">Node 24.x</text></g>
  <g><rect x="330" y="20" width="130" height="44" rx="6" fill="none" stroke="currentColor"/><text x="340" y="38" font-size="12" fill="currentColor">3 actions/cache</text><text x="340" y="54" font-size="11" fill="currentColor">~/.npm/_npx</text></g>
  <g><rect x="490" y="20" width="120" height="44" rx="6" fill="none" stroke="currentColor"/><text x="500" y="38" font-size="12" fill="currentColor">4 sans-io:scriptc</text><text x="500" y="54" font-size="11" fill="currentColor">timeout 30 分</text></g>
  <path d="M140 42H170" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a3)"/>
  <path d="M300 42H330" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a3)"/>
  <path d="M460 42H490" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a3)"/>
</svg>

① 別ファイルにしたのは、`nodejs.yml` に `paths` がなく、ジョブ単位の `paths` が使えないためです。ワークフロー全体の `paths` を変えると既存ジョブも絞られます。
② 起動条件は `pull_request`・`push`・`workflow_dispatch` です。
③ キャッシュの key は `SCRIPTC_VERSION` だけで決めます。`scriptc.mjs` を直すたびに約 550 MB を取り直さないためです。
[.github/workflows/sans-io-scriptc.yml:1](review-diff:.github/workflows/sans-io-scriptc.yml:1)

関連する更新: `actions.lock`、ルート `AGENTS.md`、後続プラン。
[AGENTS.md:1](review-diff:AGENTS.md:1)
[docs/design/sans-io-followup-plan.md:1](review-diff:docs/design/sans-io-followup-plan.md:1)

## 5. T2: 棚卸しスクリプト

結論: `npm run sans-io:inventory` で、未マーカーの製品ファイルを区分 A〜D と full barrel に分け、根ごとの経由件数を同じ方法で数えます。

① コピーした `packages/*/src` の全ファイルにマーカーを付けて `checkSansIo` を実行し、違反を分類します。`check.mjs` 自体は変えていません。
② 区分 D は自身に違反があるファイル、A は閉包に D がないもの、B は D が `common` の 5 ファイルだけのものです。
③ `--coverage`（Node 24+）では A / B に scriptc の static-only coverage を実行します。

[tools/sans-io/inventory.mjs:1](review-file:tools/sans-io/inventory.mjs:1)
[tools/sans-io/inventory.test.mjs:1](review-file:tools/sans-io/inventory.test.mjs:1)
[tools/sans-io/inventory.property.test.mjs:1](review-file:tools/sans-io/inventory.property.test.mjs:1)
[tools/sans-io/testUtil.mjs:1](review-file:tools/sans-io/testUtil.mjs:1)
[package.json:44](review-diff:package.json:44)

差分の読み順: `package.json` → `inventory.mjs` → テスト 2 本。


## 6. T3: `--bisect <pkg>`（失敗 export の自動絞り込み）

結論: `npm run sans-io:scriptc -- --bisect <pkg>` で、facade の `exports.json` のうち `scriptc build --lib` を落とす最小の組を自動で見つけます。位置のない SC4005 を手で絞る作業の置き換えです。

<svg viewBox="0 0 620 170" role="img" aria-label="bisect の流れ" style="width:100%;max-width:620px">
  <defs>
    <marker id="a4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g><rect x="10" y="20" width="140" height="44" rx="6" fill="none" stroke="currentColor"/><text x="20" y="38" font-size="12" fill="currentColor">1 parseScriptcArgs</text><text x="20" y="54" font-size="11" fill="currentColor">--bisect pkg</text></g>
  <g><rect x="180" y="20" width="140" height="44" rx="6" fill="none" stroke="currentColor"/><text x="190" y="38" font-size="12" fill="currentColor">2 全件を build</text><text x="190" y="54" font-size="11" fill="currentColor">通れば exit 0</text></g>
  <g><rect x="350" y="20" width="120" height="44" rx="6" fill="none" stroke="currentColor"/><text x="360" y="38" font-size="12" fill="currentColor">3 2 分探索</text><text x="360" y="54" font-size="11" fill="currentColor">落ちる半分へ</text></g>
  <g><rect x="500" y="20" width="110" height="44" rx="6" fill="none" stroke="currentColor"/><text x="510" y="38" font-size="12" fill="currentColor">4 ddmin</text><text x="510" y="54" font-size="11" fill="currentColor">1-minimal に</text></g>
  <path d="M150 42H180" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a4)"/>
  <path d="M320 42H350" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a4)"/>
  <path d="M470 42H500" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a4)"/>
  <path d="M410 64V110H250V64" fill="none" stroke="currentColor" stroke-dasharray="6 4" marker-end="url(#a4)"/>
  <text x="270" y="128" font-size="11" fill="currentColor">両半分が単独で通るなら 4 へ（組み合わせ依存）</text>
</svg>

① `parseScriptcArgs` は `--bisect <pkg>` を解釈し、未知の引数や値なしは例外にします。`main` は例外を exit 2 で返します。
[tools/sans-io/scriptc.mjs:555](review-diff:tools/sans-io/scriptc.mjs:555)

② 全 export を一度 build し、通れば終了します。落ちたときだけ ③ に進みます。build は `buildFacadeProfile`（`scriptc.mjs:422`）が `exports.json` の部分集合から facade を組んで `runScriptc` を呼びます。
[tools/sans-io/scriptc.mjs:422](review-diff:tools/sans-io/scriptc.mjs:422)

③ `findMinimalFailingExports` は、左半分が落ちれば左、右半分が落ちれば右に絞ります。結果は部分集合ごとにキャッシュし、同じ組を二度 build しません。
④ 両半分が単独で通る場合は、チャンクを除いた補集合が落ちるかを見る ddmin で 1-minimal にします。`probe` は「落ちる組に export を足しても落ち続ける」単調性を前提にしています（`scriptc build --lib` はそうなると関数のコメントに書かれています）。
[tools/sans-io/scriptc.mjs:484](review-diff:tools/sans-io/scriptc.mjs:484)

確認方法: `scriptc.test.mjs` の bisect 関連 4 件（単独失敗、組み合わせ失敗、全件成功、引数解析）です。
[tools/sans-io/scriptc.test.mjs:208](review-file:tools/sans-io/scriptc.test.mjs:208)
チケットの作業記録には、`uint8Add` に SC1090 を起こす行を一時的に入れて `--bisect common` を実行し、11 build で `numberExtras` を特定した結果があります（変更は戻し済みと記録されています。この文書では再現していません）。

差分の読み順: `parseScriptcArgs` → `findMinimalFailingExports` → `buildFacadeProfile` → `main`（[tools/sans-io/scriptc.mjs:578](review-diff:tools/sans-io/scriptc.mjs:578)）。

## 7. T4: facade の export 単位の網羅検査

結論: 「マーカー付きファイルの実行時 export を、facade が参照しているか」を TypeScript の checker で判定するようにしました。参照されない export は、理由付きの許可リストに置かない限りエラーです。

<svg viewBox="0 0 620 200" role="img" aria-label="facade 網羅検査の Before / After" style="width:100%;max-width:620px">
  <defs>
    <marker id="a5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g><rect x="10" y="20" width="150" height="44" rx="6" fill="none" stroke="currentColor"/><text x="20" y="38" font-size="12" fill="currentColor">1 facade entry</text><text x="20" y="54" font-size="11" fill="currentColor">呼び出しを書く</text></g>
  <g><rect x="200" y="20" width="190" height="44" rx="6" fill="none" stroke="currentColor"/><text x="210" y="38" font-size="12" fill="currentColor">2 collectReferencedSymbols</text><text x="210" y="54" font-size="11" fill="currentColor">checker で推移的に収集</text></g>
  <g><rect x="430" y="20" width="180" height="44" rx="6" fill="none" stroke="currentColor"/><text x="440" y="38" font-size="12" fill="currentColor">3 checkFacade</text><text x="440" y="54" font-size="11" fill="currentColor">ownRuntimeExports と突合</text></g>
  <g><rect x="430" y="110" width="180" height="44" rx="6" fill="none" stroke="currentColor"/><text x="440" y="128" font-size="12" fill="currentColor">4 allow.json</text><text x="440" y="144" font-size="11" fill="currentColor">file#export と理由</text></g>
  <path d="M160 42H200" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a5)"/>
  <path d="M390 42H430" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a5)"/>
  <path d="M520 110V64" fill="none" stroke="#2a2" stroke-width="2" marker-end="url(#a5)"/>
  <text x="20" y="130" font-size="11" fill="currentColor">型だけの参照・未使用 import・implements は数えない</text>
  <text x="20" y="148" font-size="11" fill="currentColor">extends は実行時参照として数える</text>
  <g transform="translate(10 170)">
    <line x1="0" y1="10" x2="24" y2="10" stroke="#2a2" stroke-width="2"/><text x="30" y="14" font-size="11" fill="currentColor">足した経路</text>
  </g>
</svg>

① 各 package の facade が C ABI 関数を通して呼ぶ対象です。今回、69 個の関数を足しました（common 15、dtls 12、ice 5、ice-server 1、rtp 24、sctp 1、webrtc 11）。`exports.json` が対応する symbol / 引数 / 戻り値を持ちます。例として sctp の `streamAddOutgoingBytes` です。
[tools/sans-io/scriptc/sctp.entry.mts:39](review-diff:tools/sans-io/scriptc/sctp.entry.mts:39)
[tools/sans-io/scriptc/sctp.exports.json:32](review-diff:tools/sans-io/scriptc/sctp.exports.json:32)

② `collectReferencedSymbols` は facade ファイルから、参照される実行時 symbol を集め、その宣言がマーカー付きファイルにあれば本体も辿ります。型だけの参照は数えません。
[tools/sans-io/scriptc.mjs:240](review-diff:tools/sans-io/scriptc.mjs:240)

③ `checkFacade` は、マーカー付きファイルが自分で宣言する実行時 export（`ownRuntimeExports`。re-export は元ファイル側で数える）が参照集合に入っているかを確認します。facade が非マーカーのモジュールを実行時 import している場合も、ここでエラーにします。
[tools/sans-io/scriptc.mjs:343](review-diff:tools/sans-io/scriptc.mjs:343)

④ 呼べない export は `<pkg>.allow.json` に `"<file>#<export>": "<理由>"` で置きます。理由が空の項目や、実在しない export のキーはエラーです（`readExportAllowlist`、[tools/sans-io/scriptc.mjs:302](review-diff:tools/sans-io/scriptc.mjs:302)）。現在の許可は 2 件です（再レビュー対応で 5 件から減らしました。10 章）。
[tools/sans-io/scriptc/rtp.allow.json:1](review-diff:tools/sans-io/scriptc/rtp.allow.json:1)
[tools/sans-io/scriptc/webrtc.allow.json:1](review-diff:tools/sans-io/scriptc/webrtc.allow.json:1)

確認方法: `scriptc.test.mjs` の facade 関連 10 件（直接・推移参照、未参照の報告、型参照の除外、許可リスト、空理由・実在しないキー、参照済み export の不要な許可、shorthand property、re-export barrel、`extends`、非マーカー import）です。
[tools/sans-io/scriptc.test.mjs:41](review-file:tools/sans-io/scriptc.test.mjs:41)
`test:sans-io` に追加されています。
[package.json:48](review-diff:package.json:48)

差分の読み順: `scriptc.mjs` の `checkFacade` 周辺 → `scriptc.test.mjs` → `*.allow.json` → 各 `*.entry.mts` / `*.exports.json`（機械的な追加が大半）。

## 8. 具体例の通し追跡

`candidate:1 1 udp 2130706431 192.0.2.1 5000 typ srflx raddr 10.0.0.1 rport 6000` を `Candidate.fromSdp` に渡すと、`candidate.ts` の `fromSdp` が `CandidateSdpFields.relatedAddress = "10.0.0.1"`、`relatedPort = 6000` を作り、これらを `Candidate` のコンストラクタに渡します。`isIPv4` は `commonSansIo` から来るため、閉包が full barrel に届きません。この閉包が scriptc の `--lib` build（T1 の CI）で確認され、`inventory` では区分 A に数えられます。T4 では、`Candidate.fromSdp` を呼ぶ ice facade の関数が、`candidate.ts` の export を facade から参照している証拠になります。

## 9. 判断理由・リスク・検証結果

判断理由:
- `log` を `types.ts` に残して `debug` だけ遅延させる案は、型ファイルの責務が混ざるため採らず、`log.ts` に分けました。
- scriptc を `nodejs.yml` に足す案は、`paths` を絞れないため採りませんでした。
- T4 は、ソースの文字列照合ではなく checker で参照を判定します。型だけの参照や未使用 import を誤って「参照済み」にしないためです。
- 計画 2 以降は範囲外です（後続プランに残しました）。

レビュアーが確認する点:
- `fromSdp` の一時オブジェクトのキー名変更が `Candidate` の引数順に影響していないこと。
- `log` の import 元変更の漏れがないこと（`--lib` は漏れを SC0001 で検出します）。
- CI の `paths` が要件のパスを網羅していること。
- T4 の許可リスト 2 件（rtp `DePacketizerBase`、webrtc `bindOwnTrackStop`）の理由が妥当か。許可リストを増やす運用が緩まないこと。
- facade に足した 69 関数が、実際の挙動確認ではなく「参照を作るための呼び出し」になっていないか（`--lib` の build と coverage では検出するが、ランタイム動作は検証しない）。
- `findMinimalFailingExports` の単調性の前提が崩れると最小性が保証されません。
- 公開 API・データ形式の変更はありません。

## 10. 再レビュー対応（第 3 回、HEAD `f86a8fb15`）

結論: 第 3 回の指摘に対し、許可リストが古くならない自己整合チェックを足し、nit 4 件を直しました。公開 API と実行時の挙動（ice / dtls / rtp の `src`）は変わっていません。変更は `tools/sans-io` と許可リスト JSON、後続プランの 1 行だけです。

<style>
.rv text{font:12px var(--review-mono);fill:currentColor}
.rv .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.rv .same{stroke:var(--review-muted);fill:none}
.rv .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.rv .added{stroke:var(--review-success);stroke-width:2;fill:none}
</style>
<svg class="rv" viewBox="0 0 620 200" role="img" aria-label="checkFacade の許可リスト判定の Before / After">
  <defs>
    <marker id="a6" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box"><rect x="10" y="20" width="170" height="44" rx="6"/><text x="20" y="38">① ownRuntimeExports</text><text x="20" y="54">宣言する export</text></g>
  <g class="box"><rect x="220" y="20" width="170" height="44" rx="6"/><text x="230" y="38">② refs.has(symbol)</text><text x="230" y="54">facade が参照</text></g>
  <g class="box"><rect x="430" y="20" width="170" height="44" rx="6"/><text x="440" y="38">③ allowlist.entries</text><text x="440" y="54">理由付きの許可</text></g>
  <g class="box"><rect x="220" y="120" width="170" height="44" rx="6"/><text x="230" y="138">④ problems.push</text><text x="230" y="154">remove it エラー</text></g>
  <path class="same" d="M180 42H220" marker-end="url(#a6)"/>
  <path class="same" d="M390 42H430" marker-end="url(#a6)"/>
  <path class="removed" d="M305 64V90H520V64" marker-end="url(#a6)"/>
  <path class="added" d="M305 64V120" marker-end="url(#a6)"/>
  <text x="320" y="106">Before: 参照済みかつ許可でも黙って通る</text>
  <text x="320" y="116">After: 両方なら④</text>
  <g transform="translate(10 170)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

① `ownRuntimeExports` で列挙した各 export について、② 参照されているか、③ 許可リストにあるかを `checkFacade` が見ます。以前は ② か ③ のどちらかなら通していたので、参照が付いたあとも許可項目が残り続けても検出できませんでした。今は両方に当てはまると ④ のエラー（`is referenced by the facade; remove it`）にします。
[tools/sans-io/scriptc.mjs:385](review-diff:tools/sans-io/scriptc.mjs:385)

この検査を入れた結果、実際に不要だった許可 3 件が見つかり、削除しました。`dtls.allow.json`（abstract `default`）は空になるためファイルごと削除しています。rtp は `PacketizerBase` と `CipherAesBase` を削除しました。具象クラスの `extends` を通して facade から参照済みだったためです。残る許可は rtp `DePacketizerBase` と webrtc `bindOwnTrackStop` の 2 件です。
[tools/sans-io/scriptc/rtp.allow.json:1](review-diff:tools/sans-io/scriptc/rtp.allow.json:1)

nit 4 件:

1. `--bisect` の失敗経路は `process.exit(1)` から `process.exitCode = 1; return` に変えました。`finally` の一時ディレクトリ削除が走るようにするためです。
[tools/sans-io/scriptc.mjs:729](review-diff:tools/sans-io/scriptc.mjs:729)
2. `collectReferencedSymbols` は shorthand property（`{ value }`）を `getShorthandAssignmentValueSymbol` で値の参照として数えます。以前は property 側の symbol を見ていたので、参照漏れの誤報になり得ました。
[tools/sans-io/scriptc.mjs:275](review-diff:tools/sans-io/scriptc.mjs:275)
3. `readExportsList` を公開し、配列でない JSON、object でない要素、文字列でない `export` / `symbol` を、例外ではなく問題文として返すようにしました。
[tools/sans-io/scriptc.mjs:413](review-diff:tools/sans-io/scriptc.mjs:413)
4. `FULL_BARREL_ROOTS` が `common/src/index.ts` と `sansio.ts` の直接 re-export と同期していることを確かめるテストを足しました。barrel を変えたときに棚卸しの根が古くなるのを防ぎます。
[tools/sans-io/inventory.test.mjs:104](review-diff:tools/sans-io/inventory.test.mjs:104)

あわせて、後続プランとコードコメントから「（6.1 検査の基盤）」「(T3)」などの旧節への参照を外しました。
[docs/design/sans-io-followup-plan.md:51](review-diff:docs/design/sans-io-followup-plan.md:51)

確認方法: `scriptc.test.mjs` に 3 件（参照済み export の許可は拒否、shorthand property は参照扱い、`readExportsList` の不正な形）を足し、15 件になりました。
[tools/sans-io/scriptc.test.mjs:127](review-file:tools/sans-io/scriptc.test.mjs:127)
[tools/sans-io/scriptc.test.mjs:300](review-file:tools/sans-io/scriptc.test.mjs:300)

差分の読み順: `checkFacade`（385 行付近）→ `collectReferencedSymbols`（275 行付近）→ `readExportsList` → `main` の失敗経路 → `*.allow.json` → テスト。

## 11. 検証結果

この文書の作成では、テストやビルドを実行していません。差分とチケットの作業記録（6.7）を読んだ内容に基づいています。チケットには、HEAD `f86a8fb15` に対応する次の結果が記録されています（Node.js v24.24.0、重い処理は `ticket queue-command`）。
- `npm run test:sans-io`: 128 件通過（`scriptc.test.mjs` 15 件、`inventory.test.mjs` 6 件を含む）
- `npm run sans-io:check`: 218 件 OK
- `npm run sans-io:scriptc`: OK（coverage blockers 0、`--lib` は common / dtls / ice / ice-server / rtp / sctp / webrtc）
- 一時的に `number.ts` の `uint8Add` に SC1090 を起こして `--bisect common` を実行: 11 build で `numberExtras` だけを最小失敗 export として exit 1。一時ディレクトリが増えないことも確認済み（変更は復元済み）
- 前回の記録: `npm run type`、`npm run doc:check`、`npm run lint:imports` は問題なし。ice の `npm test` は 3492 件通過。第 3 回の変更後に再実行したかは、チケットに記録がありません。
