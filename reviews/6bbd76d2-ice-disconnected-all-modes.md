---
ide:
  viewer: review-document
  version: 1
  title: "経路断を全 ICE モードで数秒以内に disconnected にする"
  dock: right
  baseCommit: "0d90fff6cb8f10bd4c5bfb4b06477144923c31e4"
---
# 経路断を全 ICE モードで数秒以内に `disconnected` にする（最終版）

## 1. 概要

経路が切れたとき、`RTCIceTransport.state` / `iceConnectionState` / `connectionState` を `disconnected` にする条件を、failover の適用範囲の外（regular nomination、相手が ICE-lite の SFU、ICE-TCP の selected pair）にも広げました。これらの構成は、断から約 30 秒 `connected` のままで、その後いきなり `failed` になっていました。

修正後は、自分が ICE-lite でなく selected pair がある限り、約 5〜7 秒（応答直後に切れた最悪時は 9.6 s + RTT）で `disconnected` になります。「10 秒以内」は RTT 400 ms までの経路に適用し、それより遅い経路では延びてよい、というのが利用者の決定（ticket の D4、選択肢 A）です。回復すれば `connected` に戻り、最後の有効な consent 応答から 30 秒で `failed` になります（RFC 7675、変更なし）。判定に使うのは consent（STUN Binding）の応答だけで、メディアの無音は使いません。

今回の最終版は、8 回目のレビュー修正（5 回目の check の早期計数の削除）を含みます。**この修正で D4 の上限値が RTT 1.7 s から 400 ms に変わりました。利用者の再確認待ちです**（レビュアーが確認すべき点は 5 章）。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/transport/disconnected-acceptance.test.ts](review-file:packages/webrtc/tests/transport/disconnected-acceptance.test.ts) が、実ソケットの `RTCPeerConnection` 2 台で、利用者から見える状態遷移を確かめます。共通の準備は [packages/webrtc/tests/utils.ts](review-diff:packages/webrtc/tests/utils.ts) の `createPathLossPeers` です。

| テスト | 確認すること |
| --- | --- |
| (regular nomination / ICE-lite peer / ICE-TCP selected pair) 7章・D4 | `close()` なしで経路を切ると 10 s 以内に `iceConnectionState` / `connectionState` が `disconnected` になる。経路を戻すと `failed` を経ずに `connected` へ戻り、新しい DataChannel のメッセージが届く |
| (regular nomination) 1章・7章 | 何も送らない健全な接続は 12 s（下流の受信無通信の判定 7 s より長い）たっても `connected` のまま |

- 実行: `cd packages/webrtc && npx vitest run tests/transport/disconnected-acceptance.test.ts`（4 件、約 15 s。各件は並行に動く）。10 回続けて実行し、すべて通過しました。
- 壊して確かめた箇所: 監視の範囲を failover の範囲に戻す / `disconnected` から戻す処理を外す / 受信の無通信を判定に使う。どれも該当する件が落ちます。develop（`0af7c057f`）では経路断の 3 件が `expected 'connected' to be 'disconnected'` で落ちます。
- 持続的な断の 30 s 後の `failed` と最悪時の検知時間は、時間がかかるので個別テスト（`iceDisconnected.test.ts`、`link-monitor.test.ts`）が確かめます。

## 2. 修正前と修正後の流れ

同じ入力（regular nomination、応答直後に経路が切れる）を、`ConsentFreshness` の check の数え方で比べます。

