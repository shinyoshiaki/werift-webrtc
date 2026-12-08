## Status (2026-12-06)

- **実装済み・コミット済み**（ticket ブランチ。2026-12-07 時点の HEAD は develop をマージした `c9b1c5c3e`。受け入れテストは「## 受け入れテスト (2026-12-07)」）。regular nomination、相手が ICE-lite、ICE-TCP の selected pair でも、経路断から数秒で `disconnected` になる。
- **完了条件の改訂（2026-12-06、利用者の決定: 選択肢 A）**: 「経路断から 10 秒以内に `disconnected`」には RTT の上限を設け、それより遅い経路では延びてよい。経緯と根拠は §3 D4。§4.4 / §7 をこれに合わせて書き直した。
- **D4 の上限値の訂正（2026-12-06、8 回目のレビュー修正。利用者の再確認待ち）**: 上限値を **RTT 1.7 s → RTT 400 ms** に、遅い経路の目安を「経路断から 9.6 s + RTT」（failover の範囲内は 9.8 s + RTT）に直した。1.7 s は、5 回目の check を送信時または応答が戻り得る前に数える処理（D4 の制約 2 に反する早期計数）に依っていた。その処理が「4 回落ちて 5 回目がすぐ応答される」経路を誤って `disconnected` にすると指摘されたため削除した。A の方針（制約は保ち、遅い経路では延びる）は変えていない。数値だけが変わる。
- 元の issue と、このチケットを続ける理由は「## 起点」を参照。
- 実装の最初の版は 2026-12-02、HEAD `480a65568`（develop `7556adc12` + merge）。着手条件 D3（`1fad7f60e` が develop にある）は満たしていた。計測、テスト、検証、レビュー修正の記録は末尾の「# 実施結果 (2026-12-02)」以降。

## 起点（2026-12-06 調査）

