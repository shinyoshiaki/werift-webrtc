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

実ソケットでの再現と計測はまだ行っていない（§3.1 で実施する）。

## 1. 目的と背景

- **W3C webrtc-pc** `RTCIceTransportState.disconnected` の定義: 「接続が続いているかの確認が、少なくとも 1 つのコンポーネントで失敗した。`failed` より緩い判定で、不安定な網では断続的に起き、自然に解消することもある」。`connected` に戻れる過渡状態で、`failed`（ICE restart が必要）とは別物。`RTCPeerConnectionState.disconnected` は、いずれかの transport が `disconnected` で、`failed` のものがない状態。
- **RFC 7675**（ICE consent freshness）:
  - consent check は 5 秒周期（0.8〜1.2 倍でランダム化）で送る。
  - 最後の有効応答から 30 秒で consent が失効し、そのペアでのアプリケーションデータ送信をやめる。
  - RFC は `disconnected` を定義していない。早く知らせるのは API 層（W3C）の役割で、30 秒失効を短くする必要はない。
- **ブラウザ実装**（参考。§3.1 で実測して確認する）:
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
- 別チケット（`3328b1204`）: 高 RTT・パケットロス下で有効な consent 応答が失われ、誤って失効する問題。`disconnected` の閾値を短くすると、同じ条件で状態が `disconnected` と `connected` を行き来しやすくなる。閾値を決めるときに一緒に考える。
- 別チケット（`a1e89331f` 系）: ICE の経路切替（failover）。libwebrtc を参考に「書き込み不可」の判定を設計している。**判定の基準と定数が二重にならないよう、そちらの進み具合を確認すること。**

## 3. 実装内容

### 3.1 再現と計測（修正前に必ず行う）

1. **決定的な再現（ICE 単体）**: `createConsentHarness(["success", "timeout", "timeout", ...])` で、fake timers を進めながら `stateChanged` の時刻を記録する。期待される結果は「0〜30 秒 `connected`、30 秒で `failed`、`disconnected` なし」。
2. **実ソケットでの再現（webrtc 層）**: werift どうしを loopback で接続（DataChannel あり、メディアなし）し、途中で片側の送信と受信を捨てる（`protocol.sendData` / `sendStun` を包む、または UDP 中継で遮断する。`close()` は呼ばない）。`iceConnectionState`、`connectionState`、`RTCIceTransport.state`、`consentRequestsSent`、`responsesReceived` の時刻を記録する。
3. **比較（任意、手元のみ）**: Chrome / Firefox と werift を E2E で接続し、ブラウザ側で経路断から `disconnected` / `failed` になるまでの時間を測る。結果をチケットに追記し、§3.2 の既定値の根拠にする。
4. 計測結果（revision、手順、時刻表）をこのチケットに追記する。

### 3.2 ICE 層: `disconnected` 状態を追加する（`consent.ts`）

- **判定**: 「最後の有効な consent 応答から `disconnectedTimeout` 経過」で `connected` / `completed` から `disconnected` にする。consent の失効（30 秒、`fresh`）とは別のタイマーで、`refreshConsentExpiry()` と同じ場所で張り直す。
  - 時間ベースにするのは PR #649 の方針（回数ではなく時間で失効）に合わせるため。
  - メディアや DataChannel の受信、相手からの Binding request は**判定に使わない**（RFC 7675 の consent の意味を保つ。受信専用やミュートでも誤検知しない）。
- **復帰**: `disconnected` 中に有効な応答（今の pair、generation、session、パスワードに一致するもの。既存の受理条件をそのまま使う）が来たら、元の状態（`connected` または `completed`）に戻す。`consent.ts:261` の分岐を完成させる。戻り先を `connected` に固定するか、直前の状態を覚えておくかを決める（`completed` を使う経路の有無を確認する）。
- **失効**: 30 秒で `failed` になる既存の動作は変えない。`disconnected` を経由しても `failed` になる時刻は同じ。
- **`disconnected` 中の check 間隔（任意。§5 で決める）**: 復旧を早く検知するため、`disconnected` の間だけ check を短い間隔（例: 1 秒）で送る。libwebrtc 相当の動作。RFC 8445 の Ta ペーシングと RFC 7675 §5.1 の送信レート規定を原文で確認してから決める。入れない場合、復帰の検知は最大で約 6 秒遅れる。
- **後始末**: `stop()`、restart、`resetNominatedPair`、close、失効の各経路で、追加したタイマーを `sessionId` で確実に無効化する（ずれると古い session が `disconnected` や `connected` を誤って設定する）。`failed` や `closed` 中は何もしない。
- **送信の扱い**: `canSendApplicationData()` は `consent.fresh` のまま。`disconnected` 中もデータを送る（RFC 7675 では consent が有効な間は送ってよい）。

