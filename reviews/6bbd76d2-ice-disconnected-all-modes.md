---
ide:
  viewer: review-document
  version: 1
  title: "経路断を全 ICE モードで数秒以内に disconnected にする"
  dock: right
  baseCommit: c5a07b45d13ec56bd838e56341d800e1567d103f
---
# 経路断を全 ICE モードで数秒以内に `disconnected` にする

## 1. 概要

経路が切れたとき、`RTCIceTransport.state` / `iceConnectionState` / `connectionState` が `disconnected` になる条件を広げました。これまでは failover の適用範囲（full ICE・相手も full ICE・semi-aggressive または renomination・ICE-TCP でない）の中だけでした。regular nomination、相手が ICE-lite（SFU）、ICE-TCP の selected pair では、断から約 30 秒 `connected` のままで、その後いきなり `failed` になっていました。

修正後は、自分が ICE-lite でなく selected pair がある限り、どの構成でも約 5〜10 秒で `disconnected` になります（応答直後に切れた最悪値は `6 s + max(0.9 s, D) + 2.7 s`、D は応答期限で 1 s 以下なら 9.7 s 以内）。計測値は fake timers で 4.7〜7.1 秒、実ソケット（loopback）で約 6.6 秒です。回復すれば `connected` に戻り、最後の有効な consent 応答から 30 秒で `failed` になります（RFC 7675、変更なし）。判定に使うのは consent（STUN Binding）の応答だけで、メディアやデータの無音は使いません。受信専用やミュートの健全なストリームは `connected` のままです。

新しい設定項目も定数もタイマーも増やしていません。既存の `IceOptions.failover` / `PeerConfig.iceFailover` の閾値が、範囲外の構成の `disconnected` にも効きます。

## 2. 修正前と修正後の流れ

<div style="font-family:sans-serif;font-size:13px;display:flex;gap:16px;flex-wrap:wrap">
<svg viewBox="0 0 420 330" width="420" role="img" aria-label="修正前の流れ">
<rect x="0" y="0" width="420" height="330" rx="8" fill="#fafafa" stroke="#bbb"/>
<text x="12" y="22" font-weight="bold" fill="#333">修正前（regular / 相手 ICE-lite / ICE-TCP）</text>
<rect x="20" y="40" width="380" height="42" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="58" fill="#333">ConsentFreshness: consent check を 4〜6 s ごとに送る</text>
<text x="30" y="74" fill="#333">応答なし → ログだけ（状態は変えない）</text>
<rect x="20" y="102" width="380" height="42" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="120" fill="#a00">updateLinkState(): failoverEnabled() が false → 即 return</text>
<text x="30" y="136" fill="#a00">PairLiveness も記録されない（selected() が早期 return）</text>
<rect x="20" y="164" width="380" height="42" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="182" fill="#a00">state = "connected" のまま（約 30 s）</text>
<text x="30" y="198" fill="#a00">アプリは断を知れない → 受信無通信 7 s の独自判定が必要</text>
<rect x="20" y="226" width="380" height="42" rx="6" fill="#fde8e8" stroke="#c0392b"/>
<text x="30" y="244" fill="#a00">consent 失効（最後の応答から 30 s）</text>
<text x="30" y="260" fill="#a00">expired() → connected から直接 failed</text>
<text x="12" y="300" fill="#555">危険色 = 問題の経路。disconnected を経由しない。</text>
<g stroke="#667" stroke-width="2" fill="none"><path d="M210 82v20"/><path d="M210 144v20"/><path d="M210 206v20"/></g>
</svg>
<svg viewBox="0 0 420 330" width="420" role="img" aria-label="修正後の流れ">
<rect x="0" y="0" width="420" height="330" rx="8" fill="#fafafa" stroke="#bbb"/>
<text x="12" y="22" font-weight="bold" fill="#333">修正後（同じ入力・同じ配置）</text>
<rect x="20" y="40" width="380" height="42" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="58" fill="#333">ConsentFreshness: consent check を 4〜6 s ごとに送る</text>
<text x="30" y="74" fill="#333">未応答のときだけ 900 ms 間隔（shortenBySilence=false）</text>
<rect x="20" y="102" width="380" height="42" rx="6" fill="#e6f6ea" stroke="#1e8449"/>
<text x="30" y="120" fill="#145a32">linkMonitorEnabled(): ICE-lite でない / selected あり / 非 closed</text>
<text x="30" y="136" fill="#145a32">PairLiveness を記録 → 未応答 5 回かつ 5 s で書き込み不可</text>
<rect x="20" y="164" width="380" height="42" rx="6" fill="#e6f6ea" stroke="#1e8449"/>
<text x="30" y="182" fill="#145a32">updateLinkState(): 約 5〜10 s で "disconnected"</text>
<text x="30" y="198" fill="#145a32">次の有効な consent 応答で "connected" に復帰</text>
<rect x="20" y="226" width="380" height="42" rx="6" fill="#eef" stroke="#889"/>
<text x="30" y="244" fill="#333">consent 失効（最後の応答から 30 s、変更なし）</text>
<text x="30" y="260" fill="#333">範囲外は猶予なしで failed（退避先がないため）</text>
<text x="12" y="300" fill="#555">成功色 = 変更箇所。失効の規則と 30 s は従来どおり。</text>
<g stroke="#667" stroke-width="2" fill="none"><path d="M210 82v20"/><path d="M210 144v20"/><path d="M210 206v20"/></g>
</svg>
</div>

