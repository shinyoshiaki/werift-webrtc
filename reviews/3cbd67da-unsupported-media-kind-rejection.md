---
ide:
  viewer: review-document
  version: 1
  title: "未対応 media kind の m-line だけを拒否する (Issue #985)"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "27b4e728bade99bfe41fbbfd209e6ad285e1f883"
---
# 未対応 media kind の m-line だけを拒否する (Issue #985)

## 概要

remote offer に `audio` / `video` / `application` 以外の m-line(以下「未対応 kind」)が 1 つでもあると、`setRemoteDescription()` が offer 全体を失敗させていました。この変更で、該当する m-line だけを port 0 で拒否し、音声・映像・DataChannel の交渉は続けます(RFC 3264 §6、RFC 9429 §5.3.1)。合わせて、answer の kind が offer と違う場合のエラー名が `InvalidModificationError` から `InvalidAccessError` に変わります。

この文書の差分リンクは実装コミット `27b4e728b` の行番号です。比較の起点は develop `09e274a6d` です。

## 全体マップ

箱の番号は章の番号です。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 200" width="100%" role="img" aria-label="変更の全体マップ">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:446" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">1. parseSdp</text><text x="18" y="55">offer の解析</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:22" tabindex="0"><rect x="240" y="20" width="200" height="44" rx="6"/><text x="248" y="38">3. groupTagOf</text><text x="248" y="55">BUNDLE tag の選択</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:55" tabindex="0"><rect x="470" y="20" width="200" height="44" rx="6"/><text x="478" y="38">4. candidateCarrierOf</text><text x="478" y="55">ICE 候補の届け先</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051" tabindex="0"><rect x="10" y="110" width="200" height="44" rx="6"/><text x="18" y="128">2. buildOfferSdp</text><text x="18" y="145">次の offer と位置の再利用</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:581" tabindex="0"><rect x="240" y="110" width="200" height="44" rx="6"/><text x="248" y="128">5. validateSections</text><text x="248" y="145">answer の照合</text></g>
<path class="added" d="M210 42H240" marker-end="url(#m0)"/>
<path class="added" d="M440 42H470" marker-end="url(#m0)"/>
<path class="same" d="M110 64V110" marker-end="url(#m0)"/>
<path class="same" d="M210 132H240" marker-end="url(#m0)"/>
<line class="same" x1="10" y1="186" x2="34" y2="186"/><text x="40" y="190">変わらない</text><line class="removed" x1="130" y1="186" x2="154" y2="186"/><text x="160" y="190">消えた経路</text><line class="added" x1="250" y1="186" x2="274" y2="186"/><text x="280" y="190">足した経路</text>
</svg>

[packages/webrtc/src/sdpManager.ts:446](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:446) ・ [packages/webrtc/src/negotiation/unsupportedMedia.ts:22](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:22) ・ [packages/webrtc/src/negotiation/unsupportedMedia.ts:55](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:55) ・ [packages/webrtc/src/sdpManager.ts:1051](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051) ・ [packages/webrtc/src/sdpManager.ts:581](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:581)

## 1. 未対応 m-line だけを拒否する

