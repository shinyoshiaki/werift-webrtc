---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが発行した Cookie で、DTLS 1.2 サーバーが再送にも耐えて接続できるようにした"
  dock: right
  baseCommit: "50791269e8963eb54e3bc3477dba1b99dad2c679"
  lineBase:
    ".": "94b3d40230ded081ef9382ddad3d3a2c24c70399"
    "packages/dtls/README.md": "working@94b3d40230ded081ef9382ddad3d3a2c24c70399"
    "packages/dtls/src/server.ts": "working@94b3d40230ded081ef9382ddad3d3a2c24c70399"
    "packages/dtls/src/socket.ts": "working@94b3d40230ded081ef9382ddad3d3a2c24c70399"
    "packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts": "working@94b3d40230ded081ef9382ddad3d3a2c24c70399"
---
# 外部リスナーが発行した Cookie で、DTLS 1.2 サーバーが再送にも耐えて接続できるようにした

`DtlsServer` に `verifyHelloVerifyCookie(cookie, context)` を渡すと、HelloVerifyRequest（HVR、送信元が本物かを確かめる往復）をアプリ側の外部リスナーに任せられます。サーバーは HVR を一切送らず、アプリの検証器が同期で `true` を返した ClientHello だけで接続を進めます。

元になった #937 は「Cookie の検証関数を差し替えるだけ」で、Flight4（ServerHello〜ServerHelloDone のまとまり）が 1 回失われるだけで接続できなくなっていました。この変更では、一度受け入れた ClientHello の再送には検証器を呼ばず、キャッシュ済みの Flight4 を返します。オプションを指定しない既定の動作は変わりません。

## 同じパケット損失で、修正前は止まり、修正後は完了する