図は、同じ「経路断（`close()` なし）」から、修正前に `disconnected` を経由せず 30 秒後に `failed` になる流れと、修正後に約 5〜10 秒で `disconnected` を経由する流れを並べたものです。

## 3. 主要変更

### 3.1 判定の入口を `linkMonitorEnabled()` に分離（`ice.ts`）

`failoverEnabled()` は退避先への移動（backup、nomination）の範囲、新設の `linkMonitorEnabled()` は「selected pair の生死を見る」範囲です。後者は ICE-lite でない・selected pair がある・`closed` でない、だけを条件にします。

- 定義: [packages/ice/src/ice.ts:3926](review-file:packages/ice/src/ice.ts:3926)（差分: [packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:3926)）
- consent フックの `enabled`: [packages/ice/src/ice.ts:367](review-file:packages/ice/src/ice.ts:367)
- `onDataReceived` の最終受信時刻の更新: [packages/ice/src/ice.ts:1468](review-file:packages/ice/src/ice.ts:1468)
- `updateLinkState()` の早期 return: [packages/ice/src/ice.ts:4059](review-file:packages/ice/src/ice.ts:4059)
- `failoverPathBroken()`: [packages/ice/src/ice.ts:4148](review-file:packages/ice/src/ice.ts:4148)

`setState("disconnected")` の呼び出しは `updateLinkState()` の中の既存 2 か所だけです。

### 3.2 consent 失効時の扱い（`ice.ts`）

範囲外には退避先がないので、`expired()` は猶予なしで `failed` にします（[packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:383)）。範囲内の挙動（`FAILOVER_CONSENT_EXPIRED_GRACE`）は変えていません。

### 3.3 selected pair の liveness 記録（`failover.ts`）

`FailoverHost.monitorsSelection()` を追加し、`FailoverMonitor.selected()` はこの条件で liveness を記録します（[packages/ice/src/failover.ts:457](review-file:packages/ice/src/failover.ts:457)）。退避先の監視は従来どおり `enabled()` の範囲だけです。

### 3.4 定常間隔を保つ（レビュー 2 回目の修正）

最初の実装では、範囲外でも健全で無音の pair の consent 間隔が 4〜6 秒から約 2.5 秒に縮んでいました。短い間隔は weak のときだけ、という設計に反するため直しました。

- `nextPingAt` に `shortenBySilence`（既定 true）を追加: [packages/ice/src/failover.ts:237](review-file:packages/ice/src/failover.ts:237)（差分: [packages/ice/src/failover.ts](review-diff:packages/ice/src/failover.ts:237)）
- 渡す側: [packages/ice/src/ice.ts:370](review-file:packages/ice/src/ice.ts:370)（`shortenBySilence: () => this.failoverEnabled()`）、[packages/ice/src/consent.ts:330](review-file:packages/ice/src/consent.ts:330)

範囲外では、未応答または経路断のときだけ 900 ms、それ以外は従来のランダム化した 4〜6 秒です。

