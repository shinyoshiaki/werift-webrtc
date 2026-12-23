---
ide:
  viewer: review-document
  version: 1
  title: "固定ポート範囲の追加STUNソケット抑制（#940）解説"
  dock: right
  baseCommit: "3b3668a1904d1774939edd76dd0be5fe04fc3b48"
  lineBase:
    ".": "3b3668a1904d1774939edd76dd0be5fe04fc3b48"
---
# 固定 UDP ポート範囲で追加 STUN ソケットがポートを使い切る問題の修正（#940）

## 概要

`icePortRange`（ICE では `portRange`）を指定したとき、IPv4 の host ソケットが 1 つでも bind できれば、追加の wildcard STUN ソケットを開かないようにしました。非 BUNDLE の 3 transport、2 host アドレス、6 ポートという構成で、最後の transport が候補を得られない問題が直ります。

利用者から見て変わる点は 2 つです。固定範囲を指定すると、host ソケットがカバーしない経路の srflx は既定では集まりません。その経路が必要な場合は、新しいオプション `iceWildcardStunSocket: "always"` で従来の動作に戻せます。範囲を指定しない構成と IPv6 wildcard は変わりません。

対象コミットは `3b3668a19`、比較元は develop の `b9c4b6271` です。

## 全体マップ

<style>
.flow{width:100%;height:auto}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 230" role="img" aria-label="変更したコンポーネントのつながり">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3b3668a19:125" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">PeerConfig [2章]</text><text x="20" y="55">iceWildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:commit:3b3668a19:243" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">SecureTransport [2章]</text><text x="245" y="55">Manager が受け渡し</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/iceBase.ts:commit:3b3668a19:785" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">IceOptions [2章]</text><text x="470" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646" tabindex="0"><rect x="460" y="120" width="190" height="44" rx="6"/><text x="470" y="138">抑制の判定 [1章]</text><text x="470" y="155">candidatePromises</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:799" tabindex="0"><rect x="235" y="120" width="190" height="44" rx="6"/><text x="245" y="138">収集の待機 [3章]</text><text x="245" y="155">representative / 701</text></g>
<g class="box"><rect x="10" y="120" width="190" height="44" rx="6"/><text x="20" y="138">setLocalDescription</text><text x="20" y="155">候補収集の利用側</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="added" d="M555 64V120" marker-end="url(#arrow)"/>
<path class="added" d="M460 142H425" marker-end="url(#arrow)"/>
<path class="same" d="M235 142H200" marker-end="url(#arrow)"/>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

## 主要変更 1: IPv4 wildcard を host の代替にする

固定範囲では、IPv4 wildcard は host ソケットを bind できないときの fallback になりました。

<style>
.flow{width:100%;height:auto}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 330" role="img" aria-label="IPv4 wildcard ソケットを開く条件の Before / After">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:229" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① host bind</text><text x="20" y="55">ipv4HostBinds</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② 抑制の判定</text><text x="245" y="55">hasBoundIpv4Host</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ host が STUN 問合せ</text><text x="470" y="55">ポート追加なし</text></g>
<g class="box"><rect x="10" y="170" width="190" height="44" rx="6"/><text x="20" y="188">candidatePromises</text><text x="20" y="205">IPv4 family</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:843" tabindex="0"><rect x="460" y="170" width="190" height="44" rx="6"/><text x="470" y="188">④ wildcard を開く</text><text x="470" y="205">gatherWildcardReflexive</text></g>
<path class="added" d="M105 170V64" marker-end="url(#arrow)"/>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="removed" d="M200 205H460" marker-end="url(#arrow)"/>
<text x="215" y="224">常に並行して bind（削除）</text>
<path class="added" d="M330 64V180H460" marker-end="url(#arrow)"/>
<text x="340" y="112">固定範囲で bind 0 件</text>
<path class="same" d="M200 185H460" marker-end="url(#arrow)"/>
<text x="215" y="156">範囲なし・always</text>
<path class="same" d="M555 170V64" marker-end="url(#arrow)"/>
<text x="470" y="122">STUN 問合せ</text>
<g transform="translate(10 285)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① 新規の IPv4 host ソケットごとに、bind の成否だけを表す Promise を `ipv4HostBinds` に積みます。経路プローブ（`localPreferenceOf`）の完了は待ちません。
[packages/ice/src/candidateGatherer.ts:229](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:229)

