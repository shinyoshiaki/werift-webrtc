## 概要

`createRemoteMediaPlayer({ stream })` と、ポリフィルの `createMp4WebmRegister({ stream })` は、受け取った `stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。
そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。
クラウドストレージにある長い録画を再生する用途では、この 2 点が問題になります。

このチケットでは、**ファイル再生のすべての入力経路で、werift が持つメモリをファイルの大きさに依存しない一定量（入力ごとに決めた上限）に抑える** ように設計し直します。

| 入力 | 新しい設計 | werift が持つメモリ |
| --- | --- | --- |
| 範囲読み込み `source: { size, read(start, end) }`（新規） | 必要な範囲だけを読む。シーク・ループ可 | キャッシュの上限まで |
| `stream` + `sequential: true`（新規） | 送信に必要な分だけを先頭から順に読み、読んだ分は捨てる | キャッシュの上限まで |
| `stream`（既定） | **メモリではなく一時ファイル（作成直後に unlink）へ書き出し**、そこから必要な範囲だけを読む | 1 チャンク + キャッシュの上限まで |
| `path` | 必要な範囲だけを読む（ポリフィルも `readFile()` をやめる） | キャッシュの上限まで |
| `buffer` / `binary` | 利用者の `Buffer` を **コピーせず** 参照する | 0（利用者のメモリだけ） |

あわせて、`stream` 読み込みに中断（`signal`）と上限（`maxBytes`）を付け、入力ごとのメモリと待ち時間を TSDoc とガイドに書きます。

- 確認したコミット: develop `d8080cfd`（このブランチの HEAD は `44004d85`、チケット追加のみ）
- 依存ライブラリ: `mediabunny` `^1.62.1`（`packages/webrtc/package.json`、`node_modules` も 1.62.1）

---

## 1. 目的と背景

### 目的

- ファイル再生（`createRemoteMediaPlayer` とポリフィルの mp4/webm レジスタ）のすべての入力で、プレイヤー 1 つあたりのメモリをファイルの大きさに依存しない上限に抑える。プレイヤーをカメラごと・視聴者ごとに作っても、メモリは「プレイヤー数 × 上限」で見積もれるようにする。
- クラウドストレージにある長い録画を、ファイル全体をダウンロードせずに再生・シークできるようにする（範囲読み込み）。
- 範囲読み込みができず、ストリームしか渡せない場合でも、一定量のメモリで先頭から再生できるようにする（逐次ストリームモード）。
- 従来の `stream` 入力（シーク可）は、メモリではなくディスクに置くことで、挙動を保ったままメモリを一定にする。
- 入力ごとのメモリ・ディスク・待ち時間を文書にし、上限をテストで確かめる。

### 背景

- `RemoteMediaPlayerSource` の TSDoc（`packages/webrtc/src/nonstandard/remoteMediaPlayer.ts` 16 行目〜）には「`path` は必要なときに読む、`buffer` と `stream` は最後まで読む（シークにランダムアクセスが要るため）」と書かれており、現在の動作は意図したものです。
  ただし、ランダムアクセスできる入力として受け付けるのはローカルの `path` だけで、リモートのオブジェクトをランダムアクセスで読む手段がありません。
- mediabunny 1.62.1 には、範囲読み込みの `CustomSource`、順に読む `ReadableStreamSource`、ファイルの `FilePathSource` があり、どれもキャッシュの上限（`maxCacheSize`）を指定できます。werift 側はこれらを包むだけで、メモリを一定にできます。
- サポートする実行環境は Linux / macOS などの Unix 系だけ（ルート AGENTS.md）なので、「開いたファイルを unlink しても、閉じるまで読み書きできる」という POSIX の性質を使えます。

---

## 2. 現在の実装（調査結果）

### 2.1 `createRemoteMediaPlayer` の経路

| 場所 | 内容 |
| --- | --- |
| `remoteMediaPlayer.ts` 16〜31 行目 | `RemoteMediaPlayerSource` = `path` / `buffer` / `stream` のどれか 1 つ。`assertSingleSource()`（ファイル末尾）が 1 つだけかを確認する |
| `remoteMediaPlayer.ts` 119〜143 行目 | `createReplayableSource(options)` → `openPlaybackSession(source, streamId, { seekable: true })` → `PlaybackEngine`（`keepSessionOnEnd: true`）→ `engine.duration()`（`input.computeDuration()`） |
| `playbackEngine.ts` 37〜52 行目 | `UserMediaSource`（入力 3 種）と `ReplayableUserMediaSource`（`path` か `buffer: Buffer` の 2 種） |
| `playbackEngine.ts` 991〜1004 行目 | `createReplayableSource()`：`path` でなければ `buffer` を `toBuffer()`、`stream` なら `readStreamToBuffer()` |
| `playbackEngine.ts` 1006〜1031 行目 | `createInput()`：`path` + `seekable` → `FilePathSource`（`handleUnhandledError: () => undefined`）、`path` + 非シーク → `readFile()` + `BufferSource`、`buffer` → `BufferSource` |
| `playbackEngine.ts` 1043〜1072 行目 | `readStreamToBuffer()`：チャンクを配列にためて `Buffer.concat()`。上限・`AbortSignal`・タイムアウトなし |
| `playbackEngine.ts` 1074〜1085 行目 | `toBuffer()`：`Buffer` と `ArrayBufferView` はコピーしないが、**`ArrayBuffer` は `Buffer.from(new Uint8Array(value))` でコピーする**（`Buffer.from(arrayBuffer)` なら共有できる） |

- `PlaybackEngine` は `source` を保持し、セッションがないとき（`getOrCreateSession()`、604 行目〜）に `openPlaybackSession()` で **同じ `source` から `Input` を開き直します**。そのため `ReplayableUserMediaSource` は「何度でも開ける」ことが前提です。一度しか読めない `stream` をバッファにしているのはこのためでもあります。
- `playbackEngine.ts` は mediabunny の型を参照するため内部モジュールです（ファイル先頭のコメント）。公開 API に mediabunny の型を出してはいけません。

### 2.2 ポリフィル（`createMp4WebmRegister`）の経路

- ポリフィルの `stream` は `polyfill/sourceIo.ts` 367 行目〜の **`readEntireStream(stream, signal)`** で読みます。`AbortSignal` に対応済み（`getUserMedia` の `signal`、`stop()`、`replaceSource()` の `signal` で中断され、`AbortError` / `NotReadableError` に変換）ですが、上限はなく、最後に `Buffer.concat()` するので一時的に 2 倍のメモリを使います。
- 読み込んだ `Buffer` は `resolvedFile`（`registers/mp4Webm.ts` 104 行目）にキャッシュされ、`createFileMediaPlayer({ buffer })` に渡されます。レジスタの `stop()` は終端ではない（再 install で再利用できる）ため、**`resolvedFile` は `replaceSource()` で置き換わるまで、ファイル全体をメモリに持ち続けます**。
- `createFileMediaPlayer`（`nonstandard/userMedia.ts`）は `seekable: false` で開き、`keepSessionOnEnd: false` なので、ループや再開のたびに `Input` を開き直します。**`path` の場合は開くたびに `readFile()` でファイル全体をメモリに読みます**（`seekable` は `createRemoteMediaPlayer` を追加したコミット `e5a51900` で、ファイルプレイヤーの従来の挙動を残すために入ったもの）。
- `polyfill/sourceIo.ts` の `toBuffer()` も、`ArrayBuffer` をコピーします（`binary` 入力）。
- コンテナの判定（`containerOf()`、`isWebmContainer()`）は `Buffer` の先頭 4 バイトか、`path` の拡張子で行っています。`inspectKindsFromBuffer()`（512 行目）は `binary` のときだけ使います。

### 2.3 テストと文書の現状

- `stream` 入力で `createRemoteMediaPlayer` を開くテストはありません（`tests/nonstandard/remoteMediaPlayer.test.ts` はすべて `buffer` か `path`）。共通の Arrange は `tests/nonstandard/remoteMediaPlayerTestUtils.ts`、シークの性質テストは `tests/pbt/remotePlayerSeek/`。
- メモリを測る道具として、`tests/memleak/heapUtils.ts` の `gcFunction()` / `forceGcAndSettle()` があります（`--expose-gc` がなくても実行時に GC を有効にでき、leak property でも使われている）。
- 文書：`README.md`（133・148 行目）、`changelog.md`（Unreleased の `createRemoteMediaPlayer` 項目、「`path` input is read on demand」）、`docs/polyfill/guide.md`（344 行目〜、`stream` の説明にメモリの記述なし）、`examples/mediachannel/remote_player/`（`path` だけを使う）。

### 2.4 mediabunny 1.62.1 の入力ソースとメモリ

| クラス | メモリに関わる特徴 | このチケットでの扱い |
| --- | --- | --- |
| `BufferSource(buffer)` | 渡された `Buffer` をそのまま読む。追加のキャッシュなし | `buffer` / `binary` 入力（コピーしない） |
| `FilePathSource(path, { maxCacheSize })` | ファイルハンドルから必要な範囲を読む。キャッシュ既定 8 MiB、プリフェッチは `fileSystem`（前後 64 KiB 単位） | `path` 入力（ポリフィルも） |
| `CustomSource({ getSize, read, dispose?, maxCacheSize?, prefetchProfile?, handleUnhandledError? })` | `read(start, end)`（`end` は排他）が `Uint8Array` か `ReadableStream<Uint8Array>` を返す。長さが違うとエラー。並列 2、キャッシュ既定 8 MiB。`network` プリフェッチは順に読むと読み先を最大 8 MiB ずつ広げる。`Input.dispose()` で `dispose` が呼ばれ、読み途中の `ReadableStream` は cancel される | 範囲読み込み入力、一時ファイルへ書き出した `stream` |
| `ReadableStreamSource(stream, { maxCacheSize })` | 要求された位置までしかストリームを読まず（背圧が効く）、最後に要求された位置から `maxCacheSize`（既定 32 MiB）より後ろを捨てる。捨てた範囲を読むと「already-evicted part of the cache」エラー | 逐次ストリームモード |
| `UrlSource(url, ...)` | HTTP Range を自前で発行。キャッシュ既定 64 MiB | 対象外（`read` で利用者が書ける） |

キャッシュの他に、mediabunny は demuxer のインデックス（MP4 のサンプルテーブル、WebM のクラスター位置）をメモリに持ちます。これはファイルの長さ（サンプル数）に比例しますが、メディアデータよりずっと小さい（1 時間・30 fps の動画で約 10 万サンプル）ので、このチケットでは上限の対象にせず、測定値を記録するだけにします。

### 2.5 「必要な分だけ順に読む」ことを妨げている箇所

RTP の送信そのもの（`TrackPlaybackRunner`、`playbackEngine.ts` 671 行目〜）は、`sink.packets(startPacket)` でパケットを先頭から順に取り出し、実時間に合わせて待ってから送るだけなので、順に読むストリームと相性がよいです。
ファイルの末尾や後ろの位置を読むのは、次の周辺処理です。

| 箇所 | 読む位置 | 逐次ストリームモードでの扱い |
| --- | --- | --- |
| `PlaybackEngine.duration()`（182 行目）→ `input.computeDuration()` | 各トラックの最後のパケット＝ファイルの末尾まで | 呼ばない。`input.getDurationFromMetadata()`（WebM の Duration、MP4 の mvhd）があればそれ、なければ `Infinity` |
| `planSegment()` に数値の位置を渡したとき → `audioLeadPacket()`（482 行目〜） | `videoSink.getPacket(Number.MAX_VALUE)` で動画の最後のパケット＝末尾まで | 先頭からの再生は `position: undefined`（`planSegment` の早期 return）を使う。`RemoteMediaPlayerImpl.play()` は今 `0` を渡しているので、逐次モードでは `undefined` にする |
| `seek()` / `pause()` → `play()`（`planSegment(position)`） | 位置以前のキーフレーム＝今の読み位置より後ろ（捨てた範囲）になり得る | `seek()` は `NotSupportedError`。一時停止からの再開は「止めた位置以降の次のキーフレーム」から（前方だけ読む） |
| `getOrCreateSession()`（604 行目〜）、ループ、`ended` 後の `play()` | 同じ入力を先頭から開き直す | 一度しか読めないので不可。`loop: true` は `TypeError`、`ended` 後の `play()` は `InvalidStateError` |

コンテナの並びの条件（mediabunny の demuxer の動き）：

- **MP4**：`moov` が `mdat` より後ろにある（mediabunny `Mp4OutputFormat` の既定 `fastStart: false` を含む、多くの録画 MP4）と、`moov` を探すために `mdat` を読み飛ばし、その間にサンプルのデータがキャッシュから捨てられるので「already-evicted」エラーになります。逐次モードで使えるのは、`moov` が先頭にある（faststart）MP4 か断片化 MP4 だけです。**テストの `createH264Mp4()`（`remoteMediaPlayerTestUtils.ts` 207 行目、`new Mp4OutputFormat()`）は `moov` が末尾なので、逐次モードのテストには faststart の変種が要ります。**
- **WebM**：クラスターを順に読むので使えます。サイズ不明のソースでは `Cues` を探しに行かない（`matroska-demuxer.ts` の `fileSize === null` の分岐）ため、werift `MediaRecorder` の `stream` 出力（Cues / Duration なし）も使えます。
- **音声と動画の並び（インターリーブ）**：音声と動画の `TrackPlaybackRunner` は別々の `EncodedPacketSink` で同じ `Input` を読みます。2 つの読み位置の差がキャッシュの上限を超えると、遅れている側がエラーになります。逐次モードのキャッシュの上限は、この差（とキーフレームの確認で戻る分）で下限が決まります。

### 2.6 現在のメモリ（入力ごと、プレイヤー 1 つあたり）

| 経路 | 現在のメモリ | 原因 |
| --- | --- | --- |
| リモート `path` | キャッシュ 8 MiB まで | `FilePathSource`（問題なし） |
| リモート `buffer` | 利用者の `Buffer`（`ArrayBuffer` はさらにコピー 1 つ） | `toBuffer()` のコピー |
| リモート `stream` | ファイル全体（読み込み中は約 2 倍） | `readStreamToBuffer()` + `Buffer.concat()` |
| ポリフィル `path` | 開くたびにファイル全体（ループのたびに読み直し） | `seekable: false` の `readFile()` |
| ポリフィル `binary` | 利用者の `Buffer`（`ArrayBuffer` はコピー） | `sourceIo.ts` の `toBuffer()` |
| ポリフィル `stream` | ファイル全体（読み込み中は約 2 倍）、`replaceSource()` まで保持 | `readEntireStream()` + `resolvedFile` |

---

## 3. 問題

1. **メモリ**：`stream` 入力（リモート・ポリフィルとも）とポリフィルの `path` 入力で、プレイヤー 1 つにつきファイル全体がメモリに載ります。`Buffer.concat()` の時点では、チャンクの配列と連結後の `Buffer` が同時に存在するので、一時的にファイルの約 2 倍のメモリを使います。たとえば 2 Mbps で 1 時間の録画は約 900 MB なので、読み込みの間は約 1.8 GB を使うことになります。カメラごとや視聴者ごとにプレイヤーを作ると、その数だけ増えます。`ArrayBuffer` を渡した場合も不要なコピーが 1 つできます。
2. **再生開始までの時間**：`createRemoteMediaPlayer()` は、ダウンロードが終わるまで resolve しません。先頭だけを見たい場合や、途中にシークする場合も、ファイル全体を待つことになります。
3. **中断できない**：`createRemoteMediaPlayer` の `stream` 読み込みには上限も `AbortSignal` もないため、大きすぎるファイルや止まったストリームを途中でやめられません（ポリフィルは `signal` で中断できるが、上限はない）。

メモリの使用量と時間は実測しておらず、上の数値はコードからの見積もりです（完了条件で、決定的な I/O の確認と、GC 後の測定の両方を求めます）。

---

## 4. 設計

### 4.0 設計方針

- **P1 ファイルの大きさに比例するメモリを werift が持たない**：メディアデータは、利用者が渡した `Buffer`（参照するだけでコピーしない）か、mediabunny のキャッシュ（上限つき）にしか置かない。`readFile()`、`Buffer.concat()`、チャンク配列へのため込みを、ファイル再生の経路から無くす。
- **P2 キャッシュの上限は入力の種類ごとに 1 つの内部定数**：`playbackEngine.ts` に定数として置き（モジュールスコープの書き換えない `const` なので可）、4.7 の測定で「テスト行列が通る最小の値 + 余裕」に決めて TSDoc に書く。公開オプションにはしない。
- **P3 一度しか読めない入力は、ディスクへ逃がすか、順に読んで捨てる**：シークが要る既定の `stream` は一時ファイルへ、シークしない `sequential` は `ReadableStreamSource` で。
- **P4 どこでも背圧を効かせる**：ストリームから一時ファイルへの書き出しは 1 チャンクずつ書き終わるのを待ち、`sequential` は再生が要求した分しか読まない。werift の中で読み込みが先行してメモリにたまる箇所を作らない。
- **P5 ディスクを使う場合も後始末を確実に**：一時ファイルは開いた直後に unlink し、ファイルハンドルだけで読み書きする。プロセスが落ちてもディスクに残らない。

### 4.1 入力ごとの新しい設計とメモリの上限

| 経路 | 新しい実装 | werift が持つメモリの上限 | ディスク | 作成までの待ち | シーク / ループ |
| --- | --- | --- | --- | --- | --- |
| リモート `path` | `FilePathSource`（変更なし、キャッシュ定数だけ見直す） | `FILE_CACHE_BYTES` | なし | ヘッダー | 可 |
| リモート `source`（範囲読み込み、新規） | `CustomSource` | `RANGE_CACHE_BYTES` + 読み途中の要求分 | なし | ヘッダー（+ Cues） | 可 |
| リモート `stream`（既定） | 一時ファイルへ書き出し → `CustomSource`（ファイルハンドルから読む） | 1 チャンク + `FILE_CACHE_BYTES` | ファイル全体（プレイヤーが止まるまで） | ストリームの終わりまで | 可 |
| リモート `stream` + `sequential: true`（新規） | `ReadableStreamSource` | `SEQUENTIAL_CACHE_BYTES` + 1 チャンク | なし | ヘッダー | 不可（前方への再開だけ） |
| リモート `buffer` | `BufferSource`（`ArrayBuffer` もコピーしない） | 0（利用者の `Buffer` だけ） | なし | なし | 可 |
| ポリフィル `path` | `FilePathSource`（`readFile()` をやめる） | `FILE_CACHE_BYTES` | なし | ヘッダー | ループ可 |
| ポリフィル `binary` | `BufferSource`（`ArrayBuffer` もコピーしない） | 0（利用者の `Buffer` だけ） | なし | なし | ループ可 |
| ポリフィル `stream` | 一時ファイルへ書き出し → `CustomSource` | 1 チャンク + `FILE_CACHE_BYTES` | ファイル全体（`replaceSource()` で置き換わるまで） | ストリームの終わりまで | ループ可 |

`replaceSource()` の切り替え中は、古い `Input` と新しい `Input` が一時的に両方開いているので、上限は 2 つ分になります（現在と同じ。TSDoc に書く）。

### 4.2 範囲読み込み入力（リモート、新規）

公開型（`remoteMediaPlayer.ts`、mediabunny の型は出さない）：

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

- オプション名は `source` とします（`RemoteMediaPlayerSource` 型名と紛らわしければ `range` などに変えてよいが、文書・テスト・changelog を一括でそろえること）。
- `assertSingleSource()` に `source` を加え、メッセージを「exactly one of path, buffer, stream or source」に変えます。`size` が非負整数でない、`read` が関数でない場合は `TypeError`（`createRemoteMediaPlayer` の reject）にします。
- `read` が Node の `Readable` を返したら `Readable.toWeb()` で変換します（GCS の `createReadStream({ start, end })`、S3 `GetObject` の `Body` をそのまま返せるように）。`ReadableStream` を返すと、mediabunny はチャンクを受け取りながらキャッシュに入れるので、範囲全体を 1 つの `Uint8Array` にするより一時メモリが少なくなります。TSDoc で `ReadableStream` / `Readable` を勧めます。
- TSDoc に、GCS（`end` は包含）・S3 / HTTP の `Range: bytes=start-(end-1)` と、`end` が排他であることの対応を書きます。
- 内部（`playbackEngine.ts`）：`ReplayableUserMediaSource` に `{ range }` 変種を加え、`createReplayableSource()` は読まずにそのまま返します。`createInput()` は開くたびに新しい `CustomSource` を作ります。
  - `read: (start, end) => userRead(start, end, { signal })`。`signal` は `Input` ごとの `AbortController` のもので、`CustomSource` の `dispose` で abort します（`stop()` で読み途中の HTTP 要求も止まる）。
  - `handleUnhandledError: () => undefined`（プリフェッチの失敗を unhandled rejection にしない）。
  - `maxCacheSize: RANGE_CACHE_BYTES`。`prefetchProfile` は、`network`（読み先を最大 8 MiB ずつ広げるので、読み途中の分だけメモリが増える）と `fileSystem`（64 KiB 単位、要求回数が増える）を 4.7 の測定で比べ、メモリの上限を守れる方を選びます。`network` を選ぶ場合は、上限に読み途中の要求分を含めて測ります。

### 4.3 既定の `stream`：一時ファイルへ書き出す（リモート・ポリフィル共通）

シークやループのためにランダムアクセスが要る既定の `stream` は、メモリではなく一時ファイルに書き出します。

- **共通の部品**（`nonstandard/userMedia/` 配下の新規ファイル、例：`spooledFile.ts`）：
  - `spoolStream(stream, { signal, maxBytes, directory })`：`fs.mkdtemp()` で一時ディレクトリを作り、ファイルを `"w+"` で開いた直後に **ファイルとディレクトリを削除（unlink / rmdir）** し、`FileHandle` だけを持ちます。ストリームのチャンクを 1 つずつ `fileHandle.write()` し、書き終わるのを待ってから次を読みます（背圧、メモリは 1 チャンク）。終わったら書いたバイト数（`size`）と先頭バイト（コンテナ判定用、数バイト）を記録します。
  - 中断（`signal`）・上限超過（`maxBytes`）・ストリームのエラー・書き込みエラー（`ENOSPC` など）のときは、ストリームを閉じ（`Readable#destroy()` / `ReadableStream#cancel()`）、`FileHandle` を閉じて reject します。
  - `SpooledFile` は参照カウントを持ちます。`createInput()` は開くたびに `acquire()` し、その `CustomSource`（`read` は `fileHandle.read()`、`prefetchProfile: "fileSystem"`、`maxCacheSize: FILE_CACHE_BYTES`）の `dispose` で `release()` します。持ち主（プレイヤー / レジスタ）も 1 つ参照を持ち、手放すと `release()` します。0 になったら `FileHandle` を閉じます。これで「古い `Input` がまだ読んでいる間に持ち主が手放す」競合でもファイルが先に閉じません。
  - 参照カウントと `FileHandle` は `SpooledFile` インスタンスのフィールドに持ちます（モジュールスコープの状態禁止）。
