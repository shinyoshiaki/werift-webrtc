---
ide:
  viewer: review-document
  version: 1
  title: "werift/polyfill でブラウザ向けライブラリをドロップインで動かす"
  dock: right
  baseCommit: 99e8090565acb711206c4ae34f5500b7f82e2103
---
# werift/polyfill でブラウザ向けライブラリをドロップインで動かす

## 1. 概要

`installPolyfill()` を呼ぶだけで、ブラウザ向けの WebRTC ライブラリを **コードを変えずに** Node.js 上で動かせる範囲を広げました。ライブラリが止まっていた原因は次の 3 点で、どれも直しています。

- `window` にイベントのメソッドがない（`beforeunload` を登録できない）
- ライブラリが書き換えたローカル offer（SDP munging）を `setLocalDescription()` が拒否する
- `track` イベントが description の更新より前に発火する

あわせて、ポリフィルが入れる 18 個の対象を個別に無効にできる `polyfills` オプションを追加しました。`werift/polyfill` の `RTCPeerConnection` は、既定で `compatibility: "standard"` になります。

この文書は、2 回のレビューでの指摘と修正を反映した最新の状態（`1a891a4d1`）を説明します。チケットのレビュー状態は approved です。

## 2. 修正前の問題と修正後の全体像

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-danger)">Before（develop）</strong>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.6">
<li><code>window.addEventListener("beforeunload", …)</code> → <code>TypeError</code>（<code>window = globalThis</code> だけ）</li>
<li>書き換えた offer の <code>setLocalDescription()</code> → 必ず <code>InvalidModificationError</code></li>
<li><code>setRemoteDescription()</code> の途中で <code>track</code> が発火。ハンドラから見た <code>pc.remoteDescription</code> は古い（初回は <code>null</code>）</li>
<li>入れる対象は全部か無しか。既定は werift 独自の互換挙動</li>
</ol>
</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-success)">After</strong>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.6">
<li><code>WindowEventsPolyfill</code> が install ごとの <code>EventTarget</code> を <code>window</code> に付ける（リスナー上限なし）</li>
<li><code>assertApplicableOfferModification</code> が、適用できる「絞り込み」だけを通し、それ以外は状態を変えずに拒否する</li>
<li>description と signaling state の更新、<code>signalingstatechange</code> の後に <code>track</code> を発火（answer の commit が通知する track も含む）</li>
<li><code>polyfills: { &lt;target&gt;: false }</code> で個別に無効化。既定は <code>compatibility: "standard"</code></li>
</ol>
</div>
</div>

左右は同じ 4 項目を並べています。赤の縁が変更前の問題、緑の縁が変更後です。

## 3. 修正後の仕組み

### 3.1 ローカル offer の SDP munging の判定

W3C の `setLocalDescription()` は、SDP が `[[LastCreatedOffer]]` と 1 文字でも違えば `InvalidModificationError` にします。ブラウザ向けライブラリには、`createOffer()` で作った offer のコーデック順や fmtp を書き換え、もう一度 `setLocalDescription()` するものがあります。Chrome はこれを受け付けます。

werift も受け付けるようにしました（W3C からの意図的な逸脱。オプションなし、`compatibility: "standard"` でも同じ）。ただし、werift のトランスポートやトランシーバーの状態と食い違う変更は、何も変えずに拒否します。判定は次の順に進みます。下のボタンで変更の種類を選ぶと、どこで判定されるかが図に表示されます。