- 元の issue: werift [#860](https://github.com/shinyoshiaki/werift-webrtc/issues/860)「[ICE] Investigate delayed connected-to-disconnected transition after media path loss」（2026-11-18 起票、2026-11-20 に COMPLETED でクローズ）。下の「## Problem」以降はその本文。
- さらに元は下流の [sidorares/react-x11-components PR #1582](https://github.com/sidorares/react-x11-components/pull/1582)（2026-11-14 マージ）。werift が経路断の後 30 s `connected` のままになるため、7 s 受信がなければ `disconnected` とする独自の判定（`QUIET_MS = 7000`）を足した。
- #860 は PR [#875](https://github.com/shinyoshiaki/werift-webrtc/pull/875)（ICE failover、2026-11-21 マージ、v0.29.0 以降）で、既定の構成（semi-aggressive / renomination、full ICE、UDP）について解決済み。クローズコメントに「regular nomination、ICE-TCP、ICE-lite はまだ対象外」とある。このチケットの残りの範囲はその対象外の 3 構成。
- 下流は `iceNomination` / `iceLite` / TCP を指定せず、`werift ^0.29.1` に依存している。そのため下流の困りごとは #875 の範囲で解消している見込み（下流で 7 s 判定を外せるかは未確認）。
- 続ける理由: 相手が ICE-lite（mediasoup や Janus などの SFU）の構成は実際に使われ、そこで 30 s `connected` のままになるのは #860 と同じ問題。ただし残りの範囲を求める issue や依頼は見つかっていない。そのため、到達不能な「RTT に上限のない 10 秒以内」は求めず、D4 の条件で閉じる。

### Earlier status (investigated 2026-11-19 against develop `e069c5c84`)

- **Fixed on review branches for the default configuration; not in develop yet.** Nothing in develop's `packages/ice/src` sets `"disconnected"`, so after a path loss the agent stays `connected` until consent expires (~30 s) and then goes straight to `failed`.
- Review branches `ticket/6b2d7627-9106-41e3-95ed-692fc4828d3f` (ICE failover) and `ticket/205c811f-cfd9-4b04-b1a0-792c9e586eb9` (ICE controller) add `updateLinkState()` in `packages/ice/src/ice.ts`. It moves the state to `disconnected` when the selected pair stops answering and back to `connected` when it recovers. `secureTransportManager.ts` gains the matching `connectionState` `disconnected` → `connected` recovery.
- **Remaining for this ticket:**
  1. `updateLinkState()` returns early unless `failoverEnabled()` is true. Regular nomination, an ICE-lite remote and an ICE-TCP selected pair still stay `connected` for ~30 s and then go to `failed`. Extend detection to these cases.
  2. Take the measurements this ticket asks for (timer values, state transition timing) on top of the merged implementation.
  3. Add the deterministic test matrix: transient loss, recovery, sustained failure, and silent but healthy receive-only streams.
- Start after 6b2d7627 / 205c811f merge into develop.

---

## Problem
Downstream react-x11-components PR #1582 reports that a werift connection can remain `connected` for roughly 30 seconds after connectivity is lost; the downstream adapter added a 7-second receive-inactivity heuristic to report `disconnected`.

## Desired investigation
- Reproduce abrupt network-path loss (without calling `close()`) against current `develop`.
- Measure ICE consent-freshness/check timers and `iceConnectionState` / `connectionState` transition timing.
- Compare expected WebRTC/browser behavior and RFC 7675 requirements; do not equate media silence with connectivity loss (a healthy receive-only/silent stream may be idle).
- If behavior is incorrect, fix transition timing or expose configurable detection while preserving protocol safety.
- Add deterministic tests for transient loss, recovery, and sustained failure.

## Scope / caveat
This is a request to verify whether a defect remains, not a confirmed regression. Review existing consent-freshness PR #649 and current `develop` before implementing a fix.

---

# 詳細化

## 判定（静的調査の結論）

**報告は develop（`b633d9438`）でも再現する見込みが高い。原因は「`disconnected` 状態が実装されていない」こと。** RFC 7675 の 30 秒失効そのものは正しく、変えない。

- ICE agent（`packages/ice/src/ice.ts`）が `setState` に渡す値は `connected` / `completed` / `failed` / `closed` だけで、**`"disconnected"` をセットするコードはどこにもない**（`grep '"disconnected"' packages/ice/src` は型定義 `iceBase.ts:343` と、`consent.ts:261` の復帰分岐 `if (state === "disconnected") setState("connected")` しか出てこない。復帰分岐は到達しないデッドコード）。
- consent 応答が途絶えても状態は `connected` のままで、最後の有効応答から `CONSENT_TIMEOUT`（30 秒）経つと直接 `failed` になる（`consent.ts` `refreshConsentExpiry`）。
- そのため `RTCIceTransport.state`、`iceConnectionState`、`connectionState` も約 30 秒 `connected` のままになる。下流が受信無通信 7 秒の独自ヒューリスティックを足したのはこのため。
- さらに webrtc 層に、`disconnected` から `connected` へ戻す経路がない（後述 §2.3）。ICE に `disconnected` を足すだけでは、`connectionState` は `disconnected` のまま戻らない。

実ソケットでの再現と計測はまだ行っていない（§4.1 で実施する）。

**追加調査（2026-11-19）**: 未マージの failover チケット `6b2d7627` が、`disconnected` への遷移と `connectionState` の復帰をすでに実装している（§2.6）。そのため、本チケットはそのマージを前提にし、判定を共通化する（§3 D1）。閾値は公開 API にしない（§3 D2）。6b2d7627 は承認済みで、残りは PR の作成とマージだけ。本チケットはそのマージを待ち、確認日を 2026-12-03 とする（§3 D3）。

## 1. 目的と背景

- **W3C webrtc-pc** `RTCIceTransportState.disconnected` の定義: 「接続が続いているかの確認が、少なくとも 1 つのコンポーネントで失敗した。`failed` より緩い判定で、不安定な網では断続的に起き、自然に解消することもある」。`connected` に戻れる過渡状態で、`failed`（ICE restart が必要）とは別物。`RTCPeerConnectionState.disconnected` は、いずれかの transport が `disconnected` で、`failed` のものがない状態。
- **RFC 7675**（ICE consent freshness）:
  - consent check は 5 秒周期（0.8〜1.2 倍でランダム化）で送る。
  - 最後の有効応答から 30 秒で consent が失効し、そのペアでのアプリケーションデータ送信をやめる。
  - RFC は `disconnected` を定義していない。早く知らせるのは API 層（W3C）の役割で、30 秒失効を短くする必要はない。
- **ブラウザ実装**（参考。§4.1 で実測して確認する）:
  - libwebrtc（Chrome）: selected connection が unwritable になると `disconnected` になる。unwritable の条件は、未応答の ping が `ice_unwritable_min_checks`（既定 5）回以上、かつ最後の応答から `ice_unwritable_timeout`（既定 5 秒）経過。弱い接続は約 900ms 間隔で ping する。経路断から数秒で `disconnected` になり、`failed` はそれよりずっと後か、consent 失効のとき。
  - Firefox（nICEr）: 5 秒周期の consent で、応答が途絶えると `disconnected`、30 秒で `failed`。
- **目的**: 経路断から数秒（ブラウザと同程度）で `disconnected` になり、復旧すれば `connected` に戻り、30 秒続けば従来どおり `failed` になること。メディアやデータの無音は判定に使わない（受信専用やミュートの健全なストリームを誤検知しないため）。判定には consent（STUN Binding）の応答だけを使う。

## 2. 現状調査（develop `b633d9438` / worktree `b694d2919`）

### 2.1 ICE 層（`packages/ice/src`）

| 箇所 | 現状 | 問題 / 備考 |
| --- | --- | --- |
| `iceBase.ts:288-325` | `CONSENT_INTERVAL = 5`（0.8〜1.2 倍）、`CONSENT_TIMEOUT = 30`、`CONSENT_FAILURES = 6`（`@deprecated`、未使用）、`CONSENT_RESPONSE_TIMEOUT = 1000ms`、`consentResponseTimeoutMs(rtt)` = max(500, 2×RTT+200ms) | PR #649（`19fa50df1`）で RFC 7675 準拠に変えた結果。**連続失敗回数は数えていない** |
| `consent.ts` `ConsentFreshness.start()` | 4〜6 秒ごとに `retransmissions: 0` の単発 request を送る（間隔は request の送信開始どうしで測る）。応答のたびに `refreshConsentExpiry()` で 30 秒タイマーを張り直す。期限切れで `fresh=false`、session を無効化して `setState("failed")` | 応答が欠けたこと（`.catch`）はログに出すだけ。**状態は変えない** |
| `consent.ts:261` | 応答受信時に `state === "disconnected"` なら `connected` に戻す | `disconnected` に入る経路がないので到達しない |
| `ice.ts:241-255` | `ConsentHost` を通して `selected` / `state` / `setState` / `remoteGeneration` などを渡す | `disconnected` を足すならこの host を使う |
| `ice.ts:1268-1280` `canSendApplicationData()` | `consent.fresh` で送信を止める（ICE-lite なら常に送れる） | `disconnected` 中も consent は有効なので送信は続けてよい（RFC 7675）。**変えない** |
| `ice.ts:1019-1034` `onDataReceived` | nominated pair の `packetsReceived` / `bytesReceived` を数えるだけ | consent の更新には使っていない（RFC 7675 どおり）。判定材料にもしない |
| `ice.ts:1043-1061` / `ice.ts:2220-2228` | ソケットが閉じたとき、または nomination を断念したときは即 `failed` | 変えない |
| ローカルが ICE-lite のとき（`consent.start()` が即 return） | consent check を送らない | 自分で途絶を検知できない（相手の check が来なくなることでしか分からない）。今回は**対象外**として明記する |
| `ice.ts:515-648` `restart` / `resetNominatedPair` | `consent.stop()` を呼び、新しい pair を選んだら `start()` | 追加するタイマーも同じ session id で無効化すること |

### 2.2 状態の伝わり方

`Connection.stateChanged` → `RTCIceTransport.setState`（`packages/webrtc/src/transport/ice.ts:230, 703`、`IceState` をそのまま `RTCIceConnectionState` として使う）→ `SecureTransportManager.updateIceConnectionState()`（`secureTransportManager.ts:705-756`）→ `iceConnectionState` / `connectionState`。

### 2.3 webrtc 層（`packages/webrtc/src/secureTransportManager.ts`）

| 箇所 | 現状 | 問題 |
| --- | --- | --- |
| `updateIceConnectionState()` L718-735 | 集約の規則は W3C どおり（failed > disconnected > new > checking > completed > connected） | 問題なし |
| 同 L742-753 | `failed` なら `connectionState = failed`。`disconnected` かつ `connectionState === "connected"` なら `disconnected` | **`disconnected` から `connected` に戻すとき `connectionState` を更新しない**。`connectionState = "connected"` にするのは `transportActivation.ts:332`（DTLS 開始時）だけ |
| `onDtlsStateChange` L692-700 | DTLS が `failed` のときだけ反映する | 変えない |

### 2.4 既存テスト

- `packages/ice/tests/ice/consent.test.ts`: fake timers と `Math.random=0.5`（間隔 5 秒固定）で、`createConsentHarness(outcomes)`（`tests/utils.ts:230-`、`ConsentMockProtocol`、`ConsentOutcome = "success" | "timeout"`）を使う。30 秒失効、期限の更新、restart や pair 切替後の古い応答などを検証している。**`disconnected` を検証するテストはない**（「1 回目の欠落後も `connected` のまま」を期待するテストが L36 にあり、仕様を変えるなら見直しが必要）。
- `packages/ice/tests/ice/consent-wire.test.ts`、`tests/coverageConsent.test.ts`: wire レベルと初期 consent。
- `packages/webrtc/tests/transport/ice.test.ts` ほか: consent に触れているが、`connectionState` の `disconnected` から `connected` への復帰は検証していない。

### 2.5 関連チケット / PR

- PR #649（`19fa50df1`）: consent freshness を RFC 7675 準拠にした（failure 回数から時間ベースの失効へ、単発 request、RTT から応答待ち時間を決める）。**この設計は壊さない。**
- 別チケット（`3328b1204`）: 高 RTT・パケットロス下で有効な consent 応答が失われ、誤って失効する問題。`disconnected` の判定が敏感すぎると、同じ条件で状態が行き来する。
- **failover チケット `6b2d7627-9106-41e3-95ed-692fc4828d3f`**（ブランチ `ticket/6b2d7627-…`。§2.6 で詳しく調べた）: ICE restart なしで退避先のペアへ移る。**`disconnected` への遷移と webrtc 層の `connectionState` の復帰を、すでにこのブランチで実装している。**
- 後続チケット `205c811f-cfd9-4b04-b1a0-792c9e586eb9`: RTT と受信状態でペアを選ぶ（libwebrtc の ICE controller 相当）。6b2d7627 の常時監視を前提にしている。

### 2.6 failover チケット（6b2d7627）の進み具合（2026-11-19 時点）

| 項目 | 状態 |
| --- | --- |
| ブランチ | `ticket/6b2d7627-9106-41e3-95ed-692fc4828d3f`。HEAD は `8424c2422`（2026-11-19 に develop `b633d9438` を取り込み済み）。develop に対して 37 commit 先行 |
| PR | 未作成（`gh pr list` で該当なし）。develop には未マージ |
| チケットの状態（`ticket get`、2026-11-19 取得） | `executionStatus: completed`、`reviewStatus: approved`（2026-11-16、gpt-6.1-terra が `1fad7f60e` を承認。concerns と improvementSuggestions は「特になし」）、`ciStatus: success`。承認後に受け入れテスト `da81cbb68`（2026-11-18、`src` は変更なし）が追加された。それ以降の commit は develop の自動取り込みだけ。**残っているのは PR の作成とマージだけ** |
| レビュー | `reviews/6b2d7627-ice-failover-without-restart.md`（第 12 回まで）。受け入れテスト（`failover-acceptance.test.ts`）、行列テスト 48 件（`failover-matrix.test.ts`）、`failover.test.ts` がある |
| 残っている未確定事項（同チケット §10） | 1. Chrome が controlled のとき、prune 済みの下位接続への退避に Chrome が追従するか（Chrome E2E 8-8）。2. `disconnected` の新設が WPT に与える影響。どちらも承認の妨げにはなっていない。2 は本チケットの `npm run wpt` でも確かめる |
| 後続 `205c811f` | `reviewStatus: approved`、`ciStatus: success`。failover の実装 commit `1fad7f60e` を含む（`da81cbb68` は含まない）。**205c811f が先にマージされても、failover の実装は develop に入る** |
| 前例 | 親チケット `05c13603` は承認の後、PR #852 で 2026-11-17 にマージされた（チケット作成は 2026-10-22） |
| 定数（`iceBase.ts`、libwebrtc と同じ名前と値。TypeDoc も生成済み） | `CONNECTION_WRITE_CONNECT_FAILURES = 5`、`CONNECTION_WRITE_CONNECT_TIMEOUT = 5000`（ms）、`WEAK_OR_STABILIZING_WRITABLE_CONNECTION_PING_INTERVAL = 900`、`WEAK_CONNECTION_RECEIVE_TIMEOUT = 2500`、`STABLE_WRITABLE_CONNECTION_PING_INTERVAL = 2500`、`MIN_PINGS_AT_WEAK_PING_INTERVAL = 3`、`DEAD_CONNECTION_RECEIVE_TIMEOUT = 30000`、`FAILOVER_CONSENT_EXPIRED_GRACE = 10000` ほか。どれも export された定数で、**`IceOptions` / `PeerConfig` の設定項目は増やしていない** |
| 書き込み不可の判定（D3） | `failover.ts` の `PairLiveness`（最終応答時刻、最終受信時刻、連続未応答数など）。未応答が 5 回以上**かつ**最後の応答から 5 秒以上で「書き込み不可」。書き込み可能の根拠は check への応答だけで、データの受信は使わない |
| consent の間隔 | `consent.ts` の `ConsentFailoverHooks`。応答を 1 回取りこぼすか 2.5 秒何も受信しないと、selected pair への check を 900 ms 間隔にする（`nextPingAt`）。書き込み不可かどうかの判定中は応答待ちを最大 5 秒まで延ばす |
| `disconnected` | `ice.ts:2703` `updateLinkState()`。selected pair が書き込み不可で、書き込み可能な退避先がなければ `disconnected`。回復したら直前の状態（`stateBeforeDisconnect`。`connected` または `completed`）に戻る。consent が失効したとき、書き込み可能な退避先があれば `FAILOVER_CONSENT_EXPIRED_GRACE` の間 `disconnected` で待ち、なければ `failed` |
| 経路断から `disconnected` までの時間 | 約 5〜10 秒（consent 間隔 5 秒のどこで切れたか ＋ 判定の 5 秒）。libwebrtc（Chrome）と同じくらい |
| webrtc 層 | `secureTransportManager.ts` `updateIceConnectionState()` に、`connectionState` を `disconnected` から `connected` に戻す処理を追加済み（ICE が `connected` / `completed`、DTLS がすべて `connected` / `closed` のとき。§2.3 の欠陥の修正） |
| **適用範囲**（`ice.ts:2601-2617` `failoverScope()` / `failoverEnabled()`） | full ICE、相手も full ICE、semi-aggressive（**既定値**）または renomination、selected pair が ICE-TCP でない。**この範囲の外では監視も `disconnected` も一切動かさない**（同チケットの F7） |

**この調査から言えること**

- 既定の構成（werift が full ICE、`iceNomination` は既定の semi-aggressive、UDP、相手はブラウザなど full ICE）では、**6b2d7627 がマージされれば下流の報告（約 30 秒 `connected` のまま）は直る見込み**。
- 6b2d7627 の適用範囲から外れる構成では、マージ後も 30 秒 `connected` のまま直接 `failed` になる。具体的には次の 3 つ。
  1. `nomination: "regular"`
  2. 相手が ICE-lite（mediasoup、Janus などの SFU がよくこれに当たる）
  3. selected pair が ICE-TCP で、FIN や RST なしに経路だけが切れた場合
- 退避先を作れないこの 3 つでも、経路断の**検知**（selected pair の書き込み不可の判定と `disconnected`）だけは、RFC 7675 の上でもプロトコルの上でも問題なく行える。

---

## 3. 決定事項

### D1. disconnected の判定は failover（6b2d7627）の仕組みを使い、本チケットで別に実装しない（未確定事項 2 の解消）

- **決定**: 6b2d7627 の `PairLiveness`、書き込み不可の判定（`CONNECTION_WRITE_CONNECT_FAILURES` かつ `CONNECTION_WRITE_CONNECT_TIMEOUT`）、weak のときの 900 ms 間隔、`updateLinkState()`、webrtc 層の `connectionState` 復帰を、そのまま使う。本チケットでは、判定のための定数、タイマー、状態遷移を新しく作らない。
- **理由**
  - 6b2d7627 はレビュー 12 回、行列テスト 48 件まで進み、develop も取り込み済み。前版の案（consent.ts に独立した `disconnectedTimeout` タイマーを置く）を develop に先に入れると、6b2d7627 のマージ時に `consent.ts` / `ice.ts` / `secureTransportManager.ts` が衝突する。しかも「`disconnected` を出す仕組み」が 2 つになる。
  - 判定が 2 つあると食い違う。selected pair の状態が `disconnected` なのに failover はまだ書き込み可能と見ている、あるいはその逆の状態が生まれる。failover は「書き込み不可」で退避するので、`disconnected` も同じ判定で出すのが一貫する（libwebrtc も `disconnected` を selected connection の書き込み可否から決める）。
  - libwebrtc の定数（5 回かつ 5 秒、900 ms）なら、経路断から `disconnected` まで約 5〜10 秒になり、ブラウザと同じくらいになる。下流のヒューリスティック（7 秒）と比べても遜色ない。
- **本チケットの範囲は次のとおり。**
  1. 6b2d7627 のマージ後の develop で、既定構成で下流の報告が直っていることを計測して確かめる（§4.1）。
  2. 6b2d7627 の適用範囲外の 3 構成（§2.6 の 1〜3）に、**判定と `disconnected` だけ**を広げる。退避先の監視と切り替えは広げない（§4.2）。
  3. 計測とテストで、一時的な断、回復、持続的な断、無音の健全な接続のそれぞれで正しく動くことを固定する（§4.4）。
- **着手の条件**: failover の実装が develop に入っていること。詳しい条件、待つ間にしてよい作業、取り下げられたときの方針は D3 で決める。前版の「consent.ts に独立したタイマーを置く案」と「`consentDisconnectedTimeout` を公開する案」は破棄する。
- 205c811f（RTT と受信状態での選択）はペアの選び方の変更で、`disconnected` の判定には関わらない。マージの順番だけ確認する（205c811f が先に入って `failover.ts` / `ice.ts` の形が変わっていたら、それに合わせる）。

### D2. 判定の閾値は公開 API にせず、export された定数にとどめる（未確定事項 1 の解消）

- **決定**: `IceOptions` / `PeerConfig` に `consentDisconnectedTimeout` のような設定項目は**追加しない**。閾値は 6b2d7627 が export している定数（`CONNECTION_WRITE_CONNECT_FAILURES` / `CONNECTION_WRITE_CONNECT_TIMEOUT` / `WEAK_OR_STABILIZING_WRITABLE_CONNECTION_PING_INTERVAL`）で固定する。30 秒の consent 失効（`CONSENT_TIMEOUT`）も従来どおり固定。
- **理由**
  - D1 で、`disconnected` は failover の「書き込み不可」と同じ判定にした。`disconnected` の閾値だけ設定できるようにすると、`disconnected` と退避（failover）の時刻がずれて D1 の一貫性が崩れる。どうしても設定可能にするなら、書き込み不可の判定（failover も含めて）全体の設定になり、本チケットの範囲を超える。
  - ブラウザの `RTCConfiguration` にも同じ設定はない。libwebrtc のネイティブ API には `ice_unwritable_timeout` / `ice_unwritable_min_checks` があるが、Web API には出ていない。既定値がブラウザと同じなら、まず固定値で足りる。
  - 下流が求めているのは「30 秒より早く知りたい」ことで、約 5〜10 秒で満たせる。設定を求める具体的な要望はまだない。
  - 公開 API は後から足せる（追加だけで互換性は壊れない）。いったん出すと、名前、単位、不正値の扱いが後で変えにくい互換性の制約になる。
- **将来の扱い**: 要望が出たら別チケットにする。そのときは libwebrtc の名前に合わせ（`iceUnwritableTimeoutMs` / `iceUnwritableMinChecks` など。単位は ms で名前に入れる）、failover と `disconnected` の両方に効く一つの設定にする。この方針をチケットに残すだけで、本チケットでは実装しない。
- **docs / changelog**: 公開 API は増えないので、TypeDoc の再生成は不要（6b2d7627 がすでに定数の docs を生成している）。ただし**挙動が変わる**ので、`changelog.md` に書く。内容は次の 2 点。
  - 適用範囲外の 3 構成でも、経路断から約 5〜10 秒で `disconnected` になる。
  - 下流の受信無通信ヒューリスティックは不要になり、無音の健全な接続を誤検知するので外すべき。

### D3. 6b2d7627 のマージを待つ。取り下げられた場合だけ方針を切り替える（着手条件の未確定事項の解消）

**マージ時期の見込み**: 近い。§2.6 のとおり、6b2d7627 は実装済み・承認済み・CI 成功で、残るのは PR の作成とマージ（利用者の操作）だけ。レビューの往復（第 5〜11 回の非承認）は終わっている。親チケット 05c13603 も、承認の後すぐ PR #852 でマージされた。日付は約束できないので、下の確認日で判断する。

**決定**: ブロックのまま待つ。独自の実装は始めない。

- 理由
  - 待つ時間は短い見込み。一方、独自に実装すると、承認済みのブランチと `consent.ts` / `ice.ts` / `secureTransportManager.ts` で必ず衝突し、6b2d7627 の承認をやり直すことになる。
  - 下流には、受信無通信のヒューリスティック（7 秒）という当面の回避策がすでにある。急ぐ理由は小さい。

**着手の条件**（どちらかを満たせばよい。着手時に確かめ、revision を記録する）

1. `git merge-base --is-ancestor 1fad7f60e develop` が真。6b2d7627 か 205c811f のどちらかで、failover の実装が develop に入っている。
2. 6b2d7627 の PR がマージ済み（`gh pr list --state merged --head ticket/6b2d7627-9106-41e3-95ed-692fc4828d3f`）。

マージされたときの実装が §2.6 の調査と違う場合（定数の名前や値、`updateLinkState()` / `failoverEnabled()` の形）は、マージされた版に合わせて §4.2 を読み替える。D1 と D2 の方針は変えない。

**待つ間にしてよい作業**（`src` は変えない。6b2d7627 / 205c811f のブランチに commit しない）

- §4.1 の 1: develop（`b633d9438` 以降）で修正前の計測をする。一時 worktree を使う（`git worktree add --detach <tmp> develop`）。
- §4.1 の 2 の下見: 6b2d7627 の HEAD を一時 worktree に置き、既定構成では約 5〜10 秒で `disconnected` になること、範囲外の 3 構成ではまだ 30 秒 `connected` のままであることを計測する。結果はこのチケットに書く。
- §4.4 の行列テストの設計（ケースの表と期待値）をチケットに書く。テストのコードはマージ後に書く。

**確認日と見直しの条件**

- **確認日 2026-12-03**（今日から 2 週間）: 6b2d7627 の状態を `ticket get` と `gh pr list` で確かめる。
  - マージ済み → 着手する。
  - 承認済みのまま PR がない → 利用者に PR の予定を聞き、待ち続けるかを決めてもらう。待つと決まったら、次の確認日をさらに 2 週間後に置く。本チケットから PR を作ったりマージしたりはしない（別チケットの成果物で、外向きの操作だから）。
- 次のどれかが起きたら、確認日を待たずに方針を見直す。
  - 6b2d7627 が取り下げられた。
  - 6b2d7627 の承認が取り消され、D3（書き込み不可の判定）や `updateLinkState()` の設計が変わった。
  - 利用者が、failover と切り離して `disconnected` を先に出すことを求めた。

**取り下げられたときの方針**（見直しの条件に当たり、利用者が切り替えを了承した場合）

- 6b2d7627 から「判定」の部分だけを develop へ移す。対象は次のとおり。
  - 定数 `CONNECTION_WRITE_CONNECT_FAILURES` / `CONNECTION_WRITE_CONNECT_TIMEOUT` / `WEAK_OR_STABILIZING_WRITABLE_CONNECTION_PING_INTERVAL` / `WEAK_CONNECTION_RECEIVE_TIMEOUT`（名前と値は同じにする）
  - selected pair の `PairLiveness` と `nextPingAt`
  - consent の `responded` / `unanswered` フック
  - 退避先のない `updateLinkState()`
  - `secureTransportManager.ts` の `connectionState` 復帰
- 退避先の監視、退避の指名、失効の猶予は移さない。
- 判定は §4.2 の `linkMonitorEnabled()` の範囲（自分が ICE-lite でない構成のすべて）に最初から適用する。後で failover をやり直すときは、この判定の上に乗せる。
- D2（公開 API にしない）はそのまま。§4.4 のテストはそのまま使う（退避に関するケースは除く）。

### D4. 「10 秒以内」は RTT 400 ms までの経路に適用する（2026-12-06、利用者の決定。選択肢 A。上限値は 8 回目のレビュー修正で 1.7 s から訂正、利用者の再確認待ち）

- **決定**: 持続的な経路断から `disconnected` までの「10 秒以内」（応答直後の断と consent 間隔の上限を含む最悪時）は、RTT 400 ms までの経路に適用する。RTT 400 ms を超える経路では 10 秒を超えてよい。その場合も、最後の有効応答から 30 s の `failed` より前に `disconnected` になり、経路断から「9.6 s + RTT」（failover の範囲内は 9.8 s + RTT）以内とする。通常の時刻での断（最悪時でない場合）は従来どおり約 5〜7 s。
- **理由**: レビューで確定した次の 3 つの制約のもとでは、RTT に上限のない 10 秒以内は実現できない。範囲外の構成では、応答直後に切れると 5 回目の check は経路断から 9.6 s − RTT に送られ（最初の check が 6 s − RTT、以後 900 ms ごと）、応答が戻り得る 2 × RTT（libwebrtc の保守的な RTT 推定）より前には数えないので、最悪値は 9.6 s + RTT になる。
  1. 健全で無音の pair の consent check は 4〜6 s 間隔（RFC 7675。範囲外の構成で間隔を縮めると consent 送信量が約 2 倍になる）。応答直後に切れると、次の check は最大 `6 s − RTT` 後まで送られない。
  2. check は送信時や、応答が戻り得る前に未応答と数えない。最初の未応答は RTT ベースの期限 `D = 2 × RTT + 200 ms`（下限 500 ms）、一度数えた後に送る check は `2 × RTT`（下限 100 ms、上限 D）。RTT が推定より上がった生きている経路や、4 回落ちて 5 回目が間に合う経路の誤検知を防ぐ（6 回目・8 回目のレビュー）。
  3. 判定は未応答 5 回かつ最後の応答から 5 s（`IceOptions.failover` の既定値。libwebrtc と同じ）。
- 元の issue #860 が求めたのは「ブラウザ程度の数秒で `disconnected`」と「無音を断と誤検知しないこと」で、RTT の上限のない 10 秒は詳細化で足した条件だった。libwebrtc も高 RTT での 10 秒を保証しない。
- **採らなかった案**: (B) 範囲外でも無音のときに check 間隔を約 2.5 s に縮める（健全な無音接続の consent 送信量が約 2 倍、それでも上限は残る）。(C) 期限前の計数を認める（RTT が上がった生きている経路の誤検知が戻る）。
- 利用者向けの説明（`packages/ice/README.md`「The selected pair's liveness」、`changelog.md`）に、この条件（最悪 9.6 s + RTT。RTT 400 ms まで 10 s 以内、1.2 s で 10.8 s、1.7 s で 11.3 s）を書いた。
- **上限値の経緯**: 利用者が A を選んだ時点の数値は「RTT 1.7 s まで」だった。これは 5 回目の check を送信時（`sendEarly`）または飛行中のまま（4 回目の計数時）に数える処理に依っており、制約 2 に反していた。8 回目のレビューで「4 回落ちて 5 回目がすぐ応答されると `disconnected` → `connected` が出る」と指摘されたので削除し、上限値を実測に合わせて直した。

---

## 4. 実装内容（6b2d7627 のマージ後に行う）

### 4.1 再現と計測

1. **修正前（develop `b633d9438` 時点。一時 worktree で行う）**: `createConsentHarness(["success", "timeout", ...])` と fake timers で、`stateChanged` の時刻を記録する。期待は「0〜30 秒 `connected`、30 秒で `failed`、`disconnected` なし」。
2. **6b2d7627 のマージ後**: 同じ手順で、既定構成では約 5〜10 秒で `disconnected` になり、回復で戻り、30 秒で `failed` になることを確かめる。適用範囲外の 3 構成では、まだ 30 秒 `connected` のままであることを確かめる（§4.2 の修正前の状態）。
3. **実ソケット（webrtc 層）**: werift どうしを loopback で接続する（DataChannel あり、メディアなし）。6b2d7627 の `createFailoverRealPair` / `cutHostPath()`（`packages/ice/tests/utils.ts`）と同じ方法で経路を遮断し、`close()` は呼ばない。`iceConnectionState`、`connectionState`、`RTCIceTransport.state`、`consentRequestsSent`、`responsesReceived` の時刻を記録する。
4. **任意（手元のみ）**: Chrome / Firefox との E2E で、経路断から `disconnected` / `failed` になるまでの時間を測り、werift と比べる。
5. 結果（revision、手順、時刻表）をこのチケットに追記する。

### 4.2 ICE 層: 判定を適用範囲外の構成にも広げる（`packages/ice/src/ice.ts` / `consent.ts` / `failover.ts`）

6b2d7627 は「判定（selected pair の状態）」と「退避（backup の監視と切り替え）」の両方を `failoverEnabled()` という一つの条件で切り替えている。本チケットではこれを 2 つの条件に分ける。

| 条件（仮称） | 範囲 | 対象の処理 |
| --- | --- | --- |
| `linkMonitorEnabled()` | 自分が ICE-lite でなく、selected pair があり、`closed` でない（nomination の方式、相手が lite か、TCP かは問わない） | selected pair の `PairLiveness` の記録。consent の `responded` / `unanswered` フック。weak のときの 900 ms 間隔（`nextPingAt`）。`onDataReceived` で最終受信時刻を更新すること（weak の判定にだけ使い、書き込み可否には使わない）。`updateLinkState()` の `disconnected` と回復 |
| `failoverEnabled()`（既存のまま） | 6b2d7627 の範囲 | 退避先の監視（`keeps()` / `refresh()` / `demote()`）。退避の指名（`evaluateFailover`）。`failoverReplaces`。consent 失効時の猶予（`expired()` → `FAILOVER_CONSENT_EXPIRED_GRACE`） |

- 適用範囲外の構成では退避先がない（`hasWritableBackup()` は常に false）。そのため状態は、書き込み不可で `disconnected`、回復で元の状態、30 秒の consent 失効で（猶予なしに）`failed` になる。
- ICE-TCP の selected pair について。接続が閉じたら即 `failed` にする既存の処理（`handleConnectionClosed` 系）はそのまま残す。判定が効くのは、FIN や RST なしに経路だけが切れた場合。
- 相手が ICE-lite の場合、controlling 側の consent check には USE-CANDIDATE が付く（`shouldNominateConsentRequest`）。weak のときは 900 ms 間隔になるので、同じ pair への USE-CANDIDATE が増えるが、問題ないことを確かめる（libwebrtc も lite の相手に同じ間隔で ping する）。
- 自分が ICE-lite の場合は consent check を送らないので対象外のまま（`disconnected` にしない）。
- 実装の形（`FailoverMonitor` から selected pair の liveness を切り出すか、`FailoverMonitor` を backup なしで動かすか）は実装時に決める。ただし、定数と判定の関数（`knownUnwritable` / `nextPingAt`）は一つだけにして、二重にしない。
- restart、`resetNominatedPair`、ロールの変更、close で liveness とタイマーが消えることは、6b2d7627 の F8 の処理に乗る。適用範囲外の構成でも消えることをテストで確かめる。

### 4.3 webrtc 層

- `connectionState` を `disconnected` から `connected` に戻す処理は 6b2d7627 で入るので、本チケットでは追加しない。適用範囲外の構成（`iceNomination: "regular"`、相手が lite）でも、`connectionState` が `connected` → `disconnected` → `connected`、または `failed` と動くことを webrtc 層のテストで確かめる。
- `PeerConfig` / `IceOptions` は変えない（D2）。

### 4.4 テスト（Arrange / Act / Assert、Act / Assert のコメントは日本語）

共通の準備は既存の `packages/ice/tests/utils.ts`（`createConsentHarness`、6b2d7627 の failover 用ヘルパー）に足す。新しい準備用ファイルは作らない。fake timers と `Math.random` のモックで決定的にする。

**行列テスト（ICE 層）**: nomination {semi-aggressive, renomination, regular} × 相手 {full, lite} × selected pair の transport {udp, tcp} × ロール {controlling, controlled} × シナリオ。

| シナリオ | 期待（範囲内の構成でも範囲外の構成でも同じ。範囲内では退避先がない場合を指す） |
| --- | --- |
| 持続的な断 | 最後の応答から 5 秒以上かつ未応答 5 回以上で `disconnected`（経路断から 10 秒以内。RTT 400 ms を超える経路では「9.6 s + RTT」以内、failover の範囲内は 9.8 s + RTT。D4）。最後の有効応答から 30 秒で `failed`。失効後はデータを送らない |
| 一時的な断（`disconnected` に入った後で回復） | 次の有効応答で元の状態（`connected` / `completed`）に戻る。30 秒の期限が張り直される |
| 短い断（判定に届かない） | `connected` のまま |
| 最悪時（応答の直後に断、consent 間隔が上限、RTT 0〜400 ms） | 経路断から 10 秒以内に `disconnected` |
| 遅い経路の最悪時（RTT 0.7 / 1.2 / 1.7 / 2 / 3 s） | `failed` より前に `disconnected`。経路断から 9.8 s + RTT 以内（D4） |
| 4 回落ちて 5 回目が応答期限内に応答される | `connected` のまま（5 回目を送信時や応答が戻り得る前に数えない） |
| 遅いが健全な経路、RTT が推定より上がった経路、高 RTT での散発的な欠落 | `connected` のまま |
| 無音の健全な接続（データもメディアも流れないが、consent の応答は返る） | `connected` のまま |
| `disconnected` 中の古い応答（restart 前 / 別 pair / 別 generation / 別 session / 別の送信元アドレス） | 回復しない |
| `disconnected` 中の restart / `resetNominatedPair` / close | タイマーと liveness が残らない。後から状態が書き換えられない |

個別のテスト:
- 自分が ICE-lite: `disconnected` にならない。
- ICE-TCP で接続が閉じる: 従来どおり即 `failed`。
- 相手が lite で controlling: weak の間の consent check の間隔と USE-CANDIDATE を確かめる。
- webrtc 層（実ソケット、`iceNomination: "regular"` と既定値）: 経路断、回復、持続的な断で、`iceConnectionState` / `connectionState` のイベントがそれぞれ 1 回ずつ出る。

6b2d7627 の既存テストで「範囲外の構成では挙動を変えない」（F7）を確かめているもの（`failover.test.ts` の regular nomination、ICE-TCP、lite のケースなど）は、本チケットで意図的に変える。テスト名とコメントに、「範囲外でも判定と `disconnected` は動き、退避は動かない」と書き直す。

## 5. 制約・注意点

- **RFC 7675 の安全性を下げない**: 30 秒の失効、応答の検証（アドレス、MESSAGE-INTEGRITY、generation、session）、失効後は送信しないこと。いずれも変えない。`disconnected` は通知用の状態で、送信の可否（`canSendApplicationData()` = `consent.fresh`）には影響しない。weak のときに check を短い間隔で送るのは RFC 7675 で禁じられておらず、libwebrtc と同じ。送信は Ta のペーシングに従う。
- **media silence ≠ connectivity loss**: RTP / RTCP / SCTP の受信は weak の判定（間隔を縮めるきっかけ）にだけ使い、書き込み可否と `disconnected` の判定には使わない。
- **10 秒の適用範囲（D4）**: 10 秒以内は RTT 400 ms まで。遅い経路で 10 秒を守るために、無音の健全な接続の check 間隔を縮めたり、送信時や応答が戻り得る前に未応答と数えたりしない。
- **誤検知とばたつき**: 「5 回かつ 5 秒」を条件にしたことで、1〜2 回の取りこぼしでは `disconnected` にならない。応答待ちを最大 5 秒まで延ばして遅い応答も数えるので（6b2d7627）、高 RTT の網でも行き来しにくい。高 RTT チケット（`3328b1204`）の条件（RTT 1 秒以上、ロス数 %）でもテストする。
- **6b2d7627 との関係**: 6b2d7627 の F7（「範囲外の構成では一切動かさない」）を、判定だけ範囲外にも広げる形で変える。退避の範囲（D1 / D4）は変えない。6b2d7627 の未マージの段階でそのブランチに手を入れない（あちらのレビューを乱さない）。
- **相手が lite の構成への影響**: SFU（mediasoup など）につなぐ構成では、weak のときに check の間隔が短くなる。`integration/werift-mediasoup-interop` の `AGENTS.md` に従って相互接続を確かめる。
- **互換性**: 範囲外の構成で 30 秒間 `connected` のままを前提にしている利用者やテストがあり得る。`grep` で確認し、`changelog.md` に挙動の変更として書く。
- **WPT**: 既定の API の改善なので `src` に入れる。baseline への影響は `npm run wpt` で確認する。
- **erasable TS**: `enum` やパラメータプロパティを使わない。
- **作業手順**: 長時間の検証の前に、revision と未コミットの差分と意図を書き残す（AGENTS.md Do 8）。修正前との比較は一時 worktree で行う（Do 7）。

## 6. 未確定事項

- ~~1. 閾値を公開 API にするか~~ → **D2 で解消**（公開しない。export された定数で固定）
- ~~2. failover の判定と共通化するか~~ → **D1 で解消**（共通化する。本チケットは 6b2d7627 のマージ後に着手し、範囲外の構成に判定だけを広げる）
- ~~前版の未確定事項（既定の閾値、時間か回数か、`disconnected` 中の check 間隔）~~ → D1 により、6b2d7627 の D3（未応答 5 回かつ最後の応答から 5 秒、weak のときは 900 ms 間隔）に従う。
- ~~3. 6b2d7627 のマージ時期の見込みと、待つか方針を見直すか~~ → **D3 で解消**。見込みは近い（承認済み、CI 成功、残りは PR の作成とマージだけ）。ブロックのまま待つ。確認日は 2026-12-03。取り下げられたら、判定の部分だけを develop へ移す。
- ~~4. 「10 秒以内」の RTT 上限~~ → **D4 で解消**（2026-12-06、利用者の決定。上限値は 8 回目のレビュー修正で RTT 400 ms に訂正、利用者の再確認待ち）
- 残る未確定事項はない。

## 7. 完了条件

- [x] 着手時点で D3 の着手条件（`1fad7f60e` が develop に含まれる、または 6b2d7627 の PR がマージ済み）を確かめ、その revision を記録している。D3 の取り下げ時の方針に切り替えた場合は、その経緯と利用者の了承をこのチケットに書いている。
- [x] §4.1 の計測結果（修正前 / 6b2d7627 マージ後 / 本チケット適用後の時刻表、可能ならブラウザとの比較）がこのチケットに書かれている。
- [x] 既定構成と範囲外の 3 構成（regular nomination、相手が ICE-lite、selected pair が ICE-TCP で経路だけ切れる）の両方で、持続的な経路断から 10 秒以内（RTT 400 ms までの経路。応答直後の断と consent 間隔の上限を含む最悪時）に `RTCIceTransport.state`、`iceConnectionState`、`connectionState` が `disconnected` になり、最後の有効な consent 応答から 30 秒で `failed` になる。
- [x] RTT 400 ms を超える経路（RTT 0.7 / 1.2 / 1.7 / 2 / 3 s で確認）でも、`failed` より前に、経路断から 9.8 s + RTT 以内に `disconnected` になる（D4）。
- [x] 4 回落ちて 5 回目が応答期限内に応答される経路は `disconnected` にならない（未応答 5 回の閾値どおり）。
- [x] 遅いが健全な経路、RTT が推定より上がった経路、高 RTT で散発的に check が落ちる経路は `connected` のまま。
- [x] 一時的な断から回復すると、ICE とピア接続の状態が元の状態（`connected` / `completed`）に戻る。
- [x] 無音の健全な接続（受信専用、メディアなし）は `connected` のまま。
- [x] 自分が ICE-lite の場合と、ICE-TCP の接続が閉じた場合は、従来どおりの挙動。
- [x] 退避の処理（backup の監視、指名、失効の猶予）は 6b2d7627 の範囲のまま。範囲外の構成で backup の check が送られていない。
- [x] 判定のための定数、タイマー、状態遷移が二重になっていない（`disconnected` を `setState` するのは `updateLinkState()` だけ）。
- [x] `IceOptions` / `PeerConfig` に設定項目が増えていない（D2）。`changelog.md` に挙動の変更（範囲外の構成でも約 5〜10 秒で `disconnected` になること、受信無通信のヒューリスティックは不要なこと）が書かれている。
- [x] §4.4 のテストが Arrange / Act / Assert 形式で、日本語のコメント付きで追加されている。6b2d7627 の F7 のテストは、意図を書いて更新されている。
- [x] 検証: `cd packages/ice && npm test && npm run type`、`cd packages/webrtc && npm test`、`npm run type`、`npm run test:small`、`npm run format`。`npm run e2e`（Firefox なら `npm run firefox:record`）。`npm run wpt`。相手が lite の構成は `integration/werift-mediasoup-interop` の手順に従う。

---

# 実施結果 (2026-12-02)

## 着手条件 (D3)

- `git merge-base --is-ancestor 1fad7f60e develop` が真（develop `7556adc12`、作業 HEAD `480a65568`）。failover の実装は develop に入っている。取り下げ時の方針への切り替えはしていない。
- マージされた版と §2.6 の調査の違い: 閾値は `IceOptions.failover` / `PeerConfig.iceFailover`（`IceFailoverOptions`）として公開済みだった（v0.29.0）。D2 の「将来の扱い」（failover と `disconnected` の両方に効く一つの設定）にすでに合っている。そのため、新しい設定項目は足さず、この既存の設定が `disconnected` にも効くことを docs に書いた。

## 実装 (§4.2 / §4.3)

- `packages/ice/src/ice.ts`: `linkMonitorEnabled()` を追加した（自分が ICE-lite でない、selected pair がある、`closed` でない）。次の 4 か所の条件を `failoverEnabled()` からこれに替えた。
  - consent の failover フックの `enabled`（weak のときの 900 ms 間隔、`responded` / `unanswered`）
  - `onDataReceived` の最終受信時刻の更新（weak の判定にだけ使う）
  - `updateLinkState()`
  - `failoverPathBroken()`（`onPathBroken` で selected pair を書き込み不可にする）
- consent 失効フック `expired()`: `failoverEnabled()` でないときは猶予なしで `failed` にする（範囲外には退避先がない）。
- `packages/ice/src/failover.ts`: `FailoverHost.monitorsSelection()` を追加した。`FailoverMonitor.selected()` は selected pair の liveness をこの条件で記録する。退避先の監視（`refresh()` / `keeps()`）は従来どおり `enabled()`（= `failoverEnabled()`）の範囲だけで動く。
- 判定の定数、タイマー、状態遷移は新しく作っていない。`setState("disconnected")` は `updateLinkState()` の中の 2 か所だけ。
- webrtc 層の `src` は変えていない（`connectionState` の復帰は 6b2d7627 で入っている）。`PeerConfig.iceFailover` の TSDoc だけ更新した。

## 計測 (§4.1)

### ICE 層（fake timers、`createLinkMonitorHarness`、退避先なし、`Math.random = 0.5`）

経路断のタイミングは 2 通りで測った。「直後」は consent 応答の直後に切った場合（最悪）、「直前」は前回の check から 4.9 s 後に切った場合。

| 構成 | 修正前（develop `7556adc12`） | 修正後 |
| --- | --- | --- |
| semi-aggressive / renomination、相手 full、UDP（failover の範囲内） | 断から 7.1 s（直後）/ 4.7 s（直前）で `disconnected`、最後の応答から 30.0 s で `failed` | 同じ |
| semi-aggressive / renomination、TCP または相手 lite | `disconnected` なし。最後の応答から 30.0 s で直接 `failed` | 7.1 s / 4.7 s で `disconnected`、30.0 s で `failed` |
| regular（相手 full / lite、UDP / TCP、controlling / controlled） | `disconnected` なし。30.0 s で直接 `failed` | 7.1 s / 4.7 s で `disconnected`、30.0 s で `failed` |

全 18 構成 × 2 タイミング = 36 ケースで、修正後は 4.7〜7.1 s で `disconnected`、最後の有効な応答から 30.0 s で `failed` になった。修正前は範囲外の 24 ケースで `disconnected` がなかった。

### webrtc 層（実ソケット、loopback、DataChannel のみ、`close()` を呼ばず STUN と datagram をすべて落とす）

`packages/webrtc/tests/transport/iceDisconnected.test.ts` と同じ手順で測った。

| 構成 | 修正前 | 修正後 |
| --- | --- | --- |
| 既定（semi-aggressive） | 断から約 6.6 s で `disconnected` | 断から約 6.6 s で `disconnected`、経路を戻して 0.4 s で `connected`。持続的な断では 29.9 s で `failed` |
| `iceNomination: "regular"` | 15 s 待っても `disconnected` にならず、断から約 30 s で直接 `failed` | 既定と同じ（約 6.6 s で `disconnected`、0.4 s で回復、29.9 s で `failed`） |

`RTCIceTransport.state`、`iceConnectionState`、`connectionState` のイベントは、同じ時刻にそれぞれ 1 回ずつ出た。ブラウザとの比較（§4.1 の 4、任意）はしていない。libwebrtc の既定値（5 回かつ 5 s）と同じ判定なので、同じくらいの時間になる見込み。

## テスト (§4.4)

- 新規: `packages/ice/tests/ice/link-monitor.test.ts`（85 件）
  - 行列: nomination {semi-aggressive, renomination, regular} × 相手 {full, lite} × transport {udp, tcp} × ロール。相手が lite のときは controlling だけなので 18 構成。シナリオは次の 4 つ。
    - 持続的な断: 10 s 以内に `disconnected`、30 s ちょうどで `failed`、その後は送信も check もしない。
    - 一時的な断: 1 s 以内に回復し、期限が張り直される。
    - 判定に届かない短い断: `connected` のまま。
    - 無音の健全な接続を 60 s: `connected` のまま。
  - 範囲外の 3 構成: `disconnected` 中の restart / `resetNominatedPair` / close で、check、タイマー、後からの状態変化が残らない。
  - 相手が lite で controlling: weak の間の check が 900 ms 間隔で、すべて USE-CANDIDATE 付き。
  - RTT 1.2 s で 2 回連続して落ちても `disconnected` にならない。
  - 自分が ICE-lite: check を送らず、`disconnected` にならない。
  - 修正前の src では、範囲外の構成の 38 件が失敗し、範囲内の 47 件は通る（一時 worktree で確認）。
- 新規: `packages/webrtc/tests/transport/iceDisconnected.test.ts`（実ソケット）。
  - 既定と regular で、一時的な断（`disconnected` → `connected` が各イベント 1 回ずつ）と持続的な断（10 s 以内に `disconnected`、25〜31 s で `failed`）を確かめる。
  - 無音の健全な接続が 12 s の間 `connected` のままであることを確かめる。
  - 修正前の src では regular の 2 件が失敗する。
- 追加（レビュー指摘 1）: `link-monitor.test.ts` に「`disconnected` 中の古い応答」を足した（63 件）。実 `StunProtocol` と実 `Transaction` を使う `createConsentNetworkHarness` で、`disconnected` の時点で飛んでいる応答（15 s 遅れ）を、別の送信元アドレス / ICE restart 前 / `resetNominatedPair` 前 / 別の selected pair / 別の remote generation / 別の consent session で届ける。nomination × 相手 × ロールの UDP 9 構成 × 6 種 + 対照 9 件。いずれも受理されず、`connected` に戻らず、`responsesReceived` も増えない（別 pair の場合は、選択の移動そのものが正当な回復になるので、どちらの pair にも数えられないことだけを見る）。対照は同じ遅延応答を現在の session のまま届けて `connected` に戻ることを確かめ、テストが空振りでないことを示す。consent.ts の generation / pair の検証を外すと 18 件が失敗することを確認した（確認後に戻した）。ICE-TCP は実 `StunProtocol` を使えないため、この行列では UDP のみ（検証は transport に依存しない `consent.ts` の共通経路）。
- 追加（レビュー指摘 2）: `iceDisconnected.test.ts` に、相手が ICE-lite（既定 / regular nomination）と ICE-TCP の selected pair を足した（実ソケット）。経路断 → `disconnected`（10 s 以内）→ 回復で `connected`（各イベント 1 回）、持続的な断で `disconnected` → `failed`（25〜31 s）。Arrange で、相手の `iceLite` と selected pair の transport を確かめる。共通の準備 `connectPeerConnectionsOverTcp` を `packages/webrtc/tests/utils.ts` に足した。
- 更新（6b2d7627 の F7）: `failover.test.ts` の「out of scope」3 件は、退避先に check を送らないことはそのままに、`disconnected` → `failed` を期待するように変えた。`failover-detection.test.ts` の regular nomination の経路消失は、`disconnected` → `connected` を期待するように変えた。テスト名とコメントに意図を書いた。
- ICE-TCP の接続が閉じたら即 `failed` になることは、既存の `tcp.test.ts`「fails the agent when the selected TCP connection is closed」で確かめている（通過）。
- 共通の準備: `packages/ice/tests/utils.ts` に `createLinkMonitorHarness` / `LINK_MONITOR_CONFIGS` を足し、`createFailoverHarness` に `iceLite` を足した。`selectDirectly` でも、選択時と同じく liveness を記録するようにした。`packages/webrtc/tests/utils.ts` に `cutNetworkPath` を足した。

## docs / changelog

- `changelog.md` に `## Unreleased` / Bug Fixes の項目を足した。範囲外の構成でも約 5〜10 s で `disconnected` になること、受信無通信のヒューリスティックは不要で無音のストリームを誤検知すること、健全な pair の check 間隔は従来の 4〜6 s のままで、weak（未応答）のときだけ 900 ms になることを書いた。バージョンの更新とタグ付けはしていない。
- `packages/ice/README.md` に「The selected pair's liveness」の節を足し、failover の節の "Not covered" と consent の節を直した。`IceFailoverOptions` / `IceOptions.failover` / `PeerConfig.iceFailover` の TSDoc も直した。
- `npm run doc` で docs を再生成した（`doc/`、`packages/ice/doc`）。

## 検証

| 検証 | 結果 |
| --- | --- |
| `cd packages/ice && npm run type` | エラーなし |
| ice のテスト | 2531 passed / 10 skipped |
| `npm run type` | エラーなし |
| webrtc のテスト | 3568 passed |
| `npm run test:small` | exit 0 |
| `npm run format` | 無関係の 2 ファイル（`packages/sctp/src/index.ts`、`polyfillDomCompile/consumer.ts`）が書き換わったので元に戻した |
| `npm run e2e`（Chrome、`ice/failover` を含む） | 77 + 31 passed |
| `cd e2e && npm run firefox:record` | 68 passed / 0 failed / 9 skipped。記録は `e2e/firefox-runs/20261202T031958Z-480a65568-dirty.json` |
| `npm run wpt` | REGRESSION 0 |
| `integration/werift-mediasoup-interop` の `npm test` | small と現行 mediasoup の interop は 20 件すべて通過。`mediasoup-legacy` の 7 件は、コンテナに pip がなく worker を作れないため失敗（`mediasoup-worker ENOENT`、環境の制約） |
| `npm run doc:check` | 再生成した docs が未コミットのため差分ありと出る（`git status --porcelain` で判定している）。コミットすれば通る |

## レビュー修正 (2 回目: 定常間隔)

- 指摘: 範囲外の構成（regular / 相手が lite / ICE-TCP）で、健全で無音の pair の consent 間隔が 4〜6 s から約 2.5 s になっていた。§4.2 / §5 の「短い間隔は weak のときだけ」に反するため、設計に合わせて直した。
- 修正: `nextPingAt` に `shortenBySilence`（既定 true）を足し、`ConsentFailoverHooks.shortenBySilence()`（= `failoverEnabled()`）で渡す。範囲外では、未応答または経路断のときだけ 900 ms、それ以外は従来のランダム化した consent 間隔（4〜6 s）。定数・タイマー・状態遷移は増やしていない。無音による前倒しは failover の範囲だけ。
- 他: `recheck()` の古いコメントを修正。check 応答（指名 check）の経路でも、selected pair なら `onLinkChanged()` を呼ぶ。
- テスト: `link-monitor.test.ts` に定常間隔の回帰（18 構成。範囲外は 4〜6 s、範囲内は 3 s 以下）を追加。旧挙動に戻すと 14 件が失敗する。ice 全体 2612 passed。`changelog.md` と `packages/ice/README.md` の「約 2.5 s」の記述を直し、docs を再生成した。

## レビュー修正 (3 回目: 最悪時の検知時間)

- 指摘: 乱数の上限付近（`Math.random()` = 0.999）で、応答直後に切れた範囲外の pair が 10.694 s（応答遅延 1.2 s では 12.694 s）で `disconnected` になる。
- 原因（実測）: 断の直後の check は通常間隔の上限（5 s × 1.2 = 6 s）まで送られない。最初の未応答は応答期限 D で確定し（RTT 未測定は 1 s、測定済みなら 500 ms 以上）、弱い間隔（900 ms）の check が続き、5 回目も自身の期限 D で確定していた。最悪値は `6 s + max(0.9 s, D) + 2.7 s + D`（D = 1 s で 10.7 s）。
- 修正（`consent.ts`。定数・タイマー・状態遷移は増やしていない）:
  1. すでに未応答がある（weak）pair の check は、応答期限を弱い間隔（900 ms）で頭打ちにする。RTT ベースの期限は「最初の取りこぼしで疑わない」ためのもので、以降の取りこぼしごとに待たせない。
  2. 直前の check がすべて期限切れで、これで必要な回数に達する check は、送信時に未応答として数える（libwebrtc は送信した ping を数える）。応答が来れば従来どおり `responded` で数え直す。
  - 結果: 最悪値は `6 s + max(0.9 s, D) + 2.7 s`（D ≤ 1 s で 9.7 s 以内）。D が 1 s を超える遅い経路では、D − 1 s だけ長くなる（RTT を無視すると遅いが健全な経路を誤検知するため）。範囲内の構成の最悪値は無音の前倒しで約 7 s のまま。（4 回目の修正で解消。下記）
- テスト: `link-monitor.test.ts` に最悪時の検証を追加（18 構成 × 乱数 {0.001, 0.999} × 応答遅延 {0, 1200 ms} = 72 件）。応答直後の切断から、式の上限（時計の刻み 300 ms を含む）以内、応答期限が 1 s 以下の構成では 10 s 以内に `disconnected` になり、最後の応答から 5 s 以上であることを確かめる。ice 全体 2684 passed。
- docs: `packages/ice/README.md` に最悪値の式を書き、`changelog.md` に反映した。完了条件の「10 秒以内」は、応答期限が 1 s 以下の経路（RTT 150 ms 以下か未測定）で成り立ち、遅い経路では D − 1 s だけ延びる、と読む。（この読み替えは撤回。4 回目で 10 秒以内を満たした）

## レビュー修正 (4 回目: 高 RTT でも 10 秒以内)

- 指摘: 応答期限 D が 1 s を超える経路（RTT 1.2 s で D = 2.6 s）では、最悪値 `6 s + max(0.9 s, D) + 2.7 s` が 10 s を超え、§4.4 / §7 の「経路断から 10 秒以内」に反する。前回提案した条件の読み替えは合意されていないため、要件は変えずに実装を直す。
- 修正（`consent.ts`。範囲外の構成だけ。定数・タイマー・状態遷移は増やしていない）:
  1. ペーシング: 最後に送った check が 900 ms たっても応答されず、その後にどの応答も来ていなければ、次の check をその 900 ms 後に送る（libwebrtc が応答待ちの ping のある connection を weak の間隔で ping するのと同じ）。応答が来れば通常の 4〜6 s 間隔に戻る。
  2. 数え方: ある check が RTT ベースの期限 D を過ぎて未応答と確定したら、それ以降に送った同じ pair の check もすべて未応答として数え、以後に送る check は送信時に数える（libwebrtc は最後の応答以降に送った ping を数える）。どれかに応答があれば `responded` で 0 に戻る。（5 回目の修正で、応答の世代と経過時間を考慮する形に変更。下記）
  - 結果: 応答直後の切断の最悪値は `6 s + max(3.6 s, D)`。RTT 1.7 s（D = 3.6 s）まで 9.6 s で 10 s 以内。
  - 誤検知の防止: 健全な経路では最初の check が D 以内に応答されるため、未応答は数えられない（RTT ベースの期限の役割はそのまま）。
  - 代償: RTT が 900 ms を超える健全な経路では、通常間隔ごとに応答が来るまで 900 ms ごとの check が `ceil(RTT / 0.9 s) − 1` 回増える。RTT 900 ms 以下の健全な経路（通常の環境）の間隔は 4〜6 s のまま変わらない。範囲内の構成は変更なし（無音の前倒しで最悪約 7 s）。
- テスト（`link-monitor.test.ts`）:
  - 最悪時: 18 構成 × 乱数 {0.001, 0.999} × 応答遅延 {0, 1200, 1500 ms} = 108 件。応答直後の切断から `disconnectedAt - cutAt <= 10_000`、最後の応答から 5 s 以上を検証する（条件付きの上限は削除）。修正前の `consent.ts` では 10 件（応答遅延 1200 / 1500 ms、乱数 0.999 の範囲外構成）が失敗する。1700 ms 以上はハーネスの接続確立が間に合わないため対象外。
  - 健全な高 RTT: 18 構成 × 応答遅延 {1200, 1500 ms} で 60 s 進め、`connected` のまま、check 間隔が 900 ms 以上、増える check の数が上の上限以内であることを検証する。
  - ice 全体: 2756 passed / 10 skipped。
- docs: `packages/ice/README.md` と `changelog.md` の最悪値・間隔の記述を直した。

## レビュー修正 (5 回目: 応答を挟んだ古い未応答の誤計数)

- 指摘: `countUnanswered` は、後続の check が応答された後に期限を迎えた古い check も未応答に数え、さらに同じ pair の pending の check を期限前でもまとめて数えていた。regular nomination・RTT 6 s で 1 番目と 8 番目だけを落とすと、生きている経路が `disconnected` → `connected` になる。
- 再現: `link-monitor.test.ts` に高 RTT の欠落行列を追加し、修正前の `consent.ts` で失敗することを確認した（下記）。単発の欠落でも、RTT 3 s では「期限切れの check の後に送った、まだ応答が戻り得ない若い check」を数えることで、応答の間隔（約 5.9 s）が 5 s を超えて誤検知していた。
- 修正（`consent.ts`。定数・タイマー・状態遷移は増やしていない）:
  1. 応答の世代: 受理した応答のうち最も新しく送った check（pair と送信時刻）を記録する。期限を迎えた check より後に送った check がすでに応答されていれば、その check は未応答に数えない（全構成に適用）。
  2. 実際の経過時間（範囲外の構成）: 最も古い未応答の check が期限 D を過ぎた後、後続の check はすぐには数えない。送信から「応答が戻り得る時間」（直近 RTT + 200 ms、RTT 未測定は 200 ms、上限はその check の D）がたってから数える。送信時の即時計数とまとめての即時計数はやめた。
  - 最悪値: 応答直後の切断では、次の check は応答された check の送信から 6 s 後（切断から 6 s − RTT）に送られるので、RTT が相殺されて 5 回目の計数は `6 s − RTT + 3.6 s + RTT + 200 ms` = 9.8 s。最初の check の D（`6 s − RTT + 2 × RTT + 200 ms`）が 9.8 s 以内に収まる RTT 3.6 s までこの上限が成り立つ（ハーネスで確かめたのは RTT 1.5 s まで）。
- テスト（`link-monitor.test.ts`、`tests/utils.ts` の `FailoverPathProtocol` に指定した request を落とす `dropRequest` を追加）:
  - 高 RTT の欠落: 18 構成 × RTT {1.5, 3, 6 s} × 欠落の並び {[0, 7], [0, 2, 7], [0, 3, 5, 9], [0, 3, 4, 9], [0, 2, 4, 6, 9]} = 270 件。RTT は応答期限に余裕をもって段階的に上げ、間の check は応答される。`disconnected` にならないことを確かめる。修正前の `consent.ts` では 70 件が失敗する。
  - 応答の世代: 18 構成、RTT 6 s で 1 回だけ落とし、100 ms ごとに未応答数を見て 0 のままであることを確かめる。1 の判定を外すと 18 件すべて失敗する。2 の経過時間の待ちを外すと行列の 56 件が失敗する。
  - 最悪時（乱数 0.999・応答遅延 1.5 s を含む 108 件）は `disconnectedAt - cutAt <= 10_000` のまま通る。
  - ice 全体: 3044 passed / 10 skipped（この節の README 等の更新前に実行）。
- docs: `packages/ice/README.md`（最悪値の導出と誤検知しない理由）と `changelog.md` を直した。

## レビュー修正 (6 回目: 推定より RTT が上がった経路での早期計数)

- 指摘: 5 回目の「後続 check を RTT + 200 ms で数える」早期計数は、その check 自身の応答期限 D より前に数える。測定 RTT 6 s（D = 12.2 s）の経路で、応答の直後に実遅延が 12.1 s へ上がり、次の check だけが失われると、生きている経路が `disconnected` → `connected` になる。
- 再現: `link-monitor.test.ts` に「推定 RTT 6 s → 実遅延 {9, 12.1 s}、応答直後の次の check だけを落とす」行列（18 構成 × 2 = 36 件）を追加した。5 回目の `consent.ts` と 4 回目（コミット済み）の `consent.ts` では、どちらも 32 件が失敗する。
- 修正（`consent.ts`。定数・タイマー・状態遷移は増やしていない）:
  1. 5 回目のまとめての早期計数（`expedite` / `earlyMs`）をやめた。各 check は、送信時に決まる自身の期限でだけ未応答に数える。
  2. すでに未応答がある pair に送る check の期限（4 回目の 900 ms 上限）を `max(900 ms, 直近 RTT + 200 ms)`（上限は D）にした。応答が戻り得る前に数えないため。900 ms 固定のままだと、RTT 1.5 s の ICE-TCP の健全な経路で「数える → 応答で 0 に戻る」を繰り返し、weak の間隔が続いていた（健全な高 RTT のテスト 18 件が失敗）。
  3. 5 回目の応答の世代（後に送った check が応答済みなら、期限を迎えた古い check は数えない）と、範囲外の構成の応答待ちペーシング（900 ms）はそのまま。5 回目を完成させる最後の check を送信時に数える規則（3 回目から）もそのまま。
- 最悪時の検知時間（偽タイマーの行列、応答直後の切断、乱数 {0.001, 0.999}）: RTT 150 ms 未満で最大 9.6 s、RTT 1.2 s で 9.3 s、RTT 1.5 s で 9.9 s。すべて 10 s 以内。
  - **制約**: 各 check を自身の期限前に数えないため、RTT が約 1.5 s を超えると 10 s を超える（計算上 RTT 1.7 s で約 10.6 s）。4 回目の「RTT 1.7 s まで」、5 回目の「RTT 3.6 s まで」の記述は、それぞれ早期計数に依っていたので撤回する。10 秒以内の完了条件は RTT 1.5 s まで（ハーネスで接続できる上限でもある）で確かめた。（7 回目で RTT 1.7 s まで広げた。下記）
- テスト（`link-monitor.test.ts`）: 上記の 36 件を追加。5 回目の欠落行列（270 件）、応答の世代（18 件）、健全な高 RTT（36 件）、最悪時（108 件）を含めて 634 件すべて通過。README・changelog・テストのコメントの最悪値を直した。

## レビュー修正 (7 回目: RTT 1.7 s の境界)

- 指摘: 6 回目の修正で 10 秒以内が RTT 1.5 s までに狭まった（RTT 1.7 s で 10,594 ms）。§4.4 / §7 は RTT の上限なしで 10 秒以内。
- 修正（`consent.ts`。定数・タイマー・状態遷移は増やしていない）: 未応答の計数で 4 回目に達したとき、5 回目を完成させる check として、送信中の最も新しい check をその場で数える。3 回目からの「5 回目を完成させる check は送信時に数える」規則を、次の送信を待たずに飛行中の check にも当てはめたもの。ほかの check は 6 回目どおり、自身の期限でだけ数える。応答があれば `responded` で 0 に戻る。6 回目の「推定より RTT が上がった経路」の 36 件は引き続き通過（4 回に届かないため、この規則は働かない）。
- 最悪時（偽タイマー、応答直後の切断、乱数 {0.001, 0.999}、18 構成）の実測: RTT 150 ms 未満 9.6 s、1.2 s 9.2 s、1.5 s 9.8 s、**1.7 s 9.8 s**（10 s 以内）。1.8〜2 s は 10.7 s、2.5 s は 11.4 s、3 s は 12.5 s で 10 s を超える。
- テスト: 最悪時の行列に RTT 1.7 s を追加（ハーネスは 1.5 s までしか接続できないので、接続後に応答遅延を上げて推定を追いつかせる）。18 構成 × 乱数 2 × 応答遅延 {0, 1.2, 1.5, 1.7 s} = 144 件で `disconnectedAt - cutAt <= 10_000`。

## 決定: 10 秒条件の RTT 上限（2026-12-06、D4）

- 7 回目のレビュー修正までの実装で、RTT 1.7 s まで最悪 9.8 s、RTT 1.8 s 以上では 10 s を超える（1.8〜2 s で 10.7 s、3 s で 12.5 s）。制約と選択肢は §3 D4 に移した。
- 利用者が (A)「RTT 1.7 s まで 10 秒以内。それより遅い経路では延びる」を選んだ。§4.4 の期待表、§5、§6、§7 をこれに合わせて書き直した。実装（`packages/ice/src`）は変えていない。（上限値は 8 回目のレビュー修正で RTT 400 ms に訂正。下記）

## 追加対応 (2026-12-06: D4 の境界のテスト)

- `packages/ice/tests/ice/link-monitor.test.ts` に「slow path」の行列を足した: 18 構成 × 乱数 {0.001, 0.999} × RTT {2 s, 3 s} = 72 件。RTT 1.5 s で接続した後に応答遅延を上げ、推定 RTT が追いついたことを確かめてから、応答直後に経路を切る。`failed` より前に `disconnected` になり、最後の応答から 5 s 以上、経路断から `6200 + RTT + 3600 + 300`（時計の刻み）ms 以内であることを検証する。72 件すべて通過。
- 既存の最悪時の行列（RTT 0 / 1.2 / 1.5 / 1.7 s で `disconnectedAt - cutAt <= 10_000`、144 件）はそのまま。（8 回目のレビュー修正で両方の行列を組み替えた。下記）
- `packages/ice/README.md` と `changelog.md` はすでに D4 と同じ内容（RTT 1.7 s まで 9.8 s 以内、それより遅い経路では延びる）を書いているので変えていない。

## レビュー修正 (8 回目: 5 回目の check の早期計数)

- 指摘: `sendEarly()` は、未応答が 4 回あると 5 回目の check を送信時に未応答と数えていた。4 回目の計数時に飛行中の最新の check を数える処理も、期限前に同じ判定を起こし得た。regular nomination・既定閾値で 4 回だけ落とし、5 回目以降がすぐ応答されると `disconnected` → `connected` が出る。未応答 5 回の閾値（`IceFailoverOptions.unwritableMinChecks`）と D4 の制約 2 に反する。
- 修正（`packages/ice/src/consent.ts`）:
  1. `sendEarly()` と、4 回目の計数時に飛行中の check を数える処理を削除した。どちらも 3 回目・7 回目のレビュー修正でこのブランチが足したもので、develop にはない（failover の範囲内にも効いていたので、範囲内でも誤検知が起きていた）。check は自身の期限でだけ数える。
  2. 一度数えた後に送る check の期限を `min(D, max(900 ms, RTT + 200 ms))` から `min(D, max(100 ms, 2 × RTT))` に変えた。libwebrtc の保守的な RTT 推定（`ConservativeRTTEstimate`）と同じ。応答が戻り得る時間（RTT）より後で、RTT 200 ms 以上では従来より遅く数える。RTT が分からない間は D のまま。最初に数える check と、その前に送った check は従来どおり D。
- 結果（偽タイマー、応答直後の断、乱数 {0.001, 0.999}、18 構成）: 最悪値は 9.6 s + RTT。RTT 0 / 150 / 400 ms で 10 s 以内、500 ms で 10.1 s、900 ms で 10.5 s、1.2 s で 10.8 s、1.7 s で 11.3 s。failover の範囲内は 3 s で 13.1 s（9.8 s + RTT 以内）。「10 秒以内」が成り立つ RTT の上限は 1.7 s から 400 ms に下がった（D4 を訂正。利用者の再確認待ち）。
- 類似箇所の点検: 「送信時や期限前に数える」処理は consent.ts の 2 か所だけだった。残る短い期限は、上の 2 の「一度数えた後」の check（応答が戻り得る 2 × RTT より後）だけ。`failoverPathBroken()`（OS や TURN が経路の消失を伝えたとき）は実際の失敗の通知なので変えていない。退避先の監視（failover.ts）は develop のままで、このブランチは変えていない。
- テスト（`link-monitor.test.ts`）:
  - 新規「four lost checks, the fifth answered in time」: 18 構成 × 応答遅延 {0, 300, 1200 ms} = 54 件。乱数 0.999、応答直後から 4 回だけ落とし、5 回目は最後の応答から 5 s 以上たって送られ応答される。100 ms ごとに未応答数を見て、1 以上 5 未満であり、状態変化がないことを確かめる。コミット済み（`0cf12e3d8`）の consent.ts では 54 件すべて失敗する。
  - 最悪時の行列: 応答遅延を {0, 150, 400 ms} にした（108 件、`disconnectedAt - cutAt <= 10_000`）。
  - 遅い経路の行列: 応答遅延を {0.7, 1.2, 1.7, 2, 3 s} にし、上限を `9800 + RTT + 300`（時計の刻み）ms にした（180 件）。
  - ice 全体: 3314 passed / 10 skipped。`packages/ice` の `npm run type` はエラーなし。
- docs: `packages/ice/README.md` の最悪値の説明と `changelog.md` を直した。consent.ts のコメントも直した。

## 受け入れテスト (2026-12-07)

### 目的（Before → After）

- regular nomination / 相手が ICE-lite / selected pair が ICE-TCP の構成で、`close()` なしに経路が切れると、`iceConnectionState` / `connectionState` は 30 s `connected` のままではなく 10 s 以内に `disconnected` になり、経路が戻ると `failed` を経ずに `connected` へ戻ってデータが届く（§7、D4。実ソケットの loopback は RTT 400 ms 以下）。
- データもメディアも流れない健全な接続は、下流の受信無通信の判定（7 s）より長く何も送らなくても `connected` のまま（§1、§7）。

### ファイルと実行

- `packages/webrtc/tests/transport/disconnected-acceptance.test.ts`（4 件、118 行）。共通の準備 `createPathLossPeers`（実ソケットの 2 台を接続し、caller の状態イベントを記録し、`network.path.cut` で両者の STUN とデータをすべて落とす）を `packages/webrtc/tests/utils.ts` に移し、`iceDisconnected.test.ts` もそれを使うようにした。
- `cd packages/webrtc && npx vitest run tests/transport/disconnected-acceptance.test.ts`: 約 15 s（4 件を並行実行。検知に実時間で約 6〜7 s、無音の確認に 12 s かかる）。10 回続けて実行し、すべて通過。
- 持続的な断の 30 s 後の `failed` と最悪時の検知時間（D4）は、時間がかかるので受け入れテストには入れず、`iceDisconnected.test.ts` と `link-monitor.test.ts` に任せる。

### 検出力（1 か所ずつ壊して実行し、元に戻した。`src` に差分が残らないことを `git status` で確認）

| 壊した箇所（`packages/ice/src/ice.ts`） | 結果 |
| --- | --- |
| `linkMonitorEnabled()` を `failoverEnabled()` に戻す（監視の範囲を develop に戻す） | 経路断の 3 件が失敗、無音の 1 件は通過 |
| `updateLinkState()` で `disconnected` から元の状態へ戻す処理を外す | 経路断の 3 件が失敗（回復しない） |
| アプリケーションデータが 7 s 届かなければ書き込み不可とみなす（受信無通信の判定を足す） | 4 件すべて失敗（無音の 1 件を含む） |
| 修正前のリビジョン（develop `0af7c057f`、一時 worktree。テストと `tests/utils.ts` だけを持ち込む） | 経路断の 3 件が `expected 'connected' to be 'disconnected'` で失敗、無音の 1 件は通過 |

### 判断

- 受け入れテストは期待どおり通り、実装の問題は見つからなかった。`src` は変えていない。
- 期待の文は仕様（W3C の `disconnected` の定義、RFC 7675 の 30 s 失効）と矛盾しない。regular nomination でも選択は置き換えず、状態の通知だけを確かめる。

### 検証

- `packages/webrtc/tests/transport/`: 16 ファイル、448 passed / 2 skipped。
- `npm run type`: エラーなし。`npm run format` が無関係の `packages/sctp/src/index.ts` を書き換えたので元に戻した。
- レビュー文書 `reviews/6bbd76d2-ice-disconnected-all-modes.md` の概要の直後に、受け入れテストの案内を足した（`review-document validate` で ok）。


## コードコメントのテストへの置き換え (2026-12-07)

- このタスクで足したコメント（`//`、`/** */`、src とテスト補助）を、テスト名へのリンク（`Test: tests/... "<テスト名>"`）と 1 行の要約に置き換えた。src で足したコメント行は 92 → 30 行、テストの Arrange / Act / Assert 以外のコメント行は 107 → 10 行。
- テストがなかった主張には、テストを足すか、該当コードを消した。
  - 指名 check などの応答で selected pair の `disconnected` がすぐ戻る（`ice.ts` の `onLinkChanged()`）: `link-monitor.test.ts` に 3 件を追加。呼び出しを外すと 3 件とも失敗する。
  - `IceOptions.failover` の閾値が範囲外でも `disconnected` を決める（公開 API の docs）: `link-monitor.test.ts` に 3 件を追加。閾値を既定に戻すと 3 件とも失敗する（8.7 s）。`createLinkMonitorHarness` に `failover` を渡せるようにした。
  - 送信直後の `nextConsentAt` の再計算、consent 失効時の `!failoverEnabled()` の判定、範囲外での `failoverDataReceived`: 外してもどのテストも落ちず、それぞれループ先頭の再計算、範囲外では退避先の記録がないこと（`refresh()` が `halt()` する）、範囲外では受信時刻を使わないことで同じ動作になるため、コードとコメントを削除した（最後の 1 つは develop の条件に戻した）。
- `IceFailoverOptions` の docs にあった「`receivingTimeout` も `disconnected` を決める」は、2 回目のレビュー修正以降は範囲外で成り立たないので外した。
- `packages/webrtc/tests/sourceTestLinks.test.ts` の対象に `packages/ice` を加え、ice の src のリンク 49 件も実在するテスト名を指すことを検査するようにした（タイトルを壊すと失敗することを確認）。
- 検証: ice のテスト 3328 passed / 10 skipped、`packages/webrtc/tests/transport/` と `sourceTestLinks.test.ts` 451 passed、`npm run type` エラーなし、`npm run test:types --workspace import-test` 成功、`npm run doc` で docs を再生成（公開 docs にテストへのリンクが混ざらないことを確認）。
