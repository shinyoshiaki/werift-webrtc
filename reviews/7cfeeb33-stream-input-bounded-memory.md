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

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/nonstandard/fileInput.acceptance.test.ts](review-file:packages/webrtc/tests/nonstandard/fileInput.acceptance.test.ts) の 4 件で、実際のプレイヤーと polyfill の register を使い、「ファイルの大きさに比例して読まない・持たない」ことを確かめます。

| テスト | 確認すること |
| --- | --- |
| remote stream | 6 秒の MP4 で、作成時に読むのは 1/10 未満。先頭のキーフレームから送り始めた時点でも半分未満 |
| remote source | 20 秒の WebM を中ほどへシークすると、結果は `buffer` 入力と同じで、読むのは半分未満 |
| polyfill stream / path | 128 MiB のファイルを再生・ループしても、GC 後の `arrayBuffers` の増加は `FILE_CACHE_BYTES × 2 + 16 MiB` 未満 |

実行は `cd packages/webrtc && npx vitest run tests/nonstandard/fileInput.acceptance.test.ts` で、約 4 秒です。10 回続けて実行し、すべて通りました。develop の挙動に戻す書き換え（stream を最後まで読む、source で全体を読む、全チャンクをメモリに持つ、`readFile()`）を 1 か所ずつ入れると、対応する 1 件だけが落ちます。記録はチケットの 8 章にあります。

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

[packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:146](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:146) の `FILE_CACHE_BYTES`（1 MiB）と、[packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:156](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:156) の `SEQUENTIAL_CACHE_BYTES`（16 MiB）が、メモリ上限の核です。差分は [packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts) にあります。

`createInput` / `createRangeInput` は入力ごとに mediabunny の source を選びます。

| 入力 | source | キャッシュ上限 |
| --- | --- | --- |
| `path` | `FilePathSource` | `FILE_CACHE_BYTES` |
| `buffer` | `BufferSource`（コピーなし） | 参照のみ |
| `source` | `CustomSource`（`fileSystem` プロファイル） | `FILE_CACHE_BYTES`、要求中のデータを除く |
| `stream` | `ReadableStreamSource` | `SEQUENTIAL_CACHE_BYTES` |

### 3.2 リモートプレイヤーの公開 API

[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:23](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:23) に `RemoteMediaPlayerRangeSource` を追加しました。[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:193](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:193) の `createRemoteMediaPlayer` は、`stream` のときに先頭パケットを先読みし、作成失敗時は `engine.stop()` で後片付けします。`stream` では `seek()` が `NotSupportedError`、`loop: true` が `TypeError` になります（[packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:470](review-file:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts:470)）。入力が 0 個または 2 個以上の場合と、`size` / `read` が不正な場合も `TypeError` です。全体の差分は [packages/webrtc/src/nonstandard/remoteMediaPlayer.ts](review-diff:packages/webrtc/src/nonstandard/remoteMediaPlayer.ts) です。

### 3.3 一時ファイル（ポリフィル stream）

[packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:1](review-file:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts:1) は新規ファイルです。`spoolStream` はストリームを unlink 済みの一時ファイルへ書き出し、先頭 64 KiB を `head` に保持します。`SpooledFile` は参照カウントを持ち、最後の参照が閉じたときにハンドルを閉じます。`replaceSource()` の切り替え中も、古いプレイヤーが読み終わるまで閉じません。`toBuffer` は `ArrayBuffer` / `SharedArrayBuffer` をコピーせずに参照します。差分は [packages/webrtc/src/nonstandard/userMedia/spooledFile.ts](review-diff:packages/webrtc/src/nonstandard/userMedia/spooledFile.ts) です。

### 3.4 ポリフィルの register

[packages/webrtc/src/polyfill/registers/mp4Webm.ts:539](review-file:packages/webrtc/src/polyfill/registers/mp4Webm.ts:539) の `resolveFile` は、`path` を `readFile()` せず `path` のまま渡します。`binary` はコピーせず、`stream` は `spoolStream` を通します。失敗は `mapStreamError` で、中断なら `AbortError`、書き出せなければ `NotReadableError` になります。差分は [packages/webrtc/src/polyfill/registers/mp4Webm.ts](review-diff:packages/webrtc/src/polyfill/registers/mp4Webm.ts) と [packages/webrtc/src/polyfill/sourceIo.ts](review-diff:packages/webrtc/src/polyfill/sourceIo.ts) です。

### 3.5 レビュー後の修正

