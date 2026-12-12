## 概要

`createRemoteMediaPlayer({ stream })` とポリフィルの `createMp4WebmRegister({ stream })` は、`stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。ポリフィルの `path` 入力も、開くたびにファイル全体を読みます。

このチケットでは、**ファイル再生のすべての入力で、werift が持つメモリをファイルの大きさに依存しない上限に抑えます**。入力は役割ごとに 1 つにします。

| 役割 | リモート（`createRemoteMediaPlayer`） | ポリフィル（`createMp4WebmRegister`） |
| --- | --- | --- |
| ローカルファイル | `path`：必要な範囲だけ読む | `path`：必要な範囲だけ読む（`readFile()` をやめる） |
| リモートのファイル（GCS / S3 / HTTP Range） | `source: { size, read(start, end) }`（新規） | 対象外 |
| メモリ上のデータ | `buffer`：コピーせず参照する | `binary`：コピーせず参照する |
| 一度しか読めないストリーム | `stream`：先頭から必要な分だけ順に読んで捨てる。シーク・ループ不可 | `stream`：一時ファイルへ書き出して読む（ループ・再取得のため） |

確認したコミット：develop `d8080cfd`。依存：`mediabunny` 1.62.1。

---

## 1. 目的と背景

### 目的

- プレイヤー 1 つあたりのメモリを、入力によらずファイルの大きさに依存しない上限に抑える。プレイヤーを多数作っても「プレイヤー数 × 上限」で見積もれるようにする。
- クラウドストレージ上の長い録画を、全体をダウンロードせずに再生・シークできるようにする。
- ストリームしか渡せない場合でも、一定のメモリで、ヘッダーを読んだ時点から再生できるようにする。

### 背景

- `RemoteMediaPlayerSource` の TSDoc（`remoteMediaPlayer.ts` 16 行目〜）にあるとおり、`stream` を最後まで読むのは「シークにランダムアクセスが要る」ための意図した動作です。ただし、ランダムアクセスできる入力はローカルの `path` しかありません。
- `createRemoteMediaPlayer` は未リリース（`changelog.md` の Unreleased にあり、どのタグにも含まれない）なので、`stream` の意味を変えても既存の利用者への影響はありません。ポリフィルの `stream` はリリース済みなので、ループ・再取得の挙動を保ちます。
- mediabunny 1.62.1 の `FilePathSource` / `CustomSource` / `ReadableStreamSource` は、どれもキャッシュの上限（`maxCacheSize`）を指定できます。
- 対応環境は Unix 系だけなので、「開いたファイルを unlink しても閉じるまで読み書きできる」性質を使えます。

---

## 2. 現在の実装（調査結果）

### 2.1 コードの要点

| 場所 | 内容 |
| --- | --- |
| `remoteMediaPlayer.ts` 16〜31 行目 / 末尾 | 入力は `path` / `buffer` / `stream` のどれか 1 つ（`assertSingleSource()`） |
| `remoteMediaPlayer.ts` 119〜143 行目 | `createReplayableSource()` → `openPlaybackSession(..., { seekable: true })` → `PlaybackEngine`（`keepSessionOnEnd: true`）→ `engine.duration()`（`input.computeDuration()`） |
| `playbackEngine.ts` 37〜52 行目 | `UserMediaSource`（3 種）、`ReplayableUserMediaSource`（`path` / `buffer`） |
| `playbackEngine.ts` 991〜1031 行目 | `createReplayableSource()` は `stream` を `readStreamToBuffer()` で読む。`createInput()` は `path` + `seekable` → `FilePathSource`、`path` + 非シーク → `readFile()` + `BufferSource`、`buffer` → `BufferSource` |
| `playbackEngine.ts` 1043〜1085 行目 | `readStreamToBuffer()` はチャンクをためて `Buffer.concat()`（上限・`AbortSignal` なし）。`toBuffer()` は `ArrayBuffer` を `Buffer.from(new Uint8Array(value))` でコピーする |
| `userMedia.ts` | `createFileMediaPlayer`（ポリフィル用）は `seekable: false`、`keepSessionOnEnd: false`。ループ・再開のたびに `Input` を開き直し、`path` なら毎回 `readFile()` |
| `polyfill/registers/mp4Webm.ts` | `resolveFile()` が `stream` を `readEntireStream()`（`sourceIo.ts` 367 行目、`signal` 対応、`Buffer.concat()`）で読み、結果を `resolvedFile`（104 行目）に `replaceSource()` まで保持する（`stop()` は終端ではない）。コンテナ判定（`containerOf()`）は先頭 4 バイトか拡張子 |
| `polyfill/sourceIo.ts` | `toBuffer()` が `ArrayBuffer` をコピーする。`readEntireStream()` の利用は `resolveFile()` だけ |

- `PlaybackEngine` は同じ `source` から `Input` を何度も開き直します（`getOrCreateSession()`、604 行目〜）。
- `playbackEngine.ts` は mediabunny の型を参照する内部モジュールです。公開 API に mediabunny の型を出してはいけません。

### 2.2 mediabunny 1.62.1 の入力ソース

| クラス | 特徴 | 用途 |
| --- | --- | --- |
| `BufferSource` | 渡された `Buffer` を直接読む。キャッシュなし | `buffer` / `binary` |
| `FilePathSource` | ファイルハンドルから範囲を読む。キャッシュ既定 8 MiB、64 KiB 単位のプリフェッチ | `path` |
| `CustomSource` | `getSize()` と `read(start, end)`（`end` は排他、`Uint8Array` か `ReadableStream` を返す。長さ違いはエラー）。並列 2、キャッシュ既定 8 MiB。`network` プリフェッチは読み先を最大 8 MiB ずつ広げる。`Input.dispose()` で `dispose` が呼ばれ、読み途中のストリームは cancel される | `source`、ポリフィルの一時ファイル |
| `ReadableStreamSource` | 要求された位置までしかストリームを読まない（背圧）。最後に要求された位置から `maxCacheSize`（既定 32 MiB）より後ろを捨て、捨てた範囲を読むと「already-evicted」エラー | リモートの `stream` |

キャッシュとは別に、demuxer のインデックス（MP4 のサンプルテーブルなど）がファイルの長さに比例してメモリを使います。メディアデータよりずっと小さいので上限の対象外とし、測定値だけを記録します。

### 2.3 順に読む場合に末尾・後方を読む箇所

RTP の送信（`TrackPlaybackRunner`、671 行目〜）は `sink.packets()` で先頭から順に読むだけですが、次の処理は末尾や後方を読みます。

| 箇所 | 読む位置 |
| --- | --- |
| `PlaybackEngine.duration()`（182 行目）→ `computeDuration()` | ファイルの末尾 |
| `planSegment(位置)` → `audioLeadPacket()`（482 行目〜）の `getPacket(Number.MAX_VALUE)` | 動画の最後のパケット。`RemoteMediaPlayerImpl.play()` は最初の再生でも位置 `0` を渡すので通る |
| `seek()` / 一時停止後の `play()`（`planSegment(位置)`） | 位置以前のキーフレーム（読み位置より後方になり得る） |
| `getOrCreateSession()`、ループ、`ended` 後の `play()` | 先頭から開き直す |

コンテナの条件：

- **MP4**：`moov` が `mdat` より後ろにあるファイル（mediabunny `Mp4OutputFormat` の既定。テストの `createH264Mp4()`、`remoteMediaPlayerTestUtils.ts` 207 行目も同じ）は、順に読むと「already-evicted」エラーになる。使えるのは faststart か断片化 MP4 だけ。
- **WebM**：順に読める。サイズ不明のソースでは Cues を探さないので、Cues / Duration のない werift `MediaRecorder` の `stream` 出力も使える。
- **インターリーブ**：音声と動画は別々の `EncodedPacketSink` で同じ `Input` を読む。読み位置の差がキャッシュの上限を超えると遅れている側がエラーになる。

### 2.4 テストと文書

- `stream` で `createRemoteMediaPlayer` を開くテストはない。共通 Arrange は `tests/nonstandard/remoteMediaPlayerTestUtils.ts`、シークの性質テストは `tests/pbt/remotePlayerSeek/`。
- メモリ測定には `tests/memleak/heapUtils.ts` の `forceGcAndSettle()` が使える（`--expose-gc` なしでも GC できる）。
- 関連文書：`README.md`（133・148 行目）、`changelog.md`（Unreleased）、`docs/polyfill/guide.md`（344 行目〜）、`examples/mediachannel/remote_player/README.md`。

---

## 3. 問題

1. **メモリ**：`stream`（リモート・ポリフィル）とポリフィルの `path` で、プレイヤーごとにファイル全体がメモリに載る。`Buffer.concat()` の間は約 2 倍（2 Mbps・1 時間の録画なら約 900 MB、読み込み中は約 1.8 GB。コードからの見積もり）。`ArrayBuffer` 入力も不要なコピーが 1 つできる。
2. **待ち時間**：`createRemoteMediaPlayer()` はダウンロードが終わるまで resolve しない。
3. **中断できない**：`createRemoteMediaPlayer` の `stream` は最後まで読むまで止められない。新しい設計ではヘッダーしか読まないので、利用者がストリームを閉じれば作成も止まる（ポリフィルは既存の `signal` で止められる）。

---

## 4. 設計

### 4.1 方針

- ファイルの大きさに比例するメモリを werift が持たない。メディアデータは、利用者の `Buffer`（参照のみ）か、上限つきの mediabunny のキャッシュにだけ置く。
- 入力は役割ごとに 1 つにする。同じ役割の入力を 2 つ作らない（たとえばリモートの `stream` でシークしたい場合は、利用者がファイルに書いて `path` を使うか、`source` を使う）。
- キャッシュの上限は入力の種類ごとに 1 つの内部定数にする（公開しない）。
- 背圧を効かせ、werift の中で読み込みが先行してたまる箇所を作らない。
- 新しい公開オプションは `source` だけにする。中断はストリームや `read` の持ち主（利用者）が行い、上限・一時ディレクトリは利用者のストリームのラッパーや `TMPDIR` で足りるので、`signal` / `maxBytes` / `tempDirectory` は追加しない。

### 4.2 入力ごとの設計

| 経路 | 現在 | 新しい実装 | werift のメモリ上限 | ディスク | 作成までの待ち | シーク / ループ |
| --- | --- | --- | --- | --- | --- | --- |
| リモート `path` | キャッシュ 8 MiB | `FilePathSource` | `FILE_CACHE_BYTES` | なし | ヘッダー | 可 |
| リモート `source`（新規） | なし | `CustomSource` | `RANGE_CACHE_BYTES` + 読み途中の要求分 | なし | ヘッダー（+ Cues） | 可 |
| リモート `buffer` | 利用者の `Buffer`（`ArrayBuffer` はコピー） | `BufferSource`（コピーなし） | 0 | なし | なし | 可 |
| リモート `stream` | 全体（読み込み中 2 倍） | `ReadableStreamSource` | `SEQUENTIAL_CACHE_BYTES` + 1 チャンク | なし | ヘッダー | 不可（前方への再開のみ） |
| ポリフィル `path` | 開くたびに全体 | `FilePathSource` | `FILE_CACHE_BYTES` | なし | ヘッダー | ループ可 |
| ポリフィル `binary` | 利用者の `Buffer`（`ArrayBuffer` はコピー） | `BufferSource`（コピーなし） | 0 | なし | なし | ループ可 |
| ポリフィル `stream` | 全体（2 倍）、`replaceSource()` まで保持 | 一時ファイル → `CustomSource` | 1 チャンク + `FILE_CACHE_BYTES` | 全体（`replaceSource()` まで） | ストリームの終わり | ループ可 |

`replaceSource()` の切り替え中は新旧 2 つの `Input` が開くため、上限は 2 つ分になります（現在と同じ）。

内部の入力の種類（`ReplayableUserMediaSource` など）は `path` / `buffer` / `range` / `sequential` の 4 つにします。ポリフィルの一時ファイルは `range`（`read` がファイルハンドルから読む）として表し、専用の種類を作りません。

### 4.3 `source`：範囲読み込み（リモート）

```ts
/** Random-access input such as GCS, S3 or HTTP Range reads. */
export interface RemoteMediaPlayerRangeSource {
  /** Size of the whole file in bytes (non-negative integer). */
  size: number;
  /**
   * Bytes `[start, end)` (end exclusive). Return exactly `end - start` bytes.
   * `signal` aborts when the player stops.
   * May be called again for the same range (the player reopens the file).
   */
  read(
    start: number,
    end: number,
    options: { signal: AbortSignal },
  ): Promise<Uint8Array | ReadableStream<Uint8Array> | Readable>
    | Uint8Array | ReadableStream<Uint8Array> | Readable;
}