**結論:** remote offer の解析時に内部の port を 0 にし、あとは既存の「port 0 = 拒否」の処理に任せます。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 210" width="100%" role="img" aria-label="offer 受理の Before / After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:201" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① parse</text><text x="18" y="55">sdp.ts:201</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:446" tabindex="0"><rect x="240" y="20" width="200" height="44" rx="6"/><text x="248" y="38">② reject</text><text x="248" y="55">sdpManager.ts:446</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:commit:27b4e728b:268" tabindex="0"><rect x="470" y="20" width="200" height="44" rx="6"/><text x="478" y="38">③ validate</text><text x="478" y="55">descriptionValidation</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:200" tabindex="0"><rect x="470" y="120" width="200" height="44" rx="6"/><text x="478" y="138">④ associate</text><text x="478" y="155">remoteMediaApplication:200</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:719" tabindex="0"><rect x="240" y="120" width="200" height="44" rx="6"/><text x="248" y="138">⑤ answer / SDP 出力</text><text x="248" y="155">port 0 / offeredPort</text></g>
<g class="box"><rect x="10" y="120" width="200" height="44" rx="6"/><text x="18" y="138">throw</text><text x="18" y="155">offer 全体が失敗</text></g>
<path class="added" d="M210 42H240" marker-end="url(#m1)"/>
<path class="added" d="M440 42H470" marker-end="url(#m1)"/>
<path class="added" d="M570 64V120" marker-end="url(#m1)"/>
<path class="added" d="M470 142H440" marker-end="url(#m1)"/>
<path class="removed" d="M520 64V94H110V120" marker-end="url(#m1)"/>
<text x="130" y="88">Unsupported media kind</text>
<line class="same" x1="10" y1="196" x2="34" y2="196"/><text x="40" y="200">変わらない</text><line class="removed" x1="130" y1="196" x2="154" y2="196"/><text x="160" y="200">消えた経路</text><line class="added" x1="250" y1="196" x2="274" y2="196"/><text x="280" y="200">足した経路</text>
</svg>

① [packages/webrtc/src/sdp.ts:201](review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:201): m-line の proto は、未対応 kind に限り任意の token(`udp`、`TCP/MRCPv2` など)を受け付けます。以前はこれらが `m line not found` で失敗していました。対応 kind の proto は `[A-Z/]+` のままです。

② [packages/webrtc/src/sdpManager.ts:446](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:446): remote offer の未対応 m-line の port を 0 にし、受信した非ゼロ port を `offeredPort`([packages/webrtc/src/sdp.ts:691](review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:691))に残します。bundle-only は受信 port 0 として扱います。kind の判定は [packages/webrtc/src/const.ts:35](review-diff:packages/webrtc/src/const.ts:commit:27b4e728b:35) の 1 か所です。呼び出し位置は [packages/webrtc/src/sdpManager.ts:376](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:376) で、`acceptBundleOnlyMedia` の後です。

③ [packages/webrtc/src/negotiation/descriptionValidation.ts:268](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:commit:27b4e728b:268): port を見ずに `OperationError` を投げていた分岐を削除しました。

④ [packages/webrtc/src/negotiation/remoteMediaApplication.ts:200](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:200): transceiver を持たない entry を返します。transceiver、ICE / DTLS / SCTP transport、`track` イベントは作られません。

⑤ [packages/webrtc/src/sdp.ts:719](review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:719): `remoteDescription.sdp` は受信した port を出力します。answer は変更していない既存の port 0 の分岐を通り、同じ kind、proto、位置、MID を port 0 で返して BUNDLE group から外します。

**確認方法:** [packages/webrtc/tests/issue/985.test.ts:100](review-file:packages/webrtc/tests/issue/985.test.ts:100)(位置ごとの拒否)、[packages/webrtc/tests/issue/985.test.ts:135](review-file:packages/webrtc/tests/issue/985.test.ts:135)(proto)、[packages/webrtc/tests/issue/985.test.ts:168](review-file:packages/webrtc/tests/issue/985.test.ts:168)(接続と再交渉)。

**差分の読み順:** [packages/webrtc/src/sdp.ts:201](review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:201) → [packages/webrtc/src/sdpManager.ts:376](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:376) → [packages/webrtc/src/sdpManager.ts:446](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:446) → [packages/webrtc/src/negotiation/descriptionValidation.ts:268](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:commit:27b4e728b:268) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:200](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:200) → [packages/webrtc/src/sdp.ts:719](review-diff:packages/webrtc/src/sdp.ts:commit:27b4e728b:719)

## 2. 拒否した位置を再利用する

