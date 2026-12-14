---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが発行した Cookie で、DTLS 1.2 サーバーが再送にも耐えて接続できるようにした"
  dock: right
  baseCommit: "50791269e8963eb54e3bc3477dba1b99dad2c679"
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
- **修正後：受け入れ済みの ClientHello と同一の再送だけに、キャッシュ済み Flight4 を返す。** 同一とは、送信元（peerKey）・Cookie・受信したバイト列がすべて一致することです。判定は [packages/dtls/src/server.ts:915](review-file:packages/dtls/src/server.ts:915) にあり、一致しない ClientHello は破棄します。Flight4 は作り直さないので、serverRandom や ECDHE の鍵は最初と同じです。
- **比較に使う値は受け入れたときに保存します。** 保存先は [packages/dtls/src/context/dtls.ts:72](review-file:packages/dtls/src/context/dtls.ts:72) の `externallyVerifiedClientHello`（`@internal`）です。保存は [packages/dtls/src/server.ts:964](review-file:packages/dtls/src/server.ts:964) で commit と同時に行います。

この分岐全体は [packages/dtls/src/server.ts:898](review-file:packages/dtls/src/server.ts:898) の `handleExternallyVerifiedClientHello` にまとまっています。差分は [packages/dtls/src/server.ts:898](review-diff:packages/dtls/src/server.ts:898) で確認できます。ClientHello 処理からこの分岐へ入る入口は [packages/dtls/src/server.ts:1097](review-file:packages/dtls/src/server.ts:1097) です。

## どの ClientHello を受け入れ、何もしないか

外部モードの DtlsServer は、受け入れない ClientHello では **何もしません**。HVR を返さず、commit（ClientHello を接続に確定すること）も、送信元の固定（pin）も、Flight4 の送信も、close もしません。拒否したときに close しないのは、偽装した ClientHello 1 つで、正規の CH2 を待っているサーバーを壊せないようにするためです。

| 届いた ClientHello | 修正前（#937） | 修正後 |
| --- | --- | --- |
| Cookie なし | 内部 Cookie の HVR を返す（外部検証器は通らない） | 破棄する |
| 検証器が `false` を返す | 内部 Cookie の HVR を返す（図の ⑦⑧ と同じループ） | 破棄する |
| 検証器が throw する | 例外が `handleHandshakes` の外へ漏れる | catch してログに残し、破棄する |
| 検証器が Promise・`1`・`"true"` などを返す | truthy なので受け入れる（誤って `async` 関数を渡すと常に通る） | 破棄する。Promise の reject は unhandled にしない |
| 検証器が同期で `true` を返す | 受け入れる | 受け入れる（commit → pin → Flight4） |
| 受け入れ後の同一 CH2 の再送 | 検証器をもう一度呼ぶ（図の左） | 検証器を呼ばず、キャッシュ済み Flight4 を再送する（図の右） |
| 受け入れ後の、Cookie・送信元・内容のどれかが違う ClientHello | 検証器の結果次第 | 検証器を呼ばずに破棄する |

戻り値の判定は [packages/dtls/src/server.ts:835](review-file:packages/dtls/src/server.ts:835) の `acceptsExternalHelloVerifyCookie` にあります。検証器には Cookie と ClientHello の**コピー**を渡します。検証器が渡された Buffer を書き換えても、サーバーの処理には影響しません。ClientHello は再シリアライズしたものではなく、受信したバイト列そのものです。リスナーが CH1 の受信バイト列で作った束縛と、同じものを比べられるようにするためです。

検証器を呼んだ後、commit する前に、次のどれも起きていないかを確かめます：サーバーの close、RX generation の切り替え、別の ClientHello の commit。この間に `await` はありません（[packages/dtls/src/server.ts:952](review-file:packages/dtls/src/server.ts:952)）。検証器の中でサーバーが閉じられても、閉じたサーバーで接続が進むことはありません。

## 使い方と、構成の誤りの検出

オプションは [packages/dtls/src/socket.ts:2583](review-file:packages/dtls/src/socket.ts:2583) の `verifyHelloVerifyCookie` です。検証器に渡す context の型 `Dtls12HelloVerifyCookieContext`（`peerKey` / `clientHello` / `remoteAddress`）は [packages/dtls/src/socket.ts:2616](review-file:packages/dtls/src/socket.ts:2616) にあり、[packages/dtls/src/index.ts](review-diff:packages/dtls/src/index.ts) から export しています。

リスナーは、Cookie を送信元と ClientHello の内容に結び付けて発行します。CH1 と CH2 では Cookie と random だけが違うので、両者を同じバイト列にそろえるヘルパーを公開しました。[packages/dtls/src/handshake/extensions/cookie.ts:175](review-file:packages/dtls/src/handshake/extensions/cookie.ts:175) の `normalizeDtls12ClientHelloForCookie` で、Cookie を空に、random を 0 にした本文を返します。内部の既定の Cookie と同じ規則です。リスナーと検証器の実装例は [packages/dtls/tests/e2e/externalHvrListener.ts](review-file:packages/dtls/tests/e2e/externalHvrListener.ts) にあり、契約は [packages/dtls/README.md:216](review-file:packages/dtls/README.md:216) の節に書きました。

構成の誤りはコンストラクタで throw します（[packages/dtls/src/socket.ts:2708](review-file:packages/dtls/src/socket.ts:2708)）。対象は、関数でない値と、`protocolVersions: [V1_3]` だけでこのオプションを使う場合です。後者を黙って無視すると、外部で検証しているつもりでも何も効かないためです。DTLS 1.2 と 1.3 の両方を受ける構成では、DTLS 1.2 を選んだ ClientHello だけに適用します。リスナーが DTLS 1.3 の ClientHello に HVR を返さないようにする必要があり、これも README に書きました。`DtlsClient` は値の形を確かめるだけで、使いません。

