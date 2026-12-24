---
ide:
  viewer: review-document
  version: 1
  title: "ICE の UDP ソケットのバッファサイズ指定: レビュー解説"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "b5fab2f96dd26eeb64b2324e9814bce0c03eee69"
---
# ICE の UDP ソケットのバッファサイズ指定: レビュー解説

## 概要

ICE が使う UDP ソケットの OS バッファサイズ(`SO_RCVBUF` / `SO_SNDBUF`)を、接続ごとに指定できるようになりました。これまで利用者は `dgram.createSocket` をプロセス全体で差し替えるしかありませんでしたが、`RTCPeerConnection` の設定か `werift-ice` の `Connection` のオプションで指定できます。未指定なら setter を呼ばないため、OS の既定値のまま動きます。

対象はコミット `b5fab2f96` です。自動レビューは指摘なしで初回承認されており、レビュー後の修正はありません。

| 層 | 追加したフィールド |
| --- | --- |
| `werift` `PeerConfig` | `iceUdpRecvBufferSize` / `iceUdpSendBufferSize` |
| `werift-ice` `IceOptions`, `TurnClientOptions` | `udpRecvBufferSize` / `udpSendBufferSize` |
| `werift-common` `UdpTransportOptions` | `recvBufferSize` / `sendBufferSize` |

## 全体マップ

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 660 250" width="100%" role="img" aria-label="設定値が PeerConfig から UDP ソケットへ渡る経路">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">PeerConfig</text><text x="20" y="54">章 2: 値の検証</text></g>
<g class="box"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">Connection</text><text x="245" y="54">章 2: 値の検証</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">CandidateGatherer</text><text x="470" y="54">章 1: 値の受け渡し</text></g>
<g class="box"><rect x="460" y="110" width="190" height="44" rx="6"/><text x="470" y="128">StunProtocol / TURN</text><text x="470" y="144">章 1: host・wildcard・relay</text></g>
<g class="box"><rect x="235" y="110" width="190" height="44" rx="6"/><text x="245" y="128">UdpTransport.init</text><text x="245" y="144">章 2: 検証 / 章 3: 適用</text></g>
<g class="box"><rect x="10" y="110" width="190" height="44" rx="6"/><text x="20" y="128">dgram.Socket</text><text x="20" y="144">章 3: bind 後に setter</text></g>
<path class="added" d="M200 42H235" marker-end="url(#m0)"/>
<path class="added" d="M425 42H460" marker-end="url(#m0)"/>
<path class="added" d="M555 64V110" marker-end="url(#m0)"/>
<path class="added" d="M460 132H425" marker-end="url(#m0)"/>
<path class="added" d="M235 132H200" marker-end="url(#m0)"/>
<text x="10" y="200">緑の線: 今回、値が通るようになった経路</text>
<text x="10" y="220">TCP / TLS のソケットには値を渡さない</text>
</svg>

## 章 1: 設定値が 3 種類の UDP ソケットに届く

ホスト候補、wildcard、TURN over UDP の 3 経路すべてに、接続の設定値が渡ります。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 660 300" width="100%" role="img" aria-label="値の受け渡しの Before と After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:243" tabindex="0"><rect x="10" y="100" width="180" height="44" rx="6"/><text x="20" y="118">① createTransport</text><text x="20" y="134">secureTransportManager:243</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:237" tabindex="0"><rect x="250" y="20" width="180" height="44" rx="6"/><text x="260" y="38">② host socket</text><text x="260" y="54">candidateGatherer.ts:237</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:828" tabindex="0"><rect x="250" y="100" width="180" height="44" rx="6"/><text x="260" y="118">③ wildcard socket</text><text x="260" y="134">candidateGatherer.ts:828</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:1244" tabindex="0"><rect x="250" y="180" width="180" height="44" rx="6"/><text x="260" y="198">④ TURN over UDP</text><text x="260" y="214">protocol.ts:1244</text></g>
<g class="box"><rect x="490" y="100" width="160" height="44" rx="6"/><text x="500" y="118">UdpTransport</text><text x="500" y="134">createSocket(type)</text></g>
<path class="added" d="M190 110L250 44" marker-end="url(#m1)"/>
<path class="added" d="M190 122H250" marker-end="url(#m1)"/>
<path class="added" d="M190 134L250 200" marker-end="url(#m1)"/>
<path class="added" d="M430 44L490 110" marker-end="url(#m1)"/>
<path class="added" d="M430 122H490" marker-end="url(#m1)"/>
<path class="added" d="M430 200L490 134" marker-end="url(#m1)"/>
<path class="removed" d="M100 144V258H570V144" marker-end="url(#m1)"/>
<text x="180" y="252">変更前: サイズを渡す引数がなく、OS の既定値だけ</text>
<line class="removed" x1="10" y1="284" x2="34" y2="284"/><text x="40" y="288">消えた経路</text>
<line class="added" x1="150" y1="284" x2="174" y2="284"/><text x="180" y="288">足した経路</text>
</svg>