**結論:** 未対応 kind の位置は持ち主の transceiver がないため、audio と video のどちらも使えます。同じ kind の停止位置を先に埋めます。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 210" width="100%" role="img" aria-label="位置の再利用の Before / After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:858" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① buildOfferSdp</text><text x="18" y="55">sdpManager.ts:858</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051" tabindex="0"><rect x="240" y="20" width="200" height="44" rx="6"/><text x="248" y="38">② 同じ kind の停止位置</text><text x="248" y="55">sdpManager.ts:1051</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051" tabindex="0"><rect x="470" y="20" width="200" height="44" rx="6"/><text x="478" y="38">③ 未対応 kind の位置</text><text x="478" y="55">audio / video 共通</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:991" tabindex="0"><rect x="240" y="120" width="200" height="44" rx="6"/><text x="248" y="138">④ 予約済み位置の確定</text><text x="248" y="155">sdpManager.ts:991</text></g>
<g class="box"><rect x="470" y="120" width="200" height="44" rx="6"/><text x="478" y="138">末尾に追加</text><text x="478" y="155">m-line が増える</text></g>
<path class="same" d="M210 42H240" marker-end="url(#m2)"/>
<path class="added" d="M440 42H470" marker-end="url(#m2)"/>
<path class="added" d="M570 64V94H340V120" marker-end="url(#m2)"/>
<path class="removed" d="M400 64V104H570V120" marker-end="url(#m2)"/>
<line class="same" x1="10" y1="196" x2="34" y2="196"/><text x="40" y="200">変わらない</text><line class="removed" x1="130" y1="196" x2="154" y2="196"/><text x="160" y="200">消えた経路</text><line class="added" x1="250" y1="196" x2="274" y2="196"/><text x="280" y="200">足した経路</text>
</svg>

① [packages/webrtc/src/sdpManager.ts:858](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:858): 再利用先の割り当てを先にまとめて計算します。`recycled.mid ??=`([packages/webrtc/src/sdpManager.ts:867](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:867))により、MID をすでに持つ transceiver は MID を保ちます。

