---
ide:
  viewer: review-document
  version: 1
  title: "NACK 再送履歴の上限付き設定（RTCRtpSender）"
  dock: right
  baseCommit: bac2b6ddd3c50891930b98d83b8493d5683ad302
---
# NACK 再送履歴を上限付きで設定可能にする（RTCRtpSender）

## 1. 概要

`RTCRtpSender` の NACK 再送履歴が 128 パケット固定で、1080p60 では 200 ms 未満の分しか持てませんでした。`retransmissionHistory: { durationMs, maxPackets, maxBytes, minRetransmitIntervalMs }` を `PeerConfig` と `RTCRtpSenderOptions` に追加し、時間・パケット数・バイト数の上限つきで履歴を延ばせるようにしました。未指定のときは従来どおり直近 128 パケットで、挙動は変わりません。

履歴は sequence 剰余のスロット配列から、sequence 番号をキーにした `Map` と送信順の双方向リストに置き換えました。再送は既存の RTX / pacing / TWCC 経路をそのまま通ります。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[acceptance.test.ts](review-file:packages/webrtc/tests/media/retransmissionHistory/acceptance.test.ts)（準備処理は [retransmissionHistoryTestUtils.ts](review-file:packages/webrtc/tests/media/retransmissionHistoryTestUtils.ts) の `connectVideoRelay`）。werift 同士を実際の ICE / DTLS / SRTP でつなぎ、受信側の NACK もそのまま使います。差し込むのは経路上の損失（パケット 100〜109）と NACK の遅延（400 パケット後に届く）だけです。

| テスト | 確認すること |
| --- | --- |
| `(durationMs: 2000)` | バーストの NACK が 400 パケット後に届いても、10 個すべてが再送として受信側の track に届く。履歴は上限内 |
| `(未指定 (既定 128 パケット))` | 同じ条件で、従来どおり履歴のミスになり何も届かない（後方互換） |

- 実行: `cd packages/webrtc && npx vitest run tests/media/retransmissionHistory/acceptance.test.ts`（約 0.7 秒、10 回連続で成功）
- 壊して確かめた箇所（どれも 1 件が落ちる）: `PeerConfig` から sender への配線、`durationMs` の解釈、NACK 時の履歴参照、時間による破棄、既定の 128。

## 2. 修正前の問題と修正後の仕組み

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font:13px/1.5 sans-serif">
<svg viewBox="0 0 360 250" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Before">
<rect x="0" y="0" width="360" height="250" rx="8" fill="none" stroke="#888"/>
<text x="12" y="22" font-size="14" font-weight="bold" fill="#c0392b">Before: 固定 128 スロット</text>
<rect x="20" y="40" width="320" height="34" rx="4" fill="none" stroke="#888"/>
<text x="30" y="62" font-size="12" fill="currentColor">sendRtpInternal → rtpCache[seq % 128] = rtp</text>
<rect x="20" y="96" width="320" height="34" rx="4" fill="none" stroke="#c0392b" stroke-width="2"/>
<text x="30" y="118" font-size="12" fill="#c0392b">128 パケット後に同じスロットを上書き</text>
<rect x="20" y="152" width="320" height="34" rx="4" fill="none" stroke="#c0392b" stroke-width="2"/>
<text x="30" y="174" font-size="12" fill="#c0392b">遅れた NACK → seq 不一致で破棄</text>
<rect x="20" y="206" width="320" height="30" rx="4" fill="none" stroke="#c0392b"/>
<text x="30" y="226" font-size="12" fill="#c0392b">キーフレームまで映像が止まる</text>
</svg>
<svg viewBox="0 0 360 250" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="After">
<rect x="0" y="0" width="360" height="250" rx="8" fill="none" stroke="#888"/>
<text x="12" y="22" font-size="14" font-weight="bold" fill="#1e8449">After: 上限付き履歴</text>
<rect x="20" y="40" width="320" height="34" rx="4" fill="none" stroke="#888"/>
<text x="30" y="62" font-size="12" fill="currentColor">sendRtpInternal → history.put(seq, packet)</text>
<rect x="20" y="96" width="320" height="34" rx="4" fill="none" stroke="#1e8449" stroke-width="2"/>
<text x="30" y="118" font-size="12" fill="#1e8449">age / count / bytes の順で古い側から evict</text>
<rect x="20" y="152" width="320" height="34" rx="4" fill="none" stroke="#1e8449" stroke-width="2"/>
<text x="30" y="174" font-size="12" fill="#1e8449">retransmit() → getForRetransmission(seq)</text>
<rect x="20" y="206" width="320" height="30" rx="4" fill="none" stroke="#1e8449"/>
<text x="30" y="226" font-size="12" fill="#1e8449">保持期間内なら RTX / pacing 経由で復旧</text>
</svg>
</div>

左が修正前、右が修正後です。赤は問題の経路、緑は変更した経路を示します。同じ「遅れて届いた NACK」を起点にしています。

## 3. 主要変更

### 3.1 履歴本体（新規）

[packages/webrtc/src/media/sender/retransmissionHistory.ts:127](review-file:packages/webrtc/src/media/sender/retransmissionHistory.ts:127) が `RetransmissionHistory` です。変更の中心はこのファイルです（[差分](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:127)）。

- 既定は従来どおり 128 パケットで、時間・バイトの上限はありません。`durationMs` だけを指定すると 4096 パケット / 8 MiB が既定になります。`maxPackets` は 1〜32768 に丸めます。NaN・負数・0 は既定値に戻します。
- 同じ seq を再登録すると古いエントリを置き換えます。この場合は evict として数えません。
- `minRetransmitIntervalMs` は、保留中の再送と、実際に書き込んだ時刻からの間隔を見て、繰り返しの NACK を抑制します。
- RED の場合は、RED 化後のパケットと RED 化前のパケットを両方保持します。RTX は primary codec に紐づくため、RED 化前を送ります。

