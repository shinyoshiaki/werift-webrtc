---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説"
  dock: right
  baseCommit: caea9bfb2680e5a4576f347245806f1bd4836bd8
---
# DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説

## 概要

DTLS 1.2 の client / server は、ServerKeyExchange（SKE）署名、CertificateVerify（CV）署名、双方向の Finished を検証し、すべて通るまで `connected` / `onConnect` にならないようになりました。修正前は、正規ピアの証明書を中継するだけの中間者が、SDP fingerprint の照合を通過できました（GHSA-wf92-463g-mfw2、CWE-347）。検証を無効にするオプションはありません。

対象は `develop`（`73e59216d`）と、最終承認時の HEAD `caea9bfb2` の差分です。再レビューで指摘された 4 件は `caea9bfb2` で修正されています（「再レビューで直した 4 件」）。レビュアーに確認してほしいのは次の 3 点です。

- 同じコミットで、**チケット P1-7 と完了条件の文言**が「破棄」から「保留して認証後に配送」へ書き換えられています。
- `certificateRequest: true` の server は、空の client Certificate を拒否するようになりました。
- 偽の平文 Flight4 が先着するとハンドシェイクは失敗する、と実装時に報告されています。チケット §4 の DoS 観点で許容できるかの判断が必要です。

## 修正前と修正後の流れ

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

図の上から、client による SKE の検証、server による CV と Client Finished の検証、client による Server Finished の検証、認証前データの扱いです。赤が修正前の欠落、緑が修正後の確認箇所で、括弧内のメッセージは条件付きです。

- 検証の呼び出し元: [src/client.ts:1424](review-diff:packages/dtls/src/client.ts:commit:af5b467bf:1424)、[src/client.ts:1442](review-diff:packages/dtls/src/client.ts:commit:af5b467bf:1442)、[packages/dtls/src/server.ts:541](review-file:packages/dtls/src/server.ts:541)
- 保留データの扱い: [packages/dtls/src/socket.ts:853](review-file:packages/dtls/src/socket.ts:853)

| 欠陥 | 修正前 | 修正後 |
|---|---|---|
| A: SKE | 署名未検証 | Flight5 の送信前に証明書の鍵で検証 |
| B: CV | 証明書の有無のみ確認 | 署名を検証。client 証明書があれば CV 必須 |
| C / D: Finished | 比較なし | `timingSafeEqual` で双方向に比較 |
| E: app data | `connected` 前に `onData` へ配送 | 保留し、認証後に現行 RX 世代の分を配送。失敗時は破棄 |

## 再レビューで直した 4 件

3 回目のレビューは `ce101c2f4` をいったん非承認にし、次の 4 件を指摘しました。ここでの Before は `develop` ではなく、修正前のチケットブランチです。

**同じ入力（保留中に ICE の RX 世代が 1 から 2 へ変わり、その後に接続する）の扱い**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font);font-size:13px">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before（ce101c2f4）</strong><ol style="margin:6px 0;padding-left:20px"><li><code>holdLegacy12EarlyAppData</code>: data だけを保存</li><li style="color:var(--review-danger)"><code>clearEarlyDataBuffer()</code>: 1.3 のバッファだけを消す</li><li style="color:var(--review-danger)"><code>flushLegacy12EarlyAppData</code>: 世代を見ずに配送</li></ol><div style="color:var(--review-danger)">✗ 世代 1 のデータが世代 2 に届く</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After（caea9bfb2）</strong><ol style="margin:6px 0;padding-left:20px"><li><code>holdLegacy12EarlyAppData</code>: data と <code>rxGeneration</code> を保存</li><li style="color:var(--review-success)"><code>clearEarlyDataBuffer()</code>: 1.2 の保留も消す</li><li style="color:var(--review-success)"><code>flushLegacy12EarlyAppData</code>: 1 件ごとに <code>isCurrentRxGeneration</code></li></ol><div style="color:var(--review-success)">✓ 世代 1 のデータは配送しない</div></div>
</div>

緑が変更した段階です。1 件目の `onData` の中で世代が変わった場合も、残りは配送しません。

