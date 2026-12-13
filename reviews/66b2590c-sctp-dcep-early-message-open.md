---
ide:
  viewer: review-document
  version: 1
  title: "ACK より先に届いたメッセージは、DataChannel を open にしてから通知する"
  dock: right
  baseCommit: "ae4a7826b977552c10ba08b5ff8a763c0c9e127b"
---
# ACK より先に届いたメッセージは、DataChannel を open にしてから通知する

werift が作った in-band の DataChannel（`createDataChannel` で作り、DCEP の `DATA_CHANNEL_OPEN` を送るチャンネル）で、相手のユーザーデータが `DATA_CHANNEL_ACK` を追い越して届いても、`open` が先に通知され、その後に message が通知されるようになりました。これまでは `connecting` のまま `onmessage` が呼ばれ、`onopen` は ACK が届いてから遅れて呼ばれていました。Firefox は `ondatachannel` の直後に unordered で送るため、この順序の逆転が実際に起きます。

あわせて、ACK かユーザーデータを受け取るまでは、unordered のチャンネルでも自分のメッセージを ordered で送ります（RFC 8832 §6）。open でないチャンネルには message を通知しません（W3C webrtc-pc §6.2.8）。`open` のリスナーが rollback などの記述操作を呼んだ場合は、その操作の結果が出るまで message を保留し、association（SCTP の接続）とチャンネルが残っていれば届いた順に配送します。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/datachannel/earlyMessage.acceptance.test.ts](review-file:packages/webrtc/tests/datachannel/earlyMessage.acceptance.test.ts) にあります。接続済みの werift 2 台（実ソケット）で、止めるのは相手の `DATA_CHANNEL_ACK` だけです（`acks.release()` で届けます）。

| テスト | 確認すること |
| --- | --- |
| [6章 1](review-file:packages/webrtc/tests/datachannel/earlyMessage.acceptance.test.ts:20) | ACK より先に届いたメッセージは `open` の後に届き、後から届いた ACK で `open` は再通知されない |
| [6章 3](review-file:packages/webrtc/tests/datachannel/earlyMessage.acceptance.test.ts:58)（ACK / peer message の 2 件） | unordered チャンネルは ACK かメッセージを受けるまで ordered で送り、その後は unordered で送る |
| [6章 2](review-file:packages/webrtc/tests/datachannel/earlyMessage.acceptance.test.ts:97) | `open` リスナーがチャンネルを閉じたら、そのメッセージは届かない |

実行: `cd packages/webrtc && npx vitest run tests/datachannel/earlyMessage.acceptance.test.ts`（4 件、約 1.1 秒。10 回連続で通過）

`src/transport/sctp.ts` を 1 か所ずつ壊して実行すると、どの壊し方でも少なくとも 1 件が落ちます。修正前のリビジョン（`26ed67ad3^`）では 4 件すべてが落ちます。

| 壊した箇所 | 落ちるテスト |
| --- | --- |
| `connecting` のまま配送する（修正前の受信） | 6章 1、6章 3（peer message）、6章 2 |
| データで `open` にしない | 6章 1、6章 3（peer message）、6章 2 |
| ACK 前も設定どおり送る（ordered にしない） | 6章 3（2 件とも） |
| ACK で ACK 待ち集合から外さない | 6章 3（ACK） |
| データで ACK 待ち集合から外さない | 6章 3（peer message） |
| `open` 後の `readyState` 再確認を外す | 6章 2 |

## 1. 受信側: 同じメッセージ M で Before / After

入力は、werift が OPEN を送ったあと、まだ ACK を受けていないチャンネルに届いた相手のメッセージ M です。相手の ACK は ordered で送られるので、unordered の M や、ACK のパケットが失われた場合の M が先に届きます。