- **リモート**：`createReplayableSource()` は `stream`（`sequential` なし）を `spoolStream()` に渡し、`{ spool }` 変種を返します。プレイヤーは `stop()` で持ち主の参照を手放します。作成に失敗・中断したときも手放します。
- **ポリフィル**：`resolveFile()` の `stream` を `spoolStream()` にし、`ResolvedFile` に `{ spool }` 変種を加えます。
  - `resolvedFile` を置き換える箇所（`commitReplacement()`、`switchLazily()`、`getPlayer()` の世代違いで捨てる結果）で、古い `SpooledFile` の持ち主の参照を手放します。古いプレイヤーの `Input` は自分の参照を持つので、切り替え前に閉じることはありません。
  - レジスタの `stop()` は終端ではないので、`SpooledFile` は `replaceSource()` で置き換わるまで保持します（ディスクを使い続ける。メモリは使わない）。これを TSDoc とガイドに書きます。
  - コンテナの判定（`containerOf()`）は、`SpooledFile` が記録した先頭バイトで行います。
  - エラーは従来どおり `AbortError` / `NotReadableError` に変換します（`ENOSPC` などの書き込みエラーも `NotReadableError`）。
- **公開オプション**（リモート `RemoteMediaPlayerOptions`、ポリフィル `CreateMp4WebmRegisterOptions` / `Mp4WebmSource`）：
  - `signal?: AbortSignal`（リモートのみ新規）：`createRemoteMediaPlayer()` の作成全体（書き出し、ヘッダー読み込み、`computeDuration()`）を中断し `AbortError` で reject。resolve 後は無視。
  - `maxBytes?: number`（`stream` のみ）：書き出したバイト数が超えた時点で中断し、リモートは `RangeError`、ポリフィルは `NotReadableError`。既定は無制限。
  - `tempDirectory?: string`（`stream` のみ、既定 `os.tmpdir()`）：一時ファイルの場所。