② `family === 4` で固定範囲があり、ポリシーが `always` でないときに判定します。ICE restart で保持した IPv4 ソケットか、新規の bind 成功が 1 件でもあれば `suppressed` です。判定の後に世代が古くなっていれば `stale` を返します。
[packages/ice/src/candidateGatherer.ts:646](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646) / [packages/ice/src/candidateGatherer.ts:668](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:668)

③ 抑制した場合、STUN への問い合わせは host ソケットが行います。抑制した経路も `settlingStunServers` を通るため、701 の集計では `skipped` として数え終わります。

④ host アドレスがない場合と、bind がすべて失敗した場合は、従来どおり wildcard を開きます。IPv6 wildcard はこの判定を通りません。IPv6 の host ソケットは STUN を問い合わせないので、抑制すると IPv6 の srflx が失われるためです。
[packages/ice/src/candidateGatherer.ts:843](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:843)

確認方法は次のテストです。

- 6 ポートを 3 agent で分ける（順次と並行）: [packages/ice/tests/ice/fixed-port-range.test.ts:94](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:94)
- 開く条件の一覧と 2 種類の fallback: [packages/ice/tests/ice/fixed-port-range.test.ts:132](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:132) / [packages/ice/tests/ice/fixed-port-range.test.ts:165](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:165) / [packages/ice/tests/ice/fixed-port-range.test.ts:181](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:181)
- 経路プローブを待たない: [packages/ice/tests/ice/fixed-port-range.test.ts:220](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:220)
- IPv6 と Dual Stack: [packages/ice/tests/ice/fixed-port-range.test.ts:336](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:336) / [packages/ice/tests/ice/fixed-port-range.test.ts:356](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:356)
- ICE restart と close 後のポート解放: [packages/ice/tests/ice/fixed-port-range.test.ts:379](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:379)

差分は [packages/ice/src/candidateGatherer.ts:229](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:229)、[packages/ice/src/candidateGatherer.ts:646](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646)、[packages/ice/src/candidateGatherer.ts:843](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:843) の順に読むと流れを追えます。

## 主要変更 2: 従来動作に戻すオプション

ICE の `wildcardStunSocket` と WebRTC の `iceWildcardStunSocket`（`"auto"` | `"always"`、既定 `"auto"`）を追加しました。公開 API の追加です。

<style>
.flow{width:100%;height:auto}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 190" role="img" aria-label="wildcardStunSocket 設定の受け渡し">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3b3668a19:929" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① PeerConfig</text><text x="20" y="55">既定値 auto</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:commit:3b3668a19:243" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② ICE へ受け渡し</text><text x="245" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ preferIpv4Hosts</text><text x="470" y="55">portRange かつ非 always</text></g>
<g class="box"><rect x="460" y="100" width="190" height="44" rx="6"/><text x="470" y="118">④ 従来どおり開く</text><text x="470" y="135">IPv4 wildcard</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="same" d="M555 64V100" marker-end="url(#arrow)"/>
<text x="350" y="92">always / 範囲なし</text>
<g transform="translate(10 150)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① `PeerConfig` に型と説明を追加し、既定値を `auto` にしました。
[packages/webrtc/src/api/peerConfig.ts:125](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3b3668a19:125) / [packages/webrtc/src/api/peerConfig.ts:929](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3b3668a19:929)

② `SecureTransportManager` が ICE の options に渡します。`setConfiguration()` で変えた値は、その後に作る transport にだけ効きます。
[packages/webrtc/src/secureTransportManager.ts:243](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:3b3668a19:243)

