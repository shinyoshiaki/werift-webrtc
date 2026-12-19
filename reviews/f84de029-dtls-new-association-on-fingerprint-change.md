---
ide:
  viewer: review-document
  version: 1
  title: "別の相手へ handover すると、同じ RTCDtlsTransport の上で DTLS 接続を張り直す（#927）"
  dock: right
  baseCommit: "2f6230aae0ccc70dba8b903404620d130abc5bde"
---
# 別の相手へ handover すると、同じ RTCDtlsTransport の上で DTLS 接続を張り直す（#927）

## 概要

**直ったこと**: 接続中の werift に、別の証明書と別の ICE 資格情報（ufrag / pwd）を持つ相手の answer（または offer）を渡すと、これまでは `InvalidModificationError` で拒否されていました。そのため DataChannel も音声も新しい相手につながりませんでした（#927）。今回の変更で、**fingerprint と remote ICE 資格情報が両方とも変わったとき**だけ、その transport の DTLS 接続（association）を張り直します。

**利用者から見える変化**:

- `RTCDtlsTransport` オブジェクトは同じまま、`connected → connecting → connected` と遷移し、新しい相手の証明書で接続します。古い相手の DataChannel は閉じ、古い相手のデータは新しい接続に渡りません。
- 古い相手には SCTP ABORT と DTLS close_notify を送るので、古い相手も ICE の consent 切れ（約 30 秒）を待たずに閉じます。Chrome 159 / Firefox 159 で確認しました。
- 新しい公開 API `RTCDtlsTransport.getRemoteCertificates()` で、今つながっている相手の証明書を取れます。
- 相手が作った DataChannel の `open` イベントは、同期ではなく task として発火します（`await` の後に付けたハンドラにも届きます）。
- `RTCSctpTransport.resetAssociation()` は、古い association の停止に失敗しても reject しません。

用語:

- **fingerprint**: SDP の `a=fingerprint`。相手の証明書のハッシュで、DTLS ハンドシェイクで相手を認証するときに照合します。
- **DTLS association**: 1 本の DTLS セッション（鍵・認証済みの相手・SCTP の土台）。RFC 8842 §3.1 は「fingerprint が変わったら新しい association を張る」と定めています。
- **handover**: 通話を保ったまま、相手を `old` から `b` へ差し替える操作です（WPT `handover-datachannel.html` が扱う手順）。

目的の達成は、受け入れテスト [packages/webrtc/tests/handover/acceptance.test.ts:30](review-file:packages/webrtc/tests/handover/acceptance.test.ts:30) の 2 件（a が offer 側 / answer 側）で確かめられます。3 台の werift をつなぎ、old を閉じないまま a を b へ handover し、同じ `RTCDtlsTransport` が b の証明書で `connected` になること、b と DataChannel・RTP が通ること、old の DataChannel が両端で `closed` になることを見ます。

## 全体マップ

`setRemoteDescription` から、どの部品を通って張り直しが起きるかを 1 枚にしました。箱の章番号が本文の章に対応します。

<style>
.map0 text{font:12px var(--review-mono);fill:currentColor}
.map0 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map0 .box.new rect{stroke:var(--review-success)}
.map0 .box.gone rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.map0 .same{stroke:var(--review-muted);fill:none}
.map0 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.map0 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map0 .lbl{fill:var(--review-muted)}
.map0 [data-review-link]{cursor:pointer}
.map0 [data-review-link]:hover rect,.map0 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map0" viewBox="0 0 780 350" role="img" aria-label="#927 の変更の全体マップ">
  <defs>
    <marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2348" tabindex="0">
    <rect x="10" y="20" width="210" height="44" rx="6"/>
    <text x="20" y="38">setRemoteDescription</text><text x="20" y="54">peerConnection.ts:2348</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23" tabindex="0">
    <rect x="270" y="20" width="230" height="44" rx="6"/>
    <text x="280" y="38">1章 planDtlsAssociation</text><text x="280" y="54">dtlsAssociationPlan.ts:23</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiationTransaction.ts:616" tabindex="0">
    <rect x="550" y="20" width="220" height="44" rx="6"/>
    <text x="560" y="38">newDtlsAssociations</text><text x="560" y="54">negotiationTransaction.ts:616</text>
  </g>
  <g class="box gone">
    <rect x="10" y="130" width="210" height="44" rx="6"/>
    <text x="20" y="148">throw (修正前)</text><text x="20" y="164">InvalidModificationError</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="270" y="130" width="230" height="44" rx="6"/>
    <text x="280" y="148">4章 SCTP の張り直し</text><text x="280" y="164">sctpManager.ts:440</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554" tabindex="0">
    <rect x="550" y="130" width="220" height="44" rx="6"/>
    <text x="560" y="148">2章 commit 手順</text><text x="560" y="164">remoteMediaApplication.ts:554</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564" tabindex="0">
    <rect x="10" y="250" width="210" height="44" rx="6"/>
    <text x="20" y="268">6章 WPT ランナー</text><text x="20" y="284">runner.ts:564</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:299" tabindex="0">
    <rect x="270" y="250" width="230" height="44" rx="6"/>
    <text x="280" y="268">5章 open は task / 証明書 API</text><text x="280" y="284">dataChannel.ts:299</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1452" tabindex="0">
    <rect x="550" y="250" width="220" height="44" rx="6"/>
    <text x="560" y="268">3章 旧経路の受信遮断</text><text x="560" y="284">dtls.ts:1452</text>
  </g>
  <path class="removed" d="M115 64V130" marker-end="url(#m0)"/>
  <text class="lbl" x="122" y="100">fp 変更で一律</text>
  <path class="added" d="M220 42H270" marker-end="url(#m0)"/>
  <path class="added" d="M500 42H550" marker-end="url(#m0)"/>
  <path class="added" d="M660 64V130" marker-end="url(#m0)"/>
  <text class="lbl" x="666" y="100">確定時</text>
  <path class="added" d="M550 152H500" marker-end="url(#m0)"/>
  <path class="added" d="M660 174V250" marker-end="url(#m0)"/>
  <text class="lbl" x="666" y="214">新 association</text>
  <path class="added" d="M385 174V250" marker-end="url(#m0)"/>
  <text class="lbl" x="391" y="214">新 SCTP の DC</text>
  <path class="added" d="M220 272H270" marker-end="url(#m0)"/>
  <text class="lbl" x="222" y="264">検証</text>
  <g transform="translate(10 320)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路・部品</text>
  </g>
</svg>

