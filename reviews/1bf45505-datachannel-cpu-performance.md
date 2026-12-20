---
ide:
  viewer: review-document
  version: 1
  title: "DataChannel の CPU コスト削減（#7）レビュー解説"
  dock: right
  baseCommit: "fc777f82d987b96f47d1eea18f24159b1e776879"
  lineBase:
    ".": "fc777f82d987b96f47d1eea18f24159b1e776879"
---
# DataChannel のパケットあたり CPU コスト削減（#7）レビュー解説

## 1. 概要

低スペック端末（Pi 3A+ 級）で小さい DataChannel メッセージを高頻度に送受信するとき、werift が使う CPU を計測で裏付けて減らしました。変更は 3 つです。パケットごとの鍵変換を無くす（`KeyObject` 化）、ホットパスの無駄な割り当てを削る、SCTP で複数チャンクを 1 パケットにまとめる（バンドリング）。公開 API の既定動作とチャンクのエンコードは変えていません。例外は SCTP のバンドリングで、1 パケットに入るチャンクの組み合わせが変わります（RFC 9260 §6.10、dcsctp と同じ方式）。

計測結果（`benchmark/datachannel-cpu.ts`、100 B JSON のエコー、交互実行の中央値）は次のとおりです。

| RATE | 変更前 | Phase 0〜2 | Phase 0〜3 | 変更前 → Phase 0〜2 | UDP データグラム |
| --- | --- | --- | --- | --- | --- |
| 200 msg/s | 2.57 % | 1.90 % | 1.84 % | **−25.9 %** | 23,810 → 17,838（−25 %） |
| 25 msg/s | 1.47 % | 1.21 % | 1.07 % | **−17.7 %** | 2,010 → 1,512 |

計測は x86 の共有ホストで行いました。Pi 3A+ の実機では測っていません。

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
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:1244" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">⑤ datachannelSend</text><text x="20" y="54">transport/sctp.ts:1244</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1824" tabindex="0">
    <rect x="230" y="20" width="190" height="44" rx="6"/>
    <text x="240" y="38">④ transmitOnce</text><text x="240" y="54">sctp.ts:1824</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/bundle.ts:94" tabindex="0">
    <rect x="450" y="20" width="180" height="44" rx="6"/>
    <text x="460" y="38">④ bundleChunks</text><text x="460" y="54">bundle.ts:94</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/chunk.ts:686" tabindex="0">
    <rect x="450" y="90" width="180" height="44" rx="6"/>
    <text x="460" y="108">③ serializePacket</text><text x="460" y="124">chunk.ts:686</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/cipher/suites/aead.ts:48" tabindex="0">
    <rect x="230" y="160" width="190" height="44" rx="6"/>
    <text x="240" y="178">② DTLS AEAD KeyObject</text><text x="240" y="194">suites/aead.ts:48</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/common/src/event.ts:43" tabindex="0">
    <rect x="10" y="90" width="190" height="44" rx="6"/>
    <text x="20" y="108">③ Event.execute</text><text x="20" y="124">common/event.ts:43</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/srtp/cipher/nodeAes.ts:24" tabindex="0">
    <rect x="10" y="160" width="190" height="44" rx="6"/>
    <text x="20" y="178">② SRTP nodeSrtpAes</text><text x="20" y="194">nodeAes.ts:24</text>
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
- SRTP / SRTCP: [packages/rtp/src/srtp/cipher/nodeAes.ts:24](review-diff:packages/rtp/src/srtp/cipher/nodeAes.ts:24) の `nodeSrtpAes` が `importKey` で `KeyObject` を返します。SRTP コード自体は Sans-I/O のまま、AES 実装を差し込む形（`SrtpAesProvider`）にしました。
- STUN: [packages/ice-server/src/stun/message.ts:122](review-diff:packages/ice-server/src/stun/message.ts:122) の `StunIntegrityKey` が HMAC の鍵パッドを事前計算します。`KeyObject` ではなく、scriptc `--lib` が通る形にしています。

`KeyObject` は `node:crypto` を呼ぶクラスの `private` に留め、公開型に出していません。Sans-I/O 後続計画の波 4（暗号 provider の注入）の差分が増えないようにするためです。

