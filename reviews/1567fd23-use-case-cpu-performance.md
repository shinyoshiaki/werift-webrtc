---
ide:
  viewer: review-document
  version: 1
  title: "基本ユースケースの CPU コスト削減"
  dock: right
  baseCommit: "067d4341848b80b071d726953c77d3b977db5a06"
  lineBase:
    ".": "f470909a34cefd7aa50ca68aa138532bd8c498b5"
---
# 基本ユースケースの CPU コスト削減（チケット 1567fd23）

## 概要

RTP の 1 対 1 と SFU 中継の CPU を約 3 割、DataChannel 大量転送の CPU/MB を約 2 割減らした変更です。主な手段は、パケットごとの割り当てと複写の削減、SRTP 受信の二重解析の廃止、SACK の削減です。**libdatachannel との差はまだ 2〜3 倍残っています**（小メッセージの DataChannel だけが同等）。

自動レビューの承認（`b6d19799c`）の後に、次の 4 点が変わりました。**この部分は再レビューを受けていません。**

- **ベースブランチの取り込み**: SRTP の replay window と `getBit` の数値演算化は、ベース側の実装になりました。このチケットの差分には残っていません（章①・章④）。
- **メモリ**: 受信した RTP パケットを保持すると暗号文も残る問題を直しました（章①）。
- **SACK**: 一律の削減で Chrome からの受信が遅くなったので、立ち上がりと損失の後は毎パケット返すようにしました（章③）。
- **相互接続テスト**: 残っていた 1 件の失敗はテスト補助の不備で、直しました（章⑦）。

対象はコミット `f470909a3` までです。差分の比較元は、ベースブランチ `ticket/1bf45505…`（develop ではありません）との分岐点 `067d43418` です。

| シナリオ | 単位 | 変更前 | 変更後 | 変化 | 計測した版 | libdatachannel との比 |
| --- | --- | --- | --- | --- | --- | --- |
| rtp | µs/packet | 71.8 | 49.4 | −31.3 % | 承認前 | 2.0 |
| sfu | µs/配送 packet | 69.0 | 49.1 | −28.9 % | 承認前 | 1.9 |
| dc-bulk | CPU ms/MB | 48.33 | 37.39 | −22.6 % | SACK の対策後 | 2.8（承認前） |
| dc-small | µs/往復 | 93.9 | 92.2 | −1.8 % | SACK の対策後 | 1.0（承認前） |
| connect | ms/接続 | 15.2 | 14.7 | −3.6 % | 承認前 | 2.8 |
| idle | µs/秒/接続 | 1102 | 1077 | −2.3 % | 承認前 | 3.3 |

- 数値はチケットの記録（交互 5 回の中央値、共有ホスト）の転記で、この文書の更新時には再計測していません。絶対値ではなく比を見てください。
- 「変更前」はどの行も `70dafb4ab` です。「SACK の対策後」の版は、取り込んだベース側の変更も含みます。現在の分岐点 `067d43418` と比べた CPU は測っていません。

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
<svg class="map" viewBox="0 0 640 290" width="100%" role="img" aria-label="変更したコンポーネントと章の対応">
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
<g class="box"><rect x="225" y="200" width="190" height="44" rx="6"/><text x="235" y="218">章⑦ 相互接続テスト</text><text x="235" y="235">webrtc tests/interop</text></g>
<path class="same" d="M320 200V154" marker-end="url(#map-a)"/>
<text x="10" y="270">矢印は「変更を使う側・確かめる対象へ」。章⑥は効果を測り、章⑦は接続を確かめる。</text>
</svg>

### 章① SRTP 受信はヘッダーを 1 回だけ解析し、payload を複写しない（拡張だけ写す）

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-srtp.ts:157" tabindex="0"><rect x="10" y="10" width="250" height="44" rx="6"/><text x="20" y="28">① decryptRtp</text><text x="20" y="45">dtls-srtp.ts:157</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/srtp.ts:53" tabindex="0"><rect x="10" y="90" width="250" height="44" rx="6"/><text x="20" y="108">② decryptPacket</text><text x="20" y="125">srtp.ts:53</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/context/srtp.ts:128" tabindex="0"><rect x="10" y="170" width="250" height="44" rx="6"/><text x="20" y="188">③ SrtpContext.openRtp</text><text x="20" y="205">context/srtp.ts:128</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/cipher/gcm.ts:61" tabindex="0"><rect x="10" y="250" width="250" height="44" rx="6"/><text x="20" y="268">④ cipher.openRtp</text><text x="20" y="285">cipher/gcm.ts:61</text></g>
<g class="box" data-review-link="review-file:packages/rtp/src/srtp/context/srtp.ts:81" tabindex="0"><rect x="370" y="250" width="260" height="44" rx="6"/><text x="380" y="268">⑤ commitRtpUnprotection</text><text x="380" y="285">context/srtp.ts:81</text></g>
<g class="box"><rect x="370" y="10" width="260" height="44" rx="6"/><text x="380" y="28">RtpPacket</text><text x="380" y="45">payload は複写なし、拡張は写し</text></g>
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

