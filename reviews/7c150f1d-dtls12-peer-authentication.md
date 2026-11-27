---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説"
  dock: right
  baseCommit: 06dbd3161fe8edd625a17a4c111dece8702ffff8
---
# DTLS 1.2 ピア認証の欠落修正：レビュアー向け解説

## 概要

DTLS 1.2 の client / server は、ServerKeyExchange（SKE）署名、CertificateVerify（CV）署名、双方向の Finished を検証し、すべて通るまで `connected` / `onConnect` にならないようになりました。修正前は、正規ピアの証明書を中継するだけの中間者が、SDP fingerprint の照合を通過できました（GHSA-wf92-463g-mfw2、CWE-347）。検証を無効にするオプションはなく、不正なピアとの接続は fatal alert で失敗します。

先に判断してほしい点が 2 つあります（詳細は「レビュアーが確認すべき点・リスク」）。

- 認証前の application data は、チケット P1-7 の「破棄」ではなく、**上限付きで保留して認証後に配送**します。
- チケット §4 は、偽の先着メッセージのせいで正規の後着が捨てられないことの確認を求めています。偽の **Finished** は対策済みですが、偽の平文 Flight4 が先着するとハンドシェイクは失敗する、と実装時に報告されています。

対象は `develop`（`73e59216d`）と HEAD `06dbd3161` の差分です。最終承認時の `28559cc89` との違いは、チケットファイルのタイトル 1 行だけです。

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
<text x="482" y="427" font-size="11" text-anchor="middle" font-weight="normal" fill="var(--review-fg)">onConnect 後に配送</text>
</svg>

図の上から、client による SKE の検証、server による CV と Client Finished の検証、client による Server Finished の検証、認証前データの扱いです。赤が修正前の欠落、緑が修正後の確認箇所で、括弧内のメッセージは条件付きです。

- 検証の呼び出し元: [src/client.ts:1424](review-diff:packages/dtls/src/client.ts:commit:af5b467bf:1424)、[src/client.ts:1442](review-diff:packages/dtls/src/client.ts:commit:af5b467bf:1442)、[src/server.ts:538](review-diff:packages/dtls/src/server.ts:commit:af5b467bf:538)
- 保留データの扱い: [src/socket.ts:845](review-diff:packages/dtls/src/socket.ts:commit:28559cc89:845)

| 欠陥 | 修正前 | 修正後 |
|---|---|---|
| A: SKE | 署名未検証 | Flight5 の送信前に証明書の鍵で検証 |
| B: CV | 証明書の有無のみ確認 | 署名を検証。client 証明書があれば CV 必須 |
| C / D: Finished | 比較なし | `timingSafeEqual` で双方向に比較 |
| E: app data | `connected` 前に `onData` へ配送 | 保留し、認証後に配送。失敗時は破棄 |

## 主要変更

diff リンクは、その変更が入ったコミットを開きます。本体は `af5b467bf`、CCS と先行データの最終形は `28559cc89` です。`socket.ts` は `e273a61ca` を挟んで 3 段階で変わっています。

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

- [src/flight/client/flight5.ts:143](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:af5b467bf:143): ServerHello から ServerHelloDone まで欠番なく届くのを待ちます。
- [src/flight/client/flight5.ts:159](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:af5b467bf:159): メッセージの並びと SKE 署名を検証します。提示した署名方式は、実際に送った ClientHello から読みます（[src/flight/client/flight5.ts:121](review-file:packages/dtls/src/flight/client/flight5.ts:121)）。
- [src/flight/client/flight5.ts:236](review-diff:packages/dtls/src/flight/client/flight5.ts:commit:af5b467bf:236): Server Finished を検証します。

### 4. server（Flight6）

- [src/flight/server/flight6.ts:139](review-diff:packages/dtls/src/flight/server/flight6.ts:commit:af5b467bf:139): 期待する並び、CV 署名、Client Finished を Flight6 の送信前に検証します。メッセージ種別ごとの旧 `handlers` はなくなりました。
- [src/server.ts:498](review-diff:packages/dtls/src/server.ts:commit:af5b467bf:498): 接続後の Flight6 再送は、再送された Finished が検証済みの本文と一致する場合に限ります。

### 5. レコード受信と失敗処理（socket.ts）

**Finished が接続完了に至るまで**

