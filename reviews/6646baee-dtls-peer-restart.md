---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア再起動の再導入"
  dock: right
  baseCommit: "a37ac5ba3169938198de40f6a2d38a975ebd144b"
---
## 1. 概要

接続済みの `DtlsServer` は、v0.28.0 以降、同じ 5-tuple（ICE ペア）で DTLS を最初からやり直す相手の ClientHello を無視していました。このため相手のハンドシェイクはタイムアウトし、メディアと DataChannel が止まっていました。

この変更は、RFC 6347 §4.2.8 に沿ってこの「ピア再起動」を受け入れるようにします。旧実装の「ClientHello を受けたら即 `renegotiation()`」は復活させません。偽装された平文 1 通で鍵が消えるためです。新しいハンドシェイクは接続中の association とは別に進め、Finished・CertificateVerify・`verifyRemoteCertificate` を通過した時点で初めて新しい鍵へ乗り換えます。

## 2. 経緯（チケットの調査結果）

- 2022-10-24、`4642916ef`（PR #250）で `if (connected) renegotiation()` が入りました。当時の Chrome が、transceiver を全部 inactive にしたあと m-line を再利用すると DTLS を張り直したためです。
- v0.28.0（#811）で、接続後に古い epoch の handshake record を破棄するようになりました。以降、epoch-0 ClientHello は実質届かなくなりました。
- v0.29.0 で `renegotiation()` 呼び出しが削除され、Breaking change として記載されました。理由は「未認証 ClientHello で鍵を消せる」ことです。
- v0.29.2 で、ハンドシェイク完了時にクライアントの Finished と CertificateVerify を検証するようになりました。「後継ハンドシェイクが完了した = 相手が鍵を持つ」と言えるようになり、安全な再導入の前提がそろいました。

## 3. 修正前 → 修正後

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:2px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">修正前（v0.28.0〜0.29.3）</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>接続済み。相手が epoch-0 ClientHello を送る</li>
<li><code>socket.ts</code> が epoch-0 handshake record を破棄</li>
<li><code>server.ts</code> も <code>ignore ClientHello after connected</code></li>
<li style="color:#c0392b">応答なし。相手はタイムアウト、メディアと DataChannel が停止</li>
</ol>
</div>
<div style="border:2px solid #27ae60;border-radius:8px;padding:10px">
<b style="color:#27ae60">修正後</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>接続済み。相手が epoch-0 ClientHello を送る</li>
<li><code>routeLegacy12PeerRestartRecord</code> が受け取る</li>
<li>cookie なし／不正: <b>HelloVerifyRequest のみ</b>返し、状態は不変</li>
<li>有効な cookie: <b>後継ハンドシェイク</b>を別コンテキストで開始（旧 association は送受信を継続）</li>
<li style="color:#27ae60">全検証を通過したら鍵を原子的に乗り換え、<code>onPeerRestart</code> を 1 回発火。<code>RTCDtlsTransport</code> が SRTP を再導出</li>
<li>失敗・停滞（既定 30 秒）・置き換えられた場合は後継だけ破棄。<code>onError</code> / <code>onClose</code> なし</li>
</ol>
</div>
</div>

左が旧挙動、右が新挙動です。同じ起点（接続済みサーバーへの epoch-0 ClientHello）から比べています。赤が問題の経路、緑が追加された経路です。

## 4. 主要変更

- [packages/dtls/src/server.ts:321](review-file:packages/dtls/src/server.ts:321) の `routeLegacy12PeerRestartRecord` が入口です。ClientHello の cookie 検証、断片化された ClientHello の再構成（1 メッセージずつ、最大 8,192 バイト、10 秒）、後継の生成を担当します。差分の核は [packages/dtls/src/server.ts:321](review-diff:packages/dtls/src/server.ts:321) です。
- [packages/dtls/src/server.ts:551](review-file:packages/dtls/src/server.ts:551) の `startPeerRestart` は、後継を独立した `DtlsServer` として作り、`acceptPeerRestart: false` で入れ子の再起動を防ぎます。完了は [packages/dtls/src/server.ts:637](review-file:packages/dtls/src/server.ts:637) の `completePeerRestart`、破棄は [packages/dtls/src/server.ts:663](review-file:packages/dtls/src/server.ts:663) の `discardPeerRestart` です。
- [packages/dtls/src/socket.ts](review-diff:packages/dtls/src/socket.ts) では、接続後の epoch-0 record を後継へ振り分け、乗り換え時に鍵・レコード番号・`remoteCertificate` を差し替えます。
- [packages/dtls/src/context/dtls.ts:60](review-file:packages/dtls/src/context/dtls.ts:60) では、後継が親の cookie 秘密を共有するようにしました。親が発行した cookie を後継が検証できます。
- 新しい `Options` は `acceptPeerRestart`（既定 `true`）と `peerRestartTimeoutMs`（既定 30 秒）です。新しいイベントは `onPeerRestart` です。
- [packages/webrtc/src/transport/dtls.ts:1009](review-file:packages/webrtc/src/transport/dtls.ts:1009) では、`onPeerRestart` と、接続済みでの 2 回目の `onConnect`（ローカル `renegotiation()`）の両方で `rekeyAssociation` を呼びます。実体は [packages/webrtc/src/transport/dtls-srtp.ts:70](review-file:packages/webrtc/src/transport/dtls-srtp.ts:70) の `reinstallKeys` で、SRTP / SRTCP を作り直します。差分は [packages/webrtc/src/transport/dtls.ts](review-diff:packages/webrtc/src/transport/dtls.ts) です。
- 接続済みの transport が後継を拒否しても `lastError` を汚さないようにしました（[packages/webrtc/src/transport/dtls.ts:876](review-file:packages/webrtc/src/transport/dtls.ts:876)）。
- ドキュメントは [packages/dtls/README.md:131](review-file:packages/dtls/README.md:131) の "Association lifecycle"、[changelog.md](review-diff:changelog.md)、再生成された `doc/` です。