<div style="font-family:sans-serif;font-size:13px;display:flex;gap:16px;flex-wrap:wrap">
<svg viewBox="0 0 420 340" width="420" role="img" aria-label="修正前の流れ">
<rect x="0" y="0" width="420" height="340" rx="8" fill="#fafafa" stroke="#bbb"/>
<text x="12" y="22" font-weight="bold" fill="#333">develop（regular / 相手 ICE-lite / ICE-TCP）</text>
<rect x="20" y="40" width="380" height="46" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="58" fill="#333">ConsentFreshness: check を 4〜6 s ごとに送る</text>
<text x="30" y="76" fill="#333">応答なし → ログだけ</text>
<rect x="20" y="106" width="380" height="46" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="124" fill="#a00">updateLinkState(): failoverEnabled() が false → 即 return</text>
<text x="30" y="142" fill="#a00">PairLiveness に未応答が記録されない</text>
<rect x="20" y="172" width="380" height="46" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="190" fill="#a00">state = "connected" のまま（約 30 s）</text>
<text x="30" y="208" fill="#a00">アプリは断を知れない → 受信無通信 7 s の独自判定が要る</text>
<rect x="20" y="238" width="380" height="46" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="256" fill="#a00">consent 失効（最後の応答から 30 s）</text>
<text x="30" y="274" fill="#a00">connected から直接 failed（disconnected を経由しない）</text>
<text x="12" y="316" fill="#555">赤 = 問題の経路</text>
<g stroke="#667" stroke-width="2" fill="none"><path d="M210 86v20"/><path d="M210 152v20"/><path d="M210 218v20"/></g>
</svg>
<svg viewBox="0 0 420 340" width="420" role="img" aria-label="修正後の流れ">
<rect x="0" y="0" width="420" height="340" rx="8" fill="#fafafa" stroke="#bbb"/>
<text x="12" y="22" font-weight="bold" fill="#333">この変更（同じ入力・同じ配置）</text>
<rect x="20" y="40" width="380" height="46" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="58" fill="#333">ConsentFreshness: check を 4〜6 s ごとに送る</text>
<text x="30" y="76" fill="#333">900 ms 待っても未応答の check があれば次を 900 ms 後に送る</text>
<rect x="20" y="106" width="380" height="46" rx="6" fill="#e6f6ea" stroke="#1e8449"/>
<text x="30" y="124" fill="#145a32">pendingChecks: 各 check を自身の期限だけで数える</text>
<text x="30" y="142" fill="#145a32">期限 D、数えた後は min(D, max(100 ms, 2×RTT))</text>
<rect x="20" y="172" width="380" height="46" rx="6" fill="#e6f6ea" stroke="#1e8449"/>
<text x="30" y="190" fill="#145a32">未応答 5 回 かつ 最後の応答から 5 s → "disconnected"</text>
<text x="30" y="208" fill="#145a32">応答より後に送った check が答えたら、古い期限は数えない</text>
<rect x="20" y="238" width="380" height="46" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="256" fill="#333">次の有効応答で "connected" に復帰</text>
<text x="30" y="274" fill="#333">30 s 失効は変更なし（RFC 7675）</text>
<text x="12" y="316" fill="#555">緑 = 変わった箇所　灰青 = 変わらない箇所</text>
<g stroke="#667" stroke-width="2" fill="none"><path d="M210 86v20"/><path d="M210 152v20"/><path d="M210 218v20"/></g>
</svg>
</div>

図の下の要点です。

- 判定ロジック自体は failover（`PairLiveness`、`nextPingAt`）の既存実装を使い、適用範囲だけを広げています。新しい設定項目も定数も増やしていません。
- 範囲外の構成では、健全で無音の pair の check 間隔を縮めません（4〜6 s のまま）。ただし 900 ms 待っても答えない check があれば、次の check を 900 ms 後に送ります。[packages/ice/src/consent.ts:348](review-file:packages/ice/src/consent.ts:348)

## 3. 主要変更

### 3.1 check の数え方（`consent.ts`）

変更の核は [packages/ice/src/consent.ts](review-diff:packages/ice/src/consent.ts:325) です。