<div class="dcep-recv">
<style>
.dcep-recv { font-family: var(--review-font); color: var(--review-fg); }
.dcep-recv .cols { display: flex; gap: 16px; flex-wrap: wrap; }
.dcep-recv .col { flex: 1; min-width: 300px; }
.dcep-recv h4 { margin: 4px 0; font-size: 13px; }
.dcep-recv .before h4 { color: var(--review-danger); }
.dcep-recv .after h4 { color: var(--review-success); }
.dcep-recv svg rect { fill: var(--review-surface); stroke: var(--review-border); }
.dcep-recv svg rect.bad { stroke: var(--review-danger); stroke-width: 2; }
.dcep-recv svg rect.good { stroke: var(--review-success); stroke-width: 2; }
.dcep-recv svg rect.quiet { stroke-dasharray: 4 3; }
.dcep-recv svg text { fill: var(--review-fg); font-size: 12px; font-family: var(--review-mono); }
.dcep-recv svg text.note { fill: var(--review-muted); font-family: var(--review-font); }
.dcep-recv svg line { stroke: var(--review-muted); }
.dcep-recv .legend { font-size: 12px; color: var(--review-muted); margin-top: 6px; }
.dcep-recv .legend span { display: inline-block; width: 12px; height: 12px; border: 2px solid; border-radius: 3px; vertical-align: middle; margin: 0 4px 0 12px; }
</style>
<div class="cols">
<div class="col before">
<h4>Before: connecting のまま message を通知</h4>
<svg viewBox="0 0 330 300" width="100%" role="img" aria-label="修正前の受信フロー">
<rect x="10" y="10" width="310" height="40" rx="6"/>
<text x="20" y="28">datachannelReceive(M)</text>
<text class="note" x="20" y="43">readyState = "connecting"</text>
<line x1="165" y1="50" x2="165" y2="68"/>
<rect x="10" y="68" width="310" height="40" rx="6"/>
<text x="20" y="86">closing / closed でなければ通す</text>
<text class="note" x="20" y="101">OPEN を送ったかは見ない</text>
<line x1="165" y1="108" x2="165" y2="126"/>
<rect class="bad" x="10" y="126" width="310" height="40" rx="6"/>
<text x="20" y="144">messagesReceived++ → onmessage</text>
<text class="note" x="20" y="159">チャンネルはまだ connecting</text>
<line x1="165" y1="166" x2="165" y2="184"/>
<rect class="bad" x="10" y="184" width="310" height="40" rx="6"/>
<text x="20" y="202">DATA_CHANNEL_ACK 到着</text>
<text class="note" x="20" y="217">ここで初めて setReadyState("open")</text>
<line x1="165" y1="224" x2="165" y2="242"/>
<rect class="bad" x="10" y="242" width="310" height="40" rx="6"/>
<text x="20" y="260">通知順: message → open</text>
<text class="note" x="20" y="275">W3C の「open でなければ破棄」に反する</text>
</svg>
</div>
<div class="col after">
<h4>After: データでハンドシェイクを完了し、open を先に通知</h4>
<svg viewBox="0 0 330 300" width="100%" role="img" aria-label="修正後の受信フロー">
<rect x="10" y="10" width="310" height="40" rx="6"/>
<text x="20" y="28">datachannelReceive(M)</text>
<text class="note" x="20" y="43">readyState = "connecting"</text>
<line x1="165" y1="50" x2="165" y2="68"/>
<rect class="good" x="10" y="68" width="310" height="40" rx="6"/>
<text x="20" y="86">awaitingDcepAck.delete(channel)</text>
<text class="note" x="20" y="101">true: OPEN 送信済み / false: 破棄</text>
<line x1="165" y1="108" x2="165" y2="126"/>
<rect class="good" x="10" y="126" width="310" height="40" rx="6"/>
<text x="20" y="144">setReadyState("open")</text>
<text class="note" x="20" y="159">stateChange → onopen → open</text>
<line x1="165" y1="166" x2="165" y2="184"/>
<rect class="good" x="10" y="184" width="310" height="40" rx="6"/>
<text x="20" y="202">再確認 → deliverMessage(M)</text>
<text class="note" x="20" y="217">listener が閉じていれば破棄（3 章の保留も）</text>
<line x1="165" y1="224" x2="165" y2="242"/>
<rect class="quiet" x="10" y="242" width="310" height="40" rx="6"/>
<text x="20" y="260">後から届いた ACK: 何もしない</text>
<text class="note" x="20" y="275">open 済みなので二度通知しない</text>
</svg>
</div>
</div>
<div class="legend"><span style="border-color:var(--review-danger)"></span>修正前の問題の経路<span style="border-color:var(--review-success)"></span>修正で変わった経路<span style="border-color:var(--review-border);border-style:dashed"></span>変化なし・何もしない</div>
</div>

