---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが HelloVerifyRequest を担当する DTLS 1.2 サーバーを作れるようにした"
  dock: right
  baseCommit: "04f71dced19c40aef15028f54896b6818b684b91"
---
# 外部リスナーが HelloVerifyRequest を担当する DTLS 1.2 サーバーを、モンキーパッチなしで作れるようにした

## 概要

1 本の UDP ソケットで多数の DTLS 1.2 クライアントを受ける場合、送信元の検証（RFC 6347 §4.2.1）が終わるまで `DtlsServer` を作りたくありません。今回、`Options.verifyHelloVerifyCookie(cookie, context)` を追加しました。指定すると、`DtlsServer` は HelloVerifyRequest（HVR）を一切送らず、内部 Cookie の生成も検証もしません。アプリが同期で `true` を返した ClientHello だけを commit します。

#937 の「検証関数を差し替えるだけ」の実装には、無限の再チャレンジ、再送の停止、例外の漏れという問題がありました（下の「判断理由」）。この変更はそれらを解消します。オプションを指定しない既定経路は変えていません。

## 処理の流れ（外部モード）

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before（#937 方式）</b>
<ol style="margin:6px 0 0 16px;padding:0">
<li>CH2（外部 Cookie 付き）を <code>verify</code> に渡す</li>
<li>不一致なら内部 <code>flight2</code> が内部 Cookie で HVR を送る <span style="color:#c0392b">← 外部検証器は内部 Cookie を受理しない</span></li>
<li>再チャレンジが無限に続く</li>
<li>commit 後の CH2 再送でも検証器を呼ぶ <span style="color:#c0392b">← 単回使用なら 2 回目は false で Flight4 再送が止まる</span></li>
<li>検証器の throw が <code>handleHandshakes</code> から漏れる</li>
</ol>
</div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After（本変更）</b>
<ol style="margin:6px 0 0 16px;padding:0">
<li>空 Cookie → 破棄（HVR なし）</li>
<li>commit 済み → 検証器を呼ばず、同一 CH2（peerKey・Cookie・body 一致）のときだけ Flight4 を再送。それ以外は破棄</li>
<li>未 commit → 検証器を同期で 1 回呼ぶ。厳密に <code>true</code> のときだけ commit → pin → Flight4</li>
<li>false・throw・Promise・他の値 → 破棄。close もしない</li>
</ol>
</div>
</div>

図の説明: 左右は同じ CH2 受信を起点にしています。分かれるのは、不受理のときに HVR を返すかどうかと、commit 後に検証器を呼ぶかどうかです。

## 主要変更

- 公開 API: [packages/dtls/src/socket.ts:2583](review-file:packages/dtls/src/socket.ts:2583) の `verifyHelloVerifyCookie`。context 型 `Dtls12HelloVerifyCookieContext`（`peerKey` / `clientHello` / `remoteAddress`）は [packages/dtls/src/socket.ts:2616](review-file:packages/dtls/src/socket.ts:2616) にあり、[packages/dtls/src/index.ts](review-diff:packages/dtls/src/index.ts) から型として export しています。
- 構成チェック: [packages/dtls/src/socket.ts:2708](review-file:packages/dtls/src/socket.ts:2708)。関数でない値、または `protocolVersions` に V1_2 がない場合はコンストラクタで throw します（[差分](review-diff:packages/dtls/src/socket.ts:2708)）。
- 検証器の呼び出し: [packages/dtls/src/server.ts:835](review-file:packages/dtls/src/server.ts:835) の `acceptsExternalHelloVerifyCookie`。Cookie と body は `Buffer.from` のコピーで渡し、body は受信した `handshake.fragment` です。throw は catch してログに残し、Promise は rejection を握りつぶして拒否します。`true` 以外は拒否です。
- ClientHello の分岐: [packages/dtls/src/server.ts:898](review-file:packages/dtls/src/server.ts:898) の `handleExternallyVerifiedClientHello`。[差分](review-diff:packages/dtls/src/server.ts:898)で、検証後に `await` を挟まず `isActive()` などを再確認してから commit する点を確認できます。
- commit 処理の切り出し: [packages/dtls/src/server.ts:771](review-file:packages/dtls/src/server.ts:771) の `commitCookieClientHello`。既定経路と外部経路が共有します。既定経路の呼び出しは [packages/dtls/src/server.ts:1191](review-file:packages/dtls/src/server.ts:1191) です。
- 再送の識別子: [packages/dtls/src/context/dtls.ts:72](review-file:packages/dtls/src/context/dtls.ts:72) の `externallyVerifiedClientHello`（`@internal`）。commit 時の peerKey・Cookie・body を保持します。
- ピア再起動: [packages/dtls/src/server.ts:494](review-file:packages/dtls/src/server.ts:494)。接続後の ClientHello も、Cookie なしは破棄し、Cookie ありは再起動 1 回につき検証器を 1 回だけ呼びます。後継 association は、受理済みの ClientHello だけを受理する検証器を持ちます。
- 正規化ヘルパー: [packages/dtls/src/handshake/extensions/cookie.ts:175](review-file:packages/dtls/src/handshake/extensions/cookie.ts:175) の `normalizeDtls12ClientHelloForCookie`。Cookie を空、random を 0 にした本文を返し、既存の内部規則と同じです。リスナーが Cookie を束縛する際に使えます。
- ドキュメント: `packages/dtls/README.md`、JSDoc、`doc/`（再生成）、`changelog.md`（Features）。

