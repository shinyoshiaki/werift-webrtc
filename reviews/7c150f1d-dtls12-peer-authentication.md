---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説"
  dock: right
  baseCommit: 81a98740a
---
# DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説

## 概要

DTLS 1.2 の client / server は、ServerKeyExchange（SKE）署名、CertificateVerify（CV）署名、双方向の Finished を検証し、すべて通るまで `connected` / `onConnect` にならないようになりました。修正前は SDP fingerprint の照合だけに頼っていたため、メディア経路上で DTLS の通信を中継・改変できる者（TURN などの中継を含む）が、秘密鍵を持たずに正規ピアの証明書を提示できる余地がありました。新しい検証は TURN の有無にかかわらずすべての経路で働きます。適用条件は README と同じです（クライアントは SKE 署名を常に検証し、サーバーは `certificateRequest: true` のときに CV を検証し、期待する証明書かどうかは `verifyRemoteCertificate` が判定します）。あわせて、フライトの再送が OpenSSL などに重複として捨てられる不具合を直し、認証前データの保留上限を `RTCPeerConnection` で設定できるようにしています。

対象は `develop`（`73e59216d`）と HEAD `81a98740a` の差分です。前々回の解説は `2ddf680f7` 時点で、その後に pion/dtls v3.1.13 / v3.1.14 の同種の修正との照合（`1f89b469d`、`c7c747a5a`）と、再レビューの指摘への対応 8 コミット（`f9c1bf0f7` から `63553c57b`、追加要件 33〜38）が加わりました。今回の更新では、さらにその後の再レビュー対応（`740b609b8` から `81a98740a`、追加要件 39〜43）を反映しています。追加分は「10. pion/dtls 相当の追加修正」「11. 再レビュー対応」「12. 再レビュー対応（その 2）」の各節にまとめています。レビュアーに確認してほしいのは次の 5 点です。

- **チケット要件が実装中に書き換わり、追加されています**（P0-4、P1-7、P1-8、追加要件 9 と 10、§4、§5、完了条件）。
- **偽の平文 SKE / CV が正規のものより先に届くと、接続は失敗します。** この挙動を理由に一度非承認になり、コードを変えず、fail-closed の方針をチケットに追記して承認されました。
- 非互換があります。8192 bit を超える RSA 証明書のピアも拒否します。特に `certificateRequest: true` の server は、空の client Certificate を拒否します。
- **送信の形が変わりました。** DTLS 1.2 のフライトは全レコードをまとめて datagram に詰め、CCS と Finished を同じ datagram で送ります。epoch 0 の番号は 0 から始まり、cookie 付き ClientHello 以降は 65536 から続けます（いずれも RFC 6347 §4.1 の範囲内）。
- BoringSSL 相手の DTLS 1.2 障害テスト、Pion との相互接続、`pbt:deep` は未確認です。Chrome と Firefox の E2E は HEAD `81a98740a` で通過しています。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/dtls/tests/e2e/acceptance.test.ts](review-file:packages/dtls/tests/e2e/acceptance.test.ts) の 8 件です。`RTCPeerConnection` と同じく、両側に「期待する証明書だけを受理する verifier」を付けています。

| テスト | 確認すること |
|---|---|
| `(rsa / ec) P0-1` | 証明書は verifier に受理されるが鍵を持たない server を、client が ServerKeyExchange の署名で `decrypt_error` にし、接続しない |
| `(rsa / ec) P0-2` | 同じ条件の client を、server が CertificateVerify の署名で `decrypt_error` にし、接続しない |
| `P0-3` | 経路上で ServerHello の署名されないバイトを書き換えると、Finished の検証で `decrypt_error` になり接続しない |
| `(rsa・ec × EMS) P0-6` | 正規の相手同士は接続し、データが双方向に届く |

実行: `cd packages/dtls && npx vitest run tests/e2e/acceptance.test.ts`（約 0.8 秒）。SKE・CertificateVerify・Finished の各検証を 1 つずつ無効にすると、それぞれ P0-1・P0-2・P0-3 が落ちます。修正前の develop では P0-1〜P0-3 の 5 件が落ちます（チケット §7）。

網羅は個別テストと、`packages/dtls/tests/pbt/` の 5 つの property テスト（`handshake`、`tamper`、`helloVerifyRequest`、`recordPacking`、`recordSequence`。`cd packages/dtls && npm run pbt:deep` で深い探索）が担います（追加要件 47）。

## 主要変更

diff リンクは指定コミットの差分を開き、行番号はそのコミット時点のものです。現在のコードは file リンクで開いてください。

### 1. ハンドシェイク全体の流れ

<svg viewBox="0 0 760 480" width="100%" role="img" aria-label="DTLS 1.2 handshake の修正前後の比較" font-family="var(--review-font)">
<text x="185" y="18" font-size="14" text-anchor="middle" font-weight="bold" fill="var(--review-danger)">Before（検証なし）</text>
<text x="90" y="40" font-size="12" text-anchor="middle" font-weight="bold" fill="var(--review-fg)">Client</text>
<text x="280" y="40" font-size="12" text-anchor="middle" font-weight="bold" fill="var(--review-fg)">Server</text>
<line x1="90" y1="48" x2="90" y2="470" stroke="var(--review-border)"/>
<line x1="280" y1="48" x2="280" y2="470" stroke="var(--review-border)"/>
<path d="M90 70 H280 M273 66 L280 70 L273 74" fill="none" stroke="var(--review-muted)"/>
<text x="185" y="64" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">ClientHello →</text>
<path d="M280 96 H90 M97 92 L90 96 L97 100" fill="none" stroke="var(--review-muted)"/>
<text x="185" y="90" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">SH, Cert, SKE, (CertReq), SHD</text>
<rect x="5" y="108" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<text x="92" y="128" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✗ SKE 署名を見ずに</text>
<text x="92" y="145" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">ECDHE 公開鍵を採用</text>
<path d="M90 185 H280 M273 181 L280 185 L273 189" fill="none" stroke="var(--review-muted)"/>
<text x="185" y="179" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">(Cert), CKE, (CV), CCS, Finished</text>
<rect x="190" y="197" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<text x="277" y="217" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✗ CV は証明書の有無だけ</text>
<text x="277" y="234" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">Finished はログのみ</text>
<path d="M280 275 H90 M97 271 L90 275 L97 279" fill="none" stroke="var(--review-muted)"/>
<text x="185" y="269" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">CCS, Finished</text>
<rect x="5" y="287" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<text x="92" y="307" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✗ verify_data を読まず</text>
<text x="92" y="324" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">受信だけで connected</text>
<path d="M280 375 H90 M97 371 L90 375 L97 379" fill="none" stroke="var(--review-muted)"/>
<text x="185" y="369" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">app data が Finished を追い越す場合</text>
<rect x="5" y="390" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<text x="92" y="410" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✗ connected 前に</text>
<text x="92" y="427" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">onData へ配送</text>
<line x1="380" y1="8" x2="380" y2="470" stroke="var(--review-border)" stroke-dasharray="4 4"/>
<text x="575" y="18" font-size="14" text-anchor="middle" font-weight="bold" fill="var(--review-success)">After（検証して接続）</text>
<text x="480" y="40" font-size="12" text-anchor="middle" font-weight="bold" fill="var(--review-fg)">Client</text>
<text x="670" y="40" font-size="12" text-anchor="middle" font-weight="bold" fill="var(--review-fg)">Server</text>
<line x1="480" y1="48" x2="480" y2="470" stroke="var(--review-border)"/>
<line x1="670" y1="48" x2="670" y2="470" stroke="var(--review-border)"/>
<path d="M480 70 H670 M663 66 L670 70 L663 74" fill="none" stroke="var(--review-muted)"/>
<text x="575" y="64" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">ClientHello →</text>
<path d="M670 96 H480 M487 92 L480 96 L487 100" fill="none" stroke="var(--review-muted)"/>
<text x="575" y="90" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">SH, Cert, SKE, (CertReq), SHD</text>
<rect x="395" y="108" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<text x="482" y="128" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✓ verifyServerFlight()</text>
<text x="482" y="145" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">失敗なら Flight5 を送らない</text>
<path d="M480 185 H670 M663 181 L670 185 L663 189" fill="none" stroke="var(--review-muted)"/>
<text x="575" y="179" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">(Cert), CKE, (CV), CCS, Finished</text>
<rect x="580" y="197" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<text x="667" y="217" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✓ verifyClientFlight()</text>
<text x="667" y="234" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">失敗なら Flight6 を送らない</text>
<path d="M670 275 H480 M487 271 L480 275 L487 279" fill="none" stroke="var(--review-muted)"/>
<text x="575" y="269" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">CCS, Finished</text>
<rect x="395" y="287" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<text x="482" y="307" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✓ verifyServerFinished()</text>
<text x="482" y="324" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">成功後だけ connected</text>
<path d="M670 375 H480 M487 371 L480 375 L487 379" fill="none" stroke="var(--review-muted)"/>
<text x="575" y="369" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">app data が Finished を追い越す場合</text>
<rect x="395" y="390" width="175" height="48" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<text x="482" y="410" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">✓ 上限付きで保留し</text>
<text x="482" y="427" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">認証後に現世代分を配送</text>
</svg>

