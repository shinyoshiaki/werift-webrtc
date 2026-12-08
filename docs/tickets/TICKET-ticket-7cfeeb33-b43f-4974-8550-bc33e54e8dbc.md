## 概要

`createRemoteMediaPlayer({ stream })` とポリフィルの `createMp4WebmRegister({ stream })` は、`stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。ポリフィルの `path` 入力も、開くたびにファイル全体を読みます。

このチケットでは、**ファイル再生のすべての入力で、werift が持つメモリをファイルの大きさに依存しない上限に抑えます**。

- 範囲読み込み入力 `source: { size, read(start, end) }` を追加する（GCS / S3 / HTTP Range 向け。シーク・ループ可）。
- 逐次ストリームモード `{ stream, sequential: true }` を追加する（先頭から必要な分だけ読んで捨てる。シーク・ループ不可）。
- 既定の `stream` は、メモリではなく一時ファイルに書き出す（シーク・ループ可）。
- `path` は常に必要な範囲だけを読み、`buffer` / `binary` はコピーせず参照する。
- `stream` に `signal` / `maxBytes` / `tempDirectory` を付け、入力ごとのメモリ・ディスク・待ち時間を文書にする。

確認したコミット：develop `d8080cfd`。依存：`mediabunny` 1.62.1。

---

## 1. 目的と背景

### 目的

- プレイヤー 1 つあたりのメモリを、入力によらずファイルの大きさに依存しない上限に抑える。プレイヤーを多数作っても「プレイヤー数 × 上限」で見積もれるようにする。
- クラウドストレージ上の長い録画を、全体をダウンロードせずに再生・シークできるようにする。
- 範囲読み込みができない入力でも、一定のメモリで先頭から再生できるようにする。

### 背景

- `RemoteMediaPlayerSource` の TSDoc（`remoteMediaPlayer.ts` 16 行目〜）にあるとおり、`stream` を最後まで読むのは「シークにランダムアクセスが要る」ための意図した動作です。ただし、ランダムアクセスできる入力はローカルの `path` しかありません。
- mediabunny 1.62.1 の `FilePathSource` / `CustomSource` / `ReadableStreamSource` は、どれもキャッシュの上限（`maxCacheSize`）を指定できます。これらを包めばメモリを一定にできます。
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
| `polyfill/registers/mp4Webm.ts` | `resolveFile()` が `stream` を `readEntireStream()`（`sourceIo.ts` 367 行目、`signal` 対応、上限なし、`Buffer.concat()`）で読み、結果を `resolvedFile`（104 行目）に `replaceSource()` まで保持する（`stop()` は終端ではない）。コンテナ判定（`containerOf()`）は先頭 4 バイトか拡張子 |
| `polyfill/sourceIo.ts` | `toBuffer()` が `ArrayBuffer` をコピーする。`readEntireStream()` の利用は `resolveFile()` だけ |

- `PlaybackEngine` は同じ `source` から `Input` を何度も開き直します（`getOrCreateSession()`、604 行目〜）。入力は「何度でも開ける」必要があります。
- `playbackEngine.ts` は mediabunny の型を参照する内部モジュールです。公開 API に mediabunny の型を出してはいけません。

### 2.2 mediabunny 1.62.1 の入力ソース

| クラス | 特徴 | 用途 |
| --- | --- | --- |
| `BufferSource` | 渡された `Buffer` を直接読む。キャッシュなし | `buffer` / `binary` |
| `FilePathSource` | ファイルハンドルから範囲を読む。キャッシュ既定 8 MiB、64 KiB 単位のプリフェッチ | `path` |
| `CustomSource` | `getSize()` と `read(start, end)`（`end` は排他、`Uint8Array` か `ReadableStream` を返す。長さ違いはエラー）。並列 2、キャッシュ既定 8 MiB。`network` プリフェッチは読み先を最大 8 MiB ずつ広げる。`Input.dispose()` で `dispose` が呼ばれ、読み途中のストリームは cancel される | 範囲読み込み、一時ファイル |
| `ReadableStreamSource` | 要求された位置までしかストリームを読まない（背圧）。最後に要求された位置から `maxCacheSize`（既定 32 MiB）より後ろを捨て、捨てた範囲を読むと「already-evicted」エラー | 逐次ストリームモード |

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
3. **中断できない**：`createRemoteMediaPlayer` の `stream` 読み込みに上限も `AbortSignal` もない（ポリフィルは `signal` だけある）。

---

## 4. 設計

### 4.1 方針

- ファイルの大きさに比例するメモリを werift が持たない。メディアデータは、利用者の `Buffer`（参照のみ）か、上限つきの mediabunny のキャッシュにだけ置く。
- キャッシュの上限は入力の種類ごとに 1 つの内部定数にする（公開しない）。
- 一度しか読めない入力は、一時ファイルへ書き出すか、順に読んで捨てる。
- 背圧を効かせ、werift の中で読み込みが先行してたまる箇所を作らない。

### 4.2 入力ごとの設計

| 経路 | 現在 | 新しい実装 | werift のメモリ上限 | ディスク | 作成までの待ち | シーク / ループ |
| --- | --- | --- | --- | --- | --- | --- |
| リモート `path` | キャッシュ 8 MiB | `FilePathSource` | `FILE_CACHE_BYTES` | なし | ヘッダー | 可 |
| リモート `source`（新規） | なし | `CustomSource` | `RANGE_CACHE_BYTES` + 読み途中の要求分 | なし | ヘッダー（+ Cues） | 可 |
| リモート `stream` | 全体（読み込み中 2 倍） | 一時ファイル → `CustomSource` | 1 チャンク + `FILE_CACHE_BYTES` | 全体（`stop()` まで） | ストリームの終わり | 可 |
| リモート `stream` + `sequential`（新規） | なし | `ReadableStreamSource` | `SEQUENTIAL_CACHE_BYTES` + 1 チャンク | なし | ヘッダー | 不可（前方への再開のみ） |
| リモート `buffer` | 利用者の `Buffer`（`ArrayBuffer` はコピー） | `BufferSource`（コピーなし） | 0 | なし | なし | 可 |
| ポリフィル `path` | 開くたびに全体 | `FilePathSource` | `FILE_CACHE_BYTES` | なし | ヘッダー | ループ可 |
| ポリフィル `binary` | 利用者の `Buffer`（`ArrayBuffer` はコピー） | `BufferSource`（コピーなし） | 0 | なし | なし | ループ可 |
| ポリフィル `stream` | 全体（2 倍）、`replaceSource()` まで保持 | 一時ファイル → `CustomSource` | 1 チャンク + `FILE_CACHE_BYTES` | 全体（`replaceSource()` まで） | ストリームの終わり | ループ可 |

`replaceSource()` の切り替え中は新旧 2 つの `Input` が開くため、上限は 2 つ分になります（現在と同じ）。

### 4.3 範囲読み込み入力（リモート）

```ts
/** Random-access input such as GCS, S3 or HTTP Range reads. */
export interface RemoteMediaPlayerRangeSource {
  /** Size of the whole file in bytes (non-negative integer). */
  size: number;
  /**
   * Bytes `[start, end)` (end exclusive). Return exactly `end - start` bytes.
   * `signal` aborts when the player stops or creation is aborted.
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
  | { stream: ...; sequential?: boolean; path?: never; buffer?: never; source?: never }
  | { source: RemoteMediaPlayerRangeSource; path?: never; buffer?: never; stream?: never };
```

- `assertSingleSource()` に `source` を加える。`size` が非負整数でない、`read` が関数でない場合は `TypeError`。
- `read` が返した Node `Readable` は `Readable.toWeb()` で変換する（GCS の `createReadStream`、S3 の `Body` をそのまま返せる）。ストリームで返すと一時メモリが少ないので、TSDoc でストリームを勧める。
- TSDoc に `end` が排他であることと、GCS（`end` 包含）・S3 / HTTP（`Range: bytes=start-(end-1)`）との対応を書く。
- 内部：`ReplayableUserMediaSource` に `{ range }` を加え、`createReplayableSource()` は読まずに返す。`createInput()` は開くたびに新しい `CustomSource` を作る。
  - `read` に渡す `signal` は `Input` ごとの `AbortController` のもので、`dispose` で abort する。
  - `handleUnhandledError: () => undefined`、`maxCacheSize: RANGE_CACHE_BYTES`。
  - `prefetchProfile` は `network` と `fileSystem` を 4.7 の測定で比べ、上限を守れる方を選ぶ（`network` は読み途中の要求分を含めて測る）。

### 4.4 既定の `stream`：一時ファイル（リモート・ポリフィル共通）

- **共通部品**（`nonstandard/userMedia/spooledFile.ts` など）：
  - `spoolStream(stream, { signal, maxBytes, directory })`：`fs.mkdtemp()` の中にファイルを `"w+"` で開き、直後にファイルとディレクトリを削除して `FileHandle` だけを持つ。チャンクを 1 つずつ書き、書き終わってから次を読む。終わったらサイズと先頭バイト（コンテナ判定用）を記録する。
  - 中断・`maxBytes` 超過・ストリームのエラー・書き込みエラー（`ENOSPC` など）では、ストリームを閉じ（`destroy()` / `cancel()`）、`FileHandle` を閉じて reject する。unlink に失敗した場合も閉じて reject する。
  - `SpooledFile` は参照カウントを持つ。`createInput()` が開くたびに `acquire()` し、その `CustomSource`（`fileHandle.read()`、`prefetchProfile: "fileSystem"`、`maxCacheSize: FILE_CACHE_BYTES`）の `dispose` で `release()` する。持ち主（プレイヤー / レジスタ）も 1 つ持つ。0 で `FileHandle` を閉じる。
- **リモート**：`stream`（`sequential` なし）を `spoolStream()` に渡し `{ spool }` を返す。`stop()` と作成の失敗・中断で持ち主の参照を手放す。
- **ポリフィル**：
  - `resolveFile()` の `stream` を `spoolStream()` にし、`ResolvedFile` に `{ spool }` を加える。`readEntireStream()` は削除する（エラー変換の `mapStreamError()` は使い続ける）。
  - `resolvedFile` を置き換える 3 か所（`commitReplacement()`、`switchLazily()`、`getPlayer()` で世代違いの結果を捨てる箇所）で、古い `SpooledFile` を手放す。古い `Input` は自分の参照を持つので、切り替え前には閉じない。
  - `containerOf()` は記録した先頭バイトで判定する。
  - エラーは従来どおり `AbortError` / `NotReadableError`（書き込みエラーも `NotReadableError`）。
- **公開オプション**（リモート `RemoteMediaPlayerOptions`、ポリフィル `Mp4WebmSource`）：
  - `signal`（リモートのみ新規）：作成全体（書き出し、ヘッダー読み込み、`computeDuration()`）を中断して `AbortError`。resolve 後は無視。
  - `maxBytes`（`stream` のみ）：超えたらリモートは `RangeError`、ポリフィルは `NotReadableError`。既定は無制限。
  - `tempDirectory`（`stream` のみ）：既定 `os.tmpdir()`。
- 一時ファイルを作れない場合（読み取り専用の環境など）は、`sequential` / `source` を勧めるメッセージで reject する。メモリへのため込みには戻らない。

### 4.5 逐次ストリームモード（リモート：`{ stream, sequential: true }`）

- `sequential` は `stream` とだけ組み合わせられる（それ以外は `TypeError`）。型で `createRemoteMediaPlayer` 専用にする。
- 内部では一度だけ開ける入力として `ReadableStreamSource`（`Readable` は `Readable.toWeb()` で変換、`handleUnhandledError: () => undefined`、`maxCacheSize: SEQUENTIAL_CACHE_BYTES`）を作る。開き直しの経路に入ったら `InvalidStateError`。
- 上流は再生の速さで読まれるので、接続が再生中ずっと開くこと（署名付き URL の期限、アイドルタイムアウト）を TSDoc に書く。

| 操作 | 動き |
| --- | --- |
| `createRemoteMediaPlayer()` | ヘッダー（トラック、コーデック設定、最初のタイムスタンプ）を読んだら resolve。`computeDuration()` は呼ばない |
| `duration` | `input.getDurationFromMetadata()`。なければ `Infinity` |
| 最初の `play()` | `planSegment(undefined)` で先頭から（末尾を読まない） |
| `pause()` → `play()` | 止めた位置以降の、動画は次のキーフレーム、音声はその時刻以降のパケットから（`sink.getNextKeyPacket()` を使う補助関数を追加）。停止中はストリームを読まない |
| `seek()` | `NotSupportedError` で reject。状態は変えない |
| `loop: true`、`maxBytes`、`tempDirectory` | `TypeError` |
| 最後まで送った後 | `ended`。`play()` は `InvalidStateError` |
| `stop()` | `Input.dispose()` でストリームを cancel / destroy |

使えるファイルは WebM、faststart MP4、断片化 MP4。`moov` が末尾の MP4 やキャッシュの上限を超えるキーフレーム間隔のファイルは、「already-evicted」ではなく、他の入力を勧めるメッセージのエラーにする（作成時に分かればその時点、分からなければ再生中の `onError`）。

### 4.6 `path` と `buffer` / `binary`

- `createInput()` / `openPlaybackSession()` の `seekable` をなくし、`path` は常に `FilePathSource`（`handleUnhandledError: () => undefined`、`maxCacheSize: FILE_CACHE_BYTES`）で開く。ポリフィルの存在しない・読めないファイルは従来どおり `NotReadableError`。
- 2 つの `toBuffer()` を `nonstandard` 側の 1 つにまとめ、`ArrayBuffer` は `Buffer.from(arrayBuffer)`（共有）にする。`SharedArrayBuffer` を受け付けるかはテストで固定する。
- TSDoc に、`buffer` / `binary` は参照するだけなので再生中に書き換えないことを書く。

### 4.7 キャッシュの上限

- `FILE_CACHE_BYTES` / `RANGE_CACHE_BYTES` / `SEQUENTIAL_CACHE_BYTES` を `playbackEngine.ts` の `const` にする（初期値 8 / 8 / 32 MiB）。
- テスト行列（コンテナ × コーデック × キーフレーム間隔 × 音声・動画の有無。`sequential` は faststart MP4 と WebM）で上限を半分ずつ下げ、「already-evicted」エラーも RTP の送信遅れも出ない最小値を探す。その約 2 倍（mediabunny の既定以下）を採用し、測定値と採用値を PR と定数の TSDoc に書く。

### 4.8 文書

- `remoteMediaPlayer.ts` の TSDoc：4.2 の表、`read` の範囲の対応と繰り返し呼ばれること、`stream` の一時ファイル（`tempDirectory`、ディスク容量、`maxBytes`）、`sequential` の制限・使えるファイル・接続が開き続けること、`buffer` を参照すること、Cues のないファイルは範囲読み込みで読む量が増えること。
- `docs/polyfill/guide.md`：`path` は範囲読み、`binary` は参照、`stream` は一時ファイルで `replaceSource()` まで保持、`maxBytes` / `tempDirectory`。
- `changelog.md` Unreleased：新機能（`source`、`sequential`、`signal` / `maxBytes` / `tempDirectory`）と挙動の変更（`stream` が一時ファイルを使う、ポリフィルの `path` が全体を読まない、`ArrayBuffer` をコピーしない）。パッチリリース。
- `README.md`：範囲読み込みと、メモリがファイルの大きさに依存しないことに触れる。
- `examples/mediachannel/remote_player/README.md`：`fetch` の Range 要求で `source.read` を書く例（`server.ts` は変えない）。
- `npm run doc` で `doc/` を再生成する。

### 4.9 対象外

- ポリフィルへの範囲読み込み入力・逐次ストリームモードの追加。
- 既定の `stream` で、書き出しの途中から再生を始めること（`CustomSource` は最初にサイズが要る）。
- `url` 入力（`UrlSource`）、キャッシュの上限の公開オプション化。
- 逐次ストリームモードのループ・巻き戻し・前方へのシーク。
- demuxer のインデックスのメモリ削減。

---

## 5. 変更するファイル

| ファイル | 変更 |
| --- | --- |
| `nonstandard/userMedia/spooledFile.ts`（新規） | `spoolStream()` / `SpooledFile`、ストリームの読み出し（`signal`、`maxBytes`）、共通の `toBuffer()`。ファイルシステム操作を差し込む `@internal` オプション（テスト用） |
| `nonstandard/userMedia/playbackEngine.ts` | 入力の変種（`range` / `spool` / `sequential`）、`createInput()` の各ソース、キャッシュ定数、前方のキーフレームから始める補助関数、開き直しの禁止、`readStreamToBuffer()` / `readFile()` / `seekable` の削除 |
| `nonstandard/remoteMediaPlayer.ts` | 公開型とオプション、引数検証、`stop()` での解放、作成中の中断の後片付け、逐次モードの操作 |
| `nonstandard/userMedia.ts` | `seekable` の削除への追従 |
| `polyfill/registers/mp4Webm.ts`、`polyfill/sourceIo.ts` | `spoolStream()` への置き換え、`SpooledFile` の解放、コンテナ判定、オプションの受け渡し、`readEntireStream()` と `toBuffer()` の削除 |
| `tests/nonstandard/remoteMediaPlayerTestUtils.ts` | 範囲読み込みのヘルパー（読んだ範囲・同時要求数・`signal` の記録、遅延、失敗、返す型の切り替え）、読んだバイト数を記録するストリーム（`highWaterMark: 0`）、パディングで大きくした仮想ファイル（全体をメモリに持たずに生成）、`createH264Mp4()` の `fastStart` 引数 |
| `tests/nonstandard/` に新規 1 ファイル | GC 後の `arrayBuffers` / `heapUsed` を測るメモリ測定テスト |

---

## 6. 制約・注意点

- **公開 API**：mediabunny の型を出さない。`@internal` や公開型を変えたら `npm run test:types --workspace import-test`。
- **リポジトリの規則**：モジュールスコープに状態を持たない（`AbortController`・`FileHandle`・参照カウントはインスタンスのフィールド、上限は `const`）。mediabunny のオブジェクトをモンキーパッチしない（`dispose` はオプションで渡す）。`enum` やパラメータープロパティを使わない。
- **開き直し**：`read` と `SpooledFile` は何度読まれてもよい前提にし、`Input` ごとに独立した `CustomSource` と `AbortController` を使う。古い `Input` の `dispose` が新しい `Input` を止めないこと。
- **`replaceSource()` の競合**：過去のレビューで繰り返し指摘された箇所。`SpooledFile` を手放す 3 か所について、`polyfillMp4WebmReplaceSourceRaces.test.ts` の行列に「解放したファイルを読まない」「最後の参照カウントが 0（または現在の 1 つ）」の確認を加える。
- **後始末**：作成失敗・中断・`stop()`・`replaceSource()` のすべてで参照カウントが 0 になること（`FileHandle` の閉じ忘れは GC 時に警告になる）。
- **逐次モードは末尾を読まない**：2.3 の呼び出しが逐次モードの経路に入らないことを、読んだバイト数の上限で確かめ、該当箇所の TSDoc にテスト名を書く。状態遷移の違い（`seek()` 不可、`ended` から再生不可）を TSDoc に書く。
- **エラー**：プリフェッチの失敗を unhandled rejection にしない。再生中の読み込み失敗は `onError` → `paused`。`stop()` 後の失敗・中断は `onError` に出さない。
- **既存の挙動**：`path` / `buffer` / `stream` の再生・シーク結果、ポリフィルのエラーの種類、`polyfillMp4WebmReplaceSource*.test.ts` は、テストを変えずに通ること。
- **メモリ測定**：他のテストの影響を避けるため独立したファイルにし、上限に余裕（例：上限の 2 倍 + 16 MiB）を取る。主な確認は決定的な I/O の確認（7 章）で行い、測定は補強とする。
- **テストの書き方**：Arrange / Act / Assert、共通 Arrange は `remoteMediaPlayerTestUtils.ts`、Act / Assert に日本語コメント、TSDoc からテスト名を参照する。

---

## 7. 完了条件

### メモリ

- [ ] **M1** ファイル再生の経路（`playbackEngine.ts`、`userMedia.ts`、`remoteMediaPlayer.ts`、`polyfill/registers/mp4Webm.ts`）に `readFile()`、`Buffer.concat()`、チャンクのため込みがない。
- [ ] **M2** 4.2 の 8 経路それぞれで、大きな仮想ファイル（例：256 MiB）を再生・（可能なら）シーク・ループしたとき、GC 後の `arrayBuffers` の増加が上限 + 余裕に収まる。develop の `stream` では収まらないことを PR に記録する。
- [ ] **M3** 4.7 の手順でキャッシュの上限を決め、測定値・採用値・テスト行列を PR と TSDoc に書いている。
- [ ] **M4** `ArrayBuffer` を `buffer` / `binary` に渡すと、再生に使う `Buffer` が同じ `ArrayBuffer` を参照する。

### 範囲読み込み

- [ ] **C1** MP4（H.264 + Opus）と WebM（Cues あり）で、`play()` / `seek()` / `pause()` / `stop()` の結果（`duration`、`{ requested, actual }`、送られる RTP）が `buffer` 入力と同じ。
- [ ] **C2** Cues のあるファイルで、作成時点と中ほどへのシーク後に読んだバイト数の合計がファイルサイズの半分未満。Cues のないファイルの値も記録し TSDoc に書く。
- [ ] **C3** `read` が `Uint8Array` / `Buffer` / `ReadableStream` / `Readable` のどれを返しても動き、長さが違えばエラー。
- [ ] **C4** `stop()` で読み途中の `signal` が abort される。作成時の失敗は reject、再生中の失敗は `onError` + `paused`。unhandled rejection が出ない。

### 既定の `stream`（一時ファイル）

- [ ] **C5** リモートとポリフィルの `stream`（`Readable` / `ReadableStream`）で、再生・シーク・ループの結果が `buffer` 入力と同じ。
- [ ] **C6** 書き出し中、ストリームから読んだバイト数と書き終わったバイト数の差が常に 1 チャンク以下。
- [ ] **C7** 書き出し開始時点で一時ファイルがディレクトリに残っていない。`stop()`・`replaceSource()` による置き換え・作成の失敗 / 中断の後に `FileHandle` が閉じている。切り替え中は古いプレイヤーが読み終わるまで閉じない。
- [ ] **C8** `signal` で `AbortError`、`maxBytes` 超過でリモートは `RangeError`・ポリフィルは `NotReadableError`、ちょうど `maxBytes` は開ける。どの場合もストリームと一時ファイルが閉じる。
- [ ] **C9** 一時ファイルを作れない・書けない場合、`sequential` / `source` を勧めるエラーになり、メモリにため込まない。

### 逐次ストリームモード

- [ ] **C10** WebM（`MediaRecorder` の `stream` 出力）、faststart MP4、断片化 MP4 を `Readable` / `ReadableStream` で最後まで再生でき、送られる RTP が `buffer` 入力で先頭から再生した場合と同じ。
- [ ] **C11** 作成時点で読んだバイト数がヘッダー + `SEQUENTIAL_CACHE_BYTES` 程度。再生中は「送ったメディアのバイト位置 + `SEQUENTIAL_CACHE_BYTES` + 1 チャンク」を超えて読まない。
- [ ] **C12** `duration` はメタデータの値か `Infinity`。`seek()` は `NotSupportedError` で状態を変えない。`loop: true` / `maxBytes` / `tempDirectory` / `stream` 以外との組み合わせは `TypeError`。
- [ ] **C13** `pause()` → `play()` で次のキーフレームから再開し、最初の動画フレームがキーフレーム、RTP の seq / timestamp が続く。停止中はストリームを読まない。
- [ ] **C14** 最後まで送ると `ended`、その後の `play()` は `InvalidStateError`。`stop()` でストリームが cancel / destroy される。
- [ ] **C15** `moov` が末尾の MP4 と、上限を超えるキーフレーム間隔のファイルは、他の入力を勧めるエラーになる。unhandled rejection が出ない。

### `path` / 共通

- [ ] **C16** ポリフィルの `path` がループ・再開でファイル全体を読まない。存在しないファイルは `NotReadableError`。
- [ ] **C17** `path` / `buffer` / `stream` / `source` が 0 個または 2 個以上、`size` / `read` が不正な場合は `TypeError`。

### 文書

- [ ] **D1** 4.8 の文書を更新し、`npm run doc` で再生成、`npm run doc:check` が通る。

### 検証

- [ ] `cd packages/webrtc && npm run type && npm test`（`remoteMediaPlayer.test.ts`、メモリ測定テスト、`polyfillMp4WebmReplaceSource*.test.ts`、`userMedia.test.ts`、`moduleState.test.ts`、`monkeyPatch.test.ts` を含む）
- [ ] `tests/pbt/remotePlayerSeek/` に範囲読み込みと一時ファイルの変種を加え、同じシードで `buffer` 入力と `actual` が一致する（`npm test` と `npm run pbt:deep --workspace packages/webrtc -- --suite <該当 suite>`）。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`、`npm run format`
