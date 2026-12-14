# nonstandard にリモートメディアプレイヤーを追加する（シーク可能なファイル再生 + DataChannel 制御サンプル）

## 1. 目的と背景

### 目的

- werift で録画した動画ファイル（`MediaRecorder` が書く WebM、`save_to_disk/mp4` の MP4 など）を読み込み、`MediaStreamTrack` として対向 peer に送出する **リモートメディアプレイヤー** を `werift/nonstandard` に追加する。
- 対向（ブラウザなど）は **コントロールプレーン** から再生位置を指示できる。プレイヤーは指示位置以前で最も近いキーフレームから再生をやり直し、対向のデコーダがすぐ復帰できるようにする。
- Node.js（werift、送信側）とブラウザ（受信・操作側）で実際に動くサンプルアプリを用意する。コントロールプレーンには DataChannel を使い、総再生時間・現在位置・シーク要求をやり取りする。
- `werift/polyfill` の `createMp4WebmRegister` で、入力ソース（path / binary / stream）を作成後に差し替えられるようにする。`getUserMedia` で取得済みのトラックは止めずに、送出する中身だけを新しいファイルに切り替える（2.3）。

### 背景（現状のコード）

- ファイル再生エンジンはすでにある: `packages/webrtc/src/nonstandard/userMedia.ts` の `createFileMediaPlayer`（mediabunny で MP4 / WebM を demux し、`userMedia/packetizer.ts` が `packages/rtp` の各パケタイザで RTP にする）。
  - 対応コーデック: H264(avc) / VP8 / VP9 / AV1 / Opus。
  - 今できるのは `start()` / `stop()`（stop すると以後再開できない）と `loop` だけ。**シーク・一時停止・総再生時間・現在位置の取得はない。**
  - `TrackPlaybackRunner.play()` は `EncodedPacketSink.packets()` を先頭から順に読み、`performance.now()` 基準で各パケットの送出時刻まで待つ。
  - ループの境目では `MediaStreamTrack.notifySourceChanged(header)` → `RTCRtpSender.replaceRTP()` で、送出する seq / timestamp を前のパケットから連続させている（`rtpSender.ts:631`, `:785-810`）。
- `createFileMediaPlayer` は `werift/nonstandard` から公開されておらず、使っているのは polyfill の `createMp4WebmRegister`（`src/polyfill/registers/mp4Webm.ts`）と e2e（`e2e/server/handler/mediachannel/vp8Playback.ts`）だけ。
- `createMp4WebmRegister(options)` の入力ソースは、作成時の `options`（`path` / `binary` / `stream` のどれか 1 つ）で決まり、後から変えられない。
  - 戻り値の型は `MediaRegister` だけ（`mimeType` / `kinds` / `prepare` / `createTracks` / `stop`）。最初の `prepare` / `createTracks` でファイルを解決し、`createFileMediaPlayer` を 1 つ作ってキャッシュする（`resolvedFile` / `playerPromise`）。
  - `createTracks` はプレイヤーの source トラックを `clone()` して返す。RTP は source → clone へ `TrackBroadcastSource` で配られる（`media/track.ts:96-147`）。source change（`notifySourceChanged`）も clone に伝わる。
  - トラックの codec はファイルを調べた結果（または `codecs` ヒント）で固定し、`setTrackSourceCodecs` で PC の capability を絞る（`mp4Webm.ts:299-331`）。つまり、対向とネゴシエーションした codec はファイルの codec に縛られる。
  - `installPolyfill` の `bindRegisters`（`polyfill/install.ts:181-216`）は `mimeType` / `kinds` を getter で読み続ける。そのため register 側の値が変われば `enumerateDevices` / `getUserMedia` の選択に反映される。
  - `MediaDevices.prepareRegisters`（`polyfill/mediaDevices.ts:130-146`）は、`prepare` が一度失敗した register を `failedRegisters` に入れる。この集合から外す処理はなく、失敗したら以後ずっと選ばれない。
  - 内部の `selectPlaybackTracks(input, streamId, existingTracks)` は、既存の `MediaStreamTrack` を新しい `Input` に結び直せる（`userMedia.ts:236`, `:664-672`）。ソース差し替えの土台として使える。
- 録画側: `MediaRecorder`（`src/nonstandard/recorder`）は `path` 指定時、終了（eol）で **Cues と Duration** を WebM に書き込む（`packages/rtp/src/extra/processor/webm.ts:351-372`, `webmFileWriter.ts`）。そのため werift が正常終了まで録画したファイルはインデックス付きでシークできる。途中で止まった録画や `stream` 出力では Cues / Duration がないことがある。
- mediabunny 1.62.1 にシークに使える API がある:
  - `EncodedPacketSink.getKeyPacket(timestamp, { verifyKeyPackets })`: 指定時刻以前で最後のキーパケット
  - `getPacket(timestamp)`、`getNextKeyPacket(packet)`
  - `packets(startPacket, endPacket, options)`: 任意のパケットから反復する
  - `Input.computeDuration(tracks)`
  - `FilePathSource`（ファイル全体をメモリに読まずに済む）

## 2. 実装する機能・変更内容

### 2.0 公開 API の方針（決定）: `createFileMediaPlayer` は公開せず、`createRemoteMediaPlayer` を新設する

**結論**: 内部の再生エンジンはシークできるように拡張して共有する。公開 API は `createRemoteMediaPlayer` として新設する。`createFileMediaPlayer` は内部 API のまま残す。

| 観点 | A: `createFileMediaPlayer` を拡張して公開 | B: `createRemoteMediaPlayer` を新設（採用） |
| --- | --- | --- |
| 公開状況 | 今は `werift/nonstandard` から export されていない内部関数（利用者は polyfill の `createMp4WebmRegister` と e2e だけ）。#729 でファイル再生の公開経路は `werift/polyfill` の `getUserMedia` に一本化済み。これを公開すると、その方針を戻すことになる | 新しいユースケース（外から操作できる再生ソース）として `nonstandard` に足すので、#729 の整理と矛盾しない |
| 公開型 | 戻り値は export されていない `MediaPlayer` クラスからの推論型。`userMedia.d.ts` は mediabunny → `@types/dom-webcodecs` を読むので、`import-test/type-check.mjs` の検査対象から外されている（82〜87 行）。公開するには型の整理と除外の解除が要り、実質的に作り直しになる | mediabunny 型を一切出さない宣言を最初から設計できる。新しい `.d.ts` は除外せずに検査する |
| ライフサイクル | `start()` / 終端の `stop()` / `loop` だけ。polyfill は「最初の `createTracks` で `start()`、clone したトラックが全部止まったら `stop()`」に依存している（`mp4Webm.ts:98-127`）。`pause` / `seek` / `state` を足すと、polyfill が使わない状態遷移が増え、`start()` の起動待ち（`startupPending`）や `loop` の PictureID 連続性（changelog 189 / 516 行）を回帰させるおそれがある | 状態機械（`idle` / `playing` / `paused` / `ended` / `stopped`）を新しい API だけで定義できる。polyfill への追加はソース差し替え（2.3）だけで、呼ばなければ今の挙動のまま |
| 実装の重複 | なし | 再生エンジンを共有すれば重複しない（下記） |

**構成**:

- `userMedia.ts` の `MediaPlayer` / `TrackPlaybackRunner` / セッション生成 / コーデック照合を、シークできる内部エンジン（例: `src/nonstandard/userMedia/playbackEngine.ts`、`@internal`）に切り出す。エンジンは「再生区間（segment）」単位で動き、開始パケットとメディア起点時刻を受け取る（3.2）。
- `createFileMediaPlayer` は、このエンジンを `start()` / `stop()` / `loop` と、ソース差し替え（2.3 の `replaceSource` から使う内部メソッド）だけで使う薄いラッパーにする。公開範囲は変えない。
- エンジンには「入力（`Input`）の差し替え」を、シーク・ループと同じ「新しい segment を始める」操作として持たせる。シークとソース差し替えで、runner の中断・source change 通知・パケタイザの引き継ぎを共通の 1 つの経路にする。
- `createRemoteMediaPlayer` は、同じエンジンに `play` / `pause` / `seek` / `duration` / `currentTime` / 状態イベントを被せる公開ファサードにする。
- 宣言に内部の型を出さないように、公開するのは `interface RemoteMediaPlayer` とファクトリ関数だけにする。実装クラスは export しない（クラスを export すると、コンストラクタ引数にエンジンの型が出る）。
- 名前について: WebRTC では「remote」が受信側のトラック（`RTCRtpReceiver.track`）を連想させる。ただしチケットタイトルとサンプルの用途（対向からリモート操作されるプレイヤー）に合わせて `createRemoteMediaPlayer` を採用し、TSDoc の冒頭で「werift 側でファイルを再生して送出し、アプリのコントロールプレーンから操作するソース」と明記する。制御プロトコル（DataChannel のメッセージ）はライブラリに含めず、サンプルで実装する。

### 2.1 ライブラリ（`packages/webrtc/src/nonstandard`）

新しいファイル `src/nonstandard/remoteMediaPlayer.ts` を追加し、`src/nonstandard/index.ts` から export する（2.0 の方針どおり、公開するのはファクトリ関数・interface・関連型だけ）。

API 案:

```ts
export interface RemoteMediaPlayerOptions {
  /** path / buffer / stream のいずれか（FileMediaTrackSource と同じ） */
  path?: string; buffer?: Buffer | ArrayBuffer | ArrayBufferView; stream?: Readable | ReadableStream<Uint8Array>;
  /** 終端に達したら先頭へ戻る（既定 false） */
  loop?: boolean;
}

export type RemoteMediaPlayerState = "idle" | "playing" | "paused" | "ended" | "stopped";

export interface RemoteMediaPlayerSeekResult {
  /** 要求位置（秒、[0, duration] に丸めた値） */
  requested: number;
  /** 実際に再生を始めたキーフレームの位置（秒、メディア先頭を 0 とする） */
  actual: number;
}

export declare function createRemoteMediaPlayer(options: RemoteMediaPlayerOptions): Promise<RemoteMediaPlayer>;

export interface RemoteMediaPlayer {
  readonly audio?: MediaStreamTrack;
  readonly video?: MediaStreamTrack;
  /**
   * audio / video（ファイルにあるものだけ）をこの順で入れた MediaStream。
   * 毎回同じインスタンスを返す。id はトラックの streamId と同じ（a=msid がそろう）
   */
  readonly mediaStream: MediaStream;
  /** 総再生時間（秒）。Duration 要素がなければ computeDuration で求める */
  readonly duration: number;
  /** 現在の再生位置（秒、メディア先頭を 0 とする） */
  readonly currentTime: number; // getter で実装
  readonly state: RemoteMediaPlayerState; // getter で実装

  play(): Promise<void>;
  pause(): void;
  /** position 以前で最も近いキーフレームから再生をやり直す */
  seek(position: number): Promise<RemoteMediaPlayerSeekResult>;
  stop(): void; // 終端。以後は使えない

  readonly onStateChange: Event<[RemoteMediaPlayerState]>;
  readonly onSeeked: Event<[RemoteMediaPlayerSeekResult]>;
  readonly onEnded: Event<[]>;
  readonly onError: Event<[Error]>;
}
```