- **順次入力の再開**：最初のセグメント開始前に pause しても、微小な再生位置で末尾を探索せず先頭から開始します。開始後は次のキーフレームへ進み、パケットが残っていない場合は送信済みパケットの終端を位置として ended になります。[playbackEngine.ts:539](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:539)、[playbackEngine.ts:680](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:680)、[回帰テスト](review-file:packages/webrtc/tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts)
- **範囲読みの後始末**：要求範囲を読み終えたストリームを cancel し、Input の破棄時にも残りを閉じます。Node 互換ストリームも受け付けます。[playbackEngine.ts:1258](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:1258)、[source のテスト](review-file:packages/webrtc/tests/nonstandard/remoteMediaPlayerSource.test.ts)
- **一時ファイルの寿命と種類判定**：`stop()` / uninstall 後も再利用のため一時ファイルを保持します。不要になった register は `dispose()` で明示的に閉じます。遅延切り替え時の WebM 種類判定は Segment 直下をたどり、SeekHead 内の ID を Tracks と誤認しません。[mp4Webm.ts:301](review-file:packages/webrtc/src/polyfill/registers/mp4Webm.ts:301)、[mp4Webm.ts:672](review-file:packages/webrtc/src/polyfill/registers/mp4Webm.ts:672)、[spool のテスト](review-file:packages/webrtc/tests/nonstandard/polyfillMp4WebmSpool.test.ts)
- **H.264 再生**：サンプルはファイルのコーデックを提示し、H.264 の互換性は profile で判定します。ファイルの level が answer より高くても送信を続け、debug ログに出します。受信側がデコードできない可能性があります。[server.ts](review-diff:examples/mediachannel/remote_player/server.ts)、[codecCompatibility.ts:80](review-file:packages/webrtc/src/media/codecCompatibility.ts:80)、[playbackEngine.ts:1436](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:1436)

### 3.6 テストと文書

- 新規テスト：`fileInputMemory.test.ts`（256 MiB の仮想ファイルで GC 後の `arrayBuffers` を確認）、`polyfillMp4WebmSpool.test.ts`、`remoteMediaPlayerSource.test.ts`、`remoteMediaPlayerStream.test.ts`
- テスト共通部品：[packages/webrtc/tests/nonstandard/remoteMediaPlayerTestUtils.ts](review-diff:packages/webrtc/tests/nonstandard/remoteMediaPlayerTestUtils.ts)
- PBT：[remotePlayerSeek](review-diff:packages/webrtc/tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts)（`source.read` の戻り値の型も seed から選ぶ）、[remotePlayerStream](review-file:packages/webrtc/tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts)（任意の位置での pause → play）、[spooledFile](review-file:packages/webrtc/tests/pbt/spooledFile/spooledFileProperty.test.ts)（一時ファイルの書き出しと参照数）、[h264ProfileLevel](review-file:packages/webrtc/tests/pbt/h264ProfileLevel/h264ProfileLevelProperty.test.ts)（profile / level の比較）。置き換えた例示テストは、各ファイルの固定ケースに移しました（チケット 9 章）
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
- `source` の `fileSystem` 先読みは読み込み量の比較で選択しました。HTTP Range 等の往復遅延を入れた性能は未測定です。werift の MediaRecorder が書く Cues を SeekHead が参照しない WebM は、長さの取得で全体を読む場合があります。別サブタスク `05aa47c2-df26-4e51-8693-a0cf388a6079` で扱います。
- `dispose()` を呼ばず register を手放すと、一時ファイルは GC まで残り、警告が出る可能性があります。
- 新しい公開型 `RemoteMediaPlayerRangeSource`、`source` オプションが `doc/` と一致しているかを確認してください。
- AGENTS.md の規約（モジュールスコープの状態を持たない、monkey-patch をしない）に反していないか。`moduleState.test.ts` と `monkeyPatch.test.ts` で確認します。

## 6. 検証結果

チケットの現在の `reviewStatus` は **approved**（2026-12-09 のレビュー）。レビュー担当は対象 19 ファイル・390 テストと `npm run type` の成功を報告しています。そのレビューではテスト一式、E2E、`doc:check`、`test:types` は実行していません。

実装担当の報告では、最終修正後に webrtc の型検査とテスト（177 ファイル成功、5 スキップ）、`test:types`、`npm run doc` が成功しています。以前の `remotePlayerSeek` の deep PBT は 300 シード成功です。`doc:check` は未実行と報告されています。

Chrome での一時的な Big Buck Bunny E2E では、MP4 と werift の書き出し部で再構成した WebM の各 3 地点でシーク後の再生進行を確認したと報告されています。WebM は `path` 入力であり、実際の通信を録画したファイルや `source` 入力、Firefox は未確認です。MP4 の常設 E2E も追加されています。[remotePlayer.test.ts](review-file:examples/e2e/tests/mediachannel/remotePlayer.test.ts)

256 MiB のメモリ測定は大半が末尾パディングで、実際の再生範囲は約 130 KB です。全体読みの差は示しますが、キャッシュ上限そのものの測定としては限定的です。キャッシュ選定の測定条件は [playbackEngine.ts:135](review-file:packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts:135) を参照してください。

承認レビューには、`packetEnd` の TSDoc の位置と `source.read` の長すぎるストリームに関する説明のずれが軽微な残事項として記録されています。サイズ不明の Segment を持つ ffmpeg の実データも未確認です。この文書の更新時にはテスト・ビルドを再実行していません。