- [packages/webrtc/src/peerConnection.ts:2348](review-diff:packages/webrtc/src/peerConnection.ts:2348): 検証（1章）の結果を受け取り、[peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426) でそのまま staging に渡します。判定は 1 回だけです。
- [packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23): 1章。transport ごとに reuse / newAssociation / reject を決める純粋な判定関数です。
- [packages/webrtc/src/negotiationTransaction.ts:616](review-diff:packages/webrtc/src/negotiationTransaction.ts:616): 張り直す transport の集合を、description の確定まで預かります。
- [packages/webrtc/src/negotiation/remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554): 2章。確定時に旧接続を片付けてから張り直します。
- [packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440): 4章。SCTP を旧 port で終わらせ、新 port で始めます。
- [packages/webrtc/src/transport/dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452): 3章。旧相手が旧経路で送り続けるデータを新しい接続に渡しません。
- [packages/webrtc/src/dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299): 5章。新しい相手の DataChannel の `open` を task で発火します。
- [packages/webrtc/tools/wpt-runner/runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564): 6章。WPT のテスト側で `getRemoteCertificates()` の戻り値を正しく判定できるようにしました。

## 1章 判定: fingerprint と ICE が両方変わったら「張り直す」と判定する

**結論**: 修正前は「接続中に fingerprint が変わった」だけで拒否していました。修正後は ICE 資格情報も見て、両方変わったときは別の相手への handover とみなして張り直します。fingerprint だけが変わる場合は従来どおり拒否します。

<style>
.f1 text{font:12px var(--review-mono);fill:currentColor}
.f1 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f1 .box.gone rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.f1 .same{stroke:var(--review-muted);fill:none}
.f1 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f1 .lbl{fill:var(--review-muted)}
.f1 [data-review-link]{cursor:pointer}
.f1 [data-review-link]:hover rect,.f1 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f1" viewBox="0 0 820 340" role="img" aria-label="1章 判定の Before / After">
  <defs>
    <marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240" tabindex="0">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① validateRemote</text><text x="20" y="54">descriptionValidation:240</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171" tabindex="0">
    <rect x="240" y="20" width="220" height="44" rx="6"/>
    <text x="250" y="38">② planDtlsAssociations</text><text x="250" y="54">descriptionValidation:171</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23" tabindex="0">
    <rect x="490" y="20" width="220" height="44" rx="6"/>
    <text x="500" y="38">③ planDtlsAssociation</text><text x="500" y="54">dtlsAssociationPlan.ts:23</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75" tabindex="0">
    <rect x="10" y="150" width="200" height="44" rx="6"/>
    <text x="20" y="168">④ reject → throw</text><text x="20" y="184">dtlsAssociationPlan.ts:75</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64" tabindex="0">
    <rect x="490" y="150" width="220" height="44" rx="6"/>
    <text x="500" y="168">⑤ newAssociation</text><text x="500" y="184">dtlsAssociationPlan.ts:64</text>
  </g>
  <g class="box">
    <rect x="730" y="150" width="80" height="44" rx="6"/>
    <text x="740" y="168">reuse</text><text x="740" y="184">従来どおり</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2426" tabindex="0">
    <rect x="490" y="260" width="220" height="44" rx="6"/>
    <text x="500" y="278">⑥ stageNewDtlsAssociations</text><text x="500" y="294">peerConnection.ts:2426</text>
  </g>
  <path class="same" d="M210 42H240" marker-end="url(#m1)"/>
  <path class="added" d="M460 42H490" marker-end="url(#m1)"/>
  <path class="removed" d="M110 64V150" marker-end="url(#m1)"/>
  <text class="lbl" x="116" y="90">旧: fp が違えば</text><text class="lbl" x="116" y="106">ICE を見ずに throw</text>
  <path class="added" d="M540 64V128H160V150" marker-end="url(#m1)"/>
  <text class="lbl" x="250" y="122">fp だけ変更 / pranswer / fp なし</text>
  <path class="added" d="M600 64V150" marker-end="url(#m1)"/>
  <text class="lbl" x="606" y="134">fp と ICE が両方変更</text>
  <path class="same" d="M690 64V90H770V150" marker-end="url(#m1)"/>
  <text class="lbl" x="700" y="84">fp 同じ</text>
  <path class="added" d="M600 194V260" marker-end="url(#m1)"/>
  <text class="lbl" x="606" y="232">transport の集合</text>
  <g transform="translate(10 314)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① validateRemote** — description を live な状態へ何も書き込まずに検証します。修正前はここで「接続中の transport の fingerprint が違う」ことを見つけると、ICE 資格情報を見ずに一律で `InvalidModificationError` を投げていました（図の赤い点線）。修正後は②の結果（張り直す transport の集合）を返します。[packages/webrtc/src/negotiation/descriptionValidation.ts:240](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240)

**② planDtlsAssociations** — m-line ごとに、どの live transport を記述しているかを決めてから③を呼びます。BUNDLE の非 tag メンバーは③に渡さず、tag と fingerprint が違えば拒否します（[descriptionValidation.ts:211](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:211)）。BUNDLE から外れて別の transport へ移る m-line は、共有中の transport を記述していないので reuse にします（[descriptionValidation.ts:187](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:187)）。[packages/webrtc/src/negotiation/descriptionValidation.ts:171](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171)

**③ planDtlsAssociation** — 入力は live transport・m-line・description の種類です。transport が `connecting` / `connected` でなければ reuse です。fingerprint の比較は表記ゆれ（大文字小文字・コロン）を正規化して集合で行います。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23)

**④ reject** — 次の場合は拒否し、それまでの接続は `connected` のまま残ります。fingerprint がない・未対応のハッシュだけ（[dtlsAssociationPlan.ts:42](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:42)）、pranswer で fingerprint が変わった（[dtlsAssociationPlan.ts:67](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:67)）、fingerprint だけが変わり ICE は同じ。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75)

**⑤ newAssociation** — offer / answer で fingerprint と ICE 資格情報が両方変わったときです。fingerprint が同じでも、ICE が変わり DTLS の role（setup）が反転した場合は RFC 8842 §3.1 に従って張り直します（[dtlsAssociationPlan.ts:58](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:58)）。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64)

**⑥ stageNewDtlsAssociations** — ①の結果を作り直さずに transaction へ預けます。検証と適用で別々に判定すると結論が食い違うおそれがあるため、判定は 1 回だけです。pranswer では預けません。[packages/webrtc/src/peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426)

| 届いた description | 判定 |
| --- | --- |
| offer / answer で fingerprint と ICE 資格情報が両方変わった | **newAssociation** |
| fingerprint は同じで ICE だけ変わった（同じ相手の ICE restart） | reuse |
| fingerprint は同じで、ICE が変わり setup role が反転した offer / answer | **newAssociation** |
| fingerprint だけ変わり、ICE は同じ | reject |
| pranswer で fingerprint が変わった（ICE が変わっていても） | reject |
| `a=fingerprint` がない、または未対応のハッシュだけ | reject |
| BUNDLE の非 tag メンバーの fingerprint が tag と違う | reject |
| BUNDLE から外れて別の transport に移る m-line | 共有 transport は reuse |

