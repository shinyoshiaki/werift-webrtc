---
ide:
  viewer: review-document
  version: 1
  title: "media-source の識別子を送信トラックのライフサイクルに合わせる"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "441b0405f22f98df1b1bce516fb8dbc49aae7117"
---
# media-source の識別子を送信トラックのライフサイクルに合わせる

## 概要

トラックを sender に付けても `MediaStreamTrack.id` が書き換わらなくなり、`media-source` 統計は「その PeerConnection のいずれかの sender にトラックが付いている間」だけ存在するようになりました。これまでは ID が `sender.trackId` で上書きされ、統計 ID も sender に固定されていたため、アプリは自分のトラックを統計から引けず、トラックを差し替えても media-source が変わりませんでした。SDP の `a=msid`、SSRC、RTP 系統計の ID とカウンターは変えていません。

対象は `09e274a6d..441b0405f` の差分です。

## 全体マップ

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .new rect{stroke:var(--review-success);stroke-width:2}
.map .same{stroke:var(--review-muted);fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 640 200" role="img" aria-label="変更したコンポーネントのつながり">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g data-review-link="review-diff:packages/webrtc/src/transceiverManager.ts:164" tabindex="0"><rect x="10" y="20" width="180" height="48" rx="6"/><text x="20" y="40">TransceiverManager</text><text x="20" y="57">2章: 所有と同期</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:808" tabindex="0"><rect x="10" y="130" width="180" height="48" rx="6"/><text x="20" y="150">RTCRtpSender</text><text x="20" y="167">1章・2章</text></g>
<g class="new" data-review-link="review-diff:packages/webrtc/src/media/sender/mediaSourceRegistry.ts:22" tabindex="0"><rect x="240" y="75" width="180" height="48" rx="6"/><text x="250" y="95">MediaSourceRegistry</text><text x="250" y="112">2章: 新規</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:242" tabindex="0"><rect x="450" y="130" width="180" height="48" rx="6"/><text x="460" y="150">SenderStatistics</text><text x="460" y="167">2章: 統計の出力</text></g>
<path class="added" d="M190 44H330V75" marker-end="url(#m0)"/>
<path class="added" d="M190 140L240 115" marker-end="url(#m0)"/>
<path class="same" d="M190 160H450" marker-end="url(#m0)"/>
<text x="200" y="32">所有し一覧の変更で sync</text>
<text x="200" y="194">statsId と track.id を渡す</text>
</svg>

緑の枠と矢印が新しい部分です。

## 1章 `track.id` を上書きしない

**結論: `track.id` は生成時の値のままで、SDP と RTP 統計には引き続き `sender.trackId` を使います。**

<style>
.f1 text{font:12px var(--review-mono);fill:currentColor}
.f1 rect{fill:var(--review-surface);stroke:var(--review-border)}
.f1 .same{stroke:var(--review-muted);fill:none}
.f1 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f1 [data-review-link]{cursor:pointer}
.f1 [data-review-link]:hover rect,.f1 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f1" viewBox="0 0 640 210" role="img" aria-label="track.id の Before と After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:808" tabindex="0"><rect x="10" y="50" width="180" height="48" rx="6"/><text x="20" y="70">① registerTrack</text><text x="20" y="87">rtpSender.ts:808</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/track.ts:211" tabindex="0"><rect x="440" y="50" width="190" height="48" rx="6"/><text x="450" y="70">② track.id</text><text x="450" y="87">track.ts:211</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:199" tabindex="0"><rect x="10" y="140" width="180" height="48" rx="6"/><text x="20" y="160">③ sender.trackId</text><text x="20" y="177">rtpSender.ts:199</text></g>
<g><rect x="440" y="140" width="190" height="48" rx="6"/><text x="450" y="160">a=msid / RTP 統計 ID</text><text x="450" y="177">変更なし</text></g>
<path class="removed" d="M190 74H440" marker-end="url(#m1)"/>
<path class="added" d="M100 50V22H535V50" marker-end="url(#m1)"/>
<path class="same" d="M190 164H440" marker-end="url(#m1)"/>
<text x="230" y="68">track.id = trackId（削除）</text>
<text x="230" y="16">生成時の id を保つ</text>
<g transform="translate(10 200)"><line class="same" x1="0" y1="0" x2="24" y2="0"/><text x="30" y="4">変わらない</text><line class="removed" x1="140" y1="0" x2="164" y2="0"/><text x="170" y="4">消えた経路</text><line class="added" x1="280" y1="0" x2="304" y2="0"/><text x="310" y="4">足した経路</text></g>
</svg>

① `addTrack`、`addTransceiver(track)`、`replaceTrack` はすべて `registerTrack` を通ります。ここにあった `track.id = this.trackId` を削除しました。[packages/webrtc/src/media/rtpSender.ts:808](review-diff:packages/webrtc/src/media/rtpSender.ts:808)

② `id` は生成時に決まる値で、統計の `trackIdentifier` はこの値になります。TSDoc に明記しました。[packages/webrtc/src/media/track.ts:211](review-diff:packages/webrtc/src/media/track.ts:211)

③ `sender.trackId` の値は変えていません。トラックを差し替えても同じで、アタッチ中のトラックの `id` とは別物です。[packages/webrtc/src/media/rtpSender.ts:199](review-diff:packages/webrtc/src/media/rtpSender.ts:199)

副次的な効果として、受信トラックを別の PeerConnection に中継しても、受信側の `inbound-rtp` の `id` と `trackIdentifier` が変わらなくなります。受信側は `track.id` から統計 ID を作るためです。

確認方法:

- [packages/webrtc/tests/integrate/getStats.test.ts:828](review-file:packages/webrtc/tests/integrate/getStats.test.ts:828): 3 つの操作で `id` が変わらない
- [packages/webrtc/tests/integrate/getStats.test.ts:1065](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1065): 中継しても受信側の統計が変わらない
- [packages/webrtc/tests/integrate/getStats.test.ts:1093](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1093): `a=msid` が変わらない

差分の読み順: [track.ts](review-diff:packages/webrtc/src/media/track.ts:211) → [rtpSender.ts](review-diff:packages/webrtc/src/media/rtpSender.ts:808)

## 2章 media-source を「PC × アタッチ中のトラック」で管理する

**結論: 新しい `MediaSourceRegistry` が、アタッチ中のトラックのオブジェクトごとに統計 ID を 1 つ持ちます。全 sender から外れると破棄し、付け直すと新しい ID を発行します。**

<style>
.f2 text{font:11px var(--review-mono);fill:currentColor}
.f2 rect{fill:var(--review-surface);stroke:var(--review-border)}
.f2 .same{stroke:var(--review-muted);fill:none}
.f2 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f2 [data-review-link]{cursor:pointer}
.f2 [data-review-link]:hover rect,.f2 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f2" viewBox="0 0 640 300" role="img" aria-label="media-source 統計 ID の Before と After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:823" tabindex="0"><rect x="10" y="40" width="180" height="48" rx="6"/><text x="20" y="60">① sender.track 変更</text><text x="20" y="77">rtpSender.ts:823</text></g>
<g data-review-link="review-diff:packages/webrtc/src/transceiverManager.ts:504" tabindex="0"><rect x="10" y="120" width="180" height="48" rx="6"/><text x="20" y="140">② 一覧の変更</text><text x="20" y="157">transceiverManager.ts:504</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/sender/mediaSourceRegistry.ts:32" tabindex="0"><rect x="240" y="80" width="180" height="48" rx="6"/><text x="250" y="100">③ sync()</text><text x="250" y="117">mediaSourceRegistry.ts:32</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1863" tabindex="0"><rect x="460" y="80" width="170" height="48" rx="6"/><text x="470" y="100">④ currentMediaSource</text><text x="470" y="117">rtpSender.ts:1863</text></g>
<g data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:242" tabindex="0"><rect x="460" y="200" width="170" height="48" rx="6"/><text x="470" y="220">⑤ media-source</text><text x="470" y="237">senderStats.ts:242</text></g>
<g><rect x="10" y="200" width="180" height="48" rx="6"/><text x="20" y="220">sender.trackId</text><text x="20" y="237">sender に固定</text></g>
<path class="added" d="M190 64L240 92" marker-end="url(#m2)"/>
<path class="added" d="M190 144L240 116" marker-end="url(#m2)"/>
<path class="added" d="M420 104H460" marker-end="url(#m2)"/>
<path class="added" d="M545 128V200" marker-end="url(#m2)"/>
<path class="removed" d="M190 224H460" marker-end="url(#m2)"/>
<text x="240" y="216">統計 ID を生成（削除）</text>
<text x="240" y="70">add / delete</text>
<text x="404" y="168">statsId + track.id</text>
<g transform="translate(10 280)"><line class="removed" x1="0" y1="0" x2="24" y2="0"/><text x="30" y="4">消えた経路</text><line class="added" x1="140" y1="0" x2="164" y2="0"/><text x="170" y="4">足した経路</text></g>
</svg>

① `sender.track` を変える 3 か所（`registerTrack`、`detachTrack`、`stop`）の直後に `sync()` を呼びます。`stop({ keepTrack: true })` はトラックを残すので呼びません。
[packages/webrtc/src/media/rtpSender.ts:823](review-diff:packages/webrtc/src/media/rtpSender.ts:823)、
[packages/webrtc/src/media/rtpSender.ts:904](review-diff:packages/webrtc/src/media/rtpSender.ts:904)、
[packages/webrtc/src/media/rtpSender.ts:929](review-diff:packages/webrtc/src/media/rtpSender.ts:929)

② transceiver の一覧を変える `restoreTransceiverOrder`、`pushTransceiver`、`removeRemoteTransceiver`、`replaceTransceiver` の後でも同期します。
[packages/webrtc/src/transceiverManager.ts:504](review-diff:packages/webrtc/src/transceiverManager.ts:504)、
[packages/webrtc/src/transceiverManager.ts:512](review-diff:packages/webrtc/src/transceiverManager.ts:512)、
[packages/webrtc/src/transceiverManager.ts:523](review-diff:packages/webrtc/src/transceiverManager.ts:523)、
[packages/webrtc/src/transceiverManager.ts:529](review-diff:packages/webrtc/src/transceiverManager.ts:529)

例外は `associateMLine` です。一覧から一度抜いてすぐ戻すため、途中では同期しません。ここで同期すると、アタッチしたままのトラックの ID が変わります。[packages/webrtc/src/transceiverManager.ts:597](review-diff:packages/webrtc/src/transceiverManager.ts:597)

③ `sync()` は現在アタッチされているトラックの集合を取り直し、集合にないエントリを削除して、新しいトラックにランダムな統計 ID を割り当てます。[packages/webrtc/src/media/sender/mediaSourceRegistry.ts:32](review-diff:packages/webrtc/src/media/sender/mediaSourceRegistry.ts:32)

registry は `TransceiverManager` が 1 つ持ち、各 sender に渡します。単体で `new RTCRtpSender(track)` を使う場合は、sender が自分の `track` だけを見る registry を持ちます。
[packages/webrtc/src/transceiverManager.ts:164](review-diff:packages/webrtc/src/transceiverManager.ts:164)、
[packages/webrtc/src/media/rtpSender.ts:411](review-diff:packages/webrtc/src/media/rtpSender.ts:411)

④ 統計を作るときは、現在のトラックの統計 ID を引き、`track.id` と組にして渡します。[packages/webrtc/src/media/rtpSender.ts:1863](review-diff:packages/webrtc/src/media/rtpSender.ts:1863)

⑤ `outbound-rtp.mediaSourceId` はこの ID を指し、トラックがなければ `undefined` です。同じトラックを持つ sender は同じ ID を出すため、report では 1 件にまとまります。[packages/webrtc/src/media/sender/senderStats.ts:242](review-diff:packages/webrtc/src/media/sender/senderStats.ts:242)

### 状況ごとの挙動

| 状況 | media-source | テスト |
| --- | --- | --- |
| 別のトラックに `replaceTrack` | 新しい ID。`outbound-rtp` は継続 | [getStats.test.ts:867](review-file:packages/webrtc/tests/integrate/getStats.test.ts:867) |
| `replaceTrack(null)` / `removeTrack` | 終了 | [getStats.test.ts:914](review-file:packages/webrtc/tests/integrate/getStats.test.ts:914) |
| 外して付け直す（間に統計を読まない場合も） | 新しい ID | [getStats.test.ts:935](review-file:packages/webrtc/tests/integrate/getStats.test.ts:935) |
| 同じトラックに `replaceTrack` / `track.stop()` | 維持 | [getStats.test.ts:974](review-file:packages/webrtc/tests/integrate/getStats.test.ts:974) |
| 同じ PC の 2 sender で共有 | 1 件。両方外すと終了 | [getStats.test.ts:991](review-file:packages/webrtc/tests/integrate/getStats.test.ts:991) |
| `id` が同じ別オブジェクト | 2 件 | [getStats.test.ts:1028](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1028) |
| 別の PC に同じトラックを追加 | PC ごとに別の ID | [getStats.test.ts:1047](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1047) |
| `transceiver.stop()` | 一覧にある間は維持。m-line を引き継がれると終了 | [getStats.test.ts:1110](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1110) |
| 上の引き継ぎをロールバック | 旧トラックは新しい ID | [getStats.test.ts:1135](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1135) |
| remote offer で m-line が入れ替わる | 維持 | [getStats.test.ts:1161](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1161) |
| `pc.close()` | `sender.track` が `null` になる分は終了 | [getStats.test.ts:1183](review-file:packages/webrtc/tests/integrate/getStats.test.ts:1183) |

このほか、単体の sender は [rtpSender.test.ts:995](review-file:packages/webrtc/tests/media/rtpSender.test.ts:995) で確認しています。リーク検査には registry の件数を指標 `sender.mediaSources` として追加しました。[packages/webrtc/tests/pbt/leak/leakProbe.ts:480](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts:480)

差分の読み順: [mediaSourceRegistry.ts](review-diff:packages/webrtc/src/media/sender/mediaSourceRegistry.ts:22) → [transceiverManager.ts](review-diff:packages/webrtc/src/transceiverManager.ts:164) → [rtpSender.ts](review-diff:packages/webrtc/src/media/rtpSender.ts:823) → [senderStats.ts](review-diff:packages/webrtc/src/media/sender/senderStats.ts:242)

## 具体例の通し追跡

`id: "mic"` のトラックを付け、`"b"` に差し替え、`"mic"` に戻す場合です。

| 操作 | `mic.id` | media-source の ID / `trackIdentifier` | `sender.trackId` と `outbound-rtp` の ID |
| --- | --- | --- | --- |
| `addTrack(mic)` | `mic` | S1 / `mic` | 固定値 T / O |
| `replaceTrack(b)` | `mic` | **S2** / `b`（S1 は終了） | T / O |
| `replaceTrack(mic)` | `mic` | **S3** / `mic`（S1 は再利用しない） | T / O |

変更前は、`mic.id` も `b.id` も T になり、media-source の ID と `trackIdentifier` は 3 行とも同じでした。

## 判断理由

| 採用した方法 | 採らなかった方法と理由 |
| --- | --- |
| アタッチ中の集合との同期 | 参照カウント。一覧からの削除やロールバックも同じ処理で扱えるため、集合との同期にした |
| トラックの**オブジェクト**をキーにする | `track.id`。任意に指定でき、simulcast の受信トラックは RID ごとに別オブジェクトでも同じ `id` を持つ |
| 変更のたびに `sync()` | `getStats()` 時の遅延判定。統計を読まない間の detach → reattach を検出できない |
| `transceiver.stop()` 後も維持 | 仕様から一意に読み取れず、`sender.track` を残す現行動作に合わせた |

根拠は mediacapture-streams §4.3.3、webrtc-stats §4.3 / §8.11、RFC 9429 §5.2.2 です（チケットの調査結果による）。

## レビュアーが確認すべき点・リスク

- **互換性:** アタッチ後の `track.id` が msid のトラック ID と一致することに頼るアプリは動作が変わります。msid のトラック ID が必要なら `sender.trackId` を使います。移行方法は changelog に書いてあります。[changelog.md:32](review-diff:changelog.md:32)
- **統計 ID の値:** media-source の ID は `sender.trackId` から作らなくなりました。ID の文字列を組み立てて参照するコードがあれば壊れます。`mediaSourceId` をたどる使い方は影響を受けません。
- **`trackIdentifier` は一意とは限りません。** 同じ `id` の別トラックは、media-source の `id` で区別します。
- **テストが検出しない同期呼び出し:** 実装担当の確認では、`sync()` を 1 か所ずつ外すと 7 か所中 5 か所でテストが落ちます。`removeRemoteTransceiver` と `sender.stop()` の 2 か所は、外しても検出するテストがありません。この 2 か所はコードを目で確認してください。[packages/webrtc/src/transceiverManager.ts:523](review-diff:packages/webrtc/src/transceiverManager.ts:523)、[packages/webrtc/src/media/rtpSender.ts:929](review-diff:packages/webrtc/src/media/rtpSender.ts:929)
- **今後の変更:** `sender.track` や transceiver の一覧を変える経路を足すときは、`sync()` が必要です。
- **対象外:** media-source のカウンター、`getStats(track)` の `InvalidAccessError`、`id` 型の `readonly` 化は含みません。新規ファイルに Sans-I/O マーカーは付けていません（マーカーのない `stats.ts` を import するため）。
- **改善提案（最終レビュー）:** アタッチ・共有・停止・引き継ぎ・ロールバックを組み合わせる PBT の追加。上の未検出の 2 経路も対象にできます。

## 検証結果

この文書の作成では検証を実行していません。以下は実装担当と最終レビュー（承認、懸念事項なし）の報告です。

| 確認 | 結果 |
| --- | --- |
| `npm run type` | 成功 |
| `packages/webrtc` の `npm test` | 成功（7424 成功、218 スキップ） |
| `npm run test:small` | 成功（実装時はキューの 20 分上限のため分割実行） |
| `pbt:deep`（develop と比較）、`sender,receiver` の深い PBT | 確定失敗 0 |
| `npm run doc` / `doc:check` | 成功 |
| `build` / `test:types` | 成功 |
| WPT | ベースラインからの回帰 0（既存の upstream 失敗はある） |

未確認は、ブラウザー E2E（チケットの検証項目外）と下流アプリでの動作です。文書作成時点のチケットの CI 状態は `pending`（`npm run ci` がキュー待ち）でした。
