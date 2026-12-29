---
ide:
  viewer: review-document
  version: 1
  title: "固定ポート範囲の追加STUNソケット抑制（#940）解説"
  dock: right
  baseCommit: "fa41321857d661f4177b758c2a608405377b9ac9"
  lineBase:
    ".": "cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "changelog.md": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/ice/src/candidateGatherer.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/ice/src/ice.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/ice/src/iceBase.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/ice/tests/ice/fixed-port-range.test.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/webrtc/README.md": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/webrtc/src/api/peerConfig.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
    "packages/webrtc/tests/transport/icePortRange.test.ts": "working@cf017b05f6594cc4d05a55d5ff9869e7e5ff66b9"
---
# 固定 UDP ポート範囲で追加 STUN ソケットがポートを使い切る問題の修正（#940）

## 概要

`icePortRange`（ICE では `portRange`）を指定したとき、IPv4 の host ソケットが **STUN サーバーへの経路を担当していれば**、追加の wildcard STUN ソケットを開かないようにしました。非 BUNDLE の 3 transport が狭い範囲を分け合う構成で、最後の transport が候補を得られない問題が直ります。

最初の実装は「host を 1 つでも bind できたら開かない」でした。しかし NAT 環境の試験で、外への経路が `veth*` / `vmnet*`（werift が候補から外す NIC）だけを通る環境で接続できなくなることが分かりました。そこで経路の確認を判定に加えました。

さらに、STUN への経路だけでなく **相手の候補への経路** も見るようにしました。STUN は `eth0`、相手は `veth*` の先、という「経路の分割」でも接続できます（主要変更 4）。

利用者から見て変わる点は次のとおりです。

- 固定範囲では、通常の構成で transport ごとに 1 ポート節約できます。
- 経路の分割でも、相手の候補を見て必要なら wildcard を開きます。
- 経路の分割で、こちらが offer 側、相手が port-restricted NAT の配下という組み合わせだけは、既定では最初の接続に失敗します。失敗後の ICE restart か `iceWildcardStunSocket: "always"` で接続できます。ただし、2 つの経路の公開アドレスが同じ場合に限ります。違う場合は TURN が必要です。
- 範囲を指定しない構成は、既定（`"auto"`）では変わりません。`"fallback"` を指定すると、範囲がなくても wildcard を必要なときだけ開きます。
- IPv6 wildcard は変わりません。

差分の比較元は develop の `fa4132185` です。相手の候補を見る変更（主要変更 4）は `95fc00de0` に入っています。その後の文書の訂正と NAT 試験の追加は `b6215f7e4` に入っています。オプションの 3 値化（主要変更 2）は、作成時点で未コミットです。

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:196" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">PeerConfig [2章]</text><text x="20" y="55">iceWildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:244" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">SecureTransport [2章]</text><text x="245" y="55">Manager が受け渡し</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/iceBase.ts:829" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">IceOptions [2章]</text><text x="470" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:695" tabindex="0"><rect x="460" y="120" width="190" height="44" rx="6"/><text x="470" y="138">抑制の判定 [1章]</text><text x="470" y="155">hostsCoverRoute</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:865" tabindex="0"><rect x="235" y="120" width="190" height="44" rx="6"/><text x="245" y="138">収集の待機 [3章]</text><text x="245" y="155">representative / 701</text></g>
<g class="box"><rect x="10" y="120" width="190" height="44" rx="6"/><text x="20" y="138">setLocalDescription</text><text x="20" y="155">候補収集の利用側</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="added" d="M555 64V120" marker-end="url(#arrow)"/>
<path class="added" d="M460 142H425" marker-end="url(#arrow)"/>
<path class="same" d="M235 142H200" marker-end="url(#arrow)"/>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

## 主要変更 1: IPv4 wildcard を host の代替にする

