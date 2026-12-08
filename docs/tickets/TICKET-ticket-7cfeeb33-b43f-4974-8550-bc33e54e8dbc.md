## 概要

`createRemoteMediaPlayer({ stream })` と、ポリフィルの `createMp4WebmRegister({ stream })` は、受け取った `stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。
そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。
クラウドストレージにある長い録画を再生する用途では、この 2 点が問題になります。

このチケットでは、ファイル全体をメモリに持たずに再生できる入力を 2 つ追加します。

1. **範囲読み込み入力 `source: { size, read(start, end) }`**（GCS / S3 / HTTP Range）：必要な範囲だけを読み、シーク・ループもできる。リモートのファイルにはこちらを勧める。
2. **逐次ストリームモード `{ stream, sequential: true }`**：ストリームのインターフェースだけを受け取り、RTP の送信に必要な分だけを先頭から順に読む（読んだ分は一定量を超えると捨てる）。範囲読み込みができない入力（変換中のパイプ、Range 非対応の HTTP など）向けで、先頭からの再生と一時停止だけができ、シーク・ループはできない。

あわせて、従来の `stream` 入力（全体を読む方式）に中断（`signal`）と上限（`maxBytes`）を付け、`Buffer.concat()` による一時的な 2 倍のメモリを避け、`stream` がファイル全体をメモリに載せることを TSDoc とガイドに明記します。

- 確認したコミット: develop `d8080cfd`（このブランチの HEAD は `44004d85`、チケット追加のみ）
- 依存ライブラリ: `mediabunny` `^1.62.1`（`packages/webrtc/package.json`、`node_modules` も 1.62.1）

---

## 1. 目的と背景

### 目的

- クラウドストレージにある長い録画を、ファイル全体をダウンロードせずに `createRemoteMediaPlayer` で再生・シークできるようにする。
- 範囲読み込みができず、ストリームしか渡せない場合でも、ファイル全体ではなく一定量のメモリで先頭から再生できるようにする。
- プレイヤーの作成（`createRemoteMediaPlayer()` の resolve）を、ヘッダーと必要な範囲を読んだ時点で終わらせる。
- `stream` 入力を使い続ける利用者のために、読み込みの中断・上限・メモリのピークを改善し、その挙動を文書に書く。

### 背景

- `RemoteMediaPlayerSource` の TSDoc（`packages/webrtc/src/nonstandard/remoteMediaPlayer.ts` 16 行目〜）には「`path` は必要なときに読む、`buffer` と `stream` は最後まで読む（シークにランダムアクセスが要るため）」と書かれており、現在の動作は意図したものです。
  ただし、ランダムアクセスできる入力として受け付けるのはローカルの `path` だけで、リモートのオブジェクトをランダムアクセスで読む手段がありません。
- mediabunny 1.62.1 には `CustomSource`（`getSize()` と `read(start, end)` だけで範囲読み込みのソースを作れる）があり、werift 側はこれを包むだけで対応できます。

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
| `playbackEngine.ts` 1043〜1072 行目 | `readStreamToBuffer()`：チャンクを配列にためて `Buffer.concat()`。上限・`AbortSignal`・タイムアウトなし。Node `Readable` は `for await`、Web `ReadableStream` は `getReader()` |

- `PlaybackEngine` は `source` を保持し、セッションがないとき（`getOrCreateSession()`、604 行目〜）に `openPlaybackSession()` で **同じ `source` から `Input` を開き直します**。そのため `ReplayableUserMediaSource` は「何度でも開ける」ことが前提です。一度しか読めない `stream` をバッファにしているのはこのためでもあります。
- `playbackEngine.ts` は mediabunny の型を参照するため内部モジュールです（ファイル先頭のコメント）。公開 API に mediabunny の型を出してはいけません。

### 2.2 ポリフィル（`createMp4WebmRegister`）の経路

チケット作成時の説明から、次の点を訂正・補足します。

- ポリフィルの `stream` は `readStreamToBuffer()` ではなく、`polyfill/sourceIo.ts` 367 行目〜の **`readEntireStream(stream, signal)`** で読みます。こちらは `AbortSignal` に対応済みです（`getUserMedia` の `signal`、`stop()`、`replaceSource()` の `signal` で中断され、`AbortError` / `NotReadableError` に変換されます）。上限はなく、最後に `Buffer.concat()` するので一時的な 2 倍のメモリは同じです。
- 読み込んだ `Buffer` は `resolvedFile`（`registers/mp4Webm.ts` 104 行目）にキャッシュされ、`createFileMediaPlayer({ buffer })` に渡されます。レジスタの `stop()` は終端ではない（再 install で再利用できる）ため、`resolvedFile` は `replaceSource()` で置き換わるまで保持されます。
- `createFileMediaPlayer`（`nonstandard/userMedia.ts`）は `seekable: false` で開き、`keepSessionOnEnd: false` なので、**ループや再開のたびに `Input` を開き直します**。`path` の場合は開くたびに `readFile()` でファイル全体を読みます。
- コンテナの判定（`containerOf()`、`isWebmContainer()`）は `Buffer` の先頭 4 バイトか、`path` の拡張子で行っています。

### 2.3 テストと文書の現状

- `stream` 入力で `createRemoteMediaPlayer` を開くテストはありません（`tests/nonstandard/remoteMediaPlayer.test.ts` はすべて `buffer` か `path`）。共通の Arrange は `tests/nonstandard/remoteMediaPlayerTestUtils.ts`、シークの性質テストは `tests/pbt/remotePlayerSeek/`。
- 文書：`README.md`（133・148 行目）、`changelog.md`（Unreleased の `createRemoteMediaPlayer` 項目、「`path` input is read on demand」）、`docs/polyfill/guide.md`（344 行目〜、`stream` の説明にメモリの記述なし）、`examples/mediachannel/remote_player/`（`path` だけを使う）。

### 2.4 mediabunny 1.62.1 で使える入力ソース

| クラス | 特徴 | このチケットでの扱い |
| --- | --- | --- |
| `CustomSource({ getSize, read, dispose?, maxCacheSize?, prefetchProfile?, handleUnhandledError? })` | `read(start, end)` は `Uint8Array` か `ReadableStream<Uint8Array>` を返す（`end` は排他）。返した長さが要求と違うとエラー。並列 2、キャッシュ既定 8 MiB。`Input.dispose()` で `dispose` が呼ばれ、読み途中の `ReadableStream` は cancel される | **採用**（範囲読み込み入力の実体） |
| `ReadableStreamSource(stream, { maxCacheSize })` | サイズ不明の追記型ストリーム。読み込み要求のあった位置までだけストリームを読み進め（`_pull()`、ストリームの背圧が効く）、最後に要求された位置から `maxCacheSize`（既定 32 MiB）より後ろのデータは捨てる。捨てた範囲を読むと「already-evicted part of the cache」エラー | **逐次ストリームモードで採用**（4.6）。後ろへのシーク・開き直しはできない |
| `UrlSource(url, { requestInit, fetchFn, ... })` | HTTP Range を自前で発行 | 対象外：`read` コールバックで利用者が実装できる。将来の `url` 入力は別チケット |

### 2.5 「必要な分だけ順に読む」ことを妨げている箇所

RTP の送信そのもの（`TrackPlaybackRunner`、`playbackEngine.ts` 671 行目〜）は、`sink.packets(startPacket)` でパケットを先頭から順に取り出し、実時間に合わせて待ってから送るだけなので、順に読むストリームと相性がよいです。
ファイルの末尾や後ろの位置を読むのは、次の周辺処理です。

| 箇所 | 読む位置 | 逐次ストリームモードでの扱い |
| --- | --- | --- |
| `PlaybackEngine.duration()`（182 行目）→ `input.computeDuration()` | 各トラックの最後のパケット＝ファイルの末尾まで | 呼ばない。`input.getDurationFromMetadata()`（WebM の Duration、MP4 の mvhd）があればそれ、なければ `Infinity` |
| `planSegment()` に数値の位置を渡したとき → `audioLeadPacket()`（482 行目〜） | `videoSink.getPacket(Number.MAX_VALUE)` で動画の最後のパケット＝末尾まで | 先頭からの再生は `position: undefined`（`planSegment` の早期 return）を使う。`RemoteMediaPlayerImpl.play()` は今 `0` を渡しているので、逐次モードでは `undefined` にする |
| `seek()` / `pause()` → `play()`（`planSegment(position)`） | 位置以前のキーフレーム＝今の読み位置より後ろ（捨てた範囲）になり得る | `seek()` は `NotSupportedError`。一時停止からの再開は「止めた位置以降の次のキーフレーム」から（前方だけ読む） |
| `getOrCreateSession()`（604 行目〜）、ループ、`ended` 後の `play()` | 同じ入力を先頭から開き直す | 一度しか読めないので不可。`loop: true` は `TypeError`、`ended` 後の `play()` は `InvalidStateError` |

さらに、コンテナの並びに次の条件があります（mediabunny の demuxer の動き）。

- **MP4**：`moov` が `mdat` より後ろにある（mediabunny `Mp4OutputFormat` の既定 `fastStart: false` を含む、多くの録画 MP4）と、`moov` を探すために `mdat` を読み飛ばし、その間にサンプルのデータがキャッシュから捨てられるので、再生時に「already-evicted」エラーになります。`moov` が先頭にある（faststart）MP4 か、断片化 MP4 だけが使えます。**テストの `createH264Mp4()`（`remoteMediaPlayerTestUtils.ts` 207 行目、`new Mp4OutputFormat()`）は `moov` が末尾なので、逐次モードのテストには faststart の変種が要ります。**
- **WebM**：クラスターを順に読むので使えます。サイズ不明のソースでは `Cues` を探しに行かない（`matroska-demuxer.ts` の `fileSize === null` の分岐）ため、werift `MediaRecorder` の `stream` 出力（Cues / Duration なし）も使えます。
- **音声と動画の並び（インターリーブ）**：音声と動画の `TrackPlaybackRunner` は別々の `EncodedPacketSink` で同じ `Input` を読みます。2 つの読み位置の差が `maxCacheSize` を超えると、遅れている側がエラーになります。普通に多重化されたファイルでは差は小さいが、片方のトラックがまとめて後ろに置かれたファイルは使えません。

---

## 3. 問題

1. **メモリ**：プレイヤー 1 つにつき、ファイル全体がメモリに載ります。`Buffer.concat()` の時点では、チャンクの配列と連結後の `Buffer` が同時に存在するので、一時的にファイルの約 2 倍のメモリを使います。たとえば 2 Mbps で 1 時間の録画は約 900 MB なので、読み込みの間は約 1.8 GB を使うことになります。カメラごとや視聴者ごとにプレイヤーを作ると、その数だけ増えます。
2. **再生開始までの時間**：`createRemoteMediaPlayer()` は、ダウンロードが終わるまで resolve しません。先頭だけを見たい場合や、途中にシークする場合も、ファイル全体を待つことになります。
3. **中断できない**：`createRemoteMediaPlayer` の `stream` 読み込みには上限も `AbortSignal` もないため、大きすぎるファイルや止まったストリームを途中でやめられません（ポリフィルは `signal` で中断できるが、上限はない）。

メモリの使用量と時間は実測しておらず、上の数値はコードからの見積もりです（完了条件で、読んだバイト数による決定的な確認を求めます）。

---

## 4. 実装すべき変更

### 4.1 【必須】`createRemoteMediaPlayer` に範囲読み込み入力を追加

公開型（`remoteMediaPlayer.ts`、mediabunny の型は出さない）：

```ts
/** Random-access input such as GCS, S3 or HTTP Range reads. */
export interface RemoteMediaPlayerRangeSource {
  /** Size of the whole file in bytes (non-negative integer). */
  size: number;
  /**
   * Bytes `[start, end)` (end exclusive). Return exactly `end - start` bytes.
   * `signal` aborts when the player stops or creation is aborted.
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

- オプション名は提案どおり `source` とします（実装時に `RemoteMediaPlayerSource` 型名との紛らわしさが問題になれば `range` などへ変えてよいが、文書・テスト・changelog を一括でそろえること）。
- `assertSingleSource()` に `source` を加え、メッセージを「exactly one of path, buffer, stream or source」に変えます。`size` が非負整数でない、`read` が関数でない場合は `TypeError` で同期的に（`createRemoteMediaPlayer` の reject として）弾きます。
- `read` が Node の `Readable` を返した場合は `Readable.toWeb()` で `ReadableStream` に変換します（GCS の `createReadStream({ start, end })`、S3 `GetObject` の `Body` をそのまま返せるようにするため）。`Buffer` は `Uint8Array` なのでそのまま渡せます。
- TSDoc に、GCS（`end` は包含）・S3 / HTTP の `Range: bytes=start-(end-1)` と、`end` が排他であることの対応を書きます。

### 4.2 【必須】エンジン内部の対応（`playbackEngine.ts`）

- `UserMediaSource` と `ReplayableUserMediaSource` に範囲読み込みの変種（例：`{ range: RangeReader }`）を加え、`createReplayableSource()` はそれを **読まずに** そのまま返します。
- `createInput()` で、範囲読み込みの変種なら `seekable` に関係なく、開くたびに新しい `CustomSource` を作ります。
  - `getSize: () => size`
  - `read: (start, end) => userRead(start, end, { signal })`。`signal` は `Input` ごとの `AbortController` のもので、`CustomSource` の `dispose` で abort します（`stop()` → `Input.dispose()` で読み途中の HTTP 要求も止まる）。
  - `prefetchProfile: "network"`（遅延の大きい入力向け、要求回数を減らす）。
  - `handleUnhandledError: () => undefined`（`FilePathSource` と同じ。プリフェッチの失敗を unhandled rejection にしない）。読み込み中の失敗は、待っている読み込みの reject として `createRemoteMediaPlayer` の reject、または再生中の `onError` → `paused` に届くことをテストで確認します。
  - `maxCacheSize` は既定（8 MiB）のままにします。公開オプションにはしません（必要になれば別チケット）。
- `PlaybackEngine` は `Input` を開き直すことがあるので、`read` は何度でも呼ばれ得ることを TSDoc に書きます。

### 4.3 【必須】`stream` 入力の中断と上限（`createRemoteMediaPlayer`）

- `RemoteMediaPlayerOptions` に次を追加します。
  - `signal?: AbortSignal`：`createRemoteMediaPlayer()` の作成全体（`stream` の読み込み、範囲読み込み入力のヘッダー読み込み、`computeDuration()`）を中断し、`AbortError`（既存の `createAbortError()`）で reject します。resolve 後は無視します（止めるのは `stop()`）。作成途中で中断したら、開いた `Input` / エンジンを確実に破棄し、`stream` は `Readable#destroy()` / `ReadableStream` の `cancel()` で閉じます。
  - `maxBytes?: number`：`stream` の累計バイト数がこれを超えた時点で読み込みをやめ、ストリームを閉じて `RangeError` で reject します（既定は無制限で、現在の挙動を変えない）。`stream` 以外と組み合わせた場合は無視せず `TypeError` にするか、TSDoc に「`stream` のみ」と書くかを実装時に決めて、テストで固定します。
- 読み込み処理は `nonstandard` 側に 1 つにまとめます。`polyfill` は `nonstandard` を import できますが逆はできないので、`polyfill/sourceIo.ts` の `readEntireStream()` を `nonstandard` 側の共通関数に寄せる（ポリフィルはそれを呼び、エラーを従来どおり `AbortError` / `NotReadableError` に変換する）形にします。ポリフィル側のエラーの種類は変えません。

### 4.4 【必須】`Buffer.concat()` の 2 倍のメモリを避ける

- 推奨：最後まで読んだチャンクを連結せず、チャンク配列とその開始オフセットを持つ内部オブジェクト（例：`ChunkedBytes`）として保持し、`CustomSource` の `read(start, end)` でその範囲だけを（二分探索で）コピーして返します。ピークはファイルの約 1 倍 + キャッシュ（8 MiB）になります。
  - この方式にする場合、ポリフィルのコンテナ判定（`isWebmContainer()` は先頭 4 バイト）と `inspectKindsFromBuffer()` が `Buffer` を前提にしているので、先頭バイトを取り出す関数を用意するか、判定を開いた `Input` のフォーマット（`input.getFormat()`）に寄せます。
- 代替（変更を小さくする場合）：`stream` のサイズは事前に分からないので、先に領域を確保する方式は一般には使えません。`Buffer.concat()` を残し（チャンクが 1 つならコピーしない）、TSDoc に「読み込み中は一時的に約 2 倍」と書くだけに留めます。こちらを選ぶ場合は完了条件 C4 を「文書化」に読み替え、その判断を PR に書くこと。

### 4.5 【必須】文書

- `remoteMediaPlayer.ts` の TSDoc：`stream` と `buffer` はファイル全体をメモリに保持し、`stream` は読み終わるまで `createRemoteMediaPlayer()` が resolve しないこと、長いファイル・リモートのファイルには `source`（範囲読み込み）を使うこと。
- `docs/polyfill/guide.md` 344 行目付近：ポリフィルの `stream` もファイル全体をメモリに読み、レジスタが `replaceSource()` まで保持すること。
- `changelog.md` Unreleased：`source` 入力、`{ stream, sequential: true }`、`signal` / `maxBytes`、メモリの改善（新機能はパッチリリース扱い、AGENTS.md Do 13）。
- `README.md` 133 / 148 行目付近：範囲読み込みに一言触れる。
- `examples/mediachannel/remote_player/README.md`：`fetch` の Range 要求で `source.read` を書く短い例。例のコード（`server.ts`）は変えない（変える場合は `npm run examples:e2e` が必要）。
- 公開 API が変わるので `npm run doc` で `doc/` を再生成します。

### 4.6 【必須】逐次ストリームモード（`{ stream, sequential: true }`）

ストリームのインターフェースだけを受け取り、RTP の送信に必要な分だけを先頭から順に読む方式です。範囲読み込み（4.1）ができない入力のために用意します。

公開 API（`remoteMediaPlayer.ts`）：

```ts
createRemoteMediaPlayer({
  stream: Readable | ReadableStream<Uint8Array>,
  /** Read only as far as playback needs; no seek, no loop, play from the start. */
  sequential: true,
});
```

- `sequential` は `stream` とだけ組み合わせられます（他の入力と組み合わせたら `TypeError`）。`sequential` を付けない `stream` は従来どおり全体を読みます（既定の挙動は変えない）。
- 内部では `ReplayableUserMediaSource` とは別の「一度だけ開ける」入力として扱い、`createInput()` で `ReadableStreamSource`（Node の `Readable` は `Readable.toWeb()` で変換、`handleUnhandledError: () => undefined`）を作ります。`Input` を開き直す経路（`getOrCreateSession()` の再オープン）に入ったら、黙って空のストリームを読むのではなく `InvalidStateError` にします。
- メモリ：`ReadableStreamSource` の `maxCacheSize` に収まります。既定 32 MiB のまま始め、テストで音声・動画の読み位置の差と GOP の大きさに対して足りるかを確かめてから、必要なら値を決めて TSDoc に書きます（公開オプションにはしない）。
- 背圧：`ReadableStreamSource` は要求された位置までしかストリームを読まないので、上流（HTTP のレスポンスなど）は再生の速さに合わせて読まれます。そのため **接続は再生の間ずっと開いたまま** になる（署名付き URL の期限、アイドルタイムアウトに注意）ことを TSDoc に書きます。

各操作の動き：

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
| `signal` / `maxBytes` | `signal` は作成中の中断（4.3 と同じ）。`maxBytes` は全体を読まないので受け付けない（`TypeError`） |

使えるファイルの条件（2.5）：WebM（Cues 不要）、`moov` が先頭の MP4、断片化 MP4。`moov` が末尾の MP4 は、作成時に検出できればその時点で、できなければ再生中の `onError` で、「`moov` が末尾の MP4 は `path` / `buffer` / `source` を使う」という分かるメッセージのエラーにします（mediabunny の「already-evicted」をそのまま出さない）。

**範囲読み込み（4.1）との使い分け**（TSDoc とガイドに書く）：

| 入力 | メモリ | 作成までの待ち | シーク / ループ / 再開 | 向いている用途 |
| --- | --- | --- | --- | --- |
| `path` | 一定（mediabunny のキャッシュ） | ヘッダーだけ | すべて可 | ローカルファイル |
| `source`（範囲読み込み） | 一定（既定 8 MiB） | ヘッダー（+ Cues） | すべて可 | GCS / S3 / Range 対応 HTTP |
| `stream` + `sequential: true` | 一定（既定 32 MiB） | ヘッダーだけ | 先頭からの再生と前方への再開だけ | 変換中のパイプ、Range 非対応の入力 |
| `stream` / `buffer` | ファイル全体 | 全体を読み終わるまで（`stream`） | すべて可 | 小さいファイル |

### 4.7 対象外（別チケットにする）

- ポリフィル `createMp4WebmRegister` / `replaceSource()` への範囲読み込み入力の追加。`replaceSource()` の競合処理（`resolveFile`、`commitReplacement`、`switchLazily`、`resolvedFile` のキャッシュ）に手を入れる必要があり、影響範囲が大きいため。ここでは 4.3 / 4.4 の共通化と 4.5 の文書だけ行います。
- `createFileMediaPlayer` の `path` 入力が、開くたび（ループ・再開のたび）に `readFile()` でファイル全体を読む件（`createInput()` の `seekable: false`）。
- `url` 入力（mediabunny `UrlSource`）、`maxCacheSize` / `prefetchProfile` の公開、`stream` を一時ファイルに書き出して `FilePathSource` で読む方式。
- 逐次ストリームモードでのループ・先頭への巻き戻し（`stream: () => ReadableStream` のように、開き直すたびに新しいストリームを返すファクトリーを受け取れば可能）と、前方へのシーク（読み飛ばし）。
- ポリフィルのレジスタへの逐次ストリームモードの追加（レジスタは `stop()` 後や `replaceSource()` で `Input` を開き直すため、一度しか読めない入力と合わない）。

---

## 5. 技術的な実装アプローチ（まとめ）

1. `remoteMediaPlayer.ts`：公開型 `RemoteMediaPlayerRangeSource` と `source` / `signal` / `maxBytes` を追加し、`assertSingleSource()` と引数検証を更新。
2. `playbackEngine.ts`：
   - `UserMediaSource` / `ReplayableUserMediaSource` に範囲読み込みの変種を追加（`buffer` を `ChunkedBytes` で表す場合はその変種も）。
   - `createReplayableSource(options, { signal, maxBytes })`：`stream` を共通の読み込み関数で読む。範囲読み込みはそのまま返す。
   - `createInput()`：範囲読み込み（とチャンク保持）の変種から `CustomSource` を作る。`Input` ごとの `AbortController` を `dispose` で abort。
3. 共通の読み込み関数（`nonstandard/userMedia/` 配下の新規ファイル）：`Readable` / `ReadableStream` → チャンク列、`signal` と `maxBytes` に対応、中断・超過時にストリームを閉じる。`polyfill/sourceIo.ts` の `readEntireStream()` はこれを呼ぶ薄い関数にする。
4. `createRemoteMediaPlayer()`：`signal` を作成の各 await の後で確認し、中断時に `engine.stop()`（または `session.input.dispose()`）で後片付けする。
5. 逐次ストリームモード：
   - `remoteMediaPlayer.ts`：`sequential` の検証、`duration` を `getDurationFromMetadata()` ?? `Infinity` に、`play()` の最初は位置 `undefined`、`seek()` は `NotSupportedError`、`ended` 後の `play()` は `InvalidStateError`、再開は前方のキーフレーム。
   - `playbackEngine.ts`：一度だけ開ける入力の変種と `ReadableStreamSource` の作成、開き直しの禁止、前方のキーフレームを探す `planSegment` の変種（既存の `sink.getNextKeyPacket()` を使う補助関数、1245 行目付近と同じ形）。`createFileMediaPlayer` からは使えないよう、型で `createRemoteMediaPlayer` 専用にする。
   - `moov` が末尾の MP4 の判定：開いた直後に `moov` の位置（最初の `mdat` より後ろか）を調べられるなら作成時に、無理なら「already-evicted」エラーを捕まえて分かるメッセージに変える。
6. テストの共通 Arrange（`remoteMediaPlayerTestUtils.ts`）に次を追加：
   - `Buffer` から範囲読み込み入力を作るヘルパー：読んだ範囲の記録、遅延、指定オフセットでの失敗、返す型（`Uint8Array` / `ReadableStream` / `Readable`）の切り替え、`signal` の記録。
   - `Buffer` から、読まれたバイト数を記録する `ReadableStream`（`highWaterMark: 0` の pull 型、小さなチャンク）と Node `Readable` を作るヘルパー。
   - `createH264Mp4()` に `fastStart`（`"in-memory"` と `"fragmented"`）を選べる引数。

---

## 6. 考慮すべき制約・注意点

- **公開 API に mediabunny の型を出さない**：`CustomSourceOptions` などは `playbackEngine.ts` の内側だけで使う。`@internal` の型を変えたら `npm run test:types --workspace import-test` で公開宣言が壊れていないか確認する。
- **モジュールスコープの状態禁止**（ルート AGENTS.md）：`AbortController` やキャッシュはエンジン / `Input` / プレイヤーのフィールドに持つ。`tests/moduleState.test.ts` が検査する。
- **モンキーパッチ禁止**：`CustomSource` や mediabunny のオブジェクトのメソッドを差し替えない。`dispose` などはコンストラクターのオプションで渡す。
- **erasable な TypeScript**：`enum` やパラメータープロパティを使わない。
- **開き直し**：エンジンは同じ入力から `Input` を何度も開く。範囲読み込みの `read` は何度呼ばれてもよい前提にし、`Input` ごとに独立した `CustomSource` と `AbortController` を使う。古い `Input` の `dispose` が新しい `Input` の読み込みを止めないこと。
- **Cues / Duration のないファイル**：werift の `MediaRecorder` の `stream` 出力や中断された録画は Cues / Duration がなく、`computeDuration()` やシークがファイルの多くを読み得る。範囲読み込みでは要求回数・転送量が増えるので、Cues ありのファイルとなしのファイルで読んだバイト数をテストで確認し、TSDoc に「Cues のないファイルは作成・シークで多くの範囲を読む」と書く。
- **逐次ストリームモードは「末尾を読まない」ことが前提**：エンジンの中で末尾や後ろを読む呼び出し（`computeDuration()`、`getPacket(Number.MAX_VALUE)`、`getKeyPacket(位置)`、`getFirstPacket()` の再呼び出し、`Input` の開き直し）が逐次モードの経路に入らないことを、読まれたバイト数の上限で確かめる（2.5 の表）。今後エンジンにそうした呼び出しを足すと逐次モードが壊れるので、該当箇所の TSDoc にテスト名を書いておく。
- **逐次ストリームモードと `RemoteMediaPlayerState`**：`ended` から `play()` できない、`seek()` できないという違いを状態遷移の TSDoc に書き、既存の状態遷移テストは `sequential` なしで変えない。
- **エラーの届き方**：プリフィッチの失敗が unhandled rejection にならないこと（`handleUnhandledError`）。再生中の読み込み失敗は `onError` に出て `paused` に戻る既存の経路に乗ること。`stop()` 後の読み込み失敗・中断は `onError` に出さないこと。
- **既存の挙動を変えない**：`path` / `buffer` / `stream` の既存テスト、ポリフィルの `AbortError` / `NotReadableError` の対応、`replaceSource` の競合テスト（`polyfillMp4WebmReplaceSource*.test.ts`）は変更なしで通ること。
- **テストの書き方**：Arrange / Act / Assert、共通 Arrange は `remoteMediaPlayerTestUtils.ts` に置き、Act / Assert に日本語コメント。テスト名を TSDoc から参照する既存の書き方（`tests/... "テスト名"`）に合わせる。

---

## 7. 完了条件

### 機能

- [ ] **C1** `createRemoteMediaPlayer({ source: { size, read } })` で MP4（H.264 + Opus）と WebM（werift `MediaRecorder` の Cues あり）を開き、`play()` / `seek()` / `pause()` / `stop()` が `buffer` 入力と同じ結果（`duration`、`seek` の `{ requested, actual }`、送られる RTP）になる。
- [ ] **C2** Cues のあるファイルで、`createRemoteMediaPlayer()` の resolve 時点と中ほどへのシーク後に、`read` で読んだバイト数の合計がファイルサイズより十分小さい（例：半分未満）ことをテストで確認する。Cues のないファイルについても読んだバイト数を記録し、挙動を TSDoc に書く。
- [ ] **C3** `read` が `Uint8Array` / `Buffer` / `ReadableStream` / Node `Readable` のどれを返しても動く（表形式のテスト）。長さが違う場合はエラーになる。
- [ ] **C4** `stream` 入力の読み込みで `Buffer.concat()` による連結コピーをしない（4.4 の推奨方式）。または代替方式を選んだ理由を PR に書き、TSDoc に一時的な 2 倍のメモリを明記する。
- [ ] **C5** `signal`：`stream` 読み込み中・範囲読み込みのヘッダー読み込み中に abort すると `AbortError` で reject し、`stream` が閉じられ（`Readable` は destroyed、`ReadableStream` は cancel）、`Input` が破棄される。resolve 後の abort は何もしない。
- [ ] **C6** `maxBytes`：超えた時点で `RangeError` で reject し、ストリームを閉じる。ちょうど `maxBytes` のファイルは開ける。
- [ ] **C7** `stop()` で、読み途中の `read` に渡した `signal` が abort される。
- [ ] **C8** 作成時の `read` の失敗は `createRemoteMediaPlayer()` の reject、再生中の失敗は `onError` + `paused`。どちらでも unhandled rejection が出ない。
- [ ] **C9** `path` / `buffer` / `stream` / `source` のうち 0 個または 2 個以上を渡すと `TypeError`。`size` や `read` が不正な場合も `TypeError`。
- [ ] **C10** ポリフィルの `stream` 読み込みが共通関数を使い、既存の `AbortError` / `NotReadableError` の挙動とテストが変わらない。

#### 逐次ストリームモード

- [ ] **C11** `{ stream, sequential: true }` で WebM（werift `MediaRecorder` の `stream` 出力、Cues / Duration なし）と faststart の MP4、断片化 MP4 を、`Readable` と `ReadableStream` の両方で開いて最後まで再生でき、送られる RTP（パケット数、順序、タイムスタンプ）が `buffer` 入力で先頭から再生した場合と同じ。
- [ ] **C12** `createRemoteMediaPlayer()` の resolve 時点で、ストリームから読んだバイト数がファイルサイズより十分小さい（ヘッダー + キャッシュ程度）。再生中は「その時点までに送ったメディアのバイト位置 + `maxCacheSize` + 1 チャンク」を超えて読まない（`highWaterMark: 0` の計測用ストリームで確認）。
- [ ] **C13** `duration` はメタデータがあればその値、なければ `Infinity`。`seek()` は `NotSupportedError` で reject し、状態と位置を変えない。`loop: true`、`maxBytes`、`stream` 以外との組み合わせは `TypeError`。
- [ ] **C14** `pause()` → `play()` で、止めた位置以降の次のキーフレームから再開し、最初の動画フレームがキーフレーム、RTP の seq と timestamp が続く（既存の wallclock の規則どおり）。止めている間はストリームを読み進めない。
- [ ] **C15** 最後まで送ると `ended`、その後の `play()` は `InvalidStateError`。`stop()` でストリームが cancel / destroy される。
- [ ] **C16** `moov` が末尾の MP4 を渡すと、mediabunny の「already-evicted」ではなく、`path` / `buffer` / `source` を勧めるメッセージのエラーになる（作成時の reject か、再生中の `onError`）。unhandled rejection は出ない。

### 文書

- [ ] **D1** `remoteMediaPlayer.ts` の TSDoc（入力ごとのメモリと待ち時間、`end` 排他、GCS / S3 / HTTP の対応、`read` が繰り返し呼ばれること、Cues のないファイルの注意、4.6 の使い分けの表、逐次モードでできない操作・使えるファイル・接続が再生中ずっと開くこと）。
- [ ] **D2** `docs/polyfill/guide.md`、`README.md`、`changelog.md`（Unreleased）、`examples/mediachannel/remote_player/README.md` を更新。
- [ ] **D3** `npm run doc` で再生成し、`npm run doc:check` が通る。

### 検証

- [ ] `cd packages/webrtc && npm run type && npm test`（特に `tests/nonstandard/remoteMediaPlayer.test.ts`、`polyfillMp4WebmReplaceSource*.test.ts`、`userMedia.test.ts`、`moduleState.test.ts`、`monkeyPatch.test.ts`）
- [ ] シークの性質テスト（`tests/pbt/remotePlayerSeek/`）に範囲読み込み入力の変種を加え、同じシードで `buffer` 入力と `actual` が一致することを確認（`npm test` と `npm run pbt:deep --workspace packages/webrtc -- --suite <該当 suite>`）。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`
- [ ] `npm run format`