<style>
.munge-flow-3d5f svg rect { fill: var(--review-surface); stroke: var(--review-border); }
.munge-flow-3d5f svg rect.is-pass { stroke: var(--review-success); stroke-width: 2; }
.munge-flow-3d5f svg rect.is-stop { stroke: var(--review-danger); stroke-width: 2.5; fill: var(--review-bg); }
.munge-flow-3d5f svg rect.is-apply { stroke: var(--review-success); stroke-width: 2.5; fill: var(--review-bg); }
.munge-flow-3d5f svg rect.is-idle { opacity: 0.45; }
.munge-flow-3d5f svg text { fill: var(--review-fg); font-family: var(--review-font); }
.munge-flow-3d5f svg text.sub { fill: var(--review-muted); font-size: 10px; }
.munge-flow-3d5f .choices { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.munge-flow-3d5f button { border: 1px solid var(--review-border); background: var(--review-surface); color: var(--review-fg); padding: 3px 9px; border-radius: 4px; font-family: var(--review-font); font-size: 12px; cursor: pointer; }
.munge-flow-3d5f button.ok { border-left: 4px solid var(--review-success); }
.munge-flow-3d5f button.ng { border-left: 4px solid var(--review-danger); }
.munge-flow-3d5f button.is-selected { outline: 2px solid var(--review-accent); }
.munge-flow-3d5f .verdict { margin: 6px 0 0; font-family: var(--review-font); font-size: 13px; color: var(--review-fg); min-height: 1.4em; }
</style>

<div class="munge-flow-3d5f">
<div class="choices"></div>
<svg viewBox="0 0 760 150" width="100%" role="img" aria-label="munged offer → o= 行 → 構造 → setup → SSRC/RID/msid → コーデック → 適用">
<g stroke="var(--review-muted)" stroke-width="1.5"><line x1="104" y1="45" x2="124" y2="45"/><line x1="226" y1="45" x2="246" y2="45"/><line x1="348" y1="45" x2="368" y2="45"/><line x1="470" y1="45" x2="490" y2="45"/><line x1="592" y1="45" x2="612" y2="45"/></g>
<rect data-node="origin" x="4" y="14" width="100" height="62" rx="6"/>
<rect data-node="structure" x="124" y="14" width="102" height="62" rx="6"/>
<rect data-node="setup" x="246" y="14" width="102" height="62" rx="6"/>
<rect data-node="ssrc" x="368" y="14" width="102" height="62" rx="6"/>
<rect data-node="codec" x="490" y="14" width="102" height="62" rx="6"/>
<rect data-node="apply" x="612" y="14" width="144" height="62" rx="6"/>
<g font-size="13" text-anchor="middle">
<text x="54" y="38">o= 行</text><text class="sub" x="54" y="56">最後に作った offer か</text>
<text x="175" y="38">構造</text><text class="sub" x="175" y="52">m-line 数・kind・MID</text><text class="sub" x="175" y="65">方向・BUNDLE・ICE・DTLS</text>
<text x="297" y="38">a=setup</text><text class="sub" x="297" y="52">作った role か、未接続の</text><text class="sub" x="297" y="65">transport の actpass</text>
<text x="419" y="38">SSRC / RID</text><text class="sub" x="419" y="52">msid・SSRC group</text><text class="sub" x="419" y="65">simulcast・SCTP port</text>
<text x="541" y="38">コーデック</text><text class="sub" x="541" y="52">提示済みの PT だけ</text><text class="sub" x="541" y="65">primary が残る</text>
<text x="684" y="38">適用</text><text class="sub" x="684" y="52">localDescription・answer</text><text class="sub" x="684" y="65">送信側に反映</text>
</g>
<g font-size="11" text-anchor="middle" fill="var(--review-danger)"><text class="reject-label" x="300" y="112"></text></g>
</svg>
<p class="verdict" aria-live="polite"></p>
</div>

<script>
(() => {
  const root = document.querySelector(".munge-flow-3d5f");
  const order = ["origin", "structure", "setup", "ssrc", "codec", "apply"];
  const cases = [
    { label: "コーデックの並び替え", stop: "apply", text: "受け付ける: 並び順が localDescription と answer の解釈、送信の PT に反映される" },
    { label: "コーデックの削除", stop: "apply", text: "受け付ける: primary が 1 つ以上残れば、answer はその中から選ぶ" },
    { label: "fmtp の変更", stop: "apply", text: "受け付ける: 例 usedtx / stereo。相手の remoteDescription と送信側の codec に届く" },
    { label: "rtcp-fb / 拡張ヘッダーの削除", stop: "apply", text: "受け付ける: 提示を絞る変更" },
    { label: "actpass（未接続の transport）", stop: "apply", text: "受け付ける: werift 自身の localDescription がこのとき actpass を書く。role は answer が決める" },
    { label: "別の createOffer() の offer", stop: "origin", text: "拒否: o= 行が違う。古い状態の offer の answer で、後からの変更まで交渉済みになってしまう（1 回目のレビューで修正）" },
    { label: "方向 / ICE ufrag の変更", stop: "structure", text: "拒否: transport と transceiver の状態と食い違う" },
    { label: "actpass（接続済み）", stop: "setup", text: "拒否: 接続中の association の DTLS role が変わりうる（1 回目のレビューで修正）" },
    { label: "msid の変更", stop: "ssrc", text: "拒否: 送信側のストリームと食い違う（1 回目のレビューで修正）" },
    { label: "未提示の PT を追加", stop: "codec", text: "拒否: 作った offer にないコーデックは適用できない" },
    { label: "RED / FEC だけを残す", stop: "codec", text: "拒否: media を運ぶ primary codec が残らない（1 回目のレビューで修正）" },
  ];
  const choices = root.querySelector(".choices");
  const verdict = root.querySelector(".verdict");
  const render = (index) => {
    const item = cases[index];
    const stopAt = order.indexOf(item.stop);
    root.querySelectorAll("rect[data-node]").forEach((node) => {
      const at = order.indexOf(node.dataset.node);
      let cls = "";
      if (at < stopAt) cls = "is-pass";
      else if (at === stopAt) cls = item.stop === "apply" ? "is-apply" : "is-stop";
      else cls = "is-idle";
      node.setAttribute("class", cls);
    });
    const label = root.querySelector(".reject-label");
    if (item.stop === "apply") {
      label.textContent = "";
    } else {
      const x = 4 + order.indexOf(item.stop) * 122 + 51;
      label.setAttribute("x", String(x));
      label.textContent = "InvalidModificationError（状態は変わらない）";
    }
    verdict.textContent = item.label + " → " + item.text;
    choices.querySelectorAll("button").forEach((button, i) => button.classList.toggle("is-selected", i === index));
  };
  cases.forEach((item, index) => {
    const button = document.createElement("button");
    button.textContent = item.label;
    button.className = item.stop === "apply" ? "ok" : "ng";
    button.addEventListener("click", () => render(index));
    choices.appendChild(button);
  });
  render(0);
})();
</script>

判定の一覧（図と同じ内容）:

- **受け付ける**: コーデックの並び替え・削除（RTX / RED / FEC / telephone-event / CN 以外の primary が残る）、fmtp の変更、rtcp-fb と拡張ヘッダーの削除、未接続の transport での `a=setup:actpass`、werift が解釈しない行
- **拒否する**（`InvalidModificationError`、状態は変わらない）: 別の `createOffer()` の offer（`o=` 行）、m-line 数・kind・MID・port 0・方向、BUNDLE、ICE ufrag / pwd、DTLS fingerprint、作った role 以外の `a=setup`（接続済みの `actpass` を含む）、`a=msid` と SSRC の `msid`、SSRC・SSRC group・simulcast RID・SCTP port、未提示のコーデック / PT / rtcp-fb / 拡張ヘッダー、primary のない m-line、primary のない RTX
- 一度も `createOffer()` していない接続への offer は、元にする offer がないので従来どおり拒否します。

判定の本体は [packages/webrtc/src/negotiation/offerMunging.ts:51](review-file:packages/webrtc/src/negotiation/offerMunging.ts:51)、呼び出しは [packages/webrtc/src/peerConnection.ts:1476](review-file:packages/webrtc/src/peerConnection.ts:1476)、actpass を判定する transport の解決は [packages/webrtc/src/peerConnection.ts:1076](review-file:packages/webrtc/src/peerConnection.ts:1076) です。upstream WPT 向けの厳密な W3C チェックは、AGENTS.md の方針どおり runner のラッパー [packages/webrtc/tools/wpt-runner/strictLocalOffer.ts:32](review-file:packages/webrtc/tools/wpt-runner/strictLocalOffer.ts:32) にだけ置いています。

### 3.2 古い offer が negotiationneeded を消していた問題（1 回目のレビューで修正）

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-danger)">Before（munging 受け入れの初版）</strong>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.6">
<li><code>offer1 = createOffer()</code></li>
<li><code>sender.setStreams([stream])</code>（changeSeq が進む）</li>
<li><code>offer2 = createOffer()</code></li>
<li><code>setLocalDescription(offer1)</code> → offer2 の書き換えとして <b>受け付ける</b></li>
<li><code>noteAppliedOffer(offer2 の changeSeq)</code> を記録</li>
<li>answer 後は「交渉済み」になり <code>negotiationneeded</code> が出ない。相手は新しい stream を知らない</li>
</ol>
</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-success)">After</strong>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.6">
<li>werift は <code>createOffer()</code> ごとに <code>o=</code> の session id を変え、適用後の <code>localDescription</code> も同じ <code>o=</code> を保つ</li>
<li>offer1 は <code>o=</code> が offer2 と違うので <b>拒否</b>（develop と同じ）</li>
<li>offer2 から <code>a=msid</code> を消した offer も <b>拒否</b></li>
<li>ライブラリの munging は <code>o=</code> を変えないので、これまでどおり通る</li>
</ol>
</div>
</div>

