---
ide:
  viewer: review-document
  version: 1
  title: "別の相手へ handover すると、同じ RTCDtlsTransport の上で DTLS 接続を張り直す（#927）"
  dock: right
  baseCommit: "5b5a3a8f91ef843bd0900b7762f2f866101c2f89"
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

`setRemoteDescription` から、どの部品を通って張り直しが起きるかを 1 枚にしました。箱の章番号が本文の章に対応します。緑の箱と経路が今回足したもの、赤い点線が消えた経路、灰色が変わらない経路です。

<style>
.map0 text{font:12px var(--review-mono);fill:currentColor}
.map0 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map0 .box.new rect{stroke:var(--review-success);stroke-width:2}
.map0 .box.gone rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.map0 .same{stroke:var(--review-muted);fill:none}
.map0 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.map0 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map0 .lbl{fill:var(--review-muted)}
.map0 [data-review-link]{cursor:pointer}
.map0 [data-review-link]:hover rect,.map0 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map0" viewBox="0 0 960 520" role="img" aria-label="#927 の変更の全体マップ">
  <defs>
    <marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2348" tabindex="0">
    <rect x="10" y="20" width="225" height="44" rx="6"/>
    <text x="20" y="38">1章 setRemoteDescription</text><text x="20" y="54">peerConnection.ts:2348</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171" tabindex="0">
    <rect x="240" y="20" width="225" height="44" rx="6"/>
    <text x="250" y="38">1章 planDtlsAssociations</text><text x="250" y="54">descriptionValidation.ts:171</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiationTransaction.ts:616" tabindex="0">
    <rect x="470" y="20" width="225" height="44" rx="6"/>
    <text x="480" y="38">1章 newDtlsAssociations</text><text x="480" y="54">negotiationTransaction.ts:616</text>
  </g>
  <g class="box gone">
    <rect x="10" y="150" width="225" height="44" rx="6"/>
    <text x="20" y="168">1章 削除: 一律 throw</text><text x="20" y="184">InvalidModificationError</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554" tabindex="0">
    <rect x="360" y="150" width="240" height="44" rx="6"/>
    <text x="370" y="168">2章 commit 手順</text><text x="370" y="184">remoteMediaApplication.ts:554</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="710" y="150" width="240" height="44" rx="6"/>
    <text x="720" y="168">4章 SCTP の張り直し</text><text x="720" y="184">sctpManager.ts:440</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1452" tabindex="0">
    <rect x="10" y="280" width="225" height="44" rx="6"/>
    <text x="20" y="298">3章 旧経路の受信遮断</text><text x="20" y="314">dtls.ts:1452</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:474" tabindex="0">
    <rect x="360" y="280" width="240" height="44" rx="6"/>
    <text x="370" y="298">6章 getRemoteCertificates</text><text x="370" y="314">dtls.ts:474</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:299" tabindex="0">
    <rect x="710" y="280" width="240" height="44" rx="6"/>
    <text x="720" y="298">5章 DataChannel open</text><text x="720" y="314">dataChannel.ts:299</text>
  </g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564" tabindex="0">
    <rect x="360" y="410" width="240" height="44" rx="6"/>
    <text x="370" y="428">7章 WPT ランナー</text><text x="370" y="444">runner.ts:564</text>
  </g>
  <path class="added" d="M235 42H240" marker-end="url(#m0)"/>
  <text class="lbl" x="14" y="84">入力: m-line と live transport</text>
  <path class="added" d="M465 42H470" marker-end="url(#m0)"/>
  <text class="lbl" x="248" y="84">戻り値: 張り直す transport 集合</text>
  <path class="added" d="M695 42H710V96H480V150" marker-end="url(#m0)"/>
  <text class="lbl" x="700" y="88">確定時に参照</text>
  <path class="removed" d="M122 64V150" marker-end="url(#m0)"/>
  <text class="lbl" x="20" y="114">旧: fp 変更で一律 throw</text>
  <path class="added" d="M600 172H710" marker-end="url(#m0)"/>
  <text class="lbl" x="612" y="140">association 張り直し</text>
  <path class="added" d="M390 194V250H122V280" marker-end="url(#m0)"/>
  <text class="lbl" x="160" y="244">旧 pair を遮断</text>
  <path class="added" d="M510 194V280" marker-end="url(#m0)"/>
  <text class="lbl" x="518" y="238">connected のとき</text>
  <path class="added" d="M830 194V280" marker-end="url(#m0)"/>
  <text class="lbl" x="838" y="238">新 SCTP の DC</text>
  <path class="added" d="M480 324V410" marker-end="url(#m0)"/>
  <text class="lbl" x="488" y="372">WPT で回帰を検証</text>
  <g transform="translate(10 488)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路・部品</text>
  </g>
</svg>

- [packages/webrtc/src/peerConnection.ts:2348](review-diff:packages/webrtc/src/peerConnection.ts:2348): 1章の入口。検証の戻り値を受け取り、[peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426) でそのまま staging に渡します。判定は 1 回だけです。
- [packages/webrtc/src/negotiation/descriptionValidation.ts:171](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171): 1章。m-line ごとに live transport を引き、[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23) の判定を集めます。戻り値は張り直す transport の集合です。
- [packages/webrtc/src/negotiationTransaction.ts:616](review-diff:packages/webrtc/src/negotiationTransaction.ts:616): 張り直す transport の集合を、description の確定まで resources に預かります。rollback や置き換えで自動的に破棄されます。
- [packages/webrtc/src/negotiation/remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554): 2章。確定時に旧接続を片付けてから新しい association を始めます。
- [packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440): 4章。SCTP を旧 port で終わらせ、新 port で始めます。
- [packages/webrtc/src/transport/dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452): 3章。旧相手が旧経路で送り続ける DTLS と RTP/RTCP を新しい接続に渡しません。
- [packages/webrtc/src/dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299): 5章。新しい相手の DataChannel の `open` を task で発火します。
- [packages/webrtc/src/transport/dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474): 6章。今つながっている相手の証明書を返す新しい公開 API です。
- [packages/webrtc/tools/wpt-runner/runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564): 7章。WPT のテスト側で `getRemoteCertificates()` の戻り値を正しく判定できるようにしました。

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
<svg class="f1" viewBox="0 0 920 380" role="img" aria-label="1章 判定の Before / After">
  <defs>
    <marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240" tabindex="0">
    <rect x="10" y="20" width="220" height="44" rx="6"/>
    <text x="20" y="38">① validateRemote</text><text x="20" y="54">descriptionValidation.ts:240</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171" tabindex="0">
    <rect x="270" y="20" width="240" height="44" rx="6"/>
    <text x="280" y="38">② planDtlsAssociations</text><text x="280" y="54">descriptionValidation.ts:171</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23" tabindex="0">
    <rect x="560" y="20" width="240" height="44" rx="6"/>
    <text x="570" y="38">③ planDtlsAssociation</text><text x="570" y="54">dtlsAssociationPlan.ts:23</text>
  </g>
  <g class="box gone" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75" tabindex="0">
    <rect x="10" y="160" width="220" height="44" rx="6"/>
    <text x="20" y="178">④ reject → throw</text><text x="20" y="194">dtlsAssociationPlan.ts:75</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64" tabindex="0">
    <rect x="350" y="160" width="220" height="44" rx="6"/>
    <text x="360" y="178">⑤ newAssociation</text><text x="360" y="194">dtlsAssociationPlan.ts:64</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:62" tabindex="0">
    <rect x="700" y="160" width="200" height="44" rx="6"/>
    <text x="710" y="178">⑥ reuse</text><text x="710" y="194">dtlsAssociationPlan.ts:62</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2426" tabindex="0">
    <rect x="560" y="270" width="240" height="44" rx="6"/>
    <text x="570" y="288">⑦ stageNewDtlsAssociations</text><text x="570" y="304">peerConnection.ts:2426</text>
  </g>
  <path class="same" d="M230 42H270" marker-end="url(#m1)"/>
  <path class="added" d="M510 42H560" marker-end="url(#m1)"/>
  <path class="removed" d="M120 64V160" marker-end="url(#m1)"/>
  <text class="lbl" x="20" y="112">旧: fp 変更で一律 reject</text>
  <path class="added" d="M680 64V120H120V160" marker-end="url(#m1)"/>
  <text class="lbl" x="250" y="114">fp だけ / pranswer / fp なし</text>
  <path class="added" d="M680 64V120H460V160" marker-end="url(#m1)"/>
  <text class="lbl" x="486" y="114">fp と ICE / role 反転</text>
  <path class="same" d="M800 64V160" marker-end="url(#m1)"/>
  <text class="lbl" x="808" y="114">fp 同じ</text>
  <path class="added" d="M460 204V235H680V270" marker-end="url(#m1)"/>
  <text class="lbl" x="472" y="258">確定時に渡す</text>
  <g transform="translate(10 344)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① validateRemote** — 入力は remote description と signaling state、出力は張り直す transport の集合です。live な状態へ何も書き込まずに検証します。修正前はここで「接続中の transport の fingerprint が違う」ことを見つけると、ICE 資格情報を見ずに一律で `InvalidModificationError` を投げていました（図の赤い点線）。修正後は②の結果をそのまま返します。[packages/webrtc/src/negotiation/descriptionValidation.ts:240](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240)