<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font)">
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;padding:6px;background:var(--review-bg)">
<svg viewBox="0 0 410 400" width="100%" role="img" aria-label="Before（#937：検証関数だけ差し替え）"><defs><marker id="rdb-m" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-muted)"/></marker><marker id="rdb-bad" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-danger)"/></marker><marker id="rdb-ok" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-success)"/></marker></defs>
<text x="8" y="16" font-size="13" font-weight="bold" fill="var(--review-danger)">Before（#937：検証関数だけ差し替え）</text><text x="45" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">Client</text><line x1="45" y1="46" x2="45" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/><text x="160" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">外部リスナー</text><line x1="160" y1="46" x2="160" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/><text x="280" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">DtlsServer</text><line x1="280" y1="46" x2="280" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/>
<line x1="45" y1="70" x2="156" y2="70" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rdb-m)"/><text x="102.5" y="66" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">① CH1（Cookie なし）</text>
<line x1="160" y1="95" x2="49" y2="95" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rdb-m)"/><text x="102.5" y="91" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">② HVR（Cookie A）</text>
<line x1="45" y1="125" x2="276" y2="125" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rdb-m)"/><text x="162.5" y="121" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">③ CH2（Cookie A）をリスナーが転送</text>
<rect x="200" y="138" width="200" height="18" rx="4" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1"/><text x="300" y="151" font-size="10" fill="var(--review-fg)" text-anchor="middle">verify(A) → true → commit</text>
<line x1="280" y1="178" x2="150.75" y2="178" stroke="var(--review-muted)" stroke-width="1.4"/><text x="147.75" y="182" font-size="13" fill="var(--review-danger)" text-anchor="middle">✕</text><text x="215.375" y="174" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">④ Flight4</text>
<line x1="45" y1="205" x2="276" y2="205" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rdb-m)"/><text x="162.5" y="201" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">⑤ CH2（Cookie A）を再送</text>
<rect x="200" y="218" width="200" height="18" rx="4" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="1.6"/><text x="300" y="231" font-size="10" fill="var(--review-danger)" text-anchor="middle">verify(A) をもう一度呼ぶ → false</text>
<text x="300" y="250" font-size="9.5" fill="var(--review-danger)" text-anchor="middle">単回使用の検証器は 2 回目を拒否</text>
<line x1="280" y1="272" x2="49" y2="272" stroke="var(--review-danger)" stroke-width="1.4" marker-end="url(#rdb-bad)"/><text x="162.5" y="268" font-size="10.5" fill="var(--review-danger)" text-anchor="middle">⑥ HVR（内部 cookieSecret の Cookie I）</text>
<line x1="45" y1="298" x2="276" y2="298" stroke="var(--review-danger)" stroke-width="1.4" marker-end="url(#rdb-bad)"/><text x="162.5" y="294" font-size="10.5" fill="var(--review-danger)" text-anchor="middle">⑦ CH（Cookie I）</text>
<rect x="200" y="310" width="200" height="18" rx="4" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="1.6"/><text x="300" y="323" font-size="10" fill="var(--review-danger)" text-anchor="middle">verify(I) → false（知らない Cookie）</text>
<line x1="280" y1="348" x2="49" y2="348" stroke="var(--review-danger)" stroke-width="1.4" marker-end="url(#rdb-bad)"/><text x="162.5" y="344" font-size="10.5" fill="var(--review-danger)" text-anchor="middle">⑧ HVR（Cookie I'）… ⑦⑧ を繰り返す</text>
<rect x="10" y="370" width="390" height="24" rx="5" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="205" y="387" font-size="11.5" font-weight="bold" fill="var(--review-danger)" text-anchor="middle">Flight4 が二度と届かず、接続できない</text></svg>
</div>
<div style="border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;padding:6px;background:var(--review-bg)">
<svg viewBox="0 0 410 400" width="100%" role="img" aria-label="After（本変更：外部検証モード）"><defs><marker id="rda-m" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-muted)"/></marker><marker id="rda-bad" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-danger)"/></marker><marker id="rda-ok" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="var(--review-success)"/></marker></defs>
<text x="8" y="16" font-size="13" font-weight="bold" fill="var(--review-success)">After（本変更：外部検証モード）</text><text x="45" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">Client</text><line x1="45" y1="46" x2="45" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/><text x="160" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">外部リスナー</text><line x1="160" y1="46" x2="160" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/><text x="280" y="38" font-size="11.5" font-weight="bold" fill="var(--review-fg)" text-anchor="middle">DtlsServer</text><line x1="280" y1="46" x2="280" y2="360" stroke="var(--review-border)" stroke-dasharray="3 3"/>
<line x1="45" y1="70" x2="156" y2="70" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="102.5" y="66" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">① CH1（Cookie なし）</text>
<line x1="160" y1="95" x2="49" y2="95" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="102.5" y="91" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">② HVR（Cookie A）</text>
<line x1="45" y1="125" x2="276" y2="125" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="162.5" y="121" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">③ CH2（Cookie A）をリスナーが転送</text>
<rect x="200" y="138" width="200" height="18" rx="4" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1"/><text x="300" y="151" font-size="10" fill="var(--review-fg)" text-anchor="middle">verify(A) → true → commit</text>
<line x1="280" y1="178" x2="150.75" y2="178" stroke="var(--review-muted)" stroke-width="1.4"/><text x="147.75" y="182" font-size="13" fill="var(--review-danger)" text-anchor="middle">✕</text><text x="215.375" y="174" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">④ Flight4</text>
<line x1="45" y1="205" x2="276" y2="205" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="162.5" y="201" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">⑤ CH2（Cookie A）を再送</text>
<rect x="200" y="218" width="200" height="18" rx="4" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.6"/><text x="300" y="231" font-size="10" fill="var(--review-success)" text-anchor="middle">commit 済み → 検証器を呼ばない</text>
<text x="300" y="250" font-size="9.5" fill="var(--review-success)" text-anchor="middle">peerKey・Cookie・受信バイト列が一致</text>
<line x1="280" y1="272" x2="49" y2="272" stroke="var(--review-success)" stroke-width="2" marker-end="url(#rda-ok)"/><text x="162.5" y="268" font-size="10.5" fill="var(--review-success)" text-anchor="middle">⑥ キャッシュ済み Flight4 を再送</text>
<text x="160" y="290" font-size="9.5" fill="var(--review-muted)" text-anchor="middle">serverRandom / ECDHE は作り直さない</text>
<line x1="45" y1="312" x2="276" y2="312" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="162.5" y="308" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">⑦ Flight5</text>
<line x1="280" y1="340" x2="49" y2="340" stroke="var(--review-muted)" stroke-width="1.4" marker-end="url(#rda-m)"/><text x="162.5" y="336" font-size="10.5" fill="var(--review-fg)" text-anchor="middle">⑧ Flight6</text>
<rect x="10" y="370" width="390" height="24" rx="5" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="205" y="387" font-size="11.5" font-weight="bold" fill="var(--review-success)" text-anchor="middle">ハンドシェイク完了。HVR は一度も送らない</text></svg>
</div>
</div>
<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px">
<span><span style="color:var(--review-danger)">━</span> 問題が起きる経路</span><span><span style="color:var(--review-success)">━</span> 修正で変わった経路</span><span><span style="color:var(--review-muted)">━</span> 両方で同じ処理</span><span><span style="color:var(--review-danger)">✕</span> パケット損失</span></div>

