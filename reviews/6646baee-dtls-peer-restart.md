---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア再起動の再導入"
  dock: right
  baseCommit: "63858c2d7bd473941fcd8c0940677065f3d26b44"
---
## 1. 概要

接続済みの `DtlsServer` は、v0.28.0 以降、同じ 5-tuple（ICE ペア）で DTLS を最初からやり直す相手の ClientHello を無視していました。このため相手のハンドシェイクはタイムアウトし、メディアと DataChannel が止まっていました。

この変更は、RFC 6347 §4.2.8 に沿ってこの「ピア再起動」を受け入れるようにします。v0.27 以前の「ClientHello を受けたら即 `renegotiation()`」は戻しません。偽装された平文 1 通で鍵が消えるためです。新しいハンドシェイクは接続中の association とは別の **後継（successor）** で進め、Finished・CertificateVerify・`verifyRemoteCertificate`（WebRTC では `a=fingerprint`）をすべて通過した時点で初めて新しい鍵へ乗り換えます。

<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;font-family:var(--review-font);font-size:12.5px;color:var(--review-fg)">
<div style="padding:10px 12px;border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)"><b>v0.27 以前</b><br>張り直しは通るが、<span style="color:var(--review-danger)">偽装 ClientHello 1 通で鍵が消える</span>（ブラインド DoS）</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;background:var(--review-surface)"><b>v0.28.0〜v0.29.3</b><br>安全だが、<span style="color:var(--review-danger)">正規の張り直しも無視</span>され、相手はタイムアウト</div>
<div style="padding:10px 12px;border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;background:var(--review-surface)"><b>この変更</b><br><span style="color:var(--review-success)">正規の張り直しは受け入れ</span>、偽装・失敗では接続中の association に触れない</div>
</div>

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/transport/dtlsPeerRestart.acceptance.test.ts:22](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.acceptance.test.ts:22) の 3 件です。実際の `RTCPeerConnection` 2 つを loopback の ICE でつなぎ、張り直しは同じ ICE ペア上の本物の `DtlsClient` のハンドシェイクで行います。準備処理は [packages/webrtc/tests/transport/dtlsPeerRestartUtils.ts](review-file:packages/webrtc/tests/transport/dtlsPeerRestartUtils.ts) です。

| テスト | 確認すること |
| --- | --- |
| 5.1章: 同じ fingerprint での張り直し | 新しい鍵に乗り換わり、両端の鍵が一致し、RTP と DataChannel の双方向メッセージが張り直しの前後とも届く |
| 1.3章・4章: cookie なしの ClientHello | 鍵・SRTP セッション・状態が変わらず、メディアとデータが流れ続ける |
| 2.2章: fingerprint 不一致の張り直し | 乗り換えず、サーバー側の鍵と状態が変わらない |

- 実行: `cd packages/webrtc && npx vitest run tests/transport/dtlsPeerRestart.acceptance.test.ts`（約 2 秒、10 回連続で成功）。
- 壊して確かめた箇所: 再起動を受け付けない（v0.29.3 の挙動）、乗り換えをしない、SRTP を入れ直さない、ClientHello で即 `renegotiation()`（v0.27 の挙動）、後継の証明書検証を外す。どれも少なくとも 1 件が落ちます。
- 修正前（develop v0.29.4）では 5.1章と 2.2章が落ちます。1.3章・4章は v0.27 以前への後退を検出する役割です。

## 2. 経緯（チケットの調査結果）

- 2022-10-24、`4642916ef`（PR #250）で `if (connected) renegotiation()` が入りました。当時の Chrome が、transceiver を全部 inactive にしたあと m-line を再利用すると DTLS を張り直したためです。
- v0.28.0（#811）で、接続後に古い epoch の handshake record を破棄するようになりました。以降、epoch-0 ClientHello は実質届かなくなりました。
- v0.29.0 で `renegotiation()` 呼び出しが削除され、Breaking change として記載されました。理由は「未認証 ClientHello で鍵を消せる」ことです。
- v0.29.2 で、ハンドシェイク完了時にクライアントの Finished と CertificateVerify を検証するようになりました。「後継ハンドシェイクが完了した = 相手が鍵を持つ」と言えるようになり、安全な再導入の前提がそろいました。
- 現在の Chrome（158）は、`removeTrack.test.ts` の 7 シナリオで接続後の ClientHello を出しませんでした。今の主な対象は、DTLS 状態を失って同じ ICE ペアで張り直す機器や実装です。

## 3. 修正前 → 修正後：接続後の epoch-0 ClientHello の行き先