**② planDtlsAssociations** — 入力は remote SDP、出力は `newAssociation` になった transport の集合です。m-line ごとにどの live transport を記述しているかを決めてから③を呼びます。BUNDLE の非 tag メンバーは③に渡さず、tag と fingerprint が違えば拒否します（[descriptionValidation.ts:211](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:211)）。BUNDLE から外れて別の transport へ移る m-line は、共有中の transport を記述していないので reuse にします（[descriptionValidation.ts:187](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:187)）。[packages/webrtc/src/negotiation/descriptionValidation.ts:171](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171)

**③ planDtlsAssociation** — 入力は live transport・m-line・description の種類・その m-line が live transport を記述しているかどうか、出力は reuse / newAssociation / reject のどれかです。transport が `connecting` / `connected` でなければ条件に当たらず reuse です。fingerprint の比較は表記ゆれ（大文字小文字・コロン）を正規化して集合で行います。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23)

**④ reject** — 次の場合は条件を満たさないので拒否し、それまでの接続は `connected` のまま残ります。fingerprint がない・未対応のハッシュだけ（[dtlsAssociationPlan.ts:42](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:42)）、pranswer で fingerprint が変わった（[dtlsAssociationPlan.ts:67](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:67)）、fingerprint だけが変わり ICE は同じ。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75)

**⑤ newAssociation** — offer / answer で fingerprint と ICE 資格情報が両方変わったときに返します。fingerprint が同じでも、ICE が変わり DTLS の role（setup）が反転した場合は RFC 8842 §3.1 に従って張り直します（[dtlsAssociationPlan.ts:58](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:58)）。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64)

**⑥ reuse** — fingerprint が同じで role も反転しないときの出力です。ICE が変わっていれば同じ相手の ICE restart として扱うので、association を保ちます。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:62](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:62)

**⑦ stageNewDtlsAssociations** — 入力は①の結果で、出力は transaction の resources に預けた集合です。検証と適用で別々に判定すると結論が食い違うおそれがあるため、判定は 1 回だけにして作り直しません。pranswer では預けません。[packages/webrtc/src/peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426)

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

**差分の読み順**: [descriptionValidation.ts:240](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:240) → [descriptionValidation.ts:171](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:171) → [dtlsAssociationPlan.ts:23](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:23) → [dtlsAssociationPlan.ts:64](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:64) → [dtlsAssociationPlan.ts:75](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:75) → [dtls-fingerprint.ts:132](review-diff:packages/webrtc/src/transport/dtls-fingerprint.ts:132) → [peerConnection.ts:2426](review-diff:packages/webrtc/src/peerConnection.ts:2426)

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
<svg class="f2" viewBox="0 0 980 410" role="img" aria-label="2章 commit 手順の Before / After">
  <defs>
    <marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2231" tabindex="0">
    <rect x="10" y="20" width="210" height="44" rx="6"/>
    <text x="20" y="38">① pinReplacedAssociations</text><text x="20" y="54">peerConnection.ts:2231</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2234" tabindex="0">
    <rect x="250" y="20" width="220" height="44" rx="6"/>
    <text x="260" y="38">② commitIceRestartIfAnyStaged</text><text x="260" y="54">peerConnection.ts:2234</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554" tabindex="0">
    <rect x="500" y="20" width="240" height="44" rx="6"/>
    <text x="510" y="38">③ startsNewDtlsAssociation</text><text x="510" y="54">remoteMediaApplication.ts:554</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:510" tabindex="0">
    <rect x="770" y="20" width="200" height="44" rx="6"/>
    <text x="780" y="38">④ setRemoteParams</text><text x="780" y="54">dtls.ts:510</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:560" tabindex="0">
    <rect x="10" y="150" width="210" height="44" rx="6"/>
    <text x="20" y="168">⑤ retireAssociationPath</text><text x="20" y="184">dtls.ts:560</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="250" y="150" width="240" height="44" rx="6"/>
    <text x="260" y="168">⑥ resetForNewDtlsAssociation</text><text x="260" y="184">sctpManager.ts:440</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:571" tabindex="0">
    <rect x="520" y="150" width="220" height="44" rx="6"/>
    <text x="530" y="168">⑦ beginNewAssociation</text><text x="530" y="184">dtls.ts:571</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:2463" tabindex="0">
    <rect x="770" y="150" width="200" height="44" rx="6"/>
    <text x="780" y="168">⑧ applyDeferredRemoteSctp</text><text x="780" y="184">peerConnection.ts:2463</text>
  </g>
  <g class="box">
    <rect x="250" y="280" width="240" height="44" rx="6"/>
    <text x="260" y="298">⑨ old（旧ピア）</text><text x="260" y="314">①の旧 selected pair 経由</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:646" tabindex="0">
    <rect x="770" y="280" width="200" height="44" rx="6"/>
    <text x="780" y="298">⑩ start()</text><text x="780" y="314">dtls.ts:646</text>
  </g>
  <path class="added" d="M220 42H250" marker-end="url(#m2)"/>
  <path class="same" d="M470 42H500" marker-end="url(#m2)"/>
  <text class="lbl" x="472" y="16">新 association か</text>
  <path class="same" d="M740 42H770" marker-end="url(#m2)"/>
  <text class="lbl" x="742" y="16">no</text>
  <path class="added" d="M620 64V110H115V150" marker-end="url(#m2)"/>
  <text class="lbl" x="250" y="104">yes（1章で newAssociation）</text>
  <path class="added" d="M220 172H250" marker-end="url(#m2)"/>
  <path class="added" d="M490 172H520" marker-end="url(#m2)"/>
  <path class="added" d="M740 172H770" marker-end="url(#m2)"/>
  <path class="added" d="M370 194V280" marker-end="url(#m2)"/>
  <text class="lbl" x="378" y="242">SCTP ABORT</text>
  <path class="added" d="M620 194V248H420V280" marker-end="url(#m2)"/>
  <text class="lbl" x="430" y="238">close_notify</text>
  <path class="added" d="M870 194V280" marker-end="url(#m2)"/>
  <text class="lbl" x="878" y="242">b と handshake</text>
  <g transform="translate(10 360)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路（この章はなし）</text>
    <line class="added" x1="360" y1="10" x2="384" y2="10"/><text x="390" y="14">足した経路</text>
  </g>