- `polyfill/sourceIo.ts` の `readEntireStream()` を使っているのは `registers/mp4Webm.ts` の `resolveFile()` だけ（develop `d8080cfd` で確認）なので、置き換えたら削除します。エラーの変換（`mapStreamError()`）は共通部品の呼び出し側で引き続き使います。

### 4.4 逐次ストリームモード（リモート、新規：`{ stream, sequential: true }`）

ストリームのインターフェースだけを受け取り、RTP の送信に必要な分だけを先頭から順に読む方式です。ディスクも使わず、メモリは `SEQUENTIAL_CACHE_BYTES` までです。

- `sequential` は `stream` とだけ組み合わせられます（他の入力と組み合わせたら `TypeError`）。
- 内部では「一度だけ開ける」入力として扱い、`createInput()` で `ReadableStreamSource`（Node の `Readable` は `Readable.toWeb()` で変換、`handleUnhandledError: () => undefined`、`maxCacheSize: SEQUENTIAL_CACHE_BYTES`）を作ります。開き直しの経路（`getOrCreateSession()`）に入ったら `InvalidStateError` にします。`createFileMediaPlayer` からは使えないよう、型で `createRemoteMediaPlayer` 専用にします。
- 背圧：上流（HTTP のレスポンスなど）は再生の速さに合わせて読まれるので、**接続は再生の間ずっと開いたまま** になる（署名付き URL の期限、アイドルタイムアウトに注意）ことを TSDoc に書きます。