確認方法: [packages/dtls/tests/cipher/keyObject.test.ts](review-file:packages/dtls/tests/cipher/keyObject.test.ts)、[packages/rtp/tests/srtp/cipher/keyObject.test.ts](review-file:packages/rtp/tests/srtp/cipher/keyObject.test.ts)、[packages/ice-server/tests/integrity-key.test.ts](review-file:packages/ice-server/tests/integrity-key.test.ts)、および各パッケージの `tests/pbt/keyCache`。鍵を入れ替える経路（DTLS 再開、KeyUpdate、SRTP re-key、ICE restart）で古い鍵を使い続けないことを性質として検査しています。

## 4. 章 B: ホットパスの無駄な割り当てを減らす（Phase 2）

**結論**: 1 パケットごとに作っていた Promise、一時 Buffer、Set / Map を、必要なときだけ作る形にしました。

- [packages/common/src/event.ts:43](review-diff:packages/common/src/event.ts:43): 購読者が Promise を待っていないとき、通知ごとに Promise を作りません。
- [packages/sctp/src/chunk.ts:686](review-diff:packages/sctp/src/chunk.ts:686) `serializePacket`: パケットを 1 回だけ確保し、チャンクを直接書き込みます。複数チャンクも受け取れます。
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
  <g class="box" data-review-link="review-diff:packages/sctp/src/sctp.ts:1824" tabindex="0">
    <rect x="10" y="20" width="170" height="44" rx="6"/>
    <text x="20" y="38">① transmitOnce</text><text x="20" y="54">sctp.ts:1824</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/bundle.ts:94" tabindex="0">
    <rect x="230" y="20" width="170" height="44" rx="6"/>
    <text x="240" y="38">② bundleChunks</text><text x="240" y="54">bundle.ts:94</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/sctp/src/chunk.ts:686" tabindex="0">
    <rect x="450" y="20" width="170" height="44" rx="6"/>
    <text x="460" y="38">③ serializePacket</text><text x="460" y="54">chunk.ts:686</text>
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

① [packages/sctp/src/sctp.ts:1824](review-diff:packages/sctp/src/sctp.ts:1824) の `transmitOnce` は、待機中の制御チャンクと送信可能な DATA を集めます。単一 DATA で制御チャンクが無い一般的な経路は、バンドル用の中間オブジェクトを作らずに直接パケットを作ります（[packages/sctp/src/sctp.ts:1953](review-diff:packages/sctp/src/sctp.ts:1953)）。

② [packages/sctp/src/bundle.ts:94](review-diff:packages/sctp/src/bundle.ts:94) の `bundleChunks` は、制御チャンクを COOKIE-ECHO / COOKIE-ACK、SACK、FORWARD-TSN、RE-CONFIG、DATA の順に並べ、MTU に収まる範囲で連結します。INIT、HEARTBEAT、SHUTDOWN 系などは単独のまま送ります。純粋関数で、`isUnbundledChunkType`（[packages/sctp/src/bundle.ts:60](review-diff:packages/sctp/src/bundle.ts:60)）が単独送信の対象を決めます。

③ `serializePacket` が、複数チャンクを 1 パケットにエンコードします。

COOKIE-ECHOED の間は、最初の DATA を COOKIE-ECHO と同梱し、残りは COOKIE-ACK を待ちます（[packages/sctp/src/sctp.ts:2129](review-diff:packages/sctp/src/sctp.ts:2129)）。輻輳制御、再送、DATA のシーケンスは変えていません。

### T3 タイマーの修正（レビュー指摘への対応）

COOKIE-ECHO に同梱した DATA の T3-rtx が止まる不具合が見つかりました。T1 の再送で DATA を再送しても T3 を再開せず、COOKIE-ACK 後にも T3 を起動する経路がなかったためです。次の 2 点で直しています。

1. T1 再送で DATA を再送したら `timer3Restart()` を呼ぶ。
2. ESTABLISHED に移るとき、飛行中の DATA があれば `ensureTimer3ForFlight()`（[packages/sctp/src/sctp.ts:2487](review-diff:packages/sctp/src/sctp.ts:2487)）で T3 を起動する。呼び出しは [packages/sctp/src/sctp.ts:868](review-diff:packages/sctp/src/sctp.ts:868) と [packages/sctp/src/sctp.ts:889](review-diff:packages/sctp/src/sctp.ts:889) です。

