---
ide:
  viewer: review-document
  version: 1
  title: "CI 失敗 (Node 26) の修正: SpooledFile の FileHandle 明示クローズ"
  dock: right
  baseCommit: "97786fe65c120b35078974a49ed93b47ab685abf"
---
# CI 失敗 (Node 26) の修正: 破棄された一時ファイルの FileHandle を明示的に閉じる

## 概要

Node CI `build (26.x)` で、`packages/webrtc` のテスト 5910 件がすべて pass したのに Vitest が Uncaught Exception を 1 件検出して exit 1 になりました。原因は、`release()` されないまま捨てられた `SpooledFile` の `FileHandle` を GC が閉じていたことです。Node.js 26 ではこれがプロセスを落とす例外 (`ERR_INVALID_STATE`) になります。

`FinalizationRegistry` で GC 時に werift が明示的に `close()` するようにし、テスト側でも `media.stop()` で後片付けするようにしました。

## 修正前の問題と修正後の仕組み

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<div style="flex:1;min-width:280px;border:2px solid #d33;border-radius:8px;padding:10px">
<b style="color:#d33">Before</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li><code>createFileMediaPlayer({ stream })</code> → <code>spoolStream()</code> が一時ファイルを開く</li>
<li>テストが <code>media.stop()</code> を呼ばず終了 → <code>release()</code> されない</li>
<li>別テスト実行中に GC が <code>FileHandle</code> を回収</li>
<li style="color:#d33"><b>Node 24: DEP0137 警告 / Node 26: <code>ERR_INVALID_STATE</code> を uncaught で投げ exit 1</b></li>
</ol>
</div>
<div style="flex:1;min-width:280px;border:2px solid #2a9d4b;border-radius:8px;padding:10px">
<b style="color:#2a9d4b">After</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>同じく <code>spoolStream()</code> が開く。コンストラクタで <code>unreleasedHandles.register(this, handle, this)</code></li>
<li>通常経路: 最後の <code>release()</code> で <code>unregister</code> → <code>handle.close()</code></li>
<li style="color:#2a9d4b"><b>捨てられた場合: <code>SpooledFile</code> の GC 時に registry が <code>handle.close()</code> を明示呼び出し</b></li>
<li>Node の「GC によるクローズ」を通らないので例外にならない</li>
</ol>
</div>
</div>

*図: 同じ入力 (stop() されない stream プレーヤー) が、修正前は GC クローズで例外、修正後は registry の明示クローズで安全に片付く流れ。赤が問題の経路、緑が修正で変わった経路です。*

GC 依存のため、元のテスト失敗は実行順やタイミング次第で出る不安定なものでした。アプリケーションが `stream` 入力のプレーヤーを `stop()` / `dispose()` せず捨てても、Node 26 で落ちるようになっていた点が実害です。

## 主要変更

- 本体: `FinalizationRegistry<FileHandle>` を追加 ([packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:111](review-file:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:111))。差分は [spooledFile.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:111) です。
  - 登録はコンストラクタ ([135 行](review-file:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:135))、解除は参照が 0 になる `release()` ([165 行](review-file:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:165)) で行います。登録の解除トークンには `SpooledFile` 自身を使い、registry が handle を強参照しても `SpooledFile` 自体の回収は妨げません。
- 回帰テスト: [polyfillMp4WebmSpool.test.ts:474](review-diff:packages/webrtc/tests/nonstandard/polyfillMp4WebmSpool.test.ts:474)。`release()` せず捨てた `SpooledFile` の handle が GC 後に `fd === -1` になることを確認します。fd の状態で検証するので Node のバージョンに依存しません (ローカルは Node 24 で、26 の例外自体は再現できません)。
- 元の不安定さの除去: [userMedia.test.ts:283](review-diff:packages/webrtc/tests/nonstandard/userMedia.test.ts:283) で `media.stop()` を呼び、テストが自分で資源を片付けます。
- 規約テスト: モジュール状態の検出パターンに `FinalizationRegistry` を追加し、許可リストに理由付きで登録しました ([moduleState.test.ts:20](review-diff:packages/webrtc/tests/moduleState.test.ts:20)、[パターン :33](review-file:packages/webrtc/tests/moduleState.test.ts:33))。
- [changelog.md:9](review-diff:changelog.md:9) の Behavior changes に 1 文を追記しました。

## 判断理由

- テストの `stop()` 追加だけでは、`stop()` しないアプリケーションが Node 26 で落ちる問題が残るため、本体側で直しています。
- モジュールスコープの registry は AGENTS.md の「モジュール状態を持たない」規則の例外です。GC フックは監視対象より長く生きる必要があるため、宣言にその理由をコメントし、許可リストにも載せました。インスタンスのフィールドにすると registry 自体が回収されうるため採用しませんでした。

## レビュアーが確認すべき点・リスク

- `FinalizationRegistry` のコールバックは GC 後の非同期実行で、タイミングは保証されません。あくまで救済策で、通常は `stop()` / `dispose()` で閉じる前提です。
- `close()` の失敗は握りつぶしています (既存の `release()` 経路と同じ書き方です)。
- 公開 API は変更していません。changelog は挙動の追記のみです。
- 回帰テストは `v8.setFlagsFromString("--expose-gc")` と `vm.runInNewContext("gc")` で GC を呼びます。GC が走らない環境では 3 秒でタイムアウトします。

## 検証結果

このドキュメント作成の担当範囲ではテストやビルドを実行していません。以下は確認済みの情報だけを書きます。

- 実行済み: コミット 97786fe65 の差分と、チケットに記載の原因を読み合わせました。
- 未実行: `userMedia.test.ts`、`polyfillMp4WebmSpool.test.ts`、`moduleState.test.ts` と型チェックの結果はこの文書の作成時点で未確認です。チケットの完了条件にはこれらが通ることが含まれます。
- 未確認: Node 26 での実機再現と CI 再実行の結果。