### 3.3 設定を公開するか

- `IceOptions` に、例えば `consentDisconnectedTimeout?: number`（秒、または ms。既存の `stunGatherTimeout` は秒、`nominationDelayMs` は ms。単位を名前に入れる）を足す。`PeerConfig` に werift 拡張 `iceConsentDisconnectedTimeout`（仮）を足し、`secureTransportManager.ts:225-240` で受け渡す。
- 不正な値（負、非有限）は既定値に戻す（`nominationDelayMs` の規則と同じ）。値は `CONSENT_TIMEOUT` より小さくする（大きければ `disconnected` を経ずに `failed`）。
- **30 秒の失効（`CONSENT_TIMEOUT`）は設定できるようにしない**（安全側に倒す。必要なら別チケット）。
- 公開 API を変えたら `npm run doc`、README、`changelog.md` を更新する（AGENTS.md Do 4 / 10）。

### 3.4 webrtc 層: `connectionState` を `disconnected` から戻す（`secureTransportManager.ts`）

- `updateIceConnectionState()` で `newState` が `connected` または `completed` に戻り、`connectionState === "disconnected"` で、DTLS がすべて `connected` なら、`connectionState = "connected"` にする（W3C の `RTCPeerConnectionState` の集約規則を見て、ICE と DTLS の両方で判断する）。
- `disconnected` から `failed` になる経路（30 秒の失効）は既存の L746-747 でそのまま扱える。
- `closed` を優先する規則と、`connectEpoch`（`transportActivation.ts`）とぶつからないか確認する。

### 3.5 テスト（Arrange / Act / Assert、Act / Assert のコメントは日本語）

共通の準備は既存の `packages/ice/tests/utils.ts`（`createConsentHarness`）と webrtc 側の既存 harness に足す。新しくばらばらに書かない。

| # | 層 | シナリオ | 期待 |
| --- | --- | --- | --- |
| 1 | ice | 応答が途絶え続ける（sustained） | `disconnectedTimeout` で `disconnected`、最後の有効応答から 30 秒で `failed`、`fresh=false` で送信停止 |
| 2 | ice | 一時的な欠落の後に復帰（transient） | `disconnected` から、次の有効応答で `connected` に戻る。30 秒の期限が張り直される |
| 3 | ice | 1 回だけ欠落（閾値未満） | `connected` のまま（既存 L36 のテストと整合させる） |
| 4 | ice | `disconnected` 中の古い応答（restart 前 / 別 pair / 別 generation / 別 session / 別の送信元アドレス） | 復帰しない（既存の受理条件と同じ） |
| 5 | ice | `disconnected` 中に restart / `resetNominatedPair` / close | タイマーが残らず、後から状態が書き換えられない（`closed` のまま、新しい session に影響しない） |
| 6 | ice | ローカル ICE-lite | `disconnected` にならない（対象外の動作を固定する） |
| 7 | ice | 設定値（既定、指定、不正値、`CONSENT_TIMEOUT` 以上） | 仕様どおり |
| 8 | ice | `disconnected` 中に check の間隔を短くする場合 | 間隔が仕様どおりで、復帰したら通常の 4〜6 秒に戻る |
| 9 | webrtc | 経路断、復旧、持続的な断 | `iceConnectionState` / `connectionState` が `connected` → `disconnected` → `connected`、または → `failed`。イベントが各 1 回ずつ |
| 10 | webrtc | メディアを流さない（受信専用 / 無音）で consent は正常 | `connected` のまま（無音を断と見なさない） |

ICE のテストは fake timers と `Math.random` のモックで決定的にする。webrtc の実ソケットテストは、閾値を設定で短くして所要時間を抑える。

## 4. 制約・注意点