| 操作 | 逐次ストリームモードでの動き |
| --- | --- |
| `createRemoteMediaPlayer()` | ヘッダー（トラック、コーデック設定、最初のタイムスタンプ）を読んだ時点で resolve。`computeDuration()` は呼ばない |
| `duration` | `input.getDurationFromMetadata()` の値。メタデータがなければ `Infinity`（`HTMLMediaElement.duration` の、長さの分からないストリームと同じ） |
| `play()`（最初） | 先頭から（`planSegment(undefined)`、末尾を読まない） |
| `pause()` → `play()` | 止めた位置以降で、動画は次のキーフレーム、音声はその時刻以降のパケットから再開（前方だけ読む）。止めている間はストリームを読み進めない |
| `seek()` | `NotSupportedError`（`DOMException`）で reject、状態は変えない |
| `loop: true` | `createRemoteMediaPlayer()` が `TypeError` |
| 最後まで送った後 | `ended`。`play()` は `InvalidStateError`（巻き戻せない） |
| `stop()` | `Input.dispose()` でストリームを cancel（`Readable` は destroy） |
| `signal` / `maxBytes` / `tempDirectory` | `signal` は作成中の中断。`maxBytes` と `tempDirectory` は意味がないので `TypeError` |

使えるファイル（2.5）：WebM（Cues 不要）、`moov` が先頭の MP4、断片化 MP4。`moov` が末尾の MP4 は、作成時に検出できればその時点で、できなければ再生中の `onError` で、「`moov` が末尾の MP4 は `sequential` なしの `stream` / `path` / `buffer` / `source` を使う」という分かるメッセージのエラーにします（mediabunny の「already-evicted」をそのまま出さない）。