<div style="font-family:var(--review-font)">
<svg viewBox="0 0 780 400" width="100%" role="img" aria-label="接続後の epoch-0 ClientHello の処理: v0.27 以前、v0.28〜v0.29.3、修正後">
<defs><marker id="pr3-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g font-size="13" font-weight="bold" text-anchor="middle" fill="var(--review-fg)">
<text x="125" y="20">v0.27 以前</text><text x="390" y="20">v0.28.0〜v0.29.3</text><text x="655" y="20">修正後</text>
</g>
<g fill="var(--review-surface)" stroke="var(--review-border)" stroke-width="1.2">
<rect x="10" y="36" width="230" height="46" rx="7"/><rect x="275" y="36" width="230" height="46" rx="7"/><rect x="540" y="36" width="230" height="46" rx="7"/>
</g>
<g fill="var(--review-surface)" stroke-width="2.2">
<rect x="10" y="118" width="230" height="56" rx="7" stroke="var(--review-danger)"/>
<rect x="275" y="118" width="230" height="56" rx="7" stroke="var(--review-danger)"/>
<rect x="540" y="118" width="230" height="56" rx="7" stroke="var(--review-accent)"/>
<rect x="10" y="210" width="230" height="56" rx="7" stroke="var(--review-danger)"/>
<rect x="275" y="210" width="230" height="56" rx="7" stroke="var(--review-border)"/>
<rect x="540" y="210" width="230" height="56" rx="7" stroke="var(--review-success)"/>
<rect x="10" y="302" width="230" height="64" rx="7" stroke="var(--review-danger)"/>
<rect x="275" y="302" width="230" height="64" rx="7" stroke="var(--review-danger)"/>
<rect x="540" y="302" width="230" height="64" rx="7" stroke="var(--review-success)"/>
</g>
<g stroke="var(--review-muted)" stroke-width="1.5" marker-end="url(#pr3-arrow)">
<line x1="125" y1="82" x2="125" y2="116"/><line x1="125" y1="174" x2="125" y2="208"/><line x1="125" y1="266" x2="125" y2="300"/>
<line x1="390" y1="82" x2="390" y2="116"/><line x1="390" y1="174" x2="390" y2="208"/><line x1="390" y1="266" x2="390" y2="300"/>
<line x1="655" y1="82" x2="655" y2="116"/><line x1="655" y1="174" x2="655" y2="208"/><line x1="655" y1="266" x2="655" y2="300"/>
</g>
<g font-size="11.5" text-anchor="middle" fill="var(--review-fg)">
<text x="125" y="56">epoch-0 ClientHello</text><text x="125" y="72" fill="var(--review-muted)">（接続後・平文・偽装可能）</text>
<text x="390" y="56">epoch-0 ClientHello</text><text x="390" y="72" fill="var(--review-muted)">（接続後・平文・偽装可能）</text>
<text x="655" y="56">epoch-0 ClientHello</text><text x="655" y="72" fill="var(--review-muted)">（接続後・平文・偽装可能）</text>
<text x="125" y="140" font-family="var(--review-mono)">server.ts client_hello_1</text><text x="125" y="158" font-family="var(--review-mono)">if (connected) renegotiation()</text>
<text x="390" y="140" font-family="var(--review-mono)">socket.ts handleRecords</text><text x="390" y="158">epoch 0 は未認証 → drop</text>
<text x="655" y="140" font-family="var(--review-mono)">routeLegacy12PeerRestartRecord</text><text x="655" y="158">cookie の門（§4 の判定）</text>
<text x="125" y="232">cipher / dtls / srtp を</text><text x="125" y="250" fill="var(--review-danger)">即座に破棄（cookie も完了も不要）</text>
<text x="390" y="232" fill="var(--review-muted)">server.ts も</text><text x="390" y="250" fill="var(--review-muted)" font-family="var(--review-mono)">ignore ClientHello after connected</text>
<text x="655" y="232">後継 DtlsServer で別に進行</text><text x="655" y="250" fill="var(--review-success)">旧 association は送受信を継続</text>
<text x="125" y="326" fill="var(--review-danger)">偽装 1 通で通信停止</text><text x="125" y="344" fill="var(--review-danger)">（RFC 6347 §4.2.8 の MUST NOT 違反）</text>
<text x="390" y="326" fill="var(--review-danger)">応答なし → 相手はタイムアウト</text><text x="390" y="344" fill="var(--review-danger)">メディア・DataChannel が停止</text>
<text x="655" y="320" fill="var(--review-success)">全検証を通過 → 乗り換え・onPeerRestart</text><text x="655" y="338">偽装・失敗 → 後継だけ破棄</text><text x="655" y="354" fill="var(--review-muted)">（onError / onClose なし）</text>
</g>
<g font-size="11" fill="var(--review-muted)"><rect x="10" y="382" width="12" height="10" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="28" y="391">問題の経路</text><rect x="110" y="382" width="12" height="10" fill="none" stroke="var(--review-accent)" stroke-width="2"/><text x="128" y="391">追加した判定</text><rect x="220" y="382" width="12" height="10" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="238" y="391">修正後の結果</text></g>
</svg>
</div>

同じ入力（接続済みサーバーに届いた epoch-0 ClientHello）を 3 つの版で比べています。v0.27 以前は安全でなく、v0.28〜v0.29.3 は正規の張り直しも捨てていました。修正後は入口で cookie の門を通し、新しいハンドシェイクを旧 association と並行して進めます。

- 入口は [packages/dtls/src/socket.ts:950](review-file:packages/dtls/src/socket.ts:950) で、record ごとに `routeLegacy12PeerRestartRecord` へ先に渡します。差分は [packages/dtls/src/socket.ts](review-diff:packages/dtls/src/socket.ts:950) です。
- 判定の本体は [packages/dtls/src/server.ts:321](review-file:packages/dtls/src/server.ts:321) です。

## 4. ClientHello の門：何を通し、何を捨てるか