① `createTransport()` は `PeerConfig` の 2 値を `IceOptions` に写します。値は Transport の生成時に固定されます。[packages/webrtc/src/secureTransportManager.ts:243](review-diff:packages/webrtc/src/secureTransportManager.ts:243)

② ホスト候補のソケットには、`udpBufferSizes()` が `recvBufferSize` / `sendBufferSize` に名前を変えた値を、`connectionMade()` の第 4 引数で渡します。同じ引数に入る `bindAddress` の条件分岐は変えていません。[packages/ice/src/candidateGatherer.ts:237](review-diff:packages/ice/src/candidateGatherer.ts:237)

③ server-reflexive 候補を集める wildcard ソケットにも同じ値を渡します。選択ペアになればデータを運ぶためです。[packages/ice/src/candidateGatherer.ts:828](review-diff:packages/ice/src/candidateGatherer.ts:828)

④ TURN は `createStunOverTurnClient()` のオプションから `createTurnClient()` に渡り、`transport: "udp"` の分岐だけで使います。[packages/ice/src/turn/protocol.ts:1244](review-diff:packages/ice/src/turn/protocol.ts:1244)

`setConfiguration()` で変えた値は、その後に作られる ICE transport だけに効きます。作成済みの transport と ICE restart には反映されません。`undefined` を明示しても解除されません。この挙動は TSDoc に書かれています。[packages/webrtc/src/api/peerConfig.ts:192](review-diff:packages/webrtc/src/api/peerConfig.ts:192)

確認方法: 3 経路への反映は [packages/ice/tests/ice/udp-buffer-size.test.ts:29](review-file:packages/ice/tests/ice/udp-buffer-size.test.ts:29)、`setConfiguration()` の扱いは [packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:131](review-file:packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:131) と [packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:167](review-file:packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:167) で確認しています。

差分の読み順: [packages/webrtc/src/secureTransportManager.ts:243](review-diff:packages/webrtc/src/secureTransportManager.ts:243) → [packages/ice/src/iceBase.ts:780](review-diff:packages/ice/src/iceBase.ts:780) → [packages/ice/src/candidateGatherer.ts:797](review-diff:packages/ice/src/candidateGatherer.ts:797) → [packages/ice/src/stun/protocol.ts:105](review-diff:packages/ice/src/stun/protocol.ts:105) → [packages/ice/src/turn/protocol.ts:1244](review-diff:packages/ice/src/turn/protocol.ts:1244)

## 章 2: 無効値は状態を変える前に RangeError になる

有効値は 1 以上 2147483647 以下の整数で、`undefined` と `null` は未指定として扱います。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 660 190" width="100%" role="img" aria-label="無効値の扱いの Before と After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="30" width="150" height="44" rx="6"/><text x="20" y="48">利用者の指定値</text><text x="20" y="64">0 / 1.5 / NaN など</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:79" tabindex="0"><rect x="230" y="30" width="230" height="44" rx="6"/><text x="240" y="48">① validateUdpBufferSizes</text><text x="240" y="64">transport.ts:79</text></g>
<g class="box"><rect x="520" y="30" width="130" height="44" rx="6"/><text x="530" y="48">RangeError</text><text x="530" y="64">状態は不変</text></g>
<g class="box"><rect x="230" y="120" width="230" height="44" rx="6"/><text x="240" y="138">設定の反映・socket 作成</text><text x="240" y="154">有効値と未指定</text></g>
<path class="added" d="M160 52H230" marker-end="url(#m2)"/>
<path class="added" d="M460 52H520" marker-end="url(#m2)"/>
<path class="same" d="M345 74V120" marker-end="url(#m2)"/>
<line class="added" x1="10" y1="178" x2="34" y2="178"/><text x="40" y="182">足した経路</text>
<line class="same" x1="150" y1="178" x2="174" y2="178"/><text x="180" y="182">変わらない</text>
</svg>

