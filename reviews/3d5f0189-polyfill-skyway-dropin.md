---
ide:
  viewer: review-document
  version: 1
  title: "werift/polyfill で skyway-js-sdk をドロップインで動かす"
  dock: right
  baseCommit: 1a891a4d1ddba864c8484b486b945e72e62a4362
---
# werift/polyfill で skyway-js-sdk をドロップインで動かす

## 1. 概要

`installPolyfill()` だけで、SkyWay JS SDK のようなブラウザ向けライブラリをコードを変えずに Node.js 上で動かせるようにしました。足りなかった 3 点を補っています。

- `window` のイベント（`beforeunload`）
- ローカル offer の SDP munging の受け入れ
- `track` イベントの発火順序

あわせて、ポリフィルの各対象を個別に無効にできる `polyfills` オプションを追加しました。`werift/polyfill` の `RTCPeerConnection` は既定で `compatibility: "standard"` になります。

今回の再レビュー（`reviewIteration: 2`、HEAD `1a891a4d1`）では、前回の指摘のうち track の通知順序と型衝突を直しました。`packages/ice/doc/` の復元は `752c4df42` で済んでいます。

## 2. 全体像

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before: 3 点でつまずく</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li><code>window.addEventListener("beforeunload")</code> が <code>TypeError</code></li>
<li>munged offer を <code>setLocalDescription</code> すると <code>InvalidModificationError</code></li>
<li><code>setRemoteDescription()</code> の途中で <code>track</code> が発火し、<code>pc.remoteDescription</code> がまだ古い</li>
<li>対象ごとの無効化はできない</li>
</ol>
</div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After: ドロップインで動く</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li><code>WindowEventsPolyfill</code> が <code>EventTarget</code> を <code>window</code> に付ける</li>
<li><code>assertApplicableOfferModification</code> が適用できる変更だけ通す</li>
<li><code>holdTrackEvents</code> / <code>releaseTrackEvents</code> が description 更新後に <code>track</code> を発火する</li>
<li><code>polyfills: { &lt;target&gt;: false }</code> で個別にオプトアウト</li>
</ol>
</div>
</div>

凡例: 赤は変更前の問題、緑は変更後です。左右は同じ 4 項目を並べています。

## 3. 主要変更

### 3.1 `polyfills` オプションと window イベント

- [packages/webrtc/src/polyfill/targets.ts:1](review-file:packages/webrtc/src/polyfill/targets.ts:1) に、無効化できる 18 個の対象（14 のグローバルコンストラクタ、`mediaDevices`、`userAgent`、`window`、`windowEvents`）を `as const` オブジェクトで定義しました。`resolvePolyfillTargets` が不明な対象や boolean 以外の値を `TypeError` にします。何かを install する前に検証するため、失敗しても何も残りません。
- [packages/webrtc/src/polyfill/install.ts](review-diff:packages/webrtc/src/polyfill/install.ts) は、対象ごとに snapshot と restore を行います。`false` にした対象は install も uninstall の復元もしません。`userAgent: false` と `userAgent` オプションの併用は `TypeError` です。
- [packages/webrtc/src/polyfill/windowEvents.ts:23](review-file:packages/webrtc/src/polyfill/windowEvents.ts:23) の `WindowEventsPolyfill` は、`addEventListener` を持たない `window` にだけ install 単位の `EventTarget` を結びます。リスナー上限は外してあります（`setMaxListeners(0)`）。Node.js にはページ unload がないので、アプリケーションが `window.dispatchEvent(new Event("beforeunload"))` を呼びます。
- [packages/webrtc/src/polyfill/globals.ts:52](review-diff:packages/webrtc/src/polyfill/globals.ts:52) の型宣言は、lib.dom と同じ形（`Window & typeof globalThis`、メソッドと関数）にしました。前回指摘の TS2403 / TS2300 を避けるためです。
- [packages/webrtc/src/polyfill/peerConnectionConfig.ts:67](review-file:packages/webrtc/src/polyfill/peerConnectionConfig.ts:67) で既定の `compatibility: "standard"` を指定します。優先順位は、コンストラクタ設定、`peerConnectionConfig`、この既定の順です。

### 3.2 ローカル offer の SDP munging を受け入れる

SkyWay は `createOffer()` → `setLocalDescription(offer)` の後にコーデックの順序と fmtp を書き換え、もう一度 `setLocalDescription` を呼びます。W3C の `[[LastCreatedOffer]]` チェックはこれを拒否していました。

[packages/webrtc/src/negotiation/offerMunging.ts:51](review-file:packages/webrtc/src/negotiation/offerMunging.ts:51) の `assertApplicableOfferModification` は、Chrome と同様に、werift が適用できる絞り込み方向の変更だけを通します。対象はコーデックの並べ替えと削除、fmtp の変更、rtcp-fb と拡張ヘッダーの削除です。m-line 数、MID、方向、BUNDLE、ICE / DTLS、msid、SSRC などの変更は、状態を変える前に `InvalidModificationError` で拒否します。呼び出しは [packages/webrtc/src/peerConnection.ts:1476](review-file:packages/webrtc/src/peerConnection.ts:1476) です。

upstream WPT 向けの厳密チェックは、AGENTS.md の方針どおり `tools/wpt-runner` のラッパーに移しました（[packages/webrtc/tools/wpt-runner/strictLocalOffer.ts](review-file:packages/webrtc/tools/wpt-runner/strictLocalOffer.ts)）。

### 3.3 `track` の発火順序（前回指摘の修正を含む）

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before（answer 経路）</b><br>
<code>releaseTrackEvents()</code> → <code>negotiation.commit()</code><br>
commit が通知した track は保留されず即発火。commit が失敗しても track は出たまま reject
</div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After</b><br>
<code>negotiation.commit()</code> → <code>completeEndedCurrentGenerations()</code> → <code>releaseTrackEvents()</code><br>
失敗時は <code>discardTrackNotices</code> が通知済み状態を戻し、次の commit が再通知
</div>
</div>