図の分岐点は 2 段目です。修正前は「OPEN を送ったか」を見ずに通していたため、message が open より先に通知されていました。修正後は、OPEN を送って ACK を待っているチャンネルだけを、データの到着でハンドシェイク完了とみなして open にします。

- 「OPEN を送ったが ACK もデータも未受信」のチャンネルの集合は [packages/webrtc/src/transport/sctp.ts:134](review-file:packages/webrtc/src/transport/sctp.ts:134) の `awaitingDcepAck` です。チャンネルのフラグ `unannounced` では判定できません。negotiated のチャンネルや相手が作ったチャンネルも `unannounced` に入らないためです。
- 2 段目の判定は [packages/webrtc/src/transport/sctp.ts:884](review-file:packages/webrtc/src/transport/sctp.ts:884) です。入っていなければ [packages/webrtc/src/transport/sctp.ts:890](review-file:packages/webrtc/src/transport/sctp.ts:890) で破棄してログだけ残します。最初に入った差分は [packages/webrtc/src/transport/sctp.ts:813](review-diff:packages/webrtc/src/transport/sctp.ts:commit:26ed67ad3:813) で確認できます。
- open を通知したあと、listener が `close()`・`pc.close()`・association のリセットをしていないかを [packages/webrtc/src/transport/sctp.ts:894](review-file:packages/webrtc/src/transport/sctp.ts:894) 以降で確かめます。配送と統計の加算は [packages/webrtc/src/transport/sctp.ts:932](review-file:packages/webrtc/src/transport/sctp.ts:932) の `deliverMessage` にまとめました。
- 後から届いた ACK は [packages/webrtc/src/transport/sctp.ts:833](review-file:packages/webrtc/src/transport/sctp.ts:833) で集合から外すだけで、`connecting` でなければ何も通知しません。
- 未知の stream 宛てのデータは、従来どおり [packages/webrtc/src/transport/sctp.ts:848](review-file:packages/webrtc/src/transport/sctp.ts:848) で破棄してログだけ残します。RFC 8831 / 8832 は stream reset を求めておらず、libwebrtc も破棄します。

**挙動が変わらない例**: ACK が先に届く通常の順序では、ACK で open になり、その後のデータは従来どおり配送されます。negotiated のチャンネルや相手が作ったチャンネルは `awaitingDcepAck` に入らないので、受信も送信も変わりません。

## 2. 送信側: ACK かデータを受けるまで ordered で送る

RFC 8832 §6 は、OPEN を送った側が ACK を受けるまでユーザーデータを ordered で送ることを求めています。unordered のまま送ると、メッセージが OPEN を追い越し、相手はまだ知らない stream のデータとして捨てます。

