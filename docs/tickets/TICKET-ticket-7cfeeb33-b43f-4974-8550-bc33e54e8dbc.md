## 概要

`createRemoteMediaPlayer({ stream })` と、ポリフィルの `createMp4WebmRegister({ stream })` は、受け取った `stream` を最後まで読んで 1 つの `Buffer` にしてからファイルを開きます。
そのため、ファイルの大きさに比例してメモリを使い、読み終わるまで再生を始められません。
クラウドストレージにある長い録画を再生する用途では、この 2 点が問題になります。

確認したコミット: develop `d8080cfd`

## 現在の実装

- `createReplayableSource()` は、`path` でなければ `readStreamToBuffer()` で `stream` を最後まで読みます（`packages/webrtc/src/nonstandard/userMedia/playbackEngine.ts` 991 行目〜）。
- `readStreamToBuffer()` は、チャンクを配列にためてから `Buffer.concat()` します（同 1043 行目〜）。読み込みの上限、`AbortSignal`、タイムアウトはありません。
- 読み込んだ `Buffer` は mediabunny の `BufferSource` に渡され（同 1027 行目〜）、プレイヤーが止まるまで保持されます。
- `createRemoteMediaPlayer` と内部の `createFileMediaPlayer`（ポリフィルの mp4/webm レジスタ）は、どちらも `createReplayableSource()` を通ります。
- `path` の場合、`createRemoteMediaPlayer` は `FilePathSource` で必要な範囲だけを読みます。シークしない `createFileMediaPlayer` は `readFile()` でファイル全体を読みます（同 1021 行目〜）。

`remoteMediaPlayer.ts` の TSDoc には「`stream` は最後まで読む（シークにランダムアクセスが要るため）」と書かれており、意図した動作だと理解しています。

## 問題

1. **メモリ**：プレイヤー 1 つにつき、ファイル全体がメモリに載ります。`Buffer.concat()` の時点では、チャンクの配列と連結後の `Buffer` が同時に存在するので、一時的にファイルの約 2 倍のメモリを使います。たとえば 2 Mbps で 1 時間の録画は約 900 MB なので、読み込みの間は約 1.8 GB を使うことになります。カメラごとや視聴者ごとにプレイヤーを作ると、その数だけ増えます。
2. **再生開始までの時間**：`createRemoteMediaPlayer()` は、ダウンロードが終わるまで resolve しません。先頭だけを見たい場合や、途中にシークする場合も、ファイル全体を待つことになります。
3. **中断できない**：読み込みに上限や `AbortSignal` がないため、大きすぎるファイルや止まったストリームを途中でやめられません。

なお、メモリの使用量と時間は実測しておらず、上の数値はコードからの見積もりです。

## 提案

mediabunny 1.62.1 の `CustomSource` は、`getSize()` と `read(start, end)` を渡すだけで、範囲を指定して読めるソースを作れます（キャッシュの上限は `maxCacheSize`、既定で 8 MiB）。
GCS、S3、HTTP の Range リクエストのように、範囲を指定して読める入力をそのまま受け付けると、ファイル全体を読み込まずにシークできます。

```ts
createRemoteMediaPlayer({
  source: {
    size: number,
    read: (start: number, end: number) => Promise<Uint8Array | ReadableStream<Uint8Array>>,
  },
});
```

あわせて、次の対応も考えられます。

- `stream` の読み込みに、`maxBytes` などの上限と `signal` を付ける。
- `readStreamToBuffer()` で、`Buffer.concat()` の一時的な 2 倍のメモリを避ける（サイズが分かっていれば、先に確保した領域に書き込む）。
- `stream` を渡すとファイル全体がメモリに載ることを、TSDoc とガイドに明記する。