<div style="font-family:var(--review-font)">
<svg viewBox="0 0 780 520" width="100%" role="img" aria-label="接続後 ClientHello の判定フロー">
<defs><marker id="pr4-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g stroke-width="1.8" fill="var(--review-surface)">
<rect x="230" y="8" width="320" height="38" rx="7" stroke="var(--review-border)"/>
<rect x="230" y="70" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="132" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="194" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="256" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="318" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="380" width="320" height="38" rx="7" stroke="var(--review-accent)"/>
<rect x="230" y="450" width="320" height="56" rx="7" stroke="var(--review-success)"/>
</g>
<g stroke-width="1.5" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-dasharray="4 3">
<rect x="590" y="70" width="180" height="38" rx="7"/>
<rect x="590" y="132" width="180" height="38" rx="7"/>
<rect x="590" y="194" width="180" height="38" rx="7"/>
<rect x="590" y="256" width="180" height="38" rx="7"/>
</g>
<rect x="590" y="318" width="180" height="38" rx="7" fill="var(--review-surface)" stroke="var(--review-warning)" stroke-width="1.8"/>
<rect x="10" y="380" width="180" height="38" rx="7" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5"/>
<g stroke="var(--review-muted)" stroke-width="1.5" marker-end="url(#pr4-arrow)">
<line x1="390" y1="46" x2="390" y2="68"/><line x1="390" y1="108" x2="390" y2="130"/><line x1="390" y1="170" x2="390" y2="192"/><line x1="390" y1="232" x2="390" y2="254"/><line x1="390" y1="294" x2="390" y2="316"/><line x1="390" y1="356" x2="390" y2="378"/><line x1="390" y1="418" x2="390" y2="448"/>
<line x1="550" y1="89" x2="588" y2="89"/><line x1="550" y1="151" x2="588" y2="151"/><line x1="550" y1="213" x2="588" y2="213"/><line x1="550" y1="275" x2="588" y2="275"/><line x1="550" y1="337" x2="588" y2="337"/><line x1="230" y1="399" x2="192" y2="399"/>
</g>
<g font-size="11.5" fill="var(--review-fg)" text-anchor="middle">
<text x="390" y="31">epoch-0 handshake record に ClientHello（接続後）</text>
<text x="390" y="87">acceptsPeerRestart()</text><text x="390" y="101" font-size="10.5" fill="var(--review-muted)">DTLS 1.2・接続済み・未 close・option 有効</text>
<text x="390" y="149">送信元 = association の peer か</text><text x="390" y="163" font-size="10.5" fill="var(--review-muted)">cookiePeerKey（UDP の pin は解析前に強制）</text>
<text x="390" y="211">断片を再構成（上限つき）</text><text x="390" y="225" font-size="10.5" fill="var(--review-muted)">1 メッセージ・8,192 B・10 秒、別 message_seq の丸ごとでは消さない</text>
<text x="390" y="273">DTLS 1.2 を選ぶ ClientHello か</text><text x="390" y="287" font-size="10.5" fill="var(--review-muted)">1.3 の再起動は対象外</text>
<text x="390" y="335">random が接続中／置き換え済み 4 世代と同じか</text><text x="390" y="349" font-size="10.5" fill="var(--review-muted)">retiredClientRandoms（遅れて届いた複製）</text>
<text x="390" y="397">cookie が有効か</text><text x="390" y="411" font-size="10.5" fill="var(--review-muted)">verifyDtls12HelloVerifyCookie（peerRestartHello の secret）</text>
<text x="390" y="472" fill="var(--review-success)">後継を開始 / 継続（同時に 1 つ）</text><text x="390" y="488" font-size="10.5" fill="var(--review-muted)">同じ random → 再送として後継へ転送</text><text x="390" y="501" font-size="10.5" fill="var(--review-muted)">別の random → 今の後継を捨てて置き換え</text>
<text x="680" y="93">否 → 既存の破棄へ</text>
<text x="680" y="155">別の peer → 無視</text>
<text x="680" y="217">未完了 → 保持して待つ</text>
<text x="680" y="279">1.3 → 無視</text>
<text x="680" y="341" fill="var(--review-warning)">同じ → 無視（何も送らない）</text>
<text x="100" y="396" fill="var(--review-fg)">無効・なし →</text><text x="100" y="410" font-size="10.5" fill="var(--review-muted)">HelloVerifyRequest だけ</text>
</g>
<g font-size="10.5" fill="var(--review-muted)"><text x="10" y="450">HVR はステートレス：</text><text x="10" y="464">接続中の epoch・record 番号・</text><text x="10" y="478">鍵は一切変えない</text><text x="10" y="492">（ClientHello の番号を返す）</text></g>
</svg>
</div>

上から順に判定し、最後まで通ったものだけが後継を作ります。cookie の往復で到達可能性を示させ、状態を持つのは同時に 1 つの後継と 1 つの再構成バッファだけです。黄色の判定（遅れて届いた複製の無視）は今回の修正で追加しました。

- [packages/dtls/src/server.ts:371](review-file:packages/dtls/src/server.ts:371) の `handlePeerRestartClientHello` が判定の本体です。random の照合は [packages/dtls/src/server.ts:418](review-file:packages/dtls/src/server.ts:418)、cookie の検証は [packages/dtls/src/server.ts:436](review-file:packages/dtls/src/server.ts:436) です。
- 断片の再構成は [packages/dtls/src/server.ts:473](review-file:packages/dtls/src/server.ts:473) の `reassemblePeerRestartClientHello` です。
- 置き換え済みの random を覚える配列は [packages/dtls/src/server.ts:294](review-file:packages/dtls/src/server.ts:294) です。

## 5. ピア再起動のシーケンス：旧 association を止めずに乗り換える