## 判断理由

| 項目 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 外部モードの範囲 | 検証専用。HVR は送らない | 内部 `flight2` での再チャレンジ（外部 Cookie と内部 Cookie が混在し、無限ループの原因になる）。Provider 方式はチケット上も任意 |
| 戻り値 | 同期の `true` のみ受理 | truthy を受理（`async` 関数を渡すと常に成功扱いになる） |
| 拒否時 | 破棄のみ、close しない | close する（偽装 CH で正規の CH2 待ちを壊せる） |
| 再送 | commit 済みは検証器を呼ばず同一性だけ比較 | 毎回検証（単回使用の検証器で再送が止まる） |
| `[V1_3]` のみ | コンストラクタで throw | 黙って無視（検証しているつもりで何も効かない） |

`normalizeDtls12ClientHelloForCookie` は公開する判断をしました。リスナーと検証器が同じ正規化を使わないと束縛がずれるためです。association 内部の型は export していません。

## レビュアーが確認すべき点・リスク

- 既定経路の維持: [packages/dtls/src/server.ts:1191](review-file:packages/dtls/src/server.ts:1191) 付近で commit 処理を関数へ抽出しています。移動のみで挙動が変わっていないか、[差分](review-diff:packages/dtls/src/server.ts:1191)で確認してください。
- commit 前後の再確認: [packages/dtls/src/server.ts:898](review-file:packages/dtls/src/server.ts:898) の再確認条件（`isActive` / `handshakeStopped` / `connected` / 既 commit）が、検証器内で `close()` や別 CH の同期 commit が起きるケースを覆っているか。
- 外部モードで拒否しても association を破棄しないため、タイムアウト管理はアプリ側の責務です。この点は JSDoc と README に明記しています。
- dual-stack では、リスナーが DTLS 1.3 の ClientHello に HVR を返さないようにする必要があります（README に記載）。
- `peerIdentityMode: authenticated-single-peer` では `peerKey` が定数になります。アドレス束縛を使いたい場合は `remoteAddress` を見る必要があります。JSDoc にも書いています。
- 公開 API の追加のみで、既存の API は変更していません。patch リリース扱いです。

## 検証結果

このドキュメントの作成時点で、私はテストを実行していません。以下はコミット内容から読み取った範囲です。

- 追加テスト（実行は未確認）:
  - [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts): 実 UDP のリスナー経由の接続とデータ通信、単回使用検証器での CH2 再送、不正入力（空 Cookie、false、throw、Promise 等）、commit 後の別 CH、Buffer 書き換え、close / 世代変更、peer restart、コンストラクタ検証。
  - 共通の Arrange: [packages/dtls/tests/e2e/externalHvrListener.ts](review-file:packages/dtls/tests/e2e/externalHvrListener.ts)。
  - property test: [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts)。`tests/pbt/suites.ts` に登録済みです。
- 未確認: `npm run type`、`packages/dtls` の `npm test`、`npm run pbt:deep`、`doc:check`、`test:types --workspace import-test`、`npm run format` の結果。チケットの完了条件にある項目なので、レビュー時に CI の結果で確認してください。
- 補足: チケットでは Provider 方式（拒否時の再チャレンジ）が任意で、本変更では採用していません。