### 3.5 指名 check の応答でも回復する（`ice.ts`）

selected pair の応答（nomination check への応答）でも `onLinkChanged()` を呼び、`disconnected` から即座に戻れるようにしました（[packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:3098)）。

### 3.6 docs / changelog

`changelog.md` の `## Unreleased` に Bug Fixes を追加し、`packages/ice/README.md`、`IceFailoverOptions` / `IceOptions.failover` / `PeerConfig.iceFailover`（[packages/webrtc/src/api/peerConfig.ts](review-diff:packages/webrtc/src/api/peerConfig.ts)）の TSDoc を直して `npm run doc` で再生成しました。公開 API の形（型・設定項目）は変わっていません。バージョンの更新とタグ付けはしていません。

### 3.7 テスト

- [packages/ice/tests/ice/link-monitor.test.ts:40](review-file:packages/ice/tests/ice/link-monitor.test.ts:40): nomination × 相手（full / lite）× transport × ロールの 18 構成に対し、持続的な断、一時的な断、短い断、無音の健全な接続 60 秒を検証。定常間隔の回帰、範囲外での後始末（restart / `resetNominatedPair` / close）も含む。
- [packages/ice/tests/ice/link-monitor.test.ts:373](review-file:packages/ice/tests/ice/link-monitor.test.ts:373): `disconnected` 中に届く古い応答（別アドレス、restart 前、別 pair、別 generation、別 session）を受理しない。
- [packages/webrtc/tests/transport/iceDisconnected.test.ts:91](review-file:packages/webrtc/tests/transport/iceDisconnected.test.ts:91): 実ソケットで、既定、regular、ICE-lite の相手、ICE-TCP の断と回復。
- 共通の準備: [packages/ice/tests/utils.ts](review-diff:packages/ice/tests/utils.ts)、[packages/webrtc/tests/utils.ts](review-diff:packages/webrtc/tests/utils.ts)。
- 既存の期待値の更新: [packages/ice/tests/ice/failover.test.ts](review-diff:packages/ice/tests/ice/failover.test.ts)（範囲外の 3 件が `disconnected` → `failed`）、[packages/ice/tests/ice/failover-detection.test.ts](review-diff:packages/ice/tests/ice/failover-detection.test.ts)（regular の経路消失が `disconnected` → `connected`）。

### 3.8 最悪時の検知時間を 10 秒以内にする（レビュー 3 回目の修正、`consent.ts`）

応答直後に切れ、乱数が上限付近の範囲外 pair で、`disconnected` まで 10.694 s かかっていました。原因は、5 回目の未応答も自身の応答期限 D が過ぎてから数えていたことです。2 つの変更で最悪値を `6 s + max(0.9 s, D) + 2.7 s` にしました。

- すでに未応答がある pair の check は、応答期限を 900 ms で頭打ちにします: [packages/ice/src/consent.ts:424](review-file:packages/ice/src/consent.ts:424)（差分: [packages/ice/src/consent.ts](review-diff:packages/ice/src/consent.ts:424)）
- 必要回数に達する最後の check は、送信時に未応答として数えます（応答が来れば `responded` で数え直し）: [packages/ice/src/consent.ts:455](review-file:packages/ice/src/consent.ts:455)（呼び出し: [packages/ice/src/consent.ts:479](review-file:packages/ice/src/consent.ts:479)）
- テスト: [packages/ice/tests/ice/link-monitor.test.ts:114](review-file:packages/ice/tests/ice/link-monitor.test.ts:114)。18 構成 × 乱数 {0.001, 0.999} × 応答遅延 {0, 1200 ms} の 72 件。
- 数式の根拠と D の値は [packages/ice/README.md](review-diff:packages/ice/README.md) と `changelog.md` に反映しました。

定数・タイマー・状態遷移は増やしていません。範囲内の最悪値は、無音の前倒しにより約 7 s のままです。

## 4. 判断理由

