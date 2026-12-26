---
ide:
  viewer: review-document
  version: 1
  title: "固定ポート範囲の追加STUNソケット抑制（#940）解説"
  dock: right
  baseCommit: "1e2123dfbedd72b4924217df1a44e3ddf86b38e4"
  lineBase:
    ".": "b604f7a80d40be857cefbce35f8edcbe30d67965"
    "changelog.md": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
    "packages/ice/src/candidateGatherer.ts": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
    "packages/ice/src/iceBase.ts": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
    "packages/ice/tests/ice/fixed-port-range.test.ts": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
    "packages/webrtc/README.md": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
    "packages/webrtc/src/api/peerConfig.ts": "working@b604f7a80d40be857cefbce35f8edcbe30d67965"
---
# 固定 UDP ポート範囲で追加 STUN ソケットがポートを使い切る問題の修正（#940）

## 概要

`icePortRange`（ICE では `portRange`）を指定したとき、IPv4 の host ソケットが **STUN サーバーへの経路を担当していれば**、追加の wildcard STUN ソケットを開かないようにしました。非 BUNDLE の 3 transport が狭い範囲を分け合う構成で、最後の transport が候補を得られない問題が直ります。

最初の実装は「host を 1 つでも bind できたら開かない」でした。しかし NAT 環境の試験で、外への経路が `veth*` / `vmnet*`（werift が候補から外す NIC）だけを通る環境で接続できなくなることが分かりました。そこで経路の確認を判定に加えました。

利用者から見て変わる点は次のとおりです。

- 固定範囲では、通常の構成で transport ごとに 1 ポート節約できます。
- STUN とは別の、収集対象外の NIC を通る相手には、既定では接続できない場合があります。`iceWildcardStunSocket: "always"` で従来の動作に戻せます。
- 範囲を指定しない構成と IPv6 wildcard は変わりません。

差分の比較元は develop の `1e2123dfb` です。経路の確認を加えた変更は、作成時点で未コミットです。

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:189" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">PeerConfig [2章]</text><text x="20" y="55">iceWildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:244" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">SecureTransport [2章]</text><text x="245" y="55">Manager が受け渡し</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/iceBase.ts:810" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">IceOptions [2章]</text><text x="470" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:674" tabindex="0"><rect x="460" y="120" width="190" height="44" rx="6"/><text x="470" y="138">抑制の判定 [1章]</text><text x="470" y="155">hostsCoverRoute</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:833" tabindex="0"><rect x="235" y="120" width="190" height="44" rx="6"/><text x="245" y="138">収集の待機 [3章]</text><text x="245" y="155">representative / 701</text></g>
<g class="box"><rect x="10" y="120" width="190" height="44" rx="6"/><text x="20" y="138">setLocalDescription</text><text x="20" y="155">候補収集の利用側</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="added" d="M555 64V120" marker-end="url(#arrow)"/>
<path class="added" d="M460 142H425" marker-end="url(#arrow)"/>
<path class="same" d="M235 142H200" marker-end="url(#arrow)"/>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

## 主要変更 1: IPv4 wildcard を host の代替にする

固定範囲では、IPv4 wildcard は「host ソケットが STUN への経路を担当していないとき」だけ開く fallback になりました。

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
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:254" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① host bind</text><text x="20" y="55">ipv4HostBinds</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:674" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② 抑制の判定</text><text x="245" y="55">hostsCoverRoute</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ host が STUN 問合せ</text><text x="470" y="55">ポート追加なし</text></g>
<g class="box"><rect x="10" y="170" width="190" height="44" rx="6"/><text x="20" y="188">candidatePromises</text><text x="20" y="205">IPv4 family</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:886" tabindex="0"><rect x="460" y="170" width="190" height="44" rx="6"/><text x="470" y="188">④ wildcard を開く</text><text x="470" y="205">gatherWildcardReflexive</text></g>
<path class="added" d="M105 170V64" marker-end="url(#arrow)"/>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="removed" d="M200 205H460" marker-end="url(#arrow)"/>
<text x="215" y="224">常に並行して bind（削除）</text>
<path class="added" d="M330 64V180H460" marker-end="url(#arrow)"/>
<text x="340" y="112">bind 0 件か経路が担当外</text>
<path class="same" d="M200 185H460" marker-end="url(#arrow)"/>
<text x="215" y="156">範囲なし・always</text>
<path class="same" d="M555 170V64" marker-end="url(#arrow)"/>
<text x="470" y="122">STUN 問合せ</text>
<g transform="translate(10 285)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① 新規の IPv4 host ソケットごとに、bind したアドレス（失敗なら `undefined`）を返す Promise を `ipv4HostBinds` に積みます。
[packages/ice/src/candidateGatherer.ts:254](review-diff:packages/ice/src/candidateGatherer.ts:254)