<div style="display:flex;flex-wrap:wrap;gap:12px;color:var(--review-fg);font-family:var(--review-font)">
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px 12px"><strong>Before</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">epoch 0 でも処理されうる</span> → <span style="display:inline-block;border:2px solid var(--review-danger);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">内容を比較せず先へ進む</span></div><div style="color:var(--review-muted)">CCS の受信状態は記録しない</div></div>
<div style="flex:1;min-width:260px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px 12px"><strong>After</strong><div style="margin:6px 0"><span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">Finished を受信</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">CCS の epoch と一致？</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">cache に格納</span> → <span style="display:inline-block;border:2px solid var(--review-success);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">verify_data を比較</span> → <span style="display:inline-block;border:2px solid var(--review-border);border-radius:6px;padding:3px 8px;margin:2px;font-family:var(--review-mono);font-size:12px">connected</span></div><div style="color:var(--review-muted)">一致しなければ cache に入れず破棄。比較に失敗したら fatal alert</div></div>
</div>

- [src/socket.ts:1117](review-diff:packages/dtls/src/socket.ts:commit:28559cc89:1117): ChangeCipherSpec（CCS）は、本文が `01`、record epoch が 0、自分の flight の送信後、接続前のものだけを記録します。
- [src/socket.ts:1152](review-file:packages/dtls/src/socket.ts:1152): Finished は、相手の CCS で始まった epoch のレコードだけを受理します。それ以外は reassembler と transcript cache に入る前に捨てるため、偽 Finished が正規の Finished を隠しません（[src/socket.ts:762](review-file:packages/dtls/src/socket.ts:762)）。
- [src/socket.ts:1162](review-diff:packages/dtls/src/socket.ts:commit:28559cc89:1162): 認証前の epoch 1 の app data を、`maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` の範囲で保留します。[src/socket.ts:1195](review-file:packages/dtls/src/socket.ts:1195) が `onConnect` の後に到着順で配送します。
- [src/socket.ts:1211](review-file:packages/dtls/src/socket.ts:1211): 検証失敗の出口です。保留データを破棄し、fatal alert を送り、flight の再送タイマーを止めます。`onError` には local の `DtlsAlertError` が届きます。

| 失敗の内容 | 主な alert |
|---|---|
| 署名不正、Finished 不一致 | `decrypt_error` |
| 未提示の署名方式、方式と鍵種別の不一致 | `illegal_parameter` |
| 証明書の鍵が cipher suite に合わない | `unsupported_certificate` |
| client 証明書があるのに CV がない | `handshake_failure` |
| その他の欠落・順序違反 | `unexpected_message` など |

証明書や本文を解析できない場合は、`bad_certificate` や `decode_error` を使います。

## 判断理由

- **報告者のパッチは取り込まない**: ECDSA P-256 専用で RSA を拒否するため、互換性を保てません。
- **RSA-PSS も検証する**: dual-stack の ClientHello は `rsa_pss_rsae_sha256` も提示します。最初の実装では、これで SKE に署名する OpenSSL の 1.2 server と接続できませんでした。
- **検証を cache の内容全体に依存させない**: 再送、重複、順序逆転で署名対象が変わらないように、`message_seq` で範囲を決めます。
- **先行データは保留する**: レビューで方針が 2 回変わりました。初回実装は保留で、「チケットは破棄を指定している」という指摘を受けて破棄に変えました。次のレビューで「正当な先行データが失われる」と指摘され、保留に戻しています。RFC 5246 §7.4.9 では相手が自分の Finished の直後にデータを送れ、UDP ではそのデータが Finished を追い越せます。破棄すると、上位に再送がない場合はデータが失われます。
- **CCS は epoch 0 だけを認める**: 途中の実装では、epoch 5 などを名乗る CCS で期待 epoch が進み、正規の Finished を拒否し続けました。レビュー指摘を受けて修正し、回帰テストを追加しています。
- **DTLS 1.3 エンジンは変更しない**: CV と Finished は検証済みです。dual-stack で 1.2 にフォールバックした経路には、今回の検証が適用されます。

## レビュアーが確認すべき点・リスク

### 判断が必要な点

1. **P1-7 との差異**: 認証前に `onData` へ渡さないという目的は満たしますが、文言の「破棄」とは異なります。チケットファイルは更新されていません。保留を採用するなら、記述の更新を検討してください。
2. **偽の平文 Flight4 による接続失敗**: 経路上の攻撃者が偽の epoch 0 の Flight4 メッセージを先に届けると、接続は成立せず失敗する、と実装時に報告されています。cache は同じ種別の先着を残します。この解説の作成では再現していません。チケット §4 の DoS 観点で許容できるかを確認してください。

### 互換性と公開面