- `mediaStream`:
  - プレイヤーを作るときに 1 つだけ作り、プロパティで返す（呼ぶたびに作り直さない）。サンプルやアプリで `new MediaStream(...)` を組み立てずに、`pc.addTrack(track, player.mediaStream)` や `addTransceiver(track, { streams: [player.mediaStream] })` に渡せるようにする。
  - 中身は `audio` → `video` の順で、ファイルにある kind だけを入れる（`getTracks()` / `getAudioTracks()` / `getVideoTracks()` がそのまま使える）。
  - `id` はプレイヤーのトラックの `streamId`（`createFileMediaPlayer` の `randomUUID()`）と同じにする。`new MediaStream([audio, video])`（配列の形）は `id` を新しく作り、トラックの `streamId` を書き換えないので（`media/track.ts:515-523`）、`new MediaStream({ id: streamId })` に `addTrack` で入れる。こうすると SDP の `a=msid` と、受信側の `event.streams[0]` が 1 つのストリームにそろう（A/V が同じストリームとして扱われ、ブラウザ側で lip sync の対象になる）。
  - シーク・一時停止・ソース差し替えをしてもトラックは同じなので、`mediaStream` の中身は変わらない。`stop()` の後もトラックは残る（`readyState` が `ended` になり、`active` が false になる。DOM と同じ）。
  - アプリが `mediaStream.addTrack` / `removeTrack` で中身を変えても、プレイヤーの動作（`audio` / `video` への送出）には影響しない。別のストリームが要るときは `mediaStream.clone()` を使う。clone したトラックにも、source → clone の RTP 配送で同じ映像・音声が届く。
  - 名前は `stream` ではなく `mediaStream` にする。`RemoteMediaPlayerOptions.stream`（入力の `Readable`）と取り違えないため。
- 対象は `createFileMediaPlayer` と同じコンテナ（MP4 / WebM）とコーデック（H264 / VP8 / VP9 / AV1 / Opus）。それ以外は今と同じエラーで拒否する。
- `seek` の挙動:
  1. `position` を `[0, duration]` に丸める。
  2. 映像トラックがあれば `getKeyPacket(position, { verifyKeyPackets: true })` で開始キーパケットを決める。null（先頭キーより前）なら最初のキーパケットを使う。音声だけのファイルでは `getPacket(position)` を使う。
  3. 実行中の runner を中断し、終了まで待つ（`AbortController`）。古い runner のパケットを新しい再生に混ぜない。
  4. 音声は映像キーフレームの時刻から始める（`getPacket(keyTs)` 以降）。A/V が同じ起点から再開するようにする。
  5. 各トラックで最初に送るパケットの前に source change を通知し、送出 seq / timestamp を連続させる（詳細は 3.3）。
  6. `onSeeked` に `{ requested, actual }` を通知し、`currentTime` は `actual` から進める。
- 再生中・一時停止中・終端到達後（`ended`）のどれでも `seek` できる。一時停止中の `seek` は位置だけ変えて `paused` のままにする。シークを連続で呼んだら最後の要求を優先し、古い要求の Promise は解決する（または `AbortError` で reject する。どちらにするかは実装時に決めて TSDoc に書く）。
- `pause()` は runner を止めて位置を保持する。`play()` で再開するときは保持した位置へ `seek` するのと同じ手順を踏む（キーフレームから再開。少し前に戻ることがあると TSDoc に書く）。
- `currentTime` は「シーク / 再開時の `actual` + そこからの経過時間」で求める（送出スケジュールと同じ時計）。
- 既存の `createFileMediaPlayer` / `createMp4WebmRegister` の挙動は、2.3 の `replaceSource` を呼ばない限り変えない。共通部分（`TrackPlaybackRunner`、セッション生成、コーデック照合）は 2.0 の内部エンジンに切り出し、二重実装しない。`TrackPlaybackRunner.play()` は開始パケットとメディア起点時刻を受け取れるようにする。`createFileMediaPlayer` は引き続き `werift/nonstandard` から export しない。

### 2.2 サンプルアプリ（`examples/`）

置き場所の案: `examples/mediachannel/remote_player/`

- `server.ts`（Node.js / werift）
  - WebSocket でシグナリングする（既存サンプルにならう。ポートは既存と重ならないものを選ぶ）。
  - 再生するファイルは `WERIFT_EXAMPLE_MEDIA_PATH`。既定は既存サンプルと同じく `~/Downloads/test.webm`、または `process.argv[2]`。
  - `createRemoteMediaPlayer` で作った audio / video トラックを、`player.mediaStream` と一緒に `sendonly` で追加し、`"control"` という DataChannel を作る。
  - `installPolyfill` を有効にし、接続ごとに別のプレイヤーを作る（2.5 のスニペットの形）。ブラウザのタブごとに独立して再生・シークできる。
  - `connected` になり DataChannel が開いたら再生を始め、メタデータを送る。
- `index.html`（ブラウザ）
  - 受信した映像・音声を `<video>` に表示する。
  - シークバー（`<input type="range">`、最大値 = 総再生時間）、再生 / 一時停止ボタン、現在位置 / 総再生時間の表示。
  - シークバーを操作したら DataChannel で `seek` を送り、`seeked` を受けたらバーを `actual` に合わせる。
  - 既存の Babel / React 形式（CDN URL は e2e で `examples/e2e/vendor/` にルーティングされる）か、素の JS で書く。

コントロールプレーンのメッセージ（JSON 文字列）案:

| 方向 | メッセージ | 用途 |
| --- | --- | --- |
| Node → Browser | `{ "type": "metadata", "duration": number, "hasAudio": boolean, "hasVideo": boolean }` | DataChannel が開いたとき（再接続時も） |
| Node → Browser | `{ "type": "position", "position": number, "state": RemoteMediaPlayerState }` | 定期通知（例: 250 ms ごと）と状態変化時 |
| Node → Browser | `{ "type": "seeked", "requested": number, "actual": number }` | シーク完了 |
| Node → Browser | `{ "type": "ended" }` / `{ "type": "error", "message": string }` | 終端 / エラー |
| Browser → Node | `{ "type": "seek", "position": number }` | 再生位置の指示（秒） |
| Browser → Node | `{ "type": "play" }` / `{ "type": "pause" }` | 再生制御 |

- 不正なメッセージ（JSON でない、`position` が有限数でない、未知の type）は無視して `error` を返す。プロセスは落とさない。
- 「werift で録画したファイル」の流れを見せるため、README（`examples/mediachannel/remote_player/README.md` または既存の `README.txt` 形式）に `save_to_disk/*.ts` で録画したファイルをそのまま渡す手順を書く。

### 2.3 `createMp4WebmRegister` の入力ソース差し替え（`werift/polyfill`）

用途: 1 つの `getUserMedia` トラック（＝ 1 本の送出ストリーム）で、再生するファイルを順番に切り替える（プレイリスト、番組の差し替え、録画ファイルの選び直しなど）。`RTCRtpSender.replaceTrack` や再ネゴシエーションは不要にする。

API 案:

```ts
export type Mp4WebmSource =
  | { path: string; binary?: never; stream?: never }
  | { path?: never; binary: BinaryLike; stream?: never }
  | { path?: never; binary?: never; stream: Readable | ReadableStream<Uint8Array> };

export interface Mp4WebmRegister extends MediaRegister {
  /**
   * 入力ソースを差し替える。取得済みのトラックは止めずに、新しいソースの先頭から送出を続ける。
   * 新しいソースを開いて検証できてから切り替える。失敗したら元のソースの再生を続ける。
   */
  replaceSource(source: Mp4WebmSource, options?: { signal?: AbortSignal }): Promise<void>;
}

export function createMp4WebmRegister(options: CreateMp4WebmRegisterOptions): Mp4WebmRegister;
```

- 戻り値の型を `MediaRegister` から、そのサブタイプ `Mp4WebmRegister` に広げる。既存の呼び出し側（`mediaRegister: [createMp4WebmRegister(...)]`）はそのまま型が合う。`Mp4WebmSource`（今は export されていない内部型）と `Mp4WebmRegister` を `polyfill/api.ts` から export する。
- `replaceSource` の挙動は、トラックを取得済みかどうかで分ける:

| 状態 | 挙動 |
| --- | --- |
| まだトラックを取得していない（install 直後、`prepare` だけ済み、取得したトラックが全部止まって player を解放した後） | 次の `prepare` / `createTracks` で新しいソースを開くように、`resolvedFile` / `playerPromise` を捨てて差し替える。`kinds` / `mimeType` は新しいソースから求め直す。install 時にファイルを開かないという今の約束（`polyfill.test.ts:925`）は、作成時だけでなく差し替え時も守る（`replaceSource` はファイルを開かない）。`Promise` はすぐ resolve する |
| トラックを取得済み（live なトラックがある） | 新しいソースで `Input` を開き、既存の source トラックに結び直す（`selectPlaybackTracks` の `existingTracks`）。開き終えたら、下の互換性チェックと切り替えを 1 回の同期処理で行う（2.6）: 今の run を中断し、新しい segment を先頭から始める（新しい run は旧 run の終了を待ってから送る）。古い `Input` は旧 run が終わってから dispose する。`Promise` は切り替えが確定したら resolve する |
| `register.stop()` の後 | live なトラックがないので、上の「まだトラックを取得していない」と同じく遅延で差し替える。`stop()` は終端にしない（develop と他の組み込み register と同じく、`uninstall()` → 再 install で同じ register を再利用できる）。`stop()` の時点で進行中の `prepare` / `getUserMedia` / `replaceSource` は `AbortError` で reject し、`stop()` の後に player を作らない（14 回目のレビューで、当初の `InvalidStateError` 案を develop との互換性を理由に改めた） |