② `family === 4` で固定範囲があり、ポリシーが `always` でないときに判定します。対象は、新しく bind したソケットと、ICE restart で保持したソケットです。

| host ソケットの状態 | IPv4 wildcard |
| --- | --- |
| 1 つも bind できていない | 開く（経路の確認を待たない） |
| 経路の送信元アドレスに bind したものがある | 開かない |
| `0.0.0.0` に bind したものがある（`iceAdditionalHostAddresses`） | 開かない（OS がどの経路も選べる） |
| 経路の送信元が、どの host ソケットとも違う | **開く** |
| 経路が不明（名前解決の失敗、経路なし） | 開かない（ポートの節約を優先） |

経路の送信元は、host 候補の優先度に使っていた既存の調査結果（`defaultRoutes`）を使い回します。パケットは送りません。判定の後に世代が古くなっていれば `stale` を返します。
[packages/ice/src/candidateGatherer.ts:65](review-diff:packages/ice/src/candidateGatherer.ts:65) / [packages/ice/src/candidateGatherer.ts:674](review-diff:packages/ice/src/candidateGatherer.ts:674) / [packages/ice/src/candidateGatherer.ts:705](review-diff:packages/ice/src/candidateGatherer.ts:705)

③ 抑制した場合、STUN への問い合わせは host ソケットが行います。抑制した経路も `settlingStunServers` を通るため、701 の集計では `skipped` として数え終わります。

④ ②の表で「開く」になった場合に wildcard を開きます。IPv6 wildcard はこの判定を通りません。IPv6 の host ソケットは STUN を問い合わせないので、抑制すると IPv6 の srflx が失われるためです。
[packages/ice/src/candidateGatherer.ts:886](review-diff:packages/ice/src/candidateGatherer.ts:886)

確認方法は次のテストです。

- 6 ポートを 3 agent で分ける（順次と並行）: [packages/ice/tests/ice/fixed-port-range.test.ts:110](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:110)
- 開く条件の一覧と 2 種類の fallback: [packages/ice/tests/ice/fixed-port-range.test.ts:148](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:148) / [packages/ice/tests/ice/fixed-port-range.test.ts:181](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:181) / [packages/ice/tests/ice/fixed-port-range.test.ts:197](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:197)
- 経路が担当外・不明・IPv6 だけのとき: [packages/ice/tests/ice/fixed-port-range.test.ts:237](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:237)
- ICE restart 前に経路が移ったとき: [packages/ice/tests/ice/fixed-port-range.test.ts:478](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:478)
- 経路の確認を待つのは host を bind できたときだけ: [packages/ice/tests/ice/fixed-port-range.test.ts:271](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:271)
- IPv6 と Dual Stack: [packages/ice/tests/ice/fixed-port-range.test.ts:403](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:403) / [packages/ice/tests/ice/fixed-port-range.test.ts:423](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:423)
- ICE restart と close 後のポート解放: [packages/ice/tests/ice/fixed-port-range.test.ts:446](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:446)

