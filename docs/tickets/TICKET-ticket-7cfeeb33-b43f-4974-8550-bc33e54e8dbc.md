## 概要

`createRemoteMediaPlayer({ stream })` と、ポリフィルの `createMp4WebmRegister({ stream })` は、受け取った `stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。
そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。
クラウドストレージにある長い録画を再生する用途では、この 2 点が問題になります。

このチケットでは、`createRemoteMediaPlayer` に **範囲を指定して読める入力**（GCS / S3 / HTTP Range のような入力）を追加し、ファイル全体を読み込まずに開いてシークできるようにします。
あわせて、`stream` 入力に中断（`signal`）と上限（`maxBytes`）を付け、`Buffer.concat()` による一時的な 2 倍のメモリを避け、`stream` がファイル全体をメモリに載せることを TSDoc とガイドに明記します。

- 確認したコミット: develop `d8080cfd`（このブランチの HEAD は `44004d85`、チケット追加のみ）
- 依存ライブラリ: `mediabunny` `^1.62.1`（`packages/webrtc/package.json`、`node_modules` も 1.62.1）

---

## 1. 目的と背景

### 目的

- クラウドストレージにある長い録画を、ファイル全体をダウンロードせずに `createRemoteMediaPlayer` で再生・シークできるようにする。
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
| `ReadableStreamSource(stream, { maxCacheSize })` | サイズ不明の追記型ストリーム。順方向の読み込み専用、キャッシュ既定 32 MiB | 不採用：シーク・`computeDuration()`・開き直しができない |
| `UrlSource(url, { requestInit, fetchFn, ... })` | HTTP Range を自前で発行 | 対象外：`read` コールバックで利用者が実装できる。将来の `url` 入力は別チケット |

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
- `changelog.md` Unreleased：`source` 入力、`signal` / `maxBytes`、メモリの改善（新機能はパッチリリース扱い、AGENTS.md Do 13）。
- `README.md` 133 / 148 行目付近：範囲読み込みに一言触れる。
- `examples/mediachannel/remote_player/README.md`：`fetch` の Range 要求で `source.read` を書く短い例。例のコード（`server.ts`）は変えない（変える場合は `npm run examples:e2e` が必要）。
- 公開 API が変わるので `npm run doc` で `doc/` を再生成します。

### 4.6 対象外（別チケットにする）

- ポリフィル `createMp4WebmRegister` / `replaceSource()` への範囲読み込み入力の追加。`replaceSource()` の競合処理（`resolveFile`、`commitReplacement`、`switchLazily`、`resolvedFile` のキャッシュ）に手を入れる必要があり、影響範囲が大きいため。ここでは 4.3 / 4.4 の共通化と 4.5 の文書だけ行います。
- `createFileMediaPlayer` の `path` 入力が、開くたび（ループ・再開のたび）に `readFile()` でファイル全体を読む件（`createInput()` の `seekable: false`）。
- `url` 入力（mediabunny `UrlSource`）、`maxCacheSize` / `prefetchProfile` の公開、`stream` を一時ファイルに書き出して `FilePathSource` で読む方式。

---

## 5. 技術的な実装アプローチ（まとめ）

1. `remoteMediaPlayer.ts`：公開型 `RemoteMediaPlayerRangeSource` と `source` / `signal` / `maxBytes` を追加し、`assertSingleSource()` と引数検証を更新。
2. `playbackEngine.ts`：
   - `UserMediaSource` / `ReplayableUserMediaSource` に範囲読み込みの変種を追加（`buffer` を `ChunkedBytes` で表す場合はその変種も）。
   - `createReplayableSource(options, { signal, maxBytes })`：`stream` を共通の読み込み関数で読む。範囲読み込みはそのまま返す。
   - `createInput()`：範囲読み込み（とチャンク保持）の変種から `CustomSource` を作る。`Input` ごとの `AbortController` を `dispose` で abort。
3. 共通の読み込み関数（`nonstandard/userMedia/` 配下の新規ファイル）：`Readable` / `ReadableStream` → チャンク列、`signal` と `maxBytes` に対応、中断・超過時にストリームを閉じる。`polyfill/sourceIo.ts` の `readEntireStream()` はこれを呼ぶ薄い関数にする。
4. `createRemoteMediaPlayer()`：`signal` を作成の各 await の後で確認し、中断時に `engine.stop()`（または `session.input.dispose()`）で後片付けする。
5. テストの共通 Arrange（`remoteMediaPlayerTestUtils.ts`）に、`Buffer` から範囲読み込み入力を作るヘルパーを追加：読んだ範囲の記録、遅延、指定オフセットでの失敗、返す型（`Uint8Array` / `ReadableStream` / `Readable`）の切り替え、`signal` の記録。

---

## 6. 考慮すべき制約・注意点

- **公開 API に mediabunny の型を出さない**：`CustomSourceOptions` などは `playbackEngine.ts` の内側だけで使う。`@internal` の型を変えたら `npm run test:types --workspace import-test` で公開宣言が壊れていないか確認する。
- **モジュールスコープの状態禁止**（ルート AGENTS.md）：`AbortController` やキャッシュはエンジン / `Input` / プレイヤーのフィールドに持つ。`tests/moduleState.test.ts` が検査する。
- **モンキーパッチ禁止**：`CustomSource` や mediabunny のオブジェクトのメソッドを差し替えない。`dispose` などはコンストラクターのオプションで渡す。
- **erasable な TypeScript**：`enum` やパラメータープロパティを使わない。
- **開き直し**：エンジンは同じ入力から `Input` を何度も開く。範囲読み込みの `read` は何度呼ばれてもよい前提にし、`Input` ごとに独立した `CustomSource` と `AbortController` を使う。古い `Input` の `dispose` が新しい `Input` の読み込みを止めないこと。
- **Cues / Duration のないファイル**：werift の `MediaRecorder` の `stream` 出力や中断された録画は Cues / Duration がなく、`computeDuration()` やシークがファイルの多くを読み得る。範囲読み込みでは要求回数・転送量が増えるので、Cues ありのファイルとなしのファイルで読んだバイト数をテストで確認し、TSDoc に「Cues のないファイルは作成・シークで多くの範囲を読む」と書く。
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

### 文書

- [ ] **D1** `remoteMediaPlayer.ts` の TSDoc（入力ごとのメモリと待ち時間、`end` 排他、GCS / S3 / HTTP の対応、`read` が繰り返し呼ばれること、Cues のないファイルの注意）。
- [ ] **D2** `docs/polyfill/guide.md`、`README.md`、`changelog.md`（Unreleased）、`examples/mediachannel/remote_player/README.md` を更新。
- [ ] **D3** `npm run doc` で再生成し、`npm run doc:check` が通る。

### 検証

- [ ] `cd packages/webrtc && npm run type && npm test`（特に `tests/nonstandard/remoteMediaPlayer.test.ts`、`polyfillMp4WebmReplaceSource*.test.ts`、`userMedia.test.ts`、`moduleState.test.ts`、`monkeyPatch.test.ts`）
- [ ] シークの性質テスト（`tests/pbt/remotePlayerSeek/`）に範囲読み込み入力の変種を加え、同じシードで `buffer` 入力と `actual` が一致することを確認（`npm test` と `npm run pbt:deep --workspace packages/webrtc -- --suite <該当 suite>`）。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`
- [ ] `npm run format`