</svg>

修正前は 1章の検証で拒否されていたため、この手順には到達しませんでした。同じ相手の ICE restart（③で no）は④の従来経路に進みます。

**① pinReplacedAssociations** — 入力は 1章で預けた張り直す transport の集合、出力は各 transport の今の selected pair の記録です。ICE の世代を切り替える前に旧 pair を固定します。世代が変わると selected pair が消え、old 宛ての ABORT や close_notify を送る経路がなくなるためです。[packages/webrtc/src/peerConnection.ts:2231](review-diff:packages/webrtc/src/peerConnection.ts:2231)、本体は [packages/webrtc/src/transport/dtls.ts:550](review-diff:packages/webrtc/src/transport/dtls.ts:550) と [packages/webrtc/src/negotiationTransaction.ts:624](review-diff:packages/webrtc/src/negotiationTransaction.ts:624)

**② commitIceRestartIfAnyStaged** — 入力は stage 済みの ICE restart、出力は切り替えた ICE 世代です。既存の関数で、b の ufrag / pwd で ICE が新しい世代になります。この処理自体は変えていません。[packages/webrtc/src/peerConnection.ts:2234](review-diff:packages/webrtc/src/peerConnection.ts:2234)

**③ startsNewDtlsAssociation** — 入力は DTLS transport、出力は 1章で預けた集合に含まれるかどうか（真偽値）です。remote answer はここ、remote offer は `setLocalDescription` の [packages/webrtc/src/negotiation/transportActivation.ts:162](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:162) で同じ分岐をします。[packages/webrtc/src/negotiation/remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554)

**④ setRemoteParams** — ③が no のとき、つまり同じ association のままのときの従来経路です。入力は remote DTLS parameters で、出力は現在の association の認証条件の更新（または不一致なら `failed`）です。呼び出しは [remoteMediaApplication.ts:565](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:565) です。[packages/webrtc/src/transport/dtls.ts:510](review-diff:packages/webrtc/src/transport/dtls.ts:510)

**⑤ retireAssociationPath** — 入力は旧 association の carrier、出力は ICE から切り離された旧 carrier です。以後は old から受信せず、送信は①で固定した pair だけを使います。[packages/webrtc/src/transport/dtls.ts:560](review-diff:packages/webrtc/src/transport/dtls.ts:560)

**⑥ resetForNewDtlsAssociation** — 入力は DTLS transport、出力は旧 SCTP の終了と新しい SCTP association の結び付けです。旧 SCTP を ABORT で終わらせ、新しい SCTP association を結び付けます。詳しくは 4章です。`try { ⑥ } finally { ⑦ }` の形なので、⑥が失敗しても⑦は必ず走ります。[packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440)

**⑦ beginNewAssociation** — 入力は b の DTLS parameters、出力は `connecting` になった transport と、古い association を破棄する非同期処理です。association 番号を進め、進行中のハンドシェイクを無効にします。old に close_notify を送ってからソケットを閉じ、SRTP 鍵・readiness・未認証で溜めた受信を捨てて `connecting` にします。古いハンドシェイクの続きが新しい接続を `connected` にすることはありません。SPED（ICE の binding に DTLS を載せる方式）では古いセッションを止めてから新しいセッションを用意します（[dtls.ts:585](review-diff:packages/webrtc/src/transport/dtls.ts:585)）。[packages/webrtc/src/transport/dtls.ts:571](review-diff:packages/webrtc/src/transport/dtls.ts:571)

**⑧ applyDeferredRemoteSctp** — 入力は 4章で保留していた b の `sctp-port` / `max-message-size`、出力は新しい SCTP association への適用です。ここで初めて適用します（4章）。[packages/webrtc/src/peerConnection.ts:2463](review-diff:packages/webrtc/src/peerConnection.ts:2463)

**⑨ old（旧ピア）** — 手順の外側にいる相手です。①で固定した旧 selected pair 経由でだけ ⑥の SCTP ABORT と ⑦の close_notify を受け取り、DataChannel と DTLS transport を閉じます。旧ピアを閉じないまま a を新ピアへ移すのが handover の前提です。

**⑩ start()** — 入力は新しい remote parameters と新しい carrier、出力は b の証明書で検証された新しい handshake です。詳細は `startSerial` の [dtls.ts:1067](review-diff:packages/webrtc/src/transport/dtls.ts:1067) にあります。b の fingerprint で証明書を検証し、合わなければ `failed` になり、old には戻りません。[packages/webrtc/src/transport/dtls.ts:646](review-diff:packages/webrtc/src/transport/dtls.ts:646)

**確認方法**:

- handover マトリクス（向き × DTLS role × bundlePolicy）: [packages/webrtc/tests/issue/927.test.ts:51](review-file:packages/webrtc/tests/issue/927.test.ts:51)。同じ transport が b の証明書で connected になり、old が close_notify を受け取ることを確かめます。
- SPED: [927.test.ts:150](review-file:packages/webrtc/tests/issue/927.test.ts:150)、証明書不一致: [927.test.ts:717](review-file:packages/webrtc/tests/issue/927.test.ts:717)
- 中断と失敗: 張り直し中の再 handover [927.test.ts:903](review-file:packages/webrtc/tests/issue/927.test.ts:903)、`close()` [927.test.ts:941](review-file:packages/webrtc/tests/issue/927.test.ts:941)、切替後の想定外失敗でも元に戻らない [927.test.ts:1097](review-file:packages/webrtc/tests/issue/927.test.ts:1097)
- 固定した pair でだけ送る性質（PBT）: [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369](review-file:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369)