図: 左右とも、外部リスナーが Cookie A を発行し、CH2 を受け入れた直後に Flight4 が失われる、という同じ状況から始まります。分かれるのは ⑤ の CH2 再送を受けたときです。修正前は検証器をもう一度呼び、修正後は呼ばずに Flight4 を再送します。

- **修正前（#937）の問題 1：再送で検証器をもう一度呼ぶ。** 単回使用や短い期限の検証器は 2 回目を `false` にします。すると内部の `flight2` が、サーバー内部の `cookieSecret` で作った Cookie I の HVR を送ります。外部の検証器は Cookie I を知らないので拒否し続け、⑦⑧ が終わりません。
- **修正後：受け入れ済みの ClientHello と同一の再送だけに、キャッシュ済み Flight4 を返す。** 同一とは、送信元（peerKey）と受信したバイト列（Cookie を含む）がすべて一致することです。判定は [packages/dtls/src/server.ts:936](review-file:packages/dtls/src/server.ts:936) にあり、一致しない ClientHello は破棄します。Flight4 は作り直さないので、serverRandom や ECDHE の鍵は最初と同じです。
- **比較に使う値は受け入れたときに保存します。** 保存先は [packages/dtls/src/context/dtls.ts:72](review-file:packages/dtls/src/context/dtls.ts:72) の `externallyVerifiedClientHello`（`@internal`）です。保存は [packages/dtls/src/server.ts:816](review-file:packages/dtls/src/server.ts:816) で commit と同時に行います。

この分岐全体は [packages/dtls/src/server.ts:967](review-file:packages/dtls/src/server.ts:967) の `handleExternallyVerifiedClientHello` にまとまっています。ClientHello 処理からこの分岐へ入る入口は [packages/dtls/src/server.ts:1182](review-file:packages/dtls/src/server.ts:1182) です。

## どの ClientHello を受け入れ、何もしないか

外部モードの DtlsServer は、受け入れない ClientHello では **何もしません**。HVR を返さず、commit（ClientHello を接続に確定すること）も、送信元の固定（pin）も、Flight4 の送信も、close もしません。拒否したときに close しないのは、偽装した ClientHello 1 つで、正規の CH2 を待っているサーバーを壊せないようにするためです。