固定範囲の `"auto"` と、範囲を問わず `"fallback"` では、IPv4 wildcard は「host ソケットが STUN への経路を担当していないとき」だけ開く fallback になりました。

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
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:270" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① host bind</text><text x="20" y="55">ipv4HostBinds</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:695" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② 抑制の判定</text><text x="245" y="55">hostsCoverRoute</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ host が STUN 問合せ</text><text x="470" y="55">ポート追加なし</text></g>
<g class="box"><rect x="10" y="170" width="190" height="44" rx="6"/><text x="20" y="188">candidatePromises</text><text x="20" y="205">IPv4 family</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:918" tabindex="0"><rect x="460" y="170" width="190" height="44" rx="6"/><text x="470" y="188">④ wildcard を開く</text><text x="470" y="205">gatherWildcardReflexive</text></g>
<path class="added" d="M105 170V64" marker-end="url(#arrow)"/>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="removed" d="M200 205H460" marker-end="url(#arrow)"/>
<text x="215" y="224">常に並行して bind（削除）</text>
<path class="added" d="M330 64V180H460" marker-end="url(#arrow)"/>
<text x="340" y="112">bind 0 件か経路が担当外</text>
<path class="same" d="M200 185H460" marker-end="url(#arrow)"/>
<text x="215" y="156">always・範囲なし auto</text>
<path class="same" d="M555 170V64" marker-end="url(#arrow)"/>
<text x="470" y="122">STUN 問合せ</text>
<g transform="translate(10 285)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① 新規の IPv4 host ソケットごとに、bind したアドレス（失敗なら `undefined`）を返す Promise を `ipv4HostBinds` に積みます。
[packages/ice/src/candidateGatherer.ts:270](review-diff:packages/ice/src/candidateGatherer.ts:270)

② `family === 4` で、ポリシーが `fallback` か、固定範囲のある `auto` のときに判定します。対象は、新しく bind したソケットと、ICE restart で保持したソケットです。

| host ソケットの状態 | IPv4 wildcard |
| --- | --- |
| 1 つも bind できていない | 開く（経路の確認を待たない） |
| 経路の送信元アドレスに bind したものがある | 開かない |
| `0.0.0.0` に bind したものがある（`iceAdditionalHostAddresses`） | 開かない（OS がどの経路も選べる） |
| 経路の送信元が、どの host ソケットとも違う | **開く** |
| 経路が不明（名前解決の失敗、経路なし） | 開かない（ポートの節約を優先） |

経路の送信元は、host 候補の優先度に使っていた既存の調査結果（`defaultRoutes`）を使い回します。パケットは送りません。判定の後に世代が古くなっていれば `stale` を返します。
[packages/ice/src/candidateGatherer.ts:66](review-diff:packages/ice/src/candidateGatherer.ts:66) / [packages/ice/src/candidateGatherer.ts:695](review-diff:packages/ice/src/candidateGatherer.ts:695) / [packages/ice/src/candidateGatherer.ts:726](review-diff:packages/ice/src/candidateGatherer.ts:726)

③ 抑制した場合、STUN への問い合わせは host ソケットが行います。抑制した経路も `settlingStunServers` を通るため、701 の集計では `skipped` として数え終わります。

④ ②の表で「開く」になった場合に wildcard を開きます。IPv6 wildcard はこの判定を通りません。IPv6 の host ソケットは STUN を問い合わせないので、抑制すると IPv6 の srflx が失われるためです。
[packages/ice/src/candidateGatherer.ts:918](review-diff:packages/ice/src/candidateGatherer.ts:918)

確認方法は次のテストです。