**差分の読み順**: [peerConnection.ts:2231](review-diff:packages/webrtc/src/peerConnection.ts:2231) → [negotiationTransaction.ts:624](review-diff:packages/webrtc/src/negotiationTransaction.ts:624) → [dtls.ts:550](review-diff:packages/webrtc/src/transport/dtls.ts:550) → [remoteMediaApplication.ts:554](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:554) → [transportActivation.ts:162](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:162) → [dtls.ts:560](review-diff:packages/webrtc/src/transport/dtls.ts:560) → [dtls.ts:571](review-diff:packages/webrtc/src/transport/dtls.ts:571) → [dtls.ts:646](review-diff:packages/webrtc/src/transport/dtls.ts:646) → [peerConnection.ts:2463](review-diff:packages/webrtc/src/peerConnection.ts:2463)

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
<svg class="f3" viewBox="0 0 960 350" role="img" aria-label="3章 旧経路の受信遮断の Before / After">
  <defs>
    <marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1069" tabindex="0">
    <rect x="10" y="20" width="220" height="44" rx="6"/>
    <text x="20" y="38">① createIceTransport</text><text x="20" y="54">dtls.ts:1069</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50" tabindex="0">
    <rect x="250" y="20" width="220" height="44" rx="6"/>
    <text x="260" y="38">② fromPreviousSelectedPair</text><text x="260" y="54">dtls-ice-transport.ts:50</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:51" tabindex="0">
    <rect x="490" y="20" width="220" height="44" rx="6"/>
    <text x="500" y="38">③ DTLS を破棄</text><text x="500" y="54">dtls-ice-transport.ts:51</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:69" tabindex="0">
    <rect x="730" y="20" width="210" height="44" rx="6"/>
    <text x="740" y="38">④ deliverAuthenticated</text><text x="740" y="54">dtls-ice-transport.ts:69</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:571" tabindex="0">
    <rect x="10" y="150" width="220" height="44" rx="6"/>
    <text x="20" y="168">⑤ 新 association（b）</text><text x="20" y="184">dtls.ts:571</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1452" tabindex="0">
    <rect x="250" y="150" width="220" height="44" rx="6"/>
    <text x="260" y="168">⑥ onIceDatagram の判定</text><text x="260" y="184">dtls.ts:1452</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1453" tabindex="0">
    <rect x="490" y="150" width="220" height="44" rx="6"/>
    <text x="500" y="168">⑦ RTP/RTCP を破棄</text><text x="500" y="184">dtls.ts:1453</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1510" tabindex="0">
    <rect x="730" y="150" width="210" height="44" rx="6"/>
    <text x="740" y="168">⑧ handleMediaPacket</text><text x="740" y="184">dtls.ts:1510</text>
  </g>
  <path class="same" d="M230 42H250" marker-end="url(#m3)"/>
  <text class="lbl" x="14" y="84">旧 selected pair の DTLS が来る</text>
  <path class="added" d="M470 42H490" marker-end="url(#m3)"/>
  <text class="lbl" x="496" y="84">旧 association の carrier は false</text>
  <path class="added" d="M900 64V110H360V64" marker-end="url(#m3)"/>
  <text class="lbl" x="500" y="124">認証済みの現世代 pair で true にする</text>
  <path class="added" d="M330 64V120H120V150" marker-end="url(#m3)"/>
  <text class="lbl" x="196" y="116">true のとき配送</text>
  <path class="removed" d="M270 64V136H80V150" marker-end="url(#m3)"/>
  <text class="lbl" x="16" y="132">旧: 常に配送</text>
  <path class="added" d="M470 172H490" marker-end="url(#m3)"/>
  <text class="lbl" x="496" y="214">旧 pair からの RTP もここで破棄</text>
  <path class="same" d="M360 150V126H840V150" marker-end="url(#m3)"/>
  <text class="lbl" x="500" y="142">現世代は SRTP で復号</text>
  <path class="removed" d="M360 194V230H840V194" marker-end="url(#m3)"/>
  <text class="lbl" x="500" y="248">旧: 旧 pair も新 SRTP へ</text>
  <g transform="translate(10 304)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① createIceTransport** — 入力は DTLS transport の association 番号、出力は `acceptPreviousSelectedPair` の初期値です。初回の association（番号 0）だけ true で始めます。張り直した association の carrier は false で始めるので、旧 pair の DTLS は届きません。[packages/webrtc/src/transport/dtls.ts:1069](review-diff:packages/webrtc/src/transport/dtls.ts:1069)

**② fromPreviousSelectedPair** — 入力は ICE datagram と `acceptPreviousSelectedPair`、出力は旧 pair の DTLS を配送するか破棄するかです。旧 selected pair から来た DTLS を、`acceptPreviousSelectedPair` が true のときだけ渡します。修正前は常に渡していたので、old の DTLS レコードが新しい association に届くことがありました。[packages/webrtc/src/transport/dtls-ice-transport.ts:50](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50)

**③ DTLS を破棄** — ②が false のときの出力です。旧 pair の DTLS はここで捨て、新しい association にも古い association にも渡しません。[packages/webrtc/src/transport/dtls-ice-transport.ts:51](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:51)

**④ deliverAuthenticated** — 入力は現世代の認証済み datagram、出力は配送と `acceptPreviousSelectedPair` の更新です。現在の世代の認証済み pair から DTLS を受け取ったら true にします。これで b と再び ICE restart した後は、b の旧 pair からの DTLS を従来どおり受け取れます。[packages/webrtc/src/transport/dtls-ice-transport.ts:69](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:69)

**⑤ 新 association（b）** — ⑦⑧を通って b のデータが届く先です。②が true のときは旧 pair 由来の DTLS も届きますが、handover 直後は false なので b の現世代の path だけです。association の番号と carrier の作り直しは `beginNewAssociation` です。[packages/webrtc/src/transport/dtls.ts:571](review-diff:packages/webrtc/src/transport/dtls.ts:571)

**⑥ onIceDatagram の判定** — 入力は ICE から渡された media datagram、出力は配送・buffer・破棄のどれかです。旧 pair 由来の media は、張り直し直後の `previousPairOfReplacedAssociation` が true の間だけ捨てます。[packages/webrtc/src/transport/dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452)

**⑦ RTP / RTCP を破棄** — ⑥で旧 pair と判定されたときの出力です。old が旧 selected pair で送り続ける RTP/RTCP は新しい接続に届きません。[packages/webrtc/src/transport/dtls.ts:1453](review-diff:packages/webrtc/src/transport/dtls.ts:1453)

**⑧ handleMediaPacket** — 入力は現世代の認証済み media datagram、出力は新しい SRTP/SRTCP 鍵での復号とアプリへの配送です。新しい相手から認証済みのデータを受け取った時点で ⑥の制限は外れます（[dtls.ts:1446](review-diff:packages/webrtc/src/transport/dtls.ts:1446)）。[packages/webrtc/src/transport/dtls.ts:1510](review-diff:packages/webrtc/src/transport/dtls.ts:1510)

**確認方法**:

- old が旧 pair で送り続ける RTP が新しい接続に届かない: [packages/webrtc/tests/issue/927.test.ts:360](review-file:packages/webrtc/tests/issue/927.test.ts:360)
- b との ICE restart 後は旧 pair の DTLS を受け取る: [927.test.ts:305](review-file:packages/webrtc/tests/issue/927.test.ts:305)
- carrier の性質（PBT、性質 C）: [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369](review-file:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts:369)

**差分の読み順**: [dtls.ts:1069](review-diff:packages/webrtc/src/transport/dtls.ts:1069) → [dtls-ice-transport.ts:50](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:50) → [dtls-ice-transport.ts:69](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:69) → [dtls.ts:1446](review-diff:packages/webrtc/src/transport/dtls.ts:1446) → [dtls.ts:1452](review-diff:packages/webrtc/src/transport/dtls.ts:1452) → [dtls.ts:1510](review-diff:packages/webrtc/src/transport/dtls.ts:1510)

## 4章 SCTP の張り直し: 旧 port で終わらせ、新 port で始める

**結論**: 新しい相手の `sctp-port` は、旧 SCTP の ABORT を送り終えるまで保留します。旧 SCTP の停止に失敗しても、answer 全体は失敗させず、旧 DataChannel を閉じて新しい association を結び付けます。