図は上から、client による SKE の検証、server による CV と Client Finished の検証、client による Server Finished の検証、認証前データの扱いです。赤が `develop` の欠落、緑が修正後の確認箇所で、括弧内のメッセージは条件付きです。

- 検証の呼び出し元: [packages/dtls/src/client.ts:1424](review-file:packages/dtls/src/client.ts:1424)、[packages/dtls/src/client.ts:1442](review-file:packages/dtls/src/client.ts:1442)、[packages/dtls/src/server.ts:541](review-file:packages/dtls/src/server.ts:541)
- 認証前データの分岐: [packages/dtls/src/socket.ts:860](review-file:packages/dtls/src/socket.ts:860)

| 欠陥 | 修正前 | 修正後 |
|---|---|---|
| A: SKE | 署名未検証 | Flight5 の送信前に証明書の鍵で検証 |
| B: CV | 証明書の有無のみ確認 | 署名を検証。要求した場合は Certificate と CV が必須 |
| C / D: Finished | 比較なし | `timingSafeEqual` で双方向に比較 |
| E: app data | `connected` 前に `onData` へ配送 | 保留し、認証後に現行 RX 世代の分を配送。失敗時と 2 秒経過後は破棄 |

### 2. 検証用の純関数

[src/cipher/signature12.ts:89](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:89) が共通の署名検証です。「自分が提示した方式か」「証明書の鍵種別と合うか」「署名が正しいか」の順に確認します。失敗は alert を持つ `HandshakeVerificationError` になります。

- SKE: [src/cipher/signature12.ts:186](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:186)。cipher suite と鍵種別も照合します。署名対象の ECDHE パラメータは、再エンコードせず受信バイトから切り出します（[src/cipher/signature12.ts:158](review-file:packages/dtls/src/cipher/signature12.ts:158)）。
- CV: [src/cipher/signature12.ts:229](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:229)
- Finished: [src/cipher/signature12.ts:252](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:252)。長さを確認してから定数時間で比較します。相手ロールの期待値は [src/context/cipher.ts:155](review-file:packages/dtls/src/context/cipher.ts:155) で計算します。

### 3. transcript を message_seq で切り出す

[src/context/dtls.ts:153](review-diff:packages/dtls/src/context/dtls.ts:commit:af5b467bf:153) は「flight 順、同じ flight 内は `message_seq` 順」で範囲を切ります。CV、Finished、extended master secret（EMS）がこれを使います。欠番の有無は [packages/dtls/src/context/dtls.ts:221](review-file:packages/dtls/src/context/dtls.ts:221) で判定します。

**同じ入力（CV が CKE より先に届く）に対する EMS の hash 範囲**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CH</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Cert</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CV（先着）</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CKE</span></div><div style="color:var(--review-muted)">CKE の処理時点で cache にある全メッセージを hash する。CV が混ざり、EMS で接続できない</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CH</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Cert</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CKE</span> <span style="color:var(--review-muted)">｜ CV は範囲外</span></div><div style="color:var(--review-muted)">message_seq が CKE 以下の範囲だけを session_hash にする</div></div>
</div>

修正前は、CV が CKE より先に届くと EMS の session hash に CV が混ざり、接続できませんでした。現在は [src/flight/server/flight6.ts:99](review-diff:packages/dtls/src/flight/server/flight6.ts:commit:af5b467bf:99) が、CKE までのメッセージがそろった時点で鍵を導出します。

### 4. client（Flight5）

- [packages/dtls/src/flight/client/flight5.ts:145](review-file:packages/dtls/src/flight/client/flight5.ts:145): ServerHello から ServerHelloDone まで欠番なく届いたかを判定します。
- [packages/dtls/src/flight/client/flight5.ts:161](review-file:packages/dtls/src/flight/client/flight5.ts:161): メッセージの並びと SKE 署名を検証し、成功後に鍵を採用します。提示した署名方式は、実際に送った ClientHello から読みます（[packages/dtls/src/flight/client/flight5.ts:123](review-file:packages/dtls/src/flight/client/flight5.ts:123)）。
- [packages/dtls/src/flight/client/flight5.ts:260](review-file:packages/dtls/src/flight/client/flight5.ts:260): Server Finished を検証します。

### 5. server（Flight6）

- [packages/dtls/src/flight/server/flight6.ts:140](review-file:packages/dtls/src/flight/server/flight6.ts:140): 期待する並び、CV 署名、Client Finished を Flight6 の送信前に検証します。メッセージ種別ごとの旧 `handlers` はなくなりました。
- [packages/dtls/src/server.ts:490](review-file:packages/dtls/src/server.ts:490): 接続後の Flight6 再送は、再送された Finished が検証済みの本文と一致する場合に限ります。

### 6. record sequence number を送信のたびに振る

これは `develop` からある不具合の修正です。再送は初回と同じバイト列で、分割した各フラグメントも同じ番号でした。anti-replay window を持つ相手は、これらを重複として捨てます。server の最終フライト（Flight6）には再送タイマーがないため、Flight6 が失われると接続が回復しませんでした。werift 自身は 1.2 の replay window を持たないので、werift 同士のテストではこの不具合が表れません。

<svg viewBox="0 0 760 300" width="100%" role="img" aria-label="Flight6 が失われた場合の再送の修正前後" font-family="var(--review-font)" font-size="12">
<text x="190" y="18" font-size="14" font-weight="bold" text-anchor="middle" fill="var(--review-danger)">Before（develop）</text>
<text x="570" y="18" font-size="14" font-weight="bold" text-anchor="middle" fill="var(--review-success)">After（このチケット）</text>
<line x1="380" y1="8" x2="380" y2="292" stroke="var(--review-border)" stroke-dasharray="4 4"/>
<g fill="var(--review-fg)" text-anchor="middle">
<text x="80" y="42">werift client</text><text x="300" y="42">OpenSSL server</text>
<text x="460" y="42">werift client</text><text x="680" y="42">OpenSSL server</text>
<text x="190" y="68">Flight5（Finished を送信）</text><text x="570" y="68">Flight5（Finished を送信）</text>
<text x="190" y="108">Flight6 が経路で消失</text><text x="570" y="108">Flight6 が経路で消失</text>
<text x="190" y="148">Flight5 再送（初回と同じ番号）</text><text x="570" y="148">Flight5 再送（新しい番号）</text>
</g>
<g stroke="var(--review-muted)" fill="none">
<path d="M80 76 H300 M293 72 L300 76 L293 80"/><path d="M460 76 H680 M673 72 L680 76 L673 80"/>
<path d="M300 116 H190 M196 110 L184 122 M184 110 L196 122"/><path d="M680 116 H570 M576 110 L564 122 M564 110 L576 122"/>
<path d="M80 156 H300 M293 152 L300 156 L293 160"/><path d="M460 156 H680 M673 152 L680 156 L673 160"/>
</g>
<rect x="200" y="172" width="170" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<rect x="580" y="172" width="170" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<rect x="30" y="244" width="320" height="38" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<rect x="410" y="244" width="320" height="38" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<path d="M680 230 H460 M467 226 L460 230 L467 234" stroke="var(--review-success)" fill="none"/>
<g fill="var(--review-fg)" text-anchor="middle">
<text x="285" y="190">✗ replay window が</text><text x="285" y="207">重複として破棄</text>
<text x="665" y="190">✓ 新規レコードとして</text><text x="665" y="207">受理</text>
<text x="540" y="226">Flight6 を再送</text>
<text x="190" y="268">応答がなく、ハンドシェイクがタイムアウト</text>
<text x="570" y="268">Server Finished を検証して connected</text>
</g>
</svg>

両側で同じ消失を起こした場合の比較です。結果が分かれるのは、再送レコードに新しい番号が付くかどうかによります。

