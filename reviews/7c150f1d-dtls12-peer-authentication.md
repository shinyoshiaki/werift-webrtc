---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説"
  dock: right
  baseCommit: 3d9b2b6917d868b56f7559bdcfb90a93c4958028
---
# DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説

## 概要

DTLS 1.2 の client / server は、ServerKeyExchange（SKE）署名、CertificateVerify（CV）署名、双方向の Finished を検証し、すべて通るまで `connected` / `onConnect` にならないようになりました。修正前は、正規ピアの証明書を中継するだけの中間者が、SDP fingerprint の照合を通過できました（GHSA-wf92-463g-mfw2、CWE-347）。あわせて、フライトの再送が OpenSSL などに重複として捨てられる不具合を直し、認証前データの保留上限を `RTCPeerConnection` で設定できるようにしています。

対象は `develop`（`73e59216d`）と HEAD `3d9b2b691` の差分です。`3d9b2b691` で変わったのはこの解説だけなので、コードは CI が成功した `7aec81548` と同じです。レビュアーに確認してほしいのは次の 4 点です。

- **チケット要件が実装中に書き換わり、追加されています**（P0-4、P1-7、P1-8、追加要件 9 と 10、完了条件）。
- **レビューは非承認と修正を経て承認されています。** 最後の承認は `claude`（opus）による `3d9b2b691` の再レビューです。`gpt-6.2-sol` が指摘した 2 件を直した後、sol による再レビューの記録はありません。
- 非互換があります。特に `certificateRequest: true` の server は、空の client Certificate を拒否します。
- Firefox E2E、BoringSSL 相手の DTLS 1.2 障害テスト、Pion との相互接続、`pbt:deep` は未確認です。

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

## 判断理由

- **報告者のパッチは取り込まない**: ECDSA P-256 専用で RSA を拒否するため、互換性を保てません。
- **RSA-PSS も検証する**: dual-stack の ClientHello は `rsa_pss_rsae_sha256` も提示します。最初の実装では、これで SKE に署名する OpenSSL の 1.2 server と接続できませんでした。
- **transcript は `message_seq` で切る**: 再送、重複、順序逆転があっても、署名対象が変わらないようにするためです。
- **先行する app data は保留する**: RFC 5246 §7.4.9 では、相手は自分の Finished の直後にデータを送れます。UDP ではそのデータが Finished を追い越せるため、破棄すると正当な先頭データを失います。レビューの過程で「保留」と「破棄」を往復した末に、RX 世代の境界と 2 秒の期限を付けた保留になりました。
- **破棄して再送を待つ方式はやめる**: 「不正なレコードは捨て、再送で回復する」という規則は werift 同士では通りましたが、OpenSSL 相手では回復しませんでした。受信側の破棄規則を増やす代わりに、再送を RFC 6347 どおりに直し、先着した Finished は保留しています。
- **空の client Certificate は拒否する**: RFC 5246 §7.4.6 では、継続するか拒否するかを server が決めます。werift は、要求した認証を必須にします。任意にする場合は、設定の契約を別に決める必要があります。
- **CCS は epoch 0 だけを認める**: 別の epoch を名乗る CCS で期待 epoch が進むと、正規の Finished を拒否し続けるためです。
- **DTLS 1.3 エンジンの検証処理は変えない**: CV と Finished は検証済みです。dual-stack で 1.2 にフォールバックした経路には、今回の 1.2 の検証が適用されます。

## レビュアーが確認すべき点・リスク

### 判断が必要な点

1. **チケット要件の変更**: レビュー対応の中で、P0-4 は「CCS 前の Finished を拒否」に CCS 到着までの保留を加えた内容に、P1-7 は「破棄」から「保留して認証後に配送」に変わりました。P1-8、追加要件 9（ユーザーの依頼）、追加要件 10（打開策の検討を受けた追加）、§5、完了条件も更新されています。意図どおりか確認してください: [docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:58](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:58)、[docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:84](review-file:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:84)
2. **レビューの経路**: `3f7e41ecc` は `gpt-6.2-sol` が非承認にしました。修正後の `e42676b0f` は `gpt-6-luna` が承認しましたが、その後の sol のレビューが 2 件（`renegotiation()` 後のデータ残留、分割 Finished が CCS に先着すると再送が必要になること）を指摘して非承認にしています。この間の sol の 1 回は、プロバイダー側の安全フィルタによるエラーで判定がありません。修正版の `7aec81548` は luna が 2 回承認し、`3d9b2b691` の時点で opus も承認しました。opus のレビューは、節 7 の対象を含む主要ファイルを読んでいます。
3. **偽の平文 SKE / CV の注入**: 5-tuple を知る攻撃者が、偽の平文 SKE や CV を正規のものより先に届けると、接続は失敗します。cache が同じ種別の先着を残し、検証失敗は接続全体の失敗になるためです。最後のレビューは、メッセージが平文である以上は避けられず、今回の変更で悪化していないと判断しました。チケット §4 の DoS の観点で許容できるか確認してください。この解説の作成では再現していません。
4. **dual-stack の client と werift の 1.2 server（RSA 証明書）**: 最後のレビューは、この組み合わせが `develop` の時点から `invalid signatureHash`（[packages/dtls/src/flight/server/commitClientHello.ts:88](review-file:packages/dtls/src/flight/server/commitClientHello.ts:88)）で失敗し、今回の退行ではないと報告しています。完了条件には「ECDSA / RSA と EMS の両方の経路、dual-stack フォールバックで接続できる」とあるため、この組み合わせを範囲に含めるか確認してください。この解説の作成では再現していません。

### 互換性と公開面