<style>
.f4 text{font:12px var(--review-mono);fill:currentColor}
.f4 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f4 .same{stroke:var(--review-muted);fill:none}
.f4 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f4 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f4 .lbl{fill:var(--review-muted)}
.f4 [data-review-link]{cursor:pointer}
.f4 [data-review-link]:hover rect,.f4 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f4" viewBox="0 0 980 390" role="img" aria-label="4章 SCTP の張り直しの Before / After">
  <defs>
    <marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:473" tabindex="0">
    <rect x="10" y="20" width="290" height="44" rx="6"/>
    <text x="20" y="38">① setRemoteSCTP</text><text x="20" y="54">sctpManager.ts:473</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:440" tabindex="0">
    <rect x="345" y="20" width="290" height="44" rx="6"/>
    <text x="355" y="38">② resetForNewDtlsAssociation</text><text x="355" y="54">sctpManager.ts:440</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:297" tabindex="0">
    <rect x="680" y="20" width="290" height="44" rx="6"/>
    <text x="690" y="38">③ resetAssociation</text><text x="690" y="54">sctp.ts:297</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:300" tabindex="0">
    <rect x="10" y="140" width="290" height="44" rx="6"/>
    <text x="20" y="158">④ this.stop()</text><text x="20" y="174">sctp.ts:300</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:303" tabindex="0">
    <rect x="345" y="140" width="290" height="44" rx="6"/>
    <text x="355" y="158">⑤ closeDataChannels（失敗時）</text><text x="355" y="174">sctp.ts:303</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:329" tabindex="0">
    <rect x="680" y="140" width="290" height="44" rx="6"/>
    <text x="690" y="158">⑥ bindAssociation</text><text x="690" y="174">sctp.ts:329</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:462" tabindex="0">
    <rect x="10" y="260" width="290" height="44" rx="6"/>
    <text x="20" y="278">⑦ discardDeferredRemoteSctp</text><text x="20" y="294">sctpManager.ts:462</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:451" tabindex="0">
    <rect x="345" y="260" width="290" height="44" rx="6"/>
    <text x="355" y="278">⑧ applyDeferredRemoteSctp</text><text x="355" y="294">sctpManager.ts:451</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sctpManager.ts:485" tabindex="0">
    <rect x="680" y="260" width="290" height="44" rx="6"/>
    <text x="690" y="278">⑨ setRemoteSCTPNow</text><text x="690" y="294">sctpManager.ts:485</text>
  </g>
  <path class="added" d="M300 42H345" marker-end="url(#m4)"/>
  <text class="lbl" x="300" y="88">新 association なら確定時に呼ぶ</text>
  <path class="same" d="M635 42H680" marker-end="url(#m4)"/>
  <path class="same" d="M825 64V110H155V140" marker-end="url(#m4)"/>
  <text class="lbl" x="180" y="104">stop() を呼ぶ</text>
  <path class="removed" d="M940 64V124" marker-end="url(#m4)"/>
  <text class="lbl" x="720" y="112">旧: 失敗で reject</text>
  <path class="added" d="M300 162H345" marker-end="url(#m4)"/>
  <text class="lbl" x="302" y="204">失敗時だけ旧 DC を閉じる</text>
  <path class="added" d="M635 162H680" marker-end="url(#m4)"/>
  <path class="added" d="M825 184V220H490V260" marker-end="url(#m4)"/>
  <text class="lbl" x="600" y="214">保留した port を適用</text>
  <path class="added" d="M635 282H680" marker-end="url(#m4)"/>
  <g transform="translate(10 350)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① setRemoteSCTP** — 入力は remote の application m-line、出力は保留または即時適用です。張り直す transport なら、b の `sctp-port` / `max-message-size` をすぐに適用せず保留します。すぐに適用すると、④の ABORT が b の新しい port 宛てになり、old に届きません（図の赤い点線）。[packages/webrtc/src/sctpManager.ts:473](review-diff:packages/webrtc/src/sctpManager.ts:473)

**② resetForNewDtlsAssociation** — 入力は張り直す DTLS transport、出力はその transport に載っている SCTP の reset です。2章の⑥から呼ばれ、張り直す DTLS transport に載っている SCTP だけを③に渡します。[packages/webrtc/src/sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440)

**③ resetAssociation** — 入力は DTLS transport、出力は新しい association が結び付いた状態です。旧 SCTP を④で `stop()` し、成功・失敗のどちらでも旧 DataChannel が閉じた状態で⑥に進みます。[packages/webrtc/src/transport/sctp.ts:297](review-diff:packages/webrtc/src/transport/sctp.ts:297)

**④ this.stop()** — 入力は旧 SCTP association、出力は old への ABORT（旧 sctp-port 宛て）です。修正前は stop の失敗がそのまま reject になり、answer 全体が失敗していました（赤い点線）。[packages/webrtc/src/transport/sctp.ts:300](review-diff:packages/webrtc/src/transport/sctp.ts:300)

**⑤ closeDataChannels（失敗時）** — ④が失敗したときの出力です。例外を外へ出さずに旧 DataChannel を閉じ、⑥へ進めるようにします。成功時は `stop()` 側で旧 channel が閉じます。`changelog.md` に Behavior change として記載しています。[packages/webrtc/src/transport/sctp.ts:303](review-diff:packages/webrtc/src/transport/sctp.ts:303)

**⑥ bindAssociation** — 入力は DTLS transport、出力は新しい SCTP association を bound した状態です。新旧の SCTP を同じ DTLS transport に結び付け直し、旧 association の DTLS bridge は切り離すので、旧 SCTP が新しい DTLS に書き込むことはありません（[sctp.ts:363](review-diff:packages/webrtc/src/transport/sctp.ts:363)）。[packages/webrtc/src/transport/sctp.ts:329](review-diff:packages/webrtc/src/transport/sctp.ts:329)

**⑦ discardDeferredRemoteSctp** — 入力は保留済みの remote SCTP 情報、出力はそれを捨てた状態です。description の適用が失敗したとき（[peerConnection.ts:2525](review-diff:packages/webrtc/src/peerConnection.ts:2525)、[transportActivation.ts:185](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:185)）と `close()` のときに、保留を捨てます。失敗した answer の port が次の description に混ざることはありません。[packages/webrtc/src/sctpManager.ts:462](review-diff:packages/webrtc/src/sctpManager.ts:462)

**⑧ applyDeferredRemoteSctp** — 入力は保留済みの `sctp-port` / `max-message-size`、出力は⑨の呼び出しです。2章の⑧です。remote offer の経路では [transportActivation.ts:188](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:188) です。[packages/webrtc/src/sctpManager.ts:451](review-diff:packages/webrtc/src/sctpManager.ts:451)

**⑨ setRemoteSCTPNow** — 入力は b の application m-line、出力は新しい SCTP association に適用した remote port / max-message-size です。保留していた値を適用し、新しい SCTP は b の port で始まります。[packages/webrtc/src/sctpManager.ts:485](review-diff:packages/webrtc/src/sctpManager.ts:485)

**確認方法**:

- 旧 port で ABORT、新 port で開始: [packages/webrtc/tests/issue/927.test.ts:237](review-file:packages/webrtc/tests/issue/927.test.ts:237)
- 旧 SCTP の停止失敗でも b とつながる: [927.test.ts:1177](review-file:packages/webrtc/tests/issue/927.test.ts:1177)
- 失敗した answer の保留が次に残らない: [927.test.ts:1059](review-file:packages/webrtc/tests/issue/927.test.ts:1059)

**差分の読み順**: [sctpManager.ts:473](review-diff:packages/webrtc/src/sctpManager.ts:473) → [sctpManager.ts:440](review-diff:packages/webrtc/src/sctpManager.ts:440) → [sctp.ts:297](review-diff:packages/webrtc/src/transport/sctp.ts:297) → [sctp.ts:300](review-diff:packages/webrtc/src/transport/sctp.ts:300) → [sctp.ts:303](review-diff:packages/webrtc/src/transport/sctp.ts:303) → [sctp.ts:329](review-diff:packages/webrtc/src/transport/sctp.ts:329) → [sctp.ts:363](review-diff:packages/webrtc/src/transport/sctp.ts:363) → [sctpManager.ts:451](review-diff:packages/webrtc/src/sctpManager.ts:451) → [sctpManager.ts:462](review-diff:packages/webrtc/src/sctpManager.ts:462)