export type RemoteMediaPlayerSource =
  | { path: string; buffer?: never; stream?: never; source?: never }
  | { buffer: ...; path?: never; stream?: never; source?: never }
  | { stream: ...; path?: never; buffer?: never; source?: never }
  | { source: RemoteMediaPlayerRangeSource; path?: never; buffer?: never; stream?: never };
```

- `assertSingleSource()` に `source` を加える。`size` が非負整数でない、`read` が関数でない場合は `TypeError`。
- `read` が返した Node `Readable` は `Readable.toWeb()` で変換する（GCS の `createReadStream`、S3 の `Body` をそのまま返せる）。ストリームで返すと一時メモリが少ないので、TSDoc でストリームを勧める。
- TSDoc に `end` が排他であることと、GCS（`end` 包含）・S3 / HTTP（`Range: bytes=start-(end-1)`）との対応を書く。
- 内部：`createInput()` は開くたびに新しい `CustomSource` を作る。
  - `read` に渡す `signal` は `Input` ごとの `AbortController` のもので、`dispose` で abort する。
  - `handleUnhandledError: () => undefined`、`maxCacheSize: RANGE_CACHE_BYTES`。
  - `prefetchProfile` は `network` と `fileSystem` を 4.7 の測定で比べ、上限を守れる方を選ぶ（`network` は読み途中の要求分を含めて測る）。

### 4.4 `stream`：先頭から順に読む（リモート）

`stream` は、RTP の送信に必要な分だけを先頭から順に読み、読んだ分は捨てます。ディスクは使いません。

- 内部では一度だけ開ける `sequential` 入力として `ReadableStreamSource`（`Readable` は `Readable.toWeb()` で変換、`handleUnhandledError: () => undefined`、`maxCacheSize: SEQUENTIAL_CACHE_BYTES`）を作る。開き直しの経路に入ったら `InvalidStateError`。`createFileMediaPlayer` からは使えないよう、型で `createRemoteMediaPlayer` 専用にする。
- 上流は再生の速さで読まれるので、接続が再生中ずっと開くこと（署名付き URL の期限、アイドルタイムアウト）を TSDoc に書く。

| 操作 | 動き |
| --- | --- |
| `createRemoteMediaPlayer()` | ヘッダー（トラック、コーデック設定、最初のタイムスタンプ）を読んだら resolve。`computeDuration()` は呼ばない。この間にストリームが閉じられた・エラーになった場合は reject し、`Input` を破棄する |
| `duration` | `input.getDurationFromMetadata()`。なければ `Infinity` |
| 最初の `play()` | `planSegment(undefined)` で先頭から（末尾を読まない） |
| `pause()` → `play()` | 止めた位置以降の、動画は次のキーフレーム、音声はその時刻以降のパケットから（`sink.getNextKeyPacket()` を使う補助関数を追加）。停止中はストリームを読まない |
| `seek()` | `NotSupportedError` で reject。状態は変えない |
| `loop: true` | `TypeError` |
| 最後まで送った後 | `ended`。`play()` は `InvalidStateError` |
| `stop()` | `Input.dispose()` でストリームを cancel / destroy |

使えるファイルは WebM、faststart MP4、断片化 MP4。`moov` が末尾の MP4 やキャッシュの上限を超えるキーフレーム間隔のファイルは、「already-evicted」ではなく、`path` / `buffer` / `source` を勧めるメッセージのエラーにする（作成時に分かればその時点、分からなければ再生中の `onError`）。

### 4.5 `stream`：一時ファイル（ポリフィル）

ポリフィルのレジスタはループ・`stop()` 後の再取得・`replaceSource()` で入力を開き直すので、一度しか読めないストリームを一時ファイルに書き出します。

- `spoolStream(stream, signal)`（`nonstandard/userMedia/spooledFile.ts` など）：`os.tmpdir()` の下に `fs.mkdtemp()` で作ったディレクトリにファイルを `"w+"` で開き、直後にファイルとディレクトリを削除して `FileHandle` だけを持つ。チャンクを 1 つずつ書き、書き終わってから次を読む。終わったらサイズと先頭バイト（コンテナ判定用）を記録する。
- 中断（既存の `signal`）・ストリームのエラー・書き込みエラー（`ENOSPC` など）・unlink の失敗では、ストリームを閉じ（`destroy()` / `cancel()`）、`FileHandle` を閉じて reject する。エラーは従来どおり `AbortError` / `NotReadableError`。一時ファイルを作れない場合は、`path` / `binary` を勧めるメッセージの `NotReadableError` にする（メモリへのため込みには戻らない）。
- `SpooledFile` は参照カウントを持ち、`range` 入力（`read` は `fileHandle.read()`、`prefetchProfile: "fileSystem"`、`maxCacheSize: FILE_CACHE_BYTES`）として `createInput()` に渡す。`Input` を開くたびに `acquire()` し、`dispose` で `release()` する。レジスタも 1 つ持つ。0 で `FileHandle` を閉じる。
- `resolveFile()` の `stream` を `spoolStream()` にし、`readEntireStream()` は削除する（エラー変換の `mapStreamError()` は使い続ける）。
- `resolvedFile` を置き換える 3 か所（`commitReplacement()`、`switchLazily()`、`getPlayer()` で世代違いの結果を捨てる箇所）で、古い `SpooledFile` を手放す。古い `Input` は自分の参照を持つので、切り替え前には閉じない。
- `containerOf()` は記録した先頭バイトで判定する。

### 4.6 `path` と `buffer` / `binary`

- `createInput()` / `openPlaybackSession()` の `seekable` をなくし、`path` は常に `FilePathSource`（`handleUnhandledError: () => undefined`、`maxCacheSize: FILE_CACHE_BYTES`）で開く。ポリフィルの存在しない・読めないファイルは従来どおり `NotReadableError`。
- 2 つの `toBuffer()` を `nonstandard` 側の 1 つにまとめ、`ArrayBuffer` は `Buffer.from(arrayBuffer)`（共有）にする。`SharedArrayBuffer` を受け付けるかはテストで固定する。
- TSDoc に、`buffer` / `binary` は参照するだけなので再生中に書き換えないことを書く。

### 4.7 キャッシュの上限

- `FILE_CACHE_BYTES` / `RANGE_CACHE_BYTES` / `SEQUENTIAL_CACHE_BYTES` を `playbackEngine.ts` の `const` にする（初期値 8 / 8 / 32 MiB）。
- テスト行列（コンテナ × コーデック × キーフレーム間隔 × 音声・動画の有無。リモートの `stream` は faststart MP4 と WebM）で上限を半分ずつ下げ、「already-evicted」エラーも RTP の送信遅れも出ない最小値を探す。その約 2 倍（mediabunny の既定以下）を採用し、測定値と採用値を PR と定数の TSDoc に書く。

### 4.8 文書

- `remoteMediaPlayer.ts` の TSDoc：4.2 の表、`source` の範囲の対応と `read` が繰り返し呼ばれること、Cues のないファイルは `source` で読む量が増えること、`stream` の制限（シーク・ループ不可、使えるファイル、接続が開き続けること、シークが要るなら `path` / `source`）、`buffer` を参照すること。
- `docs/polyfill/guide.md`：`path` は範囲読み、`binary` は参照、`stream` は一時ファイル（`TMPDIR` の下、ディスクを `replaceSource()` まで使う）。
- `changelog.md` Unreleased：`createRemoteMediaPlayer` の項目に `source` と `stream` の挙動を書く（未リリースなので挙動の変更扱いにしない）。挙動の変更として、ポリフィルの `stream` が一時ファイルを使う、`path` が全体を読まない、`ArrayBuffer` をコピーしない。パッチリリース。
- `README.md`：範囲読み込みと、メモリがファイルの大きさに依存しないことに触れる。
- `examples/mediachannel/remote_player/README.md`：`fetch` の Range 要求で `source.read` を書く例（`server.ts` は変えない）。
- `npm run doc` で `doc/` を再生成する。

### 4.9 対象外

- ポリフィルへの `source` の追加、ポリフィルの `stream` を順に読む方式（レジスタは開き直しが要る）。
- ポリフィルの `stream` で、書き出しの途中から再生を始めること（`CustomSource` は最初にサイズが要る）。
- リモートの `stream` のループ・巻き戻し・前方へのシーク。
- `url` 入力（`UrlSource`）、キャッシュの上限の公開オプション化。
- demuxer のインデックスのメモリ削減。

---

## 5. 変更するファイル

| ファイル | 変更 |
| --- | --- |
| `nonstandard/userMedia/spooledFile.ts`（新規） | `spoolStream()` / `SpooledFile`、共通の `toBuffer()`。ファイルシステム操作を差し込む `@internal` オプション（テスト用） |
| `nonstandard/userMedia/playbackEngine.ts` | 入力の種類（`path` / `buffer` / `range` / `sequential`）、`createInput()` の各ソース、キャッシュ定数、前方のキーフレームから始める補助関数、開き直しの禁止、`readStreamToBuffer()` / `readFile()` / `seekable` の削除 |
| `nonstandard/remoteMediaPlayer.ts` | `source` の公開型、引数検証、`stream` の操作（4.4 の表）、作成失敗時の後片付け |
| `nonstandard/userMedia.ts` | `seekable` の削除への追従 |
| `polyfill/registers/mp4Webm.ts`、`polyfill/sourceIo.ts` | `spoolStream()` への置き換え、`SpooledFile` の解放、コンテナ判定、`readEntireStream()` と `toBuffer()` の削除 |
| `tests/nonstandard/remoteMediaPlayerTestUtils.ts` | `source` のヘルパー（読んだ範囲・同時要求数・`signal` の記録、遅延、失敗、返す型の切り替え）、読んだバイト数を記録するストリーム（`highWaterMark: 0`）、パディングで大きくした仮想ファイル（全体をメモリに持たずに生成）、`createH264Mp4()` の `fastStart` 引数 |
| `tests/nonstandard/` に新規 1 ファイル | GC 後の `arrayBuffers` / `heapUsed` を測るメモリ測定テスト |

---

## 6. 制約・注意点

- **公開 API**：mediabunny の型を出さない。`@internal` や公開型を変えたら `npm run test:types --workspace import-test`。
- **リポジトリの規則**：モジュールスコープに状態を持たない（`AbortController`・`FileHandle`・参照カウントはインスタンスのフィールド、上限は `const`）。mediabunny のオブジェクトをモンキーパッチしない（`dispose` はオプションで渡す）。`enum` やパラメータープロパティを使わない。
- **開き直し**：`range` 入力は何度読まれてもよい前提にし、`Input` ごとに独立した `CustomSource` と `AbortController` を使う。古い `Input` の `dispose` が新しい `Input` を止めないこと。
- **`replaceSource()` の競合**：過去のレビューで繰り返し指摘された箇所。`SpooledFile` を手放す 3 か所について、`polyfillMp4WebmReplaceSourceRaces.test.ts` の行列に「解放したファイルを読まない」「最後の参照カウントが 0（または現在の 1 つ）」の確認を加える。
- **後始末**：作成失敗・中断・`stop()`・`replaceSource()` のすべてで参照カウントが 0 になること（`FileHandle` の閉じ忘れは GC 時に警告になる）。
- **リモートの `stream` は末尾を読まない**：2.3 の呼び出しがこの経路に入らないことを、読んだバイト数の上限で確かめ、該当箇所の TSDoc にテスト名を書く。状態遷移の違い（`seek()` 不可、`ended` から再生不可）を TSDoc に書く。
- **エラー**：プリフェッチの失敗を unhandled rejection にしない。再生中の読み込み失敗は `onError` → `paused`。`stop()` 後の失敗・中断は `onError` に出さない。
- **既存の挙動**：`path` / `buffer` の再生・シーク結果、ポリフィルの `stream` の再生・ループ・エラーの種類、`polyfillMp4WebmReplaceSource*.test.ts` は、テストを変えずに通ること。
- **メモリ測定**：他のテストの影響を避けるため独立したファイルにし、上限に余裕（例：上限の 2 倍 + 16 MiB）を取る。主な確認は決定的な I/O の確認（7 章）で行い、測定は補強とする。
- **テストの書き方**：Arrange / Act / Assert、共通 Arrange は `remoteMediaPlayerTestUtils.ts`、Act / Assert に日本語コメント、TSDoc からテスト名を参照する。

---

## 7. 完了条件

### メモリ

- [ ] **M1** ファイル再生の経路（`playbackEngine.ts`、`userMedia.ts`、`remoteMediaPlayer.ts`、`polyfill/registers/mp4Webm.ts`）に `readFile()`、`Buffer.concat()`、チャンクのため込みがない。
- [ ] **M2** 4.2 の 7 経路それぞれで、大きな仮想ファイル（例：256 MiB）を再生・（可能なら）シーク・ループしたとき、GC 後の `arrayBuffers` の増加が上限 + 余裕に収まる。develop の `stream` では収まらないことを PR に記録する。
- [ ] **M3** 4.7 の手順でキャッシュの上限を決め、測定値・採用値・テスト行列を PR と TSDoc に書いている。
- [ ] **M4** `ArrayBuffer` を `buffer` / `binary` に渡すと、再生に使う `Buffer` が同じ `ArrayBuffer` を参照する。

### リモート `source`

- [ ] **C1** MP4（H.264 + Opus）と WebM（Cues あり）で、`play()` / `seek()` / `pause()` / `stop()` の結果（`duration`、`{ requested, actual }`、送られる RTP）が `buffer` 入力と同じ。
- [ ] **C2** Cues のあるファイルで、作成時点と中ほどへのシーク後に読んだバイト数の合計がファイルサイズの半分未満。Cues のないファイルの値も記録し TSDoc に書く。
- [ ] **C3** `read` が `Uint8Array` / `Buffer` / `ReadableStream` / `Readable` のどれを返しても動き、長さが違えばエラー。
- [ ] **C4** `stop()` で読み途中の `signal` が abort される。作成時の失敗は reject、再生中の失敗は `onError` + `paused`。unhandled rejection が出ない。

### リモート `stream`

- [ ] **C5** WebM（`MediaRecorder` の `stream` 出力）、faststart MP4、断片化 MP4 を `Readable` / `ReadableStream` で最後まで再生でき、送られる RTP が `buffer` 入力で先頭から再生した場合と同じ。
- [ ] **C6** 作成時点で読んだバイト数がヘッダー + `SEQUENTIAL_CACHE_BYTES` 程度。再生中は「送ったメディアのバイト位置 + `SEQUENTIAL_CACHE_BYTES` + 1 チャンク」を超えて読まない。作成中にストリームを閉じると reject し、`Input` が破棄される。
- [ ] **C7** `duration` はメタデータの値か `Infinity`。`seek()` は `NotSupportedError` で状態を変えない。`loop: true` は `TypeError`。
- [ ] **C8** `pause()` → `play()` で次のキーフレームから再開し、最初の動画フレームがキーフレーム、RTP の seq / timestamp が続く。停止中はストリームを読まない。
- [ ] **C9** 最後まで送ると `ended`、その後の `play()` は `InvalidStateError`。`stop()` でストリームが cancel / destroy される。
- [ ] **C10** `moov` が末尾の MP4 と、上限を超えるキーフレーム間隔のファイルは、`path` / `buffer` / `source` を勧めるエラーになる。unhandled rejection が出ない。

### ポリフィル `stream`（一時ファイル）

- [ ] **C11** `Readable` / `ReadableStream` で、再生・ループ・`stop()` 後の再取得・`replaceSource()` の結果が `binary` 入力と同じ。
- [ ] **C12** 書き出し中、ストリームから読んだバイト数と書き終わったバイト数の差が常に 1 チャンク以下。
- [ ] **C13** 書き出し開始時点で一時ファイルがディレクトリに残っていない。`replaceSource()` による置き換え・作成の失敗 / 中断の後に `FileHandle` が閉じている。切り替え中は古いプレイヤーが読み終わるまで閉じない。
- [ ] **C14** `signal` の中断は従来どおり `AbortError`、一時ファイルを作れない・書けない場合は `path` / `binary` を勧める `NotReadableError`。どの場合もストリームと一時ファイルが閉じ、メモリにため込まない。

### `path` / 共通

- [ ] **C15** ポリフィルの `path` がループ・再開でファイル全体を読まない。存在しないファイルは `NotReadableError`。
- [ ] **C16** `path` / `buffer` / `stream` / `source` が 0 個または 2 個以上、`size` / `read` が不正な場合は `TypeError`。

### 文書

- [ ] **D1** 4.8 の文書を更新し、`npm run doc` で再生成、`npm run doc:check` が通る。

### 検証

- [ ] `cd packages/webrtc && npm run type && npm test`（`remoteMediaPlayer.test.ts`、メモリ測定テスト、`polyfillMp4WebmReplaceSource*.test.ts`、`userMedia.test.ts`、`moduleState.test.ts`、`monkeyPatch.test.ts` を含む）
- [ ] `tests/pbt/remotePlayerSeek/` に `source` の変種を加え、同じシードで `buffer` 入力と `actual` が一致する（`npm test` と `npm run pbt:deep --workspace packages/webrtc -- --suite <該当 suite>`）。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`、`npm run format`