| 指摘 | 修正前の挙動 | 修正後と該当箇所 |
|---|---|---|
| 1 (P1): 保留データが RX 世代を越える | 上の Before | [packages/dtls/src/socket.ts:1212](review-diff:packages/dtls/src/socket.ts:commit:caea9bfb2:1212)、[packages/dtls/src/socket.ts:264](review-diff:packages/dtls/src/socket.ts:commit:caea9bfb2:264) |
| 2 (P1): 古い世代の Finished 処理 | 受信待ちから復帰した処理が、検証や fatal alert に進みうる | 復帰直後に `isActive()` を確認する。[packages/dtls/src/server.ts:522](review-diff:packages/dtls/src/server.ts:commit:caea9bfb2:522) |
| 3 (P1): 空の client Certificate | `certificateRequest: true` でも、verifier がなければ接続する | `handshake_failure`。Certificate と CV は常に必須。[packages/dtls/src/flight/server/flight6.ts:168](review-diff:packages/dtls/src/flight/server/flight6.ts:commit:caea9bfb2:168) |
| 4 (P2): 壊れた SKE | 受信時のデコード例外が汎用エラー処理に落ち、対応する alert にならない | 検証時に 1 回だけデコードし、長さも確認して `decode_error`。[packages/dtls/src/flight/client/flight5.ts:209](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:caea9bfb2:209) |

4 の修正に合わせて、SKE の受信 handler は削除されました。server の ECDHE 公開鍵は、署名検証が通ってから採用します。対応していない曲線は `illegal_parameter` です（[packages/dtls/src/flight/client/flight5.ts:235](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:caea9bfb2:235)）。

## 主要変更

diff リンクは指定コミットの差分を開きます。行番号はそのコミット時点のものです。本体は `af5b467bf`、その後の修正は `28559cc89` と `caea9bfb2` に入っています。現在のコードは file リンクで開いてください。

### 1. 検証用の純関数

[src/cipher/signature12.ts:89](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:89) が共通の署名検証です。「自分が提示した方式か」「証明書の鍵種別と合うか」「署名が正しいか」の順に確認します。失敗は alert を持つ `HandshakeVerificationError` になります。

- SKE: [src/cipher/signature12.ts:186](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:186)。cipher suite と鍵種別も照合します。署名対象の ECDHE パラメータは、再エンコードせず受信バイトから切り出します（[src/cipher/signature12.ts:158](review-file:packages/dtls/src/cipher/signature12.ts:158)）。
- CV: [src/cipher/signature12.ts:229](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:229)
- Finished: [src/cipher/signature12.ts:252](review-diff:packages/dtls/src/cipher/signature12.ts:commit:af5b467bf:252)。長さを確認してから定数時間で比較します。相手ロールの期待値は [src/context/cipher.ts:155](review-file:packages/dtls/src/context/cipher.ts:155) で計算します。

### 2. transcript を message_seq で切り出す

[src/context/dtls.ts:153](review-diff:packages/dtls/src/context/dtls.ts:commit:af5b467bf:153) は「flight 順、同じ flight 内は `message_seq` 順」で範囲を切ります。CV、Finished、extended master secret（EMS）がこれを使います。欠番の有無は [src/context/dtls.ts:185](review-file:packages/dtls/src/context/dtls.ts:185) で判定します。

**同じ入力（CV が CKE より先に届く）に対する EMS の hash 範囲**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CH</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Cert</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CV（先着）</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CKE</span></div><div style="color:var(--review-muted)">CKE の処理時点で cache にある全メッセージを hash する。CV が混ざり、EMS で接続できない</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CH</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Cert</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CKE</span> <span style="color:var(--review-muted)">｜ CV は範囲外</span></div><div style="color:var(--review-muted)">message_seq が CKE 以下の範囲だけを session_hash にする</div></div>
</div>

修正前は、CV が CKE より先に届くと EMS の session hash に CV が混ざり、接続できませんでした。現在は [src/flight/server/flight6.ts:99](review-diff:packages/dtls/src/flight/server/flight6.ts:commit:af5b467bf:99) が、CKE までのメッセージがそろった時点で鍵を導出します。

### 3. client（Flight5）