## 5章 DataChannel の open: 相手が作った channel の `open` を task として発火する

**結論**: 相手が作った DataChannel の `open` は、`datachannel` イベントの後に task として発火します。修正前は同期で発火していたため、`await` の後に `onopen` を付けるアプリは `open` を取りこぼしていました。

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
<svg class="f5" viewBox="0 0 920 300" role="img" aria-label="5章 DataChannel open の発火タイミングの Before / After">
  <defs>
    <marker id="m5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:814" tabindex="0">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① DATA_CHANNEL_OPEN 受信</text><text x="20" y="54">sctp.ts:814</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:299" tabindex="0">
    <rect x="230" y="20" width="220" height="44" rx="6"/>
    <text x="240" y="38">② setReadyStateFromRemote</text><text x="240" y="54">dataChannel.ts:299</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:317" tabindex="0">
    <rect x="470" y="20" width="210" height="44" rx="6"/>
    <text x="480" y="38">③ queuedOpenEvent</text><text x="480" y="54">dataChannel.ts:317</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:345" tabindex="0">
    <rect x="700" y="20" width="200" height="44" rx="6"/>
    <text x="710" y="38">④ flushQueuedOpenEvent</text><text x="710" y="54">dataChannel.ts:345</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/tests/datachannel/acceptance.test.ts:95" tabindex="0">
    <rect x="230" y="150" width="220" height="44" rx="6"/>
    <text x="240" y="168">⑤ await datachannel 後</text><text x="240" y="184">onopen を設定</text>
  </g>
  <path class="same" d="M210 42H230" marker-end="url(#m5)"/>
  <path class="added" d="M450 42H470" marker-end="url(#m5)"/>
  <text class="lbl" x="452" y="84">open は task に</text>
  <path class="added" d="M680 42H700" marker-end="url(#m5)"/>
  <text class="lbl" x="682" y="84">次の task で発火</text>
  <path class="same" d="M450 172H800V64" marker-end="url(#m5)"/>
  <text class="lbl" x="460" y="166">ハンドラが先に付く</text>
  <path class="removed" d="M340 64V110H340V150" marker-end="url(#m5)"/>
  <text class="lbl" x="20" y="110">旧: 同期で発火 → 取りこぼす</text>
  <g transform="translate(10 260)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① DATA_CHANNEL_OPEN の受信** — 入力は相手の DATA_CHANNEL_OPEN、出力は ACK と `datachannel` イベントです。ACK を返して `datachannel` イベントを発火してから②を呼びます。[packages/webrtc/src/transport/sctp.ts:814](review-diff:packages/webrtc/src/transport/sctp.ts:814)

**② setReadyStateFromRemote** — 入力は相手が作った channel、出力は `readyState` が `open` になった状態です。状態はすぐに `open` にしますが、`open` イベントは③に任せます。[packages/webrtc/src/dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299)

**③ queuedOpenEvent** — 入力は `queueOpenEvent` 付きの open 遷移、出力は次の task の予約です。`setImmediate` で予約し、それまでに `closing` / `closed` になったら予約を取り消します（[dataChannel.ts:311](review-diff:packages/webrtc/src/dataChannel.ts:311)）。[packages/webrtc/src/dataChannel.ts:317](review-diff:packages/webrtc/src/dataChannel.ts:317)

**④ flushQueuedOpenEvent** — 入力は予約済みの task、出力は `open` イベントの発火です。[packages/webrtc/src/dataChannel.ts:345](review-diff:packages/webrtc/src/dataChannel.ts:345)

**⑤ await datachannel 後に onopen を設定** — アプリ側の入力です。`await` で `datachannel` イベントを待ってから `onopen` を付けると、修正前は同期で発火済みの `open` を取りこぼしました。修正後は④の次の task で届くので、ハンドラが先に付きます。WPT `handover-datachannel.html` はこの形で書かれています。[packages/webrtc/tests/datachannel/acceptance.test.ts:95](review-diff:packages/webrtc/tests/datachannel/acceptance.test.ts:95)

**確認方法**:

- open の発火タイミング: [packages/webrtc/tests/datachannel/acceptance.test.ts:95](review-file:packages/webrtc/tests/datachannel/acceptance.test.ts:95)
- WPT `handover-datachannel.html` の PASS: [packages/webrtc/wpt/baseline.json:143](review-file:packages/webrtc/wpt/baseline.json:143)

**差分の読み順**: [sctp.ts:814](review-diff:packages/webrtc/src/transport/sctp.ts:814) → [dataChannel.ts:299](review-diff:packages/webrtc/src/dataChannel.ts:299) → [dataChannel.ts:311](review-diff:packages/webrtc/src/dataChannel.ts:311) → [dataChannel.ts:317](review-diff:packages/webrtc/src/dataChannel.ts:317) → [dataChannel.ts:345](review-diff:packages/webrtc/src/dataChannel.ts:345)

## 6章 相手の証明書: `getRemoteCertificates()` で今の association の証明書を返す

**結論**: `RTCDtlsTransport.getRemoteCertificates()` を追加しました。`connected` のときだけ、今の association で認証した相手の end-entity 証明書 1 件の DER をコピーして返します。張り直し中（`connecting`）や未接続では空配列です。

<style>
.f6 text{font:12px var(--review-mono);fill:currentColor}
.f6 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f6 .same{stroke:var(--review-muted);fill:none}
.f6 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f6 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f6 .lbl{fill:var(--review-muted)}
.f6 [data-review-link]{cursor:pointer}
.f6 [data-review-link]:hover rect,.f6 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f6" viewBox="0 0 900 310" role="img" aria-label="6章 getRemoteCertificates の Before / After">
  <defs>
    <marker id="m6" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/tests/issue/927.dtls.test.ts:32" tabindex="0">
    <rect x="10" y="30" width="200" height="44" rx="6"/>
    <text x="20" y="48">① アプリ</text><text x="20" y="64">getRemoteCertificates を呼ぶ</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:474" tabindex="0">
    <rect x="240" y="30" width="220" height="44" rx="6"/>
    <text x="250" y="48">② getRemoteCertificates</text><text x="250" y="64">dtls.ts:474</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1716" tabindex="0">
    <rect x="490" y="30" width="220" height="44" rx="6"/>
    <text x="500" y="48">③ currentRemoteCertificate</text><text x="500" y="64">dtls.ts:1716</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:476" tabindex="0">
    <rect x="10" y="170" width="200" height="44" rx="6"/>
    <text x="20" y="188">⑥ return []</text><text x="20" y="204">connecting / closed</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:477" tabindex="0">
    <rect x="490" y="170" width="220" height="44" rx="6"/>
    <text x="500" y="188">④ ArrayBuffer を複製</text><text x="500" y="204">dtls.ts:477</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:479" tabindex="0">
    <rect x="240" y="170" width="220" height="44" rx="6"/>
    <text x="250" y="188">⑤ return [copy]</text><text x="250" y="204">dtls.ts:479</text>
  </g>
  <path class="added" d="M210 52H240" marker-end="url(#m6)"/>
  <path class="same" d="M460 52H490" marker-end="url(#m6)"/>
  <path class="removed" d="M110 74V130" marker-end="url(#m6)"/>
  <text class="lbl" x="14" y="100">旧: このメソッドは無い</text>
  <path class="added" d="M540 74V150H110V170" marker-end="url(#m6)"/>
  <text class="lbl" x="250" y="130">not connected</text>
  <path class="added" d="M620 74V170" marker-end="url(#m6)"/>
  <text class="lbl" x="628" y="130">connected</text>
  <path class="added" d="M490 192H460" marker-end="url(#m6)"/>
  <g transform="translate(10 268)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① アプリ** — 入力は何もなく、transport の `getRemoteCertificates()` を呼びます。修正前はこのメソッド自体が無く、呼べませんでした（赤い点線の代わりに本文で示す）。[packages/webrtc/tests/issue/927.dtls.test.ts:32](review-diff:packages/webrtc/tests/issue/927.dtls.test.ts:32)