③ `CandidateGatherer` は `portRange` があり `always` でないときだけ抑制を検討します。型と契約は `IceOptions` にあります。
[packages/ice/src/iceBase.ts:785](review-diff:packages/ice/src/iceBase.ts:commit:3b3668a19:785) / [packages/ice/src/candidateGatherer.ts:646](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:646)

④ `always` か範囲なしでは、host の bind を待たずに wildcard を開きます。

確認方法は [packages/ice/tests/ice/fixed-port-range.test.ts:132](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:132) と [packages/webrtc/tests/transport/icePortRange.test.ts:132](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:commit:3b3668a19:132) です。利用者向けの説明は [packages/webrtc/README.md:350](review-diff:packages/webrtc/README.md:commit:3b3668a19:350) にあり、必要ポート数の数え方も書かれています。差分は [packages/webrtc/src/api/peerConfig.ts:125](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3b3668a19:125)、[packages/webrtc/src/secureTransportManager.ts:243](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:3b3668a19:243)、[packages/ice/src/iceBase.ts:785](review-diff:packages/ice/src/iceBase.ts:commit:3b3668a19:785) の順です。

## 主要変更 3: 収集の待機と 701 通知

wildcard の結果を真偽値から 4 状態にし、`bound` のときだけ待機の代表にします。

<style>
.flow{width:100%;height:auto}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 300" role="img" aria-label="収集完了を待つ対象の Before / After">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:50" tabindex="0"><rect x="10" y="90" width="190" height="44" rx="6"/><text x="20" y="108">① wildcard の結果</text><text x="20" y="125">WildcardState</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:799" tabindex="0"><rect x="235" y="90" width="190" height="44" rx="6"/><text x="245" y="108">② representative</text><text x="245" y="125">待つ対象を選ぶ</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ 既定経路の host</text><text x="470" y="55">の問合せだけ待つ</text></g>
<g class="box"><rect x="460" y="160" width="190" height="44" rx="6"/><text x="470" y="178">④ 全 host の</text><text x="470" y="195">問合せを待つ</text></g>
<path class="same" d="M200 112H235" marker-end="url(#arrow)"/>
<path class="same" d="M425 100L460 50" marker-end="url(#arrow)"/>
<text x="160" y="42">bound または既定経路の host あり</text>
<path class="added" d="M425 124L460 175" marker-end="url(#arrow)"/>
<text x="150" y="178">suppressed かつ既定経路なし</text>
<path class="removed" d="M330 134V205H460" marker-end="url(#arrow)"/>
<text x="150" y="224">bind 失敗だけが全 host 待ち（拡張）</text>
<g transform="translate(10 260)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① 結果は `bound` / `suppressed` / `failed` / `stale` です。以前は抑制という状態がなく、`{ bound: boolean }` でした。
[packages/ice/src/candidateGatherer.ts:50](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:50)

② 既定経路の host ソケットがあるか、IPv4 wildcard が `bound` なら、既定経路の問い合わせを代表にします。
[packages/ice/src/candidateGatherer.ts:799](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:799)

③ 代表以外の問い合わせは背景で続きます。

④ 固定範囲かつ `auto` で既定経路の host ソケットがない場合は、全 host の問い合わせを待ちます。`setLocalDescription()` の待ち時間は、最大で `iceStunGatherTimeout` まで延びる可能性があります。

確認方法は、無応答の STUN server を使う [packages/ice/tests/ice/fixed-port-range.test.ts:315](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:315) と、host から STUN に届かない場合の [packages/ice/tests/ice/fixed-port-range.test.ts:284](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:284) です。差分は [packages/ice/src/candidateGatherer.ts:50](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:50)、[packages/ice/src/candidateGatherer.ts:668](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:668)、[packages/ice/src/candidateGatherer.ts:799](review-diff:packages/ice/src/candidateGatherer.ts:commit:3b3668a19:799) の順です。

## 具体例の通し追跡

入力は `bundlePolicy: "disable"`、`iceUseIpv6: false`、6 ポート、host アドレス 2 つ、audio / video / DataChannel です。

