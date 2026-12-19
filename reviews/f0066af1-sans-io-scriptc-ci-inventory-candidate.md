---
ide:
  viewer: review-document
  version: 1
  title: "werift:sans-io 対応（T1/T2/計画1）のレビュー解説"
  dock: right
  baseCommit: "cb764a292532f60f3d0599404d7d0a88310dd831"
---
# 更なる werift:sans-io 対応（T1 / T2 / 計画 1）のレビュー解説

## 1. 概要

`// werift:sans-io` マーカー付きファイルを 3 件増やし（ice `candidate.ts`・`internal/checkMessages.ts`、dtls `engine/v1_3/types.ts`）、scriptc の確認を CI に載せ、未マーカーファイルを区分 A〜D に分ける棚卸しスクリプトを追加しました。公開 API は変えていません。

マーカー付きファイルが壊れても気付かずにマージされる状態と、着手のたびに使い捨てスクリプトで棚卸しをする状態を、先に解消するための変更です。

## 2. 全体マップ

<svg viewBox="0 0 620 150" role="img" aria-label="変更の全体マップ" style="width:100%;max-width:620px">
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
  <path d="M100 64V80H260V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
  <path d="M310 64V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
  <path d="M520 64V80H360V95" fill="none" stroke="currentColor" marker-end="url(#a1)"/>
</svg>

3 件の修正が既存の検査を通ること、CI がその検査を実行すること、棚卸しが検査の関数を再利用することを、図のつながりで示しています。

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

## 6. 具体例の通し追跡

`candidate:1 1 udp 2130706431 192.0.2.1 5000 typ srflx raddr 10.0.0.1 rport 6000` を `Candidate.fromSdp` に渡すと、`candidate.ts` の `fromSdp` が `CandidateSdpFields.relatedAddress = "10.0.0.1"`、`relatedPort = 6000` を作り、これらを `Candidate` のコンストラクタに渡します。`isIPv4` は `commonSansIo` から来るため、閉包が full barrel に届きません。この閉包が scriptc の `--lib` build（T1 の CI）で確認され、`inventory` では区分 A に数えられます。

## 7. 判断理由・リスク・検証結果

判断理由:
- `log` を `types.ts` に残して `debug` だけ遅延させる案は、型ファイルの責務が混ざるため採らず、`log.ts` に分けました。
- scriptc を `nodejs.yml` に足す案は、`paths` を絞れないため採りませんでした。
- T3 / T4 と計画 2 以降は範囲外です（チケットのとおり）。

レビュアーが確認する点:
- `fromSdp` の一時オブジェクトのキー名変更が `Candidate` の引数順に影響していないこと。
- `log` の import 元変更の漏れがないこと（`--lib` は漏れを SC0001 で検出します）。
- CI の `paths` が要件のパスを網羅していること。
- 公開 API・データ形式の変更はありません。

検証結果: この文書の作成では、テストやビルドを実行していません。差分とチケットの記述を読んだ内容に基づいています。チケットには一時 worktree での試作の結果（`sans-io:check` 218 件 OK、`sans-io:scriptc` OK、ice の `candidate.test.ts` 14 件通過）が記録されていますが、最終 HEAD での再実行結果は、この文書では確認していません。