- ① `decryptRtp` は認証失敗を破棄するだけになり、復号後の `deSerialize` と「malformed」の捕捉がなくなりました。[packages/webrtc/src/transport/dtls-srtp.ts:157](review-diff:packages/webrtc/src/transport/dtls-srtp.ts:157)
- ② 新しい `decryptPacket()` は、解析済みヘッダーと padding を除いた payload から `RtpPacket` を組み立てます。公開 API の追加です。ヘッダー拡張は受信データグラムの view なので、専用の小さなバッファーへ写してから返します。[packages/rtp/src/srtp/srtp.ts:53](review-diff:packages/rtp/src/srtp/srtp.ts:53)
- ③ `openRtp` は「計画 → 復号 → 確定」の順に進み、payload とヘッダーを返します。この段階分けはベース側から来たもので、このチケットは復号の段階だけを差し替えています。従来の `decryptRtp` はその結果を連結して返し、戻り値の形は変わりません。[packages/rtp/src/srtp/context/srtp.ts:128](review-diff:packages/rtp/src/srtp/context/srtp.ts:128)
- ④ 認証と復号は cipher の `openRtp` が行います。GCM の IV は 12 バイトのバッファーを使い回します。GCM は [packages/rtp/src/srtp/cipher/gcm.ts:61](review-diff:packages/rtp/src/srtp/cipher/gcm.ts:61)、CTR は [packages/rtp/src/srtp/cipher/ctr.ts:79](review-diff:packages/rtp/src/srtp/cipher/ctr.ts:79)。padding の検証は、パケット全体ではなく復号後の payload を受け取る形になりました。[packages/rtp/src/srtp/packet.ts:94](review-diff:packages/rtp/src/srtp/packet.ts:94)
- ⑤ 認証の後に replay をもう一度確かめ、通ったときだけ index と ROC を記録します。ベース側の処理で、変えていません。[packages/rtp/src/srtp/context/srtp.ts:81](review-file:packages/rtp/src/srtp/context/srtp.ts:81)

**拡張を写す理由**: 最初の版は view のまま返していました。アプリや再送の履歴がパケットを保持すると、暗号文も丸ごと残ります。payload 1100 バイト・拡張 3 個のパケットでは、1 個あたり約 2.1 KB が約 3.3 KB に増えていました。写すようにして、データ領域は変更前と同じ量に戻りました。JS ヒープを含めた別の測定では、変更前の約 1.45 KB に対して約 1.77 KB です。

確認方法: 旧実装をオラクルにした [packages/rtp/tests/pbt/packetOracle/packetOracleProperty.test.ts:178](review-file:packages/rtp/tests/pbt/packetOracle/packetOracleProperty.test.ts:178)、データグラムを参照しないことを確かめる [packages/rtp/tests/srtp/decryptPacket.test.ts:11](review-file:packages/rtp/tests/srtp/decryptPacket.test.ts:11)。読み順は ① → ② → ③ → ④ → ⑤ です。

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1161" tabindex="0"><rect x="10" y="10" width="250" height="44" rx="6"/><text x="20" y="28">① sendRtp</text><text x="20" y="45">rtpSender.ts:1161</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1323" tabindex="0"><rect x="10" y="90" width="250" height="44" rx="6"/><text x="20" y="108">② sendRtpInternal</text><text x="20" y="125">rtpSender.ts:1323</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1354" tabindex="0"><rect x="370" y="90" width="260" height="44" rx="6"/><text x="380" y="108">③ beginSend ほか</text><text x="380" y="125">rtpSender.ts:1354</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1576" tabindex="0"><rect x="370" y="170" width="260" height="44" rx="6"/><text x="380" y="188">④ writeOutgoing</text><text x="380" y="205">rtpSender.ts:1576</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1638" tabindex="0"><rect x="370" y="250" width="260" height="44" rx="6"/><text x="380" y="268">⑤ sendRtpWithMeta</text><text x="380" y="285">dtls.ts:1638</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1676" tabindex="0"><rect x="10" y="250" width="250" height="44" rx="6"/><text x="20" y="268">⑥ recordWritten</text><text x="20" y="285">rtpSender.ts:1676</text></g>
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