- **互換性チェック**（live なトラックがあるときだけ。通らなければ reject し、元のソースの再生を続ける）:
  - 新しいソースに、live なトラックの kind（audio / video）がすべてある。足りなければ `NotFoundError`。新しいソースにだけある kind は使わない（`kinds` も増やさない）。
  - kind ごとに、新しいソースの codec が live なトラックの codec（ネゴシエーション済みならその codec、未ネゴシエーションなら `applyInspectedOrExplicitCodec` で決めた codec）と一致する。mime type・clock rate・音声のチャンネル数・H264 の `packetization-mode` / `profile-level-id` を比べる（今の `requireNegotiatedCodec` / `assertCodecParameters` を共有する）。合わなければ `OverconstrainedError("mimeType", ...)`。codec が違うファイルに切り替えるには、アプリが新しい register / トラックを作って `replaceTrack` する必要がある。そう TSDoc に書く。
  - `codecs` ヒントを指定していた場合は、そのヒントとも一致する。
- **送出の連続性**: 差し替え後の最初のパケットの前に `notifySourceChanged` を呼び、送出 seq / timestamp を前のパケットから連続させる（`loop` の境目と同じ経路）。パケタイザは runner ではなくトラックごとにエンジンで持ち、`packetizerStateKey` が同じなら引き継ぐ。VP8 PictureID は差し替えの前後で連続する（changelog 189 / 516 行の修正を回帰させない）。映像は新しいソースの最初のキーパケットから送る。
- **`loop`**: register の `loop` 設定を新しいソースにも使う。`loop: false` で前のソースが終端まで再生し終えていても、live なトラックがあれば新しいソースの再生を始める。
- **同時呼び出し**: `replaceSource` を続けて呼んだら最後の呼び出しを優先し、それより前で未確定の呼び出しは `AbortError` で reject する。`options.signal` が abort されたら差し替えを取り消し、`AbortError` で reject する（元のソースの再生を続ける）。abort の理由（`signal.reason`）が何であっても `AbortError` にそろえる。取り消せるのは切り替えの確定前だけで、確定した呼び出しはその後に abort されても resolve する（2.6）。`stream` ソースを読み終わる前に取り消されたら、読み取りも止める（今の `ioAbort` と同じ扱い）。
- **エラーの型**: 読めない・壊れたファイル、対応外のコンテナや codec は、今の `mapMediaIoError` と同じく `NotReadableError` にする。
- **polyfill 側の修正**:
  - `MediaDevices.prepareRegisters` で、`prepare` が成功した register を `failedRegisters` から外す。差し替えで直った register を、再び `getUserMedia` で選べるようにする。
  - 差し替えで `kinds` が変わったときに `devicechange` を発火するかは任意（必要なら `MediaRegister` に型付きの通知点を足す。モンキーパッチしない）。本チケットでは必須にしない。
- 終端の通知（`loop: false` で再生し終えたことをアプリが知り、次のファイルに `replaceSource` する、といったプレイリスト用途）は本チケットの範囲外とし、TSDoc で触れるだけにする。必要なら別チケットにする。

### 2.4 ドキュメント・変更履歴

- `changelog.md` の `## Unreleased` に ✨ Features として追加する（API 名・シークの意味（直前のキーフレーム）・対応コンテナとコーデック・サンプルの場所）。
- ルート `README.md` の nonstandard / media の節（136〜148 行付近）にリモートメディアプレイヤーとサンプルへのリンクを足す。
- `examples/AGENTS.md` の Catalog 表と `examples/e2e/tests/helpers/catalog.ts` を同時に更新する。
- 公開 API の TSDoc（シーク粒度、`pause` → `play` でキーフレームまで戻ること、`stop` が終端であること、Cues のないファイルの性能）。
- `createMp4WebmRegister().replaceSource` について、次の 3 か所を更新する:
  - `docs/polyfill/guide.md` の「Built-in register factories」の表（289 行付近）と「MP4/WebM playback」の節（差し替えの例、codec を変えられないこと、トラックを取得済みかどうかでの違い）
  - `changelog.md` の Unreleased / Features
  - `createMp4WebmRegister` の TSDoc

### 2.5 利用例: polyfill を有効にしたサーバで、PeerConnection ごとに別のプレイヤーを使う

`installPolyfill` はプロセスで 1 回だけ呼ぶ。これでブラウザと同じ書き方（`RTCPeerConnection` / `MediaStream` のグローバル、`onxxx` / `addEventListener`、`ArrayBuffer` の DataChannel）でサーバを書ける。プレイヤーは接続ごとに `createRemoteMediaPlayer` で作り、`getUserMedia` は通さずに `addTrack` する。接続ごとに再生位置・状態・シークが独立する。

```ts
import { WebSocketServer } from "ws";
import { createRemoteMediaPlayer, type RemoteMediaPlayer } from "werift/nonstandard";
import { installPolyfill } from "werift/polyfill";

// プロセスで 1 回。getUserMedia は使わないので register は空でよい
installPolyfill({ mediaRegister: [] });

const mediaPath = process.env.WERIFT_EXAMPLE_MEDIA_PATH ?? "~/Downloads/test.webm";
const server = new WebSocketServer({ port: 8890 });

server.on("connection", async (socket) => {
  // 接続ごとに独立したプレイヤー（再生位置・状態・シークを共有しない）
  const player = await createRemoteMediaPlayer({ path: mediaPath });
  const pc = new RTCPeerConnection();

  // プレイヤーが持つ MediaStream をそのまま使う（id はトラックの streamId と同じ）。
  // プレイヤーのトラックは codec がファイルで固定されているので、
  // offer にはそのファイルの codec だけが載る（3.5 / 4. コーデック照合）
  const stream = player.mediaStream;
  for (const track of stream.getTracks()) {
    pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
  }

  const control = pc.createDataChannel("control");
  const send = (message: object) => {
    if (control.readyState === "open") control.send(JSON.stringify(message));
  };

  // 接続が確立し、コントロールプレーンが開いてから再生を始める
  let connected = false;
  let opened = false;
  const startIfReady = () => {
    if (!connected || !opened || player.state !== "idle") return;
    send({
      type: "metadata",
      duration: player.duration,
      hasAudio: player.audio != undefined,
      hasVideo: player.video != undefined,
    });
    void player.play();
  };

  control.onopen = () => {
    opened = true;
    startIfReady();
  };
  control.onmessage = async (event) => {
    let message: { type?: unknown; position?: unknown };
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return send({ type: "error", message: "invalid JSON" });
    }
    try {
      switch (message.type) {
        case "seek":
          if (typeof message.position !== "number" || !Number.isFinite(message.position)) {
            return send({ type: "error", message: "invalid position" });
          }
          await player.seek(message.position); // onSeeked から seeked を送る
          break;
        case "play":
          await player.play();
          break;
        case "pause":
          player.pause();
          break;
        default:
          send({ type: "error", message: "unknown type" });
      }
    } catch (error) {
      send({ type: "error", message: String(error) });
    }
  };

  player.onSeeked.subscribe(({ requested, actual }) =>
    send({ type: "seeked", requested, actual }),
  );
  player.onStateChange.subscribe((state) =>
    send({ type: "position", position: player.currentTime, state }),
  );
  player.onEnded.subscribe(() => send({ type: "ended" }));
  player.onError.subscribe((error) => send({ type: "error", message: error.message }));
  const ticker = setInterval(
    () => send({ type: "position", position: player.currentTime, state: player.state }),
    250,
  );

  // 後片付け: PeerConnection を閉じてもプレイヤーは止まらないので、明示的に stop する
  const dispose = () => {
    clearInterval(ticker);
    player.stop(); // runner の中断、Input.dispose、トラックの停止
    pc.close();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      connected = true;
      startIfReady();
    }
    if (pc.connectionState === "failed" || pc.connectionState === "closed") dispose();
  };
  socket.on("close", dispose);

  // シグナリング（既存サンプルと同じく、werift が offer する）
  await pc.setLocalDescription(await pc.createOffer());
  socket.send(JSON.stringify(pc.localDescription));
  socket.on("message", (data) => {
    void pc.setRemoteDescription(JSON.parse(data.toString()));
  });
});
```

このスニペットから決まること・注意点:

- **`MediaStream` はプレイヤーから取る。** `player.mediaStream`（2.1）を使い、サンプルで `new MediaStream(...)` を組み立てない。`pc.addTrack(track, player.mediaStream)` でもよい。
- **`installPolyfill` はプロセスで 1 回だけ呼ぶ。** `examples/mediachannel/sendonly/av.ts` は接続のたびに `installPolyfill` を呼んでいるが、真似しない。終了時には戻り値の uninstall を呼ぶ。
- **`createRemoteMediaPlayer` は polyfill の有無に関係なく動く。** プレイヤーが返すのは werift の `MediaStreamTrack`、polyfill が入れるグローバルは werift の `RTCPeerConnection` / `MediaStream` そのもの（`polyfill/globals.ts`）。そのため、そのまま `addTrack` / `addTransceiver` に渡せる。`stop()` と同じく、`dispose` も何度呼ばれてもよい作りにする（`onconnectionstatechange` と `socket.close` の両方から呼ばれる）。
- **`getUserMedia` / `createMp4WebmRegister` は使わない。** register は `installPolyfill` 単位で 1 つのデバイスになり、同じ register から取ったトラックは同じプレイヤーの clone になる（`mp4Webm.ts:83-108`）。接続ごとの独立したシークには向かない。`getUserMedia` からプレイヤーを取る register（例: `createRemoteMediaPlayerRegister`）は、取得したトラックからプレイヤーを引く手段が要るので、本チケットでは作らない。
- **再生開始のタイミング**: プレイヤーのトラックは codec を作成時に決めるが、RTP を送るには sender に結び付いている必要がある。サンプルでは `connected` と DataChannel の `open` の両方を待ってから `play()` する。`play()` を早く呼んだ場合の扱い（sender がなければ待つか、エラーにするか）は 2.1 の実装で決めて TSDoc に書く。
- **メモリ**: 接続ごとに `Input` を開くので、`path` 入力は `FilePathSource` で必要な範囲だけ読む（3.6）。`buffer` 入力を接続ごとに渡すと、接続数ぶんメモリを使う。
- **接続ごとの独立性**をサンプル E2E で確かめる（任意）: 2 つのページを同時に開き、片方のシークがもう片方の `position` に影響しないこと。

### 2.6 追加要件: `replaceSource` の確定を同期にする（レビュー打開策）

背景: レビューの却下の大半（1, 5, 6, 7, 9, 11 回目）が `replaceSource` の競合だった。修正のたびに「await の後で状態を見直す」分岐（`noTracks()` / `swapped()` / `kinds()` の再読み込み / `throwIfAborted`）を足し、そのたびに新しい割り込み点ができていた。エンジンに「失敗しうる準備」と「失敗しない確定」の境界がなく、`await this.halt()` が確定の途中に挟まっていたことが根本原因。11 回目の指摘 A（halt の後に abort や validate が失敗すると、reject しても旧ソースが止まったまま RTP が 0 になる）は 7 回目にも指摘されていたが、修正されないまま残っていた。

