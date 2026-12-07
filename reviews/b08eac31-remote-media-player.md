---
ide:
  viewer: review-document
  version: 1
  title: "リモートメディアプレイヤーの解説"
  dock: right
  baseCommit: 0cee4f346d63742787c7b6bb1eb543103a7fca05
---
# リモートメディアプレイヤー (`createRemoteMediaPlayer`) の解説

## 1. 概要

`werift/nonstandard` に `createRemoteMediaPlayer` を追加しました。MP4 / WebM（werift の `MediaRecorder` が録画した WebM など）を読み込み、`MediaStreamTrack` として対向へ送ります。再生位置の指示（`play` / `pause` / `seek` / `stop`）は、アプリが自前のコントロールプレーンから呼びます。

`seek` は、指定位置以前で最後の映像キーフレームから再生をやり直します。対向は直ちにデコードを再開できます。実際の再開位置は `{ requested, actual }` で返ります。

実際に動くサンプルとして、Node.js サーバーとブラウザのページを `examples/mediachannel/remote_player` に置きました。総再生時間と再生位置のやり取りは DataChannel（`"control"`）で行います。

この機能を成立させるため、土台にも 3 点の変更が入っています。

- 既存の再生エンジンを `userMedia/playbackEngine.ts` に切り出し、再利用できるようにしました。
- `MediaStreamTrack.notifySourceChanged` に `timestampStep` オプションを追加しました。
- polyfill の mp4/webm register に `replaceSource` を追加しました。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/remoteMediaPlayer/acceptance.test.ts:1](review-file:packages/webrtc/tests/remoteMediaPlayer/acceptance.test.ts:1)（3 件、約 2.6 秒）。実行: `cd packages/webrtc && npx vitest run tests/remoteMediaPlayer/acceptance.test.ts`

| テスト | 確認すること |
| --- | --- |
| 1章・2.1・2.2 | werift の録画を相手へ送り、相手が DataChannel で送ったシーク指示に、直前のキーフレーム（1 秒）と総再生時間で返答し、相手にはそのキーフレームから届く。seq は続き、timestamp は戻らない |
| (no abort) 2.3 | `getUserMedia` のトラックを止めずに別の録画へ差し替え、相手には新しい録画の最初のキーフレームから届く |
| (abort at the switch) 2.6 | 切り替えの瞬間に abort しても resolve し、無音にならない |

壊して確かめた箇所（すべて検出）: キーフレーム検索をやめる、境界の `notifySourceChanged` をやめる、差し替えの確定で新しいソースを始めない、確定の前に旧 run を止める（2.6 以前の形）。

## 2. 全体構成

<div style="display:flex;gap:12px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<div style="flex:1;min-width:230px;border:1px solid #888;border-radius:8px;padding:10px">
<b>ブラウザ（index.html）</b><br>シークバー / 再生・一時停止<br>受信した MediaStream を再生
</div>
<div style="align-self:center;font-size:12px;text-align:center">DataChannel "control"<br>↔ JSON<br>RTP / RTCP →</div>
<div style="flex:1;min-width:230px;border:1px solid #2a7;border-radius:8px;padding:10px">
<b>Node.js（server.ts）</b><br>接続ごとに 1 つの RemoteMediaPlayer<br>→ PlaybackEngine（wallclock timeline）<br>→ MediaStreamTrack.writeRtp<br>→ RTCRtpSender
</div>
</div>

図の要点: 制御メッセージは DataChannel、メディアは通常の RTP で運びます。プレイヤーはタブ（接続）ごとに作るので、位置は独立します。

## 3. 主要変更

### 3.1 リモートメディアプレイヤー本体

[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:202](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:202) の `createRemoteMediaPlayer` は、次の流れで動きます。

1. 入力（`path` / `buffer` / `stream` のどれか 1 つ）から再生可能なソースを作ります。
2. `PlaybackEngine` を `PlaybackTimeline.wallclock` で作ります。
3. `duration` を取得してプレイヤーを返します。

状態は `idle` / `playing` / `paused` / `ended` / `stopped` です。

[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:363](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:363) の `seek` は、次の点を扱っています。

- 再生中でない間に出した seek は、成功するまで確定位置を変えません。
- 新しい seek が来たら古い seek は `AbortError` になります。
- `stop()` 中に走っていた seek は「stopped」として報告します。
- 一時停止中に seek したあとの `play()` は、返した `actual` からそのまま再開します。

### 3.2 再生エンジンの切り出し

[packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts) は新規ファイルです（約 1460 行）。[packages/webrtc/src/nonstandard/userMedia.ts](review-diff:packages/webrtc/src/nonstandard/userMedia.ts) は約 800 行減りました。

ファイル再生の処理を polyfill 用の `userMedia` から共有エンジンへ移し、リモートプレイヤーと polyfill の mp4/webm register が同じ実装を使います。差分の大半は移動なので、レビューでは「挙動を変えていないか」と「seek / wallclock の追加分」を見てください。

### 3.3 RTP タイムラインとリップシンク

同じ操作（再生中に 2 回 seek する）を、変更前と変更後で並べます。キューに 40 ms 分のパケットが残っているときに切り替えると、次のようになります。

<style>
.ba{display:flex;gap:12px;flex-wrap:wrap;font-family:sans-serif;font-size:12px}
.ba .c{flex:1;min-width:300px;border:1px solid #888;border-radius:8px;padding:10px}
.ba .bad{border-color:#d33}.ba .good{border-color:#2a7}
.ba .s{margin:4px 0;padding:4px 6px;border-radius:4px;background:rgba(128,128,128,.15)}
.ba .x{background:rgba(220,50,50,.2)}.ba .o{background:rgba(40,160,110,.22)}
</style>
<div class="ba">
<div class="c bad"><b>Before: 最後に送ったパケットから数える</b>
<div class="s">writeRtp(ts=1000..1960)　うち 1800..1960 は pacing キューに滞留</div>
<div class="s">notifySourceChanged → <code>replaceRTP</code>: 基準は最後に送った ts=1720</div>
<div class="s x">新ソースの先頭 = 1720 + 1 ／ 捨てた 240 ticks 分だけ実時間より遅れる</div>
<div class="s x">seek のたびに遅れが累積 → 音声・映像のリップシンクが崩れる</div></div>
<div class="c good"><b>After: 最後に書いたパケットから数える</b>
<div class="s">writeRtp(ts=1000..1960)　うち 1800..1960 は pacing キューに滞留</div>
<div class="s">notifySourceChanged(…, {timestampStep}) → <code>switchSourceFromWritten</code>: 基準は書き込み済みの最後 ts=1960</div>
<div class="s o">新ソースの先頭 = 1960 + timestampStep（実時間の経過分）</div>
<div class="s o">キューを捨てても遅れない → seek を繰り返しても実時間に追従</div></div>
</div>

凡例: 赤は問題のある経路、緑は変更後の経路です。数値は説明用の例です。シーケンス番号は、どちらも最後に送ったパケットから続きます。

seek や pause のたびに音声・映像の RTP タイムスタンプが巻き戻ると、対向の再生が乱れます。そこで次の変更を入れました。

- [packages/webrtc/src/media/track.ts:448](review-diff:packages/webrtc/src/media/track.ts:448) で `notifySourceChanged(header, { timestampStep })` を追加しました。`timestampStep` は 0〜2^32-1 の整数で、範囲外は `RangeError` です。
- [packages/webrtc/src/media/rtpSender.ts:861](review-diff:packages/webrtc/src/media/rtpSender.ts:861) の `switchSourceFromWritten` は、ステップを「最後に書き込まれたパケット」から数えます。ペーシングのキューに残っていて切り替えで捨てられるパケットがあっても、切り替えのたびに実時間より遅れていくことはありません。
- [packages/webrtc/src/media/sender/writtenTimeline.ts:1](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:1) の `WrittenRtpTimeline` は新規クラスです。「書き込まれた入力タイムスタンプ」と「実際に送った出力タイムスタンプ」の差からオフセットを学びます。

`timestampStep` を省略したときは従来どおりで、最後に送ったパケットの次（step 1）から続きます。`RTCRtpSender.replaceRTP` の意味も変えていません。

### 3.4 polyfill の `replaceSource`

[packages/webrtc/src/polyfill/registers/mp4Webm.ts](review-diff:packages/webrtc/src/polyfill/registers/mp4Webm.ts) は、`createMp4WebmRegister()` の戻り値を `Mp4WebmRegister` にしました。`replaceSource(source, { signal })` で、動作中のトラックを止めずに再生ファイルを切り替えられます。

- 切り替え後も、シーケンス番号・タイムスタンプ・VP8 PictureID が続きます。最初の映像フレームはキーフレームです。
- 失敗時（`NotFoundError` / `OverconstrainedError` / `NotReadableError` / `AbortError`）は、現在のソースを再生し続けます。
- `prepare` に失敗した register を、あとで `prepare` が成功したときに再び選べるようにしました。

### 3.5 サンプルアプリ

- [examples/mediachannel/remote_player/server.ts](review-file:examples/mediachannel/remote_player/server.ts) は、WebSocket でシグナリングします。接続ごとにプレイヤーを 1 つ作り、`player.mediaStream` を `addTransceiver` に渡します。接続か WebSocket が閉じたら `player.stop()` を呼びます。
- [examples/mediachannel/remote_player/index.html](review-file:examples/mediachannel/remote_player/index.html) はビルド不要のページです。総再生時間、現在位置、シークバー、play / pause、要求位置と実際の位置の表示があります。
- [examples/mediachannel/remote_player/README.md](review-file:examples/mediachannel/remote_player/README.md) に、メッセージ仕様と実行手順を書きました。
- [examples/e2e/tests/mediachannel/remotePlayer.test.ts](review-file:examples/e2e/tests/mediachannel/remotePlayer.test.ts) は、Chromium を使う E2E テストです。

DataChannel のメッセージは JSON です。

| 方向 | メッセージ |
| --- | --- |
| Node → ブラウザ | `metadata`（duration / hasAudio / hasVideo）、`position`（250 ms ごと、状態変化時）、`seeked`（requested / actual）、`ended`、`error` |
| ブラウザ → Node | `seek`（position, 秒）、`play`、`pause` |

不正なメッセージには `error` を返し、サーバーは落ちません。

## 4. 判断理由

- **キーフレーム精度の seek にした理由**: 任意位置への seek は再エンコードが必要です。werift は PLI / FIR にも応答できません（ファイルにはエンコーダーがありません）。対向がすぐデコードできることを優先し、`actual` を返して UI が実際の位置を表示できるようにしました。
- **`timestampStep` を新設した理由**: 既存の `replaceRTP` は「最後に送ったパケット」から数えるため、ペーシングで滞留したパケットが切り替えで捨てられるたびに、実時間より遅れていきます。ファイルプレイヤーは seek / pause のたびに切り替えるので、この遅れが累積します。
- **polyfill とエンジンを共有した理由**: ファイル再生ロジックを 2 か所に持つと、コーデック判定やキーフレーム処理がずれます。
- **プレイヤーを接続ごとに作る理由**: 位置はタブごとに独立します。コントロールプレーンの形式はアプリ側の自由です。

## 5. レビュアーが確認すべき点・リスク

- **公開 API の追加**
  - `werift/nonstandard`: `createRemoteMediaPlayer` と関連型。
  - `MediaStreamTrack.notifySourceChanged` の第 2 引数（省略可）。
  - `createMp4WebmRegister` の戻り値型（`Mp4WebmRegister`）。
  - [changelog.md](review-diff:changelog.md) と `docs/polyfill/guide.md` を更新済みです。
- **`userMedia.ts` から `playbackEngine.ts` への大規模な移動**: 既存 polyfill の挙動が変わっていないかを重点的に見てください。関連テストは `polyfillMp4WebmReplaceSource*.test.ts` です。
- **`RTCRtpSender.sendRtp` の変更**: `stopped` の判定を、書き込み記録（`writtenTimeline.written`）より前に出しました。ダイレクション抑止で捨てられるパケットも「書き込まれた」として数えます。
- **制約**
  - Opus はステレオのみです（mono はチャンネル検査で失敗します）。これは polyfill の register と同じ制約です。
  - Cues のない WebM は seek できますが、毎回ファイルを走査するため遅くなります。
  - `pause()` → `play()` は直前のキーフレームから再開するので、少し巻き戻って再生されます。
- **README の説明と実装のずれ**: 長い仕様記述が README と changelog にあります。changelog のリリースノートは 1 項目が非常に長いので、読みやすさの観点で確認してください。
- **作業ツリーの状態**: 作業ツリーに `packages/ice/doc/*` などの未コミット削除が見えます。本チケットの差分ではありません。

## 6. 検証結果

この文書の作成時に、変更の核に絞って次を実行しました。

```
cd packages/webrtc
npx vitest run tests/nonstandard/remoteMediaPlayer.test.ts \
  tests/media/writtenTimeline.test.ts \
  tests/media/notifySourceChanged.test.ts \
  tests/media/rtpSender.test.ts
→ 4 ファイル / 151 テスト すべて成功
```

次は、この文書の作成では実行していません。チケットのチェックリストにある項目で、本文書は結果を保証しません。

- `npm run type`
- `npm run test:small`
- `npm run doc:check`
- `npm run test:types --workspace import-test`
- `npm run examples:e2e`（Chromium での E2E）
