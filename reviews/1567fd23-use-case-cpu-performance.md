---
ide:
  viewer: review-document
  version: 1
  title: "基本ユースケースの CPU コスト削減"
  dock: right
  baseCommit: "b6d19799c35b796b346e3ee0d595d4cd4ae29cf2"
  lineBase:
    ".": "b6d19799c35b796b346e3ee0d595d4cd4ae29cf2"
---
# 基本ユースケースの CPU コスト削減（チケット 1567fd23）

## 概要

RTP の 1 対 1 と SFU 中継の CPU を約 3 割、DataChannel 大量転送の CPU/MB を約 2 割減らした変更です。主な手段は、パケットごとの割り当てと複写の削減、SRTP 受信の二重解析の廃止、SACK の半減です。**libdatachannel との差はまだ 2〜3 倍残っています**（小メッセージの DataChannel だけが同等）。

対象はコミット `b6d19799c`（比較元 `70dafb4ab`）です。ベースブランチは develop ではなく、前段チケット `1bf45505` のブランチです。

| シナリオ | 単位 | 変更前 | 変更後 | 変化 | libdatachannel | 変更後の比 |
| --- | --- | --- | --- | --- | --- | --- |
| rtp | µs/packet | 71.8 | 49.4 | −31.3 % | 25.0 | 2.0 |
| sfu | µs/配送 packet | 69.0 | 49.1 | −28.9 % | 25.6 | 1.9 |
| dc-bulk | CPU ms/MB | 50.7 | 41.1 | −18.9 % | 14.5 | 2.8 |
| dc-small | µs/往復 | 102.4 | 101.8 | −0.6 % | 102.6 | 1.0 |
| connect | ms/接続 | 15.2 | 14.7 | −3.6 % | 5.2 | 2.8 |
| idle | µs/秒/接続 | 1102 | 1077 | −2.3 % | 323 | 3.3 |

数値はチケットに記録された実装時の計測（交互 5 回の中央値、load average 約 45 の共有ホスト）の転記です。この文書の作成時には再計測していません。比だけを参考にしてください。

## 主要変更

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same{stroke:var(--review-muted);fill:none}
.map .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 640 250" width="100%" role="img" aria-label="変更したコンポーネントと章の対応">
<defs><marker id="map-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="10" width="190" height="44" rx="6"/><text x="20" y="28">章① SRTP 受信</text><text x="20" y="45">werift-rtp srtp</text></g>
<g class="box"><rect x="225" y="10" width="190" height="44" rx="6"/><text x="235" y="28">章② RTP 送受信</text><text x="235" y="45">webrtc media / dtls</text></g>
<g class="box"><rect x="440" y="10" width="190" height="44" rx="6"/><text x="450" y="28">章③ SCTP の SACK</text><text x="450" y="45">werift-sctp</text></g>
<g class="box"><rect x="10" y="110" width="190" height="44" rx="6"/><text x="20" y="128">章④ 数値演算</text><text x="20" y="145">werift-common</text></g>
<g class="box"><rect x="225" y="110" width="190" height="44" rx="6"/><text x="235" y="128">章⑤ ICE / STUN</text><text x="235" y="145">ice / ice-server</text></g>
<g class="box"><rect x="440" y="110" width="190" height="44" rx="6"/><text x="450" y="128">章⑥ 計測</text><text x="450" y="145">benchmark/</text></g>
<path class="same" d="M200 32H225" marker-end="url(#map-a)"/>
<path class="same" d="M105 110V54" marker-end="url(#map-a)"/>
<path class="same" d="M160 110L470 54" marker-end="url(#map-a)"/>
<path class="same" d="M535 110V84H320V54" marker-end="url(#map-a)"/>
<text x="10" y="190">矢印は「下の層の変更を使う側へ」。章⑥は各章の効果を測る。</text>
</svg>

### 章① SRTP 受信はヘッダーを 1 回だけ解析し、payload を複写しない