---

## 8. 受け入れテスト

`packages/webrtc/tests/nonstandard/fileInput.acceptance.test.ts`（4 件、約 4 秒）。実際の werift のプレイヤーと polyfill の register を使い、モックは入力側（読んだバイト数を数えるストリームと範囲読み込みの source）だけにしています。`tests/nonstandard/acceptance.test.ts` は別チケット（36345b67）が使っているため、別の名前にしました。

| テスト | 確認すること |
| --- | --- |
| 1章・4.4 (remote stream) | 6 秒の MP4 をストリームで渡すと、作成の時点で読んだのはファイルの 1/10 未満。再生すると先頭のキーフレームから送り、その時点でも読んだのは半分未満 |
| 1章・4.3 (remote source) | 20 秒の WebM（Cues あり）を範囲読み込みで開いて中ほどへシークすると、長さと `{ requested, actual }` は `buffer` 入力と同じで、読んだのはファイルの半分未満 |
| 1章・4.5・4.6 (polyfill stream / path) | 128 MiB のファイルを `getUserMedia` で取得し、ループするまで再生する。映像が送られ、GC 後の `arrayBuffers` の増加は `FILE_CACHE_BYTES × 2 + 16 MiB` 未満 |

**検出力**：1 か所ずつ書き換え、このファイルだけを実行し、元に戻しました（スクリプトで実施。終了後に `src` の差分がないことを確認）。