1. **エンジンの確定を同期にする**（`PlaybackEngine.replaceSource`）
   - `openPlaybackSession` を最後の await にする。その後は同期で、abort の確認 → stopped の確認 → `kinds()` による絞り込み → `validate`（1 回）→ 空セッションの確認を行う。
   - 同じ同期処理の中で旧 run を abort し、`this.session` を差し替え、`onCommit` を呼び、`restart()` なら `launch()` する。`launch()` は前の run の終了を待つので、`halt()` を await しない。
   - 旧 `Input` の dispose は旧 run が終わってから行う。
   - 確定の前に失敗したら、新しい `Input` を dispose するだけで、今の再生には一切触れない（止めてから失敗する経路をなくす）。
   - `getOrCreateSession` が旧ソースを開いている間に確定したら、開いた旧ソースを捨てて新しいセッションを使う（確定したセッションを上書きしない）。
2. **register の状態も同じ同期処理で確定する**（`createMp4WebmRegister`）
   - `engine.replaceSource` に `onCommit` を渡し、切り替えと同じ同期処理で `source` / `resolvedFile` / `kinds` / `mimeType` を書き換える。エンジンが再生しているソースと register の状態がずれない。
   - 確定した後の abort（`signal`、後続の呼び出し、`register.stop()`）は無視して resolve する。TSDoc・`docs/polyfill/guide.md`・changelog に「abort は切り替えの確定前だけ有効」と書く。
   - abort 由来のエラーは理由にかかわらずすべて `AbortError` にする（指摘 D）。
3. **回帰テストを「割り込み × 割り込み点」の行列にする**（`tests/nonstandard/polyfillMp4WebmReplaceSourceRaces.test.ts`）
   - 割り込み: abort（`Error` を理由にする）、後続の呼び出し（成功・読めないソースで失敗）、最後のトラックの停止、同じ kind の `getUserMedia`、新しい kind の `getUserMedia`、`register.stop()`。
   - 割り込み点: stream 読み込み中（終わらない stream）、ソースを開いている間（mediabunny の `Input.canRead` を止める）、切り替え時（エンジンの `halt()` / `launch()` の早い方。今の実装では確定の直後、旧実装では halt と確定の間の窓）。「確定の直前」は開き終えた直後の同期処理で、外から割り込めないので「開いている間」が代表する。
   - 全マス共通の期待値: 表のとおりに settle する。settle 後、live なトラックはすべて 1 秒以内に RTP を受け取る。映像は表のソースを送る。register の `kinds` にある kind を新たに取得すると、エンジンが再生しているのと同じソースの RTP が届く。
   - Arrange の割り込みフック（`holdNextInputOpen` / `interruptAtNextSwitch`）は `tests/nonstandard/userMediaTestUtils.ts` に置く。
4. **残っていた軽微な指摘を同じ回で片付ける**
   - **D**: 上記 2。
   - **E / F**: `RemoteMediaPlayer` は保留中の seek 位置を `position` と別に持ち、seek が成功して最新のときだけ確定する。失敗・追い越された seek は位置を変えない。再生していない間の `currentTime` は検索中の要求位置を返し、`play()` は保留中の seek 位置を優先する（`ended` からの seek 直後の `play()` も 0 からではなく seek 位置から始める）。
   - **C**: ペーサーに溜まった分による A/V ずれを計測テストで確かめ、直す。`RtpContinuity` は「最後に送った」パケットから step を数えるので、境界で捨てたキュー待ちの分だけ RTP が実時間より遅れる（送信キューを保留した単体テストで 2 パケット = 40 ms の遅れを再現）。`MediaStreamTrack.notifySourceChanged(header, { timestampStep })` の step は「最後に書き込んだ」パケットから数える（`media/sender/writtenTimeline.ts`）。公開 API `RTCRtpSender.replaceRTP(header, discontinuity, timestampStep)` の意味は変えない。
5. **進め方**
   - 7 回目以降のすべての指摘を下の台帳（6 章）にまとめ、「対応済み / 意図した挙動として文書化 / 対象外」のどれかを付けてから再レビューに出す。
   - 修正はコミットせずにレビューに出す（コミット済みで差分がないと `no-uncommitted-changes` でレビューがスキップされる）。

## 3. 技術的な実装アプローチ（調査結果）

### 3.1 再利用できるもの

| 要素 | 場所 | 使い方 |
| --- | --- | --- |
| demux / コーデック判定 / トラック作成 | `nonstandard/userMedia.ts`（`selectPlaybackTracks`, `createPlaybackTrack`, `requireNegotiatedCodec`） | そのまま共有する |
| RTP パケタイザ | `nonstandard/userMedia/packetizer.ts` → `packages/rtp` | runner ごとに使い回す（VP8 PictureID などの連続性を保つ。既存のループ処理と同じ） |
| 送出 seq / timestamp の連続化 | `MediaStreamTrack.notifySourceChanged` → `RTCRtpSender.replaceRTP(header, discontinuity, timestampStep)` | シークの境目で呼ぶ |
| キーフレーム探索 | mediabunny `EncodedPacketSink.getKeyPacket` / `packets(startPacket)` | シーク開始点 |
| 総再生時間 | mediabunny `Input.computeDuration()` | `duration` |
| 録画ファイルの Cues / Duration | `packages/rtp/src/extra/processor/webm.ts` | 正常終了した録画は高速にシークできる |

### 3.2 シーク時の runner 制御

- 今の `MediaPlayer.run()` は `startedAt` を固定してループする作り。これを「再生区間（segment）」単位に変える: `{ startPacketPerTrack, mediaOrigin = keyTs, startedAt = performance.now() }`。シーク / 再開 / ループのたびに新しい segment を作る。
- 送出予定時刻は `(packet.timestamp - mediaOrigin) * 1000` ms。待機には既存の `wait(ms, undefined, { signal })` を使い、`AbortSignal` で中断する。
- runner の終了を待ってから次の segment を始める。これで古い segment のパケットが新しい segment の seq 範囲に混ざらない（sender の `sourceEpoch` は前の source のキュー済みパケットを捨てるが、play ループ自体はプレイヤー側で止める必要がある）。
- B フレームを含む H264（デコード順と表示順が違う）: `packets()` はデコード順に返す。送出スケジュールは今の実装どおり `packet.timestamp` 基準になる。キーパケットから始めればデコード順で破綻しないことをテストで確かめる。

### 3.3 RTP タイムラインとリップシンク（要検証）

- `RTCRtpSender.replaceRTP` の既定 `timestampStep = 1` のままだと、シークの境目で RTP timestamp が 1 tick しか進まない。音声と映像では「最後に送ったパケットからシーク後最初のパケットまでの実時間」がトラックごとに違う。
- RTCP SR（`media/sender/senderStats.ts:177-193`）は最後に送ったパケットの RTP timestamp と経過実時間から NTP ⇔ RTP の対応を外挿する。境目で詰めた時間が音声と映像で違うと、受信側のリップシンクがずれる可能性がある。
- 案:
  - (a) 境目で `timestampStep` に「前のパケット送出からの実経過時間 × clockRate」を渡し、RTP timestamp を実時間に沿わせる。そのために `MediaStreamTrack.notifySourceChanged` に `timestampStep` を渡せる経路を足す（public / `@internal` のどちらにするか決める。public なら docs と changelog も更新）。
  - (b) プレイヤーが A/V で共通の「壁時計基準タイムライン」から RTP timestamp を作る。
- どちらを選ぶかはプロトタイプで決める。Chrome の `getStats()`（`inbound-rtp` の `framesDecoded`、音声の `jitterBufferDelay` など）と `<video>` の再生が、シーク前後で止まらないことを確認する。

### 3.4 キーフレーム要求（PLI / FIR）

- `RTCRtpSender.onKeyFrameRequest`（`"pli" | "fir"`）がある。ファイル再生ではエンコーダにキーフレームを要求できないので、まずは無視して TSDoc にそう書く。
- 余裕があれば「直近のキーフレームへ再シーク」をオプション（既定 off）で用意する。ただし対向が PLI を連発するとループするため、レート制限が要る。本チケットでは必須にしない。

### 3.5 公開型の制約（重要）

- `import-test/type-check.mjs` は `skipLibCheck: false` と `lib: ["ES2024"]`（DOM なし）で `werift/nonstandard` の宣言を検査する。mediabunny の型は `@types/dom-webcodecs` を通じて DOM 型を読むので、`nonstandard/userMedia.d.ts` と `nonstandard/userMedia/**` は検査対象から外されている（82〜87 行）。
- 新しいプレイヤーを `werift/nonstandard` から公開すると、その `.d.ts` は検査対象になる。**公開型（引数・戻り値・フィールド）に mediabunny の型や `userMedia.ts` の型を出してはいけない。** 公開 API は werift 自身の型（`MediaStreamTrack`、`Event`、Node の `Readable` など）だけで閉じ、mediabunny を使う部分は `private` / `@internal` のフィールドか、宣言に出ない関数に閉じ込める。生成された `.d.ts` が `./userMedia` を import していないことを確認する。
- `werift/nonstandard` を import しただけで mediabunny が実行時に読み込まれるようになる（mediabunny 自体は `packages/webrtc` の dependencies に入っている）。起動コストが問題になるなら `createRemoteMediaPlayer` の中で `await import(...)` する遅延読み込みを検討する。

### 3.6 入力ソース

- 今は `readFile` でファイル全体を `BufferSource` に読み込んでいる。長時間の録画ではメモリを圧迫する。`path` 指定なら mediabunny の `FilePathSource` を使い、必要な範囲だけ読むことを検討する（既存の `createFileMediaPlayer` の挙動は変えなくてよい）。
- `stream` 入力はシークのため全体をバッファしなければならない（既存の `createReplayableSource` と同じ）。TSDoc に書く。

### 3.7 サンプル E2E（`examples/e2e`）

- `catalog.ts` にエントリを追加する（`group`: Chromium のみで済むなら werift + browser 群。フィクスチャ webm を使い gst / ffmpeg は不要）。
- 種類別のテスト（例: `examples/e2e/tests/mediachannel/remotePlayer.test.ts`）で次を確かめる:
  1. DataChannel で `metadata.duration` が届き、ファイルの長さと一致する
  2. 映像を受信して `<video>` の再生が進む
  3. UI からシークすると `seeked.actual <= requested` で、ファイルのキーフレーム時刻と一致する
  4. シーク後も `framesDecoded` が増え続け、`position` が `actual` から進む