- 6 ポートを 3 agent で分ける（順次と並行）: [packages/ice/tests/ice/fixed-port-range.test.ts:114](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:114)
- 開く条件の一覧と 2 種類の fallback: [packages/ice/tests/ice/fixed-port-range.test.ts:152](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:152) / [packages/ice/tests/ice/fixed-port-range.test.ts:203](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:203) / [packages/ice/tests/ice/fixed-port-range.test.ts:219](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:219)
- 経路が担当外・不明・IPv6 だけのとき: [packages/ice/tests/ice/fixed-port-range.test.ts:259](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:259)
- ICE restart 前に経路が移ったとき: [packages/ice/tests/ice/fixed-port-range.test.ts:500](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:500)
- 経路の確認を待つのは host を bind できたときだけ: [packages/ice/tests/ice/fixed-port-range.test.ts:293](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:293)
- IPv6 と Dual Stack: [packages/ice/tests/ice/fixed-port-range.test.ts:425](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:425) / [packages/ice/tests/ice/fixed-port-range.test.ts:445](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:445)
- ICE restart と close 後のポート解放: [packages/ice/tests/ice/fixed-port-range.test.ts:468](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:468)

差分は [packages/ice/src/candidateGatherer.ts:270](review-diff:packages/ice/src/candidateGatherer.ts:270)、[packages/ice/src/candidateGatherer.ts:66](review-diff:packages/ice/src/candidateGatherer.ts:66)、[packages/ice/src/candidateGatherer.ts:695](review-diff:packages/ice/src/candidateGatherer.ts:695)、[packages/ice/src/candidateGatherer.ts:918](review-diff:packages/ice/src/candidateGatherer.ts:918) の順に読むと流れを追えます。

## 主要変更 2: wildcard の開き方を選ぶ 3 値のオプション

ICE の `wildcardStunSocket` と WebRTC の `iceWildcardStunSocket` を追加しました。公開 API の追加です。

| 値 | 固定範囲あり | 固定範囲なし |
| --- | --- | --- |
| `"auto"`（既定） | `"fallback"` と同じ | `"always"` と同じ |
| `"always"` | 常に開く | 常に開く |
| `"fallback"` | host が経路を担当しないときだけ開く | 同じ |

`"fallback"` は、範囲を指定せずに UDP ソケットを transport ごとに 1 つ減らしたい場合の選択肢です。残る制約（主要変更 4）も範囲ありの `"auto"` と同じです。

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1071" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① PeerConfig</text><text x="20" y="55">既定値 auto</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:244" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">② ICE へ受け渡し</text><text x="245" y="55">wildcardStunSocket</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:692" tabindex="0"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">③ ipv4OnlyAsFallback</text><text x="470" y="55">fallback か範囲あり auto</text></g>
<g class="box"><rect x="460" y="100" width="190" height="44" rx="6"/><text x="470" y="118">④ 従来どおり開く</text><text x="470" y="135">IPv4 wildcard</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="same" d="M555 64V100" marker-end="url(#arrow)"/>
<text x="330" y="92">always / 範囲なし auto</text>
<g transform="translate(10 150)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① `PeerConfig` に型と説明を追加し、既定値を `auto` にしました。
[packages/webrtc/src/api/peerConfig.ts:196](review-diff:packages/webrtc/src/api/peerConfig.ts:196) / [packages/webrtc/src/api/peerConfig.ts:1071](review-diff:packages/webrtc/src/api/peerConfig.ts:1071)

② `SecureTransportManager` が ICE の options に渡します。`setConfiguration()` で変えた値は、その後に作る transport にだけ効きます。
[packages/webrtc/src/secureTransportManager.ts:244](review-diff:packages/webrtc/src/secureTransportManager.ts:244)

③ `CandidateGatherer` は、`fallback` か、`portRange` のある `auto` のときだけ抑制を検討します。型と契約は `IceOptions` にあります。
[packages/ice/src/iceBase.ts:829](review-diff:packages/ice/src/iceBase.ts:829) / [packages/ice/src/candidateGatherer.ts:692](review-diff:packages/ice/src/candidateGatherer.ts:692)

④ `always` か、範囲なしの `auto` では、host の bind を待たずに wildcard を開きます。