| 壊した箇所 | 落ちた件 |
| --- | --- |
| remote stream：作成時にストリームを最後まで読む（develop の挙動） | remote stream の 1 件だけ |
| remote source：作成時にファイル全体を `read(0, size)` で読む | remote source の 1 件だけ |
| polyfill stream：`SPOOLED_HEAD_BYTES = Infinity`（全チャンクをメモリに持つ） | polyfill stream の 1 件だけ（メモリの Assert） |
| polyfill path：`readFile()` で全体を読む（develop の挙動） | polyfill path の 1 件だけ（メモリの Assert） |

10 回続けて実行し、10 回とも 4 件すべて通りました（1 回あたり約 4 秒）。修正前のリビジョンの一時 worktree では実行していません。テスト用ヘルパー（`FILE_CACHE_BYTES`、範囲読み込みの source など）が修正前のソースにないためで、代わりに上の「develop の挙動」に戻す書き換えで確かめています。

## 9. PBT 化

このチケットで追加したテストのうち、入力を広く引けるものを property にしました。消した例示テストのリテラルの期待値は、各 property ファイルの固定ケースに残しています。

| property | 置き換えた例示テスト | 主張 |
| --- | --- | --- |
| `tests/pbt/h264ProfileLevel/` | `codecResolution.test.ts` の H.264 profile / level の 2 件（値は固定行として残す） | profile は libwebrtc のビットパターン（`x` を含む文字列。`src` のマスク表とは別に書いた oracle）が同じときだけ一致する。level は RFC 6184 の順序（1b はどちらの書き方でも 1 と 1.1 の間）で比べる |
| `tests/pbt/spooledFile/` | `polyfillMp4WebmSpool.test.ts` の「1 チャンク以内」の 2 件（固定ケースへ移動） | 中身・チャンク分割・ストリームの種類によらず、1 チャンクずつ書かれ、中身は入力と同じ。acquire / release / read を参照数のモデルと照らし、参照があるときだけハンドルが開いている |
| `tests/pbt/remotePlayerStream/` | `remoteMediaPlayerStream.test.ts` の pause → play の 4 件（固定ケースへ移動） | どこで止めて再開しても、送った位置 + 約 2 秒より先を読まず、止めている間は読まない。次のキーフレームから seq を続けて送り、`currentTime` は戻らない |
| `tests/pbt/remotePlayerSeek/`（拡張） | なし | `source.read` が返す型も seed から選び、返したストリームは遅くとも `stop()` で閉じる |