- フライトは番号を振る前のレコード（`FlightDatagram`）を保持し、送信のたびに直列化します: [packages/dtls/src/record/builder.ts:56](review-diff:packages/dtls/src/record/builder.ts:commit:a000e7d33:56)、[packages/dtls/src/flight/flight.ts:234](review-diff:packages/dtls/src/flight/flight.ts:commit:a000e7d33:234)
- 番号は epoch ごとのカウンタで割り当てます。epoch 1 に切り替えた後も、epoch 0 の番号は続けて増えます: [packages/dtls/src/context/dtls.ts:116](review-diff:packages/dtls/src/context/dtls.ts:commit:a000e7d33:116)
- 再送する Finished は、新しい番号で暗号化し直します: [packages/dtls/src/flight/client/flight5.ts:396](review-file:packages/dtls/src/flight/client/flight5.ts:396)、[packages/dtls/src/flight/server/flight6.ts:281](review-file:packages/dtls/src/flight/server/flight6.ts:281)
- 送信側の transcript には、分割前のメッセージを 1 回だけ入れます。以前は大きな証明書で、送信側と受信側の署名対象が一致しませんでした: [packages/dtls/src/flight/flight.ts:228](review-diff:packages/dtls/src/flight/flight.ts:commit:3f7e41ecc:228)

### 7. CCS を追い越した Finished を保留する

epoch 1 の Finished が ChangeCipherSpec（CCS）より先に届いた場合は、捨てずに保留し、正規の CCS が届いた時点で通常の検証に渡します。

| 同じ入力: Finished が CCS より先に届く | 挙動 |
|---|---|
| `develop` | CCS の状態を見ず、Finished の内容も検証せずに受理する |
| チケット途中（`3f7e41ecc`） | 破棄して再送を待つ。番号が同じ再送は OpenSSL に捨てられ、接続できない |
| `7aec81548` | 保留し、CCS の到着後に再組み立てと検証をする。再送は不要 |

- 保留するのは、論理的に 1 つの Finished です。分割されていれば同じ `message_seq` と `length` の断片をまとめ、16 断片、本文 64 byte を上限にします: [packages/dtls/src/socket.ts:1186](review-diff:packages/dtls/src/socket.ts:commit:7aec81548:1186)
- CCS の受理時に、ハンドシェイクの所有権、peer、RX 世代、`DtlsContext` を再確認してから、全断片を reassembler に渡します: [packages/dtls/src/socket.ts:1243](review-file:packages/dtls/src/socket.ts:1243)
- `renegotiation()` は、暗号コンテキストを交換する前に保留データ、保持タイマー、保留 Finished を破棄します: [packages/dtls/src/socket.ts:525](review-diff:packages/dtls/src/socket.ts:commit:7aec81548:525)
- CCS が届かなければ接続しません。

### 8. レコード受信、認証前データ、失敗処理

**Finished が接続完了に至るまで**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">epoch 0 でも処理されうる</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">内容を比較せず先へ進む</span></div><div style="color:var(--review-muted)">CCS の受信状態は記録しない</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CCS の epoch と一致？</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">cache に格納</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">verify_data を比較</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">connected</span></div><div style="color:var(--review-muted)">epoch が合わなければ cache に入れない（CCS を追い越した epoch 1 分は保留。節 7）。verify_data の比較に失敗したら fatal alert</div></div>
</div>

- [packages/dtls/src/socket.ts:1243](review-file:packages/dtls/src/socket.ts:1243): CCS は、本文が `01`、record epoch が 0、自分の flight の送信後、接続前のものだけを記録します。
- [packages/dtls/src/socket.ts:1311](review-file:packages/dtls/src/socket.ts:1311): Finished を直接処理するのは、相手の CCS で始まった epoch のレコードに限ります。偽の平文 Finished は reassembler と transcript cache に入る前に捨てます（[packages/dtls/src/socket.ts:803](review-file:packages/dtls/src/socket.ts:803)）。
- [packages/dtls/src/socket.ts:1321](review-file:packages/dtls/src/socket.ts:1321): 認証前の epoch 1 の app data を、件数とバイト数の上限内で保留します。[packages/dtls/src/socket.ts:1413](review-file:packages/dtls/src/socket.ts:1413) が `onConnect` の後、現行 RX 世代の分を到着順で配送します。
- 保留は 2 秒で破棄します。上限が無制限でも適用し、タイマーで解放します: [packages/dtls/src/socket.ts:1214](review-diff:packages/dtls/src/socket.ts:commit:8131a7aaf:1214)
- [packages/dtls/src/socket.ts:1437](review-file:packages/dtls/src/socket.ts:1437): 検証失敗の出口です。保留データを破棄し、fatal alert を送り、flight の再送タイマーを止めます。`onError` には local の `DtlsAlertError` が届きます。

**同じ入力（保留中に ICE の RX 世代が 1 から 2 へ変わり、その後に接続する）の扱い**。Before は `develop` ではなく、チケット途中の `ce101c2f4` です。

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font);font-size:13px">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before（ce101c2f4）</strong><ol style="margin:6px 0;padding-left:20px"><li><code>holdLegacy12EarlyAppData</code>: data だけを保存</li><li style="color:var(--review-danger)"><code>clearEarlyDataBuffer()</code>: 1.3 のバッファだけを消す</li><li style="color:var(--review-danger)"><code>flushLegacy12EarlyAppData</code>: 世代を見ずに配送</li></ol><div style="color:var(--review-danger)">✗ 世代 1 のデータが世代 2 に届く</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After（caea9bfb2）</strong><ol style="margin:6px 0;padding-left:20px"><li><code>holdLegacy12EarlyAppData</code>: data と <code>rxGeneration</code> を保存</li><li style="color:var(--review-success)"><code>clearEarlyDataBuffer()</code>: 1.2 の保留も消す</li><li style="color:var(--review-success)"><code>flushLegacy12EarlyAppData</code>: 1 件ごとに <code>isCurrentRxGeneration</code></li></ol><div style="color:var(--review-success)">✓ 世代 1 のデータは配送しない</div></div>
</div>

緑が変更した段階です。1 件目の `onData` の中で世代が変わった場合も、残りは配送しません（[packages/dtls/src/socket.ts:1212](review-diff:packages/dtls/src/socket.ts:commit:caea9bfb2:1212)）。同じコミットで、古い世代の Finished 処理を受信待ちの復帰直後に打ち切り（[packages/dtls/src/server.ts:522](review-diff:packages/dtls/src/server.ts:commit:caea9bfb2:522)）、空の client Certificate を拒否し（[packages/dtls/src/flight/server/flight6.ts:168](review-diff:packages/dtls/src/flight/server/flight6.ts:commit:caea9bfb2:168)）、壊れた SKE を `decode_error` にしています（[packages/dtls/src/flight/client/flight5.ts:209](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:caea9bfb2:209)）。SKE の ECDHE 公開鍵は署名検証後に採用し、未対応の曲線は `illegal_parameter` です。

| 失敗の内容 | 主な alert |
|---|---|
| 署名不正、Finished 不一致 | `decrypt_error` |
| 未提示の署名方式、方式と鍵種別の不一致 | `illegal_parameter` |
| 証明書の鍵が cipher suite に合わない | `unsupported_certificate` |
| 要求した client Certificate が空、または CV がない | `handshake_failure` |
| その他の欠落・順序違反 | `unexpected_message` など |

証明書や本文を解析できない場合は、`bad_certificate` や `decode_error` を使います。

### 9. `PeerConfig.dtls` の保留上限

`maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` を追加しました。既定値は 256 件、256 KiB です。1 つの値を、DTLS 1.2 の保留、DTLS 1.3 の早期レコード、SDP fingerprint の照合待ち（`InboundApplicationGate`）に適用します。WARP の早期メディア（RTP / RTCP）は対象外です。

- 公開型: [packages/webrtc/src/api/peerConfig.ts:294](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:581250d3b:294)
- DTLS ソケットと gate への伝達: [packages/webrtc/src/transport/dtls.ts:306](review-diff:packages/webrtc/src/transport/dtls.ts:commit:581250d3b:306)、[packages/webrtc/src/transport/dtls.ts:851](review-file:packages/webrtc/src/transport/dtls.ts:851)
- 不正値は merge の前に検証します。明示した `null` が省略扱いになるためです: [packages/webrtc/src/api/peerConfig.ts:1026](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:3f7e41ecc:1026)
- DTLS transport の作成後は変更できません。比較には実効値を使うので、省略していた接続に既定値を渡しても例外になりません: [packages/webrtc/src/api/peerConfig.ts:1065](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:d9adeefea:1065)

### 10. pion/dtls v3.1.13 / v3.1.14 相当の追加修正（`1f89b469d`、`c7c747a5a`）

pion/dtls の同種の修正が、このチケットで行われているかを照合し、不足分を足しました。changelog にも 1 項目あります。