**確認方法**:

- 判定表全体の性質テスト（PBT）: [packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts:126](review-file:packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts:126)。「新しい association には offer / answer・新しい ICE・対応する fingerprint が要り、develop が拒否したそれ以外は拒否のまま」を確かめます。
- 拒否の実接続テスト: fingerprint 欠落 16 通り [packages/webrtc/tests/issue/927.test.ts:504](review-file:packages/webrtc/tests/issue/927.test.ts:504)、BUNDLE 分割 [927.test.ts:569](review-file:packages/webrtc/tests/issue/927.test.ts:569)、BUNDLE メンバー不一致 [927.test.ts:622](review-file:packages/webrtc/tests/issue/927.test.ts:622)、connecting 中の拒否 [927.test.ts:793](review-file:packages/webrtc/tests/issue/927.test.ts:793) と [927.test.ts:844](review-file:packages/webrtc/tests/issue/927.test.ts:844)。
- role 反転: [packages/webrtc/tests/issue/927.test.ts:455](review-file:packages/webrtc/tests/issue/927.test.ts:455)

**差分の読み順**: [descriptionValidation.ts:240](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240) → [descriptionValidation.ts:171](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171) → [dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23) → [packages/webrtc/src/transport/dtls-fingerprint.ts:132](review-diff:packages/webrtc/src/transport/dtls-fingerprint.ts:132) → [peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426)

## 2章 commit 手順: 古い相手に別れを告げてから、新しい相手と handshake する

**結論**: 張り直しは description の確定時に行います（remote answer なら `setRemoteDescription`、remote offer なら `setLocalDescription(answer)`）。古い相手宛ての SCTP ABORT と DTLS close_notify を古い経路で送り終えてから、新しい相手に切り替えます。

<style>
.f2 text{font:12px var(--review-mono);fill:currentColor}
.f2 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f2 .same{stroke:var(--review-muted);fill:none}
.f2 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f2 .lbl{fill:var(--review-muted)}
.f2 [data-review-link]{cursor:pointer}
.f2 [data-review-link]:hover rect,.f2 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f2" viewBox="0 0 820 350" role="img" aria-label="2章 commit 手順の Before / After">
  <defs>
    <marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2231" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">① pinReplaced…</text><text x="20" y="54">peerConnection.ts:2231</text>
  </g>
  <g class="box">
    <rect x="220" y="20" width="190" height="44" rx="6"/>
    <text x="230" y="38">② ICE 世代を切替</text><text x="230" y="54">peerConnection.ts:2234</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554" tabindex="0">
    <rect x="430" y="20" width="190" height="44" rx="6"/>
    <text x="440" y="38">③ startsNewDtls…?</text><text x="440" y="54">remoteMediaApp…:554</text>
  </g>
  <g class="box">
    <rect x="640" y="20" width="170" height="44" rx="6"/>
    <text x="650" y="38">setRemoteParams</text><text x="650" y="54">従来の経路</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:560" tabindex="0">
    <rect x="10" y="140" width="190" height="44" rx="6"/>
    <text x="20" y="158">④ retireAssociation…</text><text x="20" y="174">dtls.ts:560</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="220" y="140" width="190" height="44" rx="6"/>
    <text x="230" y="158">⑤ SCTP reset (4章)</text><text x="230" y="174">sctpManager.ts:440</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:571" tabindex="0">
    <rect x="430" y="140" width="190" height="44" rx="6"/>
    <text x="440" y="158">⑥ beginNewAssociation</text><text x="440" y="174">dtls.ts:571</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2463" tabindex="0">
    <rect x="640" y="140" width="170" height="44" rx="6"/>
    <text x="650" y="158">⑦ applyDeferred…</text><text x="650" y="174">peerConnection:2463</text>
  </g>
  <g class="box">
    <rect x="220" y="260" width="400" height="44" rx="6"/>
    <text x="230" y="278">old（古い相手）</text><text x="230" y="294">①で固定した旧 selected pair 経由で受け取る</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1070" tabindex="0">
    <rect x="640" y="260" width="170" height="44" rx="6"/>
    <text x="650" y="278">⑧ b と handshake</text><text x="650" y="294">dtls.ts:1070</text>
  </g>
  <path class="added" d="M200 42H220" marker-end="url(#m2)"/>
  <path class="same" d="M410 42H430" marker-end="url(#m2)"/>
  <path class="same" d="M620 42H640" marker-end="url(#m2)"/>
  <text class="lbl" x="622" y="16">no</text>
  <path class="added" d="M525 64V100H105V140" marker-end="url(#m2)"/>
  <text class="lbl" x="250" y="94">yes（1章で newAssociation）</text>
  <path class="added" d="M200 162H220" marker-end="url(#m2)"/>
  <path class="added" d="M410 162H430" marker-end="url(#m2)"/>
  <path class="added" d="M620 162H640" marker-end="url(#m2)"/>
  <path class="added" d="M725 184V260" marker-end="url(#m2)"/>
  <path class="added" d="M300 184V260" marker-end="url(#m2)"/>
  <text class="lbl" x="306" y="226">SCTP ABORT</text>
  <path class="added" d="M500 184V260" marker-end="url(#m2)"/>
  <text class="lbl" x="506" y="226">close_notify</text>
  <g transform="translate(10 324)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路（この章はなし）</text>
    <line class="added" x1="360" y1="10" x2="384" y2="10"/><text x="390" y="14">足した経路</text>
  </g>
</svg>

修正前は 1章の検証で拒否されていたため、この手順には到達しませんでした。同じ相手の ICE restart（③で no）は従来どおり `setRemoteParams` に進みます。

**① pinReplacedAssociations** — ICE の世代を切り替える前に、張り直す transport の今の selected pair を記録します。世代が変わると selected pair が消え、old 宛ての ABORT や close_notify を送る経路がなくなるためです。[packages/webrtc/src/peerConnection.ts:2231](review-diff:packages/webrtc/src/peerConnection.ts:2231)、本体は [packages/webrtc/src/transport/dtls.ts:550](review-diff:packages/webrtc/src/transport/dtls.ts:550) と [packages/webrtc/src/negotiationTransaction.ts:624](review-diff:packages/webrtc/src/negotiationTransaction.ts:624)

**② ICE 世代の切替** — 既存の `commitIceRestartIfAnyStaged` です。b の ufrag / pwd で ICE が新しい世代になります。この処理自体は変えていません。