確認方法は [packages/ice/tests/ice/fixed-port-range.test.ts:152](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:152) と [packages/webrtc/tests/transport/icePortRange.test.ts:132](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:132) です。範囲なしの `auto` と `fallback` は [packages/webrtc/tests/transport/icePortRange.test.ts:157](review-diff:packages/webrtc/tests/transport/icePortRange.test.ts:157)、範囲なしの `fallback` が相手の候補を見て後から開く動作は [packages/ice/tests/ice/fixed-port-range.test.ts:628](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:628) です。利用者向けの説明は [packages/webrtc/README.md:365](review-diff:packages/webrtc/README.md:365) にあり、必要ポート数の数え方も書かれています。差分は [packages/webrtc/src/api/peerConfig.ts:196](review-diff:packages/webrtc/src/api/peerConfig.ts:196)、[packages/webrtc/src/secureTransportManager.ts:244](review-diff:packages/webrtc/src/secureTransportManager.ts:244)、[packages/ice/src/iceBase.ts:829](review-diff:packages/ice/src/iceBase.ts:829) の順です。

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
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:52" tabindex="0"><rect x="10" y="90" width="190" height="44" rx="6"/><text x="20" y="108">① wildcard の結果</text><text x="20" y="125">WildcardState</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:865" tabindex="0"><rect x="235" y="90" width="190" height="44" rx="6"/><text x="245" y="108">② representative</text><text x="245" y="125">待つ対象を選ぶ</text></g>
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
[packages/ice/src/candidateGatherer.ts:52](review-diff:packages/ice/src/candidateGatherer.ts:52)

② 既定経路の host ソケットがあるか、IPv4 wildcard が `bound` なら、既定経路の問い合わせを代表にします。
[packages/ice/src/candidateGatherer.ts:865](review-diff:packages/ice/src/candidateGatherer.ts:865)

③ 代表以外の問い合わせは背景で続きます。

④ wildcard を開かず、既定経路の host ソケットもない場合は、全 host の問い合わせを待ちます。経路が不明なときと、`0.0.0.0` に bind した host だけのときが該当します。`setLocalDescription()` の待ち時間は、最大で `iceStunGatherTimeout` まで延びる可能性があります。

確認方法は、無応答の STUN server を使う [packages/ice/tests/ice/fixed-port-range.test.ts:404](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:404) と、host から STUN に届かない場合の [packages/ice/tests/ice/fixed-port-range.test.ts:372](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:372) です。差分は [packages/ice/src/candidateGatherer.ts:52](review-diff:packages/ice/src/candidateGatherer.ts:52)、[packages/ice/src/candidateGatherer.ts:726](review-diff:packages/ice/src/candidateGatherer.ts:726)、[packages/ice/src/candidateGatherer.ts:865](review-diff:packages/ice/src/candidateGatherer.ts:865) の順です。

## 主要変更 4: 相手の候補が届いた時点で wildcard を開く

抑制した後でも、相手の候補への経路を host ソケットが担当していなければ wildcard を開きます。候補を知った時期によって動作が変わります。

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
<svg class="flow" viewBox="0 0 660 270" role="img" aria-label="相手の候補への経路を見て wildcard を開く流れの Before / After">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">STUN への経路は担当</text><text x="20" y="55">1章の判定で抑制</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1039" tabindex="0"><rect x="235" y="20" width="190" height="44" rx="6"/><text x="245" y="38">① 収集中に既知の候補</text><text x="245" y="55">hasUncoveredRemote</text></g>
<g class="box"><rect x="460" y="20" width="190" height="44" rx="6"/><text x="470" y="38">wildcard を開く</text><text x="470" y="55">srflx を通知する</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1066" tabindex="0"><rect x="235" y="120" width="190" height="44" rx="6"/><text x="245" y="138">② 後から届いた候補</text><text x="245" y="155">openForRemotePath</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1093" tabindex="0"><rect x="460" y="120" width="190" height="44" rx="6"/><text x="470" y="138">wildcard を開く</text><text x="470" y="155">確認だけ、通知しない</text></g>
<g class="box"><rect x="10" y="120" width="190" height="44" rx="6"/><text x="20" y="138">接続できない</text><text x="20" y="155">相手へ届く経路がない</text></g>
<path class="added" d="M200 42H235" marker-end="url(#arrow)"/>
<path class="added" d="M425 42H460" marker-end="url(#arrow)"/>
<path class="added" d="M330 64V120" marker-end="url(#arrow)"/>
<path class="added" d="M425 142H460" marker-end="url(#arrow)"/>
<path class="removed" d="M105 64V120" marker-end="url(#arrow)"/>
<text x="340" y="96">担当外の候補なし</text>
<g transform="translate(10 220)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

