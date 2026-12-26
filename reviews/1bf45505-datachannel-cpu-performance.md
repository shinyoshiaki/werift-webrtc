---
ide:
  viewer: review-document
  version: 1
  title: "DataChannel の CPU コスト削減（#7）レビュー解説"
  dock: right
  baseCommit: "fc777f82d987b96f47d1eea18f24159b1e776879"
  lineBase:
    ".": "22d9459422244b029848e566ed669269babfe35a"
---
# DataChannel のパケットあたり CPU コスト削減（#7）レビュー解説

## 1. 概要

低スペック端末（Pi 3A+ 級）で小さい DataChannel メッセージを高頻度に送受信するとき、werift が使う CPU を計測で裏付けて減らしました。変更は 3 つです。パケットごとの鍵変換を無くす（`KeyObject` 化）、ホットパスの無駄な割り当てを削る、SCTP で複数チャンクを 1 パケットにまとめる（バンドリング）。公開 API の型とチャンクのエンコードは変えていません。挙動が変わるのは、SCTP のバンドリングで 1 パケットに入るチャンクの組み合わせ（RFC 9260 §6.10、dcsctp と同じ方式）、1 パケットで複数のメッセージを受けたときの配送の仕方（7.5）、`SCTP.send()` が不正な値を拒否する点（7.6）です。

**マージ前に判断が必要な点が 1 つあります。** 完了条件の「RATE=200 で CPU 20 % 以上削減」が、最新の計測で未達（−17.9 %）であることです。develop（`09e274a6d`）は取り込み済みで、取り込み後のコードも検証しました（10 章）。CPU の計測値は取り込み前のコードのものです。

最新コードの計測結果（`benchmark/datachannel-cpu.ts`、100 B のメッセージのエコー、CPU % の中央値）は次のとおりです。変更前、Phase 0〜2、Phase 0〜3 の 3 構成を同時に動かし、ホストの混雑の差が構成の差に混ざらないようにしました（チケット 6.28、60 秒 × 12 周、全周を集計）。

| RATE | 変更前 | Phase 0〜2 | Phase 0〜3 | 変更前 → Phase 0〜2 | 変更前 → Phase 0〜3 |
| --- | --- | --- | --- | --- | --- |
| 200 msg/s | 5.95 % | 4.88 % | 4.88 % | **−17.9 %** | −17.9 % |
| 25 msg/s | 2.21 % | 1.77 % | 1.64 % | **−20.3 %** | −26.0 % |

1 つ前のコード（チケット 6.27、同じ方法）では、RATE=200 が 11.97 % → 9.46 %（−21.0 %）、RATE=25 が 3.54 % → 2.82 %（−20.2 %）でした。2 つのコードを同時に動かした比較では、最後の修正による CPU の増加は見られません（6.28）。

それより前の、修正途中のコードの計測結果です。

チケット 6.17 の系列 4 と 5（各 7 周 × 3 プロセス、同時に実行）:

| RATE | 系列 | 変更前 | Phase 0〜2 | Phase 0〜3 | 変更前 → Phase 0〜2 |
| --- | --- | --- | --- | --- | --- |
| 200 msg/s | 4 | 10.10 % | 8.44 % | 8.34 % | −16.5 % |
| 200 msg/s | 5 | 10.42 % | 8.25 % | 7.96 % | −20.9 % |
| 25 msg/s | 4 | 3.18 % | 2.35 % | 2.42 % | −26.2 % |
| 25 msg/s | 5 | 3.14 % | 2.59 % | 2.52 % | −17.6 % |

その後のレビュー対応（チケット 6.18）でも、RATE=200 を 10 周、同時に計測しました。変更前 → Phase 0〜2 の周ごとの比は、中央値 −20.0 %、範囲 −14.8〜−21.4 % です。

**RATE=200 の「20 % 以上の削減」（中央値で判定）は、最新コードの計測では満たしていません（−17.9 %）。** 系列ごとの値は −14.9〜−21.0 % で、20 % の前後にばらつきます。RATE=25 の「10 % 以上の削減」は、すべての系列で満たしています。

次の表は、送信経路を作り直す前に、構成を交互に動かして測った初期の値です。計測条件が違うので、上の結果とは直接比べられません。

| RATE | 変更前 | Phase 0〜2 | Phase 0〜3 | 変更前 → Phase 0〜2 | UDP データグラム |
| --- | --- | --- | --- | --- | --- |
| 200 msg/s | 2.57 % | 1.90 % | 1.84 % | −25.9 % | 23,810 → 17,838（−25 %） |
| 25 msg/s | 1.47 % | 1.21 % | 1.07 % | −17.7 % | 2,010 → 1,512 |

UDP データグラム数は、バンドリングで約 25 % 減ります。

計測は x86 の共有ホストで行いました。Pi 3A+ の実機では測っていません。

### 受け入れテスト（パケットあたりの処理が減ったことは、ここだけ見れば確認できます）

[packetCost.acceptance.test.ts](review-file:packages/webrtc/tests/datachannel/packetCost.acceptance.test.ts) は、実際の 2 ピアでロボットと同じ設定のチャネルを使います。

| テスト | 確認すること | 変更前 → 変更後 |
| --- | --- | --- |
| 1 件ずつの往復（DTLS 1.2 / 1.3） | 返信がすべて届き、鍵の変換が起きず、返信側の SACK が返信に同乗する | 50 往復で、鍵の変換 399 / 798 → 0 回、データグラム 199 → 150 |
| 続けて送信 | 40 件がすべて届き、まとめて送られる | データグラム 79 → 14 |

実行: `cd packages/webrtc && npx vitest run tests/datachannel/packetCost.acceptance.test.ts`（数秒）。変更前のコードでは 3 件とも失敗し、鍵の再利用、SACK の同梱、DATA の連結、受信側の配送を 1 か所ずつ壊しても失敗します（チケット 6.30）。CPU % はこのテストでは判定しません。RATE=200 の目標は上のとおり未達です。