- 使えるフィクスチャ: `packages/webrtc/tests/data/nonstandard/userMedia-e2e/vp8-opus.webm`（`fixtureWebm`）、`h264-opus.mp4`。シークを検証するには **キーフレームが複数あり、数秒以上の長さがある** ファイルが要る。既存フィクスチャで足りなければ、werift の `MediaRecorder` で dummy media（`keyframeIntervalFrames` 指定）を録画した小さな WebM を追加する。これで「werift で録画したファイルを再生できる」ことも同時に確かめられる。

### 3.8 `installPolyfill({ mediaRegister: [] })` で公式 SkyWay JS SDK を動かした場合（調査結果）

2026-12-04 に確かめた。条件は、werift `933fcfad3`、`@skyway-sdk/room` 2.5.2、test-skyway（ticket 3d5f0189 の参照リポジトリ）のハーネス（`test/helpers/skyway.mjs`）、実際の SkyWay サービス。`test/setup.mjs` の `createDummyRegister()` を `mediaRegister: []` に替えた使い捨てスクリプトで試した。リポジトリには何も残していない。ファイル再生には、今ある内部 API の `createFileMediaPlayer`（`vp8-opus.webm`、`loop: true`）を `createRemoteMediaPlayer` の代わりに使った。

| # | 操作 | 結果 |
| --- | --- | --- |
| S0 | `SkyWayStreamFactory.enumerateDevices()` | 成功。`audioinput` と `videoinput` が 1 つずつ返る（label `werift empty media`）。`mediaRegister: []` は暗黙の `createEmptyRegister()` になる（`polyfill/install.ts:101`） |
| S1 | `createMicrophoneAudioAndCameraStream()` → publish → 相手が subscribe（P2P / SFU） | **エラーにならず publish / subscribe が成功する。** codec は Opus / VP8 で交渉される。ただし受信 RTP は 4 秒で **0 パケット**。空レジスタのトラックは codec なしで RTP を出さないので、「つながっているのに映像も音声も来ない」状態になる |
| S2 | `new LocalAudioStream(player.audio)` / `new LocalVideoStream(player.video)` → publish → subscribe（P2P / SFU） | 成功。4 秒で音声約 200 / 映像約 110〜130 パケットを受信した。**`getUserMedia` を通さずに werift の `MediaStreamTrack` を Stream に包めば、SkyWay から送れる** |
| S3 | S2 のあと `publication.disable()` → `enable()`（`stopTrackWhenDisabled` を指定しない = false） | disable 中は 0 パケット。enable 後はプレイヤーの元のトラックに戻り、RTP が再開する（`stream.track === player.video`） |
| S4 | `stopTrackWhenDisabled: true` で S3 と同じ操作 | **enable 後は 0 パケット。** SkyWay が disable 時にプレイヤーのトラックを `stop()` し（`readyState: "ended"`）、enable 時に `navigator.mediaDevices.getUserMedia` で新しいトラックを取り直す（`LocalVideoStream.enableCamera`）。そこで空レジスタのトラックに差し替わる |

ここから分かること（チケットへの反映）:

- **`mediaRegister: []` でも SkyWay は読み込めるし、ルーム参加・DataStream・publish / subscribe も動く。** SkyWay は読み込み時に `navigator.mediaDevices` があるかを見る（`StreamFactory` のコンストラクタ）。`mediaRegister: []` でも `mediaDevices` は入るので問題ない。ただし `installPolyfill` は SkyWay を import する **前** に呼ぶ必要がある（test-skyway の `node --import ./test/setup.mjs` と同じ）。
- **SkyWay の `SkyWayStreamFactory.create*Stream()` と `getUserMedia` 経由のメディアは使えない（無音・無映像になる）。** エラーにならず黙って何も送らないので、間違えると気付きにくい。プレイヤーのトラックは `new LocalAudioStream(track)` / `new LocalVideoStream(track)` で包んで publish する。
- **`stopTrackWhenDisabled: true` を指定しない。** `create*Stream()` は既定で true にするが、Stream を直接 new したときの既定は false。true にすると disable でプレイヤーのトラックが止められ、enable で空のトラックに差し替わる。2.5 のスニペットの SkyWay 版を README / TSDoc に載せるなら、この注意も書く。
- **`LocalStream.release()` は渡したトラックを `stop()` する**（SkyWay の TSDoc「trackを使い続けたい場合は`track.clone()`したものをStreamに渡してください」）。プレイヤーと Stream の寿命をそろえる（release したらプレイヤーも `stop()` する）か、`player.video.clone()` を渡す。clone を渡すと、source → clone への RTP 配送（`TrackBroadcastSource`）と source change が clone にも届く。
- **「PeerConnection ごとに別のプレイヤー」は、SkyWay では「publication ごとに別のプレイヤー」になる。** SkyWay は PeerConnection を自分で作る。P2P ルームでは 1 つの publication を複数の subscriber にそれぞれの PeerConnection で送るが、トラックは共有される。そのため subscriber ごとに再生位置を分けるには、subscriber ごとに別のプレイヤーを作って別の publication にする（`publish(stream, { subscribers: [memberId] })` などで届け先を絞る）。SFU ルームでは 1 publication が全員に同じ映像で配られるので、位置を分けられない。
- **codec**: プレイヤーのトラックは codec がファイルで固定され、PC の capability を絞る。VP8 / Opus のファイルは P2P・SFU とも交渉できた。H264 / VP9 / AV1 のファイルは、SkyWay の `codecCapabilities` と SFU（mediasoup）が受け付けるかを未確認。サンプルや README では VP8 / Opus のファイルを前提にする。
- **やらないこと**: `mediaRegister: []` のときに `getUserMedia` を失敗させる（`NotFoundError`）変更は、本チケットでは行わない。空トラックを返すのは #729 で決めた仕様で、SkyWay の空トラック経路（S1）も問題なく動く。

## 4. 制約・注意点

- **リポジトリ規約（AGENTS.md）**
  - `enum` とパラメータプロパティを使わない（`erasableSyntaxOnly`）。状態の列挙は `as const` オブジェクト + 同名の union 型にする。
  - モジュールスコープに実行時状態を置かない（`tests/moduleState.test.ts`）。状態はすべてプレイヤーインスタンスに持たせる。
  - モンキーパッチしない（`tests/monkeyPatch.test.ts`）。`MediaStreamTrack` / `RTCRtpSender` に手を入れるときは型付きの注入点（オプション、`@internal` メソッド）を追加する。
  - 非同期通知は独自の `Event` クラスで行う。
  - テストは Arrange / Act / Assert で書き、Act / Assert には日本語コメントを付ける。共通の Arrange は `tests/nonstandard/userMediaTestUtils.ts`（または新しい `remoteMediaPlayerTestUtils.ts`）に 1 か所でまとめる。
  - TypeScript は `node --import <rel>/tools/node-ts/register.mjs` で実行する（`tsx` を戻さない）。
- **後方互換**: `createFileMediaPlayer` / `createMp4WebmRegister` / `loop` の VP8 PictureID 連続性（changelog の過去修正 189 / 516 行）を壊さない。既存の `userMedia*.test.ts`、`polyfill*.test.ts`、e2e `vp8Playback.test.ts` を回帰の根拠にする。
- **コーデック照合**: 対向のアンサーにファイルのコーデックが入っていなければ、今と同じく `requireNegotiatedCodec` のエラーで失敗する。サンプルではブラウザ（Chromium）が受け入れるコーデック（VP8 / Opus など）のファイルを使う。H264 は profile-level-id が一致する必要がある。
- **シークの粒度**: 着地点は常に指示位置「以前」のキーフレーム。キーフレーム間隔が長いファイルでは大きく戻る。仕様として TSDoc とサンプル UI（`actual` を表示する）で明示する。正確な位置から始めるには再エンコードが要るので、本チケットの範囲外。
- **Cues / Duration のないファイル**（録画中断、`stream` 出力）: mediabunny のスキャンにかかる時間で動作が遅くなる可能性はあるが、正しく動くこと。`duration` は `computeDuration` で補う。
- **ソース差し替えの制約**: 取得済みのトラックの codec はネゴシエーションで固定されているので、差し替え先も同じ codec / パラメータでなければならない。解像度の違い（同じ codec で SPS が違う H264、VP8 のキーフレームサイズの変更）はデコーダが追従するので許す。ただし H264 の SPS / PPS が avcC にしかないファイルでは、差し替え後の最初の IDR の前に新しい SPS / PPS を送ることを確かめる。
- **同時操作**: シーク中のシーク、`stop` 中のシーク、`pause` 中の `seek` → `play`、終端（`ended`）後の `seek`、`loop: true` の終端をまたぐ場合の状態遷移を決めて、テストで固定する。
- **リソース解放**: `stop()` で runner を中断し、`Input.dispose()`、トラックを停止する。DataChannel や PeerConnection が閉じたら、サンプルではプレイヤーも止める。
- **SkyWay JS SDK など、polyfill 上で動くブラウザ向け SDK と組み合わせる場合**: プレイヤーのトラックは SDK の Stream に直接渡す（`getUserMedia` 経由にしない）。SDK がトラックを止める・取り直す設定（SkyWay の `stopTrackWhenDisabled: true`）を避ける。詳細は 3.8。
- **Firefox などの他ブラウザ**: 必須の検証対象は Chromium（examples e2e）。Firefox E2E は本チケットでは任意。

## 5. 完了条件

### ライブラリ