## 5. 判断理由

- 旧実装をそのまま戻す案は採りませんでした。送信元を偽装した平文 ClientHello 1 通で、通信中の association が壊れるためです（RFC 6347 §4.2.8 の MUST NOT に反します）。
- 到達可能性は、cookie の往復と、Finished まで含むハンドシェイクの完了で示させます。WebRTC では `a=fingerprint` との一致も確認します。
- 乗り換え前に古い association を捨てないため、後継が失敗しても通信は止まりません。
- 暗号化された本来の TLS renegotiation、DTLS 1.3、クライアント役は対象外にしました。WebRTC スタックが使わないためです。
- `acceptPeerRestart: false` で v0.28.0〜0.29.3 の挙動に戻せます。

## 6. レビュアーが確認すべき点・リスク

- **公開 API の追加**: `onPeerRestart`、`acceptPeerRestart`、`peerRestartTimeoutMs`。既定が `true` なので、挙動は「無視」から「受け入れる」に変わります。
- **接続済みサーバーのメモリと CPU**: 後継は同時に 1 つまでです。断片バッファは 8,192 バイトで 10 秒、関係ない送信元の ClientHello は無視します。上限が妥当か確認してください。
- **SCTP**: 相手が SCTP も新しい INIT で再起動する場合は対象外で、DataChannel が戻らないことがあります。`werift-sctp` は RFC 9260 §5.2.2 の再起動を実装していません。確立後、最初の INIT を送った側は新しい INIT を無視し、受動側は応答するものの送信 TSN・ストリームのシーケンス番号・DataChannel を引き継ぎます。別変更に回す扱いで、最新コミットの [changelog.md](review-diff:changelog.md) でこの説明を詳しくしました。
- **SRTP の再導出**: 乗り換え後は rollover counter と replay window が初期化されます。乗り換えの瞬間にパケットが多少失われる可能性があります。
- 後継の alert は、後継の範囲にとどめる設計です。この点は `a fatal alert from the successor's side drops only the successor` のテストで見られます。
- `changelog.md` は 1 項目が非常に長いです。分割するかは好みに応じて判断してください。
- **SRTP を提示しない再起動**: 認証済みの相手でも `use_srtp` なしで張り直すと transport は `failed` になります。メディアが止まったまま `connected` に見える状態を避ける判断です。許容できるか確認してください。

## 7. 検証結果

この解説ドキュメントの更新時点（HEAD `8644d9d3b`）では、テストやビルドを新たに実行していません。差分とソースを読んだ内容に基づく解説です。前回の解説（`1228ba9de`）以降の変更は、develop のマージ（ChaCha20-Poly1305 の `cipherSuites` など、このチケットと無関係なもの）と、このチケット内の次の 2 点です。

- 乗り換え後に SRTP 鍵を作れない場合（再起動した相手が `use_srtp` を提示しなかった場合）、以前はログだけ残して `connected` のままメディアが止まっていました。今は [packages/webrtc/src/transport/dtls.ts:1148](review-file:packages/webrtc/src/transport/dtls.ts:1148) で `failAuthenticatedTransport` を呼び、`failed` と `error` イベントで通知します。差分は [packages/webrtc/src/transport/dtls.ts](review-diff:packages/webrtc/src/transport/dtls.ts:1148) です。
- 張り直した DTLS クライアント側も、接続中の `onConnect`（ローカルの `renegotiation()`）で SRTP を入れ直すことを、テストで確認するようにしました。

追加されたテストは次のとおりです。

- [packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:110](review-file:packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts:110): 同一証明書／別証明書での乗り換え、証明書拒否・CertificateVerify 不一致・Finished 破損・停滞での破棄、cookie なし／偽造 cookie が HelloVerifyRequest のみになること、別アドレスの無視、`acceptPeerRestart: false`、DTLS 1.3 での不採用、断片化 ClientHello など。
- [packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:83](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:83): 同じ ICE ペア上でクライアントが再起動したあと、メディアと DataChannel が回復すること。[packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:132](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:132) は、fingerprint 不一致の再起動が拒否され、transport が `connected` のままになること。[packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:168](review-file:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:168) は、SRTP プロファイルなしで再起動すると transport が `failed` になること。

実行結果は、チケットの CI とレビュー記録を参照してください。
