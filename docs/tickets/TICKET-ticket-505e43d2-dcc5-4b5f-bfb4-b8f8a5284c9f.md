# [WebRTC Stats] media-sourceの識別子を送信トラックのライフサイクルに合わせる

調査時の revision: `1f665bb1c`(Node.js v24.18.0)。行番号はこの revision のもの。パスは特記がなければ `packages/webrtc/` からの相対。

## 1. 目的と背景

### 目的

- アプリに見える `MediaStreamTrack.id` と、SDP の msid・送信 RTP 統計に使う `RTCRtpSender.trackId` を分離する。
- `media-source` 統計を「PeerConnection 内で、トラックが 1 つ以上の sender に attach されている期間」に対応させる。

### 背景

下流の [react-x11-components #3745](https://github.com/sidorares/react-x11-components/pull/3745) は、ページのトラック ID から media-source 統計を引けない問題を realm 内の ID マッピングで回避している。マッピング自体は下流固有だが、原因の一部は werift 本体にある(PR の中身は今回未確認。元のチケットの記述による)。

### 原因(コードで確認)

- `src/media/rtpSender.ts:789` `registerTrack()` が `track.id = this.trackId` で ID を上書きする。`addTrack` / `addTransceiver(track)` / `replaceTrack` はすべてここを通る。
- `src/media/sender/senderStats.ts:217, 294-300` が media-source の統計 ID を `sender.trackId` から作る。ID が sender に固定され、トラックや attach 期間を表さない。

### 現行 HEAD での再現結果(ローカル実行で確認)

| 操作 | 実際の結果 |
| --- | --- |
| `addTrack(a)`(id: `original`) | `a.id` が `sender.trackId` に変わる |
| `replaceTrack(b)` | `b.id` も同じ値になり、media-source の `id` / `trackIdentifier` は変わらない |
| `replaceTrack(null)` → `replaceTrack(b)` | media-source は一度消え、同じ統計 ID で復活する |
| `b` を別 PC に `addTrack` | `b.id` が再度変わり、元の PC の `trackIdentifier` も変わる(統計 ID は不変) |
| 同じ PC で `addTransceiver(c)` を 2 回 | 1 つのトラックに media-source が 2 件でき、`c.id` は後の sender の `trackId` になる |
| 受信トラックを別 PC に `addTrack`(中継) | 受信側 PC の `inbound-rtp` の `id` と `trackIdentifier` が途中で変わる |

最後の行は元のチケットにない影響。`src/media/rtpReceiver.ts:1011-1017, 1052, 1086` が `track.id` から統計 ID を作るため、上書きをやめれば同時に直る。

### 仕様の根拠(W3C / RFC の本文で確認)

- mediacapture-streams §4.3.3: `readonly attribute DOMString id`。生成時に決まる。
- webrtc-stats §8.11:
  - `trackIdentifier` は `MediaStreamTrack` の `id` 属性の値。
  - オブジェクトはトラックがいずれかの sender に attach されたときに作られ、複数 sender に attach されうる。
  - 同じ PC のどの sender にも attach されなくなると終わる。再 attach では新しいオブジェクトになり、カウンターはリセットされる。
- webrtc-stats §4.3: 削除されたオブジェクトの統計 ID は再利用しない。§8.11 と合わせると、再 attach 後は新しい ID が必要になる(この結論は 2 つの節からの推論)。
- webrtc-stats §8.1: RTP 統計の寿命は SSRC に結び付く。`replaceTrack` で変える根拠は見当たらなかった。
- RFC 9429 §5.2.2: `a=msid` は、トラックや direction が変わっても後続 offer で同じでなければならない。

## 2. 実装する変更

1. **トラック ID の上書きをやめる。** `registerTrack()` の `track.id = this.trackId` を削除する。
2. **PC 単位の media-source 管理を追加する。** attach 中のトラックごとに統計 ID を 1 つ持つ。
   - 同じ PC の複数 sender が同じトラックを持つ間は共有する。
   - 最後の sender から外れたら破棄し、再 attach では新しい ID を発行する。
   - 別の PC とは共有しない。
3. **media-source 統計を新しい情報から作る。** `id` は 2 の統計 ID、`trackIdentifier` は `track.id`。
4. **`outbound-rtp.mediaSourceId` が現在の media-source を指す。** トラックがなければ `undefined`(現行どおり)。
5. **ドキュメントを更新する。** 対象は §3 の表。

変えないもの:

- `sender.trackId` の値、`a=msid:<streamId> <sender.trackId>`(`src/media/rtpTransceiver.ts:403-407`)、SSRC、RTP の seq / timestamp の連続性
- `outbound-rtp` / `remote-inbound-rtp` / `codec` の統計 ID とカウンター
- router が受信トラックに `sender.trackId` を付ける処理(`src/media/router.ts:593, 693`)

対象外:

- 音声エネルギーなど media-source のカウンター実装。追加するときは、今回の media-source エントリに寿命を合わせる。
- `getStats(track)` で複数の sender / receiver が該当した場合の `InvalidAccessError`(webrtc-pc §8.2)。現行は該当する全 sender の統計を返すので、それを維持する。
- stop 済み transceiver の `outbound-rtp` を統計から消すこと。
- `MediaStreamTrack.id` の型を `readonly` にすること。公開型の変更になる。

## 3. 実装アプローチ

### 推奨設計: 「現在 attach 中のトラック集合」に合わせて同期する

新規ファイル案 `src/media/sender/mediaSourceRegistry.ts`(名前は仮):

```ts
/** media-source stats objects of one RTCPeerConnection, one per attached track. */
export class MediaSourceRegistry {
  private readonly statsIds = new Map<MediaStreamTrack, string>();
  constructor(private readonly attachedTracks: () => Iterable<MediaStreamTrack>) {}
  /** Drop the sources no sender has any more, then create the new ones. */
  sync(): void;
  statsIdOf(track: MediaStreamTrack): string | undefined;
}
```

上は形を示すスケッチ。parameter properties は `erasableSyntaxOnly` で禁止なので、実装では通常の field にする。

- 統計 ID は `generateStatsId("media-source", randomUUID())` とし、`track.id` や `sender.trackId` から作らない。
- キーは `track.id` ではなく **トラックのオブジェクト**にする。`id` はコンストラクタで任意に指定でき、simulcast の受信トラックは RID ごとに別オブジェクトでも同じ `id` を持つ(`router.ts:693`)ため、`id` では別トラックが混ざる。
- 参照カウントではなく集合との同期にする理由: transceiver が一覧から外れる場合やロールバックで戻る場合も、同じ処理で正しくなる。
- `getStats()` 時だけの遅延判定では不十分。統計を取らずに detach → reattach した場合を検出できないため、**変更のたびに同期で `sync()` を呼ぶ**。

### 変更箇所

| ファイル | 変更 |
| --- | --- |
| `src/media/rtpSender.ts` | `registerTrack`(780)から ID 上書きを削除。`this.track` を変える 3 か所(806 `registerTrack`、885 `detachTrack`、909 `stop`)の直後に `sync()`。`collectStats`(1842)で media-source の統計 ID と `track.id` を渡す |
| 同 `RTCRtpSenderOptions` | registry を受け取る `@internal` オプションを追加。省略時は自分の `track` だけを見る registry を sender が持つ(単体の `new RTCRtpSender(track)` を使う既存テストと利用者のため) |
| `src/transceiverManager.ts` | `this.transceivers` の `sender.track` を列挙する registry を 1 つ持ち、`addTransceiver`(646)で sender に渡す |
| 同 | 一覧の変更後に `sync()`: `pushTransceiver`、`replaceTransceiver`、`restoreTransceiverOrder`、`removeRemoteTransceiver` |
| `src/media/sender/senderStats.ts` | `SenderStatsContext.trackIdentifier` を `mediaSource?: { statsId: string; trackIdentifier: string }` に置き換え、`senderStatsIds()` から `mediaSource` を削除 |

### 実装時の要点

- `addTransceiver(track)` では、sender のコンストラクタが `registerTrack` を呼ぶ時点で transceiver はまだ一覧にない。エントリは `pushTransceiver` / `replaceTransceiver` の `sync()` で作られる。registry の field は sender 生成より先に初期化する。
- `associateMLine`(572)は一度 `splice` してから `takeOverMLine` する。途中で `sync()` すると、attach 中なのに ID が変わる。最後の `replaceTransceiver` でだけ同期する。
- 同じトラックへの `replaceTrack(track)` では ID を維持する。`this.track` の差し替え後に 1 回だけ同期すれば満たせる。
- 共有中は各 sender が同じ ID の media-source を出すが、`buildStatsReport`(`src/media/stats.ts`)が ID で 1 件にまとめる。`transceiverManager.collectStats()` は同期処理なので、1 つの report 内で参照は食い違わない。

### 状態ごとの期待動作

| 状況 | media-source |
| --- | --- |
| `s1: a→b`(`a` は `s2` にも attach) | `a` の ID を維持し、`b` は新規 |
| `s1` から外した後に `s2` へ attach(間に attach 先なし) | 新しい ID |
| `track.stop()` のみ | 維持(sender に attach されたまま) |
| `transceiver.stop()` | 一覧にある間は維持(`sender.track` を残す現行動作に合わせる) |
| stop 済み transceiver の m-line を別の transceiver が引き継ぐ | 他に attach 先がなければ終了 |
| `pc.close()` | `sender.track` が `null` になった分は終了。先に stop 済みの sender は `track` が残り、統計にも残る(現行と同じ) |

`transceiver.stop()` 後の扱いは仕様から一意に読み取れなかったため、現行動作の維持を選んだ。

### ドキュメント

| 対象 | 内容 |
| --- | --- |
| `src/media/track.ts` の `id`、`src/media/rtpSender.ts` の `trackId` の TSDoc | それぞれの役割と、attach しても `id` が変わらないこと |
| `changelog.md` の `## Unreleased` → Behavior changes | 下記の互換性の影響と移行方法 |
| `doc/`、`packages/webrtc/doc` | `npm run doc` で再生成(手で編集しない) |

`examples/untested/getStats/demo.ts` は `trackIdentifier` を表示するだけで、変更は不要の見込み。

## 4. 制約と注意点

- **互換性の影響:** attach 後の `track.id` が msid のトラック ID と一致することに頼るアプリは動作が変わる。送信側で msid のトラック ID が必要なら `sender.trackId` を使う。リポジトリ内の `src`、`e2e`、`examples`、`integration` を検索した範囲では、この依存は見つからなかった。外部の利用者については未確認。
- **`trackIdentifier` は一意とは限らない。** 同じ `id` の別トラックを attach すると同じ値が並ぶ。区別には media-source の `id` を使う。
- **状態の置き場所:** モジュールスコープの `Map` やカウンターは禁止(ルート `AGENTS.md`、`tests/moduleState.test.ts`)。registry は `TransceiverManager` の field にする。
- **公開型:** registry は `src/index.ts` から export しない。`@internal` 型が公開宣言に残らないことを `test:types` で確かめる。
- **ネゴシエーション:** registry はスナップショットに含めない。ロールバックは `sender.track` を戻さず、`restoreTransceiverOrder` 後の `sync()` で整合する。
- **既存テストへの影響候補:** `tests/pbt/scenario/scenarios.ts:222` は `sender.track?.id` を状態の比較に使う。これまで常に `sender.trackId` だった値が実際のトラック ID になる。失敗した場合は、期待値を変える前に原因を確かめる。
- **Sans-I/O:** 新規ファイルは条件を満たせば `// werift:sans-io` の対象になる(ルート `AGENTS.md` Do 14)。満たすかどうかは未確認。付ける場合は facade の追加と `npm run sans-io:scriptc` が必要。

## 5. 完了条件

### 追加するテスト

Arrange / Act / Assert で書き、Act / Assert には日本語コメントを付ける。統計は `tests/integrate/getStats.test.ts`、sender 単体は `tests/media/rtpSender.test.ts` を基本とする。

- [ ] `addTrack` / `addTransceiver` / `replaceTrack` の後も、明示した `track.id` が変わらない
- [ ] `trackIdentifier === track.id` で、`outbound-rtp.mediaSourceId` が同じ report 内の media-source を指す
- [ ] `replaceTrack(b)` で media-source の `id` と `trackIdentifier` が変わり、`outbound-rtp` の `id`、`ssrc`、カウンターは継続する
- [ ] `replaceTrack(null)` と `removeTrack` で media-source と `mediaSourceId` が消える
- [ ] detach → reattach で新しい ID になる(間に `getStats()` を**呼ばない**場合も含む)
- [ ] 同じトラックへの `replaceTrack` では ID が変わらない
- [ ] 同じ PC の 2 sender で media-source が 1 件になり、両方の `mediaSourceId` が一致する。片方を外しても ID は維持され、両方外すと消える
- [ ] 同じ `id` を持つ別オブジェクトのトラック 2 つは、media-source が 2 件になる
- [ ] 別 PC に同じトラックを追加しても、元の PC の media-source が変わらず、統計 ID は PC 間で異なる
- [ ] 受信トラックを別 PC に転送しても、受信側の `inbound-rtp` の `id` と `trackIdentifier` が変わらない
- [ ] `replaceTrack` の前後で、offer の `a=msid` が `sender.trackId` のまま変わらない
- [ ] stop 済み transceiver の m-line を引き継いだ場合と、そのロールバック後に、§3 の表どおりになる
- [ ] `sender.getStats()` と `pc.getStats(track)` でも参照先の media-source が含まれる

### 検証コマンド

| 確認 | コマンド | 場所 |
| --- | --- | --- |
| 型 | `npm run type` | ルート |
| パッケージのテスト(ネゴシエーション、RTP 連続性を含む) | `npm test` | `packages/webrtc` |
| 全パッケージの小テスト | `npm run test:small` | ルート |
| 深いプロパティ検索 | `npm run pbt:deep -- --baseline <develop worktree>` と `npm run pbt:deep -- --suite sender,receiver` | `packages/webrtc` |
| 生成ドキュメント | `npm run doc` の後に `npm run doc:check` | ルート |
| 公開型 | `npm run build` の後に `npm run test:types --workspace import-test` | `packages/webrtc` の後にルート |
| WPT の回帰 | `npm run wpt`(事前に submodule を初期化) | ルート |

- [ ] 上記がすべて成功する。develop でも失敗するものは、develop での結果を添えて区別する
- [ ] §1 の再現操作がすべて期待どおりになる
- [ ] `changelog.md` と生成ドキュメントが更新されている

調査時点では、変更前のコードで `getStats`、`rtpSender`、`trackDomCompat`、`moduleState`、`monkeyPatch`、`sourceTestLinks` の 6 テストファイル(173 件)が成功することだけを確認した。WPT、E2E、`pbt:deep` は実行していない。

下流の全 WPT が成功することは、このチケットの完了条件に含めない。