| 追加した挙動 | 失敗時の alert | 実装 |
|---|---|---|
| ピアの RSA 鍵が 8192 bit を超える場合、署名を検証する前に拒否する（DTLS 1.3 の CertificateVerify も同様）。巨大な modulus で検証 CPU を消費させる攻撃への対策です | `unsupported_certificate` | [packages/dtls/src/cipher/signature12.ts:100](review-file:packages/dtls/src/cipher/signature12.ts:100)、[packages/dtls/src/cipher/const.ts:70](review-file:packages/dtls/src/cipher/const.ts:70)、[packages/dtls/src/cipher/tls13/signature.ts:150](review-file:packages/dtls/src/cipher/tls13/signature.ts:150) |
| 解析できない Certificate、空の証明書エントリを、キャッシュや `verifyRemoteCertificate` の前に拒否する | `decode_error` | [packages/dtls/src/cipher/signature12.ts:76](review-file:packages/dtls/src/cipher/signature12.ts:76)、client 側は [packages/dtls/src/client.ts:1530](review-file:packages/dtls/src/client.ts:1530) |
| `certificateRequest` が false の server は、client の Certificate / CertificateVerify を Finished を待たず拒否する | `unexpected_message` | [packages/dtls/src/server.ts](review-file:packages/dtls/src/server.ts) |
| CertificateRequest が client の証明書種別・署名方式のどちらも挙げていなければ、Flight5 の前に失敗する（RFC 5246 §7.4.4 / §7.4.8） | `insufficient_security` | [packages/dtls/src/flight/client/flight5.ts](review-file:packages/dtls/src/flight/client/flight5.ts) |

同じコミットで、HelloVerifyRequest の再チャレンジの扱いも変えています（`1f89b469d`）。

- server の Flight2 は、cookie 検証前の ClientHello に対して状態を変えません。以前は `dtls.sequenceNumber` を書き換え、echo した record 番号の続きを採番していたため、未認証の ClientHello で自分のカウンタを動かせました: [packages/dtls/src/flight/server/flight2.ts:49](review-diff:packages/dtls/src/flight/server/flight2.ts:commit:1f89b469d:49)。
- 続きの採番は、cookie 検証済みの ClientHello の時点で行います。ピア由来の値なので、48 bit 空間に余裕が残る値だけを採用します: [packages/dtls/src/server.ts:459](review-diff:packages/dtls/src/server.ts:commit:1f89b469d:459)。
- client は、自分が ClientHello を送った record 番号だけを echo として扱います（`clientHelloRecordSequences`）。それ以外の番号は server 自身のもので、message_seq が 0 より大きく現在以上の新 cookie は、record 番号にかかわらず再チャレンジとして追従します（旧 werift の server との互換）: [packages/dtls/src/flight/client/flight3.ts:113](review-diff:packages/dtls/src/flight/client/flight3.ts:commit:1f89b469d:113)。
- record sequence number が 48 bit を使い切る場合は例外にして、折り返しを防ぎます: [packages/dtls/src/context/dtls.ts:129](review-diff:packages/dtls/src/context/dtls.ts:commit:1f89b469d:129)。

テストは `self12_peer_auth_signature`（8192 bit 超、空エントリ）、`self12_peer_auth_boundaries`、`self12_hvr_rechallenge`（Flight2 の無状態性、独自採番の server への追従）、`tests/cipher/tls13/signature.test.ts`、`tests/context/dtls.test.ts` に追加しました。

### 11. 再レビュー対応（`c7c747a5a` 以降の 8 コミット、追加要件 33〜38）

`c7c747a5a` のあとに、最終承認前の再レビューで 6 件の指摘が出て、すべて `packages/dtls` 内で直しました。ハンドシェイクの検証方針（fail-closed、署名・Finished の検証）は変えていません。

| 指摘された状況 | 修正前に起きていたこと | 修正後 | 実装 |
|---|---|---|---|
| dual-stack client が cookie 付き ClientHello を Flight1 から送る経路で、遅延・複製された HelloVerifyRequest（HVR）が届く | `dtls.flight` が 1 のままなので古い HVR の判定が働かず、ClientHello を message_seq 1 で出し直す。server は message_seq 0 で確定済みのため `handshake_failure`。複製された HVR は待機中の 1.3 エンジンの `DtlsVersionSelected` として公開 `onError` に出て、association も終わる | 「flight 3、または現在の ClientHello がすでに cookie を持つ」なら再チャレンジ判定を通す。Flight1 は cookie 付き送信時に最初のレコード番号を記録し、1.3 エンジンの CH-A が使った epoch 0 の番号は echo として扱う。probing 中の `DtlsVersionSelected` も握りつぶす。cookie 経路のレコード番号は `0x10000` から始め、独自採番の旧 werift server と衝突させない | [packages/dtls/src/flight/client/flight3.ts:63](review-file:packages/dtls/src/flight/client/flight3.ts:63)、[packages/dtls/src/flight/client/flight1.ts:46](review-file:packages/dtls/src/flight/client/flight1.ts:46)、[packages/dtls/src/client.ts:184](review-file:packages/dtls/src/client.ts:184) |
| 古い cookie 付き ClientHello のコピーに対する遅れた HVR が、新しい cookie・現在以上の message_seq で届く | message_seq の規則を先に評価して再チャレンジとして従い、server が確定していない cookie で ClientHello を送ってしまう | HVR のレコード番号がこの client の ClientHello の番号なら、それだけで判定する（古いコピーなら捨て、現在のものなら再チャレンジ）。message_seq と cookie の規則は、番号が client のものでない（独自採番の server の）場合だけに使う | [packages/dtls/src/flight/client/flight3.ts:149](review-file:packages/dtls/src/flight/client/flight3.ts:149) |
| 署名ハッシュに sha384 などを設定 | ServerKeyExchange が sha384 を名乗って sha256 で署名し、新しい client 検証で `decrypt_error`。client の CertificateRequest 照合も sha384 で行い、sha256 だけを挙げる server で `insufficient_security` | 実際に署名する (SHA-256, 設定の署名方式) を `signedSignatureHash` として一元化し、server のネゴシエーション、ServerKeyExchange の署名、client の照合がすべて同じ組を使う | [packages/dtls/src/context/cipher.ts:53](review-file:packages/dtls/src/context/cipher.ts:53)、[packages/dtls/src/flight/server/commitClientHello.ts:83](review-file:packages/dtls/src/flight/server/commitClientHello.ts:83) |
| 解析できない handshake メッセージ、曲線が拒否する ECDHE 公開鍵、共通パラメーターがない ClientHello | alert を送らずに接続を落とす（`reportLegacy12Fatal`） | `decode_error` / `illegal_parameter` / `handshake_failure` を送って終了する。client の Flight4 のメッセージは `decodeServerFlightMessage()`、server の ClientKeyExchange は `tryDeriveKeys()` で変換する | [packages/dtls/src/flight/client/flight5.ts:537](review-file:packages/dtls/src/flight/client/flight5.ts:537)、[packages/dtls/src/flight/server/flight6.ts:133](review-file:packages/dtls/src/flight/server/flight6.ts:133)、[packages/dtls/src/socket.ts:1292](review-file:packages/dtls/src/socket.ts:1292) |
| 空の client / server Certificate | `verifyRemoteCertificate` の有無で失敗の経路と `error.reason` が違う | どちらでも `handshake_failure` と同じ reason。検証器は証明書があるときだけ呼ぶ。証明書を持たない client は、CertificateRequest に空の Certificate で答える（RFC 5246 §7.4.6） | [packages/dtls/src/server.ts:550](review-file:packages/dtls/src/server.ts:550)、[packages/dtls/src/client.ts:1573](review-file:packages/dtls/src/client.ts:1573)、[packages/dtls/src/flight/client/flight5.ts:300](review-file:packages/dtls/src/flight/client/flight5.ts:300) |
| EMS ありで ClientKeyExchange より前のメッセージが欠ける、終了後の `renegotiation()` | 鍵を導出できず Finished を復号できないまま、alert なしで止まる。終了後の `renegotiation()` は新しいハンドシェイクを始めるが受信がすべて捨てられ、エラーなしで止まる | ClientKeyExchange 後に最大約 4.5 秒待ち、期限切れで `handshake_failure`。`renegotiation()` は `ended` / `alertSent` / transport closed でも拒否する | [packages/dtls/src/server.ts:569](review-file:packages/dtls/src/server.ts:569)、[packages/dtls/src/socket.ts:564](review-file:packages/dtls/src/socket.ts:564) |

そのほかの変更です。