**③ startsNewDtlsAssociation?** — 1章で預けた集合に transport が入っているかを見ます。remote answer はここ、remote offer は `setLocalDescription` の [packages/webrtc/src/negotiation/transportActivation.ts:162](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:162) で同じ分岐をします。[packages/webrtc/src/negotiation/remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554)

**④ retireAssociationPath** — 旧 association の carrier を ICE から切り離します。以後は old から受信せず、送信は①で固定した pair だけを使います。[packages/webrtc/src/transport/dtls.ts:560](review-diff:packages/webrtc/src/transport/dtls.ts:560)

**⑤ SCTP の reset** — 旧 SCTP を ABORT で終わらせ、新しい SCTP association を結び付けます。詳しくは 4章です。`try { ⑤ } finally { ⑥ }` の形なので、⑤が失敗しても⑥は必ず走ります。[packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440)

**⑥ beginNewAssociation** — association 番号を進め、進行中のハンドシェイクを無効にします。old に close_notify を送ってからソケットを閉じ、SRTP 鍵・readiness・未認証で溜めた受信を捨てて `connecting` にします。古いハンドシェイクの続きが新しい接続を `connected` にすることはありません。SPED（ICE の binding に DTLS を載せる方式）では古いセッションを止めてから新しいセッションを用意します（[dtls.ts:585](review-diff:packages/webrtc/src/transport/dtls.ts:585)）。[packages/webrtc/src/transport/dtls.ts:571](review-diff:packages/webrtc/src/transport/dtls.ts:571)

**⑦ applyDeferredRemoteSctp** — 保留していた b の `sctp-port` / `max-message-size` を、ここで初めて適用します（4章）。[packages/webrtc/src/peerConnection.ts:2463](review-diff:packages/webrtc/src/peerConnection.ts:2463)

**⑧ b と handshake** — 新しい carrier で handshake し、b の fingerprint で証明書を検証します。証明書が合わなければ `failed` になり、old には戻りません。[packages/webrtc/src/transport/dtls.ts:1070](review-diff:packages/webrtc/src/transport/dtls.ts:1070)

**確認方法**:

- handover マトリクス（向き × DTLS role × bundlePolicy）: [packages/webrtc/tests/issue/927.test.ts:51](review-file:packages/webrtc/tests/issue/927.test.ts:51)。同じ transport が b の証明書で connected になり、old が close_notify を受け取ることを確かめます。
- SPED: [927.test.ts:150](review-file:packages/webrtc/tests/issue/927.test.ts:150)、証明書不一致: [927.test.ts:717](review-file:packages/webrtc/tests/issue/927.test.ts:717)
- 中断と失敗: 張り直し中の再 handover [927.test.ts:903](review-file:packages/webrtc/tests/issue/927.test.ts:903)、`close()` [927.test.ts:941](review-file:packages/webrtc/tests/issue/927.test.ts:941)、切替後の想定外失敗でも元に戻らない [927.test.ts:1097](review-file:packages/webrtc/tests/issue/927.test.ts:1097)
- 固定した pair でだけ送る性質（PBT）: [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369](review-file:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369)

**差分の読み順**: [peerConnection.ts:2231](review-diff:packages/webrtc/src/peerConnection.ts:2231) → [negotiationTransaction.ts:624](review-diff:packages/webrtc/src/negotiationTransaction.ts:624) → [dtls.ts:550](review-diff:packages/webrtc/src/transport/dtls.ts:550) → [remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554) → [transportActivation.ts:162](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:162) → [dtls.ts:560](review-diff:packages/webrtc/src/transport/dtls.ts:560) → [dtls.ts:571](review-diff:packages/webrtc/src/transport/dtls.ts:571) → [peerConnection.ts:2463](review-diff:packages/webrtc/src/peerConnection.ts:2463)

## 3章 旧経路の受信遮断: old が送り続けるデータを新しい接続に渡さない

**結論**: ICE restart 直後は、相手が新しい pair に移るまで旧 selected pair の受信も受け付けます（RFC 8445 §9）。handover ではその旧 pair の向こうにいるのは old なので、新しい association には old の DTLS も RTP も渡しません。

<style>
.f3 text{font:12px var(--review-mono);fill:currentColor}
.f3 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f3 .same{stroke:var(--review-muted);fill:none}
.f3 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f3 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f3 .lbl{fill:var(--review-muted)}
.f3 [data-review-link]{cursor:pointer}
.f3 [data-review-link]:hover rect,.f3 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f3" viewBox="0 0 820 350" role="img" aria-label="3章 旧経路の受信遮断の Before / After">
  <defs>
    <marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box">
    <rect x="10" y="140" width="170" height="44" rx="6"/>
    <text x="20" y="158">old が送るデータ</text><text x="20" y="174">旧 selected pair</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50" tabindex="0">
    <rect x="230" y="40" width="200" height="44" rx="6"/>
    <text x="240" y="58">① DTLS の受信</text><text x="240" y="74">dtls-ice-transport:50</text>
  </g>
  <g class="box">
    <rect x="470" y="40" width="110" height="44" rx="6"/>
    <text x="480" y="58">DTLS 破棄</text><text x="480" y="74">旧 pair 由来</text>
  </g>
  <g class="box">
    <rect x="620" y="40" width="190" height="44" rx="6"/>
    <text x="630" y="58">新 association</text><text x="630" y="74">b との DTLS</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1070" tabindex="0">
    <rect x="230" y="140" width="200" height="44" rx="6"/>
    <text x="240" y="158">② 初期値 false</text><text x="240" y="174">dtls.ts:1070</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:74" tabindex="0">
    <rect x="470" y="140" width="210" height="44" rx="6"/>
    <text x="480" y="158">③ 現 pair で受信→許可</text><text x="480" y="174">dtls-ice-transport:74</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1452" tabindex="0">
    <rect x="230" y="250" width="200" height="44" rx="6"/>
    <text x="240" y="268">④ RTP/RTCP の受信</text><text x="240" y="284">dtls.ts:1452</text>
  </g>
  <g class="box">
    <rect x="470" y="250" width="110" height="44" rx="6"/>
    <text x="480" y="268">RTP 破棄</text><text x="480" y="284">旧 pair 由来</text>
  </g>
  <g class="box">
    <rect x="620" y="250" width="190" height="44" rx="6"/>
    <text x="630" y="268">新 association</text><text x="630" y="284">SRTP で復号</text>
  </g>
  <path class="same" d="M95 140V62H230" marker-end="url(#m3)"/>
  <path class="same" d="M95 184V272H230" marker-end="url(#m3)"/>
  <path class="removed" d="M330 40V20H715V40" marker-end="url(#m3)"/>
  <text class="lbl" x="440" y="16">旧: 常に配送</text>
  <path class="added" d="M430 62H470" marker-end="url(#m3)"/>
  <path class="added" d="M330 140V84" marker-end="url(#m3)"/>
  <text class="lbl" x="336" y="124">新 association は</text>
  <path class="added" d="M575 140V100H400V84" marker-end="url(#m3)"/>
  <text class="lbl" x="586" y="124">true に</text>
  <path class="removed" d="M330 250V230H715V250" marker-end="url(#m3)"/>
  <text class="lbl" x="440" y="226">旧: 新 association へ</text>
  <path class="added" d="M430 272H470" marker-end="url(#m3)"/>
  <g transform="translate(10 324)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① DTLS の受信** — 旧 selected pair から来た DTLS を、`acceptPreviousSelectedPair` が true のときだけ渡します。修正前は常に渡していたので、old の DTLS レコードが新しい association に届くことがありました。[packages/webrtc/src/transport/dtls-ice-transport.ts:50](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50)