再現テストは [packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:236](review-file:packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:236) です。古い offer を受け付ける前提に変えていた [packages/webrtc/tests/negotiation/cases/negotiationTransaction.test.ts](review-diff:packages/webrtc/tests/negotiation/cases/negotiationTransaction.test.ts:commit:93cefb7d3) と fuzz の [packages/webrtc/tests/pbt/fuzz/episodes.ts](review-diff:packages/webrtc/tests/pbt/fuzz/episodes.ts:commit:93cefb7d3) は、拒否する元の期待値に戻しました。

### 3.3 `a=setup:actpass` の扱い（1 回目のレビューで修正）

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-danger)">Before</strong><br>
作った role の代わりの <code>actpass</code> を、transport の状態に関係なく受け付けていた。接続済みの association でも、相手の answer によって DTLS role が変わりうる
</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-success)">After</strong><br>
m-line の transport が <code>new</code>（まだ接続していない）ときだけ <code>actpass</code> を受け付ける。これは werift 自身の <code>localDescription</code> が <code>actpass</code> を書く条件と同じ。接続済みなら拒否する
</div>
</div>

背景: 再 offer では `createOffer()` の SDP が確定済みの role（例 `passive`）を書きますが、適用後の `pc.localDescription` は未接続の transport に `actpass` を書きます。`pc.localDescription` を書き換えて適用し直すライブラリは、この `actpass` を送ってきます。受け付けと拒否の両方を [packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:307](review-file:packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:307) と [packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:329](review-file:packages/webrtc/tests/negotiation/cases/offerMunging.test.ts:329) で確かめています。