<div class="dcep-send">
<style>
.dcep-send { font-family: var(--review-font); color: var(--review-fg); }
.dcep-send .cols { display: flex; gap: 16px; flex-wrap: wrap; }
.dcep-send .col { flex: 1; min-width: 300px; }
.dcep-send h4 { margin: 4px 0; font-size: 13px; }
.dcep-send .before h4 { color: var(--review-danger); }
.dcep-send .after h4 { color: var(--review-success); }
.dcep-send svg line.lane { stroke: var(--review-border); stroke-dasharray: 3 3; }
.dcep-send svg line.msg { stroke: var(--review-muted); stroke-width: 1.5; }
.dcep-send svg line.bad { stroke: var(--review-danger); stroke-width: 2; }
.dcep-send svg line.good { stroke: var(--review-success); stroke-width: 2; }
.dcep-send svg text { fill: var(--review-fg); font-size: 12px; font-family: var(--review-mono); }
.dcep-send svg text.head { font-family: var(--review-font); font-weight: bold; }
.dcep-send svg text.bad { fill: var(--review-danger); font-family: var(--review-font); }
.dcep-send svg text.good { fill: var(--review-success); font-family: var(--review-font); }
.dcep-send .legend { font-size: 12px; color: var(--review-muted); margin-top: 6px; }
</style>
<div class="cols">
<div class="col before">
<h4>Before: OPEN 直後の unordered 送信</h4>
<svg viewBox="0 0 330 200" width="100%" role="img" aria-label="修正前の送信順序">
<text class="head" x="30" y="18">werift</text>
<text class="head" x="250" y="18">相手</text>
<line class="lane" x1="50" y1="26" x2="50" y2="190"/>
<line class="lane" x1="270" y1="26" x2="270" y2="190"/>
<line class="msg" x1="50" y1="40" x2="270" y2="130"/>
<text x="120" y="70">OPEN (ordered)</text>
<line class="bad" x1="50" y1="60" x2="270" y2="95"/>
<text x="80" y="100">send("m") unordered</text>
<text class="bad" x="150" y="160">m が OPEN より先に着き、</text>
<text class="bad" x="150" y="176">未知の stream として捨てられる</text>
</svg>
</div>
<div class="col after">
<h4>After: ACK かデータを受けるまで ordered</h4>
<svg viewBox="0 0 330 200" width="100%" role="img" aria-label="修正後の送信順序">
<text class="head" x="30" y="18">werift</text>
<text class="head" x="250" y="18">相手</text>
<line class="lane" x1="50" y1="26" x2="50" y2="190"/>
<line class="lane" x1="270" y1="26" x2="270" y2="190"/>
<line class="msg" x1="50" y1="40" x2="270" y2="130"/>
<text x="120" y="70">OPEN (ordered)</text>
<line class="good" x1="50" y1="60" x2="270" y2="145"/>
<text x="80" y="128">send("m") → ordered</text>
<text class="good" x="150" y="160">m は OPEN の後に着き、</text>
<text class="good" x="150" y="176">チャンネルに届く</text>
</svg>
</div>
</div>
<div class="legend">同じ unordered チャンネル・同じタイミングの send("m")。違いは SCTP に渡すときの ordered フラグだけです。</div>
</div>

- 判定は SCTP にデータを渡す時点の [packages/webrtc/src/transport/sctp.ts:1105](review-file:packages/webrtc/src/transport/sctp.ts:1105) で、`ordered: channel.ordered || this.awaitingDcepAck.has(channel)` です（差分: [packages/webrtc/src/transport/sctp.ts:1009](review-diff:packages/webrtc/src/transport/sctp.ts:commit:26ed67ad3:1009)）。OPEN と同じ flush で渡すメッセージも ordered になります。
- 集合に入れるのは OPEN を SCTP に渡すとき（[packages/webrtc/src/transport/sctp.ts:1081](review-file:packages/webrtc/src/transport/sctp.ts:1081)）です。ACK かデータを受けた時点で外れ、以降は設定どおり unordered で送ります。
- `maxRetransmits` と `maxPacketLifeTime` はそのまま渡すので、部分信頼性の設定は変わりません。

## 3. open リスナーが記述操作を呼んだら、結果が出るまで保留する

`open` のリスナーは同期的に呼ばれるので、その中で `setLocalDescription({ type: "rollback" })` などを呼べます。記述操作は description キュー（PeerConnection が記述操作を順に適用する仕組み）で非同期に適用されるため、リスナーが戻った時点ではまだ association は捨てられていません。保留しないと、直後に捨てられる association で message を配送してしまいます。