**② 初期値 false** — 初回の association（番号 0）だけ true で始めます。張り直した association の carrier は false で始めるので、旧 pair の DTLS は届きません。[packages/webrtc/src/transport/dtls.ts:1070](review-diff:packages/webrtc/src/transport/dtls.ts:1070)

**③ 現 pair で受信したら許可** — 現在の世代の認証済み pair から DTLS を受け取ったら true にします。これで b と再び ICE restart した後は、b の旧 pair からの DTLS を従来どおり受け取れます。[packages/webrtc/src/transport/dtls-ice-transport.ts:74](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:74)

**④ RTP / RTCP の受信** — 張り直した直後は、旧 pair 由来のメディアを捨てます。新しい相手から認証済みのデータを受け取った時点で、この制限を外します（[dtls.ts:1446](review-diff:packages/webrtc/src/transport/dtls.ts:1446)）。[packages/webrtc/src/transport/dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452)

**確認方法**:

- old が旧 pair で送り続ける RTP が新しい接続に届かない: [packages/webrtc/tests/issue/927.test.ts:360](review-file:packages/webrtc/tests/issue/927.test.ts:360)
- b との ICE restart 後は旧 pair の DTLS を受け取る: [927.test.ts:305](review-file:packages/webrtc/tests/issue/927.test.ts:305)
- carrier の性質（PBT、性質 C）: [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369](review-file:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369)

**差分の読み順**: [dtls.ts:1070](review-diff:packages/webrtc/src/transport/dtls.ts:1070) → [dtls-ice-transport.ts:50](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50) → [dtls-ice-transport.ts:74](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:74) → [dtls.ts:1446](review-diff:packages/webrtc/src/transport/dtls.ts:1446) → [dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452)

## 4章 SCTP の張り直し: 旧 port で終わらせ、新 port で始める

**結論**: 新しい相手の `sctp-port` は、旧 SCTP の ABORT を送り終えるまで保留します。旧 SCTP の停止に失敗しても、answer 全体は失敗させず、旧 DataChannel を閉じて新しい association を結び付けます。

<style>
.f4 text{font:12px var(--review-mono);fill:currentColor}
.f4 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f4 .box.gone rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.f4 .same{stroke:var(--review-muted);fill:none}
.f4 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f4 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f4 .lbl{fill:var(--review-muted)}
.f4 [data-review-link]{cursor:pointer}
.f4 [data-review-link]:hover rect,.f4 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f4" viewBox="0 0 820 350" role="img" aria-label="4章 SCTP の張り直しの Before / After">
  <defs>
    <marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:477" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">① setRemoteSCTP</text><text x="20" y="54">sctpManager.ts:477</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="220" y="20" width="190" height="44" rx="6"/>
    <text x="230" y="38">② resetForNewDtls…</text><text x="230" y="54">sctpManager.ts:440</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:297" tabindex="0">
    <rect x="430" y="20" width="190" height="44" rx="6"/>
    <text x="440" y="38">③ resetAssociation</text><text x="440" y="54">sctp.ts:297</text>
  </g>
  <g class="box">
    <rect x="640" y="20" width="170" height="44" rx="6"/>
    <text x="650" y="38">old へ ABORT</text><text x="650" y="54">旧 sctp-port</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:303" tabindex="0">
    <rect x="430" y="130" width="190" height="44" rx="6"/>
    <text x="440" y="148">④ 旧 DC を close</text><text x="440" y="164">sctp.ts:303</text>
  </g>
  <g class="box gone">
    <rect x="640" y="130" width="170" height="44" rx="6"/>
    <text x="650" y="148">reject（修正前）</text><text x="650" y="164">answer が失敗</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:309" tabindex="0">
    <rect x="220" y="130" width="190" height="44" rx="6"/>
    <text x="230" y="148">⑤ bindAssociation</text><text x="230" y="164">sctp.ts:309</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:451" tabindex="0">
    <rect x="220" y="240" width="190" height="44" rx="6"/>
    <text x="230" y="258">⑥ applyDeferred…</text><text x="230" y="274">sctpManager.ts:451</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:462" tabindex="0">
    <rect x="10" y="240" width="190" height="44" rx="6"/>
    <text x="20" y="258">⑦ discardDeferred…</text><text x="20" y="274">sctpManager.ts:462</text>
  </g>
  <g class="box">
    <rect x="430" y="240" width="190" height="44" rx="6"/>
    <text x="440" y="258">新 sctp-port で開始</text><text x="440" y="274">sctpManager.ts:485</text>
  </g>
  <path class="added" d="M200 42H220" marker-end="url(#m4)"/>
  <path class="removed" d="M150 64V90H180V200H525V240" marker-end="url(#m4)"/>
  <text class="lbl" x="430" y="216">旧: すぐ新 port</text>
  <path class="same" d="M410 42H430" marker-end="url(#m4)"/>
  <path class="same" d="M620 42H640" marker-end="url(#m4)"/>
  <path class="added" d="M525 64V130" marker-end="url(#m4)"/>
  <text class="lbl" x="531" y="100">stop 失敗</text>
  <path class="removed" d="M600 64V100H725V130" marker-end="url(#m4)"/>
  <path class="added" d="M430 152H410" marker-end="url(#m4)"/>
  <path class="added" d="M450 64V110H315V130" marker-end="url(#m4)"/>
  <text class="lbl" x="330" y="104">成功</text>
  <path class="added" d="M315 174V240" marker-end="url(#m4)"/>
  <path class="added" d="M410 262H430" marker-end="url(#m4)"/>
  <path class="added" d="M220 262H200" marker-end="url(#m4)"/>
  <text class="lbl" x="20" y="304">適用失敗・close 時に捨てる</text>
  <g transform="translate(10 320)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① setRemoteSCTP** — 張り直す transport なら、b の `sctp-port` / `max-message-size` をすぐに適用せず保留します。すぐに適用すると、③の ABORT が b の新しい port 宛てになり、old に届きません（図の赤い点線）。[packages/webrtc/src/sctpManager.ts:477](review-diff:packages/webrtc/src/sctpManager.ts:477)