<div style="font-family:var(--review-font)">
<svg viewBox="0 0 780 560" width="100%" role="img" aria-label="ピア再起動のシーケンス図">
<defs>
<marker id="pr5-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-fg)"/></marker>
<marker id="pr5-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-success)"/></marker>
<marker id="pr5-arrow-acc" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-accent)"/></marker>
</defs>
<g font-size="12" font-weight="bold" text-anchor="middle" fill="var(--review-fg)">
<rect x="20" y="8" width="150" height="34" rx="6" fill="var(--review-surface)" stroke="var(--review-border)"/><text x="95" y="24">相手（張り直す側）</text><text x="95" y="37" font-size="10" font-weight="normal" fill="var(--review-muted)">新しい DtlsClient</text>
<rect x="225" y="8" width="160" height="34" rx="6" fill="var(--review-surface)" stroke="var(--review-border)"/><text x="305" y="24">DtlsServer（親）</text><text x="305" y="37" font-size="10" font-weight="normal" fill="var(--review-muted)">接続中の association</text>
<rect x="430" y="8" width="160" height="34" rx="6" fill="var(--review-surface)" stroke="var(--review-accent)"/><text x="510" y="24">後継 DtlsServer</text><text x="510" y="37" font-size="10" font-weight="normal" fill="var(--review-muted)">startPeerRestart で生成</text>
<rect x="630" y="8" width="140" height="34" rx="6" fill="var(--review-surface)" stroke="var(--review-border)"/><text x="700" y="24">RTCDtlsTransport</text><text x="700" y="37" font-size="10" font-weight="normal" fill="var(--review-muted)">werift</text>
</g>
<g stroke="var(--review-border)" stroke-dasharray="3 4"><line x1="95" y1="42" x2="95" y2="545"/><line x1="305" y1="42" x2="305" y2="545"/><line x1="700" y1="42" x2="700" y2="545"/></g>
<line x1="510" y1="150" x2="510" y2="420" stroke="var(--review-accent)" stroke-dasharray="3 4"/>
<rect x="290" y="60" width="30" height="365" fill="var(--review-success)" opacity="0.18"/>
<text x="250" y="250" font-size="10.5" fill="var(--review-success)" transform="rotate(-90 250 250)" text-anchor="middle">旧鍵で application data / SRTP を送受信し続ける</text>
<g font-size="11" fill="var(--review-fg)">
<line x1="95" y1="75" x2="300" y2="75" stroke="var(--review-fg)" stroke-width="1.4" marker-end="url(#pr5-arrow)"/><text x="110" y="70">ClientHello（cookie なし）</text>
<line x1="305" y1="105" x2="100" y2="105" stroke="var(--review-fg)" stroke-width="1.4" marker-end="url(#pr5-arrow)"/><text x="110" y="100">HelloVerifyRequest（ステートレス）</text>
<line x1="95" y1="140" x2="300" y2="140" stroke="var(--review-fg)" stroke-width="1.4" marker-end="url(#pr5-arrow)"/><text x="110" y="135">ClientHello（有効な cookie）</text>
<line x1="305" y1="160" x2="505" y2="160" stroke="var(--review-accent)" stroke-width="1.6" marker-end="url(#pr5-arrow-acc)"/><text x="320" y="155" fill="var(--review-accent)">startPeerRestart + 転送</text>
<line x1="510" y1="195" x2="100" y2="195" stroke="var(--review-fg)" stroke-width="1.4" marker-end="url(#pr5-arrow)"/><text x="330" y="190">ServerHello … ServerHelloDone（親の transport 経由）</text>
<line x1="95" y1="235" x2="300" y2="235" stroke="var(--review-fg)" stroke-width="1.4" marker-end="url(#pr5-arrow)"/><text x="110" y="230">Certificate, CKE, CertificateVerify, CCS, Finished</text>
<line x1="305" y1="255" x2="505" y2="255" stroke="var(--review-accent)" stroke-width="1.6" marker-end="url(#pr5-arrow-acc)"/><text x="320" y="250" fill="var(--review-accent)">epoch 0 / 後継の鍵で復号できる record</text>
<rect x="440" y="270" width="250" height="66" rx="6" fill="var(--review-surface)" stroke="var(--review-accent)" stroke-width="1.6"/>
<text x="452" y="288">後継で初回と同じ検証</text><text x="452" y="304" font-size="10.5" fill="var(--review-muted)">Finished・CertificateVerify・</text><text x="452" y="318" font-size="10.5" fill="var(--review-muted)">verifyRemoteCertificate（= a=fingerprint 照合）</text><text x="452" y="331" font-size="10.5" fill="var(--review-muted)">→ 失敗なら後継だけ破棄（§7）</text>
<line x1="505" y1="360" x2="310" y2="360" stroke="var(--review-success)" stroke-width="1.8" marker-end="url(#pr5-arrow-ok)"/><text x="330" y="355" fill="var(--review-success)">onConnect → completePeerRestart</text>
<rect x="318" y="372" width="180" height="46" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.6"/>
<text x="326" y="390">adoptLegacy12Association</text><text x="326" y="408" font-size="10.5" fill="var(--review-muted)">鍵・record 番号・証明書を差し替え</text>
<line x1="305" y1="440" x2="695" y2="440" stroke="var(--review-success)" stroke-width="1.8" marker-end="url(#pr5-arrow-ok)"/><text x="320" y="435" fill="var(--review-success)">onPeerRestart（1 回だけ、onConnect は再発火しない）</text>
<rect x="590" y="452" width="180" height="46" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.6"/>
<text x="598" y="470">rekeyAssociation</text><text x="598" y="488" font-size="10.5" fill="var(--review-muted)">SRTP / SRTCP を作り直す（§8）</text>
<line x1="305" y1="525" x2="100" y2="525" stroke="var(--review-success)" stroke-width="1.8" marker-end="url(#pr5-arrow-ok)"/><text x="110" y="520" fill="var(--review-success)">新しい鍵で送受信、後継が保留したデータを配送</text>
</g>
</svg>
</div>

