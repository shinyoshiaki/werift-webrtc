---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが HelloVerifyRequest を担当する DTLS 1.2 サーバーを作れるようにした"
  dock: right
  baseCommit: "3c5765145ba92590b69ac76564ebf7e75f27146b"
---
# 外部リスナーが HelloVerifyRequest を担当する DTLS 1.2 サーバーを、モンキーパッチなしで作れるようにした

## 概要

1 本の UDP ソケットで多数の DTLS 1.2 クライアントを受ける場合、送信元の検証（RFC 6347 §4.2.1）が終わるまで `DtlsServer` を作りたくありません。今回 `Options.verifyHelloVerifyCookie(cookie, context)` を追加しました。指定すると、`DtlsServer` は HelloVerifyRequest（HVR）を一切送らず、内部 Cookie の生成も検証もしません。アプリが同期で `true` を返した ClientHello だけを commit します。

#937 の「検証関数を差し替えるだけ」の実装には、無限の再チャレンジ、再送の停止、例外の漏れという問題がありました。この変更はそれらを解消します。オプションを指定しない既定経路は変えていません。

**現在の状態**: dtls の型チェックとテスト、`doc:check`、`import-test` の型検査、HVR 関連の `pbt:deep` は通っています。自動レビューは承認で、指摘は nit のみです。ワークスペース全体の `test:small` は環境エラー（Playwright キャッシュ作成の `EACCES`）で exit 1 でしたが、vitest のスイートは通っています。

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
- 構成チェック: [packages/dtls/src/socket.ts:2708](review-file:packages/dtls/src/socket.ts:2708)。関数でない値、または `protocolVersions` に V1_2 がない場合はコンストラクタで throw します（[差分](review-diff:packages/dtls/src/socket.ts:2708)）。`DtlsClient` は値を検証するだけで使いません。
- 検証器の呼び出し: [packages/dtls/src/server.ts:835](review-file:packages/dtls/src/server.ts:835) の `acceptsExternalHelloVerifyCookie`。Cookie と body は `Buffer.from` のコピーで渡し、body は受信した `handshake.fragment` です。throw は catch してログに残し、Promise は rejection を握りつぶして拒否します。`true` 以外は拒否です。
- ClientHello の分岐: [packages/dtls/src/server.ts:898](review-file:packages/dtls/src/server.ts:898) の `handleExternallyVerifiedClientHello`。[差分](review-diff:packages/dtls/src/server.ts:898)で、検証後に `await` を挟まず `isActive()` などを再確認してから commit する点を確認できます。
- commit 処理の切り出し: [packages/dtls/src/server.ts:771](review-file:packages/dtls/src/server.ts:771) の `commitCookieClientHello`。既定経路と外部経路が共有します。既定経路の呼び出しは [packages/dtls/src/server.ts:1191](review-file:packages/dtls/src/server.ts:1191) です。
- 再送の識別子: [packages/dtls/src/context/dtls.ts:72](review-file:packages/dtls/src/context/dtls.ts:72) の `externallyVerifiedClientHello`（`@internal`）。commit 時の peerKey・Cookie・body を保持します。
- ピア再起動（チケットに記載のない追加対応）: [packages/dtls/src/server.ts:494](review-file:packages/dtls/src/server.ts:494) の `handleExternallyVerifiedPeerRestart`。外部モードのままだと、接続後の再起動でサーバーが内部 HVR を送ってしまい成立しませんでした。そこで Cookie なしの再起動 ClientHello は破棄し、Cookie ありは再起動 1 回につき検証器を 1 回だけ呼びます。後継 association は受理済みの ClientHello だけを受理します。
- 正規化ヘルパー: [packages/dtls/src/handshake/extensions/cookie.ts:175](review-file:packages/dtls/src/handshake/extensions/cookie.ts:175) の `normalizeDtls12ClientHelloForCookie`。Cookie を空、random を 0 にした本文を返し、既存の内部規則と同じです。リスナーが Cookie を束縛する際に使えます。
- ドキュメント: `packages/dtls/README.md` の新しい節、JSDoc、`doc/`（`npm run doc` で再生成）、`changelog.md`（Unreleased / Features）、`packages/dtls/AGENTS.md`。