- アプリデータの `send()`、`sendPlaintextAlert()`、`createAlertRecord()` の record sequence number を `nextRecordSequenceNumber()` に統一し、2^48 − 1 を超えない同じ採番を通します（[packages/dtls/src/alert.ts:83](review-file:packages/dtls/src/alert.ts:83)）。cookie 検証前の `protocol_version` alert は、server のカウンターを動かさず、ClientHello のレコード番号を echo します（[packages/dtls/src/socket.ts:2349](review-file:packages/dtls/src/socket.ts:2349)）。
- DTLS 1.3 の CertificateVerify が RSA 鍵長の上限に達したときは、`DtlsProtocolError(UnsupportedCertificate)` で投げ、`decrypt_error` ではなく `unsupported_certificate` を送ります（[packages/dtls/src/cipher/tls13/signature.ts:156](review-file:packages/dtls/src/cipher/tls13/signature.ts:156)）。
- 最後のコミット `63553c57b` は、`HandshakeVerificationError` の TSDoc を class の直前に戻し、`alert` フィールドに説明を付けただけです（動作は変わりません）。README には、再チャレンジの ClientHello を +1 でなく同じ message_seq で送る理由（OpenSSL の `DTLSv1_listen()` は message_seq 2 の ClientHello に応答しない）を追記しました（[packages/dtls/src/cipher/signature12.ts:34](review-file:packages/dtls/src/cipher/signature12.ts:34)）。

echo しない server が message_seq 0 の新しい cookie で再チャレンジする場合は、従わない方針です。古い ClientHello への遅れた応答と区別できず、従うと server が確定していない cookie を送るためです。これは既知の制約として README と changelog に書かれています。

### 12. 再レビュー対応（その 2、`740b609b8` 以降の 5 コミット、追加要件 39〜43）

`63553c57b` のあとの再レビューで、さらに 4 件の指摘が出ました。うち 2 件はこのブランチ内の退行で、1 件は `develop` からの不具合です。すべて `packages/dtls` 内で直しています。検証方針（fail-closed、署名と Finished の検証）は変えていません。

#### 12-1. フライト全体を 1 つの datagram 列に詰める（追加要件 39）

受信側が「CCS が届くまで Finished を保留する」ようになったため（§7）、CCS の datagram だけが失われると、再送 1 ラウンド（約 500 ms）待つようになっていました。送信側がメッセージごとに datagram を分けていたのが原因です。

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px">
<strong>Before（`63553c57b`）</strong>
<div style="margin:8px 0;font-family:var(--review-mono);font-size:12px">
<div style="display:flex;gap:6px;flex-wrap:wrap">
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">dgram 1: Certificate</span>
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">dgram 2: ClientKeyExchange</span>
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">dgram 3: CertificateVerify</span>
<span style="border:2px dashed var(--review-danger);border-radius:6px;padding:3px 8px;text-decoration:line-through">dgram 4: CCS（消失）</span>
<span style="border:2px solid var(--review-warning);border-radius:6px;padding:3px 8px">dgram 5: Finished</span>
</div></div>
<div>受信側: Finished だけが届く → CCS 待ちで保留 → <strong style="color:var(--review-danger)">再送まで約 500 ms</strong></div>
<div style="color:var(--review-muted);margin-top:4px">レビューの実測: 10% 損失の平均 604 ms（develop は CCS を見ないので 504 ms）</div>
</div>
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px">
<strong>After（`740b609b8` 以降）</strong>
<div style="margin:8px 0;font-family:var(--review-mono);font-size:12px">
<div style="display:flex;gap:6px;flex-wrap:wrap">
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">dgram 1: Certificate + ClientKeyExchange</span>
<span style="border:2px solid var(--review-success);border-radius:6px;padding:3px 8px">dgram 2: CertificateVerify + <strong>CCS + Finished</strong></span>
</div></div>
<div>CCS は直後の Finished と同じ datagram に入る → <strong style="color:var(--review-success)">CCS だけが消えることはない</strong></div>
<div style="color:var(--review-muted);margin-top:4px">mtu の境目で CCS だけが前の datagram に残らないよう、両方が収まる限り結合してから詰める</div>
</div>
</div>

- 送信: [packages/dtls/src/flight/flight.ts:261](review-file:packages/dtls/src/flight/flight.ts:261)、CCS と次のレコードの結合: [packages/dtls/src/flight/flight.ts:290](review-file:packages/dtls/src/flight/flight.ts:290)（[差分](review-diff:packages/dtls/src/flight/flight.ts:commit:740b609b8:261)）
- 回帰テスト: [packages/dtls/tests/flight/datagramPacking.test.ts:35](review-file:packages/dtls/tests/flight/datagramPacking.test.ts:35)（既定と 80〜423 の mtu で、CCS の datagram は 1 つで直後が epoch 1 の Finished。結合処理を外すと mtu 80 で失敗することを確認）
- CCS と Finished を別々に保留・入れ替え・欠落させる既存テスト 14 件は、各レコードを別の datagram で送る相手（この変更前の werift など）を模す共通ユーティリティ [packages/dtls/tests/utils.ts:741](review-file:packages/dtls/tests/utils.ts:741) `sendEachRecordAlone` を使う形に変えました。受信側で確認する内容は同じです。
- 待機中の 1.3 エンジンと 1.2 の context が epoch 0 の採番を共有する設計（追加要件 13）は、`engine/v1_3/AGENTS.md` の「1.3 の可変状態を共有しない」と矛盾していました。guide に例外を書き（[packages/dtls/src/engine/v1_3/AGENTS.md:24](review-file:packages/dtls/src/engine/v1_3/AGENTS.md:24)）、共有中に番号を戻す代入は例外にしました（[packages/dtls/src/client.ts:209](review-file:packages/dtls/src/client.ts:209)、テスト [packages/dtls/tests/e2e/self12_peer_auth_boundaries.test.ts:524](review-file:packages/dtls/tests/e2e/self12_peer_auth_boundaries.test.ts:524)）。

#### 12-2. epoch 0 の番号の起点と cookie 付き ClientHello（追加要件 40、43）

epoch 0 の最初のレコードが 1 番になっていた点（`develop` から。RFC 6347 §4.1 は 0 から）を直したところ、HelloVerifyRequest を echo せず 1, 2, … と独自に採番する旧 werift server との番号が、往復 500 ms 超の経路で必ず衝突するようになりました（このブランチ内の退行）。下図は、最初の ClientHello が 1 回再送された場合の番号です。

<svg viewBox="0 0 760 330" width="100%" role="img" aria-label="cookie 付き ClientHello のレコード番号と旧 werift server の HelloVerifyRequest の番号" font-family="var(--review-font)" font-size="12">
<text x="190" y="18" font-size="14" font-weight="bold" text-anchor="middle" fill="var(--review-danger)">Before（`c24859041`〜`89ec4a555`）</text>
<text x="570" y="18" font-size="14" font-weight="bold" text-anchor="middle" fill="var(--review-success)">After（`81a98740a`）</text>
<line x1="380" y1="8" x2="380" y2="322" stroke="var(--review-border)" stroke-dasharray="4 4"/>
<g fill="var(--review-fg)" text-anchor="middle">
<text x="90" y="44">client（新）</text><text x="290" y="44">旧 werift server</text>
<text x="470" y="44">client（新）</text><text x="670" y="44">旧 werift server</text>
</g>
<g stroke="var(--review-muted)" fill="none">
<path d="M90 70 H290 M283 66 L290 70 L283 74"/><path d="M90 100 H290 M283 96 L290 100 L283 104"/>
<path d="M290 130 H90 M97 126 L90 130 L97 134"/><path d="M90 160 H290 M283 156 L290 160 L283 164"/>
<path d="M470 70 H670 M663 66 L670 70 L663 74"/><path d="M470 100 H670 M663 96 L670 100 L663 104"/>
<path d="M670 130 H470 M477 126 L470 130 L477 134"/><path d="M470 160 H670 M663 156 L670 160 L663 164"/>
</g>
<path d="M290 190 H90 M97 186 L90 190 L97 194" stroke="var(--review-danger)" stroke-width="2" fill="none"/>
<path d="M670 190 H470 M477 186 L470 190 L477 194" stroke="var(--review-success)" stroke-width="2" fill="none"/>
<g fill="var(--review-fg)" text-anchor="middle" font-family="var(--review-mono)">
<text x="190" y="64">ClientHello #0</text><text x="190" y="94">ClientHello #1（再送）</text>
<text x="190" y="124">HVR #1（cookie A）</text><text x="190" y="154">cookie ClientHello <tspan fill="var(--review-danger)" font-weight="bold">#2</tspan></text>
<text x="190" y="184">遅れた HVR <tspan fill="var(--review-danger)" font-weight="bold">#2</tspan>（cookie B）</text>
<text x="570" y="64">ClientHello #0</text><text x="570" y="94">ClientHello #1（再送）</text>
<text x="570" y="124">HVR #1（cookie A）</text><text x="570" y="154">cookie ClientHello <tspan fill="var(--review-success)" font-weight="bold">#65536</tspan></text>
<text x="570" y="184">遅れた HVR #2（cookie B）</text>
</g>
<rect x="20" y="210" width="340" height="104" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="2"/>
<rect x="400" y="210" width="340" height="104" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="2"/>
<g fill="var(--review-fg)" text-anchor="middle">
<text x="190" y="234">#2 = cookie ClientHello の番号</text>
<text x="190" y="254">→「現在の ClientHello の echo」＝再チャレンジ</text>
<text x="190" y="274">→ server が確定していない cookie B で送り直す</text>
<text x="190" y="298" fill="var(--review-danger)" font-weight="bold">EMS なし decrypt_error / EMS あり 停止</text>
<text x="570" y="234">#2 は cookie ClientHello の番号ではない</text>
<text x="570" y="254">→ message_seq 0 &lt; 1 なので古い応答</text>
<text x="570" y="274">→ 無視して cookie A のまま進む</text>
<text x="570" y="298" fill="var(--review-success)" font-weight="bold">接続する</text>
</g>
</svg>