### 3.2 `RTCRtpSender`

- [retransmit()](review-diff:packages/webrtc/src/media/rtpSender.ts:1340): NACK 処理を履歴参照に置き換えました。RTX 無しの場合は `clone()` を送ります。以前はキャッシュのパケット自体を送っており、再送のたびに TWCC / abs-send-time の拡張が上書きされていました。
- [history.put](review-diff:packages/webrtc/src/media/rtpSender.ts:1227): 実際に wire へ出たパケットを登録します。pacing 待ち中に送信フォーマットが変わっていた場合は登録しません。
- [refreshSendFormat()](review-diff:packages/webrtc/src/media/rtpSender.ts:510): 送信 codec、primary codec、RED、拡張 ID が変わるネゴシエーションで履歴を空にし、待機中の再送も `sendFormatEpoch` で破棄します。
- ソース切替（`replaceTrack`、`onSourceChanged`、detach）と `stop()` でも履歴を空にします。
- `getRetransmissionHistoryStats()` で hits / misses / suppressed / 各 evict 件数を返します。

### 3.3 設定の配線

[packages/webrtc/src/api/peerConfig.ts:715](review-diff:packages/webrtc/src/api/peerConfig.ts:715) で、既存の `pendingRtp` と同じ形に配線しました。呼び出し側のオブジェクトはコピーして保持します。`TransceiverManager.addTransceiver` から sender に渡します（[transceiverManager.ts:554](review-diff:packages/webrtc/src/transceiverManager.ts:554)）。`setConfiguration()` で変えた値は、以降に作られる sender から有効です。

### 3.4 テスト・文書

- [retransmissionHistoryProperty.test.ts](review-file:packages/webrtc/tests/pbt/retransmissionHistory/retransmissionHistoryProperty.test.ts)（生成器は [generator.ts](review-file:packages/webrtc/tests/pbt/retransmissionHistory/generator.ts)）に、履歴の仕様を property test としてまとめました。内容は 4 つです。
  - options: 設定値の解釈。
  - model: 送信順 FIFO の参照モデルとの一致。
  - sustained: N 視聴者の高ビットレート送信。
  - sender: 再交渉・切替・切り離し・RED・padding・繰り返し NACK をまたいで、再送が今の交渉で元に戻ること。
  `tests/pbt/suites.ts` の `retransmissionHistory` に登録しています。
- 個別テスト [retransmissionHistory.test.ts](review-file:packages/webrtc/tests/media/retransmissionHistory.test.ts) には、時間の制御・失敗の注入・GCC の pacing・SRTP のように property にしにくいものだけを残しました。
- [共通ユーティリティ](review-file:packages/webrtc/tests/media/retransmissionHistoryTestUtils.ts) と [leakProbe.ts](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts) も更新しています。
- [changelog.md](review-diff:changelog.md)、[packages/webrtc/README.md](review-diff:packages/webrtc/README.md)、`doc/` を更新しました。

## 4. 判断理由

- **`Map` + 双方向リスト**: `seq % N` のスロット方式は、N を増やしても seq の隙間（上流で欠落した relay）で有効な履歴が減ります。`Map` ならエントリ数がそのまま保持数になり、put も O(1) です。
- **各上限を常に適用**: チケットの「必ず上限を設ける」に従い、`maxPackets` には 32768 の絶対上限を設けました。
- **非公開 `rtpCache` の廃止**: 下流が private 配列を書き換える回避策を使っていました。公開オプションに置き換えています。
- **sender ごとの動的変更 API は見送り**: 構築時オプションと `PeerConfig` で足りると判断しました。必要なら後から追加できます。

## 5. レビュアーが確認すべき点・リスク

- **`rtpCache` の削除**: private だったフィールドが無くなります。これに依存する下流の回避策は動かなくなります（チケットで想定済み）。
- **公開 API の追加**: `PeerConfig.retransmissionHistory`、`RTCRtpSenderOptions.retransmissionHistory`、`getRetransmissionHistoryStats()` と、型 2 つ（`RetransmissionHistoryOptions`、`RetransmissionHistoryStats`）です。
- **RTX 無し再送の挙動変更**: キャッシュ本体ではなく複製を送ります。バグ修正ですが、送出パケットの内容がわずかに変わります。
- **バイト数の数え方**: RED では 2 つの payload を数えます。複数 sender で共有する payload は各 sender で数えるため、N 視聴者分のメモリは概算より小さくなる場合があります。
- **ネゴシエーション時の履歴破棄**: 再ネゴシエーション直後は古い seq の NACK が miss になります。設計上の意図です。
- **既定値**: `durationMs` だけを指定したときの 4096 パケット / 8 MiB は、チケット案にない実装上の選択です。値の妥当性を確認してください。

## 6. 検証結果

- 実施（受け入れテストと property 化の後、HEAD `6dd7ef075` に未コミットの差分を載せた状態）:
  - `cd packages/webrtc && npm test`: 153 ファイル成功、5 スキップ（3537 テスト成功、194 スキップ）。失敗はありません。
  - `npm run type`: 成功。
  - `npm run pbt:deep -- --suite twcc,bwe,sender,receiver,simulcastRtx,retransmissionHistory`: confirmed 0（retransmissionHistory は 1200 件）。
  - `npm run doc`: エラー 0。
- 未実施: `npm run wpt`、ブラウザー E2E、修正前リビジョンでの受け入れテスト（修正前には API がないため型の段階で失敗します）。