<div class="dcep-hold">
<style>
.dcep-hold { font-family: var(--review-font); color: var(--review-fg); }
.dcep-hold .cols { display: flex; gap: 16px; flex-wrap: wrap; }
.dcep-hold .col { flex: 1; min-width: 300px; }
.dcep-hold h4 { margin: 4px 0; font-size: 13px; }
.dcep-hold .before h4 { color: var(--review-danger); }
.dcep-hold .after h4 { color: var(--review-success); }
.dcep-hold svg rect { fill: var(--review-surface); stroke: var(--review-border); }
.dcep-hold svg rect.bad { stroke: var(--review-danger); stroke-width: 2; }
.dcep-hold svg rect.good { stroke: var(--review-success); stroke-width: 2; }
.dcep-hold svg rect.warn { stroke: var(--review-warning); stroke-width: 2; }
.dcep-hold svg text { fill: var(--review-fg); font-size: 12px; font-family: var(--review-mono); }
.dcep-hold svg text.note { fill: var(--review-muted); font-family: var(--review-font); }
.dcep-hold svg text.lanehead { fill: var(--review-muted); font-family: var(--review-font); font-size: 11px; }
.dcep-hold svg line { stroke: var(--review-muted); }
.dcep-hold .legend { font-size: 12px; color: var(--review-muted); margin-top: 6px; }
.dcep-hold .legend span { display: inline-block; width: 12px; height: 12px; border: 2px solid; border-radius: 3px; vertical-align: middle; margin: 0 4px 0 12px; }
</style>
<div class="cols">
<div class="col before">
<h4>保留しない場合: 捨てられる association で配送</h4>
<svg viewBox="0 0 330 290" width="100%" role="img" aria-label="保留しない場合の順序">
<text class="lanehead" x="10" y="14">時間 ↓</text>
<rect x="10" y="20" width="310" height="40" rx="6"/>
<text x="20" y="38">M 到着 → setReadyState("open")</text>
<text class="note" x="20" y="53">open リスナーが rollback を呼ぶ</text>
<line x1="165" y1="60" x2="165" y2="78"/>
<rect x="10" y="78" width="310" height="40" rx="6"/>
<text x="20" y="96">rollback はキューに積まれるだけ</text>
<text class="note" x="20" y="111">association はまだ同じ</text>
<line x1="165" y1="118" x2="165" y2="136"/>
<rect class="bad" x="10" y="136" width="310" height="40" rx="6"/>
<text x="20" y="154">deliverMessage(M) → onmessage</text>
<text class="note" x="20" y="169">統計も加算される</text>
<line x1="165" y1="176" x2="165" y2="194"/>
<rect class="bad" x="10" y="194" width="310" height="40" rx="6"/>
<text x="20" y="212">rollback 適用 → resetAssociation</text>
<text class="note" x="20" y="227">チャンネルは閉じる</text>
<line x1="165" y1="234" x2="165" y2="252"/>
<rect class="bad" x="10" y="252" width="310" height="30" rx="6"/>
<text x="20" y="272">捨てられた association の M を通知済み</text>
</svg>
</div>
<div class="col after">
<h4>After: 操作が settle するまで heldDeliveries に保留</h4>
<svg viewBox="0 0 330 290" width="100%" role="img" aria-label="修正後の順序">
<text class="lanehead" x="10" y="14">時間 ↓</text>
<rect x="10" y="20" width="310" height="40" rx="6"/>
<text x="20" y="38">M 到着 → setReadyState("open")</text>
<text class="note" x="20" y="53">open リスナーが rollback を呼ぶ</text>
<line x1="165" y1="60" x2="165" y2="78"/>
<rect class="good" x="10" y="78" width="310" height="40" rx="6"/>
<text x="20" y="96">trackDescriptionOperation(op)</text>
<text class="note" x="20" y="111">open の前後で操作数が増えた</text>
<line x1="165" y1="118" x2="165" y2="136"/>
<rect class="good" x="10" y="136" width="310" height="40" rx="6"/>
<text x="20" y="154">holdDeliveries: M を保留</text>
<text class="note" x="20" y="169">後続の M2 も同じ列に並ぶ</text>
<line x1="165" y1="176" x2="165" y2="194"/>
<rect class="good" x="10" y="194" width="310" height="40" rx="6"/>
<text x="20" y="212">op が settle → 再確認</text>
<text class="note" x="20" y="227">association・チャンネル・open か</text>
<line x1="90" y1="234" x2="90" y2="252"/>
<line x1="245" y1="234" x2="245" y2="252"/>
<rect class="good" x="10" y="252" width="150" height="30" rx="6"/>
<text x="18" y="272">残る → 順に配送</text>
<rect class="warn" x="170" y="252" width="150" height="30" rx="6"/>
<text x="178" y="272">捨てられた → 破棄</text>
</svg>
</div>
</div>
<div class="legend"><span style="border-color:var(--review-danger)"></span>問題の経路<span style="border-color:var(--review-success)"></span>修正で変わった経路<span style="border-color:var(--review-warning)"></span>破棄（W3C どおり）</div>
</div>