**② getRemoteCertificates** — 入力は transport の状態、出力は相手の証明書 1 件の `ArrayBuffer` の配列（未接続なら空配列）です。毎回新しい配列と `ArrayBuffer` を返すので、呼び出し元が書き換えても次の呼び出しに影響しません。[packages/webrtc/src/transport/dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474)

**③ currentRemoteCertificate** — 入力は transport の状態、出力は end-entity 証明書のバイト列または undefined です。`connected` でなければ undefined を返します。[packages/webrtc/src/transport/dtls.ts:1716](review-diff:packages/webrtc/src/transport/dtls.ts:1716)

**④ ArrayBuffer を複製** — 入力は認証済みの証明書バイト列、出力はコピーした `ArrayBuffer` です。保持しているバッファをそのまま返さず、1 回ごとに複製します。[packages/webrtc/src/transport/dtls.ts:477](review-diff:packages/webrtc/src/transport/dtls.ts:477)

**⑤ return [copy]** — 入力は複製した `ArrayBuffer`、出力は 1 件だけ入った配列です。werift は end-entity 証明書だけを持つので、配列の長さは最大 1 です。[packages/webrtc/src/transport/dtls.ts:479](review-diff:packages/webrtc/src/transport/dtls.ts:479)

**⑥ return []** — ③が undefined を返したときの出力です。`new` / `connecting` / `closed` では空配列を返します。handover の張り直し中は `connecting` なので空、接続後は新しい相手の証明書になります。[packages/webrtc/src/transport/dtls.ts:476](review-diff:packages/webrtc/src/transport/dtls.ts:476)

**確認方法**:

- 未接続時は空: [packages/webrtc/tests/issue/927.dtls.test.ts:14](review-file:packages/webrtc/tests/issue/927.dtls.test.ts:14)
- `connected` 後に 1 件、毎回別の `ArrayBuffer`: [927.dtls.test.ts:32](review-file:packages/webrtc/tests/issue/927.dtls.test.ts:32)
- handover 中は空、接続後は b の証明書、WPT PASS: [packages/webrtc/wpt/baseline.json:827](review-file:packages/webrtc/wpt/baseline.json:827)

**差分の読み順**: [dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474) → [dtls.ts:476](review-diff:packages/webrtc/src/transport/dtls.ts:476) → [dtls.ts:477](review-diff:packages/webrtc/src/transport/dtls.ts:477) → [dtls.ts:479](review-diff:packages/webrtc/src/transport/dtls.ts:479) → [dtls.ts:1716](review-diff:packages/webrtc/src/transport/dtls.ts:1716)

## 7章 WPT ランナー: テスト側の ArrayBuffer を werift と同じ realm にそろえる

**結論**: WPT `getRemoteCertificates.html` の失敗は werift の不具合ではありませんでした。WPT のテストコードは Node の `vm` で作った別の realm（`ArrayBuffer` などのコンストラクタが別物になるグローバルの組）で動くため、`cert instanceof ArrayBuffer` が false になっていました。ランナーの sandbox に Node 本体の `ArrayBuffer` と型付き配列を渡しました。

<style>
.f7 text{font:12px var(--review-mono);fill:currentColor}
.f7 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f7 .same{stroke:var(--review-muted);fill:none}
.f7 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f7 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f7 .lbl{fill:var(--review-muted)}
.f7 [data-review-link]{cursor:pointer}
.f7 [data-review-link]:hover rect,.f7 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f7" viewBox="0 0 900 310" role="img" aria-label="7章 WPT ランナーの realm の Before / After">
  <defs>
    <marker id="m7" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:474" tabindex="0">
    <rect x="10" y="40" width="210" height="44" rx="6"/>
    <text x="20" y="58">① getRemoteCertificates</text><text x="20" y="74">dtls.ts:474</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:580" tabindex="0">
    <rect x="250" y="40" width="220" height="44" rx="6"/>
    <text x="260" y="58">② createContext</text><text x="260" y="74">runner.ts:580</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564" tabindex="0">
    <rect x="500" y="40" width="220" height="44" rx="6"/>
    <text x="510" y="58">③ HOST_BINARY_DATA_GLOBALS</text><text x="510" y="74">runner.ts:564</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/tools/wpt-runner/runner.ts:594" tabindex="0">
    <rect x="500" y="160" width="220" height="44" rx="6"/>
    <text x="510" y="178">④ sandbox に展開</text><text x="510" y="194">runner.ts:594</text>
  </g>
  <g class="box">
    <rect x="250" y="160" width="220" height="44" rx="6"/>
    <text x="260" y="178">⑤ instanceof ArrayBuffer</text><text x="260" y="194">WPT のテスト</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/wpt/baseline.json:827" tabindex="0">
    <rect x="10" y="160" width="210" height="44" rx="6"/>
    <text x="20" y="178">⑥ true → PASS</text><text x="20" y="194">baseline.json:827</text>
  </g>
  <path class="same" d="M115 84V140H360V160" marker-end="url(#m7)"/>
  <text class="lbl" x="120" y="134">戻り値</text>
  <path class="removed" d="M300 84V160" marker-end="url(#m7)"/>
  <text class="lbl" x="14" y="120">旧: vm realm の ArrayBuffer → false</text>
  <path class="added" d="M610 84V160" marker-end="url(#m7)"/>
  <path class="added" d="M500 182H470" marker-end="url(#m7)"/>
  <text class="lbl" x="474" y="224">host realm の ArrayBuffer → true</text>
  <path class="added" d="M250 182H220" marker-end="url(#m7)"/>
  <text class="lbl" x="222" y="224">成功</text>
  <g transform="translate(10 268)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text>
    <line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text>
  </g>
</svg>

**① getRemoteCertificates** — 入力は呼び出し、出力は werift が持つ Node 本体の realm の `ArrayBuffer` です。この値自体は修正前後で同じです。[packages/webrtc/src/transport/dtls.ts:474](review-diff:packages/webrtc/src/transport/dtls.ts:474)

**② createContext** — 入力は WPT のテストファイルとタイトル、出力は `vm` の sandbox です。修正前は sandbox に `ArrayBuffer` などを渡しておらず、テスト側は vm の realm の `ArrayBuffer` を使っていました。[packages/webrtc/tools/wpt-runner/runner.ts:580](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:580)

**③ HOST_BINARY_DATA_GLOBALS** — 入力は何もなく、出力は `ArrayBuffer`・`DataView`・型付き配列をまとめた表です。Node 本体の realm のコンストラクタをここで参照します。[packages/webrtc/tools/wpt-runner/runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564)

**④ sandbox に展開** — 入力は③の表、出力は sandbox のグローバルです。`...HOST_BINARY_DATA_GLOBALS` で sandbox に展開し、テスト側が使う `ArrayBuffer` を werift と同じ realm にします。[packages/webrtc/tools/wpt-runner/runner.ts:594](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:594)