**② resetForNewDtlsAssociation** — 2章の⑤から呼ばれ、張り直す DTLS transport に載っている SCTP だけを③に渡します。[packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440)

**③ resetAssociation** — 旧 SCTP を `stop()` し、old に ABORT を旧 port で送ります。[packages/webrtc/src/transport/sctp.ts:297](review-diff:packages/webrtc/src/transport/sctp.ts:297)

**④ stop 失敗時は旧 DataChannel を閉じる** — 修正前は `stop()` の失敗がそのまま reject になり、answer 全体が失敗していました。修正後は旧 DataChannel を閉じて⑤に進みます。`changelog.md` に Behavior change として記載しています。[packages/webrtc/src/transport/sctp.ts:303](review-diff:packages/webrtc/src/transport/sctp.ts:303)

**⑤ bindAssociation** — 新しい SCTP association を同じ DTLS transport に結び付けます。旧 association の DTLS bridge は切り離すので、旧 SCTP が新しい DTLS に書き込むことはありません（[sctp.ts:363](review-diff:packages/webrtc/src/transport/sctp.ts:363)）。[packages/webrtc/src/transport/sctp.ts:309](review-diff:packages/webrtc/src/transport/sctp.ts:309)

**⑥ applyDeferredRemoteSctp** — 2章の⑦です。保留していた値を適用し、新しい SCTP は b の port で始まります。remote offer の経路では [transportActivation.ts:188](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:188) です。[packages/webrtc/src/sctpManager.ts:451](review-diff:packages/webrtc/src/sctpManager.ts:451)

**⑦ discardDeferredRemoteSctp** — description の適用が失敗したとき（[peerConnection.ts:2525](review-diff:packages/webrtc/src/peerConnection.ts:2525)、[transportActivation.ts:185](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:185)）と `close()` のときに、保留を捨てます。失敗した answer の port が次の description に混ざることはありません。[packages/webrtc/src/sctpManager.ts:462](review-diff:packages/webrtc/src/sctpManager.ts:462)

**確認方法**:

- 旧 port で ABORT、新 port で開始: [packages/webrtc/tests/issue/927.test.ts:237](review-file:packages/webrtc/tests/issue/927.test.ts:237)
- 旧 SCTP の停止失敗でも b とつながる: [927.test.ts:1177](review-file:packages/webrtc/tests/issue/927.test.ts:1177)
- 失敗した answer の保留が次に残らない: [927.test.ts:1059](review-file:packages/webrtc/tests/issue/927.test.ts:1059)

**差分の読み順**: [sctpManager.ts:477](review-diff:packages/webrtc/src/sctpManager.ts:477) → [sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440) → [sctp.ts:297](review-diff:packages/webrtc/src/transport/sctp.ts:297) → [sctp.ts:363](review-diff:packages/webrtc/src/transport/sctp.ts:363) → [sctpManager.ts:451](review-diff:packages/webrtc/src/sctpManager.ts:451) → [sctpManager.ts:462](review-diff:packages/webrtc/src/sctpManager.ts:462)

## 5章 利用者から見える API: DataChannel の open を task で発火し、相手の証明書を返す

**結論**: 相手が作った DataChannel の `open` は、`datachannel` イベントの後に task として発火します。また `getRemoteCertificates()` で、今つながっている相手の証明書を取れます。

<style>
.f5 text{font:12px var(--review-mono);fill:currentColor}
.f5 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f5 .same{stroke:var(--review-muted);fill:none}
.f5 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f5 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f5 .lbl{fill:var(--review-muted)}
.f5 [data-review-link]{cursor:pointer}
.f5 [data-review-link]:hover rect,.f5 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f5" viewBox="0 0 820 250" role="img" aria-label="5章 DataChannel open の発火タイミングの Before / After">
  <defs>
    <marker id="m5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:814" tabindex="0">
    <rect x="10" y="20" width="190" height="44" rx="6"/>
    <text x="20" y="38">① DCEP OPEN 受信</text><text x="20" y="54">sctp.ts:814</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:299" tabindex="0">
    <rect x="220" y="20" width="190" height="44" rx="6"/>
    <text x="230" y="38">② setReadyStateFrom…</text><text x="230" y="54">dataChannel.ts:299</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:317" tabindex="0">
    <rect x="430" y="20" width="190" height="44" rx="6"/>
    <text x="440" y="38">③ setImmediate 予約</text><text x="440" y="54">dataChannel.ts:317</text>
  </g>
  <g class="box">
    <rect x="220" y="130" width="190" height="44" rx="6"/>
    <text x="230" y="148">アプリ: await 後に</text><text x="230" y="164">onopen を設定</text>
  </g>
  <g class="box">
    <rect x="640" y="130" width="170" height="44" rx="6"/>
    <text x="650" y="148">④ open が届く</text><text x="650" y="164">次の task</text>
  </g>
  <path class="same" d="M200 42H220" marker-end="url(#m5)"/>
  <path class="added" d="M410 42H430" marker-end="url(#m5)"/>
  <path class="added" d="M620 42H725V130" marker-end="url(#m5)"/>
  <path class="removed" d="M315 64V130" marker-end="url(#m5)"/>
  <text class="lbl" x="321" y="100">旧: その場で open → 取りこぼす</text>
  <path class="same" d="M410 152H640" marker-end="url(#m5)"/>
  <text class="lbl" x="440" y="146">ハンドラが先に付く</text>
  <g transform="translate(10 220)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① DCEP OPEN の受信** — 相手の DATA_CHANNEL_OPEN を受け取り、ACK を返して `datachannel` イベントを発火してから②を呼びます。[packages/webrtc/src/transport/sctp.ts:814](review-diff:packages/webrtc/src/transport/sctp.ts:814)

**② setReadyStateFromRemote** — `readyState` はすぐに `open` にしますが、`open` イベントは③に任せます。修正前は同期で発火していたため、`await` で `datachannel` を待ってから `onopen` を付けたアプリは `open` を取りこぼしました。WPT `handover-datachannel.html` はこの形で書かれています。[packages/webrtc/src/dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299)

**③ setImmediate で予約** — 次の task で `open` を発火します。それまでに `closing` / `closed` になったら予約を取り消します（[dataChannel.ts:311](review-diff:packages/webrtc/src/dataChannel.ts:311)）。[packages/webrtc/src/dataChannel.ts:317](review-diff:packages/webrtc/src/dataChannel.ts:317)