### 3.4 `track` の発火タイミング

W3C の「set the session description」は、description と signaling state を更新して `signalingstatechange` を発火した **後** に `track` を発火すると定めています。ライブラリは `ontrack` の中で `pc.remoteDescription.sdp` から mid とコーデックを読みます。

<div>
<svg viewBox="0 0 760 236" width="100%" role="img" aria-label="track の発火順序: develop、初版の answer 経路、現在">
<g font-family="var(--review-font)" font-size="12">
<text x="4" y="18" fill="var(--review-danger)" font-weight="bold">develop: setRemoteDescription(offer)</text>
<g stroke="var(--review-border)" fill="var(--review-surface)"><rect x="4" y="26" width="150" height="30" rx="5" stroke="var(--review-danger)" stroke-width="2"/><rect x="170" y="26" width="170" height="30" rx="5"/><rect x="356" y="26" width="170" height="30" rx="5"/><rect x="542" y="26" width="110" height="30" rx="5"/></g>
<g fill="var(--review-fg)" text-anchor="middle"><text x="79" y="45">track（mid が未反映）</text><text x="255" y="45">remoteDescription 更新</text><text x="441" y="45">signalingstatechange</text><text x="597" y="45">resolve</text></g>

<text x="4" y="96" fill="var(--review-warning)" font-weight="bold">初版: setLocalDescription(answer)（2 回目のレビューの指摘）</text>
<g stroke="var(--review-border)" fill="var(--review-surface)"><rect x="4" y="104" width="130" height="30" rx="5"/><rect x="150" y="104" width="130" height="30" rx="5"/><rect x="296" y="104" width="190" height="30" rx="5" stroke="var(--review-danger)" stroke-width="2"/><rect x="502" y="104" width="140" height="30" rx="5"/><rect x="658" y="104" width="98" height="30" rx="5"/></g>
<g fill="var(--review-fg)" text-anchor="middle"><text x="69" y="123">stable / ssc</text><text x="215" y="123">release（空）</text><text x="391" y="123">commit 中に track が即発火</text><text x="572" y="123">完了処理（失敗も）</text><text x="707" y="123">resolve</text></g>