① 検証関数は `werift-common` に 1 つだけあり、エラーメッセージには呼び出し側のオプション名が入ります。`0` を弾くのは、libuv の setter が `0` を「取得」と解釈して何も設定しないためです。[packages/common/src/transport.ts:79](review-diff:packages/common/src/transport.ts:79)

呼び出し元は 3 か所です。

- `setConfiguration()` とコンストラクタ: 設定をマージする前に検証します。[packages/webrtc/src/api/peerConfig.ts:1442](review-diff:packages/webrtc/src/api/peerConfig.ts:1442)
- `Connection` のコンストラクタ: 同期的に throw します。[packages/ice/src/ice.ts:598](review-diff:packages/ice/src/ice.ts:598)
- `UdpTransport.init()`: ソケットを作る前に reject します。`createTurnClient()` を直接使う場合もここで守られます。[packages/common/src/transport.ts:146](review-diff:packages/common/src/transport.ts:146)

確認方法: [packages/common/tests/transport.test.ts:286](review-file:packages/common/tests/transport.test.ts:286)、[packages/ice/tests/ice/udp-buffer-size.test.ts:170](review-file:packages/ice/tests/ice/udp-buffer-size.test.ts:170)、[packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:100](review-file:packages/webrtc/tests/transport/iceUdpBufferSize.test.ts:100)

差分の読み順: [packages/common/src/transport.ts:79](review-diff:packages/common/src/transport.ts:79) → [packages/common/src/transport.ts:146](review-diff:packages/common/src/transport.ts:146) → [packages/ice/src/ice.ts:598](review-diff:packages/ice/src/ice.ts:598) → [packages/webrtc/src/api/peerConfig.ts:1442](review-diff:packages/webrtc/src/api/peerConfig.ts:1442)

## 章 3: bind の後に適用し、OS が拒否しても接続を続ける

サイズは `createSocket()` のオプションではなく、bind 完了後の setter で設定します。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 660 250" width="100%" role="img" aria-label="適用方式の比較: 不採用の createSocket オプションと採用した bind 後の setter">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="80" width="150" height="44" rx="6"/><text x="20" y="98">bind</text><text x="20" y="114">OS のソケット</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:188" tabindex="0"><rect x="220" y="80" width="190" height="44" rx="6"/><text x="230" y="98">① onListening</text><text x="230" y="114">transport.ts:188</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:218" tabindex="0"><rect x="470" y="80" width="180" height="44" rx="6"/><text x="480" y="98">② applyBufferSizes</text><text x="480" y="114">transport.ts:218</text></g>
<g class="box"><rect x="220" y="10" width="190" height="44" rx="6"/><text x="230" y="28">uncaughtException</text><text x="230" y="44">プロセスが落ちる</text></g>
<g class="box"><rect x="470" y="170" width="180" height="44" rx="6"/><text x="480" y="188">③ log して続行</text><text x="480" y="204">OS の値のまま</text></g>
<path class="same" d="M160 102H220" marker-end="url(#m3)"/>
<path class="added" d="M410 102H470" marker-end="url(#m3)"/>
<path class="added" d="M560 124V170" marker-end="url(#m3)"/>
<text x="420" y="150">setter が throw</text>
<path class="removed" d="M85 80V32H220" marker-end="url(#m3)"/>
<text x="10" y="22">createSocket に指定して拒否</text>
<line class="removed" x1="10" y1="236" x2="34" y2="236"/><text x="40" y="240">不採用の経路</text>
<line class="added" x1="150" y1="236" x2="174" y2="236"/><text x="180" y="240">足した経路</text>
<line class="same" x1="290" y1="236" x2="314" y2="236"/><text x="320" y="240">変わらない</text>
</svg>

この図の赤い点線は、変更前の werift の経路ではなく、採用しなかった実装案です。

① `listening` の直後、`init()` を解決する前に適用します。候補が通知される時点では設定が済んでいます。[packages/common/src/transport.ts:188](review-diff:packages/common/src/transport.ts:188)

② 指定がある側だけ setter を呼びます。受信と送信は別々の `try` で囲むため、片方が拒否されてももう片方は適用されます。要求値と実効値は debug ログに出ます。[packages/common/src/transport.ts:218](review-diff:packages/common/src/transport.ts:218)

③ 拒否はログに残すだけで、ソケットは使い続けます。利用者へのエラー通知はありません。

確認方法: [packages/common/tests/transport.test.ts:166](review-file:packages/common/tests/transport.test.ts:166)(反映)、[packages/common/tests/transport.test.ts:218](review-file:packages/common/tests/transport.test.ts:218)(未指定)、[packages/common/tests/transport.test.ts:237](review-file:packages/common/tests/transport.test.ts:237)(拒否)