| 項目 | 内容 | 位置 |
| --- | --- | --- |
| `pendingChecks` | 送って未応答かつ未計数の check を、宛先 pair と送信時刻付きで持つ | [consent.ts:325](review-file:packages/ice/src/consent.ts:325) |
| `lastCheckWaits` / `failoverDueAt` | 範囲外の構成でも、最後の check が未応答なら次の送信を 900 ms 後にする（数えるのではなく送る間隔だけを決める） | [consent.ts:337](review-file:packages/ice/src/consent.ts:337)、[consent.ts:348](review-file:packages/ice/src/consent.ts:348) |
| `rttTimeout` | 一度未応答を数えた後に送る check の期限を `min(D, max(100 ms, 2 × RTT))` にした（libwebrtc の保守的な RTT 推定と同じ）。最初の check は従来の D（`consentResponseTimeoutMs`） | [consent.ts:476](review-file:packages/ice/src/consent.ts:476) |
| `answeredLater` | ある check の期限が来たとき、それより後に送った check が答えていれば数えない。パケットが 1 つ落ちただけの高 RTT の生きた経路を誤検知しない | [consent.ts:333](review-file:packages/ice/src/consent.ts:333)、[consent.ts:506](review-file:packages/ice/src/consent.ts:506) |
| `lastAnswered` | 答えが返った最新の check を記録する | [consent.ts:597](review-file:packages/ice/src/consent.ts:597) |
| 削除 | `sendEarly()`（5 回目の check を送信時に数える処理）と、4 回目の計数時に飛行中の check を数える処理 | [consent.ts](review-diff:packages/ice/src/consent.ts:500) |

### 3.2 テスト用の足場

[packages/ice/tests/utils.ts:3717](review-file:packages/ice/tests/utils.ts:3717) の `FailoverPathProtocol.dropRequest` は、request ごとに「失われた」と決められるフックです（宛先全体を落とす `unreachable` と違い、4 回だけ落として 5 回目を通す、といった経路を作れます）。差分は [packages/ice/tests/utils.ts](review-diff:packages/ice/tests/utils.ts:3717) です。

### 3.3 テスト（`link-monitor.test.ts`）

| テスト | 確かめること |
| --- | --- |
| [worst-case timing（112 行）](review-file:packages/ice/tests/ice/link-monitor.test.ts:112) | 応答直後の断から 10 s 以内（応答遅延 0 / 150 / 400 ms。108 件） |
| [four lost checks, the fifth answered in time（527 行）](review-file:packages/ice/tests/ice/link-monitor.test.ts:527) | 4 回落ちて 5 回目がすぐ応答される経路で `disconnected` にならない（54 件）。コミット済みの旧 consent.ts では 54 件とも失敗 |
| [a few lost checks on a high-RTT path（604 行）](review-file:packages/ice/tests/ice/link-monitor.test.ts:604) | 後の応答があれば、落ちた check の遅い期限は数えない |
| [a healthy high-RTT path（646 行）](review-file:packages/ice/tests/ice/link-monitor.test.ts:646) | 健全な高 RTT 経路は `connected` のまま。範囲外では 900 ms に 1 check まで |
| 遅い経路の行列 | RTT 0.7 / 1.2 / 1.7 / 2 / 3 s で `failed` より前に `disconnected`、上限 `9800 + RTT + 300` ms（180 件） |

全体の差分は [packages/ice/tests/ice/link-monitor.test.ts](review-diff:packages/ice/tests/ice/link-monitor.test.ts) です。

### 3.4 docs / changelog

- [packages/ice/README.md:252](review-file:packages/ice/README.md:252) の「The selected pair's liveness」に、最悪値 `9.6 s + RTT`（RTT 400 ms まで 10 s 以内、1.2 s で 10.8 s、1.7 s で 11.3 s）を書きました。差分は [packages/ice/README.md](review-diff:packages/ice/README.md) です。`packages/ice/doc/README.md` は生成物です。
- `changelog.md` の Unreleased / Bug Fixes の項目を同じ数値に直しました。差分は [changelog.md](review-diff:changelog.md) です。バージョンは上げていません。

## 4. 判断理由

「RTT に上限のない 10 秒以内」は、次の 3 つの制約を同時に守る限り実現できません。

1. 健全で無音の pair の check は 4〜6 s 間隔（RFC 7675）。範囲外で縮めると consent の送信量が約 2 倍になる。
2. check は、送信時や、応答が戻り得る前に未応答と数えない。数えると、RTT が推定より上がった生きている経路や、4 回落ちて 5 回目が間に合う経路を誤って `disconnected` にする。
3. 判定は「未応答 5 回かつ最後の応答から 5 s」（`IceOptions.failover` の既定値、libwebrtc と同じ）。

