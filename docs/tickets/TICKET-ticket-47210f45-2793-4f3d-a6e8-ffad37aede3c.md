# [WebRTC API] リモート起点DataChannelのdatachannelイベント通知時にreadyStateをopenにする

対象リビジョン: develop `a0573c733`（v0.29.5 + Unreleased）。行番号はこの時点のもの。
「実測」は Node.js 24.18 / Linux、ローカル UDP、両端 werift での結果。修正案の検証は `/tmp` の使い捨てコピーで行い、リポジトリのコードは変更していない（コピーは削除済み）。

## 1. 目的と背景

### 目的

相手が作った in-band DataChannel を `datachannel` で通知する時点で、`channel.readyState` を `"open"` にする。`if (channel.readyState === "open") channel.send(...)` と書いたブラウザ向けのコードが、werift でもハンドラー内から送信できるようにする。

### 仕様

W3C webrtc-pc（editor's draft。リポジトリ内の写しは `docs/w3c/webrtc-pc.html`）:

- §6.2.3 Announcing a data channel instance: `[[IsClosed]]` なら中止 → channel を生成 → `[[ReadyState]]` を `"open"` にする（"but do not fire the open event, yet"）→ `datachannel` を発火 → announce the data channel as open。注記に、`open` より前にハンドラー内で送信を始められるようにするため、とある。
- §6.2.2 Announcing a data channel as open: 別タスクで、`[[IsClosed]]` または `closing` / `closed` なら中止し、そうでなければ `open` を発火する。

### 現状

- `packages/webrtc/src/transport/sctp.ts` L817–837: channel 生成（`connecting`）→ 登録 → `sendDataChannelAck()` → `onDataChannel` 通知 → `connecting` のままなら `setReadyStateFromRemote()`。状態変更が通知の後にある。
- `packages/webrtc/src/dataChannel.ts` L299–333: `setReadyStateFromRemote()` は、`readyState` の変更、`stateChange` / `stateChanged` の発火、`open` の `setImmediate` 予約をまとめて行う。このため、状態だけを先に変えられない。

### 経緯