差分の読み順: [packages/common/src/transport.ts:188](review-diff:packages/common/src/transport.ts:188) → [packages/common/src/transport.ts:218](review-diff:packages/common/src/transport.ts:218)

## 具体例の通し追跡

`new RTCPeerConnection({ iceUdpRecvBufferSize: 65536 })` の場合です。

1. 章 2: 65536 は有効値なので、設定に入ります。送信側は `undefined` のままです。
2. 章 1: ICE transport の生成時に `udpRecvBufferSize: 65536` が `Connection` に渡ります。
3. 章 1: 候補収集で作るホスト、wildcard、TURN over UDP の各ソケットに `recvBufferSize: 65536` が渡ります。
4. 章 3: bind 後に `setRecvBufferSize(65536)` だけを呼びます。`setSendBufferSize` は呼びません。
5. Linux で `net.core.rmem_max` が 65536 以上なら、`getRecvBufferSize()` は 131072 を返します(チケット記載の実測)。

## 判断理由

| 判断 | 理由 | 採用しなかった案 |
| --- | --- | --- |
| bind 後に setter で設定する | `createSocket` に渡すと、OS の拒否が Node.js 内部の uncaughtException になり捕捉できない(Node.js 24.18.0 で確認、チケット 3.2) | `createSocket({ recvBufferSize })` |
| 受信と送信をフラットな 2 フィールドにする | `setConfiguration()` の `deepMerge` は最上位キー単位なので、片方の更新でもう片方が消えない | オブジェクト 1 個にまとめる |
| `connectionMade` は第 4 引数を拡張する | 公開 API の位置引数を増やさない | 位置引数の追加 |
| 既定値を変えない | 性能低下は再現しておらず、増やす根拠がない | 大きい既定値 |

## レビュアーが確認すべき点・リスク

- **名前と方式の合意**: オプション名と bind 後に設定する方式は、調査に基づく提案で、起票者の確認を得ていません(チケット 6 章)。公開 API なので、名前を変えるならリリース前が適切です。
- **型の互換性**: `PeerConfig` の 2 フィールドは、既存の `icePortRange` と同じく `number | undefined` の必須プロパティです。`Partial<PeerConfig>` を渡す使い方には影響しませんが、`PeerConfig` 型の値をすべて列挙して組み立てるコードは型エラーになります。[packages/webrtc/src/api/peerConfig.ts:192](review-diff:packages/webrtc/src/api/peerConfig.ts:192)
- **TCP / TLS の TURN では検証されない**: `createTurnClient()` を直接呼ぶ場合、検証は UDP の分岐にある `UdpTransport.init()` だけです。`transport: "tcp"` や `"tls"` に無効値を渡しても無視されます。`Connection` と `RTCPeerConnection` 経由なら transport によらず検証されます。TSDoc の「else a `RangeError`」は UDP の場合の記述として読んでください。[packages/ice/src/turn/protocol.ts:1180](review-diff:packages/ice/src/turn/protocol.ts:1180)
- **指定値は保証されない**: OS が切り詰めても、利用者が実効値を読む公開 API はありません。確認手段は debug ログです。
- **メモリ**: 値はソケット 1 個ごとの上限です。アドレス数、wildcard、TURN サーバ数、ICE transport 数だけ効きます。
- **拒否経路のテスト**: setter の例外は `dgram.Socket.prototype` のモックで再現しています。実際の OS(FreeBSD の `ENOBUFS` など)では確認していません。

## 検証結果

この解説の作成ではテストを再実行していません。次の表は、実装時の報告とレビューの承認理由に記録された結果です。

| 項目 | 結果 |
| --- | --- |
| `npm run format` | 成功。無関係な `handoverCarrierProperty.test.ts` の書き換えは戻した |
| `npm run type` | 成功 |
| `npm run test:small` | 成功 |
| `npm run doc` の後の `npm run doc:check` | 成功 |
| `packages/webrtc` のビルドと `import-test` の `test:types` | 成功 |
| 追加・変更したテスト(実装時) | リトライなしで 5 回連続成功 |
| CI(`npm run ci`) | この解説の作成時点では待機中(pending)。結果は未確認 |

未確認なのは、macOS / FreeBSD の実機での挙動と、バッファ拡大による性能への効果です。

作成時の追加確認は 1 件です。`setConfiguration()` に `undefined` と `null` を順に渡し、どちらでも指定済みの 65536 が保たれることを確かめました。