| 届いた ClientHello | 修正前（#937） | 修正後 |
| --- | --- | --- |
| Cookie なし | 内部 Cookie の HVR を返す（外部検証器は通らない） | 破棄する |
| 共通バージョンがない、またはパースできない（受け入れ前） | Alert を返すか、モードによってはサーバーが終了する | 破棄する（どの `peerIdentityMode` でも） |
| 検証器が `false` を返す | 内部 Cookie の HVR を返す（図の ⑦⑧ と同じループ） | 破棄する |
| 検証器が throw する | 例外が `handleHandshakes` の外へ漏れる | catch してログに残し、破棄する |
| 検証器が Promise・`1`・`"true"`、`then` を読むと throw する値などを返す | truthy なので受け入れる（誤って `async` 関数を渡すと常に通る） | 破棄する。Promise の reject は unhandled にしない |
| 検証器が同期で `true` を返す | 受け入れる | 受け入れる（commit → pin → Flight4） |
| 受け入れ後の同一 CH2 の再送 | 検証器をもう一度呼ぶ（図の左） | 検証器を呼ばず、キャッシュ済み Flight4 を再送する（図の右） |
| 受け入れ後の、Cookie・送信元・内容のどれかが違う ClientHello | 検証器の結果次第 | 検証器を呼ばずに破棄する |
| 検証器の実行中に、検証器自身が同じサーバーへ渡した ClientHello | 検証器を入れ子で呼ぶ | 破棄する。外側の ClientHello の判定は続ける |

受け入れ後と検証器の実行中の判定は、ClientHello のパースとバージョン選択より前に行います（入口は [packages/dtls/src/server.ts:1087](review-file:packages/dtls/src/server.ts:1087)、処理は [packages/dtls/src/server.ts:925](review-file:packages/dtls/src/server.ts:925) の `handleClientHelloDuringExternalHandshake`）。順番が逆だと、同じ送信元からの別の ClientHello が、DTLS 1.3 を提示してエンジンを起動したり、共通バージョンなしやパース失敗として進行中の接続を終わらせたりします。受け入れ前に DTLS 1.3 を選ぶ ClientHello は、これまでどおり DTLS 1.3 で処理します。

受け入れ前は、送信元がまだ確かめられていません。そのため `peerIdentityMode` にかかわらず、パースできない ClientHello と共通バージョンのない ClientHello（[packages/dtls/src/server.ts:1109](review-file:packages/dtls/src/server.ts:1109)）、平文の Alert（[packages/dtls/src/socket.ts:1237](review-file:packages/dtls/src/socket.ts:1237)）を無応答で破棄します。DTLS 1.2 専用サーバーの既定モードは `unpinned` なので、以前はこれらの偽装パケット 1 個で待機中のサーバーが終了していました。

戻り値の判定は [packages/dtls/src/server.ts:849](review-file:packages/dtls/src/server.ts:849) の `acceptsExternalHelloVerifyCookie` にあります。検証器には Cookie と ClientHello の**コピー**を渡します。検証器が渡された Buffer を書き換えても、サーバーの処理には影響しません。ClientHello は再シリアライズしたものではなく、受信したバイト列そのものです。リスナーが CH1 の受信バイト列で作った束縛と、同じものを比べられるようにするためです。

検証器を呼んだ後、commit する前に、次のどれも起きていないかを確かめます：サーバーの close、RX generation の切り替え、別の ClientHello の commit。この間に `await` はありません（[packages/dtls/src/server.ts:995](review-file:packages/dtls/src/server.ts:995)）。検証器の中でサーバーが閉じられても、閉じたサーバーで接続が進むことはありません。

## 使い方と、構成の誤りの検出

オプションは [packages/dtls/src/socket.ts:2730](review-file:packages/dtls/src/socket.ts:2730) の `verifyHelloVerifyCookie` です。検証器に渡す context の型 `Dtls12HelloVerifyCookieContext`（`peerKey` / `clientHello` / `remoteAddress`）は [packages/dtls/src/socket.ts:2763](review-file:packages/dtls/src/socket.ts:2763) にあり、[packages/dtls/src/index.ts](review-file:packages/dtls/src/index.ts) から export しています。

リスナーは、Cookie を送信元と ClientHello の内容に結び付けて発行します。CH1 と CH2 では Cookie と random だけが違うので、両者を同じバイト列にそろえるヘルパーを公開しました。[packages/dtls/src/handshake/extensions/cookie.ts:179](review-file:packages/dtls/src/handshake/extensions/cookie.ts:179) の `normalizeDtls12ClientHelloForCookie` で、Cookie を空に、random を 0 にした本文を返します。除く 2 項目は内部の既定の Cookie と同じで、それ以外のバイトは受信したまま残すので、ほかの部分が違う ClientHello が同じ値になることはありません。リスナーと検証器の実装例は [packages/dtls/tests/e2e/externalHvrListener.ts](review-file:packages/dtls/tests/e2e/externalHvrListener.ts) にあり、契約は [packages/dtls/README.md:217](review-file:packages/dtls/README.md:217) の節に書きました。