② [packages/webrtc/src/sdpManager.ts:1051](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051): 停止または消滅した audio / video の位置は、従来どおり同じ kind だけが使います(#705 の設計)。

③ 同じ関数の後半で、残った transceiver に未対応 kind の位置を割り当てます。別の transceiver が予約した位置は、その transceiver に残します。予約した位置が同じ kind の別の transceiver に渡った場合は、空いている未対応位置へ移ります。DataChannel はこの位置を使いません。

④ [packages/webrtc/src/sdpManager.ts:991](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:991): `addTransceiver()` 時に予約した位置が未対応 kind でも確定できるようにしました。チケットの試作では、ここを直さないと末尾に追加されました。

**確認方法:** [packages/webrtc/tests/issue/985.test.ts:303](review-file:packages/webrtc/tests/issue/985.test.ts:303)、[packages/webrtc/tests/issue/985.test.ts:360](review-file:packages/webrtc/tests/issue/985.test.ts:360)、[packages/webrtc/tests/issue/985.test.ts:406](review-file:packages/webrtc/tests/issue/985.test.ts:406)、[packages/webrtc/tests/issue/985.test.ts:438](review-file:packages/webrtc/tests/issue/985.test.ts:438)、[packages/webrtc/tests/issue/985.test.ts:475](review-file:packages/webrtc/tests/issue/985.test.ts:475)(相手側の再利用)。

**差分の読み順:** [packages/webrtc/src/sdpManager.ts:858](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:858) → [packages/webrtc/src/sdpManager.ts:1051](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051) → [packages/webrtc/src/sdpManager.ts:867](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:867) → [packages/webrtc/src/sdpManager.ts:991](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:991)

## 3. 未対応 m-line が BUNDLE tag でも transport を保つ

**結論:** 先頭の MID が未対応 kind なら、answer で tag にできる残りの member を tag とみなします。

develop では offer 全体が失敗するため、下図の「消えた経路」は、port 0 にするだけの試作で起きた動きです(接続後の再 offer で映像が新しい ICE transport に移り、ufrag が変わりました)。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 200" width="100%" role="img" aria-label="BUNDLE tag 選択の Before / After">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/bundleTopology.ts:commit:27b4e728b:83" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① bundleTagOf</text><text x="18" y="55">bundleTopology.ts:83</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:22" tabindex="0"><rect x="240" y="20" width="200" height="44" rx="6"/><text x="248" y="38">② groupTagOf</text><text x="248" y="55">unsupportedMedia.ts:22</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:329" tabindex="0"><rect x="470" y="20" width="200" height="44" rx="6"/><text x="478" y="38">③ 共有 transport を維持</text><text x="478" y="55">RemoteMediaApplication</text></g>
<g class="box"><rect x="470" y="110" width="200" height="44" rx="6"/><text x="478" y="128">新しい ICE transport</text><text x="478" y="145">ufrag が変わる</text></g>
<path class="added" d="M210 42H240" marker-end="url(#m3)"/>
<path class="added" d="M440 42H470" marker-end="url(#m3)"/>
<path class="removed" d="M110 64V132H470" marker-end="url(#m3)"/>
<text x="140" y="125">items[0] をそのまま tag にする</text>
<line class="same" x1="10" y1="186" x2="34" y2="186"/><text x="40" y="190">変わらない</text><line class="removed" x1="130" y1="186" x2="154" y2="186"/><text x="160" y="190">消えた経路</text><line class="added" x1="250" y1="186" x2="274" y2="186"/><text x="280" y="190">足した経路</text>
</svg>

① [packages/webrtc/src/negotiation/bundleTopology.ts:83](review-diff:packages/webrtc/src/negotiation/bundleTopology.ts:commit:27b4e728b:83): `group.items[0]` の直接参照をやめ、`groupTagOf` に委ねます。

② [packages/webrtc/src/negotiation/unsupportedMedia.ts:22](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:22): 先頭が対応 kind なら従来どおりです。未対応なら、port が 0 でない対応 kind の member を選び、bundle-only でないものを優先します(RFC 8843 §7.3.1)。該当がなければ元の先頭を返します。

③ [packages/webrtc/src/negotiation/remoteMediaApplication.ts:329](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:329) と [packages/webrtc/src/negotiation/remoteMediaApplication.ts:360](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:360): transport を決める 2 か所も同じ tag を使います。

**確認方法:** [packages/webrtc/tests/issue/985.test.ts:270](review-file:packages/webrtc/tests/issue/985.test.ts:270)。

**差分の読み順:** [packages/webrtc/src/negotiation/unsupportedMedia.ts:22](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:22) → [packages/webrtc/src/negotiation/bundleTopology.ts:83](review-diff:packages/webrtc/src/negotiation/bundleTopology.ts:commit:27b4e728b:83) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:329](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:329) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:360](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:360)

## 4. tag に載った ICE 候補を失わない