- [ ] `werift/nonstandard` から `createRemoteMediaPlayer` と関連する型（`RemoteMediaPlayer` interface など）が公開され、`mediaStream` / `duration` / `currentTime` / `state` / `play` / `pause` / `seek` / `stop` / イベントが動く。
- [ ] `player.mediaStream` が毎回同じインスタンスで、ファイルにある audio / video のトラックだけを含み、`id` がトラックの `streamId` と一致する。`addTrack(track, player.mediaStream)` で作った offer の `a=msid` の stream id が `mediaStream.id` で、相手の `track` イベントの `streams[0].id` も同じになる。
- [ ] `seek(t)` が `t` 以前で最も近いキーフレームから再生をやり直し、`actual` がそのキーフレームの時刻（メディア先頭を 0 とする秒）になる。先頭キーより前や `duration` を超える値は丸める。
- [ ] シークの前後で送出 RTP の seq が連続し（欠番やジャンプがない）、シーク後最初の映像フレームがキーフレームである。古い区間のパケットが新しい区間に混ざらない。
- [ ] 3.3 の RTP タイムライン方針を決めて実装し、シーク後に A/V の相対的なずれが大きくならないことをテスト（または Chromium の stats）で確かめる。
- [ ] 既存の `createFileMediaPlayer` / `createMp4WebmRegister` の挙動が変わらない（既存テストがすべて通る）。両者が同じ内部再生エンジンを使い、`createFileMediaPlayer` は内部 API のまま（`werift/nonstandard` から export されない）。
- [ ] `createMp4WebmRegister` の戻り値（`Mp4WebmRegister`）に `replaceSource` があり、2.3 の表どおりに動く。トラックを取得していない register では次の `getUserMedia` が新しいソースを使い、`kinds` / `mimeType` も新しいソースのものになる。取得済みのトラックは止まらずに新しいソースの RTP を送り、差し替えの前後で seq / timestamp / VP8 PictureID が連続し、差し替え後最初の映像フレームがキーフレームである。
- [ ] codec の合わないソース、kind が足りないソース、読めないソース、abort、連続呼び出しは、2.3 で決めたエラーで reject され、元のソースの再生が続く。`register.stop()` は終端でなく、`uninstall()` → 再 install で同じ register が `getUserMedia` に応え、`stop()` 後の `replaceSource` は遅延で差し替える。
- [ ] `prepare` に失敗した register が、`replaceSource` で正しいソースに直した後の `getUserMedia` で選ばれる（`failedRegisters` の修正）。
- [ ] 公開宣言 `nonstandard/remoteMediaPlayer.d.ts` が `./userMedia` と mediabunny を import せず、`import-test/type-check.mjs` の除外リストに追加しないまま検査に通る。
- [ ] 単体テストを `packages/webrtc/tests/nonstandard/` に追加する（AAA と日本語コメント付き）:
  - werift の `MediaRecorder` で録画した WebM（Cues / Duration あり）で、総再生時間・シーク位置・シーク後の最初のフレームがキーフレームであること
  - Cues のない WebM と MP4（H264）でシークできること
  - 状態遷移（play / pause / seek / ended / loop / stop、連続シーク）
  - 音声のみのファイル（`mediaStream.getTracks()` が音声 1 本だけ）
  - `mediaStream` の同一性・`id` と `streamId` の一致・offer の `a=msid`・`stop()` 後の `active === false`
  - 不正な入力（NaN / 負数 / Infinity）
  - `replaceSource`（`tests/nonstandard/polyfill.test.ts` または新しい `polyfillMp4WebmReplaceSource.test.ts`。Arrange は `userMediaTestUtils.ts` に寄せる）: トラック取得前後での差し替え、同じ codec の別ファイル（VP8 → VP8、H264 → H264）、codec 不一致の拒否、`loop` との組み合わせ、`stream` ソース、abort・連続呼び出し

- [ ] （2.6）`PlaybackEngine.replaceSource` は、新しいソースを開いた後の検査と切り替えを 1 回の同期処理で行い、`halt()` を await しない。確定前のどの失敗でも今の再生は止まらない。
- [ ] （2.6）register の `source` / `resolvedFile` / `kinds` / `mimeType` は、エンジンの切り替えと同じ同期処理（`onCommit`）で確定する。確定後の abort では resolve し、abort 由来のエラーは理由にかかわらず `AbortError` になる。
- [ ] （2.6）「割り込み × 割り込み点」の行列テストが全マス通り、旧実装（`17416d01c`）では指摘 A（abort 後に RTP が 0）・B・D のマスが失敗する。
- [ ] （2.6）`RemoteMediaPlayer.seek` は保留中の位置を別に持ち、失敗・追い越された seek で位置が変わらない。`play()` は保留中の seek 位置から始まる（`ended` からも）。
- [ ] （2.6）`notifySourceChanged` の `timestampStep` は最後に書き込んだパケットから数え、送信キューで捨てた分で RTP が遅れない（単体テスト）。`replaceRTP` の意味は変わらない。

### サンプルアプリ

- [ ] `examples/mediachannel/remote_player/`（仮）の Node + ブラウザ構成で、DataChannel により総再生時間・現在位置を表示し、シークバーと再生 / 一時停止を操作できる。
- [ ] `examples/e2e` の catalog とテストを追加し、`cd examples/e2e && npm run type` と `npm run ci:silent`（または `npm run examples:e2e`）が通る。
- [ ] サンプルのサーバが 2.5 の形（polyfill をプロセスで 1 回だけ有効にし、接続ごとに別のプレイヤーを使い、`player.mediaStream` を使って `new MediaStream` を組み立てず、接続が終わったら `stop()` する）になっている。
- [ ] `examples/AGENTS.md` の Catalog 表を更新する。サンプルの README に、werift で録画したファイルを渡す手順を書く。

### 検証・ドキュメント

- [ ] `cd packages/webrtc && npm run type && npm test` が通る。
- [ ] `npm run test:types --workspace import-test` が通る。`werift/nonstandard` の宣言に mediabunny / DOM 型が漏れていない。
- [ ] `npm run doc:check` が通る（nonstandard が typedoc の対象外であることも確認する）。
- [ ] `npm run format` を実行する。
- [ ] `changelog.md`（Unreleased / Features）と `README.md`、`docs/polyfill/guide.md`（`replaceSource`）を更新する。
- [ ] `tests/nonstandard/polyfillDomCompile/consumer.ts` から `replaceSource` を呼び、DOM 型と一緒に使っても型が通る。

## 6. レビュー指摘の台帳

7 回目以降の指摘（回が特定できないものは、会話記録に残っている指摘をすべて含める）を 1 行ずつ記録し、状態を付ける。状態は「対応済み」「意図した挙動として文書化」「対象外」のどれか。再レビューに出す前に、未記入の行が残っていないことを確かめる。