### 4.5 `buffer` / `binary`：コピーしない

- `playbackEngine.ts` と `polyfill/sourceIo.ts` の `toBuffer()` で、`ArrayBuffer` を `Buffer.from(arrayBuffer)`（共有、コピーなし）にします。`Buffer` / `ArrayBufferView` はすでにコピーしていません。
- 2 つの `toBuffer()` は同じ処理なので 1 つにまとめます（`polyfill` が `nonstandard` 側を import する向き）。
- TSDoc に「`buffer` / `binary` はコピーせず参照するので、再生中に書き換えないこと。プレイヤー（レジスタ）が持つ間は解放されないこと」を書きます。`SharedArrayBuffer` は従来どおり受け付けるかを実装時に確認し、テストで固定します。

### 4.6 `path`：ポリフィルも必要な範囲だけ読む

- `createInput()` の `seekable` 引数をなくし、`path` は常に `FilePathSource`（`handleUnhandledError: () => undefined`、`maxCacheSize: FILE_CACHE_BYTES`）で開きます。`openPlaybackSession()` の `seekable` オプションと、`createRemoteMediaPlayer` の `{ seekable: true }` も削除します。
- 挙動の違い：ファイルを開いたままにする（`Input.dispose()` で閉じる）ので、再生中にファイルが置き換えられた場合の挙動が変わり得ます。存在しない・読めないファイルのエラーが、ポリフィルで従来どおり `NotReadableError`（`mapMediaIoError()`）になることをテストで確認します。

### 4.7 キャッシュの上限を決める