後継が初回と同じ検証をすべて通るまで、親は旧鍵で送受信を続けます（緑の帯）。乗り換えは `completePeerRestart` で一度に行い、その後は新しい鍵だけが使われます。

- 後継の生成は [packages/dtls/src/server.ts:551](review-file:packages/dtls/src/server.ts:551) の `startPeerRestart` です。後継は `acceptPeerRestart: false` で、入れ子の再起動を作りません。送受信は親の transport を通し、`peerAuthenticated` と `rinfo` は親の値を読み書きします（今回の修正）。
- 乗り換えは [packages/dtls/src/server.ts:637](review-file:packages/dtls/src/server.ts:637) の `completePeerRestart` と、[packages/dtls/src/socket.ts:845](review-file:packages/dtls/src/socket.ts:845) の `adoptLegacy12Association` です。
- 後継が親の cookie 秘密を共有する変更は [packages/dtls/src/context/dtls.ts](review-diff:packages/dtls/src/context/dtls.ts) です。

## 6. record の振り分け（epoch が重なる期間）

<div style="font-family:var(--review-font)">
<svg viewBox="0 0 780 230" width="100%" role="img" aria-label="後継ハンドシェイク中の record の振り分け">
<defs><marker id="pr6-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="var(--review-surface)" stroke-width="1.6">
<rect x="10" y="20" width="170" height="40" rx="7" stroke="var(--review-border)"/>
<rect x="10" y="95" width="170" height="40" rx="7" stroke="var(--review-border)"/>
<rect x="10" y="170" width="170" height="40" rx="7" stroke="var(--review-border)"/>
<rect x="270" y="20" width="230" height="40" rx="7" stroke="var(--review-accent)"/>
<rect x="270" y="95" width="230" height="40" rx="7" stroke="var(--review-accent)"/>
<rect x="270" y="170" width="230" height="40" rx="7" stroke="var(--review-accent)"/>
<rect x="590" y="20" width="180" height="40" rx="7" stroke="var(--review-accent)"/>
<rect x="590" y="132" width="180" height="40" rx="7" stroke="var(--review-success)"/>
</g>
<g stroke="var(--review-muted)" stroke-width="1.5" marker-end="url(#pr6-arrow)">
<line x1="180" y1="40" x2="268" y2="40"/><line x1="180" y1="115" x2="268" y2="115"/><line x1="180" y1="190" x2="268" y2="190"/>
<line x1="500" y1="40" x2="588" y2="40"/><line x1="500" y1="115" x2="588" y2="45"/><line x1="500" y1="180" x2="588" y2="55"/><line x1="500" y1="200" x2="588" y2="160"/><line x1="500" y1="125" x2="588" y2="148"/>
</g>
<g font-size="11.5" fill="var(--review-fg)" text-anchor="middle">
<text x="95" y="44">epoch 0 ClientHello</text>
<text x="95" y="112">epoch 0 CCS / alert</text><text x="95" y="127" font-size="10" fill="var(--review-muted)">（その他の epoch 0 は従来どおり破棄）</text>
<text x="95" y="194">epoch ≥ 1 の record</text>
<text x="385" y="44">§4 の門</text>
<text x="385" y="112">後継があるか</text><text x="385" y="127" font-size="10" fill="var(--review-muted)">なければ親で従来どおり処理</text>
<text x="385" y="187">decryptsLegacy12Record</text><text x="385" y="202" font-size="10" fill="var(--review-muted)">後継の鍵で AEAD 認証できるか</text>
<text x="680" y="44">後継 DtlsServer</text>
<text x="680" y="149">接続中の association</text><text x="680" y="164" font-size="10" fill="var(--review-muted)">（旧鍵で処理）</text>
</g>
<g font-size="10.5" fill="var(--review-muted)"><text x="520" y="100">ある / 認証できる</text><text x="520" y="212">できない</text></g>
</svg>
</div>

相手が後継の ChangeCipherSpec を送った後は、epoch 1 の record が旧 association のものか新しいものか epoch だけでは区別できません。後継の鍵で AEAD 認証できたものだけを後継へ回し、それ以外は旧 association が処理します。

- [packages/dtls/src/server.ts:321](review-file:packages/dtls/src/server.ts:321) の分岐と、[packages/dtls/src/socket.ts:827](review-file:packages/dtls/src/socket.ts:827) の `decryptsLegacy12Record` です。

## 7. 失敗の隔離：後継が失敗しても接続は止まらない