| 候補を知った時期 | 主な場面 | 動作 |
| --- | --- | --- |
| ① 収集中にもう分かっている | こちらが answer 側 | 通常どおり開き、srflx を相手に通知する |
| ② 収集の後に届いた | こちらが offer 側 | 開いて接続確認だけに使う。候補は通知せず、相手は確認パケットから prflx として学習する |

対象は IPv4 / UDP の候補で、ペアが選ばれるまでです。`0.0.0.0` に bind した host があれば開きません。候補がいくつ届いてもソケットは 1 つです。
[packages/ice/src/candidateGatherer.ts:732](review-diff:packages/ice/src/candidateGatherer.ts:732) / [packages/ice/src/candidateGatherer.ts:1024](review-diff:packages/ice/src/candidateGatherer.ts:1024) / [packages/ice/src/candidateGatherer.ts:1039](review-diff:packages/ice/src/candidateGatherer.ts:1039) / [packages/ice/src/candidateGatherer.ts:1066](review-diff:packages/ice/src/candidateGatherer.ts:1066) / [packages/ice/src/candidateGatherer.ts:1093](review-diff:packages/ice/src/candidateGatherer.ts:1093)

`Connection` 側では、候補をペアにする処理の最後で②を呼びます。開いている間はチェックのスケジュールを終えないので、「全経路が失敗」と早く判定しません。空きポートがなければ開かず、従来どおり失敗します。
[packages/ice/src/ice.ts:4595](review-diff:packages/ice/src/ice.ts:4595) / [packages/ice/src/ice.ts:4155](review-diff:packages/ice/src/ice.ts:4155) / [packages/ice/src/ice.ts:2416](review-diff:packages/ice/src/ice.ts:2416)

確認方法は次のテストです。

- 後から開いて接続し、通知しない: [packages/ice/tests/ice/fixed-port-range.test.ts:590](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:590)
- 収集前に分かっていれば srflx を通知する: [packages/ice/tests/ice/fixed-port-range.test.ts:650](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:650)
- 開かない条件: [packages/ice/tests/ice/fixed-port-range.test.ts:664](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:664) / [packages/ice/tests/ice/fixed-port-range.test.ts:691](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:691) / [packages/ice/tests/ice/fixed-port-range.test.ts:711](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:711)
- ソケットの共有と ICE restart での保持: [packages/ice/tests/ice/fixed-port-range.test.ts:728](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:728)
- 早く失敗と判定しない、空きポートなし、close: [packages/ice/tests/ice/fixed-port-range.test.ts:757](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:757) / [packages/ice/tests/ice/fixed-port-range.test.ts:787](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:787) / [packages/ice/tests/ice/fixed-port-range.test.ts:806](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:806)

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

この表は、相手の候補を見る変更（主要変更 4）を加える前に測った値です。加えた後は、試験をリポジトリに入れて測り直しました（`cd e2e && npm run test:sim:netns:ice`、CI 対象外）。

### 経路の分割（STUN は `eth0`、相手への経路だけ `veth*`）

「変更前」は主要変更 4 を加える前のコードです。

| 相手の場所 | こちらの役割 | develop | 変更前 | 現在 |
| --- | --- | --- | --- | --- |
| `veth*` 側の LAN | offer | 2/2 | **0/2** | 10/10 |
| `veth*` 側の LAN | answer | 2/2 | **0/2** | 10/10 |
| NAT なしの公開アドレス | offer | 2/2 | **0/2** | 10/10 |
| NAT なしの公開アドレス | answer | 2/2 | **0/2** | 10/10 |
| port-restricted NAT の配下 | answer | 2/2 | **0/2** | 10/10 |
| **port-restricted NAT の配下** | **offer** | 2/2 | **0/2** | **0/10** |
| 公開アドレス、6 ポートに 3 transport | offer / answer | 8/8 | **0/8** | 20/20 |