- 定数 `FILE_CACHE_BYTES`、`RANGE_CACHE_BYTES`、`SEQUENTIAL_CACHE_BYTES` を `playbackEngine.ts` に置きます（初期値はそれぞれ mediabunny の既定 8 MiB / 8 MiB / 32 MiB）。
- 7 章のテスト行列（コンテナ × コーデック × キーフレーム間隔 × 音声・動画の有無、`sequential` は faststart MP4 と WebM）を、上限を半分ずつ小さくしながら流し、「already-evicted」エラーや RTP の送信遅れ（予定時刻からの遅れ）が出ない最小の値を探します。その 2 倍程度（ただし mediabunny の既定以下）を採用し、測った値と決めた値を PR と定数の TSDoc に書きます。
- `sequential` の上限は、音声・動画の読み位置の差とキーフレーム間隔で下限が決まるので、TSDoc に「キーフレーム間隔が長い（ビットレート × 間隔が上限を超える）ファイルは `sequential` で使えない」と書き、超えた場合のエラーメッセージも 4.4 と同じく分かるものにします。

### 4.8 文書

- `remoteMediaPlayer.ts` の TSDoc：4.1 の表（入力ごとのメモリ・ディスク・待ち時間・シーク）、`end` 排他と GCS / S3 / HTTP の対応、`read` が繰り返し呼ばれること、`stream` が一時ファイルを使うこと（`tempDirectory`、ディスク容量、`maxBytes`）、`sequential` でできない操作・使えるファイル・接続が再生中ずっと開くこと、`buffer` をコピーしないこと、Cues のないファイルは範囲読み込みで多くの範囲を読むこと。
- `docs/polyfill/guide.md` 344 行目付近：`path` は必要な範囲だけ読む、`binary` はコピーしない、`stream` は一時ファイルに書き出してレジスタが `replaceSource()` まで持つ（ディスク）、`maxBytes` / `tempDirectory`。
- `changelog.md` Unreleased：新機能（`source`、`sequential`、`signal` / `maxBytes` / `tempDirectory`）と、挙動の変更（`stream` がメモリではなく一時ファイルを使う、ポリフィルの `path` が全体を読まない、`buffer` / `binary` の `ArrayBuffer` をコピーしない）。パッチリリース扱い（AGENTS.md Do 13）。
- `README.md` 133 / 148 行目付近：範囲読み込みと、メモリがファイルの大きさに依存しないことに一言触れる。
- `examples/mediachannel/remote_player/README.md`：`fetch` の Range 要求で `source.read` を書く短い例。例のコード（`server.ts`）は変えない（変える場合は `npm run examples:e2e` が必要）。
- 公開 API が変わるので `npm run doc` で `doc/` を再生成します。

### 4.9 対象外（別チケットにする）

- ポリフィルのレジスタへの範囲読み込み入力・逐次ストリームモードの追加（既存の入力のメモリはこのチケットで一定になる。新しい入力の追加は `replaceSource()` の競合処理への影響が大きい）。
- 既定の `stream` で、書き出しの途中から再生を始めること（`CustomSource` は最初にサイズが要るため、サイズの分からないストリームでは単純にはできない）。
- `url` 入力（mediabunny `UrlSource`）、キャッシュの上限の公開オプション化。
- 逐次ストリームモードでのループ・巻き戻し（開き直すたびに新しいストリームを返すファクトリーを受け取れば可能）と、前方へのシーク（読み飛ばし）。
- demuxer のインデックス（サンプルテーブルなど）のメモリの削減。

---

## 5. 技術的な実装アプローチ（まとめ）

1. `nonstandard/userMedia/` に共通部品を追加：`spoolStream()` / `SpooledFile`（4.3）、ストリームの読み出し（`Readable` / `ReadableStream` の両対応、`signal`、`maxBytes`、中断時に閉じる）、`toBuffer()`（コピーなし、4.5）。
2. `playbackEngine.ts`：
   - `UserMediaSource` / `ReplayableUserMediaSource` に `{ range }`、`{ spool }`、一度だけ開ける `{ sequential }` を追加。`createReplayableSource(options, { signal, maxBytes, tempDirectory })`。
   - `createInput()`：`path` → `FilePathSource`（`seekable` 廃止）、`buffer` → `BufferSource`、`range` → `CustomSource`（`Input` ごとの `AbortController`）、`spool` → `CustomSource`（`acquire` / `release`）、`sequential` → `ReadableStreamSource`。キャッシュは 4.7 の定数。
   - 逐次モード用：前方のキーフレームから始める `planSegment` の変種（既存の `sink.getNextKeyPacket()` を使う補助関数、1245 行目付近と同じ形）、開き直しの禁止。
   - `readStreamToBuffer()` と `readFile()` の分岐を削除。
3. `remoteMediaPlayer.ts`：公開型と `source` / `sequential` / `signal` / `maxBytes` / `tempDirectory`、引数検証、`stop()` で `SpooledFile` を手放す、逐次モードの操作（4.4 の表）、作成中の中断時の後片付け（`engine.stop()` / `session.input.dispose()` / `SpooledFile` の解放）。
4. ポリフィル（`registers/mp4Webm.ts`、`sourceIo.ts`）：`resolveFile()` の `stream` を `spoolStream()` に、`ResolvedFile` に `{ spool }`、`resolvedFile` を置き換える 3 か所で古い `SpooledFile` を手放す、`containerOf()` を記録した先頭バイトで判定、`maxBytes` / `tempDirectory` の受け渡し、`toBuffer()` の共通化。
5. テストの共通 Arrange（`remoteMediaPlayerTestUtils.ts`）：
   - 範囲読み込み入力を作るヘルパー（読んだ範囲・同時に読み途中の要求数・`signal` の記録、遅延、指定オフセットでの失敗、返す型の切り替え）。
   - 読まれたバイト数を記録する `ReadableStream`（`highWaterMark: 0` の pull 型、小さなチャンク）と Node `Readable` を作るヘルパー。
   - **大きな仮想ファイル**：短いメディアに大きなパディング（WebM の Void 要素、MP4 の `free` box）を入れ、全体をメモリに持たずにチャンクを生成するストリーム / `read`（メモリ測定で、テスト自身がファイル全体を持たないようにするため）。
   - `createH264Mp4()` に `fastStart`（`"in-memory"` と `"fragmented"`）を選べる引数。
   - 一時ファイルの作成・削除を観察するため、`spoolStream()` にファイルシステム操作を差し込めるオプション（`@internal`、テスト用の seam。モンキーパッチしない）。