- **新しい判定やタイマーを作らず、failover の liveness を共通化した。** すでに libwebrtc と同じ「未応答 5 回かつ 5 秒」の判定があり、範囲を広げるだけで同じ挙動が全モードで得られる。
- **新しい設定項目を足さなかった。** 閾値は `IceOptions.failover` として公開済み（v0.29.0）で、一つの設定が failover と `disconnected` の両方に効くのが自然。
- **30 秒の consent 失効は変えない。** RFC 7675 の要件で、早く知らせるのは API 層（W3C の `disconnected`）の役割。
- **メディアの無音を判定に使わない。** 受信専用やミュートの健全なストリームの誤検知を避ける。下流の受信無通信ヒューリスティックは不要になる。
- **定常間隔の短縮は failover の範囲に限る（`shortenBySilence`）。** 範囲外の健全な pair に余計な STUN 通信を増やさないため。
- **ICE-lite のローカルは対象外。** consent check を送らないため、自分では断を検知できない。

## 5. レビュアーが確認すべき点・リスク

- **【未合意】10 秒条件と高 RTT の両立。** D が 1 s 以下（RTT 150 ms 以下か未測定）の経路は 9.7 s 以内で、テストで固定しています。D が 1 s を超える経路（例: RTT 1.2 s で D 約 2 s）は D − 1 s だけ延び、約 10.7〜12.7 s です。10 s を守るには (a) RTT ベースの応答期限を無視する（遅いが健全な経路を誤検知する）、(b) 応答待ち中も 900 ms 間隔で check を送る（健全な高 RTT 経路の通常間隔が崩れる）のどちらかが要りますが、どちらも採っていません。「D > 1 s では 10 s を D − 1 s だけ超えてよい」という読み替えは、ユーザーの合意をまだ得ていません。合意されれば条件つきの文に直し、されなければ (a) か (b) を選ぶ必要があります。

- 挙動の変化: 範囲外の構成で、`disconnected` イベントが約 30 秒の `connected` の途中に新しく出る。`disconnected` を `failed` 相当として扱うアプリがあれば影響する（W3C 上は回復しうる過渡状態）。
- 誤検知: 高 RTT・高ロス下で連続して応答が落ちると、範囲外でも `disconnected` と `connected` を行き来しうる。RTT 1.2 秒で 2 回連続で落ちても `disconnected` にならないことをテストで確認済み。閾値は `iceFailover` で調整できる。
- `disconnected` 中の古い応答を受理しないこと（generation / pair / session の検証）。外すとテスト 18 件が失敗することを確認し、戻した。
- ICE-TCP は実 `StunProtocol` を使えないため、古い応答の行列は UDP のみ。検証は transport に依存しない `consent.ts` の共通経路。
- webrtc 層の `src` は変更なし（`connectionState` の `disconnected` → `connected` 復帰は failover 側で導入済み）。
- ブラウザ（Chrome / Firefox）との `disconnected` 時間の直接比較はしていない。libwebrtc の既定値と同じ判定のため、同程度の見込み。

## 6. 検証結果（チケットの実施結果に基づく。本文書の作成では再実行していない）

| 検証 | 結果 |
| --- | --- |
| `cd packages/ice && npm run type` / `npm run type` | エラーなし |
| ice のテスト | 初回 2531 passed / 10 skipped、定常間隔の修正後は 2612 passed、最悪時の修正後は 2684 passed（チケット記載） |
| webrtc のテスト | 3568 passed |
| `npm run test:small` | exit 0 |
| 修正前の src に対する新規テスト | 範囲外の ice 38 件と webrtc の regular 2 件が失敗、範囲内は通る |
| `npm run e2e`（Chrome） | 77 + 31 passed |
| `cd e2e && npm run firefox:record` | 68 passed / 0 failed / 9 skipped |
| `npm run wpt` | REGRESSION 0 |
| `integration/werift-mediasoup-interop` | small と現行 mediasoup の 20 件は通過。`mediasoup-legacy` の 7 件は pip 不在で worker を作れず失敗（環境の制約） |
| `npm run doc:check` | 再生成した docs が未コミットのため差分ありと出る。コミットすれば通る |

最悪時の修正（3 回目）後に webrtc・e2e・WPT などを再実行した記録は、チケットにありません。本文書でも再実行していません。

実測した経路断から `disconnected` までの時間は、fake timers で 4.7〜7.1 秒（36 ケース）、実ソケットで約 6.6 秒、回復は 0.4 秒、持続的な断の `failed` は 29.9 秒です。