| 出典 | 指摘 | 状態 | 根拠（コード / テスト / 文書） |
| --- | --- | --- | --- |
| live でない kind の codec 指摘の回 #1 | live でない kind の codec が違うソースに差し替えると、その runner の失敗で live なトラックも止まる | 対応済み | 確定時に `kinds()`（live な kind）だけを結び付ける。`polyfillMp4WebmReplaceSource.test.ts`「only audio is live and the new source's video codec differs」 |
| 同 #2 | 新しいソースに player の kind が 1 つもないと `NotReadableError` になる | 対応済み | 空セッションでも `validate` まで届け `NotFoundError`。同ファイル「a new source without any live kind rejects with NotFoundError」 |
| 同 軽微 | `register.stop()` 後も `prepare` / `createTracks` が player を作れる | 対応済み（14 回目に方式を変更） | `stop()` の時点で進行中の要求は `AbortError` で reject し、`stop()` の後に player を作らない（`stopGeneration`）。`stop()` 自体は終端にしない（14 回目 #1）。「stop() while a request waits for the player」 |
| 同 軽微 | `play()` の TSDoc（stop が開始前なら `AbortError`）と実装（`InvalidStateError`）の食い違い | 意図した挙動として文書化 | `RemoteMediaPlayer.play` の TSDoc を実装に合わせた |
| 同 軽微 | `onError` の TSDoc（seek の失敗も通知）と実装の食い違い | 意図した挙動として文書化 | `onError` の TSDoc を「seek の検索失敗は seek の reject だけ」に修正 |
| 同 軽微 | request の signal を abort すると register 全体の `ioAbort` が止まる | 対象外 | develop 由来の既存の挙動。差し替え後の新しいソースには波及しない（`getPlayer` が要求時点の controller を取る。`polyfillMp4WebmReplaceSource.test.ts`「an old request's abort does not cancel the new source」） |
| kinds スナップショットの回 | 両 kind が live のまま開いている間に video を止めると、停止済みの video runner が codec 不一致で失敗し audio も止まる | 対応済み | 2.6: `kinds()` を確定の同期処理で読む。「engine: a kind that stopped while the new source opened is not bound」、行列 `lastTrackStop` |
| 1〜7 の回 #1 | 差し替え途中に別の player で取得したトラックが無音になる | 対応済み | player が入れ替わったら新しい player で再試行。「the last track stops while the new source is read and another getUserMedia creates a new player」 |
| 同 #2 | 古い呼び出しの結果が新しい呼び出しの結果を上書きする | 対応済み | 2.6: register の状態を `onCommit` で切り替えと同じ同期処理で確定。行列 `newerCall` / `newerCallFails` |
| 同 #3 | 開いている間に kind が増えると誤った `NotFoundError` | 対応済み | エンジンは全 kind で開き、確定時に絞る。「engine: a kind that became live while the new source opened is bound too」、行列 `newKindGetUserMedia`（read / open） |
| 同 #4 | サンプルサーバが接続直後の切断で unhandled rejection | 対応済み | `examples/mediachannel/remote_player/server.ts` の signaling を try/catch |
| 同 #5 | 位置 0 の再生で先頭の音声が送られない | 対応済み | `planSegment` は位置 0 以下をファイル先頭として扱う |
| 同 #6 / 11 回目 C | ペーサーに溜まった未送信分を境界で捨てると、シークのたびに A/V がずれる | 対応済み | 計測テストで再現（2 パケット = 40 ms 遅れ）し修正。`media/sender/writtenTimeline.ts`、`rtpSender.test.ts`「notifySourceChanged の timestampStep は、境界で捨てた送信キュー待ちのパケットも含めて…」 |
| 同 #7 | `timestampStep` を検証しない | 対応済み | `RangeError`。`notifySourceChanged.test.ts` |
| 7 回目 | halt の後に abort すると旧ソースが止まったまま | 対応済み | 2.6-1（11 回目 A と同じ） |
| 8 回目 | `npm run format` 未実行 | 対応済み | 今回の修正後に `npm run format` を実行（無関係な書き換えは戻す） |
| 11 回目 A (a) | halt の待ち中に `signal` が abort されると、reject 後に RTP が 0 | 対応済み | 2.6-1: halt を await しない。行列 `abort × switch`（`17416d01c` では 1 秒間 RTP が届かず失敗） |
| 11 回目 A (b) | 後続の呼び出しが古い呼び出しを abort し、自身も失敗する | 対応済み | 行列 `newerCallFails`（全割り込み点で live トラックの RTP が続く） |
| 11 回目 A (c) | 開いている間に live になった kind の codec が合わない | 対応済み | 確定時の validate 1 回で reject、今の再生は止めない。「a kind that became live while the new source opened and whose codec differs」 |
| 11 回目 B | 切り替え後の abort で register の状態が古いまま | 対応済み | 2.6-2: `onCommit` で確定、確定後の abort は resolve。行列 `abort / newerCall / registerStop × switch` |
| 11 回目 D | abort の理由によって `NotReadableError` などになる | 対応済み | `toAbortError` で統一。行列 `abort` は `new Error("custom reason")` で abort する |
| 11 回目 E | 失敗・追い越された seek の位置が残る | 対応済み | `pendingSeek`。`remoteMediaPlayer.test.ts`「seek while not playing: …」 |
| 11 回目 F | `ended` から seek 直後の `play()` が 0 から始まる | 対応済み | `play()` は保留中の seek 位置を優先。「ended → seek → play() during the lookup」 |
| 行列 `newKindGetUserMedia × switch` | 確定直後に新しい kind を取得すると `NotFoundError` | 意図した挙動として文書化 | 確定時に live でなかった kind は register から外れる（`Mp4WebmRegister.replaceSource` の TSDoc、`docs/polyfill/guide.md`） |
| 1 回目 軽微 | `getOrCreateSession` / `replaceSource` が `seekable` を引き継がない | 対象外 | remote player は再オープンしない。register は `path` を全体読み込みで開く既存の挙動のまま |
| チケット任意項目 | `kinds` が変わったときの `devicechange` | 対象外 | 2.3 で任意とした |
| 12 回目 #1 | 切り替え直後の 1 パケット目が送信前に落ちると、`WrittenRtpTimeline` が書き込んだパケットで offset を確定し、以後の基準が 1 パケット分先に進む | 対応済み | offset は最初に送信したパケット（`RtpContinuity` が書き換えるパケット）で確定し、それまでは最初の書き込みからの暫定値を使う。`rtpSender.test.ts`「切り替え直後の 1 パケット目が送信前に落ちても…」（`9f893117a` では 960 tick 先に進んで失敗）、`writtenTimeline.test.ts` |
| 12 回目 #2 | `PlaybackTimeline.restart` が `{ timestampStep: 1 }` を渡し、TSDoc（最後の送信 + 1）と食い違う | 対応済み | `restart` は develop と同じく options なしで `notifySourceChanged(header)` を呼ぶ。`polyfillMp4WebmReplaceSource.test.ts`「live VP8 → VP8」で options なしの通知を確認。`wallclock` の TSDoc に「書き込んだパケットから数える」を追記 |
| 12 回目 #3 | 開始時の `play()` 失敗で example が `error` を二重に送る | 対応済み | `server.ts` はエラーを同一オブジェクトで重複除去して 1 回だけ送る（`startIfReady` と、同じ問題があった `play` メッセージの処理の両方） |
| 12 回目 #4 | 遅延差し替えの前から待っていた要求のテスト名が挙動と合わず、結果を検証していない | 対応済み | テスト名を実際の挙動（古い stream を待つ要求は `AbortError`）に合わせ、`AbortError` を assert。同じく「reject と live のどちらも許容」していた「lazy replace while a request waits for the old source」も `AbortError` に絞った |
| 13 回目 #1 | 前の run を待っている間に中断された run（セッション未取得）が、finally で現在のセッションを破棄し、次の run が `kinds` フィルタも `validate` もなしに開き直す | 対応済み | `launch()` の finally は自分が得たセッションだけを解放し、新しい run が使っている現在のセッションは残す。停止時は最後に終わる run が現在のセッションを解放する。`disposeSession` の既定引数をやめた。`polyfillMp4WebmReplaceSource.test.ts`「engine: a run aborted while it still waited for the previous run…」（`ec1cc9aec` では開き直して失敗）、「engine: stop() while a run still waits…」 |
| 13 回目 #2 | 再生中の seek でキーフレーム検索中に終端へ達すると `paused` になる | 対応済み | 再生中に始めた seek は、検索中に `ended` になっても `actual` から再生を続ける（pause / エラーは優先）。TSDoc に明記。`remoteMediaPlayer.test.ts`「seek while playing that reaches the end during the lookup…」（`ec1cc9aec` では `paused` で失敗） |
| 13 回目 #3 | live でない kind が非対応コーデック（AAC など）の新ソースは `NotReadableError` になり、TSDoc の「whatever their codec」と読み違えうる | 意図した挙動として文書化 | 最初に開くときと同じく読めないファイルとして扱う。`Mp4WebmRegister.replaceSource` の TSDoc・`docs/polyfill/guide.md`・changelog に、対象はサポートするコーデックに限ることと `NotReadableError` を明記。guide に抜けていた「live でない kind は `kinds` から外れる」も追記（台帳の既存行の根拠と一致させた） |
| 14 回目 #1 | `stop()` が終端になり、`uninstall()` → 再 install で mp4/webm register が使えない（develop からの挙動変更） | 対応済み | develop と他の register に合わせ、`stop()` を再利用可能に戻した（進行中の要求は `AbortError`、`ioAbort` は作り直す）。2.3 の表と完了条件、TSDoc・`docs/polyfill/guide.md`・changelog を更新。`polyfillMp4WebmReplaceSource.test.ts`「uninstall then install again…」（`e3b8f58f2` では失敗）、行列 `registerStop` は stop 後の差し替えと取得を確認 |
| 14 回目 #2 | wallclock の step が直前パケットの開始時刻から数えられ、境界で新しい 1 パケット目が直前パケットと重なる | 対応済み | wallclock の境界では、新しいセグメントの開始を各トラックの直前パケットの終端まで待つ（最大で約 1 パケット）。duration のない最後のパケットは直前の長さを使う。`remoteMediaPlayer.test.ts`「seek and loop boundaries never overlap…」（`e3b8f58f2` では失敗） |
| 14 回目 #3 | 検索中に `play()` が保留位置を使った seek が、検索完了後にもう一度 launch する | 対応済み | `play()` が使った seek は検索完了後に再 launch しない。TSDoc に「`play()` は保留位置からすぐ始める」を明記。「seek while not playing…」で launch が 1 回だけであることを確認（`e3b8f58f2` では失敗） |
| 14 回目 #4 | example の `startIfReady` が `play()` の `AbortError` を error として転送する | 対応済み | `startIfReady` でも `AbortError` を除外（`onmessage` と同じ） |
| 14 回目 #5 | mono Opus のファイルは channels チェックで再生できない | 意図した挙動として文書化 | develop からある制約。`RemoteMediaPlayer` の TSDoc と changelog に「Opus は stereo が必要」と明記 |
| 15 回目 #1 | seek の検索中に `play()` → `pause()` すると、一時停止位置が seek 先で上書きされる | 対応済み | `play()` は保留中の seek を引き継ぎ（位置を `position` に移して保留を消す）、その seek は検索完了時に位置も再生も変えない。TSDoc に明記。`remoteMediaPlayer.test.ts`「seek → play() → pause() during the lookup…」（`eef40bb55` では失敗） |
| 15 回目 #2 | 送信抑止（`sendSuppressed` / 送信できない状態）で捨てた書き込みが `WrittenRtpTimeline` に入らない | 対応済み | `sendRtp` は抑止で捨てる前に書き込みを記録する。`rtpSender.test.ts`「送信しない方向の間に捨てた書き込みも…」（`eef40bb55` では失敗） |
| 15 回目 #3 | 約 6.6 時間を超える pause で 90 kHz の step が上限で削られ、その分が捨てられる | 対応済み | 上限・下限で調整した分を正負どちらも `timestampAhead` に持ち越し、次の境界で取り戻す。`wallclockTimestampStep.test.ts` |
| 15 回目 #4 | stop 前に始まった player の準備が stop 後に失敗すると、stop 後の要求が始めた準備を消す | 対応済み | 失敗時に `playerPromise` を消すのは自分の準備のときだけ（promise の同一性で判定）。stop 時点で待っていた要求は準備の結果にかかわらず `AbortError`（TSDoc どおり）。`polyfillMp4WebmReplaceSource.test.ts`「a player setup started before stop() that fails after it…」（`eef40bb55` では失敗） |
| 16 回目（上限到達後） | 再生中に始めた seek の検索中に `pause()` すると、検索完了時に位置が seek 先（`actual`）になり、一時停止位置が残らない | 意図した挙動として文書化（打開策で確定） | HTMLMediaElement と同じく、pause してもシークは完了し、paused のまま `actual` に移る（`seek()` の結果・`onSeeked` と位置が一致する）。紛らわしいコメント「pause() ... still win」を直し、TSDoc に明記。`remoteMediaPlayer.test.ts`「seek while playing → pause() during the lookup…」で固定。打開策で、HTML の seek アルゴリズム（pause しても seek は完了する）と `seek()` の結果・`onSeeked` との一致を根拠にこの挙動に確定した |
| 17 回目 P1 | 音声が映像より短いファイルで、音声終端より後へシークすると、終わった音声の最後のパケットが開始パケットに選ばれ、`segmentStartTime` が映像の開始を数秒先へ押し出す（古い音声も再送） | 対応済み | `planSegment` は先頭以外のトラックの開始パケットを「origin を覆うパケット、なければその後の最初のパケット」とし、どちらもなければそのトラックは当該セグメントで送らない（`segmentStartTime` の計算からも外す）。同種の逆ケース（映像が先に終わり音声が続く位置へのシーク）は、0 秒のキーフレームへ戻らず、その位置を覆う音声パケットから音声主導で始める（ファイル終端へのシークは従来どおりキーフレーム規則）。TSDoc・changelog に明記。`remoteMediaPlayer.test.ts`「audio shorter than video: …」（再生中 / 一時停止から）と「video shorter than audio: …」（`6e7f1ba20` では 2.8 秒の停止と `actual`=0 で失敗） |
| 17 回目（打開策の探索）#1 | `loop: true` で音声が映像より短い録画：送らなかったトラックの `lastScheduledAt` / `lastEndAt` が古いまま次の境界を迎える | 意図した挙動として文書化 | 不具合なし。古い値からの step は実際の経過時間になり、各周の先頭から音声が再開する。テストで固定：`remoteMediaPlayer.test.ts`「loop: true with audio shorter than video…」（各周に音声が届く、音声のない区間は送らない、受信側の音声 timestamp 差は常に 960 以上、「到着時刻 − RTP 時刻」が音声・映像とも周をまたいで 40 ms 未満しか動かず、A/V 差も保たれる） |
| 17 回目（打開策の探索）#2 | 一時停止から、片方のトラックが送らない区間へシークして `play()` | 意図した挙動として文書化 | 揃った録画と同じ遷移（`playing → paused → playing → ended`）、`onEnded` は 1 回、`currentTime === duration`。音声が短い場合と映像が短い場合の 2 件をテストで固定（「paused → seek where the … ended → play()…」） |
| 17 回目（打開策の探索）#3 | polyfill の mp4/webm register（`restart` タイムライン）のループで、長さの違うトラック | 意図した挙動として文書化 | 不具合なし。受信側で、音声・映像とも seq が 1 ずつ続き timestamp は戻らない。音声は各周の先頭から 50 パケットずつ届く（止まらず、送り直さない）。`polyfillMp4WebmReplaceSource.test.ts`「restart timeline loop with audio shorter than video…」 |
| 17 回目（打開策の探索）#4 | 音声が映像より後から始まる録画で、先頭の映像キーフレームへシーク | 意図した挙動として文書化 | 映像はすぐ（300 ms 以内）先頭のキーフレームから再開し、音声は origin より後の最初のパケット（0.5 秒）から約 0.5 秒後に始まる。映像は遅れない。`recordWeriftWebm` に `audioStartSeconds` を追加し、「audio starting after the video…」で固定 |
| 17 回目（打開策の探索）#5 | `planSegment` 以外で mediabunny の `getPacket` / `getKeyPacket` を「覆うパケットを返す」と誤解している箇所 | 対象外 | `packages/webrtc/src` で lookup を使うのは `playbackEngine.ts` だけ。`getKeyPacket(target)` は「target 以前の最後のキーフレーム」として正しく使っている。音声のみのファイルで覆うパケットがないときの `getPacket(target)` への fallback は、決定事項 4（ファイル終端はキーフレームの規則）の範囲 |
| 17 回目（打開策の探索）#6 | `wallclockTimestampStep` の TSDoc が、ヘルパー追加で `coveringPacket` の前に取り残されていた | 対応済み | TSDoc を関数の直前へ戻した |
| 18 回目 P2 | 映像が先に終わった後、長さを持つ最後の音声パケットの途中へシークすると、次の音声パケットがないので古い映像キーフレームへ戻る | 対応済み | 「音声が続く」の判定を、覆う音声パケットの終端が要求位置より後にあるか、次のパケットがあるかに変えた（`packetEnd`）。ファイル終端ちょうどは従来どおりキーフレームの規則。最後のパケットにも長さがある MP4 の fixture（`createH264Mp4` の `audioSeconds`）で、両方の `actual` と送出内容を確認する回帰テストを追加（修正前は終端近くから再生できずに失敗） |
| 18 回目（類似の先回り） | 映像が音声より後から始まる位置へのシークで、要求位置より後の最初のキーフレームへ飛び、その間の音声を飛ばす | 対応済み | 「映像が終わった」に限らず「要求位置に映像がなく、音声が続く」ときに音声を先頭にし、映像は次のキーフレームから合流させる（`keyPacketAtOrAfter`）。`actual` の TSDoc と changelog を更新。「a seek to a position with no video before the video starts…」（`createH264Mp4` に `videoStartSeconds` を追加） |
| 18 回目（類似の先回り） | 映像の途中の空白区間（カメラを止めて再開した録画）へのシーク | 意図した挙動として文書化 | MP4 では空白の直前のフレームが次のフレームまで続く（その間も映像がある）ので、キーフレームの規則で正しい。fixture の TSDoc に、途中の空白は表現できないことを書いた |
| 19 回目 P2 | 映像の終端を音声パケットがまたぐ録画で、シークが返した `actual` から `play()` / 再生中のシークが探し直し、古い映像キーフレームへ戻って終わった映像も送る | 対応済み | `locate` の結果（`SegmentPlan`）を `launch(position, plan)` へそのまま渡し、報告した位置を探し直さない。一時停止中のシークは計画を位置と一緒に持ち、次の `play()` で使う。一時停止中と再生中の両方で `actual`・再生位置・送出内容を確かめる回帰テストを追加（`createH264Mp4` で映像 1.0667 秒・音声 3 秒） |
| 19 回目（類似の先回り） | 返った `actual` へもう一度 `seek()` すると、別のキーフレームに戻る（探索の規則そのものが冪等でない） | 対応済み | 「映像がない」を、要求位置を覆う音声パケットの終端までに映像が終わっているか（またはまだ始まっていないか）で判定し、同じ音声パケットに対しては同じ結果になるようにした。MP4（またぐ録画・映像が遅れて始まる録画）と WebM（映像が短い・音声が短い・音声が遅れて始まる）の 5 種類 × 8 位置で `seek(actual)` が同じ `actual` を返すテストを追加。`actual` の TSDoc と changelog を更新 |
| 20 回目 P2 | 最後の映像フレームの表示中の位置を「映像終了後」と誤判定し、音声から始めて映像を送らない | 対応済み | 「映像がない」を「最初の映像パケットより前」か「最後の映像パケットの終端以降」に限った（最後のフレームの表示中はキーフレームの規則）。映像終了後は、映像の終端以降に始まる最初の音声パケットから始める（終端をまたぐ音声パケットの途中なら次のパケット。`actual` が映像の中に入らないので、`seek(actual)` も同じ結果になる）。duration のない最後のパケット（WebM）の終端は直前の間隔から見積もる。MP4（最後のフレームに長さあり）と WebM（長さなし）で最後のフレームの途中へのシークが映像を送るテスト、終端をまたぐ音声パケットのテスト（`actual` 1.08 秒、映像なし）、冪等性テストに 0.97 秒を追加 |
| 21 回目 P2（上限到達後） | 映像の終端をまたぐ音声パケットが音声の最後のパケットだと、次のパケットがないのでキーフレームの規則へ戻り、終わった映像を 0 秒から送る | 対応済み（再レビュー未実施） | 次のパケットがないときは、その最後の音声パケットから始める（再生は `seek` が求めた計画をそのまま使うので、映像は送らない）。この場合だけ `seek(actual)` は同じ `actual` を返さない（`actual` が映像の最後のフレームの中に入るため）ことを TSDoc と changelog に明記。「the last audio packet straddles the end of the video…」を追加。レビュー上限（5/5）に達したため、この修正はレビューを受けていない |