- 署名や Finished が不正なピアは接続できません。changelog では Breaking change です。
- `certificateRequest: true` の server は、`verifyRemoteCertificate` が未設定でも、空の client Certificate を `handshake_failure` で拒否します。`develop` では届かない CV を待ち続けていました。client 証明書を任意にする設定はありません。
- `certificateRequest` が false の server は、要求していない client Certificate を `unexpected_message` で拒否します。以前は許容していました。
- 公開 API の追加は、意図したものが `PeerConfig.dtls` の 2 項目です。生成ドキュメントには、`CipherContext.remoteVerifyData()`、`DtlsSocket` の protected メソッド（`clearLegacy12EarlyAppData`、`failLegacy12HandshakeVerification`、`flushLegacy12EarlyAppData`）、static 定数 `MaxHeldFinishedLength` / `MaxHeldFinishedFragments` も現れます。内部用なら `@internal` にするか検討してください。定数については最後のレビューも同じ提案をしています（[doc/classes/DtlsSocket.md:188](review-file:doc/classes/DtlsSocket.md:188)）。
- README が挙げる署名方式は SHA-256 の方式だけです（[packages/dtls/README.md:170](review-file:packages/dtls/README.md:170)）。検証器には SHA-384 / SHA-512 の定義もあり、ClientHello や CertificateRequest で提示した場合に限って受け付けます（[packages/dtls/src/cipher/signature12.ts:37](review-file:packages/dtls/src/cipher/signature12.ts:37)）。最後のレビューは、この関係が分かる書き方への修正を提案しています。
- `DtlsContext` は `socket.dtls` から参照できます。`lastMessage` の型は `FlightDatagram[]` になり、`recordSequenceNumber` は現在の epoch を指す accessor になりました（[packages/dtls/src/context/dtls.ts:24](review-file:packages/dtls/src/context/dtls.ts:24)）。内部状態を直接読むコードには影響します。
- `HandshakeVerificationError` は `src/index.ts` から export していません。利用者が受け取るのは `DtlsAlertError` で、原因は `reason` に入ります。

### タイミングと堅牢性

- 認証前の app data は、保留から 2 秒を超えると、接続に成功しても配送されません。Flight の再送で Server Finished の到着が遅れる経路では、上位に再送のない DTLS 単体の利用者はデータを失います。上限を超えた分も破棄します。
- 全フライトの送信経路が変わっています（Flight1、3、4、5、6）。再送のバイト一致を前提にしていた既存テスト 3 件は、「レコード内容は同じで番号だけが新しい」ことを確認する形に変わりました。
- werift の DTLS 1.2 受信側には、今回も anti-replay window がありません。
- `clearEarlyDataBuffer()` は 1.2 の保留データと保留 Finished も消します。WebRTC 層の呼び出し元は [packages/webrtc/src/transport/dtls.ts:635](review-file:packages/webrtc/src/transport/dtls.ts:635) を含む 3 か所です。

## テストの構成

| 対象 | テスト |
|---|---|
| 署名・Finished の純関数と transcript | [packages/dtls/tests/cipher/signature12.test.ts:76](review-file:packages/dtls/tests/cipher/signature12.test.ts:76) |
| SKE / CV の改ざん、空の Certificate、壊れた SKE | [packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:36](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:36) |
| Finished、CCS、保留データ | [packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:104](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:104) |
| 分割 Finished の先着、`renegotiation()` | [packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:264](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:264) |
| 互換性、順序逆転、分割される大きな証明書 | [packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:44](review-file:packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:44) |
| RX 世代の境界 | [packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:97](review-file:packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:97) |
| record sequence number の一意性、replay window | [packages/dtls/tests/e2e/self12_record_sequence.test.ts:44](review-file:packages/dtls/tests/e2e/self12_record_sequence.test.ts:44) |
| OpenSSL 相手の欠落・順序逆転・大きな証明書 | [packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:99](review-file:packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:99) |
| `PeerConfig.dtls` の保留上限 | [packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts:32](review-file:packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts:32) |

## 検証結果

### この解説の更新時（HEAD `3d9b2b691`、Node.js 24.22.3、OpenSSL 3.0.13）

| 実行内容 | 結果 |
|---|---|
| `packages/dtls`: `npx vitest run signature12 self12_peer_auth self12_record_sequence self12_openssl_record_recovery self12_flight6_dup_cke self12_post_hs self12_dup_flight4 self12_flight4_preconnect self12_ch2_retransmit self12_flight_tx` | 14 ファイル、101 件がすべて成功 |
| `packages/webrtc`: `npx vitest run dtlsEarlyAppDataLimits` | 11 件がすべて成功 |
| `git diff develop...HEAD --check`（`reviews/` を除く） | 指摘なし |

以下は記録からの引用で、今回は再実行していません。

### チケットの CI 履歴（`7aec81548`、2026-11-27 07:56 UTC）

`npm run ci` は成功しました。ログでは、webrtc のテストが 150 ファイル・3,439 件成功（5 ファイル・194 件は skip）、Chrome E2E が 77 件成功、DTLS E2E が 31 件成功です。

### 最後のレビュー（`3d9b2b691`、`claude` opus）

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

- Firefox（NSS）E2E の実行記録はありません。最後のレビューは相互接続の失敗リスクを低いと判断していますが、実測はしておらず、リリース前の確認を推奨しています。ルートの `AGENTS.md` では、Firefox E2E は `cd e2e && npm run firefox:record` で実行し、記録を変更と一緒にコミットします。
- 欠落や順序逆転の障害テストは、werift の client / server の両方を OpenSSL 相手に実行しています。BoringSSL 相手の DTLS 1.2 の障害テストは実行記録がありません（`test:boringssl` は DTLS 1.3 が対象です）。
- Pion との相互接続と `pbt:deep` は未実施です。