<text x="4" y="174" fill="var(--review-success)" font-weight="bold">現在: どの経路も</text>
<g stroke="var(--review-border)" fill="var(--review-surface)"><rect x="4" y="182" width="170" height="30" rx="5"/><rect x="190" y="182" width="150" height="30" rx="5"/><rect x="356" y="182" width="170" height="30" rx="5"/><rect x="542" y="182" width="110" height="30" rx="5" stroke="var(--review-success)" stroke-width="2"/><rect x="668" y="182" width="88" height="30" rx="5"/></g>
<g fill="var(--review-fg)" text-anchor="middle"><text x="89" y="201">description・state 更新</text><text x="265" y="201">signalingstatechange</text><text x="441" y="201">（answer なら）commit・完了</text><text x="597" y="201">track</text><text x="712" y="201">resolve</text></g>
<g stroke="var(--review-muted)"><line x1="154" y1="41" x2="170" y2="41"/><line x1="340" y1="41" x2="356" y2="41"/><line x1="526" y1="41" x2="542" y2="41"/><line x1="134" y1="119" x2="150" y2="119"/><line x1="280" y1="119" x2="296" y2="119"/><line x1="486" y1="119" x2="502" y2="119"/><line x1="642" y1="119" x2="658" y2="119"/><line x1="174" y1="197" x2="190" y2="197"/><line x1="340" y1="197" x2="356" y2="197"/><line x1="526" y1="197" x2="542" y2="197"/><line x1="652" y1="197" x2="668" y2="197"/></g>
<text x="4" y="230" fill="var(--review-muted)" font-size="11">赤枠: 問題の位置。ssc = signalingstatechange。初版では、commit の後で失敗すると track が出たまま promise が reject されていた</text>
</g>
</svg>
</div>

仕組み:

- 操作の実行中は、transceiver からの track 通知を `holdTrackEvents` で保留し、`releaseTrackEvents` で発火します（[packages/webrtc/src/peerConnection.ts:2473](review-file:packages/webrtc/src/peerConnection.ts:2473)）。
- `setLocalDescription(answer)` では、commit と完了処理の後に release します（[packages/webrtc/src/peerConnection.ts:1806](review-file:packages/webrtc/src/peerConnection.ts:1806)、[packages/webrtc/src/peerConnection.ts:1851](review-file:packages/webrtc/src/peerConnection.ts:1851)）。commit は、RID を得た m-line の track を通知することがあります（2 回目のレビューで修正。差分は [packages/webrtc/src/peerConnection.ts](review-diff:packages/webrtc/src/peerConnection.ts:commit:1a891a4d1)）。
- 失敗した操作は track を発火しません。rollback を通らずに失敗したときは、保留していた通知の「通知済み」の記録を `discardTrackNotices` で元に戻すので、次の commit で通知されます（[packages/webrtc/src/transceiverManager.ts:190](review-file:packages/webrtc/src/transceiverManager.ts:190)）。
- 通知ごとに `isClosed` を確認し、handler が `close()` したら残りは発火しません（[packages/webrtc/src/peerConnection.ts:2490](review-file:packages/webrtc/src/peerConnection.ts:2490)）。
- アプリのリスナーが例外を投げても、他のリスナー・残りの track・操作の続きは止まりません。他の通知と同じ `executeIsolated` / `emitIsolated` / `notifySafely` を使います（[packages/webrtc/src/peerConnection.ts:2501](review-file:packages/webrtc/src/peerConnection.ts:2501)。1 回目のレビューで修正）。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-danger)">Before: 失敗時の通知の取りこぼし</strong><br>
commit が track を通知し、<code>notifiedRemoteTrack</code> に「通知済み」と記録 → 後続処理が失敗 → 保留分を捨てる → 記録は残るので、以後その track は二度と通知されない
</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;background:var(--review-surface)">
<strong style="color:var(--review-success)">After</strong><br>
notice に通知前の状態（<code>previous</code>）を持たせる → 失敗時に <code>discardTrackNotices</code> が記録を戻す（rollback 済みなら何もしない）→ 次の commit が改めて通知する
</div>
</div>