<style>
.rx text{font:12px var(--review-mono);fill:currentColor}
.rx .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.rx .same{stroke:var(--review-muted);fill:none}
.rx .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.rx .added{stroke:var(--review-success);stroke-width:2;fill:none}
.rx [data-review-link]{cursor:pointer}
.rx [data-review-link]:hover rect,.rx [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="rx" viewBox="0 0 640 330" width="100%" role="img" aria-label="SRTP 受信の Before / After">
<defs><marker id="rx-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-srtp.ts:commit:b6d19799c:152" tabindex="0"><rect x="10" y="10" width="250" height="44" rx="6"/><text x="20" y="28">① decryptRtp</text><text x="20" y="45">dtls-srtp.ts:152</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/srtp.ts:commit:b6d19799c:53" tabindex="0"><rect x="10" y="90" width="250" height="44" rx="6"/><text x="20" y="108">② decryptPacket</text><text x="20" y="125">srtp.ts:53</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/context/srtp.ts:commit:b6d19799c:59" tabindex="0"><rect x="10" y="170" width="250" height="44" rx="6"/><text x="20" y="188">③ SrtpContext.openRtp</text><text x="20" y="205">context/srtp.ts:59</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/cipher/gcm.ts:commit:b6d19799c:64" tabindex="0"><rect x="10" y="250" width="250" height="44" rx="6"/><text x="20" y="268">④ cipher.openRtp</text><text x="20" y="285">cipher/gcm.ts:64</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/replay.ts:commit:b6d19799c:43" tabindex="0"><rect x="370" y="250" width="260" height="44" rx="6"/><text x="380" y="268">⑤ SrtpReplayWindow</text><text x="380" y="285">replay.ts:43</text></g>
<g class="box"><rect x="370" y="10" width="260" height="44" rx="6"/><text x="380" y="28">RtpPacket</text><text x="380" y="45">header + payload</text></g>
<g class="box"><rect x="370" y="90" width="260" height="44" rx="6"/><text x="380" y="108">ヘッダー付き複写</text><text x="380" y="125">Buffer.concat / alloc</text></g>
<g class="box"><rect x="370" y="170" width="260" height="44" rx="6"/><text x="380" y="188">再解析</text><text x="380" y="205">RtpPacket.deSerialize</text></g>
<path class="added" d="M135 54V90" marker-end="url(#rx-a)"/>
<path class="same" d="M135 134V170" marker-end="url(#rx-a)"/>
<path class="same" d="M135 214V250" marker-end="url(#rx-a)"/>
<path class="added" d="M260 112H320V32H370" marker-end="url(#rx-a)"/>
<path class="removed" d="M260 272H340V112H370" marker-end="url(#rx-a)"/>
<path class="removed" d="M500 134V170" marker-end="url(#rx-a)"/>
<path class="removed" d="M560 170V54" marker-end="url(#rx-a)"/>
<path class="same" d="M260 192H350V262H370" marker-end="url(#rx-a)"/>
<g transform="translate(10 305)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- ① `decryptRtp` は認証失敗を破棄するだけになり、復号後の `deSerialize` と「malformed」の捕捉がなくなりました。[packages/webrtc/src/transport/dtls-srtp.ts:152](review-diff:packages/webrtc/src/transport/dtls-srtp.ts:commit:b6d19799c:152)
- ② 新しい `decryptPacket()` は、解析済みヘッダーと padding を除いた payload から `RtpPacket` を組み立てます。公開 API の追加です。[packages/rtp/src/srtp/srtp.ts:53](review-diff:packages/rtp/src/srtp/srtp.ts:commit:b6d19799c:53)
- ③ `openRtp` は payload とヘッダーを返します。従来の `decryptRtp` はその結果を連結して返し、戻り値の形は変わりません。[packages/rtp/src/srtp/context/srtp.ts:59](review-diff:packages/rtp/src/srtp/context/srtp.ts:commit:b6d19799c:59)
- ④ 認証と復号は cipher の `openRtp` が行います。GCM の IV は 12 バイトのバッファーを使い回します。[packages/rtp/src/srtp/cipher/gcm.ts:64](review-diff:packages/rtp/src/srtp/cipher/gcm.ts:commit:b6d19799c:64)。CTR 側は [packages/rtp/src/srtp/cipher/ctr.ts:79](review-diff:packages/rtp/src/srtp/cipher/ctr.ts:commit:b6d19799c:79)。padding の検証は復号後の payload を受け取る形になりました。[packages/rtp/src/srtp/packet.ts:75](review-diff:packages/rtp/src/srtp/packet.ts:commit:b6d19799c:75)
- ⑤ replay window は 1024 ビットの `BigInt` から、`index % capacity` のビット表になりました。飛ばした index のビットは先へ進むときに消します。[packages/rtp/src/srtp/replay.ts:43](review-diff:packages/rtp/src/srtp/replay.ts:commit:b6d19799c:43)

確認方法: 旧実装をオラクルにした [packages/rtp/tests/pbt/packetOracle/packetOracleProperty.test.ts:178](review-file:packages/rtp/tests/pbt/packetOracle/packetOracleProperty.test.ts:178)。読み順は ① → ② → ③ → ④ → ⑤ です。

### 章② RTP 送信はパケットごとの async フレームをやめた

<style>
.tx text{font:12px var(--review-mono);fill:currentColor}
.tx .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.tx .same{stroke:var(--review-muted);fill:none}
.tx .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.tx .added{stroke:var(--review-success);stroke-width:2;fill:none}
.tx [data-review-link]{cursor:pointer}
.tx [data-review-link]:hover rect,.tx [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="tx" viewBox="0 0 640 350" width="100%" role="img" aria-label="RTP 送信経路の Before / After">
<defs><marker id="tx-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1161" tabindex="0"><rect x="10" y="10" width="250" height="44" rx="6"/><text x="20" y="28">① sendRtp</text><text x="20" y="45">rtpSender.ts:1161</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1323" tabindex="0"><rect x="10" y="90" width="250" height="44" rx="6"/><text x="20" y="108">② sendRtpInternal</text><text x="20" y="125">rtpSender.ts:1323</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1354" tabindex="0"><rect x="370" y="90" width="260" height="44" rx="6"/><text x="380" y="108">③ beginSend ほか</text><text x="380" y="125">rtpSender.ts:1354</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1576" tabindex="0"><rect x="370" y="170" width="260" height="44" rx="6"/><text x="380" y="188">④ writeOutgoing</text><text x="380" y="205">rtpSender.ts:1576</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:commit:b6d19799c:1638" tabindex="0"><rect x="370" y="250" width="260" height="44" rx="6"/><text x="380" y="268">⑤ sendRtpWithMeta</text><text x="380" y="285">dtls.ts:1638</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1676" tabindex="0"><rect x="10" y="250" width="250" height="44" rx="6"/><text x="20" y="268">⑥ recordWritten</text><text x="20" y="285">rtpSender.ts:1676</text></g>
<g class="box"><rect x="10" y="170" width="250" height="44" rx="6"/><text x="20" y="188">旧: 1 つの async 本体</text><text x="20" y="205">全変数を毎回フレームに確保</text></g>
<path class="same" d="M135 54V90" marker-end="url(#tx-a)"/>
<path class="added" d="M260 112H370" marker-end="url(#tx-a)"/>
<path class="added" d="M500 134V170" marker-end="url(#tx-a)"/>
<path class="added" d="M500 214V250" marker-end="url(#tx-a)"/>
<path class="added" d="M370 272H260" marker-end="url(#tx-a)"/>
<path class="removed" d="M135 134V170" marker-end="url(#tx-a)"/>
<path class="removed" d="M135 214V250" marker-end="url(#tx-a)"/>
<g transform="translate(10 320)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- ① `sendRtp` と受け付け処理は `async` ではなくなりました。同期例外は `Promise.reject` に変え、呼び出し側から見た型は `Promise<void>` のままです。[packages/webrtc/src/media/rtpSender.ts:1161](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1161)、[packages/webrtc/src/media/rtpSender.ts:1174](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1174)
- ② `async` なのは短い調整役の `sendRtpInternal` だけです。待つのは GCC の probe / pacing と書き込みで、待たない段階は呼び出しと同じ周回で進みます。[packages/webrtc/src/media/rtpSender.ts:1323](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1323)
- ③ `beginSend` → `reserveProbe` → `rewriteHeader` → `reservePacingBudget` が `OutgoingRtp` を受け渡します。[packages/webrtc/src/media/rtpSender.ts:1354](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1354)、[packages/webrtc/src/media/rtpSender.ts:1400](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1400)、[packages/webrtc/src/media/rtpSender.ts:1419](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1419)、[packages/webrtc/src/media/rtpSender.ts:1558](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1558)
- ④ `writeOutgoing` は、待った後の再確認（停止、BWE 世代、送信方向、ソース、send format）をしてから採番して書きます。abs-send-time を交渉していなければ `ntpTime()` を呼びません。[packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1576)
- ⑤ `sendRtpWithMeta` も非 `async` です。UDP 送信が即時完了なら同期で統計を更新し、そうでなければ完了後に更新します。失敗は従来どおり size 0 です。[packages/webrtc/src/transport/dtls.ts:1638](review-diff:packages/webrtc/src/transport/dtls.ts:commit:b6d19799c:1638)、[packages/webrtc/src/transport/dtls.ts:1646](review-diff:packages/webrtc/src/transport/dtls.ts:commit:b6d19799c:1646)
- ⑥ 統計と帯域推定への通知は `recordWritten` に分けました。[packages/webrtc/src/media/rtpSender.ts:1676](review-diff:packages/webrtc/src/media/rtpSender.ts:commit:b6d19799c:1676)

ほかに受信側と中継側の割り当てを減らしています。

- track が 1 つなら `deliverRtp` は clone しません。渡した packet は source が引き取ります。[packages/webrtc/src/media/track.ts:146](review-diff:packages/webrtc/src/media/track.ts:commit:b6d19799c:146)
- SSRC の経路が 1 本なら、学習済み SSRC の解放処理を飛ばします。[packages/webrtc/src/media/router.ts:1017](review-diff:packages/webrtc/src/media/router.ts:commit:b6d19799c:1017)
- codec 名の判定は `codec.name` の分割を避けます。[packages/webrtc/src/media/rtpReceiver.ts:1881](review-diff:packages/webrtc/src/media/rtpReceiver.ts:commit:b6d19799c:1881)
- 送信ヘッダー拡張の組み立てと、RTP ヘッダーの直列化を単純化しました。[packages/rtp/src/rtp/sendHeaderExtensions.ts:125](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:commit:b6d19799c:125)、[packages/rtp/src/rtp/rtp.ts:142](review-diff:packages/rtp/src/rtp/rtp.ts:commit:b6d19799c:142)

読み順は ① → ② → ③ → ④ → ⑤ → ⑥ です。

### 章③ SCTP は DATA 2 パケットに 1 回 SACK を返す（ワイヤ上の挙動が変わる）

<style>
.sack text{font:12px var(--review-mono);fill:currentColor}
.sack .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.sack .same{stroke:var(--review-muted);fill:none}
.sack .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.sack .added{stroke:var(--review-success);stroke-width:2;fill:none}
.sack [data-review-link]{cursor:pointer}
.sack [data-review-link]:hover rect,.sack [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="sack" viewBox="0 0 640 340" width="100%" role="img" aria-label="SACK を返すタイミングの Before / After">
<defs><marker id="sack-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:1442" tabindex="0"><rect x="10" y="10" width="260" height="44" rx="6"/><text x="20" y="28">① receiveDataChunk</text><text x="20" y="45">sctp.ts:1442</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:767" tabindex="0"><rect x="10" y="90" width="260" height="44" rx="6"/><text x="20" y="108">② scheduleSackAfterReceive</text><text x="20" y="125">sctp.ts:767</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:789" tabindex="0"><rect x="10" y="190" width="260" height="44" rx="6"/><text x="20" y="208">③ scheduleSack</text><text x="20" y="225">sctp.ts:789</text></g>
<g class="box"><rect x="380" y="90" width="250" height="44" rx="6"/><text x="390" y="108">sendSack（即時）</text><text x="390" y="125">相手へ SACK</text></g>
<g class="box"><rect x="380" y="190" width="250" height="44" rx="6"/><text x="390" y="208">setImmediate</text><text x="390" y="225">周回の終わりに SACK</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:1623" tabindex="0"><rect x="380" y="260" width="250" height="44" rx="6"/><text x="390" y="278">④ 送信側の cwnd 増加</text><text x="390" y="295">sctp.ts:1623</text></g>
<path class="same" d="M140 54V90" marker-end="url(#sack-a)"/>
<path class="removed" d="M270 32H505V90" marker-end="url(#sack-a)"/>
<text x="290" y="24">DATA ごとに即時</text>
<path class="same" d="M140 134V190" marker-end="url(#sack-a)"/>
<path class="same" d="M270 200H330V112H380" marker-end="url(#sack-a)"/>
<text x="145" y="168">欠落・重複・I・2 個目</text>
<path class="added" d="M270 214H380" marker-end="url(#sack-a)"/>
<text x="280" y="232">端数の 1 個</text>
<path class="same" d="M630 112H636V282H630" marker-end="url(#sack-a)"/>
<path class="added" d="M505 234V260" marker-end="url(#sack-a)"/>
<g transform="translate(10 310)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- ① 即時 SACK の条件は、重複、欠落がある間、欠落を埋めた DATA、I ビット付きです。全 DATA を即時にする指定は削除しました。[packages/sctp/src/sctp.ts:1442](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:1442)
- ② 新しい DATA を含むパケットが 2 個たまると即時にします。この数え方は以前からあり、今回効くようになりました。[packages/sctp/src/sctp.ts:767](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:767)
- ③ 端数は 200 ms のタイマーではなく `setImmediate` で返します。同じ周回で DATA を送れば SACK を同梱し、予定を取り消します。[packages/sctp/src/sctp.ts:789](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:789)、[packages/sctp/src/sctp.ts:809](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:809)。相手の再開始では、旧 TSN 空間の未送 SACK を捨てます。[packages/sctp/src/sctp.ts:939](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:939)
- ④ 送信側のスロースタートは、1 SACK あたり最大 2 パケット分増えます（L = 2）。T3 満了後は L = 1 です。[packages/sctp/src/sctp.ts:288](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:288)、[packages/sctp/src/sctp.ts:1623](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:1623)、[packages/sctp/src/sctp.ts:2962](review-diff:packages/sctp/src/sctp.ts:commit:b6d19799c:2962)

確認方法: [packages/sctp/tests/sack.test.ts:35](review-file:packages/sctp/tests/sack.test.ts:35)、[packages/sctp/tests/sack.test.ts:151](review-file:packages/sctp/tests/sack.test.ts:151)。読み順は ① → ② → ③ → ④ です。

### 章④ 文字列・配列・BigInt を経由する数値演算をやめた

処理の流れは変わりません。

- `getBit` はシフトとマスクになり、オクテット以外は `RangeError` です。[packages/common/src/bits.ts:35](review-diff:packages/common/src/bits.ts:commit:b6d19799c:35)
- `uint32Add` は `>>> 0`、`int` は `Math.trunc` です。[packages/common/src/number.ts:11](review-diff:packages/common/src/number.ts:commit:b6d19799c:11)、[packages/common/src/number.ts:43](review-diff:packages/common/src/number.ts:commit:b6d19799c:43)
- CRC32c の 16 個の表は 1 本の配列にまとめ、分割代入をやめました。[packages/common/src/crc.ts:87](review-diff:packages/common/src/crc.ts:commit:b6d19799c:87)

### 章⑤ ICE / STUN は例外オブジェクトと中間バッファーを作らない

- STUN メッセージは 1 つのバッファーに書きます。[packages/ice-server/src/stun/message.ts:461](review-diff:packages/ice-server/src/stun/message.ts:commit:b6d19799c:461)。バイト列の一致は [packages/ice-server/tests/wire-order.test.ts:363](review-file:packages/ice-server/tests/wire-order.test.ts:363) で確かめます。
- 決着済みの STUN トランザクションは、`cancel()` で例外を作りません。[packages/ice/src/stun/transaction.ts:360](review-diff:packages/ice/src/stun/transaction.ts:commit:b6d19799c:360)
- `abort()` に文字列の理由を渡し、`DOMException` の生成を避けます（ICE と DTLS）。[packages/ice/src/consent.ts:367](review-diff:packages/ice/src/consent.ts:commit:b6d19799c:367)、[packages/dtls/src/context/transport.ts:55](review-diff:packages/dtls/src/context/transport.ts:commit:b6d19799c:55)
- データグラムごとの `[host, port]` 生成を `hasRemoteAddr` に置き換えました。[packages/ice/src/iceBase.ts:305](review-diff:packages/ice/src/iceBase.ts:commit:b6d19799c:305)

connect と idle への効果は 2〜4 % で、共有ホストのばらつきと区別できる大きさとは言えません。

### 章⑥ 同じ条件で比べる計測手段を足した

6 シナリオを werift、libdatachannel、別リビジョンで測れます。[benchmark/use-cases.ts:32](review-diff:benchmark/use-cases.ts:commit:b6d19799c:32)、[benchmark/compare.ts:30](review-diff:benchmark/compare.ts:commit:b6d19799c:30)。`node-datachannel` はリポジトリの依存に加えていません。

### 通し追跡: SFU が受けた 1100 B の映像パケット 1 個

1. `decryptRtp` が `decryptPacket` を呼び、認証と復号を通った `RtpPacket` を得ます（章①）。
2. 受信側が統計を更新し、track へ渡します。RTCP ループが起動済みなら `runRtcp` は呼びません（章②）。
3. 各送信先の `sendRtp` が clone を受け付け、SSRC、payload type、timestamp、拡張を書き換えます（章②）。
4. `sendRtpWithMeta` が暗号化して ICE へ渡し、`recordWritten` が統計を残します（章②）。

SCTP（章③）はこの経路に関係しません。

## 判断理由

- **rtp を libdatachannel 並みにはしていません。** チケットの実測では、`dgram` の送受信（約 12 µs）と AES-GCM の暗号化・復号（約 5 µs）だけで約 17 µs かかります。純 TypeScript のまま縮められるのは残りの JS と GC の分です。
- **送信経路の分割**は、長い `async` 関数が呼び出しごとに全変数のフレームを確保するためです。段階の順序と、待った後の再確認は保っています。
- **SACK の端数を `setImmediate` で返す**のは、cwnd の小さい送信側を 200 ms 待たせないためです。
- **L = 2** は、SACK の半減だけだと遅延のある回線で立ち上がりが遅くなったためです。2 MB の転送は、片道 25 ms で 487 → 649 ms、片道 75 ms で 1442 → 1893 ms でした。L = 2 で 503 ms、1455 ms に戻っています（チケット記載値）。
- **connect / idle** は、証明書と鍵の解析、STUN、タイマーに負荷が分散していて、大きく減る箇所は見つかっていません。

## レビュアーが確認すべき点・リスク

- **SCTP の相互運用と性能**: SACK の頻度と cwnd の増え方が変わります。実ネットワークの損失・遅延・帯域制限下での公平性は、この変更の検証結果にはありません。
- **受信バッファーの参照**: `decryptPacket` のヘッダー拡張は入力データグラムの view です。以前は復号後の新しいバッファーを指していました。入力を再利用して書き換える呼び出し元があると、拡張の値が壊れます。拡張を長く保持すると、データグラム全体が残ります。
- **`SrtpAesProvider` の契約**: `iv` / `counter` は次のパケットで再利用されます。実装は呼び出し後に保持できません。[packages/rtp/src/srtp/cipher/provider.ts:21](review-diff:packages/rtp/src/srtp/cipher/provider.ts:commit:b6d19799c:21)
- **`getBit` の例外**: `undefined` は `TypeError` から `RangeError` に変わります。changelog に記載済みです。
- **`int` の極端な値**: 旧実装は指数表記になる値を読み違えていました（`int(1e-7)` は 1、新実装は 0）。`werift-common` から公開されている関数ですが、changelog には記載がありません。
- **`deliverRtp` の所有権**: 渡した packet を呼び出し後に使うと、購読者の変更が見えます。現在の `writeRtp` は clone を渡しています。
- **abort の理由**: 該当する signal の `reason` は `DOMException` ではなく文字列です。`ice`・`dtls`・`sctp`・`common` の `src` を検索した範囲では、`signal.reason` を読む箇所はありませんでした。
- **完了条件の余裕**: dc-bulk は目標 15 % に対して 18.9 % です。混んだホストでの 5 回の中央値なので、再計測で変わる可能性があります。

## 検証結果

以下はチケットの記録です。この文書の作成時には、テストもベンチマークも実行していません。

| 検証 | 結果 |
| --- | --- |
| `npm run type`、`npm run test:small` | 成功 |
| `npm run sans-io:scriptc` | 成功 |
| `npm run test:browser --workspace packages/rtp` | 成功 |
| `npm run e2e` | 成功（137 件） |
| `pbt:deep`（rtp・ice・dtls・sctp・webrtc） | 確定した失敗 0 |
| `npm run doc` の再生成 | 一致 |
| `npm run test:interop-develop` | 161 件中 1 件失敗 |

失敗した 1 件は `warp SPED + DTLS 1.3/1.2 … first client-hello-1 lost` です。変更前どうしの組み合わせでも 8 回中 8 回失敗するため、本チケット以前からの失敗として残しています。