- [packages/dtls/src/flight/client/flight5.ts:144](review-file:packages/dtls/src/flight/client/flight5.ts:144): ServerHello から ServerHelloDone まで欠番なく届いたかを判定します。
- [packages/dtls/src/flight/client/flight5.ts:160](review-file:packages/dtls/src/flight/client/flight5.ts:160): メッセージの並びと SKE 署名を検証し、成功後に鍵を採用します。提示した署名方式は、実際に送った ClientHello から読みます（[packages/dtls/src/flight/client/flight5.ts:122](review-file:packages/dtls/src/flight/client/flight5.ts:122)）。
- [packages/dtls/src/flight/client/flight5.ts:259](review-file:packages/dtls/src/flight/client/flight5.ts:259): Server Finished を検証します。

### 4. server（Flight6）

- [packages/dtls/src/flight/server/flight6.ts:139](review-file:packages/dtls/src/flight/server/flight6.ts:139): 期待する並び、CV 署名、Client Finished を Flight6 の送信前に検証します。メッセージ種別ごとの旧 `handlers` はなくなりました。
- [packages/dtls/src/server.ts:491](review-file:packages/dtls/src/server.ts:491): 接続後の Flight6 再送は、再送された Finished が検証済みの本文と一致する場合に限ります。

### 5. レコード受信と失敗処理（socket.ts）

**Finished が接続完了に至るまで**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">epoch 0 でも処理されうる</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">内容を比較せず先へ進む</span></div><div style="color:var(--review-muted)">CCS の受信状態は記録しない</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CCS の epoch と一致？</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">cache に格納</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">verify_data を比較</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">connected</span></div><div style="color:var(--review-muted)">一致しなければ cache に入れず破棄。比較に失敗したら fatal alert</div></div>
</div>

- [packages/dtls/src/socket.ts:1127](review-file:packages/dtls/src/socket.ts:1127): ChangeCipherSpec（CCS）は、本文が `01`、record epoch が 0、自分の flight の送信後、接続前のものだけを記録します。
- [packages/dtls/src/socket.ts:1162](review-file:packages/dtls/src/socket.ts:1162): Finished は、相手の CCS で始まった epoch のレコードだけを受理します。それ以外は reassembler と transcript cache に入る前に捨てるため、偽 Finished が正規の Finished を隠しません（[packages/dtls/src/socket.ts:770](review-file:packages/dtls/src/socket.ts:770)）。
- [packages/dtls/src/socket.ts:1172](review-diff:packages/dtls/src/socket.ts:commit:caea9bfb2:1172): 認証前の epoch 1 の app data を、`maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` の範囲で保留します。[packages/dtls/src/socket.ts:1212](review-file:packages/dtls/src/socket.ts:1212) が `onConnect` の後、現行 RX 世代の分を到着順で配送します。
- [packages/dtls/src/socket.ts:1235](review-file:packages/dtls/src/socket.ts:1235): 検証失敗の出口です。保留データを破棄し、fatal alert を送り、flight の再送タイマーを止めます。`onError` には local の `DtlsAlertError` が届きます。

| 失敗の内容 | 主な alert |
|---|---|
| 署名不正、Finished 不一致 | `decrypt_error` |
| 未提示の署名方式、方式と鍵種別の不一致 | `illegal_parameter` |
| 証明書の鍵が cipher suite に合わない | `unsupported_certificate` |
| 要求した client Certificate が空、または CV がない | `handshake_failure` |
| その他の欠落・順序違反 | `unexpected_message` など |

証明書や本文を解析できない場合は、`bad_certificate` や `decode_error` を使います。

## 判断理由

- **報告者のパッチは取り込まない**: ECDSA P-256 専用で RSA を拒否するため、互換性を保てません。
- **RSA-PSS も検証する**: dual-stack の ClientHello は `rsa_pss_rsae_sha256` も提示します。最初の実装では、これで SKE に署名する OpenSSL の 1.2 server と接続できませんでした。
- **検証を cache の内容全体に依存させない**: 再送、重複、順序逆転で署名対象が変わらないように、`message_seq` で範囲を決めます。
- **先行データは保留する**: レビューで方針が 2 回変わりました。初回実装は保留で、「チケットは破棄を指定している」という指摘を受けて破棄に変えました。次のレビューで「正当な先行データが失われる」と指摘され、保留に戻しています。3 回目のレビューを受けて RX 世代の境界を追加し、チケットの文言も保留方針に合わせました。RFC 5246 §7.4.9 では相手が自分の Finished の直後にデータを送れ、UDP ではそのデータが Finished を追い越せます。破棄すると、上位に再送がない場合はデータが失われます。
- **空の client Certificate は拒否する**: RFC 5246 §7.4.6 では、継続するか拒否するかを server が決めます。werift は、要求した以上は認証を必須にします。空の証明書を許すには設定の契約を別に合意する必要がある、というレビュー指摘があり、チケット §2 P0-4 に合わせました。
- **CCS は epoch 0 だけを認める**: 途中の実装では、epoch 5 などを名乗る CCS で期待 epoch が進み、正規の Finished を拒否し続けました。レビュー指摘を受けて修正し、回帰テストを追加しています。
- **DTLS 1.3 エンジンは変更しない**: CV と Finished は検証済みです。dual-stack で 1.2 にフォールバックした経路には、今回の検証が適用されます。