## 判断理由

| 項目 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 外部モードの範囲 | 検証専用。HVR は送らない | 内部 `flight2` での再チャレンジ（外部 Cookie と内部 Cookie が混在し、無限ループの原因になる）。Provider 方式はチケット上も任意 |
| 戻り値 | 同期の `true` のみ受理 | truthy を受理（`async` 関数を渡すと常に成功扱いになる） |
| 拒否時 | 破棄のみ、close しない | close する（偽装 CH で正規の CH2 待ちを壊せる） |
| 再送 | commit 済みは検証器を呼ばず同一性だけ比較 | 毎回検証（単回使用の検証器で再送が止まる） |
| `[V1_3]` のみ | コンストラクタで throw | 黙って無視（検証しているつもりで何も効かない） |

`normalizeDtls12ClientHelloForCookie` は公開する判断をしました。リスナーと検証器が同じ正規化を使わないと束縛がずれるためです。association 内部の型は export していません。

## 検証結果

実行して確認した結果と、コードから読み取っただけの内容を分けて書きます。

### 実行して確認したもの

| 対象 | 結果 |
| --- | --- |
| `packages/dtls` の `npm run type` | 通過 |
| `packages/dtls` の `npm test` | 167 ファイル / 2838 件が通過（22 件 skip） |
| `npm run doc:check` | 通過。再生成後も差分なし（レビュー側でコミット済み HEAD から実行） |
| `npm run test:types --workspace import-test`（webrtc build 後） | 通過（homebridge / strict / nodom / all / ice） |
| `pbt:deep`（develop `8a7db8b41` を baseline にした全 13 スイート） | confirmed / flaky の失敗 0 件 |
| `pbt:deep --suite externalCookie,helloVerifyRequest,addressCookiePeerKey,handshake,tamper`（レビュー側） | 1300 件が通過 |
| ルートの `npm run type`、`npm run format` | 通過。format が書き換えた無関係な 6 ファイルは HEAD の内容に戻した |
| 変更ファイルへの biome check | 修正なし |
| サーバーのチェックを意図的に壊す確認 | e2e と property の両方が失敗した（テストが実際に効いている） |

### 通過していないもの

- **`npm run test:small` は exit 1** でした。失敗したのは `werift-ice-server` の Chrome E2E の手順だけで、キュー実行環境で Playwright のキャッシュを作れなかったことが原因です（`EACCES: mkdir '/home/ubuntu/.cache/ms-playwright'`）。この変更とは関係なく、vitest のスイートはすべて通っています。
- ワークスペース全体の `test:small` は、上記の環境エラーのため全体としては緑になっていません。マージ前に CI で確認してください。

### 追加テスト

- [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts)（19 件）:
  - 実 UDP のリスナー経由の接続とアプリケーションデータの双方向通信
  - Flight4 を落とした場合の CH2 再送と単回使用の検証器
  - 空 Cookie、false、throw、Promise、`1` / `"true"` などの拒否
  - 送信元・ClientHello パラメータ・有効期限への束縛
  - commit 後の別 CH の破棄、Buffer 書き換え、close / generation 変更
  - ピア再起動、dual-stack、コンストラクタでの throw、正規化ヘルパー
- 共通の Arrange: [packages/dtls/tests/e2e/externalHvrListener.ts](review-file:packages/dtls/tests/e2e/externalHvrListener.ts)
- property test: [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts)。`tests/pbt/suites.ts` に登録済みです。

## 自動レビューの結果と残る指摘

自動レビュー（`/code-review` high）は **承認** で、実害のある問題は見つかっていません。以下は nit と既知の制約です。いずれも未対応です。