| PBT 化で発見 | 明示 `timestampStep` の切り替え直後に、新ソースの最初の書き込みが送信前に落ちる（送信しない方向、pacing、estimator の差し替え）と、最初に**送った**パケットが切り替え位置に置かれ、落ちた分だけ RTP が書き手の時計より遅れる（12 回目の修正は次の切り替えの基準だけを直していた。そのテストの期待値はこの遅れを含んでいた） | 対応済み | 最初に送るパケットの書き換えを、切り替え後に最初に**書き込んだ**パケットが `from + step` になる位置で行う（`WrittenRtpTimeline.rewriteFor`）。`tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts`（書き込み・切り替え・抑止・DTLS 保留の任意の手順で、送った全パケットが書き手の時計どおり。修正前は 20 seed 中 13 が失敗）。`rtpSender.test.ts` の該当テストの期待値を `+1920` に直した |
## 7. 受け入れテスト

`packages/webrtc/tests/remoteMediaPlayer/acceptance.test.ts`（3 件、約 2.6 秒、10 回連続で成功）。実部品: werift の `MediaRecorder` で録った WebM、loopback の werift `RTCPeerConnection` 2 つと DataChannel。タイミングの制御は、2.6 の件で切り替えの瞬間に abort する `interruptAtNextSwitch` だけ。

| 件 | Before → After |
| --- | --- |
| 1章・2.1・2.2 | 3 秒から再生中に、相手が DataChannel で 1.5 秒へのシークを指示する → 返答は `actual: 1`（直前のキーフレーム）と総再生時間。相手には 1 秒のキーフレームから届き、seq は 1 ずつ続き、RTP timestamp は戻らない |
| (no abort) 2.3 | 録画 A を送っている `getUserMedia` のトラックで `replaceSource(B)` → 同じトラックのまま、相手には B の最初のキーフレームから届く。seq は続き、timestamp は戻らない |
| (abort at the switch) 2.6 | 同じ差し替えで、切り替えの瞬間に signal を abort する → resolve し（確定後の abort は無視）、B が届き続ける（無音にならない） |

検出力（`src/nonstandard/userMedia/playbackEngine.ts` を 1 か所ずつ書き換えて実行し、元に戻した）:

| 壊した箇所 | 落ちた件 |
| --- | --- |
| キーフレーム検索をやめ、指定位置のパケットから始める | 1章・2.1・2.2 |
| 境界の `notifySourceChanged` を呼ばない（RTP を付け替えない） | 1章・2.1・2.2、(no abort) 2.3、(abort at the switch) 2.6 |
| 差し替えの確定で新しいソースの再生を始めない | (no abort) 2.3、(abort at the switch) 2.6 |
| 確定の前に旧 run を halt してから検査する（2.6 以前の形） | (abort at the switch) 2.6 |

修正前のリビジョンでの実行はしていない。受け入れテストが使う `interruptAtNextSwitch` などの準備処理が、修正前のリビジョンには存在しないため。そのかわり、上の書き換えで目的を支える仕組みごとに検出力を確かめた。

### 7.1 property テスト（PBT 化）

このタスクで追加したテストのうち、seed で決定的に再現できるものを property テストにした（`tests/pbt/<name>/`、`tests/pbt/suites.ts` に登録）。元の具体例は各ファイルの fixed cases に残した。

| suite | 主張 | 元のテスト |
| --- | --- | --- |
| `writtenTimeline` | 任意の書き込み・切り替え・抑止・DTLS 保留の手順で、送った全パケットの timestamp が書き手の時計どおりに進み、seq は同じソース内では入力どおり、切り替えで 1 進む | `tests/media/writtenTimeline.test.ts`（fixed cases へ移動） |
| `wallclockTimestampStep` | step は `[1, 2^31 - 1]`、持ち越しがなければ実時間どおり、合計は実時間 + 持ち越し分 | `tests/nonstandard/wallclockTimestampStep.test.ts`（fixed cases へ移動） |
| `notifySourceChanged` | 範囲内の整数だけを受け付け、同じ step を `onSourceChanged` に渡す | `tests/media/notifySourceChanged.test.ts`（fixed cases へ移動） |
| `remotePlayerSeek` | 任意の形のファイル（トラックの長さ・開始のずれ、キーフレーム間隔）と位置で、`actual` が範囲内・規則どおりで、`seek(actual)` が同じ値を返す | `remoteMediaPlayer.test.ts` の「seeking to a reported actual again …」（fixed cases へ移動） |

実時間・PeerConnection を使う再生のテスト（`remoteMediaPlayer.test.ts` の再生系、`polyfillMp4WebmReplaceSource.test.ts`、行列テスト）は seed で決定的に再現できないので、例のテストのまま残した（行列テストは割り込み × 割り込み点の全組み合わせで、既に網羅的）。