## レビュアーが確認すべき点・リスク

### 判断が必要な点

1. **チケット文言の変更**: レビュー修正の担当エージェントが、P1-7 と完了条件を「破棄」から「保留して認証後に配送、失敗・世代切替で破棄」へ書き換え、この文言でよいか確認を求めています。要件の変更なので、差分を確認してください: [docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:70](review-diff:docs/tickets/TICKET-ticket-7c150f1d-808d-45ee-bddf-2fd1470a136a.md:commit:caea9bfb2:70)
2. **偽の平文 Flight4 による接続失敗**: 経路上の攻撃者が偽の epoch 0 の Flight4 メッセージを先に届けると、接続は成立せず失敗する、と実装時に報告されています。cache は同じ種別の先着を残します。この解説の作成では再現していません。

### 互換性と公開面

- changelog では Breaking change です。署名や Finished が不正なピアは接続できません。
- `certificateRequest: true` の server は、`verifyRemoteCertificate` が未設定でも、空の client Certificate を `handshake_failure` で拒否します。`develop` では、届かない CV を待ち続けていました。client 証明書を任意にする設定はありません。
- `certificateRequest` が false の server は、要求していない client Certificate を `unexpected_message` で拒否します。以前は許容していました。
- 生成ドキュメントに、`CipherContext.remoteVerifyData()` と、socket の protected メソッド 3 つ（`clearLegacy12EarlyAppData`、`failLegacy12HandshakeVerification`、`flushLegacy12EarlyAppData`）が増えます。チケットは公開 API の追加を原則なしとしているため、`@internal` にするかは検討の余地があります。
- `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`（既定 256 件、256 KiB）が DTLS 1.2 の保留にも適用されます。上限を超えたデータは破棄します。`caea9bfb2` の `packages/webrtc/src` はこの 2 つを指定していないため、WebRTC では既定値になります。承認とほぼ同時に、`RTCPeerConnection` のコンストラクタで設定可能にする依頼がレビューチャットに投稿されています。解説の作成中に、worktree にはこの対応とみられる未コミットの変更（`packages/dtls/src/internal.ts` と `packages/webrtc/src`）が現れました。**承認と、この解説の対象には含まれません**。file リンクの先には、この変更が混ざることがあります。
- `HandshakeVerificationError` は `src/index.ts` から export していません。利用者が受け取るのは `DtlsAlertError` で、原因は `reason` に入ります。

### タイミングと堅牢性

- Finished が CCS より先に届くと破棄し、再送で回復します。server の Flight6 には再送タイマーがないため、client の Flight5 再送を待つ分、接続が遅れます。
- 1.2 の保留には 1.3 のような 2 秒の期限がありません。接続、失敗、`clearEarlyDataBuffer()` のいずれかまで保持します。件数とバイト数の上限はあります（上限を無制限にした場合を除きます）。
- `clearEarlyDataBuffer()` は WebRTC 層の 3 か所から呼ばれ、今回から 1.2 の保留も消します。呼び出し元は [packages/webrtc/src/transport/dtls.ts](review-file:packages/webrtc/src/transport/dtls.ts) で確認できます（`caea9bfb2` では 631、648、679 行目）。

### 相互運用性の未確認範囲

最終承認レビューは、OpenSSL 以外の実装との相互接続、別実装との相互クライアント認証、別実装が RSA-PSS を選ぶ経路を未確認としています。判定は承認で、これらのテスト追加は将来の改善案です。