**④ open が届く** — アプリが `await` の後に付けたハンドラにも `open` が届きます。

**getRemoteCertificates()**（流れは変わらない新 API）— `connected` のときだけ、相手の end-entity 証明書 1 件の DER をコピーして返します。張り直し中（`connecting`）は空配列です。[packages/webrtc/src/transport/dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474)

**確認方法**:

- open の発火タイミング: [packages/webrtc/tests/datachannel/acceptance.test.ts:95](review-file:packages/webrtc/tests/datachannel/acceptance.test.ts:95)
- `getRemoteCertificates()`: [packages/webrtc/tests/issue/927.dtls.test.ts:14](review-file:packages/webrtc/tests/issue/927.dtls.test.ts:14) と [927.dtls.test.ts:32](review-file:packages/webrtc/tests/issue/927.dtls.test.ts:32)
- WPT `handover-datachannel.html` の PASS: [packages/webrtc/wpt/baseline.json:143](review-file:packages/webrtc/wpt/baseline.json:143)

**差分の読み順**: [sctp.ts:814](review-diff:packages/webrtc/src/transport/sctp.ts:814) → [dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299) → [dataChannel.ts:317](review-diff:packages/webrtc/src/dataChannel.ts:317) → [dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474)

## 6章 WPT ランナー: テスト側の ArrayBuffer を werift と同じ realm にそろえる

**結論**: WPT `getRemoteCertificates.html` の失敗は werift の不具合ではありませんでした。WPT のテストコードは Node の `vm` で作った別の realm（`ArrayBuffer` などのコンストラクタが別物になるグローバルの組）で動くため、`cert instanceof ArrayBuffer` が false になっていました。ランナーの sandbox に Node 本体の `ArrayBuffer` と型付き配列を渡しました。

<style>
.f6 text{font:12px var(--review-mono);fill:currentColor}
.f6 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f6 .box.gone rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.f6 .same{stroke:var(--review-muted);fill:none}
.f6 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f6 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f6 .lbl{fill:var(--review-muted)}
.f6 [data-review-link]{cursor:pointer}
.f6 [data-review-link]:hover rect,.f6 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f6" viewBox="0 0 820 250" role="img" aria-label="6章 WPT ランナーの realm の Before / After">
  <defs>
    <marker id="m6" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:474" tabindex="0">
    <rect x="10" y="80" width="190" height="44" rx="6"/>
    <text x="20" y="98">① getRemoteCert…</text><text x="20" y="114">Node 本体の AB</text>
  </g>
  <g class="box">
    <rect x="240" y="20" width="200" height="44" rx="6"/>
    <text x="250" y="38">vm 側の ArrayBuffer</text><text x="250" y="54">sandbox の既定</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564" tabindex="0">
    <rect x="240" y="140" width="200" height="44" rx="6"/>
    <text x="250" y="158">② HOST_BINARY_DATA…</text><text x="250" y="174">runner.ts:564</text>
  </g>
  <g class="box">
    <rect x="480" y="80" width="170" height="44" rx="6"/>
    <text x="490" y="98">③ instanceof AB</text><text x="490" y="114">WPT のテスト</text>
  </g>
  <g class="box gone">
    <rect x="690" y="20" width="120" height="44" rx="6"/>
    <text x="700" y="38">false → FAIL</text><text x="700" y="54">修正前</text>
  </g>
  <g class="box">
    <rect x="690" y="140" width="120" height="44" rx="6"/>
    <text x="700" y="158">true → PASS</text><text x="700" y="174">修正後</text>
  </g>
  <path class="same" d="M200 102H480" marker-end="url(#m6)"/>
  <text class="lbl" x="290" y="96">戻り値</text>
  <path class="removed" d="M440 42H565V80" marker-end="url(#m6)"/>
  <path class="removed" d="M650 90H670V42H690" marker-end="url(#m6)"/>
  <path class="added" d="M440 162H565V124" marker-end="url(#m6)"/>
  <path class="added" d="M650 114H670V162H690" marker-end="url(#m6)"/>
  <text class="lbl" x="450" y="196">sandbox に Node 本体の AB を渡す</text>
  <g transform="translate(10 220)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① getRemoteCertificates()** — werift は Node 本体の realm の `ArrayBuffer` を返します。この値は修正前後で同じです。[packages/webrtc/src/transport/dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474)

**② HOST_BINARY_DATA_GLOBALS** — `ArrayBuffer`・`DataView`・型付き配列を sandbox に展開します（[runner.ts:594](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:594)）。修正前は sandbox に渡しておらず、テスト側は vm の realm の `ArrayBuffer` を使っていました。[packages/webrtc/tools/wpt-runner/runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564)

**③ instanceof ArrayBuffer** — テスト側の判定です。同じ realm になったので true になり、PASS します。

**確認方法**: 修正後の WPT full run 10 回すべてで PASS したので baseline に追加しました（[packages/webrtc/wpt/baseline.json:827](review-file:packages/webrtc/wpt/baseline.json:827)）。sandbox の修正を戻すと、この subtest が回帰として検出されます。修正前後を 6 回ずつ交互に full run したところ、結果が一貫して変わった subtest は `getRemoteCertificates` だけでした。

**差分の読み順**: [runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564) → [runner.ts:594](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:594) → [baseline.json:827](review-diff:packages/webrtc/wpt/baseline.json:827)

## 具体例の通し追跡: a が old から b へ乗り換える

入力: `a` は `old` と音声 + DataChannel で接続済み（old の sctp-port は 5000）。`a` が ICE restart 付きの offer を作り、**別の PC `b`**（別の証明書、別の ufrag、sctp-port 5001 とします）が answer を返します。この answer を `a.setRemoteDescription()` に渡します。

| 段階 | 章（図の箱） | a の transport の状態 |
| --- | --- | --- |
| 検証 | 全体マップ → 1章 ①②③ | live の fingerprint = old、answer = b → 違う。ufrag も old ≠ b → ⑤ newAssociation。修正前はここで throw |
| 預ける | 1章 ⑥ | `newDtlsAssociations = {a の transport}`。まだ何も変えない |
| 保留 | 4章 ① | b の sctp-port 5001 を保留。SCTP はまだ 5000 |
| 経路の固定 | 2章 ① | old との selected pair を記録 |
| ICE 切替 | 2章 ② | ICE は b の ufrag の世代へ。旧 pair は「前の selected pair」になる |
| 旧経路の切り離し | 2章 ③④ | 旧 carrier は old から受信しない |
| SCTP の終了 | 2章 ⑤ → 4章 ②③⑤ | old へ ABORT（port 5000）。old と a の DataChannel は closed。新しい SCTP を結び付ける |
| DTLS の終了 | 2章 ⑥ | old へ close_notify。DTLS state は `connected → connecting`。`getRemoteCertificates()` は `[]` |
| SCTP の再設定 | 2章 ⑦ → 4章 ⑥ | sctp-port 5001 を適用 |
| 受信の振り分け | 3章 ①②④ | old が旧 pair で送る RTP / DTLS は捨てる |
| 新しい接続 | 2章 ⑧ | b と handshake、b の fingerprint で検証 → `connected`。`getRemoteCertificates()` は b の証明書 |
| DataChannel | 5章 ①②③④ | b が作った DataChannel の `open` が次の task で届く |