下流 [Pocketwright fffcc885](https://github.com/jeremychan/pocketwright/commit/fffcc8850cee02181ac932fb131f74c82accae09)（werift 0.29.4）の回避策がきっかけ。

- 画面が黒くなる事象そのものは再現できていない。
- 関連する「`datachannel` を await した後の `open` の取りこぼし」は #975（v0.29.5）で修正済み。
- 本件はその調査で見つかった別の互換性差分。0.29.4 / 0.29.5 / develop のいずれも、ハンドラー内は `connecting` だった（起票時の実測）。

## 2. 実装する変更

### 2.1 変更後の順序（リモート起点の `DATA_CHANNEL_OPEN` 受信時）

1. channel を生成し、`isCreatedByRemote` を立てて `dataChannels` に登録する（変更なし）
2. DCEP ACK をキューに積む（変更なし。必ず通知より前）
3. **`readyState` を `"open"` にする。このとき `stateChange` / `stateChanged` / `open` は発火しない**
4. `onDataChannel` → `ondatachannel` → `"datachannel"` リスナーを通知する（例外の隔離は変更なし）
5. transport が停止しておらず、channel がまだ `open` なら、`stateChange("open")` → `stateChanged("open")` を同期で発火する
6. `open` を `setImmediate` で予約する。先にメッセージが届いた場合は `flushQueuedOpenEvent()` で `open` を先に出す（#975 の動作を維持）

### 2.2 決定事項

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| `stateChange` / `stateChanged`（werift 独自） | `"open"` を**通知の後**に発火する（現状の位置を維持） | 通知の前に出すと、ハンドラー内で `channel.stateChanged.subscribe(...)` する既存コードが `"open"` を受け取れなくなる（例: `examples/datachannel/answer.ts`、`examples/close/dc/closed.ts`）。試作で取りこぼしを確認した。**しかもこの誤りは、関連する既存テスト 594 件では検出されなかった**ため、専用テストが必要 |
| ハンドラー内で `close()` した場合 | `stateChange("open")` も `open` も出さない | 現状と同じ。仕様 §6.2.2 とも一致 |
| ハンドラー内で `pc.close()` した場合 | `stateChange("open")` / `stateChanged("open")` も出さない | 現状は `pc.close()` の後に `"open"` が出る（実測）。仕様は `[[IsClosed]]` で中止する。小さな挙動変更として changelog に書く |
| 互換オプション | 追加しない。既定と `compatibility: "standard"` で同じ動作にする | 現状の実測でも両者に差がない |
| `RTCDataChannelEvent` クラスの追加 | 本件に含める（レビュー中の指示で変更） | WPT の残り 1 件（`event instanceof RTCDataChannelEvent`）を PASS させる |

### 2.3 変更するファイル

| ファイル | 内容 |
| --- | --- |
| `packages/webrtc/src/dataChannel.ts` | `setReadyStateFromRemote()`（`@internal`、呼び出しは `sctp.ts` の 1 か所だけ）を「状態だけを `open` にする」処理と「`open` を告知する」処理に分ける |
| `packages/webrtc/src/transport/sctp.ts` | L826–836 を 2.1 の順序にする |
| `packages/webrtc/tests/datachannel/` | 回帰テストを追加する（5.1） |
| `changelog.md` | `Unreleased` に、ハンドラー内の `readyState` と、`pc.close()` 後に `stateChange("open")` が出なくなることを書く |
| `doc/` | TSDoc の変更が生成物に影響する場合だけ `npm run doc` で再生成する |

## 3. 技術的なアプローチ（調査結果）

### 3.1 実装の形

使い捨てコピーで動作を確認した形（名前は仮）:

```ts
// dataChannel.ts（どちらも @internal）
openFromRemote() {
  if (this.readyState === "connecting") this.readyState = "open";
}
announceOpenFromRemote() {
  if (this.readyState !== "open") return;
  // stateChange / stateChanged を executeIsolated で "open" として発火
  // リスナーが閉じていたら return（再確認）
  // queuedOpenEvent = setImmediate(() => this.flushQueuedOpenEvent())
}

// sctp.ts
this.sendDataChannelAck(channel);
channel.openFromRemote();
this.onDataChannel.executeIsolated(/* 現状どおり */);
if (!this.stopped) channel.announceOpenFromRemote();
```

`transitionReadyState()` は状態が変わらないと何も発火しない。先に `readyState` を書き換えてから `setReadyStateFromRemote()` を呼ぶだけでは、`stateChange` も `open` も出ない。`queueOpenEvent` 引数はリモート起点専用なので、分離後は不要になる見込み。

### 3.2 実測（既定と `compatibility: "standard"` で同じ結果）

`dc:` はハンドラー開始時の `readyState`。`stateChanged` は `stateChange` の直後に同じ値で出るため省略した。

| ハンドラーの処理 | 現状 | 試作 |
| --- | --- | --- |
| `open` を確認して送信 | `dc:connecting → stateChange:open → open → message`、**送信されない** | `dc:open → stateChange:open → open → message`、**届く** |
| 確認せずに送信 | 届く | 届く |
| 送信 → `close()` | 送信分が届き、`closing → closed → close`。`open` なし | 開始時の状態以外は同じ |
| `close()` のみ | `closing → closed → close`。`open` なし。相手側は `open → closing → closed` | 開始時の状態以外は同じ |
| `pc.close()` | `stateChange:open → stateChange:closed → close` | `stateChange:closed → close` |
| 例外を投げる | `stateChange:open → open → message` | 同じ |

試作では次も確認した。

- `packages/webrtc` の `tests/datachannel`、`tests/issue`、`tests/integrate`、`tests/negotiation`、`tests/transport`、`tests/pbt/earlyMessage`、`tests/pbt/datachannelSend` がすべて成功（環境変数が必要なものなどは skip）
- 型検査（`tsc --noEmit`）が成功

`npm run ci`、E2E、WPT 全体、`pbt:deep` は未実施。

### 3.3 WPT

`webrtc/RTCPeerConnection-ondatachannel.html` をこのリポジトリの WPT runner（Node.js の vm。ブラウザではない）で実行した。

- 現状は 8 件中 7 件 PASS。FAIL は「Data channel event should fire when new data channel is announced to the remote peer」だけ。
- **この subtest は、readyState を直しても PASS しない。** readyState の検査より前に `event instanceof RTCDataChannelEvent` があり、`RTCDataChannelEvent is not defined` で落ちる。werift の `datachannel` イベントは素のオブジェクト `{ type, channel }`（`peerConnection.ts` L470）で、`RTCDataChannelEvent` は型だけの interface。
- 使い捨てコピーで仮の `RTCDataChannelEvent` クラスを与えると、修正なしでは `expected "open" but got "connecting"` で FAIL、修正ありでは PASS した。readyState に関する WPT の要求は、本件の変更で満たされる。

起票時はこの subtest の PASS を完了条件にしなかった。レビュー中の指示で、`RTCDataChannelEvent` を追加して PASS させる。

### 3.4 他の経路への影響

- **送信**: `send()` は `closing` / `closed` だけを拒否する。ACK は通知より前にキューへ入るので、ハンドラー内の送信が ACK を追い越すことはない。
- **クローズ**: `dataChannelClose()` は `connecting` と `open` を区別しない。
- **OPEN の再受信**: 登録済みで `open` なら ACK を再送する分岐は、通知完了後の状態が同じなので変わらない。
- **ローカル起点と negotiated**: `setReadyState("open")` を使う別経路。変更しない。
- **`getStats()`**: ハンドラー内で始めた場合、channel の `state` も `open` になる。

## 4. 制約・注意点

- ACK を通知より前に積む順序を変えない。変えると、ハンドラー内の `close()` で reset が ACK を追い越す。
- `open` は同期で発火しない。#975（`datachannel` を await した後の `onopen` 登録）と「`open` → 最初の `message`」の順序を維持する。
- `stream parity`（#815）、リスナー例外の隔離、ACK より先に届いたデータの扱い（#919）には触れない。
- `openFromRemote()` 相当の処理は `connecting` のときだけ状態を変える。`closed` の channel を `open` に戻さない。
- 利用者への影響: ハンドラー内で「`open` なら即開始」と「`stateChanged` / `onopen` で開始」を排他にせず両方書いているコードは、開始処理が 2 回走るようになる。ブラウザと同じ挙動だが、changelog で触れる。
- `pc.close()` 直後の `channel.readyState` は、非同期の後処理が終わるまで `closed` にならない。W3C は同期で `closed` にするが、既存の差分であり本件の対象外。
- 重複しない既存課題: #495（close 後の別チャネル開始）、#815 / #823（stream ID parity）、#829（`binaryType` など）、#919（ローカル起点で ACK より先着したデータ）、#927 / #975（DTLS 再確立と `open` のタスク化）。
- リポジトリ規約: `src` でのモンキーパッチ禁止、テストは Arrange / Act / Assert と日本語コメント、共有の準備処理は `tests/datachannel/dataChannelFlowUtils.ts` に置く。
- リリース区分はパッチの想定。

## 5. 完了条件と確認方法

### 5.1 回帰テスト（`packages/webrtc/tests/datachannel/`）

`peersBeforeConnect()` などの既存ヘルパーを使い、両端 werift の実通信で確認する。

- [ ] `onDataChannel` / `ondatachannel` / `addEventListener("datachannel")` のどの通知でも `readyState` が `"open"` で、`open` は未発火。接続前に作った channel と、SCTP 確立後に追加した channel の両方で確認する
- [ ] ハンドラー内で `readyState === "open"` を確認して送ったメッセージが相手に届く
- [ ] ハンドラー内で同期登録した `stateChange` / `stateChanged` が `"open"` を 1 回ずつ受け取る（2.2 の誤りを検出するテスト）
- [ ] `onopen` を同期 / microtask / `datachannel` の await 後のどれで登録しても 1 回届き、最初の `message` より先に来る
- [ ] ハンドラー内の「送信 → `close()`」: 送信分が届き、`open` と `stateChange("open")` は出ず、両端が `closed` になる
- [ ] ハンドラー内の `close()` のみ: 上と同じく `open` は出ず、相手側は `open → closing → closed`、エラーも unhandled rejection もない
- [ ] ハンドラー内の `pc.close()`: `stateChange("open")` も `open` も出ず、channel が `closed` になる
- [ ] リスナーが例外を投げても、後続リスナーが動き、両端が `open` になる
- [ ] 上の主要ケースを、既定の設定と `compatibility: "standard"` の両方で確認する（`"standard"` は候補が trickle になるため、`onIceCandidate` の交換が必要）
- [ ] ローカル起点の channel は、作成直後が `connecting`、ACK 受信で `open` のまま変わらない

追加したテストのうち readyState、送信、`pc.close()` のものは、修正前の `src` で失敗することを確かめる。

### 5.2 実行するコマンド

- [ ] `packages/webrtc`: `npm run type`、`npm test`
- [ ] ルート: `npm run type`、`npm run test:small`
- [ ] `npm run e2e`（少なくとも `datachannel` 配下。ブラウザ起点の channel を werift が受ける経路を含む）
- [ ] `npm run wpt`: baseline からの回帰が 0 件。`RTCPeerConnection-ondatachannel.html` は 8 件すべて PASS
- [ ] 公開 TSDoc を変えた場合は `npm run doc:check`、`@internal` や公開型を変えた場合は `npm run test:types --workspace import-test`
- [ ] `npm run format`

### 5.3 その他

- [ ] `changelog.md` の `Unreleased` を更新した
- [ ] `setReadyStateFromRemote` を改名・削除した場合、参照と `@see` が残っていない

## 6. 未確認・推測

- 下流の「画面が黒くなる」事象が本件で解消するかは未確認。
- ブラウザを相手にした動作は今回実行していない。受信側の処理は相手の実装に依存しないため、同じ結果になると推測する。
- 通知の最中に同じ channel のメッセージが再入して届く経路は、UDP の受信が非同期のため実通信では起きないと推測する。専用の対策は不要と判断した。

## 付録: 最小再現

```ts
const config = {
  iceServers: [],
  iceInterfaceAddresses: { udp4: "127.0.0.1" },
  iceAdditionalHostAddresses: ["127.0.0.1"],
  iceUseIpv6: false,
};
const a = new RTCPeerConnection(config);
const b = new RTCPeerConnection(config);
b.ondatachannel = ({ channel }) => {
  console.log(channel.readyState); // 現状: connecting、期待: open
  if (channel.readyState === "open") channel.send("sync");
  channel.onopen = () => channel.send("ack");
};
const ch = a.createDataChannel("probe");
ch.onmessage = (e) => console.log(String(e.data));
await a.setLocalDescription(await a.createOffer());
await b.setRemoteDescription(a.localDescription!);
await b.setLocalDescription(await b.createAnswer());
await a.setRemoteDescription(b.localDescription!);
// 現状は ack だけが届く。期待は sync、ack の順。
```