構成の誤りはコンストラクタで throw します（[packages/dtls/src/socket.ts:2855](review-file:packages/dtls/src/socket.ts:2855)）。対象は、関数でない値と、`protocolVersions: [V1_3]` だけでこのオプションを使う場合です。後者を黙って無視すると、外部で検証しているつもりでも何も効かないためです。DTLS 1.2 と 1.3 の両方を受ける構成では、DTLS 1.2 を選んだ ClientHello だけに適用します。リスナーが DTLS 1.3 の ClientHello に HVR を返さないようにする必要があり、これも README に書きました。`DtlsClient` は値の形を確かめるだけで、使いません。

## 変わらないもの

- **オプションなしの既定の動作。** 内部 Cookie での HVR、不正な Cookie への再チャレンジ、受け入れ後の再送への Flight4 再送は、すべて従来どおりです。共通化したのは、commit から Flight4 までの処理を [packages/dtls/src/server.ts:782](review-file:packages/dtls/src/server.ts:782) の `commitCookieClientHello` に切り出したことだけです。既定の経路からの呼び出しは [packages/dtls/src/server.ts:1273](review-file:packages/dtls/src/server.ts:1273) で、処理の順序は元のままです。
- **証明書と fingerprint の検証、DTLS 1.3、WebRTC。** このオプションはアドレス検証だけを置き換えます。`packages/webrtc` はこのオプションを渡しません。

## チケットに記載のない追加対応：ピア再起動

接続後にクライアントが再起動して新しい ClientHello を送る場合（`acceptPeerRestart`）、外部モードのままだとサーバーが内部の HVR を送ってしまい、成立しませんでした。[packages/dtls/src/server.ts:505](review-file:packages/dtls/src/server.ts:505) の `handleExternallyVerifiedPeerRestart` で、Cookie なしの再起動 ClientHello は破棄し、Cookie ありのものは再起動 1 回につき 1 回だけ検証器に渡すようにしました。新しい接続は、そのとき受け入れた ClientHello だけを受け付けます。

## Cookie だけが違う再送には Flight4 を返さない

受け入れ後に Cookie だけが違う CH2 が届いても破棄します。「Flight4 を再送すれば回復するのでは」という案は、試したうえで採りませんでした。

DTLS 1.2 の Finished は、CH2 の Cookie も含むハンドシェイク全体のハッシュを確かめます。サーバーが Cookie A の CH2 を確定した後にクライアントが Cookie B へ乗り換えると、両者のハッシュが食い違います。隔離した複製でこの状況を作ると、再送する版も再送しない版も、同じ `DecryptError` の fatal alert で失敗しました。

- 起きるのは、リスナーが CH1 の再送に別の Cookie を返し、クライアントがそれに乗り換えた場合だけです。werift のクライアントは古い ClientHello への HVR を無視するため、同じ条件で接続できました。
- リスナーが同じ送信元・同じ ClientHello に同じ Cookie を返せば避けられます。この契約は [packages/dtls/README.md:277](review-file:packages/dtls/README.md:277) と JSDoc に書きました。

## 検証結果

対象は HEAD `94b3d4023` に、2 回目の確認レビューへの修正（未コミット）を加えた状態です。2026-12-30 に実行しました。

| 条件 | 結果 |
| --- | --- |
| `npm run ci` | 全 15 ステップのうち 14 が通過。`doc:check` だけ失敗した。この検査は未コミットの `doc/` があると必ず落ちる |
| `npm run doc:check`（同じ内容をコミットした複製） | 通過 |
| `npm run sans-io:scriptc` | 通過 |
| dtls の `pbt:deep` 全スイート（baseline なし） | 失敗 0、flaky 0 |
| `npm run test:pion:docker` | 2 件とも通過 |
| 確認レビュー用の回帰テストを修正前のコードで実行 | e2e は 22 件、property は 28 件失敗した。テストが効いていることを確認 |