同じ入力で b の answer の fingerprint だけが old と同じ（ICE だけ変わる）なら、1章 ③ で reuse になり、DTLS・SCTP・DataChannel はそのまま続きます（[packages/webrtc/tests/issue/927.test.ts:269](review-file:packages/webrtc/tests/issue/927.test.ts:269)）。

実ブラウザでも同じ流れを確かめました。[e2e/tests/datachannel/handover.test.ts:12](review-file:e2e/tests/datachannel/handover.test.ts:12) はブラウザが old 役で、werift が送る ABORT / close_notify を受けて 5 秒以内に閉じることを確かめます（consent 切れの約 30 秒より早い）。[handover.test.ts:53](review-file:e2e/tests/datachannel/handover.test.ts:53) はブラウザが b 役です。werift 側の手順は [e2e/server/handler/datachannel/handover.ts:8](review-file:e2e/server/handler/datachannel/handover.ts:8) にあります。

## 判断理由

- **fingerprint と ICE の両方を条件にした理由**: fingerprint だけの変更では、同じ経路で認証先だけを差し替える改ざんと区別できません。ICE 資格情報も変わっていれば、経路ごと別の相手に移ったと判断できます。
- **pranswer では張り直さない理由**: pranswer は暫定の answer で、後で最終 answer に置き換わります。暫定の段階で旧接続を壊すと戻せないので、最終 answer で張り直します（[packages/webrtc/tests/issue/927.test.ts:758](review-file:packages/webrtc/tests/issue/927.test.ts:758)）。
- **失敗しても old に戻さない理由**: ⑥の後は old に close_notify を送り、鍵も捨てています。戻すと old 側は閉じているのに a だけが old とつながっているつもりになるため、`failed` にして呼び出し元に伝えます。
- **判定を 1 回にした理由**: 検証と適用で別々に判定すると、間に状態が変わったときに結論が食い違います。検証の結果をそのまま staging に渡しています。
- **同じ証明書を使い回す相手**（`certificateScope: "process"` など）: SDP からは同じ相手の ICE restart と区別できません（werift は `a=tls-id` を持たないため）。role が変わらなければ接続を保ちます（[packages/webrtc/tests/issue/927.test.ts:417](review-file:packages/webrtc/tests/issue/927.test.ts:417)）。`docs/browser-api-compatibility.md` に書いています。

## リスク

- **最新 HEAD `2f6230aae`（develop のマージ）ではテストを再実行していません。** このマージで `packages/webrtc` の 24 ファイルが変わっています（CI の並列実行・PBT suite・テスト補助など）。CI の結果で確認する必要があります。
- **コメント整理（`4c6816bac`）の後は `npm test` 全体を再実行していません。** この変更はコメントだけで、コメントとテストの対応を検査する `sourceTestLinks` などのテストは実行しました（下の表）。
- **Firefox の E2E は新しいファイルを 1 回実行しただけです。** 全 Firefox suite は PR の CI の `firefox-e2e` ジョブで実行されます。
- **carrier の PBT で、retire 時に pin を上書きする誤りを見つける力は弱いです**（意図的に壊した版で 100 seed 中 2 件だけ失敗）。この誤りは実接続の回帰テスト（2章の確認方法）でも検出されます。
- **`npm run doc:check` は未実施です**（未コミットの doc 変更があると必ず失敗するため）。代わりに `npm run doc` を 2 回実行し、生成物のハッシュが一致することを確認しました。

## 検証結果

すべて `ticket queue-command` で実行しました。時期ごとに、どの revision で実行したかを書きます。

**コメント整理の時点**（`4c6816bac` としてコミットされた変更）

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| `sourceTestLinks`・`monkeyPatch`・`moduleState` のテスト | コメント中のテスト名がすべて実在する | 成功 |
| `npm run doc` | 生成物に差分なし | 差分なし |
| `git diff --check`、`npm run format` | 問題なし | 問題なし（format が触ったチケット外の 7 ファイルは元に戻した） |

**受け入れテストと PBT 化の時点**（`14d4da49d` としてコミットされた変更）

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| `packages/webrtc` の `npm test` | 全件成功 | 203 files passed / 5 skipped、6504 passed / 218 skipped |
| `npm run type`、`npm run test:types --workspace import-test` | 型エラーなし | どちらもエラー 0 |
| `pbt:deep --suite handoverCarrier,dtlsAssociationPlan`（baseline なし） | 失敗 0 | handoverCarrier 900 件、dtlsAssociationPlan 300 件すべて成功 |
| 受け入れテストの 5 か所を意図的に壊す（判定を従来どおり / 旧 SCTP を作り直さない / 旧経路を retire しない / SRTP 鍵を作り直さない / 新しい association の `start()` を許さない） | 2 件とも失敗する | 5 か所とも 2 件失敗 |

**E2E と WPT ランナー修正の時点**（`354bdaab4` としてコミットされた変更）

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| 新しい E2E ファイルを Chrome 159 で 10 回（リトライなし） | 2 件とも成功 | 10 回とも 2 passed |
| 同じファイルを Firefox 159 で実行 | 2 件とも成功 | 2 passed |
| 同じテストを develop `ecbb58778` で実行 | 修正がないと失敗する | 2 failed（`InvalidModificationError`） |
| `npm run e2e` | 全件成功 | Chrome 32 files / 90 tests、DTLS 4 files / 43 tests がすべて passed |
| WPT full run を修正前後で 6 回ずつ交互 | 変わるのは `getRemoteCertificates` だけ | 修正後 6/6、修正前 0/6 で PASS。12 回とも REGRESSION 0 |
| 修正後の WPT full run 計 10 回 | 毎回 PASS、回帰 0 | 10 回とも PASS、REGRESSION 0 |

**本体の実装の時点**（`14afce2e3` に当時の未コミット変更を足した状態）

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| `npm run pbt:deep` 9 suites（develop `9e3a91b34` と比較） | branch だけの失敗 0 | 9 suites すべてで確定失敗 0 |
| `npm run wpt` 10 回 | 回帰 0、`handover-datachannel.html` が PASS | 10 回とも REGRESSION 0、handover-datachannel は毎回 PASS |