相手は werift と Chromium の合計です。Pion v4.0.0 と werift 0.29.4 も経路の分割 6 種類を 3 回ずつ試し、同じ結果でした（最後の制約だけ 0/3、ほかは 3/3）。

### 範囲の使い切りと、以前直した環境

| 環境 | 現在（werift + Chromium） |
| --- | --- |
| 3 ポートに 3 transport | 10/10（develop と `always` は 0/2） |
| 6 ポートに 3 transport | 10/10 |
| 外への経路が `veth*` だけ | 10/10 |
| `veth*` へ移って ICE restart | 10/10 |

### 相手が port-restricted NAT の配下にいるとき

後から開いたソケットの住所は相手に伝えないので、offer 側では相手の NAT が確認パケットを捨てます。回避できるかどうかは、2 つの経路の公開アドレスが同じかで決まります。

| 出口の NAT | こちらの役割 | `auto` | `auto` + 失敗後の ICE restart | `always` | TURN（`auto`） |
| --- | --- | --- | --- | --- | --- |
| 両経路で共通 | offer | 0/10 | **10/10** | 2/2 | 未測定 |
| 経路ごとに別 | offer | 0/6 | 0/4 | 0/4 | **10/10** |
| 経路ごとに別 | answer | 0/6 | 0/4 | 0/4 | **10/10** |

- **ICE restart**: 開いたソケットは restart 後も残り、次の offer に候補が載ります。
- **出口が別の場合**: STUN で得られるのは `eth0` 側の公開アドレスです。相手に届くパケットは別のアドレスから来るので、どのポリシーでも捨てられます。この変更による後退ではありません（`always` は従来と同じソケット構成です）。
- **ICE restart と出口が別の組み合わせ**は、リポジトリに入れていない一時的な試験の値です。

Pion は非 BUNDLE の 3 transport に接続できず、ポートに余裕のある develop でも同じだったため、表から除きました。

### 3 値化の後の確認

最新の develop を取り込んだコードで、値と範囲の有無を変えて測りました。相手は werift と Chromium、各 2 回です。すべて期待どおりでした。

| 環境 | 範囲あり `auto` | 範囲なし `fallback` | 範囲なし `auto` |
| --- | --- | --- | --- |
| 経路の分割（offer 側で相手が port-restricted NAT の配下を除く） | 28/28 | 28/28 | 28/28 |
| 経路の分割、offer 側で相手が port-restricted NAT の配下 | **0/4** | **0/4** | 4/4 |
| 同上、失敗後の ICE restart | 4/4 | 4/4 | 対象外 |
| NAT 配下 1 NIC、外への経路が `veth*` だけ、`veth*` へ移って ICE restart | 12/12 | 12/12 | 未測定 |
| 3 ポートに 3 transport | 4/4 | 対象外 | 対象外 |

## 判断理由

- **IPv4 だけを抑制する**: 先行 PR #941 の方式は IPv6 host があると IPv6 wildcard も抑制し、IPv6 の srflx を失います。
- **経路の確認を加える**: bind の結果だけでは、上の表の 2 つの環境で接続できなくなります。チケットの 2.1 は当初「bind の結果だけで判定」でしたが、この結果を受けて更新しました。
- **経路が不明なら開かない**: 必要と分かった経路にだけポートを使います。逆にすると、DNS の失敗だけで枯渇が再発します。
- **STUN 失敗後に wildcard を開き直さない**: ポート枯渇が再発します。届かない場合は 701 を通知します。
- **後から開いたソケットの候補は通知しない**: 収集完了を通知した後に新しい候補を送ると、相手や signaling の前提を崩します。代わりに、NAT 配下の相手には届かない場合が残ります。
- **オプションを用意する**: 残る制約に当たる利用者が、範囲を広げて従来の経路を使えます。
- **範囲なしの既定は `"always"` 相当**: ポートを節約する理由が弱いので、接続できる経路の多さを優先します。節約したい利用者は `"fallback"` を選べます。
- **グローバル割当器は作らない**: チケットの要求外です。並行 bind は回帰テスト [packages/common/tests/transport.test.ts:352](review-diff:packages/common/tests/transport.test.ts:352) で確認しており、`findPort` 自体は変更していません。

