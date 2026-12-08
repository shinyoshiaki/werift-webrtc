---
ide:
  viewer: review-document
  version: 1
  title: "stream 入力のメモリ上限化 レビューガイド"
  dock: right
  baseCommit: "91ad6b8455afa2cc3a0417193aa50cc0f36b4a59"
---
# createRemoteMediaPlayer / ポリフィルの stream 入力のメモリ上限化 — レビューガイド

## 1. 概要

ファイル再生の入力（`path` / `buffer` / `stream` / 新規 `source`）で、werift が持つメモリをファイルの大きさに依存しない上限に抑えました。従来の `stream` 入力は最後まで読んで 1 つの `Buffer` にしていたため、メモリ使用量がファイルサイズに比例し、読み終わるまで再生を始められませんでした。

`createRemoteMediaPlayer({ stream })` は先頭から必要な分だけ順に読んで捨てるので、ヘッダーを読んだ時点で再生を始められます。この入力ではシークとループはできません。ポリフィルの `createMp4WebmRegister({ stream })` は、ストリームを unlink 済みの一時ファイルへ書き出します。ループと再取得はこれまでどおり使えます。リモート側には、GCS / S3 / HTTP Range 向けに `source: { size, read(start, end) }` を追加しました。

## 2. 修正前の問題と修正後の仕組み

<div style="display:flex;gap:12px;flex-wrap:wrap;font:12px monospace">
<div style="flex:1;min-width:300px;border:1px solid #c0392b;border-radius:6px;padding:8px">
<b style="color:#c0392b">Before: stream</b><br>
stream → チャンクをすべてため込む → Buffer.concat() → <span style="color:#c0392b">メモリ = ファイル全体</span> → Input(BufferSource) → 再生開始<br>
<span style="color:#c0392b">読み終わるまで再生できない</span>
</div>
<div style="flex:1;min-width:300px;border:1px solid #27ae60;border-radius:6px;padding:8px">
<b style="color:#27ae60">After: stream / source / path</b><br>
stream → ReadableStreamSource(maxCacheSize = 16 MiB) → demuxer が必要な分だけ読む → <span style="color:#27ae60">メモリ ≦ 上限</span> → ヘッダー読了で再生開始<br>
source → CustomSource.read(start, end)（範囲読み）／ path → FilePathSource(1 MiB)
</div>
</div>

凡例：赤は問題のある経路、緑は修正後の経路です。リモートの `stream` は一度しか読めない入力として扱い、シークとループを禁止して一定のメモリで読みます。ポリフィルの `stream` は一時ファイルに書き出すので、ループと再取得が可能です。

## 3. 主要変更

### 3.1 入力ごとの Input 生成

[packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:135](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:135) の `FILE_CACHE_BYTES`（1 MiB）と、[packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:147](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:147) の `SEQUENTIAL_CACHE_BYTES`（16 MiB）が、メモリ上限の核です。差分は [packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts) にあります。

`createInput` / `createRangeInput` は入力ごとに mediabunny の source を選びます。

| 入力 | source | キャッシュ上限 |
| --- | --- | --- |
| `path` | `FilePathSource` | `FILE_CACHE_BYTES` |
| `buffer` | `BufferSource`（コピーなし） | 参照のみ |
| `source` | `CustomSource`。`profile` が network なら `RANGE_CACHE_BYTES` | 入力ごとに専用の `AbortController` を持つ |
| `stream` | `ReadableStreamSource` | `SEQUENTIAL_CACHE_BYTES` |

### 3.2 リモートプレイヤーの公開 API

[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:23](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:23) に `RemoteMediaPlayerRangeSource` を追加しました。[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:193](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:193) の `createRemoteMediaPlayer` は、`stream` のときに先頭パケットを先読みし、作成失敗時は `engine.stop()` で後片付けします。`stream` では `seek()` が `NotSupportedError`、`loop: true` が `TypeError` になります（[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:470](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:470)）。入力が 0 個または 2 個以上の場合と、`size` / `read` が不正な場合も `TypeError` です。全体の差分は [packages/webrtc/src/nonstandard/remoteMediaPlayer.ts](review-diff:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts) です。

### 3.3 一時ファイル（ポリフィル stream）

[packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:1](review-file:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:1) は新規ファイルです。`spoolStream` はストリームを unlink 済みの一時ファイルへ書き出し、先頭 64 KiB を `head` に保持します。`SpooledFile` は参照カウントを持ち、最後の参照が閉じたときにハンドルを閉じます。`replaceSource()` の切り替え中も、古いプレイヤーが読み終わるまで閉じません。`toBuffer` は `ArrayBuffer` / `SharedArrayBuffer` をコピーせずに参照します。差分は [packages/webrtc/src/nonstandard/userMedia/spooledFile.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts) です。

### 3.4 ポリフィルの register

[packages/webrtc/src/polyfill/registers/mp4Webm.ts:505](review-file:packages/webrtc/src/polyfill/registers/mp4Webm.ts:505) の `resolveFile` は、`path` を `readFile()` せず `path` のまま渡します。`binary` はコピーせず、`stream` は `spoolStream` を通します。失敗は `mapStreamError` で、中断なら `AbortError`、書き出せなければ `NotReadableError` になります。差分は [packages/webrtc/src/polyfill/registers/mp4Webm.ts](review-diff:packages/webrtc/src/polyfill/registers/mp4Webm.ts) と [packages/webrtc/src/polyfill/sourceIo.ts](review-diff:packages/webrtc/src/polyfill/sourceIo.ts) です。

### 3.5 テストと文書

- 新規テスト：`fileInputMemory.test.ts`（256 MiB の仮想ファイルで GC 後の `arrayBuffers` を確認）、`polyfillMp4WebmSpool.test.ts`、`remoteMediaPlayerSource.test.ts`、`remoteMediaPlayerStream.test.ts`
- テスト共通部品：[packages/webrtc/tests/nonstandard/remoteMediaPlayerTestUtils.ts](review-diff:packages/webrtc/tests/nonstandard/remoteMediaPlayerTestUtils.ts)
- PBT：[packages/webrtc/tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts](review-diff:packages/webrtc/tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts)
- 文書：[changelog.md](review-diff:changelog.md)、[examples/mediachannel/remote_player/README.md](review-file:examples/mediachannel/remote_player/README.md)、[docs/polyfill/guide.md](review-diff:docs/polyfill/guide.md)、`doc/_media/README.md`

## 4. 判断理由

- **リモートの `stream` は一時ファイルにしませんでした。** リモートプレイヤーはシークが主用途で、ディスクの書き込みも増えます。一度しか読めない入力として順次読みに限定し、シークが要る場合は `path` / `buffer` / `source` を使う方針にしました。
- **ポリフィルの `stream` は一時ファイルにしました。** リリース済みの API で、ループと再取得の挙動を保つ必要があります。
- **`createRemoteMediaPlayer` は未リリースです。** `changelog.md` の Unreleased にあるため、`stream` の意味を変えても既存の利用者には影響しません。
- **一時ファイルは unlink 済みにしました。** 対応環境は Unix 系だけなので、開いたファイルは閉じるまで読み書きできます。これでプロセスが落ちてもファイルが残りません。

## 5. レビュアーが確認すべき点・リスク

- ポリフィル `stream` の挙動変更：メモリの代わりに `tmpdir()` へ一時ファイルを書きます。ディスクが書けない環境では `NotReadableError` になります（`path` / `binary` を勧めるメッセージ）。
- リモート `stream`：`moov` が末尾の MP4 や、キャッシュ上限を超えるキーフレーム間隔のファイルは再生できません。その場合は `path` / `buffer` / `source` を勧めるエラーになります。
- キャッシュ上限の値（1 MiB / 16 MiB）の根拠は、チケット 4.7 の手順と TSDoc にあります。値の妥当性を確認してください。
- 新しい公開型 `RemoteMediaPlayerRangeSource`、`source` オプションが `doc/` と一致しているかを確認してください。
- AGENTS.md の規約（モジュールスコープの状態を持たない、monkey-patch をしない）に反していないか。`moduleState.test.ts` と `monkeyPatch.test.ts` で確認します。

## 6. 検証結果

この文書の作成担当は、テスト・ビルド・型検査を**実行していません**。確認したのは、差分とチケット（`docs/tickets/TICKET-ticket-7cfeeb33-b43f-4974-8550-bc33e54e8dbc.md`）の完了条件、および `review-document validate` の結果だけです。

チケットが要求する検証は次のとおりです。

- `cd packages/webrtc && npm run type && npm test`
- `npm run pbt:deep --workspace packages/webrtc`（`remotePlayerSeek` suite）
- `npm run doc:check`、`npm run test:types --workspace import-test`、`npm run format`

結果は CI または前段のレビュー結果で確認してください。