**結論:** 未対応 m-line の候補と end-of-candidates は、group の接続パラメータを決める m-line と ufrag が同じ場合に、その共有 transport へ渡します。違う場合は SDP に記録するだけです。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 250" width="100%" role="img" aria-label="ICE 候補の届け先の Before / After">
<defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:604" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① SDP 内の候補</text><text x="18" y="55">remoteMediaApplication</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:639" tabindex="0"><rect x="10" y="80" width="200" height="44" rx="6"/><text x="18" y="98">② addIceCandidate</text><text x="18" y="115">secureTransportManager</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:commit:27b4e728b:260" tabindex="0"><rect x="10" y="140" width="200" height="44" rx="6"/><text x="18" y="158">③ 保留中 / 確定時</text><text x="18" y="175">remoteCandidates.ts:260</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:55" tabindex="0"><rect x="250" y="80" width="200" height="44" rx="6"/><text x="258" y="98">④ candidateCarrierOf</text><text x="258" y="115">unsupportedMedia.ts:55</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:615" tabindex="0"><rect x="470" y="80" width="200" height="44" rx="6"/><text x="478" y="98">⑤ 共有 transport</text><text x="478" y="115">重複は 1 回だけ</text></g>
<g class="box"><rect x="470" y="160" width="200" height="44" rx="6"/><text x="478" y="178">候補が届かない</text><text x="478" y="195">記録もしくは消失</text></g>
<path class="added" d="M210 42H350V80" marker-end="url(#m4)"/>
<path class="added" d="M210 102H250" marker-end="url(#m4)"/>
<path class="added" d="M210 162H350V124" marker-end="url(#m4)"/>
<path class="added" d="M450 102H470" marker-end="url(#m4)"/>
<path class="removed" d="M110 184V200H470V190" marker-end="url(#m4)"/>
<text x="230" y="215">未対応 m-line 自身の transport を探す</text>
<line class="same" x1="10" y1="236" x2="34" y2="236"/><text x="40" y="240">変わらない</text><line class="removed" x1="130" y1="236" x2="154" y2="236"/><text x="160" y="240">消えた経路</text><line class="added" x1="250" y1="236" x2="274" y2="236"/><text x="280" y="240">足した経路</text>
</svg>

この章の「消えた経路」も試作の動きです。SDP 内の候補も trickle の候補も、transport に 1 つも届きませんでした。

① [packages/webrtc/src/negotiation/remoteMediaApplication.ts:604](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:604): carrier の m-line の処理で、そこに紐づく未対応 m-line の候補も追加します。紐づけは [packages/webrtc/src/negotiation/remoteMediaApplication.ts:510](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:510) で作り、end-of-candidates も合わせて判定します([packages/webrtc/src/negotiation/remoteMediaApplication.ts:618](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:618))。

② [packages/webrtc/src/secureTransportManager.ts:639](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:639): trickle の候補は carrier の MID から transport を引きます。

③ [packages/webrtc/src/negotiation/remoteCandidates.ts:260](review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:commit:27b4e728b:260): re-offer や pranswer の保留中の経路は carrier の MID を使います。初回の pending remote を有効化する経路は [packages/webrtc/src/negotiation/transportActivation.ts:187](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:commit:27b4e728b:187) です。

④ [packages/webrtc/src/negotiation/unsupportedMedia.ts:55](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:55): 対応 kind なら自分自身を返します。未対応なら BUNDLE group の member から carrier を選び、ufrag が一致するときだけ返します。`bundlePolicy: "disable"` では返しません。

⑤ [packages/webrtc/src/secureTransportManager.ts:615](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:615): tag と member が同じ候補を繰り返す場合は、transport へ 2 回渡しません([packages/webrtc/src/secureTransportManager.ts:482](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:482)、[packages/webrtc/src/negotiation/remoteCandidates.ts:452](review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:commit:27b4e728b:452))。

**確認方法:** [packages/webrtc/tests/issue/985.test.ts:589](review-file:packages/webrtc/tests/issue/985.test.ts:589)、[packages/webrtc/tests/issue/985.test.ts:627](review-file:packages/webrtc/tests/issue/985.test.ts:627)、[packages/webrtc/tests/issue/985.test.ts:663](review-file:packages/webrtc/tests/issue/985.test.ts:663)(ICE restart)、[packages/webrtc/tests/issue/985.test.ts:696](review-file:packages/webrtc/tests/issue/985.test.ts:696)、[packages/webrtc/tests/issue/985.test.ts:733](review-file:packages/webrtc/tests/issue/985.test.ts:733)。