<div style="font-family:var(--review-font)">
<svg viewBox="0 0 780 250" width="100%" role="img" aria-label="後継の失敗は discardPeerRestart に集約される">
<defs><marker id="pr7-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="1.5">
<rect x="10" y="10" width="230" height="28" rx="6"/><rect x="10" y="44" width="230" height="28" rx="6"/><rect x="10" y="78" width="230" height="28" rx="6"/><rect x="10" y="112" width="230" height="28" rx="6"/><rect x="10" y="146" width="230" height="28" rx="6"/><rect x="10" y="180" width="230" height="28" rx="6"/><rect x="10" y="214" width="230" height="28" rx="6"/>
</g>
<rect x="320" y="95" width="190" height="62" rx="8" fill="var(--review-surface)" stroke="var(--review-accent)" stroke-width="2"/>
<rect x="570" y="40" width="200" height="70" rx="8" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5" stroke-dasharray="4 3"/>
<rect x="570" y="140" width="200" height="70" rx="8" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<g stroke="var(--review-muted)" stroke-width="1.3" marker-end="url(#pr7-arrow)">
<line x1="240" y1="24" x2="318" y2="108"/><line x1="240" y1="58" x2="318" y2="114"/><line x1="240" y1="92" x2="318" y2="120"/><line x1="240" y1="126" x2="318" y2="126"/><line x1="240" y1="160" x2="318" y2="132"/><line x1="240" y1="194" x2="318" y2="138"/><line x1="240" y1="228" x2="318" y2="144"/>
<line x1="510" y1="115" x2="568" y2="80"/><line x1="510" y1="140" x2="568" y2="170"/>
</g>
<g font-size="11" fill="var(--review-fg)">
<text x="20" y="28">相手からの fatal alert（後継宛）</text><text x="20" y="62">Finished の不一致</text><text x="20" y="96">CertificateVerify の不一致</text><text x="20" y="130">verifyRemoteCertificate が拒否</text><text x="20" y="164">peerRestartTimeoutMs（既定 30 秒）</text><text x="20" y="198">ICE RX 世代の変化</text><text x="20" y="232">別の random の有効な ClientHello で置き換え</text>
</g>
<g font-size="11.5" text-anchor="middle" fill="var(--review-fg)">
<text x="415" y="120" font-family="var(--review-mono)">discardPeerRestart</text><text x="415" y="138" font-size="10.5" fill="var(--review-muted)">retireLegacy12Successor(false)</text>
<text x="670" y="66">後継だけを破棄</text><text x="670" y="84" font-size="10.5" fill="var(--review-muted)">後継の alert は相手の新しい</text><text x="670" y="98" font-size="10.5" fill="var(--review-muted)">ハンドシェイクにだけ届く</text>
<text x="670" y="166" fill="var(--review-success)">接続中の association は不変</text><text x="670" y="184" font-size="10.5" fill="var(--review-muted)">onError / onClose なし</text><text x="670" y="198" font-size="10.5" fill="var(--review-muted)">鍵・record 番号・証明書もそのまま</text>
</g>
</svg>
</div>

後継の失敗はすべて 1 つの破棄処理に集まり、親のイベントや状態には届きません。v0.27 以前のように、失敗や偽装で接続中の鍵が消えることはありません。

- [packages/dtls/src/server.ts:663](review-file:packages/dtls/src/server.ts:663) の `discardPeerRestart` と、[packages/dtls/src/socket.ts:870](review-file:packages/dtls/src/socket.ts:870) の `retireLegacy12Successor` です。

## 8. werift：fingerprint の照合と SRTP の入れ直し

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;padding:10px 12px;background:var(--review-surface)">
<b>修正前</b>
<svg viewBox="0 0 340 250" width="100%" role="img" aria-label="修正前の SRTP 鍵の扱い">
<defs><marker id="pr8a-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke-width="1.6"><rect x="40" y="8" width="260" height="36" rx="6" stroke="var(--review-border)"/><rect x="40" y="74" width="260" height="36" rx="6" stroke="var(--review-danger)"/><rect x="40" y="140" width="260" height="36" rx="6" stroke="var(--review-danger)"/><rect x="40" y="206" width="260" height="36" rx="6" stroke="var(--review-danger)"/></g>
<g stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#pr8a-arrow)"><line x1="170" y1="44" x2="170" y2="72"/><line x1="170" y1="110" x2="170" y2="138"/><line x1="170" y1="176" x2="170" y2="204"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)"><text x="170" y="30">DTLS が新しい association になる</text><text x="170" y="90" font-family="var(--review-mono)">onConnect.once だけを購読</text><text x="170" y="104" font-size="10" fill="var(--review-muted)">乗り換えを知る手段がない</text><text x="170" y="156" font-family="var(--review-mono)">installSrtpKeys は 1 回限り</text><text x="170" y="170" font-size="10" fill="var(--review-muted)">srtpAccess.keysInstalled で打ち切り</text><text x="170" y="222" fill="var(--review-danger)">旧鍵のまま → 復号失敗</text><text x="170" y="236" font-size="10" fill="var(--review-danger)">connected のままメディアが止まる</text></g>
</svg>
</div>
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;padding:10px 12px;background:var(--review-surface)">
<b>修正後</b>
<svg viewBox="0 0 340 250" width="100%" role="img" aria-label="修正後の SRTP 鍵の扱い">
<defs><marker id="pr8b-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke-width="1.6"><rect x="40" y="8" width="260" height="36" rx="6" stroke="var(--review-border)"/><rect x="40" y="74" width="260" height="36" rx="6" stroke="var(--review-accent)"/><rect x="40" y="140" width="260" height="36" rx="6" stroke="var(--review-accent)"/><rect x="4" y="206" width="160" height="36" rx="6" stroke="var(--review-success)"/><rect x="176" y="206" width="160" height="36" rx="6" stroke="var(--review-warning)"/></g>
<g stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#pr8b-arrow)"><line x1="170" y1="44" x2="170" y2="72"/><line x1="170" y1="110" x2="170" y2="138"/><line x1="140" y1="176" x2="90" y2="204"/><line x1="200" y1="176" x2="250" y2="204"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)"><text x="170" y="22">後継が verifyRemoteCertificate を通過</text><text x="170" y="37" font-size="10" fill="var(--review-muted)">（a=fingerprint 不一致なら乗り換えない）</text><text x="170" y="90" font-family="var(--review-mono)">onPeerRestart → rekeyAssociation</text><text x="170" y="104" font-size="10" fill="var(--review-muted)">接続中の onConnect（ローカル renegotiation）も同じ</text><text x="170" y="156" font-family="var(--review-mono)">srtpAccess.reinstallKeys</text><text x="170" y="170" font-size="10" fill="var(--review-muted)">新しい鍵・ROC・replay window</text><text x="84" y="222" fill="var(--review-success)">成功: connected のまま</text><text x="84" y="236" font-size="10" fill="var(--review-muted)">メディアが回復</text><text x="256" y="222" fill="var(--review-warning)">SRTP なし: failed</text><text x="256" y="236" font-size="10" fill="var(--review-muted)">error（dtls-failure）で通知</text></g>
</svg>
</div>
</div>