## 変わらないもの

- **オプションなしの既定の動作。** 内部 Cookie での HVR、不正な Cookie への再チャレンジ、受け入れ後の再送への Flight4 再送は、すべて従来どおりです。共通化したのは、commit から Flight4 までの処理を [packages/dtls/src/server.ts:771](review-file:packages/dtls/src/server.ts:771) の `commitCookieClientHello` に切り出したことだけです。既定の経路からの呼び出しは [packages/dtls/src/server.ts:1191](review-diff:packages/dtls/src/server.ts:1191) で、差分で元の処理と同じ順序であることを確認できます。
- **証明書と fingerprint の検証、DTLS 1.3、WebRTC。** このオプションはアドレス検証だけを置き換えます。`packages/webrtc` はこのオプションを渡しません。

## チケットに記載のない追加対応：ピア再起動

接続後にクライアントが再起動して新しい ClientHello を送る場合（`acceptPeerRestart`）、外部モードのままだとサーバーが内部の HVR を送ってしまい、成立しませんでした。[packages/dtls/src/server.ts:494](review-file:packages/dtls/src/server.ts:494) の `handleExternallyVerifiedPeerRestart` で、Cookie なしの再起動 ClientHello は破棄し、Cookie ありのものは再起動 1 回につき 1 回だけ検証器に渡すようにしました。新しい接続は、そのとき受け入れた ClientHello だけを受け付けます。

## 検証結果

### 実行して確認したもの

| 条件 | 期待 | 結果 |
| --- | --- | --- |
| `npm run ci`（lint:imports、type:all、doc:check、build、test:small、E2E）。HEAD `93e37b5e9` に、Playwright の回避策を develop の内容へ戻す変更（現在はコミット `50791269e`、内容は同じ）を加えた状態で、2026-12-14 にキューで実行 | 全体が通る | **exit 0**。失敗したテストファイルは 0 件。前回 `EACCES` で落ちた `werift-ice-server` の Chrome E2E も 2 ファイルとも通った |
| 上の実行に含まれる `packages/dtls` のテスト | 追加テストを含めて通る | 167 ファイルが通過（1 ファイル skip） |
| `pbt:deep` 全 13 スイート（実装時。develop `8a7db8b41` を baseline） | 新しい失敗がない | confirmed / flaky の失敗 0 件 |
| `npm run test:types --workspace import-test`（実装時とレビュー時） | 公開型が tarball で壊れない | エラー 0 |
| サーバー側のチェックを意図的に壊す（実装時） | テストが失敗する | e2e と property の両方が失敗した。テストが実際に効いていることを確認 |

追加したテスト：
- [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:97](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:97) は図の状況そのもので、Flight4 を落とし、単回使用の検証器で CH2 の再送から接続できることを確かめます。
- 同じファイルの [:53](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:53) は、実 UDP のリスナー経由での接続とアプリケーションデータの双方向通信を確かめます。
- [:254](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:254) は、表の「`true` 以外の戻り値」をまとめて確かめます。
- [:341](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:341) は、受け入れ後に別の ClientHello を破棄することを確かめます。
- property test は [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts) で、`tests/pbt/suites.ts` に登録しています。

### コードを読んで判断しただけのもの

自動レビュー（`/code-review` high）は承認で、残る指摘は nit だけです。どれも未対応で、テストでの再現もしていません。

1. **受け入れ後に Cookie だけが違う CH2 は破棄される。** リスナーが CH1 の再送に別の Cookie を返し（発行時刻の秒が変わった場合など）、クライアントが新しい Cookie の CH2 だけを再送すると、Flight4 が失われていた場合に接続が止まります。既定モードなら回復するケースです。影響を受けるのは、リスナーが同じ送信元と同じ ClientHello に違う Cookie を返す設計の場合だけです。同じ Cookie を返す設計なら起きません。この制約は README / JSDoc にまだ書いていません。
2. **`then` の判定が try の外にある**（[packages/dtls/src/server.ts:863](review-file:packages/dtls/src/server.ts:863)）。`then` を読むと throw する Proxy を検証器が返すと、例外が呼び出し元の `.catch` まで出ます。接続前なので破棄されるだけで、プロセスは落ちません。
3. **検証器の中から同じサーバーへ同期でデータを渡すと、検証器が 2 回呼ばれ得る。** commit は直前の再確認で 1 回に抑えられます。
4. **正規化ヘルパーは parse → serialize を通すため、受信バイト列と厳密に 1 対 1 ではない。** Cookie の発行には送信元アドレスが必要なので、影響は小さいと見ています。
5. **テストヘルパーの 50 ms タイマーを clear していない**（[packages/dtls/tests/e2e/externalHvrListener.ts:416](review-file:packages/dtls/tests/e2e/externalHvrListener.ts:416)、テストのみ）。

## 未確認のこと

- 今回の `npm run ci` の後は、`pbt:deep` を全スイート・baseline 付きで再実行していません。結果は上の実装時のものです。
- Firefox E2E（CI の `firefox-e2e` ジョブ）はローカルで実行していません。今回の変更は dtls パッケージの中に閉じており、ブラウザとのやり取りは変えていません。
- `doc/` の ice の 2 ファイル（`queryServerReflexiveCandidate.md` / `serverReflexiveCandidate.md`）は、型の union の並び順だけが変わっています。最終ソースから再生成した結果なので残しています。