応答直後に切れると、5 回目の check は断から `9.6 s − RTT` に送られ、応答が戻り得る `2 × RTT` より前には数えないので、最悪値は `9.6 s + RTT` です。

| 案 | 結果 |
| --- | --- |
| A（採用） | 制約を保ち、RTT 400 ms までを 10 s 以内、それより遅い経路は延びてよい |
| B | 範囲外でも無音のとき check を約 2.5 s 間隔にする。健全な無音接続の送信量が約 2 倍になり、それでも上限は残る |
| C | 期限前の計数を認める。RTT が上がった生きている経路の誤検知が戻る |

元の issue #860 が求めたのは「ブラウザ程度の数秒で `disconnected`」と「無音を断と誤検知しないこと」でした。libwebrtc も高 RTT での 10 秒は保証していません。

## 5. レビュアーが確認すべき点・リスク

- **D4 の上限値の再確認**: 利用者が A を選んだ時点の数値は「RTT 1.7 s まで」でした。8 回目のレビューで、その数値が 5 回目の check の早期計数（制約 2 に反する）に依っていたと分かり、削除して 400 ms に直しました。方針は変えず、数値だけの変更です。ticket にも「利用者の再確認待ち」とあります。
- **failover の範囲内の挙動も変わる**: 削除した早期計数は failover の範囲内にも効いていました。範囲内でも誤検知が起きていたため、これは意図した修正です。範囲内の最悪値は `9.8 s + RTT` です。
- **公開 API は変更なし**: 設定項目、公開型、定数は増やしていません。変わるのは状態遷移のタイミングだけで、`connected` のままだった構成が数秒で `disconnected` を通るようになります。これを前提にしたアプリは `disconnected` イベントを受けるようになります。
- **範囲外の構成**: 退避先（backup）、failover の nomination、consent 失効の猶予は failover の範囲に限ったままです。ローカルが ICE-lite の場合と、閉じた ICE-TCP は従来どおりです。
- **check の送信量**: 範囲外の構成で増えるのは、900 ms 待っても答えない check があるときの追加送信だけです。健全で RTT が 900 ms を超える経路は、最初の応答が来るまで 900 ms ごとに送ります。
- 関連する他の指摘の確認用に、`failoverPathBroken()`（OS や TURN が経路の消失を伝えたとき）は実際の失敗の通知なので変えていません。

## 6. 検証結果

ticket に記録されている結果です。この文書の作成時には再実行していません。

| 検証 | 結果 | 時点 |
| --- | --- | --- |
| `packages/ice` の `npm run type` | エラーなし | 8 回目の修正後 |
| ice 全体のテスト | 3314 passed / 10 skipped | 8 回目の修正後 |
| 最悪時の偽タイマー行列（18 構成） | 最悪値 9.6 s + RTT。RTT 0 / 150 / 400 ms で 10 s 以内、500 ms で 10.1 s、900 ms で 10.5 s、1.2 s で 10.8 s、1.7 s で 11.3 s | 8 回目の修正後 |
| 偽タイマーの通常の断 | 4.7〜7.1 s | 初版（2026-12-02） |
| 実ソケット（loopback、webrtc 層） | 約 6.6 s | 初版 |
| `npm run type` / `npm run test:small` | exit 0 | 初版（8 回目の修正後は再実行の記録なし） |
| `npm run e2e`（Chrome） | 77 + 31 passed | 初版 |
| `npm run firefox:record` | 68 passed / 0 failed / 9 skipped | 初版 |
| `npm run wpt` | REGRESSION 0 | 初版 |
| mediasoup interop | 現行 mediasoup 20 件通過。`mediasoup-legacy` 7 件は環境に pip がなく失敗 | 初版 |
| `npm run doc:check` | 未コミットの doc 差分があると失敗する仕様。コミットすれば通る | 初版 |

初版の e2e / WPT / interop は `sendEarly` の削除前の結果です。8 回目の修正後に、webrtc 層、e2e、WPT を再実行した記録は ticket にありません。