DTLS の乗り換えを `onPeerRestart` で受けて、SRTP / SRTCP の鍵を作り直します。fingerprint の照合は乗り換えの前（後継の検証中）に行うので、一致しない証明書には乗り換えず、transport も `connected` のままです。新しい association で SRTP プロファイルが決まらなかったときは、黙ってメディアが止まらないよう `failed` にします（今回の修正）。

- 購読は [packages/webrtc/src/transport/dtls.ts:1009](review-file:packages/webrtc/src/transport/dtls.ts:1009)、再導出と失敗時の扱いは [packages/webrtc/src/transport/dtls.ts:1134](review-file:packages/webrtc/src/transport/dtls.ts:1134) の `rekeyAssociation` です。差分は [packages/webrtc/src/transport/dtls.ts](review-diff:packages/webrtc/src/transport/dtls.ts:1134) です。
- 鍵の作り直しは [packages/webrtc/src/transport/dtls-srtp.ts:76](review-file:packages/webrtc/src/transport/dtls-srtp.ts:76) の `reinstallKeys` です。
- 接続済みの transport が後継の証明書を拒否しても `lastError` を書き換えないのは [packages/webrtc/src/transport/dtls.ts:862](review-file:packages/webrtc/src/transport/dtls.ts:862) です。

## 9. 今回のレビュー指摘への対応：遅れて届いた ClientHello の複製

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;padding:10px 12px;background:var(--review-surface)">
<b>修正前</b>
<svg viewBox="0 0 340 200" width="100%" role="img" aria-label="修正前: 乗り換え後に届いた ClientHello の複製">
<defs><marker id="pr9a-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke-width="1.6"><rect x="40" y="8" width="260" height="36" rx="6" stroke="var(--review-border)"/><rect x="40" y="74" width="260" height="36" rx="6" stroke="var(--review-danger)"/><rect x="40" y="140" width="260" height="50" rx="6" stroke="var(--review-danger)"/></g>
<g stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#pr9a-arrow)"><line x1="170" y1="44" x2="170" y2="72"/><line x1="170" y1="110" x2="170" y2="138"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)"><text x="170" y="24">乗り換え後に CH2（cookie 付き）の複製</text><text x="170" y="38" font-size="10" fill="var(--review-muted)">遅延・重複。cookie はまだ 60 秒有効</text><text x="170" y="90">random は待機中の後継とだけ比較</text><text x="170" y="104" font-size="10" fill="var(--review-muted)">後継はもうない → 一致しない</text><text x="170" y="160" fill="var(--review-danger)">新しい後継が起動し flight4 を送る</text><text x="170" y="176" font-size="10" fill="var(--review-muted)">最大 30 秒再送（ECDHE・署名の CPU と帯域）</text></g>
</svg>
</div>
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;padding:10px 12px;background:var(--review-surface)">
<b>修正後</b>
<svg viewBox="0 0 340 200" width="100%" role="img" aria-label="修正後: 乗り換え後に届いた ClientHello の複製">
<defs><marker id="pr9b-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke-width="1.6"><rect x="40" y="8" width="260" height="36" rx="6" stroke="var(--review-border)"/><rect x="40" y="74" width="260" height="36" rx="6" stroke="var(--review-accent)"/><rect x="40" y="140" width="260" height="50" rx="6" stroke="var(--review-success)"/></g>
<g stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#pr9b-arrow)"><line x1="170" y1="44" x2="170" y2="72"/><line x1="170" y1="110" x2="170" y2="138"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)"><text x="170" y="24">乗り換え後に CH2（cookie 付き）の複製</text><text x="170" y="38" font-size="10" fill="var(--review-muted)">遅延・重複。cookie はまだ 60 秒有効</text><text x="170" y="90">cookie より先に random を照合</text><text x="170" y="104" font-size="10" fill="var(--review-muted)">接続中 + 置き換え済み 4 世代（retiredClientRandoms）</text><text x="170" y="160" fill="var(--review-success)">一致 → 無視（何も送らない）</text><text x="170" y="176" font-size="10" fill="var(--review-muted)">最初のハンドシェイクの CH の複製も同じ</text></g>
</svg>
</div>
</div>

乗り換えた後に、採用済みの ClientHello の複製が遅れて届いても、もう新しいハンドシェイクは始まりません。同じ回の指摘で、ほかに次の点を直しました。