`740b609b8` までは epoch 0 が 1 始まりで、cookie 付き ClientHello が 3 番になり、偶然衝突を避けていました。修正では起点を 0 のまま、cookie 付き ClientHello 以降を 65536 から送ります（dual-stack の経路が追加要件 37 で使っていた値を共通の定数にしました）。番号を echo する server（werift、OpenSSL）の再チャレンジは、cookie 付き ClientHello の番号の echo で従来どおり判定します。

- 起点: [packages/dtls/src/context/dtls.ts:176](review-file:packages/dtls/src/context/dtls.ts:176)、定数: [packages/dtls/src/context/dtls.ts:28](review-file:packages/dtls/src/context/dtls.ts:28)、DTLS 1.2 専用の client の Flight3: [packages/dtls/src/flight/client/flight3.ts:117](review-file:packages/dtls/src/flight/client/flight3.ts:117)、判定の JSDoc: [packages/dtls/src/flight/client/flight3.ts:166](review-file:packages/dtls/src/flight/client/flight3.ts:166)
- 回帰テスト: [packages/dtls/tests/record/sequenceNumber.test.ts:51](review-file:packages/dtls/tests/record/sequenceNumber.test.ts:51)（epoch ごとに 0 から、最初の ClientHello は 0 番、cookie 付き ClientHello 以降は 65536 から欠番なし）、[packages/dtls/tests/e2e/self12_high_latency_hvr.test.ts:175](review-file:packages/dtls/tests/e2e/self12_high_latency_hvr.test.ts:175)（DTLS 1.2 専用の両側、往復 1.2 s、HVR を 0 と 1 から独自に採番する server。修正前は 1 始まりの 2 件が失敗。dual-stack の模擬も 0 と 1 の両方で検査）
- 実際の旧 werift server（一時 worktree の `develop` の `DtlsServer`、片道 600 ms、開始を 137 ms ずつずらした 8 回）: 修正後の client は EMS なし・ありとも 8/8、修正の 1 行を外すと 4/8・4/8（レビューの実測と一致）、dual-stack client は 8/8・8/8。

#### 12-3. 接続後に Flight5 を作り直さない（追加要件 41）

`develop` からの不具合です（レビューの計測では develop で 47/200）。Flight4 が複数の datagram に分かれ（RSA 2048 など）、その一部が失われたときに起きます。

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before（`c24859041` まで）</strong>
<div style="margin:6px 0;font-family:var(--review-mono);font-size:12px;line-height:2">
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">ServerHelloDone ハンドラー A</span> → <span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">waitForReady（残りの Flight4 待ち）</span><br>
　　└ 待機中に再送 Flight4 のハンドラー B が Flight5 を送り <span style="border:2px solid var(--review-success);border-radius:6px;padding:3px 8px">接続（flight 7）</span><br>
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">A が目覚める</span> → <span style="border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px">connected を見ない</span> → <span style="border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px">Flight5.exec()：flight 7 → 5、CKE / Finished を作り直す</span></div>
<div style="color:var(--review-muted)">EMS ありでは接続後のアプリケーションデータが双方向とも届かない</div></div>
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After（`31627504c`）</strong>
<div style="margin:6px 0;font-family:var(--review-mono);font-size:12px;line-height:2">
<span style="border:2px solid var(--review-border);border-radius:6px;padding:3px 8px">A が目覚める</span> → <span style="border:2px solid var(--review-success);border-radius:6px;padding:3px 8px">connected / handshakeStopped なら何もしない</span><br>
<span style="border:2px solid var(--review-success);border-radius:6px;padding:3px 8px">Flight4 / 5 / 6.exec()：後のフライトに進んでいれば何もしない</span></div>
<div style="color:var(--review-muted)">不変条件 2 つ: 待機中に接続が完了したハンドラーは何もしない／フライトは後のフライトに進んだ後で作り直さない</div></div>
</div>

- client の待機後のガード: [packages/dtls/src/client.ts:1602](review-file:packages/dtls/src/client.ts:1602) 付近（Certificate、ServerKeyExchange / CertificateRequest、ServerHelloDone）。`exec()` の再入防止: [packages/dtls/src/flight/client/flight5.ts:374](review-file:packages/dtls/src/flight/client/flight5.ts:374)、[packages/dtls/src/flight/server/flight4.ts:51](review-file:packages/dtls/src/flight/server/flight4.ts:51)、[packages/dtls/src/flight/server/flight6.ts:271](review-file:packages/dtls/src/flight/server/flight6.ts:271)
- 兄弟ケース（レビューでは未指摘）: ServerHello を待っていた Certificate / ServerKeyExchange のハンドラーも接続後に client を flight 5 に戻し、`verifyRemoteCertificate` が 2 回目に呼ばれる経路がありました。
- 回帰テスト: [packages/dtls/tests/e2e/self12_stale_waiter_after_connect.test.ts:42](review-file:packages/dtls/tests/e2e/self12_stale_waiter_after_connect.test.ts:42)（3 ケース × EMS あり／なし。修正前の `c24859041` で 3 件とも flight 5 になって失敗）
- server 側の待機（ClientKeyExchange の鍵待ち、client flight 待ち、Flight6 待ち）は待機後に `connected` を見ており、保留した Finished の解放は Finished ハンドラーを、保留したアプリケーションデータの解放は記録ごとの `connected` / 世代の確認を通ることを読んで確認しました（追加要件 42）。

**計測（追加要件 41、42）**: メモリ内 transport、接続から 1.5 秒後に client の flight が 7 でない・双方向のアプリケーションデータが届かない・接続しない件数です。

| 条件 | 修正前 | 修正後（`31627504c` 以降） |
|---|---|---|
| RSA・損失 5%（200 回、追加要件 41） | 9/200 | 0/200 |
| RSA・損失 12%＋複製 15%＋順序入れ替え（240 回） | 24/240 | 0/240 |
| RSA × EMS なし／あり × 上の 2 条件（各 100 回、追加要件 42） | 7、10、6、6 /100 | すべて 0/100 |
| ECDSA × EMS なし／あり × 上の 2 条件（各 100 回） | 未計測 | すべて 0/100 |

`develop` と同じ既存問題（持続的な損失で約 4.5 秒後に `handshake_failure` で打ち切る件、ServerHello に ClientHello にない `extended_master_secret` / `renegotiation_info` が入る件、DTLS 1.2 の受信側に anti-replay window がない件）は、追加要件 41・42 で別チケットとして記録しています。

## 判断理由