差分は [packages/ice/src/candidateGatherer.ts:254](review-diff:packages/ice/src/candidateGatherer.ts:254)、[packages/ice/src/candidateGatherer.ts:65](review-diff:packages/ice/src/candidateGatherer.ts:65)、[packages/ice/src/candidateGatherer.ts:674](review-diff:packages/ice/src/candidateGatherer.ts:674)、[packages/ice/src/candidateGatherer.ts:886](review-diff:packages/ice/src/candidateGatherer.ts:886) の順に読むと流れを追えます。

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1063" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① PeerConfig</text><text x="20" y="55">既定値 auto</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:244" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② ICE へ受け渡し</text><text x="245" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:674" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ preferIpv4Hosts</text><text x="470" y="55">portRange かつ非 always</text></g>
<g class="box"><rect x="460" y="100" width="190" height="44" rx="6"/><text x="470" y="118">④ 従来どおり開く</text><text x="470" y="135">IPv4 wildcard</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="same" d="M555 64V100" marker-end="url(#arrow)"/>
<text x="350" y="92">always / 範囲なし</text>
<g transform="translate(10 150)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① `PeerConfig` に型と説明を追加し、既定値を `auto` にしました。
[packages/webrtc/src/api/peerConfig.ts:189](review-diff:packages/webrtc/src/api/peerConfig.ts:189) / [packages/webrtc/src/api/peerConfig.ts:1063](review-diff:packages/webrtc/src/api/peerConfig.ts:1063)

② `SecureTransportManager` が ICE の options に渡します。`setConfiguration()` で変えた値は、その後に作る transport にだけ効きます。
[packages/webrtc/src/secureTransportManager.ts:244](review-diff:packages/webrtc/src/secureTransportManager.ts:244)

③ `CandidateGatherer` は `portRange` があり `always` でないときだけ抑制を検討します。型と契約は `IceOptions` にあります。
[packages/ice/src/iceBase.ts:810](review-diff:packages/ice/src/iceBase.ts:810) / [packages/ice/src/candidateGatherer.ts:674](review-diff:packages/ice/src/candidateGatherer.ts:674)

④ `always` か範囲なしでは、host の bind を待たずに wildcard を開きます。

確認方法は [packages/ice/tests/ice/fixed-port-range.test.ts:148](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:148) と [packages/webrtc/tests/transport/icePortRange.test.ts:132](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:132) です。利用者向けの説明は [packages/webrtc/README.md:365](review-diff:packages/webrtc/README.md:365) にあり、必要ポート数の数え方も書かれています。差分は [packages/webrtc/src/api/peerConfig.ts:189](review-diff:packages/webrtc/src/api/peerConfig.ts:189)、[packages/webrtc/src/secureTransportManager.ts:244](review-diff:packages/webrtc/src/secureTransportManager.ts:244)、[packages/ice/src/iceBase.ts:810](review-diff:packages/ice/src/iceBase.ts:810) の順です。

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
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:51" tabindex="0"><rect x="10" y="90" width="190" height="44" rx="6"/><text x="20" y="108">① wildcard の結果</text><text x="20" y="125">WildcardState</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:833" tabindex="0"><rect x="235" y="90" width="190" height="44" rx="6"/><text x="245" y="108">② representative</text><text x="245" y="125">待つ対象を選ぶ</text></g>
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
[packages/ice/src/candidateGatherer.ts:51](review-diff:packages/ice/src/candidateGatherer.ts:51)

② 既定経路の host ソケットがあるか、IPv4 wildcard が `bound` なら、既定経路の問い合わせを代表にします。
[packages/ice/src/candidateGatherer.ts:833](review-diff:packages/ice/src/candidateGatherer.ts:833)

③ 代表以外の問い合わせは背景で続きます。

④ wildcard を開かず、既定経路の host ソケットもない場合は、全 host の問い合わせを待ちます。経路が不明なときと、`0.0.0.0` に bind した host だけのときが該当します。`setLocalDescription()` の待ち時間は、最大で `iceStunGatherTimeout` まで延びる可能性があります。