6. メモリ測定テスト（`tests/nonstandard/` に 1 ファイル）：`tests/memleak/heapUtils.ts` の `forceGcAndSettle()` で GC してから `process.memoryUsage().arrayBuffers` と `heapUsed` を測り、4.1 の各経路で、大きな仮想ファイル（例：256 MiB）を開いて数秒再生・シークしたときの増加が上限 + 余裕に収まることを確認します。

---

## 6. 考慮すべき制約・注意点

- **公開 API に mediabunny の型を出さない**：`CustomSourceOptions` などは `playbackEngine.ts` の内側だけで使う。`@internal` の型を変えたら `npm run test:types --workspace import-test` で公開宣言が壊れていないか確認する。
- **モジュールスコープの状態禁止**（ルート AGENTS.md）：`AbortController`、`FileHandle`、参照カウントはプレイヤー / レジスタ / `SpooledFile` / `Input` ごとのオブジェクトのフィールドに持つ。キャッシュの上限は書き換えない `const`。`tests/moduleState.test.ts` が検査する。
- **モンキーパッチ禁止**：mediabunny のオブジェクトのメソッドを差し替えない。`dispose` などはコンストラクターのオプションで渡す。テストの seam は `@internal` のオプションで渡す。
- **erasable な TypeScript**：`enum` やパラメータープロパティを使わない。
- **一時ファイルの後始末**：開いた直後に unlink する（P5）。unlink に失敗した場合（権限など）はファイルを閉じて reject し、ディスクに残さない。`FileHandle` を閉じ忘れると Node が GC 時に警告を出すので、作成失敗・中断・`stop()`・`replaceSource()` のすべての経路で参照カウントが 0 になることをテストで確かめる。
- **ディスクの容量**：既定の `stream` はファイル全体のディスクを使う。`maxBytes` で上限を付けられること、`ENOSPC` が分かるエラーになることを TSDoc に書く。読み取り専用のコンテナなどで一時ファイルを作れない場合は reject し、`sequential` / `source` を勧めるメッセージにする（黙ってメモリにため込む逆戻りはしない）。
- **開き直し**：エンジンは同じ入力から `Input` を何度も開く。範囲読み込みの `read` と `SpooledFile` は何度読まれてもよい前提にし、`Input` ごとに独立した `CustomSource` と `AbortController` を使う。古い `Input` の `dispose` が新しい `Input` の読み込みを止めないこと。
- **`replaceSource()` の競合**：過去のレビューでは `replaceSource()` の競合が繰り返し指摘されている。`SpooledFile` の解放を足す 3 か所について、`tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts` の行列（操作 × 割り込みの時点）に「解放したファイルを読まない」「最後に参照カウントが 0（または現在の 1 つだけ）」の確認を加える。
- **Cues / Duration のないファイル**：範囲読み込みでは `computeDuration()` やシークがファイルの多くを読み得る（メモリはキャッシュの上限内だが、転送量と時間が増える）。読んだバイト数を記録し、TSDoc に書く。
- **逐次ストリームモードは「末尾を読まない」ことが前提**：末尾や後ろを読む呼び出し（`computeDuration()`、`getPacket(Number.MAX_VALUE)`、`getKeyPacket(位置)`、`Input` の開き直し）が逐次モードの経路に入らないことを、読まれたバイト数の上限で確かめる（2.5 の表）。該当箇所の TSDoc にテスト名を書いておく。
- **逐次ストリームモードと `RemoteMediaPlayerState`**：`ended` から `play()` できない、`seek()` できないという違いを状態遷移の TSDoc に書き、既存の状態遷移テストは `sequential` なしで変えない。
- **エラーの届き方**：プリフェッチの失敗が unhandled rejection にならないこと（`handleUnhandledError`）。再生中の読み込み失敗は `onError` に出て `paused` に戻る既存の経路に乗ること。`stop()` 後の読み込み失敗・中断は `onError` に出さないこと。
- **既存の挙動を変えない**：`path` / `buffer` / `stream` の再生・シーク結果、ポリフィルの `AbortError` / `NotReadableError` の対応、`replaceSource` のテスト（`polyfillMp4WebmReplaceSource*.test.ts`）は、テストを変えずに通ること（メモリの持ち方だけが変わる）。
- **メモリ測定の安定性**：GC 後の `arrayBuffers` は他のテストの影響を受けるので、測定テストは独立したファイルにし、上限に十分な余裕（例：上限の 2 倍 + 16 MiB）を取る。決定的な確認（I/O の形）は 7 章の C 系で別に行い、測定はその補強とする。
- **テストの書き方**：Arrange / Act / Assert、共通 Arrange は `remoteMediaPlayerTestUtils.ts` に置き、Act / Assert に日本語コメント。テスト名を TSDoc から参照する既存の書き方（`tests/... "テスト名"`）に合わせる。

---

## 7. 完了条件

### メモリ（すべての入力）

- [ ] **M1** ファイル再生の経路（`playbackEngine.ts`、`userMedia.ts`、`remoteMediaPlayer.ts`、`polyfill/registers/mp4Webm.ts`）から、`readFile()`、`Buffer.concat()`、チャンク配列へのため込みが無くなっている。
- [ ] **M2** 4.1 の 8 経路それぞれで、大きな仮想ファイル（例：256 MiB）を開いて再生・（できる経路は）シーク・ループしたとき、GC 後の `arrayBuffers` の増加が 4.1 の上限 + 余裕に収まる（6 章の測定テスト）。比較のため、develop の `stream` 入力では収まらないことを PR に記録する。
- [ ] **M3** 4.7 の手順でキャッシュの上限を決め、測った最小値・採用した値・測定に使ったテスト行列を PR と定数の TSDoc に書いている。
- [ ] **M4** `ArrayBuffer` を `buffer` / `binary` に渡したとき、コピーされない（再生に使われる `Buffer` が同じ `ArrayBuffer` を参照する）ことをテストで確認する。