- ① `sendRtp` と受け付け処理は `async` ではなくなりました。同期例外は `Promise.reject` に変え、呼び出し側から見た型は `Promise<void>` のままです。[packages/webrtc/src/media/rtpSender.ts:1161](review-diff:packages/webrtc/src/media/rtpSender.ts:1161)、[packages/webrtc/src/media/rtpSender.ts:1174](review-diff:packages/webrtc/src/media/rtpSender.ts:1174)
- ② `async` なのは短い調整役の `sendRtpInternal` だけです。待つのは GCC の probe / pacing と書き込みで、待たない段階は呼び出しと同じ周回で進みます。[packages/webrtc/src/media/rtpSender.ts:1323](review-diff:packages/webrtc/src/media/rtpSender.ts:1323)
- ③ `beginSend` → `reserveProbe` → `rewriteHeader` → `reservePacingBudget` が `OutgoingRtp` を受け渡します。[packages/webrtc/src/media/rtpSender.ts:1354](review-diff:packages/webrtc/src/media/rtpSender.ts:1354)、[packages/webrtc/src/media/rtpSender.ts:1400](review-diff:packages/webrtc/src/media/rtpSender.ts:1400)、[packages/webrtc/src/media/rtpSender.ts:1419](review-diff:packages/webrtc/src/media/rtpSender.ts:1419)、[packages/webrtc/src/media/rtpSender.ts:1558](review-diff:packages/webrtc/src/media/rtpSender.ts:1558)
- ④ `writeOutgoing` は、待った後の再確認（停止、BWE 世代、送信方向、ソース、send format）をしてから採番して書きます。abs-send-time を交渉していなければ `ntpTime()` を呼びません。[packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:1576)
- ⑤ `sendRtpWithMeta` も非 `async` です。UDP 送信が即時完了なら同期で統計を更新し、そうでなければ完了後に更新します。失敗は従来どおり size 0 です。[packages/webrtc/src/transport/dtls.ts:1638](review-diff:packages/webrtc/src/transport/dtls.ts:1638)、[packages/webrtc/src/transport/dtls.ts:1646](review-diff:packages/webrtc/src/transport/dtls.ts:1646)
- ⑥ 統計と帯域推定への通知は `recordWritten` に分けました。[packages/webrtc/src/media/rtpSender.ts:1676](review-diff:packages/webrtc/src/media/rtpSender.ts:1676)

ほかに受信側と中継側の割り当てを減らしています。

- track が 1 つなら `deliverRtp` は clone しません。渡した packet は source が引き取ります。[packages/webrtc/src/media/track.ts:146](review-diff:packages/webrtc/src/media/track.ts:146)
- SSRC の経路が 1 本なら、学習済み SSRC の解放処理を飛ばします。[packages/webrtc/src/media/router.ts:1017](review-diff:packages/webrtc/src/media/router.ts:1017)
- codec 名の判定は `codec.name` の分割を避けます。[packages/webrtc/src/media/rtpReceiver.ts:1881](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1881)
- 送信ヘッダー拡張の組み立てと、RTP ヘッダーの直列化を単純化しました。[packages/rtp/src/rtp/sendHeaderExtensions.ts:130](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:130)、[packages/rtp/src/rtp/rtp.ts:142](review-diff:packages/rtp/src/rtp/rtp.ts:142)

読み順は ① → ② → ③ → ④ → ⑤ → ⑥ です。

### 章③ SCTP は安定した受信で 2 パケットに 1 回 SACK を返し、立ち上がりと損失の後は毎パケット返す（ワイヤ上の挙動が変わる）