確認方法は、無応答の STUN server を使う [packages/ice/tests/ice/fixed-port-range.test.ts:382](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:382) と、host から STUN に届かない場合の [packages/ice/tests/ice/fixed-port-range.test.ts:350](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:350) です。差分は [packages/ice/src/candidateGatherer.ts:51](review-diff:packages/ice/src/candidateGatherer.ts:51)、[packages/ice/src/candidateGatherer.ts:705](review-diff:packages/ice/src/candidateGatherer.ts:705)、[packages/ice/src/candidateGatherer.ts:833](review-diff:packages/ice/src/candidateGatherer.ts:833) の順です。

## 具体例の通し追跡

入力は `bundlePolicy: "disable"`、`iceUseIpv6: false`、6 ポート、host アドレス 2 つ、audio / video / DataChannel です。host ごとに別のポートを使う構成（`iceAdditionalHostAddresses`）で数えています。

| 段階 | 修正前 | 修正後 |
| --- | --- | --- |
| 設定の受け渡し（2 章） | ポリシーなし | `auto` が 3 transport に渡る |
| 1 transport の確保数（1 章） | host 2 + wildcard 1 | host 2 |
| 3 transport の合計 | **9（範囲は 6）** | 6 |
| 経路の判定（1 章） | なし | `0.0.0.0` に bind した host が担当するので wildcard は不要 |
| STUN 問い合わせ | host と wildcard | host |
| 収集の待機（3 章） | 代表は wildcard か既定経路の host | 代表は既定経路の host。なければ全 host（この例は後者） |
| 結果 | 3 番目の transport の候補が 0 件 | 全 transport が接続し、DataChannel が双方向に通る |

表の「結果」は、経路の確認を加える前のコードで自動レビューが 2 つ目の host を `iceAdditionalHostAddresses` で足して実測した値です（修正後 5/5 成功、develop 0/5）。WebRTC の回帰テストは [packages/webrtc/tests/transport/icePortRange.test.ts:58](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:58) です。経路の確認を加えた後も、このテストと ICE 側の 6 ポートのテストは成功しています。WebRTC のテストの host 数は実行環境のインターフェースに依存します。

## NAT 環境での接続試験

Docker 内に、両側とも NAT の配下にあるネットワークを作り、DataChannel の往復で成否を判定しました。STUN は試験内のサーバー、IPv4 のみです。「初版」は経路の確認を加える前のコードです。

| 環境 | 接続相手 | develop | 初版 | 現在 |
| --- | --- | --- | --- | --- |
| 外への経路が `veth*` だけで、別の NIC もある | werift / 0.29.4 / Pion / Chromium | 12/12 | **0/12** | 12/12 |
| 接続後に経路が `veth*` へ移り、ICE restart | werift / 0.29.4 / Pion / Chromium | 9/9 | **0/9** | 9/9 |
| 3 ポートに 3 transport（NIC 2 枚、非 BUNDLE） | werift | **0/3** | 5/5 | 5/5 |
| 同上 | 0.29.4 / Chromium | 未測定 | 未測定 | 10/10 |
| NAT 配下、NIC 1 枚 | 4 種類 | 3/3（werift のみ） | 未測定 | 12/12 |
| NIC 2 枚 | 4 種類 | 3/3（werift のみ） | 未測定 | 12/12 |
| 既定経路が `tun0` | 4 種類 | 3/3（werift のみ） | 未測定 | 12/12 |
| 接続後に通常の NIC へ移り、ICE restart | 4 種類 | 3/3（werift のみ） | 未測定 | 12/12 |
| **STUN は `eth0`、相手への経路だけ `veth*`** | werift | 3/3 | 0/3 | **0/3** |

最後の行は残っている制約です。`iceWildcardStunSocket: "always"` では 3/3 で接続できました。`always` は 3 ポートの構成では 0/3 なので、範囲を広げて使います。

Pion は非 BUNDLE の 3 transport に接続できず、ポートに余裕のある develop でも同じだったため、表から除きました。

## 判断理由