分かれ目は 3 段目です。保留しないと、rollback が実際に適用される前に message を配送してしまいます。修正後は、記述操作が settle（適用または reject）するのを待ち、実際の結果で配送するかを決めます。

- `setLocalDescription` / `setRemoteDescription` は、キューに積んだ操作の Promise を [packages/webrtc/src/peerConnection.ts:1636](review-file:packages/webrtc/src/peerConnection.ts:1636) の `holdEarlyMessagesUntilSettled` で SCTP transport に渡します（呼び出し元は [packages/webrtc/src/peerConnection.ts:1613](review-file:packages/webrtc/src/peerConnection.ts:1613) と [packages/webrtc/src/peerConnection.ts:2285](review-file:packages/webrtc/src/peerConnection.ts:2285)）。渡す先は [packages/webrtc/src/negotiationTransaction.ts:528](review-file:packages/webrtc/src/negotiationTransaction.ts:528) の `sctpTransports()`（現在の transport と rollback の基準状態の transport）です。差分は [packages/webrtc/src/peerConnection.ts:1636](review-diff:packages/webrtc/src/peerConnection.ts:commit:d60aa1e6c:1636) です。
- transport 側は [packages/webrtc/src/transport/sctp.ts:242](review-file:packages/webrtc/src/transport/sctp.ts:242) の `trackDescriptionOperation` で操作を数えます。受信側は [packages/webrtc/src/transport/sctp.ts:893](review-file:packages/webrtc/src/transport/sctp.ts:893) で open の前の数を覚え、増えていれば [packages/webrtc/src/transport/sctp.ts:917](review-file:packages/webrtc/src/transport/sctp.ts:917) で保留に回します（差分: [packages/webrtc/src/transport/sctp.ts:893](review-diff:packages/webrtc/src/transport/sctp.ts:commit:d60aa1e6c:893)）。
- 保留と settle 後の再確認は [packages/webrtc/src/transport/sctp.ts:257](review-file:packages/webrtc/src/transport/sctp.ts:257) の `holdDeliveries` です。association を作り直すと、[packages/webrtc/src/transport/sctp.ts:328](review-file:packages/webrtc/src/transport/sctp.ts:328) で保留も捨てます。

結果ごとの挙動は次のとおりです。

| open リスナーが呼んだ操作 | 結果 | message |
| --- | --- | --- |
| pranswer で始まった association を捨てる rollback（明示、または新しい offer による暗黙の rollback） | association が作り直される | 破棄。統計も増えない |
| 交渉済みの association を残す rollback（local / remote） | association が残る | settle 後に届いた順に配送 |
| 先に積まれた final answer で stable になり、reject される rollback | association が残る | settle 後に届いた順に配送 |
| なし（rollback が message より前から進行中） | — | 保留せず、すぐに配送 |

保留されるのは、open リスナーが記述操作を呼んだチャンネルだけです。ほかのチャンネルや、リスナーの外で呼ばれた操作では配送は遅れません。

## 4. ACK 待ち集合から外すタイミング

`awaitingDcepAck` に残ったままだと、閉じたチャンネルが ordered で送り続けたり、後から届いたデータで open になったりします。外す箇所は次のとおりです。