**差分の読み順:** [packages/webrtc/src/negotiation/unsupportedMedia.ts:55](review-diff:packages/webrtc/src/negotiation/unsupportedMedia.ts:commit:27b4e728b:55) → [packages/webrtc/src/secureTransportManager.ts:606](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:606) → [packages/webrtc/src/secureTransportManager.ts:615](review-diff:packages/webrtc/src/secureTransportManager.ts:commit:27b4e728b:615) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:510](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:510) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:604](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:commit:27b4e728b:604) → [packages/webrtc/src/negotiation/transportActivation.ts:187](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:commit:27b4e728b:187) → [packages/webrtc/src/negotiation/remoteCandidates.ts:260](review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:commit:27b4e728b:260) → [packages/webrtc/src/negotiation/remoteCandidates.ts:452](review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:commit:27b4e728b:452)

## 5. answer の kind 不一致のエラー名

**結論:** remote answer / pranswer の kind が offer と違う場合は `InvalidAccessError` です。拒否することと、状態を変えないことは従来どおりです。

<style>
.f text{font:11px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 680 190" width="100%" role="img" aria-label="エラー名の Before / After">
<defs><marker id="m5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:581" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① validateSections</text><text x="18" y="55">sdpManager.ts:581</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:581" tabindex="0"><rect x="250" y="20" width="200" height="44" rx="6"/><text x="258" y="38">② kind 不一致</text><text x="258" y="55">remote answer / pranswer</text></g>
<g class="box"><rect x="470" y="20" width="200" height="44" rx="6"/><text x="478" y="38">InvalidAccessError</text><text x="478" y="55">状態は変えない</text></g>
<g class="box"><rect x="470" y="100" width="200" height="44" rx="6"/><text x="478" y="118">InvalidModificationError</text><text x="478" y="135">状態は変えない</text></g>
<path class="same" d="M210 42H250" marker-end="url(#m5)"/>
<path class="added" d="M450 42H470" marker-end="url(#m5)"/>
<path class="removed" d="M350 64V122H470" marker-end="url(#m5)"/>
<line class="same" x1="10" y1="176" x2="34" y2="176"/><text x="40" y="180">変わらない</text><line class="removed" x1="130" y1="176" x2="154" y2="176"/><text x="160" y="180">消えた経路</text><line class="added" x1="250" y1="176" x2="274" y2="176"/><text x="280" y="180">足した経路</text>
</svg>

① [packages/webrtc/src/sdpManager.ts:581](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:581): `!isLocal` かつ kind 不一致の判定を、既存の kind / MID 判定の前に足しました。

② 使用中の m-line の kind を変える description、拒否済み m-line を port 9 で受け入れる answer、書き換えた local answer は `InvalidModificationError` のままです。

**確認方法:** [packages/webrtc/tests/issue/985.test.ts:792](review-file:packages/webrtc/tests/issue/985.test.ts:792)、[packages/webrtc/tests/issue/985.test.ts:827](review-file:packages/webrtc/tests/issue/985.test.ts:827)、[packages/webrtc/tests/issue/985.test.ts:864](review-file:packages/webrtc/tests/issue/985.test.ts:864)、[packages/webrtc/tests/issue/985.test.ts:887](review-file:packages/webrtc/tests/issue/985.test.ts:887)。

## 具体例の通し追跡

入力は `a=group:BUNDLE 0 1 2` の offer で、mid 0 が `m=unicorns 9`(候補を持つ tag)、mid 1 が audio、mid 2 が DataChannel、ufrag は共通です。

| 段階 | mid 0 (unicorns) の状態 | 章 |
| --- | --- | --- |
| 解析 | 内部 port 0、`offeredPort` 9 | 1 |
| tag の選択 | mid 1 (audio) が tag になる | 3 |
| 関連付け | transceiver も transport も作らない | 1 |
| ICE 候補 | audio と共有する transport に届く | 4 |
| answer | `m=unicorns 0`、BUNDLE は `1 2` | 1 |
| 次の自分の offer | port 0 で再掲。`addTransceiver("video")` があれば新しい MID で位置を再利用 | 2 |

## 判断理由

- **解析時に port を 0 にする方式。** 各所に未対応 kind の分岐を足す案と比べ、MID の再利用、payload type の安定性、transport の準備、answer 生成にある既存の port 0 判定がそのまま働き、漏れが起きにくいためです。
- **`pendingRejection` に載せない。** codec 不一致の拒否(#705 / #721)は transceiver を作って停止します。未対応 kind は transceiver を作りません。違いは [docs/design/705-media-rejection-and-removetrack.md:62](review-diff:docs/design/705-media-rejection-and-removetrack.md:commit:27b4e728b:62) にまとめています。
- **公開型 `Kind` は広げない。** 追加した `offeredPort` は `@internal` です。
- **`wireMutations.ts` への追加は見送り。** wire 上で kind を書き換えるモデルは必ず拒否になり、「次の正常な交渉で回復する」前提を満たせません。
- **大量の未対応 m-line。** MID の索引を呼び出しごとに 1 回作り、m-line 数の 3 乗にならないようにしました。2000 個の offer をテストしています([packages/webrtc/tests/issue/985.test.ts:759](review-file:packages/webrtc/tests/issue/985.test.ts:759))。

## レビュアーが確認すべき点・リスク

- **挙動の変更。** 失敗していた offer が成功します。失敗を前提に offer を弾いていた利用側は影響を受けます。`getTransceivers()` には拒否した m-line が現れません。
- **エラー名の変更。** `error.name` が `InvalidModificationError` であることに依存するコードは壊れます([changelog.md:32](review-diff:changelog.md:commit:27b4e728b:32))。
- **既存の再利用ロジックの組み替え。** [packages/webrtc/src/sdpManager.ts:1051](review-diff:packages/webrtc/src/sdpManager.ts:commit:27b4e728b:1051) は audio / video だけの session でも通る経路です。予約と MID の引き継ぎを確認してください。
- **ufrag が違う場合。** 初回の `max-compat` offer などでは、未対応 m-line の候補は記録だけで、transport には渡りません。
- **未修正の既存問題。** codec 不一致で拒否した tag の SDP 内の候補は、今も失われます。別 Issue にする判断です。
- **SDP の再出力。** 未対応 m-section の `a=fmtp`、`a=rtcp-fb`、独自属性は `remoteDescription.sdp` に残りません(変更前からの挙動です)。
- **develop のマージ。** この文書の作成時点で、worktree では develop のマージが進行中で、`changelog.md` が競合していました。下の検証結果はマージ前のものです。`secureTransportManager.ts` は双方で変更されているため、マージ後の再検証が必要です。

## 検証結果

チケットの「実施結果(2026-12-24)」の記録です。この文書の作成時には、テストを再実行していません。

| 検証 | 結果 |
| --- | --- |
| `packages/webrtc` の `npm run type` / `npm test` | 成功(7456 passed / 218 skipped) |
| ルートの `type` / `type:extra` / `test:small` / import-test の `test:types` | 成功 |
| `npm run doc` | 再生成して差分なし(ハッシュで確認) |
| `npm run pbt:deep -- --baseline <develop>` | `0 confirmed`、pre-existing / flaky も 0 |
| `tools/negotiation-diff` | seed 1〜66 で差分 0(最終コードでの再実行は seed 1〜22) |
| `npm run test:interop-develop` | 160 passed / 1 failed。失敗した DTLS 1.2 再送テストは develop どうしでも 5 / 5 で失敗 |
| `unknown-media-types-negotiation.html`(WPT の一時コピー) | 7 / 7 |
| `npm run wpt` | 10 回と最終コードの 1 回で regression なし。baseline に 1 件追加 |
| ブラウザ E2E | 未実施 |

大量 m-line 対策の後は、WPT の一時コピー、negotiation-diff の seed 23〜66、`test:small` の webrtc 以外を再実行していません。