- **報告者のパッチは取り込まない**: ECDSA P-256 専用で RSA を拒否するため、互換性を保てません。
- **RSA-PSS も検証する**: dual-stack の ClientHello は `rsa_pss_rsae_sha256` も提示します。最初の実装では、これで SKE に署名する OpenSSL の 1.2 server と接続できませんでした。
- **偽の平文 SKE / CV には fail-closed で応じる**: 後着の候補を保持して検証する案は採用していません。チケット §4 が挙げる理由は 2 つです。注入できる攻撃者は、偽の ServerHello や ClientKeyExchange、パケットの破棄でもハンドシェイクを中断できるので、SKE と CV だけを守っても可用性は確保できません。また、未検証の候補状態が増えます。「どの実装でも中断させられる」という記述は、他の実装での実験記録を確認していません。
- **transcript は `message_seq` で切る**: 再送、重複、順序逆転があっても、署名対象が変わらないようにするためです。
- **先行する app data は保留する**: RFC 5246 §7.4.9 では、相手は自分の Finished の直後にデータを送れます。UDP ではそのデータが Finished を追い越せるため、破棄すると正当な先頭データを失います。レビューの過程で「保留」と「破棄」を往復した末に、RX 世代の境界と 2 秒の期限を付けた保留になりました。
- **破棄して再送を待つ方式はやめる**: 「不正なレコードは捨て、再送で回復する」という規則は werift 同士では通りましたが、OpenSSL 相手では回復しませんでした。受信側の破棄規則を増やす代わりに、再送を RFC 6347 どおりに直し、先着した Finished は保留しています。
- **空の client Certificate は拒否する**: RFC 5246 §7.4.6 では、継続するか拒否するかを server が決めます。werift は、要求した認証を必須にします。任意にする場合は、設定の契約を別に決める必要があります。
- **CCS は epoch 0 だけを認める**: 別の epoch を名乗る CCS で期待 epoch が進むと、正規の Finished を拒否し続けるためです。
- **RSA 鍵長の上限は 8192 bit**: Go の crypto/tls と pion/dtls に合わせました。これより大きい鍵の検証は、ピアが CPU 消費を誘発できるためです。
- **cookie 付き ClientHello は 65536 から番号を振る**: 番号の飛びは RFC 6347 §4.1 で許されています。独自採番の server の HVR の番号は最初の ClientHello の写しの数しか進まないため、離れた番号から始めれば衝突しません。epoch 0 を 1 始まりに戻す案は、RFC と食い違ううえ、衝突を「偶然」避けるだけなので採りませんでした。
- **フライト単位で詰める**: 受信側の「CCS 前の Finished の保留」を緩める代わりに、送信側で CCS と Finished を分けないようにしました。検証の強さは変わりません。
- **DTLS 1.3 エンジンの検証処理は、鍵長の上限以外は変えない**: CV と Finished は検証済みです。dual-stack で 1.2 にフォールバックした経路には、今回の 1.2 の検証が適用されます。

## レビュアーが確認すべき点・リスク

### 判断が必要な点

1. **チケット要件の変更**: レビュー対応の中で、P0-4 は「CCS 前の Finished を拒否」に CCS 到着までの保留を加えた内容に、P1-7 は「破棄」から「保留して認証後に配送」に変わりました。P1-8、追加要件 9（ユーザーの依頼）、追加要件 10（打開策の検討を受けた追加）、§4、§5、完了条件も更新されています。意図どおりか確認してください: [docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:58](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:58)、[docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:84](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:84)
2. **偽物の先着に対する要件の限定**: 追記前の §4 は、偽物の先着で正規の後着が捨てられる状態を避けるよう求めていました。`e794c23fc` のレビュー（`gpt-6.1-terra`）は、SKE と CV がこの条件を満たさないとして非承認にしました。cache は同じ `msg_type` の先着を残し（[packages/dtls/src/context/dtls.ts:247](review-file:packages/dtls/src/context/dtls.ts:247)）、その検証に失敗すると接続全体が失敗します。対応した `2ddf680f7` は実装を変えず、例外となる方針と保証範囲を追記しました（[差分](review-diff:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:commit:2ddf680f7:126)）。元の要求文も残っているので（[docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:125](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:125)）、直下の追記と合わせて読み、この限定を受け入れるか判断してください。認証が突破される経路ではなく、接続を妨害される経路です。
3. **注入できる範囲の記述**: チケット §4 は、送信元偽装について「`peerIdentityMode` で経路上の注入者に限られる」と書いています（[docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:127](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:127)）。コード上は、この記述が当てはまらない構成があります。単独の DTLS 1.2 で `peerIdentityMode` を省略し、ICE 認証済みの transport も使わない場合は `unpinned` になり、どの送信元の datagram も処理します（[packages/dtls/src/socket.ts:595](review-file:packages/dtls/src/socket.ts:595)、[packages/dtls/README.md:108](review-file:packages/dtls/README.md:108)）。`datagram-address` の pin は送信元アドレスの照合なので、経路外からでもアドレスを偽装できる環境では、経路上の注入者に限定できないと考えられます。追加された README の文は「注入できる、または pin した相手を偽装できる者」という表現で、経路上に限定していません（[packages/dtls/README.md:174](review-file:packages/dtls/README.md:174)）。`unpinned` は `develop` からの挙動です。この項目はコードと README を読んだ指摘で、攻撃は再現していません。最終レビューの記録にもこの論点はありません。
4. **レビューの経路**: `3f7e41ecc` は `gpt-6.2-sol` が非承認にしました。修正後の `e42676b0f` は `gpt-6-luna` が承認しましたが、その後の sol が 2 件（`renegotiation()` 後のデータ残留、分割 Finished が CCS に先着すると再送が必要になること）を指摘して非承認にしています（その間の sol の 1 回は実行エラーで判定なし）。修正版の `7aec81548` は luna が承認し、`3d9b2b691` は `claude`（opus）が承認しました。続く `e794c23fc` は項目 2 の理由で terra が非承認にし、`2ddf680f7` を luna と terra（承認後レビュー）が承認しました。sol が指摘した 2 件の修正後に、sol が再レビューした記録はありません。
5. **dual-stack の client と werift の 1.2 server（RSA 証明書）**: `3d9b2b691` の opus のレビューは、この組み合わせが `develop` の時点から `invalid signatureHash`（[packages/dtls/src/flight/server/commitClientHello.ts:88](review-file:packages/dtls/src/flight/server/commitClientHello.ts:88)）で失敗し、今回の退行ではないと報告しています。完了条件には「ECDSA / RSA と EMS の両方の経路、dual-stack フォールバックで接続できる」とあるため、この組み合わせを範囲に含めるか確認してください。この解説の作成では再現していません。

### 互換性と公開面

- 署名や Finished が不正なピアは接続できません。changelog ではセキュリティ修正として 🐛 Bug Fixes に置いています。RSA 鍵が 8192 bit を超える証明書の拒否も、実際の影響が小さいため Breaking changes にせず、Bug Fixes の「pion/dtls 相当の証明書の検査」の項目に書いています（追加要件 44、48）。
- **送信の形（`740b609b8` 以降）**: フライトの全レコードを mtu 以内でまとめて送るため、1 datagram に複数の epoch（epoch 0 の handshake と epoch 1 の Finished）が入ります。RFC 6347 §4.1.1 で許され、Chrome / Firefox / OpenSSL / BoringSSL のテストは通っていますが、Pion とは未確認です。
- **レコード番号**: epoch 0 は 0 から、cookie 付き ClientHello 以降は 65536 から続きます。server は cookie 検証後、その番号の上から採番します。
- `certificateRequest: true` の server は、`verifyRemoteCertificate` が未設定でも、空の client Certificate を `handshake_failure` で拒否します。`develop` では届かない CV を待ち続けていました。client 証明書を任意にする設定はありません。
- `certificateRequest` が false の server は、要求していない client Certificate を `unexpected_message` で拒否します。以前は許容していました。
- 公開 API の追加は、意図したものが `PeerConfig.dtls` の 2 項目です。生成ドキュメントには、`CipherContext.remoteVerifyData()`、`DtlsSocket` の protected メソッド（`clearLegacy12EarlyAppData`、`failLegacy12HandshakeVerification`、`flushLegacy12EarlyAppData`）、static 定数 `MaxHeldFinishedLength` / `MaxHeldFinishedFragments` も現れます。内部用なら `@internal` にするか検討してください。定数については `3d9b2b691` の opus のレビューも同じ提案をしています（[doc/classes/DtlsSocket.md:188](review-file:doc/classes/DtlsSocket.md:188)）。
- README が挙げる署名方式は SHA-256 の方式だけです（[packages/dtls/README.md:170](review-file:packages/dtls/README.md:170)）。検証器には SHA-384 / SHA-512 の定義もあり、ClientHello や CertificateRequest で提示した場合に限って受け付けます（[packages/dtls/src/cipher/signature12.ts:37](review-file:packages/dtls/src/cipher/signature12.ts:37)）。同じレビューは、この関係が分かる書き方への修正を提案しています。どちらも `2ddf680f7` では未対応です。
- `DtlsContext` は `socket.dtls` から参照できます。`lastMessage` の型は `FlightDatagram[]` になり、`recordSequenceNumber` は現在の epoch を指す accessor になりました（[packages/dtls/src/context/dtls.ts:24](review-file:packages/dtls/src/context/dtls.ts:24)）。内部状態を直接読むコードには影響します。
- `HandshakeVerificationError` は `src/index.ts` から export していません。利用者が受け取るのは `DtlsAlertError` で、原因は `reason` に入ります。

### タイミングと堅牢性