- changelog では Breaking change です。署名や Finished が不正なピアは接続できません。
- `certificateRequest` が false の server は、要求していない client Certificate を `unexpected_message` で拒否します。以前は許容していました。
- `certificateRequest` が true でも、client が空の Certificate を送り、`verifyRemoteCertificate` が未設定なら、client 認証なしで接続します。以前は無限待ちでした。verifier を設定する WebRTC では失敗します。DTLS 単体で相互認証を必須にしたい利用者には影響します（分岐は [src/server.ts:527](review-file:packages/dtls/src/server.ts:527) と [src/flight/server/flight6.ts:139](review-file:packages/dtls/src/flight/server/flight6.ts:139)）。
- 生成ドキュメントに、`CipherContext.remoteVerifyData()` と、socket の protected メソッド 3 つ（`clearLegacy12EarlyAppData`、`failLegacy12HandshakeVerification`、`flushLegacy12EarlyAppData`）が増えます。チケットは公開 API の追加を原則なしとしているため、`@internal` にするかは検討の余地があります。
- `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` が DTLS 1.2 の保留にも適用されます。上限を超えたデータは破棄します。
- `HandshakeVerificationError` は `src/index.ts` から export していません。利用者が受け取るのは `DtlsAlertError` で、原因は `reason` に入ります。

### タイミングと堅牢性

- Finished が CCS より先に届くと破棄し、再送で回復します。server の Flight6 には再送タイマーがないため、client の Flight5 再送を待つ分、接続が遅れます。
- 1.2 の保留には 1.3 のような 2 秒の期限がありません。接続か失敗まで保持しますが、件数とバイト数の上限があります（上限を無制限にした場合を除きます）。
- `flushLegacy12EarlyAppData` は接続状態を 1 件ごとに確認しますが、`isCurrentRxGeneration` は確認しません。`onData` 内で ICE restart が起きても配送を続けます。
- [src/flight/client/flight5.ts:456](review-file:packages/dtls/src/flight/client/flight5.ts:456) の SKE handler は、署名検証より前に `remoteKeyPair` を設定します。レビューでは、cache が同じ先着 SKE を使うことと、検証前に Flight5 を送らないことから、現状は安全と評価されました。検証後に鍵を設定する形への変更は任意の改善提案です。

## テストの構成

- 署名・Finished の純関数と transcript: [tests/cipher/signature12.test.ts:254](review-file:packages/dtls/tests/cipher/signature12.test.ts:254)
- SKE / CV の改ざん: [tests/e2e/self12_peer_auth_signature.test.ts:35](review-file:packages/dtls/tests/e2e/self12_peer_auth_signature.test.ts:35)
- Finished、CCS、先行データ: [tests/e2e/self12_peer_auth_finished.test.ts:103](review-file:packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts:103)
- 正常系の互換性、順序逆転、再分割、dual-stack: [tests/e2e/self12_peer_auth_compat.test.ts:41](review-file:packages/dtls/tests/e2e/self12_peer_auth_compat.test.ts:41)
- 中間者の改ざん helper: [tests/utils.ts:536](review-file:packages/dtls/tests/utils.ts:536)
- 既存の単体テストは、cache に ClientHello を置くように前提を変えています: [tests/e2e/self12_flight6_dup_cke.test.ts](review-diff:packages/dtls/tests/e2e/self12_flight6_dup_cke.test.ts:commit:af5b467bf)

## 検証結果

### この解説の作成時（HEAD `06dbd3161`）

`packages/dtls` で、`signature12.test.ts`、`self12_peer_auth_*`、`self12_flight6_dup_cke`、`self12_post_hs*` を `npx vitest run` で実行し、**6 ファイル、58 件がすべて成功**しました。以下の結果は記録からの引用で、今回は再実行していません。

### 最終レビュー（`28559cc89`）

| 検証 | 結果 |
|---|---|
| dtls の型チェックとテスト（OpenSSL interop を含む） | 成功。623 件成功、1 件 skip |
| webrtc のテスト | 3428 件成功 |
| `npm run e2e`（Chrome） | 77 件と、DTLS prod の 31 件が成功 |
| `npm run doc:check` | 成功 |
| 修正前（`develop` `73e59216d`）に新しい e2e 3 ファイルを適用 | 22 件失敗、16 件成功。修正後は全件成功 |
| `biome check src tests` | 指摘は差分外の `self12_rx_generation.test.ts` の import 順だけ |

チケットが指定する修正前の revision は `7a5227824` です。最終レビューの比較は、上記のとおり `73e59216d` に対するものです。

### 実装・修正対応時の記録

- 最後の修正後: dtls と workspace の型チェック、全 workspace の `npm run test:small`、Chrome E2E が成功しています。
- BoringSSL interop は 5 件中 5 件成功です。ただし**最後の CCS・先行データ修正より前**の実行で、その後は再実行されていません。

### 未確認

- この解説を作成した時点で、チケットの CI（`npm run ci`）は **実行中**で、最終結果は未確認です。
- Firefox E2E（`firefox:record`）、Pion との相互接続、`pbt:deep` は、最終状態で実行した記録を確認していません。