テストは [packages/webrtc/tests/negotiation/cases/trackEventOrder.test.ts:201](review-file:packages/webrtc/tests/negotiation/cases/trackEventOrder.test.ts:201) 以降です。対象は、answer の commit が通知する track の順序、commit の後の失敗（失敗注入）で発火しないこと、その track が次の commit で通知されること、`close()` で残りが止まること、です。この経路を作る共通の Arrange は [packages/webrtc/tests/negotiation/harness/descriptionBehaviorUtils.ts](review-diff:packages/webrtc/tests/negotiation/harness/descriptionBehaviorUtils.ts:commit:1a891a4d1) にあります。

### 3.5 ポリフィル: window イベント、対象ごとの無効化、既定値

<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="padding:8px 10px;border:1px solid var(--review-border);border-top:3px solid var(--review-accent);border-radius:6px;background:var(--review-surface)"><strong>グローバルのコンストラクタ（14）</strong><br><code>RTCPeerConnection</code> … <code>OverconstrainedError</code></div>
<div style="padding:8px 10px;border:1px solid var(--review-border);border-top:3px solid var(--review-accent);border-radius:6px;background:var(--review-surface)"><strong>navigator</strong><br><code>mediaDevices</code>、<code>userAgent</code></div>
<div style="padding:8px 10px;border:1px solid var(--review-border);border-top:3px solid var(--review-accent);border-radius:6px;background:var(--review-surface)"><strong>window</strong><br><code>window</code>、<code>windowEvents</code>（<code>addEventListener</code> / <code>removeEventListener</code> / <code>dispatchEvent</code>）</div>
</div>

上の 18 個の対象は、それぞれ `polyfills: { <target>: false }` で無効にできます。

- `false` にした対象は install も uninstall の復元もしません。不正な値・知らない対象・`userAgent: false` と `userAgent` オプションの併用は、何も書き換える前に `TypeError` になります（[packages/webrtc/src/polyfill/targets.ts:65](review-file:packages/webrtc/src/polyfill/targets.ts:65)）。
- window イベントは、`addEventListener` を持たない `window` にだけ、install ごとの `EventTarget` を結び付けます（[packages/webrtc/src/polyfill/windowEvents.ts:20](review-file:packages/webrtc/src/polyfill/windowEvents.ts:20)）。リスナー上限はなく（`setMaxListeners(0)`）、`beforeunload` はアプリが `window.dispatchEvent(new Event("beforeunload"))` で発火します。
- 型宣言は lib.dom と同じ形（`interface Window` のメソッド、`var window: Window & typeof globalThis`、関数のオーバーロード）にし、lib.dom の宣言と衝突せずにマージされるようにしました（[packages/webrtc/src/polyfill/globals.ts:59](review-file:packages/webrtc/src/polyfill/globals.ts:59)。2 回目のレビューで修正）。
- 既定の `compatibility: "standard"` は [packages/webrtc/src/polyfill/peerConnectionConfig.ts:67](review-file:packages/webrtc/src/polyfill/peerConnectionConfig.ts:67) です。優先順位は、コンストラクタの設定、`peerConnectionConfig`、この既定の順です。

## 4. 判断理由

- **munging を受け付ける**: Chrome の挙動に合わせ、2026-05 のチェック追加より前の werift の動作に戻しました。チェックを残すと、ライブラリ側のコードを変えるしかなくなり、「コードを変えずに動かす」という目的に反します。
- **適用できない変更と古い offer は拒否する**: 何でも通すと、SDP とトランスポート・トランシーバー・送信側の状態が食い違います。`negotiationneeded` の記録もずれます。
- **オプションを設けない**: 切り替えを設けると、ポリフィルと core で既定値が分かれます。W3C どおりの拒否は WPT runner のラッパーだけで再現します。
- **`track` は W3C の順序に直す**: werift 独自の通知（`onTrack`）も同じタイミングにそろえ、例外は他の通知と同じく隔離しました。
- **Opus の既定値は変えない**: werift の既定の Opus には fmtp 行がありません。Opus の fmtp は受信側の希望（RFC 7587）なので、fmtp がなくても送信する RTP は変わりません。fmtp を書き換えるライブラリには `peerConnectionConfig.codecs` で指定できます。