- 認証前の app data は、保留から 2 秒を超えると、接続に成功しても配送されません。Flight の再送で Server Finished の到着が遅れる経路では、上位に再送のない DTLS 単体の利用者はデータを失います。上限を超えた分も破棄します。
- 全フライトの送信経路が変わっています（Flight1、3、4、5、6）。再送のバイト一致を前提にしていた既存テスト 3 件は、「レコード内容は同じで番号だけが新しい」ことを確認する形に変わりました。
- werift の DTLS 1.2 受信側には、今回も anti-replay window がありません。
- `clearEarlyDataBuffer()` は 1.2 の保留アプリデータを消します（破棄として計上）。CCS を追い越して届いた保留 Finished は残し、CCS の到着時に ICE RX 世代・ハンドシェイクの所有権・`DtlsContext` を確認して旧 attempt のものを落とします（追加要件 21）。WebRTC 層の呼び出し元は [packages/webrtc/src/transport/dtls.ts:635](review-file:packages/webrtc/src/transport/dtls.ts:635) を含む 3 か所です。

## 検証結果

### テストの構成

| 対象 | テスト |
|---|---|
| 署名・Finished の純関数と transcript | [packages/dtls/tests/cipher/signature12.test.ts:76](review-file:packages/dtls/tests/cipher/signature12.test.ts:76) |
| SKE / CV の改ざん、空の Certificate、壊れた SKE | [packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:36](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:36) |
| 偽の SKE / CV の先着（fail-closed） | [packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:367](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:367) |
| Finished、CCS、保留データ | [packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:104](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:104) |
| 分割 Finished の先着、`renegotiation()` | [packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:264](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:264) |
| 互換性、順序逆転、分割される大きな証明書 | [packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:44](review-file:packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:44) |
| RX 世代の境界 | [packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:97](review-file:packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:97) |
| record sequence number の一意性、replay window | [packages/dtls/tests/e2e/self12_record_sequence.test.ts:44](review-file:packages/dtls/tests/e2e/self12_record_sequence.test.ts:44) |
| OpenSSL 相手の欠落・順序逆転・大きな証明書 | [packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:99](review-file:packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:99) |
| `PeerConfig.dtls` の保留上限 | [packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts:32](review-file:packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts:32) |

### 今回の更新時点の検証（HEAD `81a98740a`、追加要件 39〜43 の各コミットで実施）

以下は、各コミットの作業時に `ticket queue-command` で実行した結果です。この解説の更新自体ではテストを再実行していません。

| 実行内容 | 結果 |
|---|---|
| `packages/dtls`: `npm run type && npm test && npm run test:boringssl`（`81a98740a` の内容） | 133 ファイル成功（1 skip）、BoringSSL 1 ファイル成功 |
| ルート `npm run test:small`（同） | 全パッケージ成功（webrtc 151 ファイル成功、5 skip） |
| `npm run e2e`（Chrome、同） | 27 + 3 ファイル成功 |
| `cd e2e && npm run firefox:ci`（同） | 68 件成功、0 件失敗、9 件 skip |
| 旧 werift server（`develop`）との往復 1.2 s の確認、損失・複製・順序入れ替えの計測 | 12-2、12-3 の表のとおり |

### 前回の更新時の再実行（HEAD `63553c57b`、Node.js 24.22.3）

| 実行内容 | 結果 |
|---|---|
| `packages/dtls`: `npx vitest run signature self12_hvr self12_peer_auth self12_high_latency alert tests/context tests/flight tls13/signature` | 25 ファイル、348 件がすべて成功 |

型検査、`packages/webrtc` のテスト、`npm run doc:check`、OpenSSL 相手の `self12_openssl_record_recovery`、ブラウザ E2E は、この更新では再実行していません。追加要件 33〜38 は DTLS 1.2 の HVR・alert・署名ハッシュの経路で、`packages/webrtc` の `PeerConfig.dtls` の変更はありません。

### 前々回の追加修正時の再実行（HEAD `c7c747a5a`、Node.js 24.22.3）

| 実行内容 | 結果 |
|---|---|
| `packages/dtls`: `npx vitest run signature self12_hvr self12_peer_auth self12_high_latency tests/context tests/flight tls13/signature` | 20 ファイル、262 件がすべて成功 |

型検査、`packages/webrtc` のテスト、`npm run doc:check` は、この更新では再実行していません。作業ツリーに別のマージ途中の変更（`changelog.md` が未解決）があるため、`changelog.md` の記述は確認していません。

### `2ddf680f7` の解説更新時（HEAD `2ddf680f7`、Node.js 24.22.3、OpenSSL 3.0.13）

| 実行内容 | 結果 |
|---|---|
| `packages/dtls`: `npx vitest run signature12 self12_peer_auth self12_record_sequence self12_openssl_record_recovery self12_flight6_dup_cke self12_post_hs self12_dup_flight4 self12_flight4_preconnect self12_ch2_retransmit self12_flight_tx` | 14 ファイル、103 件がすべて成功（fail-closed の 2 件を含む） |
| `packages/webrtc`: `npx vitest run dtlsEarlyAppDataLimits` | 11 件がすべて成功 |
| `git diff develop...HEAD --check`（`reviews/` を除く） | 指摘なし |

以下は記録からの引用で、今回は再実行していません。

### 最終承認までのレビュー

| 対象とレビュー | 記録された検証と結果 |
|---|---|
| `e794c23fc`、terra（非承認） | `npm run type` と `npm run test:small` が成功（WebRTC は 3,439 件成功、194 件 skip）。偽メッセージ先着はコードからの判断で、再現はしていない |
| `2ddf680f7`、luna（承認） | DTLS / WebRTC の型検査、DTLS の関連 81 件、WebRTC の設定伝播 11 件が成功。ワークスペース全体のテストは未実施 |
| `2ddf680f7`、terra（承認後レビュー、最終承認） | DTLS の関連 60 件、WebRTC の上限設定 11 件、`develop` との相互接続 161 件が成功。最初の試行は作業ディレクトリの指定誤りで OpenSSL が証明書を読めず失敗し、正しいディレクトリで再実行して成功。ブラウザ E2E 全体、Firefox、Pion は未実施 |

### チケットの CI 履歴（`7aec81548`、2026-11-27 07:56 UTC）

`npm run ci` は成功しました。ログでは、webrtc のテストが 150 ファイル・3,439 件成功（5 ファイル・194 件は skip）、Chrome E2E が 77 件成功、DTLS E2E が 31 件成功です。

### `3d9b2b691` のレビュー（`claude` opus）

| 検証 | 結果 |
|---|---|
| `self12_peer_auth_signature` と `self12_peer_auth_finished` | 36 件すべて成功 |
| 一時 worktree で署名検証の失敗を無視するように改変 | SKE / CV の不一致・改ざん、dual-stack フォールバックの 7 件が失敗（テストが欠落を検出） |
| 一時 worktree で Finished 検証を無効化 | Finished の不一致と、先着した app data の 5 件が失敗（同上） |
| 変更した TS ファイル 36 件の `biome format` | 差分なし |

### それ以前のレビューと実装の記録（`7aec81548`）

| 記録 | 検証と結果 |
|---|---|
| luna の承認後レビュー | dtls の型検査と全テスト（123 ファイル、650 件成功、1 件 skip）、webrtc の型検査と全テスト、develop との相互運用 161 件、`npm run doc:check`（既存の警告 42 件）が成功 |
| 最後の修正の担当エージェントの報告（コミット前の変更が対象） | `npm run type`、format、`npm run test:small`、`npm run test:boringssl`（DTLS 1.3）、`npm run e2e` が成功。追加した 2 テストは修正前の一時 worktree で失敗し、修正後に成功 |

### 修正前コードに対する回帰テスト（記録）

- 実装時: `develop` @ `7a5227824` で、改ざん系 20 件と server 側の epoch 0 Finished の 1 件が失敗し、修正後は成功したという報告です。
- record sequence number の修正: 修正前の `3f7e41ecc` で、`self12_record_sequence` と `self12_openssl_record_recovery` の 10 件中 8 件が失敗し、修正後はすべて成功したという報告です。
- 分割される証明書: 追加した 4 通りは、修正前のコードですべて失敗したという報告です。

### 未確認

- Firefox（NSS）E2E は CI と同じ `npm run firefox:ci` で通過しています（`81a98740a`）。`npm run firefox:record` による実行記録はコミットしていません。
- 欠落や順序逆転の障害テストは、werift の client / server の両方を OpenSSL 相手に実行しています。BoringSSL 相手の DTLS 1.2 の障害テストは実行記録がありません（`test:boringssl` は DTLS 1.3 が対象です）。
- Pion との相互接続と `pbt:deep` は未実施です。