**⑤ instanceof ArrayBuffer** — 入力は①の返り値とテスト側の `ArrayBuffer`、出力は真偽値です。WPT のテストは `assert_true(cert instanceof ArrayBuffer, ...)` を呼びます。[third_party/wpt/webrtc/RTCDtlsTransport-getRemoteCertificates.html:64](review-file:third_party/wpt/webrtc/RTCDtlsTransport-getRemoteCertificates.html:64)

**⑥ true → PASS** — 修正後は⑤が true になり、WPT の subtest が PASS します。修正後 10 回の full run ですべて PASS したので baseline に追加しました。[packages/webrtc/wpt/baseline.json:827](review-diff:packages/webrtc/wpt/baseline.json:827)

**確認方法**:

- 修正後の WPT full run 10 回すべてで PASS したので baseline に追加しました（[packages/webrtc/wpt/baseline.json:827](review-file:packages/webrtc/wpt/baseline.json:827)）。sandbox の修正を戻すと、この subtest が回帰として検出されます。
- 修正前後を 6 回ずつ交互に full run したところ、結果が一貫して変わった subtest は `getRemoteCertificates` だけでした（修正後 6/6 PASS、修正前 0/6 PASS）。

**差分の読み順**: [runner.ts:564](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:564) → [runner.ts:580](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:580) → [runner.ts:594](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:594) → [baseline.json:827](review-diff:packages/webrtc/wpt/baseline.json:827)

## 具体例の通し追跡: a が old から b へ乗り換える

入力: `a` は `old` と音声 + DataChannel で接続済み（old の sctp-port は 5000）。`a` が ICE restart 付きの offer を作り、**別の PC `b`**（別の証明書、別の ufrag、sctp-port 5001 とします）が answer を返します。この answer を `a.setRemoteDescription()` に渡します。

| 段階 | 章（図の箱） | a の transport の状態 |
| --- | --- | --- |
| 入口と検証 | 全体マップ → 1章 ①②③⑤ | live の fingerprint = old、answer = b → 違う。ufrag も old ≠ b → newAssociation。修正前は④で throw |
| 預ける | 1章 ⑦ | `newDtlsAssociations = {a の transport}`。まだ何も変えない |
| 保留 | 4章 ① | b の sctp-port 5001 を保留。SCTP はまだ 5000 |
| 経路の固定 | 2章 ① | old との selected pair を記録 |
| ICE 切替 | 2章 ② | ICE は b の ufrag の世代へ。旧 pair は「前の selected pair」になる |
| 旧経路の切り離し | 2章 ③⑤ | 旧 carrier は old から受信しない |
| SCTP の終了と再設定 | 2章 ⑥ → 4章 ②③④⑤⑥⑧⑨ | old へ ABORT（port 5000）。old と a の DataChannel は closed。新しい SCTP を結び付け、sctp-port 5001 を適用 |
| DTLS の終了 | 2章 ⑦ | old へ close_notify。DTLS state は `connected → connecting`。`getRemoteCertificates()` は ⑥章の ⑥で `[]` |
| 受信の振り分け | 3章 ①②③⑥⑦⑧ | old が旧 pair で送る RTP / DTLS は捨てる。b の現世代は新しい SRTP で復号 |
| 新しい接続 | 2章 ⑩ | b と handshake、b の fingerprint で検証 → `connected` |
| 証明書の取得 | 6章 ①②③④⑤ | `getRemoteCertificates()` は b の証明書 1 件（新しい配列）を返す |
| DataChannel | 5章 ①②③④⑤ | b が作った DataChannel の `open` が次の task で、`await` 後に付けたハンドラへ届く |

同じ入力で b の answer の fingerprint だけが old と同じ（ICE だけ変わる）なら、1章 ③ で reuse になり、DTLS・SCTP・DataChannel はそのまま続きます（[packages/webrtc/tests/issue/927.test.ts:269](review-file:packages/webrtc/tests/issue/927.test.ts:269)）。

実ブラウザでも同じ流れを確かめました。[e2e/tests/datachannel/handover.test.ts:12](review-file:e2e/tests/datachannel/handover.test.ts:12) はブラウザが old 役で、werift が送る ABORT / close_notify を受けて 5 秒以内に閉じることを確かめます（consent 切れの約 30 秒より早い）。[handover.test.ts:53](review-file:e2e/tests/datachannel/handover.test.ts:53) はブラウザが b 役です。werift 側の手順は [e2e/server/handler/datachannel/handover.ts:8](review-file:e2e/server/handler/datachannel/handover.ts:8) にあります。

## 判断理由

- **fingerprint と ICE の両方を条件にした理由**: fingerprint だけの変更では、同じ経路で認証先だけを差し替える改ざんと区別できません。ICE 資格情報も変わっていれば、経路ごと別の相手に移ったと判断できます。
- **pranswer では張り直さない理由**: pranswer は暫定の answer で、後で最終 answer に置き換わります。暫定の段階で旧接続を壊すと戻せないので、最終 answer で張り直します（[packages/webrtc/tests/issue/927.test.ts:758](review-file:packages/webrtc/tests/issue/927.test.ts:758)）。
- **失敗しても old に戻さない理由**: ⑦の後は old に close_notify を送り、鍵も捨てています。戻すと old 側は閉じているのに a だけが old とつながっているつもりになるため、`failed` にして呼び出し元に伝えます。
- **判定を 1 回にした理由**: 検証と適用で別々に判定すると、間に状態が変わったときに結論が食い違います。検証の結果をそのまま staging に渡しています。
- **`getRemoteCertificates()` を 1 件のコピーにした理由**: werift は end-entity 証明書だけを保持しており、内部のバッファをそのまま返すと呼び出し元の書き換えが次の呼び出しに漏れるためです。
- **同じ証明書を使い回す相手**（`certificateScope: "process"` など）: SDP からは同じ相手の ICE restart と区別できません（werift は `a=tls-id` を持たないため）。role が変わらなければ接続を保ちます（[packages/webrtc/tests/issue/927.test.ts:417](review-file:packages/webrtc/tests/issue/927.test.ts:417)）。`docs/browser-api-compatibility.md` に書いています。

## リスク

- **コードの最新 revision `2f6230aae`（develop のマージ）ではテストを再実行していません。** このマージで `packages/webrtc` の 24 ファイルが変わっています（CI の並列実行・PBT suite・テスト補助など）。CI の結果で確認する必要があります。
- **コメント整理（`4c6816bac`）の後は `npm test` 全体を再実行していません。** この変更はコメントだけで、コメントとテストの対応を検査する `sourceTestLinks` などのテストは実行しました（下の表）。
- **Firefox の E2E は新しいファイルを 1 回実行しただけです。** 全 Firefox suite は PR の CI の `firefox-e2e` ジョブで実行されます。
- **carrier の PBT で、retire 時に pin を上書きする誤りを見つける力は弱いです**（意図的に壊した版で 100 seed 中 2 件だけ失敗）。この誤りは実接続の回帰テスト（2章の確認方法）でも検出されます。
- **`npm run doc:check` は未実施です**（未コミットの doc 変更があると必ず失敗するため）。代わりに `npm run doc` を 2 回実行し、生成物のハッシュが一致することを確認しました。
- **この文書の修正ではコードを変えていません。** コードのテスト一式・型チェック・PBT・WPT はこの修正では再実行していません。文書は `review-document validate` で確認しています。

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