- **IPv4 だけを抑制する**: 先行 PR #941 の方式は IPv6 host があると IPv6 wildcard も抑制し、IPv6 の srflx を失います。
- **経路の確認を加える**: bind の結果だけでは、上の表の 2 つの環境で接続できなくなります。チケットの 2.1 は当初「bind の結果だけで判定」でしたが、この結果を受けて更新しました。
- **経路が不明なら開かない**: 必要と分かった経路にだけポートを使います。逆にすると、DNS の失敗だけで枯渇が再発します。
- **STUN 失敗後に wildcard を開き直さない**: ポート枯渇が再発します。届かない場合は 701 を通知します。
- **オプションを用意する**: 残る制約に当たる利用者が、範囲を広げて従来の経路を使えます。
- **グローバル割当器は作らない**: チケットの要求外です。並行 bind は回帰テスト [packages/common/tests/transport.test.ts:352](review-diff:packages/common/tests/transport.test.ts:352) で確認しており、`findPort` 自体は変更していません。

## レビュアーが確認すべき点・リスク

- **経路の分割はカバーしません**: 相手への経路だけが収集対象外の NIC を通ると、既定では接続できません（上の表の最後の行）。別のローカルアドレスへの DNAT も対象外です。README と changelog（[changelog.md:47](review-diff:changelog.md:47)）に書いてあります。
- **`veth*` 経由の環境では 1 ポート多く必要です**: wildcard を開くため、transport ごとに 1 ポート増えます。狭い範囲では枯渇する可能性が残ります。
- **経路の確認を待つ分、wildcard を開くのが遅れることがあります**: 1 回の調査は、名前解決と経路の確認にそれぞれ最大 1 秒です。
- **名前解決が 1 秒を超えると経路は不明になります**: その回の収集では wildcard を開きません。
- **経路上の host が STUN に届くとは限りません**: 届かない場合、`auto` では srflx が得られず 701 になります。
- **fallback で開いた wildcard は保持されます**: 範囲に余りがないと、restart 後も host 候補が増えません。develop と同じ挙動です。
- **README の版番号**: `v0.29.5` より前を従来動作と書いています。リリース版を変える場合は直してください。
- **PBT はありません**: restart をまたぐ組み合わせは例示テストだけです。

## 検証結果

| 検証 | 結果 |
| --- | --- |
| [packages/ice/tests/ice/fixed-port-range.test.ts:109](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:109) | 22 件成功。リトライなしで 10 回繰り返して失敗 0 |
| [packages/webrtc/tests/transport/icePortRange.test.ts:58](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:58) | リトライなしで 4 回繰り返して失敗 0 |
| 変異確認 5 種類（stale 判定、`0.0.0.0` の扱い、経路不明の扱い、bind 0 件の扱い、保持ソケットの扱いを 1 つずつ壊す） | すべてテストが検出 |
| `npm run ci` | 15 ステップ中 13 が成功。残り 2 つは下記 |

`npm run ci` で失敗した 2 ステップの内容です。

- **`doc:check`**: 生成 doc の差分が未コミットだと必ず失敗します。再生成しても内容が変わらないことはハッシュで確認しました。コミット後にもう一度実行してください。
- **`packages/dtls` の 1 件**（`self12_post_hs_epoch0_handshake.test.ts`）: 全件の再実行では成功しました。負荷がある状態で単独で繰り返すと 8 回中 3 回失敗します。`packages/dtls` は develop と同一で、この変更の影響は受けません。

別に、`packages/ice/tests/ice/multi-nic.test.ts` の 1 件が、候補の並び順の違いで 1 回失敗しました。develop でも 36 回中 1 回、同じ失敗を再現しています。CI 内の ice テストは成功しました。

自動レビューで指摘された「stale 判定を削除しても成功するテスト」（[packages/ice/tests/ice/fixed-port-range.test.ts:318](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:318)）は、続きの処理を待ってから確かめるように直しました。

未確認の項目は、Firefox、固定範囲での TURN 併用、実際の VPN やクラウド環境、パケットロスのある回線、報告者の実機、複数プロセスでの範囲共有、WPT です。