## テストの構成

- 署名・Finished の純関数と transcript: [tests/cipher/signature12.test.ts:254](review-file:packages/dtls/tests/cipher/signature12.test.ts:254)
- SKE / CV の改ざん: [tests/e2e/self12_peer_auth_signature.test.ts:35](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:35)
- Finished、CCS、先行データ: [tests/e2e/self12_peer_auth_finished.test.ts:103](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:103)
- 正常系の互換性、順序逆転、再分割、dual-stack: [tests/e2e/self12_peer_auth_compat.test.ts:41](review-file:packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:41)
- RX 世代の境界: [packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:64](review-file:packages/dtls/tests/e2e/self12_peer_auth_generation.test.ts:64)
- 空の client Certificate と壊れた SKE: [packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:290](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:290)、[packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:323](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:323)
- 中間者の改ざん helper: [tests/utils.ts:536](review-file:packages/dtls/tests/utils.ts:536)
- 既存の単体テストは、cache に ClientHello を置くように前提を変えています: [tests/e2e/self12_flight6_dup_cke.test.ts](review-diff:packages/dtls/tests/e2e/self12_flight6_dup_cke.test.ts:commit:af5b467bf)
- SKE の鍵を検証後に採用する変更に合わせ、再送に関する既存テスト 2 本の前提を更新しています: [packages/dtls/tests/e2e/self12_flight4_preconnect_no_rehandle.test.ts](review-diff:packages/dtls/tests/e2e/self12_flight4_preconnect_no_rehandle.test.ts:commit:caea9bfb2)、[packages/dtls/tests/e2e/self12_dup_flight4_no_key_regen.test.ts](review-diff:packages/dtls/tests/e2e/self12_dup_flight4_no_key_regen.test.ts:commit:caea9bfb2)

## 検証結果

### この解説の作成時（HEAD `caea9bfb2`）

`packages/dtls` で次を実行し、**10 ファイル、79 件がすべて成功**しました。

`npx vitest run signature12 self12_peer_auth self12_flight6_dup_cke self12_post_hs self12_dup_flight4 self12_flight4_preconnect`

以下は記録からの引用で、今回は再実行していません。

### 最終レビュー（`caea9bfb2`、2 件の記録）

| 検証 | 結果 |
|---|---|
| dtls の型チェックと全テスト | 121 ファイル。631 件成功、1 件 skip |
| 認証関連テスト / 再送の回帰テスト | 60 件 / 7 件が成功 |
| OpenSSL interop | 3 件成功 |
| `npm run doc:check` | 終了コード 0（既存の警告 42 件） |

### レビュー修正の担当エージェントの報告（共有キューで実行）

| 検証 | 結果 |
|---|---|
| dtls と workspace の型チェック | 成功 |
| 全 workspace の `npm run test:small` | 成功（dtls は 631 件成功） |
| `npm run e2e`（Chrome） | 77 件と、DTLS prod の 31 件が成功 |
| BoringSSL interop（DTLS 1.3） | 5 件中 5 件成功 |
| 追加した 8 テストを修正前（`ce101c2f4`）で実行 | すべて失敗。修正後は成功 |

型チェック、Chrome E2E、BoringSSL は、最後に既存テスト 2 本を更新する前の実行です。報告では、その後のソース変更はなく、`test:small` は更新後に再実行して成功しています。

### 修正前コードに対する回帰テスト

- 実装時: `develop` @ `7a5227824`（チケットが指定する revision）で、改ざん系 20 件と server 側の epoch 0 Finished の 1 件が失敗し、修正後は成功した、という報告です。
- 2 回目のレビュー: `develop` @ `73e59216d` に、当時の新しい e2e 3 ファイルを適用し、22 件失敗、16 件成功でした。

### 未確認

- チケットに記録されている `npm run ci` の成功は **`06dbd3161` に対するもの**です。解説の作成中に確認した履歴には、`caea9bfb2` の CI 結果がありませんでした。`06dbd3161` より後に `src` が変わっているため、この成功は最終コードの確認にはなりません。
- Firefox E2E は、レビュー修正の担当エージェントが未実行と報告しています。Pion との相互接続と `pbt:deep` は、最終状態で実行した記録を確認していません。