## 2. 全体マップ

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same{stroke:var(--review-muted);fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 640 230" role="img" aria-label="変更箇所の全体マップ">
  <defs>
    <marker id="arrowmap" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-file:packages/webrtc/src/transport/sctp.ts:1250" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">⑤ datachannelSend</text><text x="20" y="54">transport/sctp.ts:1250</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:2113" tabindex="0">
    <rect x="230" y="20" width="190" height="44" rx="6"/>
    <text x="240" y="38">④ transmitOnce</text><text x="240" y="54">sctp.ts:2113</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/bundle.ts:149" tabindex="0">
    <rect x="450" y="20" width="180" height="44" rx="6"/>
    <text x="460" y="38">④ bundleChunks</text><text x="460" y="54">bundle.ts:149</text>
  </g>
  <g class="box" data-review-link="review-file:packages/sctp/src/chunk.ts:692" tabindex="0">
    <rect x="450" y="90" width="180" height="44" rx="6"/>
    <text x="460" y="108">③ serializePacket</text><text x="460" y="124">chunk.ts:692</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/cipher/suites/aead.ts:48" tabindex="0">
    <rect x="230" y="160" width="190" height="44" rx="6"/>
    <text x="240" y="178">② DTLS AEAD KeyObject</text><text x="240" y="194">suites/aead.ts:48</text>
  </g>
  <g class="box" data-review-link="review-file:packages/common/src/event.ts:43" tabindex="0">
    <rect x="10" y="90" width="190" height="44" rx="6"/>
    <text x="20" y="108">③ Event.execute</text><text x="20" y="124">common/event.ts:43</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/srtp/cipher/nodeAes.ts:32" tabindex="0">
    <rect x="10" y="160" width="190" height="44" rx="6"/>
    <text x="20" y="178">② SRTP nodeSrtpAes</text><text x="20" y="194">nodeAes.ts:32</text>
  </g>
  <line class="same" x1="200" y1="42" x2="230" y2="42" marker-end="url(#arrowmap)"/>
  <line class="added" x1="420" y1="42" x2="450" y2="42" marker-end="url(#arrowmap)"/>
  <line class="same" x1="540" y1="64" x2="540" y2="90" marker-end="url(#arrowmap)"/>
  <line class="same" x1="325" y1="64" x2="325" y2="160" marker-end="url(#arrowmap)"/>
  <line class="same" x1="105" y1="64" x2="105" y2="90" marker-end="url(#arrowmap)"/>
  <text x="340" y="120">暗号化</text>
  <text x="10" y="222">章番号は本文の章に対応（緑の線 = 足した経路）</text>
</svg>

箱の番号は、3 章以降の章番号（3 = 鍵、4 = 割り当て、5 = バンドリング、6 = 送信入口の検証）とは別に、変更の種類で振っています。② は 3 章、③ は 4 章、④ は 5 章、⑤ は 6 章です。

## 3. 章 A: 鍵を 1 回だけ KeyObject にする（Phase 1）

**結論**: パケットごとに `createCipheriv(alg, Buffer鍵, …)` を呼ぶと Node 内部で鍵変換（`prepareSecretKey` / `getSlots`）が毎回走ります。鍵が決まった時点で一度だけ `createSecretKey()` を呼び、鍵が変わるまで使い回します。

- DTLS 1.2 AEAD（AES-GCM / ChaCha20-Poly1305）: [packages/dtls/src/cipher/suites/aead.ts:48](review-diff:packages/dtls/src/cipher/suites/aead.ts:48) の `AEADCipher` が、鍵の元 Buffer と `KeyObject` の組を持ちます。作成箇所は [packages/dtls/src/cipher/suites/aead.ts:196](review-diff:packages/dtls/src/cipher/suites/aead.ts:196) です。
- DTLS 1.3: [packages/dtls/src/cipher/tls13/aead.ts:13](review-diff:packages/dtls/src/cipher/tls13/aead.ts:13) のレコード番号マスクと、AES-128-GCM（[packages/dtls/src/cipher/tls13/aead.ts:99](review-diff:packages/dtls/src/cipher/tls13/aead.ts:99)）も同様です。
- SRTP / SRTCP: [packages/rtp/src/srtp/cipher/nodeAes.ts:24](review-diff:packages/rtp/src/srtp/cipher/nodeAes.ts:32) の `nodeSrtpAes` が `importKey` で `KeyObject` を返します。SRTP コード自体は Sans-I/O のまま、AES 実装を差し込む形（`SrtpAesProvider`）にしました。
  - ブラウザ（`werift-rtp` のバンドル）: `crypto` の polyfill には `createSecretKey` がないので、`importKey` は Buffer の鍵をそのまま返します。どちらの経路でも同じパケットになることは PBT `packages/rtp/tests/pbt/bufferKey` で確認しています。
- STUN: [packages/ice-server/src/stun/message.ts:122](review-diff:packages/ice-server/src/stun/message.ts:122) の `StunIntegrityKey` が HMAC の鍵パッドを事前計算します。`KeyObject` ではなく、scriptc `--lib` が通る形にしています。

`KeyObject` は `node:crypto` を呼ぶクラスの `private` に留め、公開型に出していません。Sans-I/O 後続計画の波 4（暗号 provider の注入）の差分が増えないようにするためです。

確認方法: [packages/dtls/tests/cipher/keyObject.test.ts](review-file:packages/dtls/tests/cipher/keyObject.test.ts)、[packages/rtp/tests/srtp/cipher/keyObject.test.ts](review-file:packages/rtp/tests/srtp/cipher/keyObject.test.ts)、[packages/ice-server/tests/integrity-key.test.ts](review-file:packages/ice-server/tests/integrity-key.test.ts)、および各パッケージの `tests/pbt/keyCache`。鍵を入れ替える経路（DTLS 再開、KeyUpdate、SRTP re-key、ICE restart）で古い鍵を使い続けないことを性質として検査しています。

## 4. 章 B: ホットパスの無駄な割り当てを減らす（Phase 2）

**結論**: 1 パケットごとに作っていた Promise、一時 Buffer、Set / Map を、必要なときだけ作る形にしました。

- [packages/common/src/event.ts:43](review-file:packages/common/src/event.ts:43): 購読者が Promise を待っていないとき、通知ごとに Promise を作りません。
- [packages/sctp/src/chunk.ts:691](review-file:packages/sctp/src/chunk.ts:692) `serializePacket`: パケットを 1 回だけ確保し、チャンクを直接書き込みます。複数チャンクも受け取れます。
- 受信側: SCTP の CRC32c を、チェックサム欄を 0 にしたコピーなしで検証します（[packages/common/src/crc.ts](review-diff:packages/common/src/crc.ts)）。DTLS 1.2 は、application data を中間配列なしで処理します。
- `RTCDataChannel` は `message` リスナがあるときだけ DOM 形式のイベントを作ります。

副作用として、不正なチャンクを含むパケットは丸ごと破棄されるようになりました。develop は長さ 0 のチャンクで無限ループしていました。`Event.queuingSubscribe` の `unSubscribe` が Promise 購読者も外すようになった点とあわせ、changelog の Bug Fixes に載せています。

確認方法: [packages/common/tests/event.test.ts](review-file:packages/common/tests/event.test.ts)、[packages/sctp/tests/serializePacket.test.ts](review-file:packages/sctp/tests/serializePacket.test.ts)。

## 5. 章 C: SCTP のバンドリング（Phase 3）

**結論**: 送信可能な DATA を MTU まで連結して 1 パケットにし、待機中の SACK、FORWARD-TSN、RE-CONFIG、COOKIE-ECHO、COOKIE-ACK を先頭パケットへ同梱します。UDP データグラム数が約 25 % 減ります。

<style>
.bnd text{font:12px var(--review-mono);fill:currentColor}
.bnd .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.bnd .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.bnd .added{stroke:var(--review-success);stroke-width:2;fill:none}
.bnd .same{stroke:var(--review-muted);fill:none}
.bnd [data-review-link]{cursor:pointer}
.bnd [data-review-link]:hover rect,.bnd [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="bnd" viewBox="0 0 640 200" role="img" aria-label="送信パケット構成の Before / After">
  <defs>
    <marker id="arrowbnd" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:2113" tabindex="0">
    <rect x="10" y="20" width="170" height="44" rx="6"/>
    <text x="20" y="38">① transmitOnce</text><text x="20" y="54">sctp.ts:2113</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/bundle.ts:149" tabindex="0">
    <rect x="230" y="20" width="170" height="44" rx="6"/>
    <text x="240" y="38">② bundleChunks</text><text x="240" y="54">bundle.ts:149</text>
  </g>
  <g class="box" data-review-link="review-file:packages/sctp/src/chunk.ts:692" tabindex="0">
    <rect x="450" y="20" width="170" height="44" rx="6"/>
    <text x="460" y="38">③ serializePacket</text><text x="460" y="54">chunk.ts:692</text>
  </g>
  <g class="box">
    <rect x="450" y="110" width="170" height="44" rx="6"/>
    <text x="460" y="128">UDP 1 データグラム</text><text x="460" y="144">SACK + DATA + DATA</text>
  </g>
  <line class="same" x1="180" y1="42" x2="230" y2="42" marker-end="url(#arrowbnd)"/>
  <line class="added" x1="400" y1="42" x2="450" y2="42" marker-end="url(#arrowbnd)"/>
  <line class="added" x1="535" y1="64" x2="535" y2="110" marker-end="url(#arrowbnd)"/>
  <path class="removed" d="M95 64V132H450" marker-end="url(#arrowbnd)"/>
  <text x="130" y="126">変更前: 1 チャンク = 1 パケット</text>
  <g transform="translate(10 165)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text>
  </g>
</svg>

① [packages/sctp/src/sctp.ts:1892](review-diff:packages/sctp/src/sctp.ts:2113) の `transmitOnce` は、パケットを 1 つずつ組み立てて確定します。そのパケットの制御チャンクと DATA を、transport に渡す直前の同じ同期区間で選びます（E 章）。単一 DATA で制御チャンクが無い一般的な経路は、バンドル用の中間オブジェクトを作らずに直接パケットを作ります（[packages/sctp/src/sctp.ts:1946](review-diff:packages/sctp/src/sctp.ts:2166)）。

② [packages/sctp/src/bundle.ts:149](review-diff:packages/sctp/src/bundle.ts:149) の `bundleChunks` は、制御チャンクを COOKIE-ECHO / COOKIE-ACK、SACK、FORWARD-TSN、RE-CONFIG、DATA の順に並べ、MTU に収まる範囲で連結します。INIT、HEARTBEAT、SHUTDOWN 系などは単独のまま送ります。純粋関数で、MTU に収まらない制御チャンクは `deferredControl` として次の周回に回します（`selectControlChunks`、[packages/sctp/src/bundle.ts:107](review-diff:packages/sctp/src/bundle.ts:107)）。`isUnbundledChunkType`（[packages/sctp/src/bundle.ts:65](review-file:packages/sctp/src/bundle.ts:65)）が単独送信の対象を決めます。

③ `serializePacket` が、複数チャンクを 1 パケットにエンコードします。

COOKIE-ECHOED の間は、最初の DATA を COOKIE-ECHO と同梱し、残りは COOKIE-ACK を待ちます（[packages/sctp/src/sctp.ts:2284](review-file:packages/sctp/src/sctp.ts:2522)）。輻輳制御、再送、DATA のシーケンスは変えていません。

### T3 タイマーの修正（レビュー指摘への対応）

COOKIE-ECHO に同梱した DATA の T3-rtx が止まる不具合が見つかりました。T1 の再送で DATA を再送しても T3 を再開せず、COOKIE-ACK 後にも T3 を起動する経路がなかったためです。次の 2 点で直しています。

1. T1 再送で DATA を再送したら `timer3Restart()` を呼ぶ。
2. ESTABLISHED に移るとき、飛行中の DATA があれば `ensureTimer3ForFlight()`（[packages/sctp/src/sctp.ts:2593](review-file:packages/sctp/src/sctp.ts:2850)）で T3 を起動する。呼び出しは [packages/sctp/src/sctp.ts:903](review-file:packages/sctp/src/sctp.ts:1097) と [packages/sctp/src/sctp.ts:924](review-file:packages/sctp/src/sctp.ts:1118) です。

追加した性質「DATA が飛行中なら T3 が動いている」は、develop にもある別の不具合も見つけました。T3 満了後の再送で、先頭チャンクが gap-ack 済みだと 2 件目以降の T3 が止まる問題です。RFC 9260 §6.3.2 R1 に合わせて同時に直しました。

確認方法: [packages/sctp/tests/bundling.test.ts](review-file:packages/sctp/tests/bundling.test.ts)、[packages/sctp/tests/sctp.test.ts](review-file:packages/sctp/tests/sctp.test.ts)、PBT は [packages/sctp/tests/pbt/bundle/bundleProperty.test.ts](review-file:packages/sctp/tests/pbt/bundle/bundleProperty.test.ts)、[packages/sctp/tests/pbt/bundleOracle/bundleOracleProperty.test.ts](review-file:packages/sctp/tests/pbt/bundleOracle/bundleOracleProperty.test.ts)、[packages/sctp/tests/pbt/sendAccounting/sendAccountingProperty.test.ts](review-file:packages/sctp/tests/pbt/sendAccounting/sendAccountingProperty.test.ts)。

## 6. 章 D: 送信入口の検証順と互換性の回復

**結論**: `datachannelSend`（[packages/webrtc/src/transport/sctp.ts:1250](review-file:packages/webrtc/src/transport/sctp.ts:1250)）は、`Buffer.byteLength` による型検証とバイト長、max-message-size の検査、スナップショットのコピー、状態更新の順に処理します。未対応の入力は develop と同じ `TypeError` を同期的に投げ、上限超過の入力では不要なコピーをしません。呼び出し元のバッファを送信後に書き換えても、届く内容は変わりません。

横断調査で見つかった develop との差も、同じ変更で戻しています。

| 項目 | 変更前の問題 | 対応 |
| --- | --- | --- |
| `Protocol.request` / `integrityKey` の型 | `StunIntegrityKey` に広げて外部実装を壊していた | develop と同じ `Buffer` に戻した |
| `computeIntegrity` の鍵 | Buffer 以外の鍵（Uint8Array など）で `TypeError` | `createHmac` に渡す |
| SRTP `srtpSessionAuth` | 公開フィールドを削除していた | 復活（`@deprecated`） |
| SCTP `send()` | 不正入力で同期的に例外 | reject された Promise を返す |
| `sendUserMessage` | 送信の同期例外で後続メッセージが止まる | try/catch でログに流す |
| `StunProtocol.sendData` | 同期例外が経路断通知を通らない | reject と同じ処理に流す |

確認方法: [packages/webrtc/tests/datachannel/sendSnapshot.test.ts](review-file:packages/webrtc/tests/datachannel/sendSnapshot.test.ts)、[packages/webrtc/tests/pbt/datachannelSend/datachannelSendProperty.test.ts](review-file:packages/webrtc/tests/pbt/datachannelSend/datachannelSendProperty.test.ts)、[packages/sctp/tests/sendResult.test.ts](review-file:packages/sctp/tests/sendResult.test.ts)。

## 7. 章 E: レビュー指摘への対応

**結論**: 再レビューで、バンドリング導入後の送信経路と受信経路の不具合が繰り返し見つかり、そのつど修正しました。7.1〜7.4 は最初の承認までの 4 回、7.5〜7.7 はその後の回の内容です。

| 回 | コミット | 指摘 | 修正の要点 |
| --- | --- | --- | --- |
| 1 | `21c1cb345` | 先行パケットの待機中に、後続 DATA が期限切れでも送られる。分割メッセージの完了が失われる。制御チャンクの合計が MTU を超える。`onopen` などの `this` が失われる | `transmitOnce` を 1 パケットずつ確定する形にした。制御チャンクは `selectControlChunks` で MTU 内に収める。T3 は transport に渡した時点で開始する。`handler?.call(this, event)` で呼ぶ |
| 2 | `6ff3f7a1f` | SRTP の鍵変換が失敗すると旧鍵のハンドルを使う。壁時計の巻き戻しで T3 が延びる。期限切れ後の close で完了コールバックが二重になる | `importKey` の成功後にキャッシュを更新する（5 か所）。T3 の期限と RTT を `performance.now()` で計る。`settleSendWaiter` が `done` を見て一度だけ確定する |
| 3 | `659e9b736` | 同じパケットの別メッセージの内容が、先頭メッセージの ArrayBuffer 転送で消える | 単一断片のメッセージを `ownedPayload()` でコピーして渡す |
| 4 | `009ecb629` | handover 後の ICE restart で、新しい相手が直前の selected pair で送る media が捨てられる（develop からの後退） | 受信判定を純関数 `admitIceMedia` に切り出し、旗の解除を media 判定の前に戻す |
| 追加 | `d4170d9f2`、`8dafae249` | 受信購読者の例外で残りのチャンクと SACK が止まる。`send()` に `Uint8Array` を渡すと `sent` なのに届かない | 例外を購読者ごとに隔離し、入力をキューに入れる前に確かめる（7.6、7.7） |
| 追加 | `1b9f7348b` | 1 件ずつ待つ受信コードが 2 件目以降を失う。ほかに期限切れの滞留、拒否した COOKIE ECHO、T1 再送 | 7.5、7.7 |
| 追加 | `53c58be80`、`13387af11` | 組み立て中に期限が来ると空の DATA を送る。`werift-rtp` がブラウザで読み込めない | 7.6、7.7 |
| 追加 | `53ab15821` | 共有する配列や鍵のバイト列を外部が書き換えられる | 複製と毎回の生成に戻す（7.7） |
| 追加 | `22d945942` | 範囲外の `streamId` などが、同じパケットの正常な DATA も巻き込む | TSN を割り当てる前に拒否する（7.6） |

### 7.1 送信経路の作り直し（1 回目）

[packages/sctp/src/sctp.ts:1892](review-diff:packages/sctp/src/sctp.ts:2113) の `transmitOnce` は、以前は 1 回の送信の DATA を最初のパケットの前にまとめて確定していました。そのため、先行パケットの await の間に、期限切れ、T3 満了、close が起きても、まだ渡していない DATA に反映されませんでした。今は次のパケットを、前のパケットの await が終わってから選びます。develop の 1 チャンクずつの送信と同じ考え方です。`SendSettlements` は削除しました。1 つのパケットを組み立てる間は、期限の判定に同じ時刻を使います。断片ごとに時刻を読み直すと、途中で期限が来たときに、すでにパケットへ入れた断片の中身まで空になるためです。送信の直前にも、破棄済みの DATA をパケットから除きます（チケット 6.19）。

RE-CONFIG 要求は `planReconfigRequest`（[packages/sctp/src/sctp.ts:2377](review-diff:packages/sctp/src/sctp.ts:2617)）で作るだけにし、パケットに入れるときに初めて記録します。SACK は、ほかに送るものがあるときだけ同梱します。

確認方法: [packages/sctp/tests/bundling.test.ts](review-file:packages/sctp/tests/bundling.test.ts)、新しい PBT [packages/sctp/tests/pbt/sendLifecycle/sendLifecycleProperty.test.ts](review-file:packages/sctp/tests/pbt/sendLifecycle/sendLifecycleProperty.test.ts)（`ff6cf7562` の実装では 100 シード中 30 が失敗）、[packages/webrtc/tests/datachannel/bufferedAmount.test.ts](review-file:packages/webrtc/tests/datachannel/bufferedAmount.test.ts)。

### 7.2 鍵キャッシュ、単調時計、完了の一回性（2 回目）

- SRTP: [packages/rtp/src/srtp/cipher/base.ts:47](review-diff:packages/rtp/src/srtp/cipher/base.ts:47)、[packages/rtp/src/srtp/cipher/ctr.ts:206](review-diff:packages/rtp/src/srtp/cipher/ctr.ts:206)、[packages/rtp/src/srtp/context/context.ts:270](review-diff:packages/rtp/src/srtp/context/context.ts:270) で、`importKey` の結果を一時変数に受けてから鍵参照とハンドルを一緒に更新します。変換が例外になっても、次の呼び出しが新しい鍵で再試行します。
- 時計: T3 の期限と RTT の標本を `monotonicNow()`（[packages/sctp/src/sctp.ts:172](review-file:packages/sctp/src/sctp.ts:243)）で計ります。RTT の部分は develop にもあった不具合で、壁時計が前に飛ぶと RTO が最大の 60 s になりました。`DataChunk.sentTime` は単調時計の秒になったため、changelog の Bug Fixes に載せています。メッセージの寿命（`expiry`）は絶対時刻のままです。
- 完了: [packages/sctp/src/sctp.ts:1738](review-diff:packages/sctp/src/sctp.ts:1957) の `settleSendWaiter` が `done` を見て、順序外の確定と close のどちらの経路でも一度しか確定しません。

確認方法: [packages/rtp/tests/srtp/cipher/keyObject.test.ts](review-file:packages/rtp/tests/srtp/cipher/keyObject.test.ts)、[packages/rtp/tests/pbt/keyCache/keyCacheProperty.test.ts](review-file:packages/rtp/tests/pbt/keyCache/keyCacheProperty.test.ts)、[packages/sctp/tests/sctp.test.ts](review-file:packages/sctp/tests/sctp.test.ts)、[packages/sctp/tests/sendResult.test.ts](review-file:packages/sctp/tests/sendResult.test.ts)。

### 7.3 受信メッセージの所有権（3 回目）

<style>
.own text{font:12px var(--review-mono);fill:currentColor}
.own .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.own .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.own .added{stroke:var(--review-success);stroke-width:2;fill:none}
.own .same{stroke:var(--review-muted);fill:none}
.own [data-review-link]{cursor:pointer}
.own [data-review-link]:hover rect,.own [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="own" viewBox="0 0 640 200" role="img" aria-label="受信メッセージの所有権の Before / After">
  <defs>
    <marker id="arrowown" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box">
    <rect x="10" y="20" width="170" height="44" rx="6"/>
    <text x="20" y="38">① 受信パケット</text><text x="20" y="54">DATA x 2、同じ ArrayBuffer</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1464" tabindex="0">
    <rect x="230" y="20" width="170" height="44" rx="6"/>
    <text x="240" y="38">② 直接配送</text><text x="240" y="54">sctp.ts:1464</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:255" tabindex="0">
    <rect x="450" y="20" width="170" height="44" rx="6"/>
    <text x="460" y="38">③ ownedPayload</text><text x="460" y="54">sctp.ts:255</text>
  </g>
  <g class="box">
    <rect x="450" y="110" width="170" height="44" rx="6"/>
    <text x="460" y="128">④ アプリケーション</text><text x="460" y="144">独自の ArrayBuffer を受け取る</text>
  </g>
  <line class="same" x1="180" y1="42" x2="230" y2="42" marker-end="url(#arrowown)"/>
  <line class="added" x1="400" y1="42" x2="450" y2="42" marker-end="url(#arrowown)"/>
  <line class="added" x1="535" y1="64" x2="535" y2="110" marker-end="url(#arrowown)"/>
  <path class="removed" d="M315 64V132H450" marker-end="url(#arrowown)"/>
  <text x="60" y="132">変更前: パケットの subarray を直接渡す</text>
  <g transform="translate(10 165)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text>
  </g>
</svg>

① 受信パケットの DATA は、パケットの Buffer の subarray として保持されます（develop も同じ）。develop は単一断片のメッセージも `Buffer.concat` でコピーして渡していましたが、受信を速くする経路でそのコピーを省いていました。

② 直接配送（[packages/sctp/src/sctp.ts:1270](review-diff:packages/sctp/src/sctp.ts:1464)）と、再構築の単一断片（[packages/sctp/src/sctp.ts:3324](review-diff:packages/sctp/src/sctp.ts:3607)）の両方で、アプリケーションに渡す値を `ownedPayload` に通します。

③ [packages/sctp/src/sctp.ts:184](review-diff:packages/sctp/src/sctp.ts:255) の `ownedPayload` は `Buffer.from(payload)` でコピーします。小さいコピーは Node の Buffer プールから、大きいコピーは専用の領域から取ります。Node 24 はどちらの ArrayBuffer の転送も拒否するので、転送を試みても、ほかのメッセージや受信パケットには影響しません。

④ 以前は、アプリケーションが先頭のメッセージの ArrayBuffer を `postMessage(msg, [msg.buffer])` で転送すると、パケット全体の ArrayBuffer が切り離されました。同じパケットのほかのメッセージは長さ 0 になり、その TSN は確認済みなので再送で直りませんでした。追加のコストは 1 メッセージあたり約 30 ns です。

確認方法: [packages/sctp/tests/receiveOwnership.test.ts](review-file:packages/sctp/tests/receiveOwnership.test.ts)（ordered / unordered、`structuredClone` / `MessagePort` の組み合わせ。`6ff3f7a1f` では 3 件とも失敗）、PBT [packages/sctp/tests/pbt/receiveOwnership/receiveOwnershipProperty.test.ts](review-file:packages/sctp/tests/pbt/receiveOwnership/receiveOwnershipProperty.test.ts)（61 シード中 36 が `6ff3f7a1f` で失敗）。

### 7.4 handover 後の ICE restart と media の受信判定（4 回目）

**結論**: `onIceDatagram` に足した「非 media は早く抜ける」処理が、`previousPairOfReplacedAssociation` を下ろす処理より前に来ていたため、develop から後退していました。判定を副作用のない関数に切り出し、develop と同じ順序に戻しました。

<style>
.adm text{font:12px var(--review-mono);fill:currentColor}
.adm .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.adm .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.adm .added{stroke:var(--review-success);stroke-width:2;fill:none}
.adm .same{stroke:var(--review-muted);fill:none}
.adm [data-review-link]{cursor:pointer}
.adm [data-review-link]:hover rect,.adm [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="adm" viewBox="0 0 700 210" role="img" aria-label="onIceDatagram の判定順序の Before / After">
  <defs>
    <marker id="arrowadm" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-file:packages/webrtc/src/transport/dtls.ts:1441" tabindex="0">
    <rect x="10" y="20" width="150" height="44" rx="6"/>
    <text x="20" y="38">① onIceDatagram</text><text x="20" y="54">dtls.ts:1441</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-media-admission.ts:36" tabindex="0">
    <rect x="200" y="20" width="200" height="44" rx="6"/>
    <text x="210" y="38">② admitIceMedia</text><text x="210" y="54">旗の解除 → media 判定</text>
  </g>
  <g class="box">
    <rect x="440" y="20" width="170" height="44" rx="6"/>
    <text x="450" y="38">③ 計上と配送</text><text x="450" y="54">admitted のときだけ</text>
  </g>
  <g class="box">
    <rect x="200" y="110" width="200" height="44" rx="6"/>
    <text x="210" y="128">④ 早期 return</text><text x="210" y="144">旗を下ろさない（5e901fa51）</text>
  </g>
  <line class="same" x1="160" y1="42" x2="200" y2="42" marker-end="url(#arrowadm)"/>
  <line class="added" x1="400" y1="42" x2="440" y2="42" marker-end="url(#arrowadm)"/>
  <path class="removed" d="M85 64V132H200" marker-end="url(#arrowadm)"/>
  <text x="20" y="100">非 media を先に return</text>
  <g transform="translate(10 175)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text>
  </g>
</svg>

① [packages/webrtc/src/transport/dtls.ts:1441](review-file:packages/webrtc/src/transport/dtls.ts:1441) の `onIceDatagram` は、`syncConnectedAttempt()` を先に呼んだあと、`admitIceMedia` の結果で `previousPairOfReplacedAssociation` を更新し、`admitted` でなければ戻ります。差分の核は [packages/webrtc/src/transport/dtls.ts:1455](review-diff:packages/webrtc/src/transport/dtls.ts:1455) です。

② [packages/webrtc/src/transport/dtls-media-admission.ts:36](review-diff:packages/webrtc/src/transport/dtls-media-admission.ts:36) の `admitIceMedia` は、認証済み pair からの datagram なら種類を問わず旗を下ろします。そのあとで、media か、世代が現在のものか、直前の selected pair なら旗が下りているか、現在の pair の送信元と一致するか、を順に見ます。

③ 受け入れられた datagram だけが、受信量の計上と buffer / 配送に進みます。

④ 前回の版（`5e901fa51`）は、非 media をここで先に返していました。このため、旗が media を受け取ったときにしか下りませんでした。新しい相手が DataChannel だけで始めて ICE restart が起きると、相手が RFC 8445 §9 に従って直前の selected pair で送る RTP / RTCP が、置き換えた association のものとして捨てられました（develop は 185 バイト受信、前回の版は 0 バイト）。

同じ種類の後退がほかにないかも確認しました。ICE の `dataReceived` と `isFreshApplicationReceive` は等価と判断し、変更していません。[packages/webrtc/src/transport/sctp.ts:499](review-file:packages/webrtc/src/transport/sctp.ts:499) の `onSackReceived` の early return には、等価性を確かめる PBT を足しました（コード側の変更はコメントのみ）。

確認方法: [packages/webrtc/tests/issue/927.test.ts:360](review-file:packages/webrtc/tests/issue/927.test.ts:360)（handover → DataChannel だけの新しい相手 → ICE restart → 直前の selected pair の RTP を a が受信する。`5e901fa51` の実装では失敗）、PBT [packages/webrtc/tests/pbt/mediaAdmission/mediaAdmissionProperty.test.ts](review-file:packages/webrtc/tests/pbt/mediaAdmission/mediaAdmissionProperty.test.ts)（develop の順序を写した参照モデルとの一致。旗の解除を media に限る変異では全シードが失敗）、PBT [packages/webrtc/tests/pbt/sackFlush/sackFlushProperty.test.ts](review-file:packages/webrtc/tests/pbt/sackFlush/sackFlushProperty.test.ts)（SACK 通知と develop の無条件 flush が同じ状態になる）。

読む順: [packages/webrtc/src/transport/dtls-media-admission.ts](review-diff:packages/webrtc/src/transport/dtls-media-admission.ts) → [packages/webrtc/src/transport/dtls.ts](review-diff:packages/webrtc/src/transport/dtls.ts) → [packages/webrtc/tests/issue/927.test.ts](review-diff:packages/webrtc/tests/issue/927.test.ts)。

### 7.5 1 パケットで届いた複数メッセージの配送

**結論**: メッセージを通知した後に未処理のチャンクが残るときは、microtask をすべて流してから次を処理します。develop は 1 データグラムに 1 メッセージだったので、この形で受信側から見た順序と待ち方が揃います。

<style>
.rcv text{font:12px var(--review-mono);fill:currentColor}
.rcv .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.rcv .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.rcv .added{stroke:var(--review-success);stroke-width:2;fill:none}
.rcv .same{stroke:var(--review-muted);fill:none}
.rcv [data-review-link]{cursor:pointer}
.rcv [data-review-link]:hover rect,.rcv [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="rcv" viewBox="0 0 660 210" role="img" aria-label="受信した 1 パケットの配送の Before / After">
  <defs>
    <marker id="arrowrcv" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box">
    <rect x="10" y="20" width="150" height="44" rx="6"/>
    <text x="20" y="38">① 受信パケット</text><text x="20" y="54">DATA A、DATA B</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:678" tabindex="0">
    <rect x="230" y="20" width="190" height="44" rx="6"/>
    <text x="240" y="38">② finishHandleData</text><text x="240" y="54">sctp.ts:678</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:714" tabindex="0">
    <rect x="480" y="20" width="170" height="44" rx="6"/>
    <text x="490" y="38">③ yieldToReceivers</text><text x="490" y="54">sctp.ts:714</text>
  </g>
  <g class="box">
    <rect x="480" y="110" width="170" height="44" rx="6"/>
    <text x="490" y="128">④ DATA B を配送</text><text x="490" y="144">購読し直した後</text>
  </g>
  <path class="same" d="M160 42H230" marker-end="url(#arrowrcv)"/>
  <path class="added" d="M420 42H480" marker-end="url(#arrowrcv)"/>
  <path class="added" d="M565 64V110" marker-end="url(#arrowrcv)"/>
  <path class="removed" d="M85 64V132H480" marker-end="url(#arrowrcv)"/>
  <text x="110" y="126">変更前: A と B を同期で続けて配送</text>
  <g transform="translate(10 180)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text>
  </g>
</svg>

① バンドリングにより、1 パケットに複数の DATA が入ります。以前の版はこれを同期で続けて配送したため、`asPromise` や `once` を 1 件ごとに張り直す受信側は 2 件目以降を失いました。

② [packages/sctp/src/sctp.ts:678](review-diff:packages/sctp/src/sctp.ts:678) の `finishHandleData` は、通知したチャンクや非同期で動くチャンクの後ろに残りがあるかを見ます。1 パケット 1 チャンクと、送信を起こさない `[SACK, DATA]` は同期のままです。

③ [packages/sctp/src/sctp.ts:714](review-diff:packages/sctp/src/sctp.ts:714) の `yieldToReceivers` が `microtasksDrained`（[packages/sctp/src/sctp.ts:87](review-diff:packages/sctp/src/sctp.ts:87)）を待ちます。`await` 1 回では、再購読までに microtask を 5 回以上使う受信側がまだ失うためです。待つ間に同じ tick で次のパケットが来た場合は、先に前のパケットの残りを処理します。

④ 待つ間に停止した場合、残りは捨てます。

確認方法: [packages/sctp/tests/receiveTurn.test.ts](review-file:packages/sctp/tests/receiveTurn.test.ts)、[packages/webrtc/tests/datachannel/receiveOneByOne.test.ts](review-file:packages/webrtc/tests/datachannel/receiveOneByOne.test.ts)、PBT [packages/sctp/tests/pbt/receiveTurn/receiveTurnProperty.test.ts](review-file:packages/sctp/tests/pbt/receiveTurn/receiveTurnProperty.test.ts)。

### 7.6 1 つの不正なチャンクが、同じパケット全体を止めないようにする

**結論**: バンドリングでは、書けないチャンクや空の DATA が 1 つあると、同じパケットの正常な DATA も失われます。入口で拒否し、送る直前にも破棄済みの DATA を除きます。

<style>
.snd text{font:12px var(--review-mono);fill:currentColor}
.snd .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.snd .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.snd .added{stroke:var(--review-success);stroke-width:2;fill:none}
.snd .same{stroke:var(--review-muted);fill:none}
.snd [data-review-link]{cursor:pointer}
.snd [data-review-link]:hover rect,.snd [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="snd" viewBox="0 0 660 210" role="img" aria-label="send の入力検査と期限切れ DATA の除去の Before / After">
  <defs>
    <marker id="arrowsnd" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1871" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">① enqueueMessage</text><text x="20" y="54">sctp.ts:1871</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:2113" tabindex="0">
    <rect x="250" y="20" width="190" height="44" rx="6"/>
    <text x="260" y="38">② transmitOnce</text><text x="260" y="54">sctp.ts:2113</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:2170" tabindex="0">
    <rect x="480" y="20" width="170" height="44" rx="6"/>
    <text x="490" y="38">③ removeAbandoned</text><text x="490" y="54">sctp.ts:2170</text>
  </g>
  <g class="box">
    <rect x="480" y="110" width="170" height="44" rx="6"/>
    <text x="490" y="128">④ transport へ送る</text><text x="490" y="144">1 パケット</text>
  </g>
  <g class="box">
    <rect x="10" y="110" width="190" height="44" rx="6"/>
    <text x="20" y="128">RangeError など</text><text x="20" y="144">TSN を使わない</text>
  </g>
  <path class="same" d="M200 42H250" marker-end="url(#arrowsnd)"/>
  <path class="added" d="M440 42H480" marker-end="url(#arrowsnd)"/>
  <path class="added" d="M565 64V110" marker-end="url(#arrowsnd)"/>
  <path class="added" d="M105 64V110" marker-end="url(#arrowsnd)"/>
  <path class="removed" d="M345 64V132H480" marker-end="url(#arrowsnd)"/>
  <text x="210" y="155">変更前: 空の DATA や書けないチャンクが混ざる</text>
  <g transform="translate(10 180)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text>
  </g>
</svg>

① [packages/sctp/src/sctp.ts:1871](review-diff:packages/sctp/src/sctp.ts:1871) の `enqueueMessage` は、状態を変える前に入力を確かめます。`Buffer` はそのまま使い、`Uint8Array` はコピーし、それ以外は `TypeError` にします（[packages/sctp/src/sctp.ts:117](review-diff:packages/sctp/src/sctp.ts:117)）。範囲外の `streamId` / `ppId` は `RangeError` です（[packages/sctp/src/sctp.ts:1885](review-diff:packages/sctp/src/sctp.ts:1885)）。`undefined`、数字の文字列、小数など、以前から届いていた値は今も届きます。

② [packages/sctp/src/sctp.ts:2113](review-diff:packages/sctp/src/sctp.ts:2113) の `transmitOnce` は、1 パケットを組み立てる間の時刻を 1 回だけ読みます。以前は断片ごとに読んだため、途中で期限が来ると空の DATA を送り、libdatachannel に接続を切られました。

③ [packages/sctp/src/sctp.ts:2170](review-diff:packages/sctp/src/sctp.ts:2170) で、送る直前に破棄済みの DATA を除きます。

④ 同じ理由で、16 ビットに収まらない SACK の gap（[packages/sctp/src/sctp.ts:847](review-diff:packages/sctp/src/sctp.ts:847)）と、`reconfigQueue` の範囲外の ID（[packages/sctp/src/sctp.ts:2625](review-diff:packages/sctp/src/sctp.ts:2625)）もパケットに載せません。

確認方法: [packages/sctp/tests/sendInput.test.ts](review-file:packages/sctp/tests/sendInput.test.ts)、[packages/sctp/tests/sendClock.test.ts](review-file:packages/sctp/tests/sendClock.test.ts)、PBT [packages/sctp/tests/pbt/sendInput/sendInputProperty.test.ts](review-file:packages/sctp/tests/pbt/sendInput/sendInputProperty.test.ts)、[packages/sctp/tests/pbt/sendClock/sendClockProperty.test.ts](review-file:packages/sctp/tests/pbt/sendClock/sendClockProperty.test.ts)。

### 7.7 そのほかの修正

- 受信購読者の例外は購読者ごとに隔離し、残りのチャンクと SACK の処理を続けます（[packages/sctp/src/sctp.ts:62](review-diff:packages/sctp/src/sctp.ts:62)）。テストは [packages/sctp/tests/receiveListenerError.test.ts](review-file:packages/sctp/tests/receiveListenerError.test.ts) です。
- T1 の再送は、同梱した DATA も付けて送ります（[packages/sctp/src/sctp.ts:2733](review-diff:packages/sctp/src/sctp.ts:2733)）。Fast Retransmit の許可は、再送待ちが無くなった時点で消します（[packages/sctp/src/sctp.ts:2691](review-file:packages/sctp/src/sctp.ts:2691)）。
- 不正な cookie などで拒否した COOKIE ECHO は、後ろの DATA ごとパケットを捨てます。COOKIE ECHO の送信は、保留中の送信を待ちません。
- ブラウザ版 `werift-rtp`: `node:dns` の名前付き import をやめ（[packages/common/src/transport.ts:4](review-diff:packages/common/src/transport.ts:4)）、`createSecretKey` が無い環境では Buffer の鍵を使います（[packages/rtp/src/srtp/cipher/nodeAes.ts:30](review-diff:packages/rtp/src/srtp/cipher/nodeAes.ts:30)）。`npm run ci` に含まれない `test:browser` で守ります。
- 共有する値を外部が書き換えられないようにしました。`CandidatePair.remoteAddr`（[packages/ice/src/iceBase.ts:300](review-file:packages/ice/src/iceBase.ts:300)）、DTLS の送信元アドレス（[packages/dtls/src/socket.ts:644](review-file:packages/dtls/src/socket.ts:644)）、STUN のパスワードのバイト列（[packages/ice/src/ice.ts:361](review-file:packages/ice/src/ice.ts:361)）です。

## 8. 具体例の通し追跡

100 B の JSON を `send()` する場合の流れです。

1. `RTCDataChannel.send` が 6 章の検証とコピーを行い、`datachannelSend` が SCTP の送信キューへ渡します。
2. SCTP `transmitOnce` が、待機中の SACK があれば DATA と同じパケットに同梱します（5 章）。受信側では、アプリケーションに渡す前にペイロードをコピーします（7.3）。1 パケットの組み立ては `serializePacket` が 1 回の確保で行います（4 章）。
3. DTLS が AES-128-GCM で暗号化します。鍵の `KeyObject` は再利用され、パケットごとの鍵変換は走りません（3 章）。
4. 受信側は CRC を検証して DATA を取り出し、`Event.execute` で購読者に通知します。Promise は作りません（4 章）。1 パケットに複数のメッセージがあるときだけ、通知の間に microtask を流します（9 章）。

## 9. 判断理由とリスク

- 判断理由: 計測の優先順位は、プロファイルで上位に出た `prepareSecretKey` / `getSlots`（Phase 1）、小さい割り当て（Phase 2）、パケット数（Phase 3）でした。方針は「dcsctp か pion が行う最適化は werift でも行う」で、制御チャンクの同梱も含めて実装しました。
- 採用しなかった案: `KeyObject` を公開型に出す案（波 4 の差分が増えるため）、`Protocol.request` に `StunIntegrityKey` を渡す案（外部実装を壊すため、内部オプションで渡す形にした）。
- develop の取り込み: `09e274a6d` を取り込みました（`577e4447f`）。中身は RTP ヘッダー拡張の変更が中心です。競合した `changelog.md` と `packages/rtp/tests/pbt/suites.ts` は、両方の内容を残しています。過去のマージも含めて、develop の変更が失われた箇所はありませんでした（チケット 6.29）。
- 互換性の注意（changelog の Behavior changes 参照）:
  - 複数の小さいメッセージが 1 パケットで届いても、受信側のコードは変えなくてかまいません。メッセージを 1 件通知するたびに microtask をすべて流してから次のチャンクを処理するので、1 件ずつ待って再購読するコードも、別々のデータグラムで届いた場合と同じく全件を受け取ります（SCTP の `finishHandleData`）。以前この欄にあった「送信前に購読してください」という説明は誤りで、develop からの退行でした。1 パケット 1 チャンクの経路は同期のままです。
  - `send()` の直後の `pc.close()` で、すでにネットワークに渡したメッセージが届くようになりました。
  - 不正チャンクを含む SCTP パケットは、全体が破棄されます。
  - `SCTP.send()` は、`Buffer` / `Uint8Array` 以外の値を `TypeError` で拒否します。develop では `sent` になっても届かないか、後続が止まっていました。
  - `SCTP.send()` は、範囲外の `streamId`（0〜65535 の外）と `ppId`（0〜2^32−1 の外）を、TSN を割り当てる前に `RangeError` で拒否します。バンドリングでは、直列化できないチャンクが 1 つあると同じパケットのほかのチャンクも届かないためです。同じ理由で、16 ビットに収まらない SACK の gap と、`reconfigQueue` の範囲外の ID もパケットに載せません（チケット 6.28）。`undefined` など、以前から届いていた値は今も届きます。
- ブランチには Sans-I/O の `// werift:sans-io` マーカー付きファイルが多数あります。新しい I/O 依存を足していないことは `sans-io:check` と scriptc で確認しています。

## 10. 検証結果

手元（共有のコマンドキュー）で実行したもので、GitHub Actions の結果ではありません。develop（`09e274a6d`）を取り込んだ後のコードの結果は、次のとおりです（チケット 6.29）。

- `npm run ci`: 全ステップ成功。sctp 2493 件、ice 3584 件（15 件 skip）、rtp 1674 件、webrtc 7744 件（218 件 skip）を含みます。
- `npm run sans-io:scriptc`: 成功（マーカー付き 220 ファイル）。`npm run wpt:coverage`: 退行なし。
- `pbt:deep`: sctp、ice、rtp、dtls、webrtc で、確定した失敗は 0 件。webrtc では、4 組のシードの結果が 1 回目の実行で欠け、単独の再実行で成功しました。develop と 4 回ずつ比べても再現せず、原因は分かっていません。
- Firefox E2E: 85 件成功、9 件 skip。examples 72 件、`werift-rtp` の `test:browser` 4 件、`test:node-ts`: 成功。
- 相互接続: mediasoup（small 7 件、interop 27 件、browser 10 件）、BoringSSL と DTLS 1.3 の self 系 65 件、pion 28 件、libdatachannel（双方向 120 件ずつ）が成功。

次は、取り込み前の、最後の修正（6.28、`packages/sctp` だけ）を含むコードでの結果です。

- `npm run ci`（6.28）: 全ステップ成功。sctp 2493 件、webrtc 6985 件（218 件 skip）を含みます。
- `npm run sans-io:scriptc`、sctp の `pbt:deep`、`npm run wpt:coverage`（6.28）: 成功、退行なし。
- 相互接続（6.28）: pion 28 件、libdatachannel（双方向 120 件ずつ）、mediasoup（small 7 件、interop 27 件、browser 10 件）が成功。
- Firefox E2E（6.28）: 81 件成功、9 件 skip。1 回目の全件実行では OGG 録音の 1 件が失敗しました。負荷が高いときに develop でも起きる失敗です（6.28）。
- CPU ベンチマーク（6.28）: 1 章のとおり。RATE=200 は 20 % に届いていません。

次は、最後の修正より前のコードでの結果です。

- `npm run test:small` の全構成要素（6.24）: 成功。1 コマンドではなく、同じ対象を 13 個に分けて同時に実行しました。`sans-io:check`、`test:sans-io`、全パッケージのテスト、`import-test` を含みます。
- `packages/webrtc` の全テスト（6.25）: 3 分割の合計で 6985 件成功、218 件 skip、失敗 0。
- `npm run ci`（6.23）: 14 ステップ中 12 が成功。失敗した `type:all`（新しいテストの構文）と `doc:check`（生成文書の差分）は、直した後の再実行で成功しました。その間に実行コードは変えていないので、成功した 12 ステップは繰り返していません。
- 相互接続（6.24）: mediasoup（small 7 件、interop 27 件、browser 10 件）、BoringSSL と DTLS 1.3 の self 系 65 件、pion 28 件、libdatachannel（どちらから offer しても双方向 120 件ずつ）が成功。
- `npm run wpt:coverage`（6.24）: 退行なし。
- Firefox E2E（6.23）: 81 件成功、9 件 skip。手元の `firefox:ci` で実行したもので、CI の `firefox-e2e` ジョブではありません。
- `npm run sans-io:scriptc` と、ice と dtls の `pbt:deep`（6.23）: 成功。
- CPU ベンチマーク（6.27）: RATE=200 は −21.0 %。
- 未確認: develop 取り込み後の CPU の再計測、Pi 3A+ の実機計測、GitHub Actions（PR がないため）、実際の DTLS ハンドシェイクを経た ArrayBuffer 転送の試験。