主なテスト：
- [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:318](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:318) は図の状況そのもので、Flight4 を落とし、単回使用の検証器で CH2 の再送から接続できることを確かめます。
- [:191](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:191) は、実 UDP のリスナー経由での接続と双方向通信を確かめます。
- [:475](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:475) は、`true` 以外の戻り値をまとめて確かめます。
- [:571](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:571) は、受け入れ後に別の ClientHello を破棄することを確かめます。
- [:653](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:653) は、検証器の中から渡した ClientHello を破棄することを確かめます。
- [:830](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:830) と [:878](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:878) は、DTLS 1.3 を提示する・共通バージョンがない・パースできない ClientHello を、受け入れ後と検証器の中から受信経路に渡し、接続が影響を受けないことを確かめます。
- [:761](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:761) は、受け入れ前に偽装した ClientHello・Alert・ChangeCipherSpec を 5 通りのモードで渡し、その後の正規の ClientHello で接続が進むことを確かめます。
- property test は [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts) です。

### 自動レビューの指摘 5 件への対応

1. **Cookie だけが違う再送の破棄**：挙動は変えず、上の節の理由と避け方を文書化しました。
2. **`then` の判定が try の外にある**：try の中へ移しました（[packages/dtls/src/server.ts:878](review-file:packages/dtls/src/server.ts:878)）。
3. **検証器の再入**：実行中フラグで入れ子の ClientHello を破棄します（[packages/dtls/src/server.ts:856](review-file:packages/dtls/src/server.ts:856)）。
4. **正規化が受信バイト列と 1 対 1 でない**：受信バイト列から Cookie と random だけを除く実装に変えました（[packages/dtls/src/handshake/extensions/cookie.ts:179](review-file:packages/dtls/src/handshake/extensions/cookie.ts:179)）。
5. **テストヘルパーのタイマー**：使った後に clear します。

### 確認レビューの指摘への対応

- **別の ClientHello で進行中の接続が失われる**、**検証器からの再入も同じ分岐を通る**：上に書いたとおり、判定をパースとバージョン選択の前へ移しました。
- 調べる中で、パースできない ClientHello でも受け入れ後の接続が終わることが分かり、同じ修正で直しました。
- pion のテストは、サーバーの stdout のイベントが echo より遅れて届くと失敗していました。develop のサーバーコードでも起きる競合で、イベントを待つようにしました（[packages/dtls/tests/e2e/pion/interop.test.ts](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts)）。

### 2 回目の確認レビューの指摘への対応

- **受け入れ前の偽装 ClientHello 1 個でサーバーが終了する**：上に書いたとおり破棄します。同じ保証を破る平文 Alert も合わせて直しました。
- **例のリスナーが README の規則を満たしていない**：デュアルスタックでは DTLS 1.3 の ClientHello をそのままサーバーへ渡し、接続が終わったサーバーと時間内に接続しなかったサーバーの登録を消すようにしました。分割された ClientHello を読めない制限は README に書きました。
- **Cookie の発行時刻が秒単位**：README と例の両方で、10 秒単位に丸めました。

### develop の取り込みに伴う対応

- `cookie.ts` が Sans-I/O の対象になったため、公開ヘルパーを scriptc の facade から呼ぶようにしました（[tools/sans-io/scriptc/dtls.entry.mts:574](review-file:tools/sans-io/scriptc/dtls.entry.mts:574)）。
- pion の Dockerfile の Go を 1.24 から 1.25 に上げました。`go.mod` が 1.25 以上を要求しており、develop でもビルドできない状態でした（[packages/dtls/tests/e2e/pion/Dockerfile](review-diff:packages/dtls/tests/e2e/pion/Dockerfile)）。

## 未確認のこと

- ローカルの Firefox E2E と BoringSSL 相互接続は実行していません。