凡例: 赤は 1 回目のレビューで見つかった問題、緑は今回の修正です。

- [packages/webrtc/src/peerConnection.ts:1806](review-diff:packages/webrtc/src/peerConnection.ts:1806) と [packages/webrtc/src/peerConnection.ts:1852](review-diff:packages/webrtc/src/peerConnection.ts:1852) で、answer の場合だけ release を commit の後ろに移しました。
- [packages/webrtc/src/peerConnection.ts:2473](review-diff:packages/webrtc/src/peerConnection.ts:2473) の `holdTrackEvents` は、失敗時に保留分を `discardTrackNotices` へ渡します。以後その track が通知されなくなる取りこぼしを防ぎます。
- [packages/webrtc/src/transceiverManager.ts:190](review-diff:packages/webrtc/src/transceiverManager.ts:190) の `discardTrackNotices` は、通知記録を直前の状態へ戻します。そのために notice に `previous` を持たせました。
- `releaseTrackEvents` はループの各通知の前に `isClosed` を確認します。`track` ハンドラが `close()` した後は、残りを発火しません。
- テストは [packages/webrtc/tests/negotiation/cases/trackEventOrder.test.ts:201](review-file:packages/webrtc/tests/negotiation/cases/trackEventOrder.test.ts:201) 以降の 4 件です。answer の commit 後の発火、commit 後の失敗で発火しないこと、失敗した answer の track が次の commit で通知されること、`close()` で残りが止まることを確かめます。

### 3.4 docs とテスト

- 文書は [changelog.md](review-diff:changelog.md)、[docs/polyfill/guide.md](review-diff:docs/polyfill/guide.md)、[docs/browser-api-compatibility.md](review-diff:docs/browser-api-compatibility.md) に反映しました。
- ポリフィルの単体テストは [packages/webrtc/tests/nonstandard/polyfill.test.ts](review-file:packages/webrtc/tests/nonstandard/polyfill.test.ts)、munging のテストは [packages/webrtc/tests/negotiation/cases/offerMunging.test.ts](review-file:packages/webrtc/tests/negotiation/cases/offerMunging.test.ts) です。
- 型コンパイルの確認用に consumer を更新しました（[packages/webrtc/tests/nonstandard/polyfillNodeCompile/consumer.ts](review-diff:packages/webrtc/tests/nonstandard/polyfillNodeCompile/consumer.ts)）。

### 3.5 参照プロジェクト（test-skyway）

`/workspace/.sak-context/reference/test-skyway` の `test/skyway.test.mjs`（`node:test`）が、実際の SkyWay に接続する 9 シナリオを持ちます。

- P2P の DataStream、音声と映像、SDP munging
- SFU
- unpublish と leave
- `beforeunload` の自動 leave
- 全 `RTCPeerConnection` が `standard` で動くこと
- 後片付け
- 認証情報が出力に出ないこと

## 4. 判断理由

- **munging を受け入れる方向にした**: Chrome の挙動に合わせ、werift が 2026-05 のチェック追加前にも受け入れていた動作を戻しました。チェックを残して SkyWay 側を直す案は、「ライブラリのコードを変えない」という目的に反します。
- **適用できない変更は拒否する**: 何でも通すと、トランスポートやトランシーバーの状態と SDP が食い違います。だから拒否します。
- **オプションを設けなかった**: munging の許可に切り替えオプションはありません。WPT だけラッパーで厳密にしています。
- **`polyfills` は個別 boolean**: 「全対象を個別にオプトアウト」の要件に合わせ、`PolyfillTargets` の定数を単一の情報源にしました。

## 5. レビュアーが確認すべき点・リスク

- `werift/polyfill` の既定が `standard` になるため、既存のポリフィル利用者の挙動が変わります（DTLS 証明書が接続ごと、JSEP のペアリングなど）。changelog の「Behavior changes」と一致しているか確認してください。
- W3C からの意図的な逸脱として、munged offer を受け入れます。拒否する変更の一覧（`offerMunging.ts` の冒頭コメント）が、docs の記述と食い違っていないか確認してください。
- `track` の発火タイミングが変わります。`ontrack` の中で `pc.remoteDescription` を読む既存コードには良い方向ですが、`setRemoteDescription()` 中に発火していた順序へ依存するコードは影響を受けます。
- `peerConnection.ts` の差分は 1565 行と大きく、機械的な移動（インデント）が含まれる可能性があります。`git diff -w` で見るのが安全です。
- `globals.ts` の `window` 宣言は、DOM lib と併用する利用者向けの型衝突対策です。実利用者の環境での確認は、下のとおり未実施です。

## 6. 検証結果

この文書の作成時には、テストを実行していません。以下は作業履歴の事実です。

- 前回レビューの指摘で、`npm run doc:check` の失敗（ice の doc 削除）は `752c4df42` で復元しました。ただし、復元後の `doc:check` の再実行結果は、このセッションでは確認していません。
- 今回の修正（`1a891a4d1`）に対応するテストは `trackEventOrder.test.ts` に追加済みです。実行結果は確認していません。
- 前回レビューで **未実施** と指摘されたもの: `npm run test:small`、`npm run wpt`、`integration/werift-mediasoup-interop` の `npm test`、`npm run e2e`、test-skyway の `npm test`（SkyWay の 9 シナリオ）。今回の修正後に実行した記録も、このセッションでは確認していません。
- 修正済みの TS2403 / TS2300 を、DOM lib と併用する scratch で再確認した記録はありません。

最終承認の判断では、上記の未実施項目の結果を、別途確認してください。