<style>
.sack text{font:12px var(--review-mono);fill:currentColor}
.sack .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.sack .same{stroke:var(--review-muted);fill:none}
.sack .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.sack .added{stroke:var(--review-success);stroke-width:2;fill:none}
.sack [data-review-link]{cursor:pointer}
.sack [data-review-link]:hover rect,.sack [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="sack" viewBox="0 0 640 380" width="100%" role="img" aria-label="SACK を返すタイミングの Before / After">
<defs><marker id="sack-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1502" tabindex="0"><rect x="10" y="10" width="260" height="44" rx="6"/><text x="20" y="28">① receiveDataChunk</text><text x="20" y="45">sctp.ts:1502</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1481" tabindex="0"><rect x="380" y="10" width="250" height="44" rx="6"/><text x="390" y="28">② beginDataPacket</text><text x="390" y="45">sctp.ts:1481</text></g>
<g class="box" data-review-link="review-file:packages/sctp/src/sctp.ts:796" tabindex="0"><rect x="10" y="100" width="260" height="44" rx="6"/><text x="20" y="118">③ scheduleSackAfterReceive</text><text x="20" y="135">sctp.ts:796</text></g>
<g class="box"><rect x="380" y="100" width="250" height="44" rx="6"/><text x="390" y="118">sendSack（即時）</text><text x="390" y="135">相手へ SACK</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:819" tabindex="0"><rect x="10" y="200" width="260" height="44" rx="6"/><text x="20" y="218">④ scheduleSack</text><text x="20" y="235">sctp.ts:819</text></g>
<g class="box"><rect x="380" y="200" width="250" height="44" rx="6"/><text x="390" y="218">setImmediate</text><text x="390" y="235">周回の終わりに SACK</text></g>
<g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1688" tabindex="0"><rect x="380" y="290" width="250" height="44" rx="6"/><text x="390" y="308">⑤ 送信側の cwnd 増加</text><text x="390" y="325">sctp.ts:1688</text></g>
<path class="added" d="M270 32H380" marker-end="url(#sack-a)"/>
<path class="removed" d="M200 54V80H330V112H380" marker-end="url(#sack-a)"/>
<text x="206" y="74">DATA ごとに即時</text>
<path class="added" d="M505 54V100" marker-end="url(#sack-a)"/>
<text x="512" y="82">前の SACK を先に</text>
<path class="same" d="M100 54V100" marker-end="url(#sack-a)"/>
<path class="same" d="M140 144V200" marker-end="url(#sack-a)"/>
<path class="same" d="M270 212H330V132H380" marker-end="url(#sack-a)"/>
<text x="146" y="178">欠落・重複・I・2 個目</text>
<path class="added" d="M270 230H380" marker-end="url(#sack-a)"/>
<text x="280" y="248">端数の 1 個</text>
<path class="same" d="M630 122H636V312H630" marker-end="url(#sack-a)"/>
<path class="added" d="M505 244V290" marker-end="url(#sack-a)"/>
<g transform="translate(10 350)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- ① 即時 SACK の条件は、重複、欠落がある間、欠落を埋めた DATA、I ビット付きです。全 DATA を即時にする指定は削除しました。[packages/sctp/src/sctp.ts:1502](review-diff:packages/sctp/src/sctp.ts:1502)
- ② 送信側がスロースタート中かもしれない間は、次の DATA が届いた時点で、前のパケットの SACK を先に返します。その結果、1 パケットに 1 つの SACK になります。[packages/sctp/src/sctp.ts:1481](review-diff:packages/sctp/src/sctp.ts:1481)
  - 関連付けの開始時と、DATA が 300 ms 以上途切れた後は 2000 パケットです。[packages/sctp/src/sctp.ts:295](review-diff:packages/sctp/src/sctp.ts:295)
  - 欠落・重複の後は 200 パケットです。[packages/sctp/src/sctp.ts:1495](review-diff:packages/sctp/src/sctp.ts:1495)
  - 1 周回に 1 パケットしか来ない通信では回数を使わず、SACK は返信に相乗りできます。
- ③ それ以外では、新しい DATA を含むパケットが 2 個たまると即時にします。この数え方は以前からあり、今回効くようになりました。[packages/sctp/src/sctp.ts:796](review-file:packages/sctp/src/sctp.ts:796)
- ④ 端数は 200 ms のタイマーではなく `setImmediate` で返します。同じ周回で DATA を送れば SACK を同梱し、予定を取り消します。[packages/sctp/src/sctp.ts:819](review-diff:packages/sctp/src/sctp.ts:819)、[packages/sctp/src/sctp.ts:839](review-diff:packages/sctp/src/sctp.ts:839)。相手の再開始では、旧 TSN 空間の未送 SACK を捨てます。[packages/sctp/src/sctp.ts:969](review-diff:packages/sctp/src/sctp.ts:969)
- ⑤ 送信側のスロースタートは、1 SACK あたり最大 2 パケット分増えます（L = 2）。T3 満了後は L = 1 です。[packages/sctp/src/sctp.ts:288](review-diff:packages/sctp/src/sctp.ts:288)、[packages/sctp/src/sctp.ts:1688](review-diff:packages/sctp/src/sctp.ts:1688)、[packages/sctp/src/sctp.ts:3027](review-diff:packages/sctp/src/sctp.ts:3027)

**② を足した理由**: Chrome の SCTP 実装（dcsctp）は、スロースタートで 1 SACK あたり最大 1 パケット分しか cwnd を増やしません。一律に減らした版では、Chrome からの受信が遅くなりました。pion は確認されたバイト数で増やすので、影響を受けません。

Chrome 159 → werift の所要時間（中央値、遅延は片道。チケットの記録）:

| 条件 | 変更前 | 一律に削減 | 対策後 |
| --- | --- | --- | --- |
| 64 KB、25 ms | 167 ms | 215 ms | 164 ms |
| 1 MB、75 ms | 1136 ms | 1408 ms | 1102 ms |
| 4 MB、75 ms | 2520 ms | 2789 ms | 2579 ms |
| 512 KB、10 ms、損失 1 % | 406 ms | 723 ms | 383 ms |
| 6 MB、10 ms、損失 0.2 % | 3260 ms | 3716 ms | 3321 ms |

確認方法: 2 パケットに 1 回と周回の終わり [packages/sctp/tests/sack.test.ts:60](review-file:packages/sctp/tests/sack.test.ts:60)、毎パケットに戻る条件 [packages/sctp/tests/sack.test.ts:87](review-file:packages/sctp/tests/sack.test.ts:87)、スロースタート [packages/sctp/tests/sack.test.ts:269](review-file:packages/sctp/tests/sack.test.ts:269)。読み順は ① → ② → ③ → ④ → ⑤ です。

### 章④ 文字列・配列・BigInt を経由する数値演算をやめた

処理の流れは変わりません。

- `uint32Add` は `>>> 0`、`int` は `Math.trunc` です。[packages/common/src/number.ts:11](review-diff:packages/common/src/number.ts:11)、[packages/common/src/number.ts:43](review-diff:packages/common/src/number.ts:43)
- CRC32c の 16 個の表は 1 本の配列にまとめ、分割代入をやめました。[packages/common/src/crc.ts:87](review-diff:packages/common/src/crc.ts:87)
- `getBit` の数値演算化はベース側にも入ったので、残る差分は例外メッセージとコメントだけです。オクテット以外は `RangeError` です。[packages/common/src/bits.ts:34](review-diff:packages/common/src/bits.ts:34)

`getBit` と replay window も、旧実装との一致を `packetOracle` のテストで引き続き確かめています。

### 章⑤ ICE / STUN は例外オブジェクトと中間バッファーを作らない

- STUN メッセージは 1 つのバッファーに書きます。[packages/ice-server/src/stun/message.ts:461](review-diff:packages/ice-server/src/stun/message.ts:461)。バイト列の一致は [packages/ice-server/tests/wire-order.test.ts:363](review-file:packages/ice-server/tests/wire-order.test.ts:363) で確かめます。
- 決着済みの STUN トランザクションは、`cancel()` で例外を作りません。[packages/ice/src/stun/transaction.ts:372](review-diff:packages/ice/src/stun/transaction.ts:372)
- `abort()` に文字列の理由を渡し、`DOMException` の生成を避けます（ICE と DTLS）。[packages/ice/src/consent.ts:367](review-diff:packages/ice/src/consent.ts:367)、[packages/dtls/src/context/transport.ts:55](review-diff:packages/dtls/src/context/transport.ts:55)
- データグラムごとの `[host, port]` 生成を `hasRemoteAddr` に置き換えました。[packages/ice/src/iceBase.ts:312](review-diff:packages/ice/src/iceBase.ts:312)

connect と idle への効果は 2〜4 % で、共有ホストのばらつきと区別できる大きさとは言えません。

### 章⑥ 同じ条件で比べる計測手段を足した

6 シナリオを werift、libdatachannel、別リビジョンで測れます。[benchmark/use-cases.ts:32](review-diff:benchmark/use-cases.ts:32)、[benchmark/compare.ts:30](review-diff:benchmark/compare.ts:30)。`node-datachannel` はリポジトリの依存に加えていません。

### 章⑦ 損失テストは、実際の送信口でパケットを落とす

<style>
.drop text{font:12px var(--review-mono);fill:currentColor}
.drop .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.drop .same{stroke:var(--review-muted);fill:none}
.drop .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.drop .added{stroke:var(--review-success);stroke-width:2;fill:none}
.drop [data-review-link]{cursor:pointer}
.drop [data-review-link]:hover rect,.drop [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="drop" viewBox="0 0 640 230" width="100%" role="img" aria-label="損失テストがパケットを落とす場所の Before / After">
<defs><marker id="drop-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="10" width="250" height="44" rx="6"/><text x="20" y="28">最初の ClientHello</text><text x="20" y="45">SPED・認証済みの経路</text></g>
<g class="box"><rect x="10" y="120" width="250" height="44" rx="6"/><text x="20" y="138">ほかの DTLS データグラム</text><text x="20" y="155">経路の選択後</text></g>
<g class="box"><rect x="300" y="120" width="140" height="44" rx="6"/><text x="310" y="138">Connection.send</text><text x="310" y="155">ice.ts</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/tests/interop/develop/harness.ts:351" tabindex="0"><rect x="480" y="65" width="150" height="44" rx="6"/><text x="490" y="83">① sendData</text><text x="490" y="100">harness.ts:351</text></g>
<path class="same" d="M260 32H555V65" marker-end="url(#drop-a)"/>
<path class="same" d="M260 142H300" marker-end="url(#drop-a)"/>
<path class="same" d="M440 142H555V109" marker-end="url(#drop-a)"/>
<path class="removed" d="M370 190V164" marker-end="url(#drop-a)"/>
<text x="300" y="184">旧の監視</text>
<path class="added" d="M600 190V109" marker-end="url(#drop-a)"/>
<text x="530" y="184">新の監視</text>
<g transform="translate(10 200)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- ① `dropFirstDtlsFlight` は、`Connection.send` ではなく、各 ICE protocol の `sendData` を監視します。[packages/webrtc/tests/interop/develop/harness.ts:351](review-diff:packages/webrtc/tests/interop/develop/harness.ts:351)

SPED では最初の ClientHello が `Connection.send` を通りません。以前は 400 ms 後の再送を落として通っていましたが、早く届いた ClientHello を保持する改善で再送が不要になり、「落とした数が 0」で失敗していました。製品の不具合ではなく、変えたのはテスト補助だけです。

確認方法: `npm run test:interop-develop`（packages/webrtc）。失敗していた条件を含む 161 件がすべて成功しました。

### 通し追跡: SFU が受けた 1100 B の映像パケット 1 個

1. `decryptRtp` が `decryptPacket` を呼び、認証と復号を通った `RtpPacket` を得ます（章①）。
2. 受信側が統計を更新し、track へ渡します。RTCP ループが起動済みなら `runRtcp` は呼びません（章②）。
3. 各送信先の `sendRtp` が clone を受け付け、SSRC、payload type、timestamp、拡張を書き換えます（章②）。
4. `sendRtpWithMeta` が暗号化して ICE へ渡し、`recordWritten` が統計を残します（章②）。

SCTP（章③）はこの経路に関係しません。

## 判断理由

- **rtp を libdatachannel 並みにはしていません。** チケットの実測では、`dgram` の送受信（約 12 µs）と AES-GCM の暗号化・復号（約 5 µs）だけで約 17 µs かかります。純 TypeScript のまま縮められるのは残りの JS と GC の分です。
- **送信経路の分割**は、長い `async` 関数が呼び出しごとに全変数のフレームを確保するためです。段階の順序と、待った後の再確認は保っています。
- **毎パケット SACK の 2000 パケット**は、cwnd が受信ウィンドウ 1 MiB に届くまでの約 1,800 パケットを覆うためです。300 ms は、Chrome の再送タイムアウトの最短 400 ms より短くしました。
- **損失後を 200 パケットにした**のは、2000 だと最大速度の転送でほぼ常に毎パケットになり、dc-bulk の削減が −0.6 % まで消えたためです。
- **SACK の端数を `setImmediate` で返す**のは、cwnd の小さい送信側を 200 ms 待たせないためです。
- **L = 2** は、SACK の半減だけだと遅延のある回線で立ち上がりが遅くなったためです。2 MB の転送は、片道 25 ms で 487 → 649 ms、片道 75 ms で 1442 → 1893 ms でした。L = 2 で 503 ms、1455 ms に戻っています（チケット記載値）。
- **connect / idle** は、証明書と鍵の解析、STUN、タイマーに負荷が分散していて、大きく減る箇所は見つかっていません。

## レビュアーが確認すべき点・リスク

- **再レビューの対象**: 承認後の 4 点（概要を参照）です。特に、ベース側の「計画 → 復号 → 確定」と `openRtp` の組み合わせ（章①）と、毎パケット SACK に戻る条件（章③）を見てください。
- **werift → Chrome の再送が増えます**: L = 2 で立ち上がりの送信量が増え、Chrome の UDP 受信バッファーがあふれます。1 MB・片道 25 ms の 40 回ずつの比較で、再送の平均は 11 → 23 パケット（L = 2 だけを加えた版）でした。所要時間は現在の版で 693 → 530 ms に短くなっています。送信間隔をならす仕組み（ペーシング）は、サブタスク `c013dc82-56f7-41ce-8244-0d711625e4dc` で扱います。
- **SCTP のほかの相手**: 速度を比べた相手は Chrome（dcsctp）、pion、werift です。Firefox などとの速度と、帯域制限下での公平性は確かめていません。
- **`SrtpAesProvider` の契約**: `iv` / `counter` は次のパケットで再利用されます。実装は呼び出し後に保持できません。[packages/rtp/src/srtp/cipher/provider.ts:21](review-diff:packages/rtp/src/srtp/cipher/provider.ts:21)
- **`getBit` の例外**: 以前のリリースと比べると、`undefined` は `TypeError` から `RangeError` に変わります。changelog に記載済みです。
- **`uint32Add` の不正な値**: NaN や小数を渡すと以前は `RangeError` でしたが、例外にならなくなりました。`replaceRTP()` などの `timestampStep` に NaN を渡すと、timestamp が 0 になります。自動レビューの指摘で、対応は任意とされ、直していません。changelog にも記載がありません。
- **`int` の極端な値**: 旧実装は指数表記になる値を読み違えていました（`int(1e-7)` は 1、新実装は 0）。`werift-common` から公開されている関数ですが、changelog には記載がありません。
- **`deliverRtp` の所有権**: 渡した packet を呼び出し後に使うと、購読者の変更が見えます。現在の `writeRtp` は clone を渡しています。
- **abort の理由**: 該当する signal の `reason` は `DOMException` ではなく文字列です。`ice`・`dtls`・`sctp`・`common` の `src` を検索した範囲では、`signal.reason` を読む箇所はありませんでした。
- **完了条件の余裕**: 自動レビューの再計測では、sfu の削減率は 24.3 % と 24.6 % で、目標の 25 % をわずかに下回りました。チケットの計測は 28.9 % です。共有ホストのばらつきの範囲と見ていますが、最新の版では rtp と sfu を測り直していません。

## 検証結果

以下はチケットと作業記録の転記です。この文書の更新時には、テストもベンチマークも実行していません。

| 検証 | 結果 | 最後に確かめた版 |
| --- | --- | --- |
| `npm run type`、`npm run test:small` | 成功 | SACK の対策後 |
| `npm run e2e` | 成功 | SACK の対策後 |
| `pbt:deep`（sctp・webrtc） | 確定した失敗 0 | SACK の対策後 |
| `pbt:deep`（rtp）、`npm run test:browser --workspace packages/rtp` | 成功 | メモリの修正後 |
| `npm run memleak`（1 時間相当） | リークなし（終了時のヒープの差 0.2 MB 以内） | メモリの確認時 |
| `npm run test:interop-develop`（相手は `70dafb4ab` と `develop`） | どちらも 161 件すべて成功 | テスト補助の修正後 |
| `pbt:deep`（ice・dtls） | 確定した失敗 0 | 承認前 |
| `npm run sans-io:scriptc` | 成功 | 承認前（ベースの取り込み前） |

**まだ実行していないもの**

- `npm run native:smoke`: `native/` が使う SRTP のコードを変えたので、リポジトリの規則では実行と PR への記録が必要です。
- `npm run sans-io:scriptc` の、ベースブランチを取り込んだ後の再実行。
- 最新コミットでの CI と、承認後の変更の再レビュー。