1. **commit 後に Cookie が違う CH2 の再送は破棄される**（回復性の制約）。再送判定は Cookie まで完全一致を要求します（チケット §2.2-3）。次の条件が重なるとハンドシェイクが止まります。
   - CH1 の再送で、リスナーが別の Cookie の HVR を 2 回返す（`issuedAt` の秒が変わった場合など）。
   - クライアントが CH2(cookie1) で commit された後、Flight4 が失われる。
   - クライアントが HVR2 を処理して CH2'(cookie2) だけを再送する。

   既定モードなら Flight4 が再送されるケースですが、外部モードでは CH2' が破棄され続けます。発生条件は狭いものの、この制約は JSDoc / README に書かれていません。**提案**: Cookie だけが違い、正規化した body と peerKey が一致する ClientHello にも Flight4 を再送するか、既知の制約として文書化します。リスナーが同じ送信元と CH に同じ Cookie を返す設計にすれば避けられる、と案内するのも有効です。
2. **`then` の判定が try の外にある**: [packages/dtls/src/server.ts:863](review-file:packages/dtls/src/server.ts:863) の `typeof result.then` は、`then` getter が throw する Proxy を検証器が返すと例外を外へ出します。呼び出し元の `.catch`（`socket.ts` の `handleHandshakes` 呼び出し）で拾われ、pre-auth の段階なので破棄されるだけでプロセスは落ちません。アプリ自身の検証器が異常な値を返す場合に限られます。**提案**: 判定を try の内側へ移すと「例外は外に出さない」契約が完全になります。
3. **再入時の呼び出し回数**: 検証器が同期で同じサーバーの `transport.onData` を呼ぶと、検証器が 2 回呼ばれ得ます。commit は再確認されるため二重にはなりません。**提案**: 呼び出し中フラグで再入を破棄すると「association ごとに 1 回」の保証が強くなります。
4. **正規化は単射ではない**: `normalizeDtls12ClientHelloForCookie` は parse → serialize を経るため、wire bytes との対応は厳密な単射ではありません。Cookie の発行には送信元アドレスが必要なので、セキュリティ上の影響は小さいと見ています。
5. **テストヘルパーのタイマー**: [packages/dtls/tests/e2e/externalHvrListener.ts:416](review-file:packages/dtls/tests/e2e/externalHvrListener.ts:416) の race 用 50 ms `setTimeout` を clear していません（テストのみ）。

## レビュアーが確認すべき点

- 既定経路の維持: [packages/dtls/src/server.ts:1191](review-file:packages/dtls/src/server.ts:1191) 付近で commit 処理を関数へ抽出しています。自動レビューは、commit 失敗時の return、ICE での fatal、record 番号の継続、pin、Flight4 後の `isActive` 判定が元のコードと等価であることを差分で確認しました。[差分](review-diff:packages/dtls/src/server.ts:1191)でも確認できます。
- commit 前後の再確認: [packages/dtls/src/server.ts:898](review-file:packages/dtls/src/server.ts:898) の再確認条件（`isActive` / `handshakeStopped` / `connected` / 既 commit）が、検証器内で `close()` や別 CH の同期 commit が起きるケースを覆っているか。
- 外部モードで拒否しても association を破棄しないため、タイムアウト管理はアプリ側の責務です（JSDoc と README に明記）。
- dual-stack では、リスナーが DTLS 1.3 の ClientHello に HVR を返さないようにする必要があります（README に記載）。
- `peerIdentityMode: authenticated-single-peer` では `peerKey` が定数になります。アドレス束縛を使いたい場合は `remoteAddress` を見る必要があります。
- `doc/` の ice 2 ファイル（`queryServerReflexiveCandidate.md` / `serverReflexiveCandidate.md`）は、型の union の並び順だけが変わっています。最終ソースから再生成した結果なので残しています。
- 公開 API の追加のみで、既存 API は変更していません。patch リリース扱いです。

## 未確認事項

- ワークスペース全体の `npm run test:small` の全体通過（環境エラーのため未達）。
- `--baseline` 付きの `pbt:deep` 全スイートのレビュー側での再実行（実装側では全 13 スイートを baseline 付きで通過済み）。
- 上の指摘 1〜3 は、実際に止まる／二重に呼ばれる動作をテストでは再現していません。レビューでのコード読解に基づきます。