### 範囲読み込み入力

- [ ] **C1** `createRemoteMediaPlayer({ source: { size, read } })` で MP4（H.264 + Opus）と WebM（werift `MediaRecorder` の Cues あり）を開き、`play()` / `seek()` / `pause()` / `stop()` が `buffer` 入力と同じ結果（`duration`、`seek` の `{ requested, actual }`、送られる RTP）になる。
- [ ] **C2** Cues のあるファイルで、`createRemoteMediaPlayer()` の resolve 時点と中ほどへのシーク後に、`read` で読んだバイト数の合計がファイルサイズより十分小さい（例：半分未満）。Cues のないファイルについても読んだバイト数を記録し、TSDoc に書く。
- [ ] **C3** `read` が `Uint8Array` / `Buffer` / `ReadableStream` / Node `Readable` のどれを返しても動く（表形式のテスト）。長さが違う場合はエラーになる。
- [ ] **C4** `stop()` で読み途中の `read` の `signal` が abort される。作成時の `read` の失敗は `createRemoteMediaPlayer()` の reject、再生中の失敗は `onError` + `paused`。unhandled rejection が出ない。

### 既定の `stream`（一時ファイル）

- [ ] **C5** リモートとポリフィルの `stream`（`Readable` / `ReadableStream`）で、再生・シーク・ループの結果が `buffer` 入力と同じ。
- [ ] **C6** 書き出し中、ストリームから読んだバイト数と書き終わったバイト数の差が常に 1 チャンク以下（背圧）。
- [ ] **C7** 一時ファイルは書き出しの開始時点でディレクトリから消えている（`tempDirectory` に何も残らない）。`stop()`（リモート）、`replaceSource()` による置き換え（ポリフィル）、作成の失敗・中断の後に、`FileHandle` が閉じられている（参照カウント 0）。`replaceSource()` の切り替え中は、古いプレイヤーが読み終わるまで閉じない（競合行列のテスト）。
- [ ] **C8** `signal` の abort で `AbortError`（ポリフィルは従来どおり）、`maxBytes` 超過でリモートは `RangeError`・ポリフィルは `NotReadableError`、ちょうど `maxBytes` は開ける。どの場合もストリームが閉じられ（`Readable` は destroyed、`ReadableStream` は cancel）、一時ファイルが閉じられる。
- [ ] **C9** 一時ファイルを作れない（存在しない `tempDirectory`）・書き込みに失敗する場合、`sequential` / `source` を勧めるメッセージのエラーになり、メモリにため込まない。

### 逐次ストリームモード

- [ ] **C10** `{ stream, sequential: true }` で WebM（werift `MediaRecorder` の `stream` 出力、Cues / Duration なし）と faststart の MP4、断片化 MP4 を、`Readable` と `ReadableStream` の両方で開いて最後まで再生でき、送られる RTP（パケット数、順序、タイムスタンプ）が `buffer` 入力で先頭から再生した場合と同じ。
- [ ] **C11** `createRemoteMediaPlayer()` の resolve 時点で、ストリームから読んだバイト数がヘッダー + `SEQUENTIAL_CACHE_BYTES` 程度。再生中は「その時点までに送ったメディアのバイト位置 + `SEQUENTIAL_CACHE_BYTES` + 1 チャンク」を超えて読まない（`highWaterMark: 0` の計測用ストリームで確認）。
- [ ] **C12** `duration` はメタデータがあればその値、なければ `Infinity`。`seek()` は `NotSupportedError` で reject し、状態と位置を変えない。`loop: true`、`maxBytes`、`tempDirectory`、`stream` 以外との組み合わせは `TypeError`。
- [ ] **C13** `pause()` → `play()` で、止めた位置以降の次のキーフレームから再開し、最初の動画フレームがキーフレーム、RTP の seq と timestamp が続く。止めている間はストリームを読み進めない。
- [ ] **C14** 最後まで送ると `ended`、その後の `play()` は `InvalidStateError`。`stop()` でストリームが cancel / destroy される。
- [ ] **C15** `moov` が末尾の MP4、キャッシュの上限を超えるキーフレーム間隔のファイルは、mediabunny の「already-evicted」ではなく、他の入力を勧めるメッセージのエラーになる。unhandled rejection は出ない。

### `path` / 共通

- [ ] **C16** ポリフィルの `path` がループ・再開のたびにファイル全体を読まない（`FilePathSource` で開く）。存在しないファイルは従来どおり `NotReadableError`。
- [ ] **C17** `path` / `buffer` / `stream` / `source` のうち 0 個または 2 個以上を渡すと `TypeError`。`size` や `read` が不正な場合も `TypeError`。

### 文書

- [ ] **D1** `remoteMediaPlayer.ts` の TSDoc に 4.8 の内容（4.1 の表を含む）。
- [ ] **D2** `docs/polyfill/guide.md`、`README.md`、`changelog.md`（Unreleased、新機能と挙動の変更）、`examples/mediachannel/remote_player/README.md` を更新。
- [ ] **D3** `npm run doc` で再生成し、`npm run doc:check` が通る。

### 検証

- [ ] `cd packages/webrtc && npm run type && npm test`（特に `tests/nonstandard/remoteMediaPlayer.test.ts`、メモリ測定テスト、`polyfillMp4WebmReplaceSource*.test.ts`、`userMedia.test.ts`、`moduleState.test.ts`、`monkeyPatch.test.ts`）
- [ ] シークの性質テスト（`tests/pbt/remotePlayerSeek/`）に範囲読み込みと一時ファイルの入力の変種を加え、同じシードで `buffer` 入力と `actual` が一致する（`npm test` と `npm run pbt:deep --workspace packages/webrtc -- --suite <該当 suite>`）。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`
- [ ] `npm run format`