- **RFC 7675 の安全性を下げない**: 30 秒の失効、単発 request、応答の検証（アドレス、MESSAGE-INTEGRITY、generation、session）、失効後は送信しないこと。いずれも変えない。`disconnected` は通知用の状態で、送信の可否には影響しない。
- **誤検知とばたつき**: 4〜6 秒周期・単発・応答待ち 1 秒という条件では、1 回の欠落はふつうに起きる。閾値を check 1 回分（約 5 秒）にすると、パケットロスのある網で `disconnected` と `connected` を行き来する。W3C は断続的な `disconnected` を許しているが、既定値は「2 回連続の欠落程度」を目安にし、§3.1 の計測と高 RTT チケットの事情を踏まえて決める。
- **media silence ≠ connectivity loss**: 判定に RTP / RTCP / SCTP の受信を使わない。
- **ICE-lite**: ローカルが lite のときは consent check を送らないので、対象外。相手が lite の場合は、こちらが full agent として check を送るので対象。
- **TCP / TURN**: `StunOverTurnProtocol` / `TcpActiveProtocol` 経由の consent でも同じに動くこと（consent-wire のテストで確認）。TCP が切れたときの即 `failed`（`ice.ts:1043-`）は残す。
- **既存の挙動との互換**: 今は 30 秒間 `connected` を期待している利用者やテストがいる可能性がある（webrtc、WPT、negotiation の regression、e2e）。`grep` で確認し、changelog に挙動の変更として書く。
- **WPT**: upstream WPT だけに必要な厳密な挙動は `tools/wpt-runner/*` に置く（AGENTS.md Do 5）。今回は既定の API の改善なので `src` に入れるが、baseline の変化は `npm run wpt` で確認する。
- **erasable TS**: `enum` やパラメータプロパティを使わない。
- **作業手順**: 長時間の検証の前に、revision と未コミットの差分と意図を書き残す（AGENTS.md Do 8）。他の revision との比較は一時的な worktree で行う（Do 7）。

## 5. 未確定事項（実装前に決める）

1. `disconnectedTimeout` の既定値（案: 約 10 秒 ≒ 2 回連続の欠落 / libwebrtc 相当の 5 秒前後 / 下流の 7 秒）。§3.1 の計測とブラウザとの比較で決める。
2. 判定を時間ベース（推奨、PR #649 と同じ）にするか、連続失敗回数にするか、両方の AND にするか（libwebrtc は「5 回かつ 5 秒」）。
3. `disconnected` 中に check の間隔を短くするか、するならどの間隔か（RFC 7675 §5.1 / RFC 8445 のレート規定を確認する）。
4. 設定を公開 API（`IceOptions` / `PeerConfig`）にするか、内部定数にとどめるか。公開するなら名前と単位。
5. failover チケット（`a1e89331f` 系）の「書き込み不可」判定と共通化するか。

## 6. 完了条件

- [ ] §3.1 の再現と計測の結果（revision、手順、修正前と修正後の時刻表、可能ならブラウザとの比較）がこのチケットに書かれている。
- [ ] 持続的な経路断で、`RTCIceTransport.state`、`iceConnectionState`、`connectionState` が既定の閾値（§5-1 で決めた値）で `disconnected` になり、最後の有効な consent 応答から 30 秒で `failed` になる。
- [ ] 一時的な断から復旧すると、ICE とピア接続の状態が `connected`（または `completed`）に戻る。webrtc 層の `connectionState` の復帰経路も直っている。
- [ ] メディアを流さない健全な接続（受信専用 / 無音）は `connected` のまま。
- [ ] restart、pair の切替、close、失効、ICE-lite、古い応答では、状態が誤って変わらず、タイマーも残らない。
- [ ] 30 秒の失効、単発 request、応答の検証、失効後に送信しないこと（RFC 7675）が変わっていない。既存の consent テストが通る（仕様を変えた L36 などは意図を書いて直す）。
- [ ] §3.5 のテストが Arrange / Act / Assert 形式で、日本語のコメント付きで追加されている。
- [ ] 設定を公開した場合は、型、`PeerConfig` からの受け渡し、TypeDoc（`npm run doc`）、README、`changelog.md` が更新されている。
- [ ] 検証: `cd packages/ice && npm test && npm run type`、`cd packages/webrtc && npm test`、`npm run type`、`npm run test:small`、`npm run format`。状態遷移の変化がブラウザとの相互接続に影響するので `npm run e2e`（Firefox なら `npm run firefox:record`）、WPT の baseline への影響を `npm run wpt` で確認する。