追加した性質「DATA が飛行中なら T3 が動いている」は、develop にもある別の不具合も見つけました。T3 満了後の再送で、先頭チャンクが gap-ack 済みだと 2 件目以降の T3 が止まる問題です。RFC 9260 §6.3.2 R1 に合わせて同時に直しました。

確認方法: [packages/sctp/tests/bundling.test.ts](review-file:packages/sctp/tests/bundling.test.ts)、[packages/sctp/tests/sctp.test.ts](review-file:packages/sctp/tests/sctp.test.ts)、PBT は [packages/sctp/tests/pbt/bundle/bundleProperty.test.ts](review-file:packages/sctp/tests/pbt/bundle/bundleProperty.test.ts)、[packages/sctp/tests/pbt/bundleOracle/bundleOracleProperty.test.ts](review-file:packages/sctp/tests/pbt/bundleOracle/bundleOracleProperty.test.ts)、[packages/sctp/tests/pbt/sendAccounting/sendAccountingProperty.test.ts](review-file:packages/sctp/tests/pbt/sendAccounting/sendAccountingProperty.test.ts)。

## 6. 章 D: 送信入口の検証順と互換性の回復

**結論**: `datachannelSend`（[packages/webrtc/src/transport/sctp.ts:1244](review-diff:packages/webrtc/src/transport/sctp.ts:1244)）は、`Buffer.byteLength` による型検証とバイト長、max-message-size の検査、スナップショットのコピー、状態更新の順に処理します。未対応の入力は develop と同じ `TypeError` を同期的に投げ、上限超過の入力では不要なコピーをしません。呼び出し元のバッファを送信後に書き換えても、届く内容は変わりません。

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

## 7. 具体例の通し追跡

100 B の JSON を `send()` する場合の流れです。

1. `RTCDataChannel.send` が 6 章の検証とコピーを行い、`datachannelSend` が SCTP の送信キューへ渡します。
2. SCTP `transmitOnce` が、待機中の SACK があれば DATA と同じパケットに同梱します（5 章）。1 パケットの組み立ては `serializePacket` が 1 回の確保で行います（4 章）。
3. DTLS が AES-128-GCM で暗号化します。鍵の `KeyObject` は再利用され、パケットごとの鍵変換は走りません（3 章）。
4. 受信側は CRC を検証して DATA を取り出し、`Event.execute` で購読者に通知します。Promise は作りません（4 章）。

## 8. 判断理由とリスク

- 判断理由: 計測の優先順位は、プロファイルで上位に出た `prepareSecretKey` / `getSlots`（Phase 1）、小さい割り当て（Phase 2）、パケット数（Phase 3）でした。方針は「dcsctp か pion が行う最適化は werift でも行う」で、制御チャンクの同梱も含めて実装しました。
- 採用しなかった案: `KeyObject` を公開型に出す案（波 4 の差分が増えるため）、`Protocol.request` に `StunIntegrityKey` を渡す案（外部実装を壊すため、内部オプションで渡す形にした）。
- 互換性の注意（changelog の Behavior changes 参照）:
  - 複数の小さいメッセージが 1 パケットで届くと、`message` イベントが同じタスクで連続発火します。1 件ずつ待って再購読するコードは、送信前に購読してください。
  - `send()` の直後の `pc.close()` で、すでにネットワークに渡したメッセージが届くようになりました。
  - 不正チャンクを含む SCTP パケットは、全体が破棄されます。
- ブランチには Sans-I/O の `// werift:sans-io` マーカー付きファイルが多数あります。新しい I/O 依存を足していないことは `sans-io:check` と scriptc で確認しています。

## 9. 検証結果

チケットの 6.7 / 6.9 に記録された実施結果のとおりです。このドキュメントの作成にあたり、テストは再実行していません。

- 成功（ブランチの作業内に記録されたもの）: `npm run ci`（キュー経由、全項目）、`npm run sans-io:check`、`npm run test:sans-io`、`npm run sans-io:scriptc`（216 ファイル、blocker 0。6.7 時点）、`npm run pbt:deep`（sctp / ice / rtp / webrtc の `earlyMessage` / `datachannelSend`）、pion の interop 28 件、libdatachannel との双方向の疎通、Chrome E2E。
- 未確認: Firefox E2E（CI の `firefox-e2e`）、Pi 3A+ の実機計測、webrtc の既定 deep PBT（negotiation 系）の全シード、6.9 の修正後の scriptc と interop の再実行。