`remotePlayerStream` で最初に出た失敗 2 種は、`src` ではなく oracle の誤りでした。テスト用の録画・MP4 は、指定した間隔どおりにはキーフレームを持たないことがあります。また、録画の stream 出力は指定した秒数より短くなります。そこで、キーフレームと長さはファイルから読む（`inspectMedia`）ように直しました。

**検出力**：property の seed だけを実行して確かめました（固定ケースは除外）。

| 壊した箇所 | 結果 |
| --- | --- |
| level_idc 9 を 1b として扱わない | h264ProfileLevel が落ちる |
| profile-level-id を書かれたとおりに比べる | h264ProfileLevel が落ちる |
| Main のパターンの mask を 0x0f にする | h264ProfileLevel が落ちる（1 ビット違いの値を引くよう生成器を直した後） |
| High 10 を High と区別しない | h264ProfileLevel が落ちる |
| 先頭 64 KiB の `head` を 32 KiB にする | spooledFile が落ちる |
| release 関数が呼ぶたびに参照を減らす | spooledFile が落ちる |
| 参照が 1 つ残っていてもハンドルを閉じる | spooledFile が落ちる |
| 最初のセグメントの前の pause → play で位置から探す（レビュー指摘 1 の修正前） | remotePlayerStream が落ちる（シーンを seed ごとに固定した後） |
| 再開を常に最初のキーフレームからにする | remotePlayerStream が落ちる |
| 送るものが残っていないとき位置を 0 にする（レビュー指摘 2 の修正前） | remotePlayerStream が落ちる |
| `source.read` が返したストリームを cancel しない | remotePlayerSeek が落ちる |
| 空のチャンクも書く | 落ちない（空の書き込みは `write` を呼ばず、観測できる違いがない） |
| `read` が返した web stream を包まずに渡す | 落ちない（テストのストリームは 1 チャンクで自分で終わる。範囲を読み終えた時点で閉じることは、例示テスト「every stream read returns (%s) is closed once its range is read」で確かめる） |

**実行**：`npm run pbt:deep -- --suite remotePlayerStream,spooledFile,h264ProfileLevel,remotePlayerSeek` の 4 suite × 300 seed がすべて通りました（失敗 0、62 秒）。`--baseline` は使っていません（新しい suite で develop にないため）。