## レビュアーが確認すべき点・リスク

- **経路の分割には接続できない組み合わせが残ります**: 相手が port-restricted NAT の配下で、こちらが offer 側の場合（最初の接続だけ）か、2 つの経路の公開アドレスが違う場合（TURN が必要）と、相手の場所が候補に現れない場合です。別のローカルアドレスへの DNAT も対象外です。README と changelog（[changelog.md:75](review-diff:changelog.md:75)）に書いてあります。
- **`veth*` 経由の環境では 1 ポート多く必要です**: wildcard を開くため、transport ごとに 1 ポート増えます。狭い範囲では枯渇する可能性が残ります。
- **相手の候補によってポートを 1 つ多く使います**: 担当外の候補が 1 つでもあれば、使わない経路でも開きます。相手の私的アドレスがローカルの `vmnet*` などの網と重なる場合も含みます。余裕のない範囲では、ほかの接続と取り合いになります。
- **pranswer の間は開きません**: 仮のチェックリストは対象外で、最終の answer を受けてから開きます。
- **経路の確認を待つ分、wildcard を開くのが遅れることがあります**: 1 回の調査は、名前解決と経路の確認にそれぞれ最大 1 秒です。
- **名前解決が 1 秒を超えると経路は不明になります**: その回の収集では wildcard を開きません。
- **経路上の host が STUN に届くとは限りません**: 届かない場合、`fallback` と範囲ありの `auto` では srflx が得られず 701 になります。
- **fallback で開いた wildcard は保持されます**: 範囲に余りがないと、restart 後も host 候補が増えません。develop と同じ挙動です。
- **README の版番号**: `v0.29.5` より前を従来動作と書いています。リリース版を変える場合は直してください。
- **この変更専用の PBT はありません**: restart をまたぐ組み合わせは例示テストだけです。既存の PBT（deep）は成功しています。

## 検証結果

| 検証 | 結果 |
| --- | --- |
| [packages/ice/tests/ice/fixed-port-range.test.ts:113](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:113) | 37 件成功（リトライなし） |
| 3 値化の変異確認 2 種類（`fallback` を無視する、範囲なしの `auto` でも抑制する） | どちらもテストが検出 |
| 主要変更 4 の変異確認 5 種類（失敗判定の待機、既知の候補の確認、`0.0.0.0` の扱い、ソケットの共有、close 後の解放を 1 つずつ壊す） | すべてテストが検出 |
| `npm run ci`（3 値化の後） | 15 ステップ中 14 が成功。失敗は `doc:check` だけ |
| `packages/ice` の `npm run pbt:deep`（3 値化の前） | 失敗 0 |

`doc:check` は、生成 doc の差分が未コミットだと必ず失敗します。`95fc00de0` をコミットした後の再実行では成功しました。3 値化の分は未コミットなので、代わりに 2 回の生成結果が一致することを確認しました。

変異確認では、最初に検出できないものが 2 件ありました。どちらも実際の動作では効いていない余分な条件だったので、コードから消しました。

自動レビューで指摘された「stale 判定を削除しても成功するテスト」（[packages/ice/tests/ice/fixed-port-range.test.ts:340](review-diff:packages/ice/tests/ice/fixed-port-range.test.ts:340)）は、続きの処理を待ってから確かめるように直しました。

未確認の項目は、Firefox、実際の VPN やクラウド環境、パケットロスのある回線、報告者の実機、複数プロセスでの範囲共有、WPT です。
