---
ide:
  viewer: review-document
  version: 1
  title: "未交渉 payload type の RTP を解決済み track へ渡す"
  dock: right
  baseCommit: ca1ff55359f47fe18a89e5d8eb0b82edf547bfe6
---
# 未交渉 payload type の RTP を解決済み track へ渡す

## 概要

未交渉の payload type（PT）の RTP パケットは、受信側がすでに track を解決していても `handleRTP` が破棄していました。生の RTP を転送する用途では、PT が SDP にない、または途中で変わる場合にメディアが失われます。

初回コミット c18ef4053 は、破棄の直前で `track.onReceiveRtp` に clone を渡す 1 行でした。最終コミット ca1ff5535 はこれを **オプトイン設定 `deliverUnknownPayloadRtp`（既定 `false`）** に作り直しました。有効にすると、パケットは `{ type: "unknownPayload" }` として配送されます。SSRC 経路と RID 経路の両方で動きます。

> 注意: チケット本文は「無条件で配送する」と読めます。最終実装は既定を従来どおり破棄にしており、チケットとは差があります。意図した変更か確認してください。

## 修正前後の流れ

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<div style="flex:1;min-width:280px;border:1px solid #c0392b;border-radius:8px;padding:12px">
<b style="color:#c0392b">Before</b><br/>
RTP (PT=120, 未交渉)<br/>↓<br/><code>handleRTP</code><br/>↓ <code>codecs[120]</code> が undefined<br/>
<span style="color:#c0392b"><b>return（破棄。track が解決済みでも届かない）</b></span>
</div>
<div style="flex:1;min-width:280px;border:1px solid #27ae60;border-radius:8px;padding:12px">
<b style="color:#27ae60">After</b><br/>
RTP (PT=120, 未交渉)<br/>↓<br/><code>handleRTP</code> / <code>handleRtpByRid</code><br/>↓ <code>codecs[120]</code> が undefined<br/>
<span style="color:#27ae60"><b><code>deliverUnknownPayload</code>: 設定 ON・track あり・padding でない場合のみ<br/>→ <code>emitReceiveRtp(..., unknownPayload)</code> → <code>onReceiveRtp</code></b></span><br/>その後 return（統計・NACK・TWCC の経路には入らない）
</div>
</div>

図の下の要点: 配送は生パケットのままで、受信統計、NACK、unmute、`track.header` 更新には関与しません。

## 主要変更

- 初回修正の 1 行: [packages/webrtc/src/media/rtpReceiver.ts:1660](review-diff:packages/webrtc/src/media/rtpReceiver.ts:commit:c18ef4053) に clone 配送を追加しました（のちに置き換え済み）。
- 共通ヘルパ: [packages/webrtc/src/media/rtpReceiver.ts:1601](review-file:packages/webrtc/src/media/rtpReceiver.ts:1601) の `deliverUnknownPayload` は、設定が `true` で、track があり、padding-only でないときだけ `emitReceiveRtp` を呼びます。差分は [rtpReceiver.ts](review-diff:packages/webrtc/src/media/rtpReceiver.ts:commit:ca1ff5535) です。
- 呼び出し元は 2 か所です。SSRC 経路は [rtpReceiver.ts:1659](review-file:packages/webrtc/src/media/rtpReceiver.ts:1659)、RID 経路は [rtpReceiver.ts:1220](review-file:packages/webrtc/src/media/rtpReceiver.ts:1220) です。RID 経路では従来どおり `rejectedSsrcs` に積み、経路は学習しません。
- 設定の追加: [packages/webrtc/src/api/peerConfig.ts:346](review-file:packages/webrtc/src/api/peerConfig.ts:346) で `deliverUnknownPayloadRtp` を追加し、既定値は `false` です。
- 型の追加: [packages/webrtc/src/media/track.ts:69](review-file:packages/webrtc/src/media/track.ts:69) に `RtpReceivePacketType.unknownPayload` を追加しました。[track.ts:277](review-file:packages/webrtc/src/media/track.ts:277) の購読では、この型のとき `track.header` を更新せずに戻ります。
- テスト: [packages/webrtc/tests/media/unknownPayloadRtp.test.ts](review-file:packages/webrtc/tests/media/unknownPayloadRtp.test.ts:1) が 6 件で、既定の破棄、オプトイン配送、padding-only の除外、`filterProbePaddingOnReceiveRtp` との併用、RID 経路を確認します。
- 文書: `changelog.md`、`packages/webrtc/README.md`、`doc/` を更新しました。

## 判断理由

- 無条件配送にしなかった理由: 既存利用者の `onReceiveRtp` に、デコード不能な未交渉 PT のパケットが突然届くのを避けるためと読み取れます。コミットメッセージに理由の記載はなく、これは差分からの推測です。
- 配送を `emitReceiveRtp` 経由にした理由: `filterProbePaddingOnReceiveRtp` を他のパケットと同じに適用するためです。
- clone を使わず原本のまま渡す形に変わった点: 未交渉 PT のパケットは以降の統計・TWCC の経路に入らないので、原本のまま渡しています。

## レビュアーが確認すべき点・リスク

1. **チケットとの差**: 既定が無条件配送ではなくオプトインです。要件として許容されるか確認してください。
2. **公開 API の追加**: `PeerConfig.deliverUnknownPayloadRtp` と `RtpReceivePacketType.unknownPayload` が増えます。`doc/` の生成物も更新されています。
3. `onReceiveRtp` の購読者が `info.type` を網羅 switch している場合、新しい型の値に出会います。
4. `packages/webrtc/README.md` の追記に、半角スペースが 2 つ続く箇所があります（軽微）。
5. RID 経路では未交渉 PT のパケットは配送されますが、SSRC 経路や track の学習には使われません。

## 検証結果

- 実施: `cd packages/webrtc && npx vitest run tests/media/unknownPayloadRtp.test.ts` が 6 件すべて成功しました。
- 未実施: `npm run type`、`npm run test:small`、`npm run doc:check`、`npm run test:types --workspace import-test` は、この文書の作成作業では実行していません。公開型を変更しているため、最終確認として推奨します。