- ACK の受信: [packages/webrtc/src/transport/sctp.ts:833](review-file:packages/webrtc/src/transport/sctp.ts:833)
- データの受信: [packages/webrtc/src/transport/sctp.ts:884](review-file:packages/webrtc/src/transport/sctp.ts:884)
- 相手の stream reset で `closing` になる時点（closing の通知より前）: [packages/webrtc/src/transport/sctp.ts:522](review-file:packages/webrtc/src/transport/sctp.ts:522)
- association の作り直し: [packages/webrtc/src/transport/sctp.ts:328](review-file:packages/webrtc/src/transport/sctp.ts:328) と [packages/webrtc/src/transport/sctp.ts:350](review-file:packages/webrtc/src/transport/sctp.ts:350)
- そのほか、全チャンネルを閉じる `closeDataChannels`（`stop` や `pc.close()`）: [packages/webrtc/src/transport/sctp.ts:1162](review-file:packages/webrtc/src/transport/sctp.ts:1162)、未告知チャンネルを閉じる `closeUnannouncedChannels`: [packages/webrtc/src/transport/sctp.ts:1322](review-file:packages/webrtc/src/transport/sctp.ts:1322)、使用中の stream への OPEN を拒否する `rejectOpenOnStreamInUse`: [packages/webrtc/src/transport/sctp.ts:1399](review-file:packages/webrtc/src/transport/sctp.ts:1399)、チャンネルの `close()` を処理する `dataChannelClose`（OPEN と同じ flush の分を ordered で渡した後）: [packages/webrtc/src/transport/sctp.ts:1455](review-file:packages/webrtc/src/transport/sctp.ts:1455)

状態はすべて transport のインスタンスフィールドに置いており、AGENTS.md が禁止する module scope の状態はありません。

## 5. 判断理由

| 論点 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 未知 stream 宛てのデータ | 破棄してログのみ | stream reset。RFC 8831 / 8832 は求めず、libwebrtc も破棄します |
| OPEN を送っていない `connecting` へのデータ | 破棄 | 従来どおり配送。W3C §6.2.8 に反します |
| open リスナー内の記述操作 | 操作が settle するまで保留し、実際の結果で決める | (1) `readyState` の再確認だけ: rollback が非同期なので漏れます。(2) PeerConnection 全体の rollback カウンタ: 無関係な rollback でもデータを失います。(3) 呼び出し時点で破棄を予測するカウンタ: 先行する操作で状況が変わると外れ、reject された rollback でもデータを失います |
| 状態の置き場所 | transport のフィールド | module scope の `Set`。AGENTS.md が禁止しています |

(2) と (3) はレビューの途中で実装し、それぞれデータを失うケースを指摘されて置き換えました。

## 6. テスト

- 受け入れテストは冒頭の小節のとおりです。
- 入力に幅のある検証は property テスト [packages/webrtc/tests/pbt/earlyMessage/earlyMessageProperty.test.ts](review-file:packages/webrtc/tests/pbt/earlyMessage/earlyMessageProperty.test.ts) です（`npm run pbt:deep -- --suite earlyMessage`）。CI では各 property 4 seed と、以前の単体テストの入力を同じテスト名で残した fixed の行を実行します。生成器は [generator.ts](review-file:packages/webrtc/tests/pbt/earlyMessage/generator.ts) です。
  - E1 ハンドシェイク: [earlyMessageProperty.test.ts:407](review-file:packages/webrtc/tests/pbt/earlyMessage/earlyMessageProperty.test.ts:407)。任意の channel 設定（ordered、partially reliable）と、相手のメッセージ・自分の送信・ACK・無効なメッセージの任意の列で、open が 1 回だけ先に通知され、メッセージは open 中に届き、統計が一致し、ハンドシェイク前（または ordered チャンネル）だけ ordered で送ることを確認します。
  - E2 open リスナーからの再入: [earlyMessageProperty.test.ts:481](review-file:packages/webrtc/tests/pbt/earlyMessage/earlyMessageProperty.test.ts:481)。3 種のリスナーでチャンネル / PC / association を閉じたらメッセージは届かず、閉じなければすべて open の後に届きます。
  - E3 記述操作: [earlyMessageProperty.test.ts:513](review-file:packages/webrtc/tests/pbt/earlyMessage/earlyMessageProperty.test.ts:513)。open リスナーが始めた（または進行中の）rollback の後、association が残れば届いた順に配送し、捨てられれば配送しません。reject される rollback もここです。
  - deep search（300 seed × 3 property）は 900 件すべて通過しました。`src/transport/sctp.ts` を 8 か所それぞれ壊すと（受け入れテストの 6 か所に、記述操作の保留をしない・記述操作を数えないを加えたもの）、どれでもこのファイルが落ちます。