## 5. リスクとレビューで見てほしい点

- `werift/polyfill` の既定が `standard` になるので、既存のポリフィル利用者の挙動が変わります（DTLS 証明書が接続ごと、JSEP どおりのペアリングなど）。changelog の「Behavior changes」に戻し方を書いています。
- `track` の発火が `setRemoteDescription()` の途中から最後に移ります。途中で発火することに依存していたコードは影響を受けます。
- munging の判定は「典型的な munging が通ること」が目標で、Chrome の細部とは合わせていません。拒否の一覧は `offerMunging.ts` の冒頭コメントと [docs/browser-api-compatibility.md](review-diff:docs/browser-api-compatibility.md:commit:93cefb7d3) で同じ内容です。
- WPT ラッパーの判定は operations chain の外で行います。呼び出し時点でまだ終わっていない `createOffer()` の結果は知りません（upstream WPT は `createOffer()` を await するので影響しません）。コメントに制約として書いています。
- `werift/polyfill`（Node 用の entry）を DOM lib と一緒に使うと、14 個のコンストラクタと `navigator.mediaDevices` の宣言は今も衝突します。develop と同じ既存の仕様で、DOM lib の利用者向けには `werift/polyfill/dom` があります。

## 6. 検証結果

2 回目のレビューの修正後（`752c4df42` + `1a891a4d1` の内容）に実行した結果です。`npm run doc:check` だけは、この文書の更新時（HEAD `99e809056`）に実行しました。

| チェック | 結果 |
| --- | --- |
| `npm run type`（ワークスペース全体） | 通過 |
| `npm run test:small` | 通過 |
| `packages/webrtc` の `npm test`（1 回目の修正後） | 158 ファイル、3654 件通過 |
| `npm run pbt:deep`（fuzz / scenario / model / leak） | 0 confirmed。leak のヒープ傾き 4 件は statistical（`--baseline` なしのため未判定） |
| `npm run wpt` | REGRESSION 0（1301 件中 PASS 638） |
| `npm run e2e` | 通過（27 ファイル 77 件、3 ファイル 31 件） |
| `npm run doc:check` | 通過（exit 0） |
| `integration/werift-mediasoup-interop` の `npm test` | 現行 mediasoup の 20 件は通過。mediasoup 3.19.2 の 7 件は、コンテナに pip がなく worker を作れず実行できていない |
| 参照プロジェクトの E2E（実サービス、9 シナリオ） | 9 / 9 通過。出力に認証情報が含まれないこともシナリオ 9 で確認。詳細はチケットのレビュー追加指示 |

新しく追加した拒否・順序・失敗時のテストは、どれも対応する修正を一時的に外すと失敗することを確かめています。

## 7. レビューの経緯

1 回目のレビューの指摘と対応（差分は `93cefb7d3`）:

- 古い offer と msid を書き換えた offer が受け付けられ、`negotiationneeded` が消える → `o=` と msid を比べて拒否（3.2）
- 参照プロジェクトの E2E で、SDK のエラーログにアプリ ID が出る → SDK のログを無効にし、出力に認証情報がないことをテストで確認
- 任意の提案: track リスナーの例外を隔離、RED / FEC だけの m-line と接続済みの `actpass` を拒否、WPT ラッパーの closed と暗黙の `setLocalDescription()` の扱いを修正

2 回目のレビューの指摘と対応（差分は `1a891a4d1`、`752c4df42`）:

- `npm run doc:check` の失敗 → Agent Hook のコミット `253df052f` で消えた `packages/ice/doc/` を再生成して復元（develop と完全に一致）
- `setLocalDescription(answer)` で commit が通知する track の順序と、失敗時の発火 → commit と完了処理の後に release（3.4）
- 失敗時の通知の取りこぼし → `discardTrackNotices`（3.4）
- handler の `close()` 後も残りの track が発火する → 通知ごとに `isClosed` を確認
- `globals.ts` の型が lib.dom と衝突する → lib.dom と同じ形で宣言（3.5）