| 段階 | 修正前 | 修正後 |
| --- | --- | --- |
| 設定の受け渡し（2 章） | ポリシーなし | `auto` が 3 transport に渡る |
| 1 transport の確保数（1 章） | host 2 + wildcard 1 | host 2 |
| 3 transport の合計 | **9（範囲は 6）** | 6 |
| STUN 問い合わせ | host と wildcard | host |
| 収集の待機（3 章） | 代表は wildcard か既定経路の host | 代表は既定経路の host。なければ全 host |
| 結果 | 3 番目の transport の候補が 0 件 | 全 transport が接続し、DataChannel が双方向に通る |

表の「結果」は、自動レビューが 2 つ目の host を `iceAdditionalHostAddresses` で足して実測した値です（修正後 5/5 成功、develop 0/5）。WebRTC の回帰テストは [packages/webrtc/tests/transport/icePortRange.test.ts:58](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:commit:3b3668a19:58) です。このテストの host 数は実行環境のインターフェースに依存します。

## 判断理由

- **IPv4 だけを抑制する**: 先行 PR #941 の方式は IPv6 host があると IPv6 wildcard も抑制し、IPv6 の srflx を失います。
- **bind の結果だけで判定する**: 経路プローブを待つと wildcard の開始が遅れます。
- **STUN 失敗後に wildcard を開き直さない**: ポート枯渇が再発します。届かない場合は 701 を通知します。
- **オプションを用意する**: DNAT などに依存する利用者が、範囲を広げて従来の経路を使えます。
- **グローバル割当器は作らない**: チケットの要求外です。並行 bind は回帰テスト [packages/common/tests/transport.test.ts:189](review-diff:packages/common/tests/transport.test.ts:commit:3b3668a19:189) を追加して確認しており、`findPort` 自体は変更していません。

## レビュアーが確認すべき点・リスク

- **既定の挙動が変わります**: 固定範囲の利用者は、未カバー経路の srflx に加え、その経路での接続確認もできなくなる可能性があります。changelog の記載は [changelog.md:26](review-diff:changelog.md:commit:3b3668a19:26) です。版は未確定（Unreleased）ですが、README は `v0.29.5` より前を従来動作と書いているため、リリース版を変える場合は README も直してください。
- **bind 成功は STUN 到達を意味しません**: `auto` では srflx が得られず 701 になる構成があります。
- **restart で保持したソケットも「bind 済み」に数えます**: アドレスが消え、新しい IPv4 host を 1 つも bind できないと、wildcard が開きません。チケットの指定どおりの挙動で、`always` で回避できます。
- **fallback で開いた wildcard は保持されます**: 範囲に余りがないと、restart 後も host 候補が増えません。develop と同じ挙動です。
- **テストの弱点が 1 件あります**: [packages/ice/tests/ice/fixed-port-range.test.ts:254](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:commit:3b3668a19:254) は、`stale` 判定を削除しても成功することを自動レビューが確認しています。後段の stale 判定がソケットを閉じるため、実害は確認されていません。
- **PBT はありません**: restart をまたぐ組み合わせは例示テストだけです。

## 検証結果

このドキュメント作成時に、`3b3668a19` で次を `--retry=0` で実行しました。

| テスト | 結果 |
| --- | --- |
| `packages/ice/tests/ice/fixed-port-range.test.ts` | 18 件成功 |
| `packages/webrtc/tests/transport/icePortRange.test.ts` | 3 件成功 |
| `packages/common/tests/transport.test.ts` の並行 bind テスト | 1 件成功（他 17 件は対象外） |

次は自動レビューの記録にある結果で、今回は再実行していません。

- `npm run ci` は exit 0。
- develop の実装に対して、新テストは ICE 18 件中 9 件、WebRTC 3 件中 2 件が失敗。
- 範囲ちょうどの数のソケットを同時に開く試行 300 回で失敗 0 件（同一プロセス内）。

未確認の項目は、報告者の実機（実 NIC 2 枚）、複数プロセスでの範囲共有、pion / coturn / 旧 werift との interop、WPT です。チケット上の自動 CI は、作成時点で `pending`（キュー待ち）でした。