- 入力に幅のない個別のシナリオは [packages/webrtc/tests/datachannel/earlyMessage.test.ts](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts) に残しています。共通の準備処理は [dataChannelFlowUtils.ts](review-file:packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts) にまとめ、ACK を保留する仕組みは [dataChannelFlowUtils.ts:267](review-file:packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts:267) の `holdDcepAcks` です。
  - ACK パケットを実際に落とすケース: [earlyMessage.test.ts:38](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:38)
  - 接続時に OPEN と一緒に送るメッセージ、negotiated / リモート起点のチャンネルの送信: [earlyMessage.test.ts:81](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:81) の describe
  - OPEN を送っていない・closing / closed・停止後のチャンネル: [earlyMessage.test.ts:137](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:137) の describe
  - association の世代と peer reset: [earlyMessage.test.ts:215](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:215)、negotiated: [earlyMessage.test.ts:373](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:373)
- E2E は [e2e/tests/datachannel/earlyMessage.test.ts:9](review-file:e2e/tests/datachannel/earlyMessage.test.ts:9) と、サーバー側の [e2e/server/handler/datachannel/datachannel.ts:99](review-file:e2e/server/handler/datachannel/datachannel.ts:99) です。werift が unordered チャンネルを作り、ブラウザが `ondatachannel` の中ですぐに連続送信します。
- 変更履歴は [changelog.md:13](review-file:changelog.md:13) です。

## 7. 検証結果

最後のコード変更を含む作業ツリー（コミット `d60aa1e6c` の内容）で、共有キューから 1 コマンドずつ実行しました。

| 検証 | 期待 | 結果 |
| --- | --- | --- |
| `npm run type`（packages/webrtc） | エラーなし | 通過 |
| `npm test`（packages/webrtc） | 全件成功 | 5958 passed、218 skipped |
| `WERIFT_LEGACY_RELEASE_AUTO_INSTALL=1 npm run test:legacy-werift` | 旧リリースと相互接続 | 22 passed |
| `npm run test:interop-develop` | develop と相互接続 | 161 passed |
| `npm run e2e`（Chrome） | 全件成功 | 88 passed、DTLS 43 passed |
| `cd e2e && npm run firefox:record`（Firefox） | 全件成功 | 79 passed、0 failed、9 skipped |
| `npm run doc:check`、build 後の `npm run test:types --workspace import-test` | エラーなし | どちらもエラー 0 |

- 回帰テストの効き目: 保留に関する追加テスト 3 件（association を残す local / remote rollback、reject される rollback）は、予測カウンタ方式の旧コードでは失敗し、現行コードで通過することを一時 worktree で確認しました。それ以前の版でも、ACK より先のデータに関するテストは修正前のコードで 29 件中 23 件が失敗していました。
- Firefox の記録は `e2e/firefox-runs/20261213T055835Z-d80099282-dirty.json` です。未コミットの変更があった状態で取ったため dirty です。
- 未確認: その後 develop をマージしました（`ae4a7826b`、DTLS 関連の変更）。この章で触れたファイルは変わっていませんが、マージ後のコードでは上の検証を再実行していません。

## 8. レビュアーが確認すべき点・リスク

- **挙動の変更**: OPEN を送っていない `connecting` チャンネル宛てのデータは、配送から破棄に変わります。規格に従う相手は送ってきませんが、互換性を気にする場合はここを見てください。
- **保留による遅延**: open リスナーが記述操作を呼んだチャンネルだけ、その操作が settle するまで message が遅れます。操作がキューの後ろで長く待つと、その分遅れます。
- **ordered 化の影響**: ACK を受けるまでの unordered チャンネルは head-of-line blocking（前のメッセージの再送待ちで後続が止まること）を受けます。RFC が求める挙動です。
- **テストのない経路**: `have-local-pranswer` での remote offer による暗黙の rollback と、受動的に確立した association を捨てる local offer の置き換えには専用のテストがありません。どちらも 3 章と同じ「settle を待って結果で決める」経路を通ります。
- **公開 API**: 追加は `private` のフィールドと `@internal` のメソッド（`RTCSctpTransport.trackDescriptionOperation`）だけです。`doc:check` と `test:types` は通過しています。