- 後継の transport の `rinfo` に、親へ書き込む setter を付けました。`peerAuthenticated` も親の現在値を読む getter にしました（[packages/dtls/src/server.ts:551](review-file:packages/dtls/src/server.ts:551)）。
- 分割された ClientHello を再構成している途中で、別の `message_seq` の丸ごとの ClientHello が届いても、途中の断片を捨てないようにしました（[packages/dtls/src/server.ts:473](review-file:packages/dtls/src/server.ts:473)）。
- SRTP の再導出に失敗したら transport を `failed` にしました（§8）。
- 接続中の `onConnect` での再導出（ローカルの `renegotiation()`）は残し、張り直した DTLS クライアント側でも SRTP が入れ直されることをテストで確かめるようにしました。

## 10. 判断理由

- v0.27 以前の実装をそのまま戻す案は採りませんでした。送信元を偽装した平文 ClientHello 1 通で、通信中の association が壊れるためです（RFC 6347 §4.2.8 の MUST NOT に反します）。
- 到達可能性は、cookie の往復と、Finished まで含むハンドシェイクの完了で示させます。WebRTC では `a=fingerprint` との一致も確認します。ICE 経路の cookie はアドレスに結び付かないので、cookie は「状態を増やさない門」として扱い、乗り換えの条件はハンドシェイクの完了と証明書の検証にしています。
- 乗り換える前に古い association を捨てないので、後継が失敗しても通信は止まりません。
- 暗号化された本来の TLS renegotiation、DTLS 1.3、クライアント役は対象外にしました。WebRTC スタックはこれらを使いません。
- `acceptPeerRestart: false` で v0.28.0〜v0.29.3 の挙動に戻せます。

## 11. レビュアーが確認すべき点・リスク

- **公開 API の追加**: `onPeerRestart`、`acceptPeerRestart`、`peerRestartTimeoutMs`。既定が `true` なので、挙動は「無視」から「受け入れる」に変わります。
- **接続済みサーバーのメモリと CPU**: 後継は同時に 1 つまでです。断片バッファは 8,192 バイトで 10 秒、関係ない送信元の ClientHello は無視します。上限が妥当か確認してください。
- **遅れて届いた複製の記録は 4 世代まで**: 60 秒の cookie 有効期間内に 5 回以上の再起動が完了すると、5 世代以上前の CH2 の複製は再び後継を起動し得ます（承認時の非ブロッカー指摘）。認証済みの peer に限られ、影響は一時的な CPU と帯域です。
- **SCTP**: 相手が SCTP も新しい INIT で再起動する場合は対象外で、DataChannel が戻らないことがあります。`werift-sctp` は RFC 9260 §5.2.2 の再起動を実装していません。確立後、最初の INIT を送った側は新しい INIT を無視し、受動側は応答するものの送信 TSN・ストリームのシーケンス番号・DataChannel を引き継ぎます。別の変更に回します（[changelog.md](review-diff:changelog.md)）。
- **SRTP の再導出**: 乗り換え後は rollover counter と replay window が初期化されます。乗り換えの瞬間にパケットが多少失われる可能性があります。
- **SRTP を提示しない再起動**: 認証済みの相手でも `use_srtp` なしで張り直すと、transport は `failed` になります。メディアが止まったまま `connected` に見える状態を避けるための判断です。
- `changelog.md` の該当項目は非常に長いです。分割するかは好みで判断してください。

## 12. 検証結果

テストは次のとおりです。

- [packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:110](review-file:packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:110) から始まる 25 件: 同一証明書／別証明書での乗り換え、証明書拒否・CertificateVerify 不一致・Finished 破損・停滞・fatal alert での後継だけの破棄、cookie なし／偽造 cookie で HelloVerifyRequest だけを返すこと、別アドレスの無視、ICE 世代の変化、`acceptPeerRestart: false`、close 後、DTLS 1.3、分割 ClientHello（順序入替・重複・上限）。
- 今回追加した 3 件: 遅れて届いた ClientHello の複製（[packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:635](review-file:packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:635)）、別 `message_seq` の丸ごとの ClientHello（[packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:671](review-file:packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:671)）、後継の transport の読み書き（[packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:704](review-file:packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:704)）。
- [packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:83](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:83): 同じ ICE ペアでクライアントが張り直した後、両側の SRTP が入れ直され、メディアと DataChannel が回復すること。[packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:132](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:132) は fingerprint 不一致の張り直しに乗り換えないこと、[packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:168](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:168) は SRTP プロファイルなしの張り直しで `failed` になること。

前回の修正（コミット `8644d9d3b` の内容）では、次を実行しました。

- 今回追加したテストと assertion は、修正前のコードに戻すと失敗することを確かめました。
- `ticket queue-command` 経由で、`npm run format`、`packages/dtls` の `npm run type` と `npm test`（2,718 件成功、22 件スキップ）、ルートの `npm run type` と `npm run test:small`（webrtc 5,922 件成功、218 件スキップを含む）、`packages/dtls` の `pbt:deep`（confirmed 0）が exit 0 でした。
- `pbt:deep` では handshake の 7 shard が結果の外のエラーで落ち、単独では通りました。handshake スイートだけをさらに 2 回回したところ、どちらも flaky 0 でした。develop との比較はしていません。

その後の develop のマージ（`a37ac5ba3`）の後と、この解説ドキュメントの更新では、テストを実行していません。E2E、WPT、`npm run ci` も実行していません。
