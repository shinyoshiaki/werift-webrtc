---
ide:
  viewer: review-document
  version: 1
  title: "TURN: RFC 8489 §9.2 の PASSWORD-ALGORITHMS 交渉（クライアントとサーバー）"
  dock: right
  baseCommit: "b7b6422d3"
---
# TURN: RFC 8489 §9.2 の PASSWORD-ALGORITHMS 交渉をクライアントとサーバーの両方に実装する

## 1. 概要

当初は「nonce cookie のない、MD5 だけの PASSWORD-ALGORITHMS を無視して RFC 5389 形式で再試行する」互換処理でした。追加要件（2026-12-12）で方針を変え、RFC 8489 §9.2 を原文どおりに実装しました。

- **werift-ice（クライアント、§9.2.5）**: challenge に PASSWORD-ALGORITHMS があれば、一覧で最初の MD5 / SHA-256 を選びます。そして PASSWORD-ALGORITHMS をそのまま返し、PASSWORD-ALGORITHM を付け、MESSAGE-INTEGRITY-SHA256 で署名します。後続の request も同じ形です。PASSWORD-ALGORITHMS がない challenge（coturn、pion/turn）には、従来どおり MESSAGE-INTEGRITY と MD5 鍵で答えます。
- **werift-ice-server（サーバー、§9.2.4）**: NONCE に nonce cookie（`obMatJos2gAAA`）を付け、401 / 438 で PASSWORD-ALGORITHMS（SHA-256, MD5）を提供します。検証の順序と 400 / 401 / 438 の使い分けも §9.2.4 に合わせました。
- coturn 4.19.2 と pion/turn は Docker で起動して接続を確かめました。Chrome / Firefox との接続も確認しています（§6）。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/ice/tests/turn/acceptance.test.ts](review-file:packages/ice/tests/turn/acceptance.test.ts) を `cd packages/ice && npx vitest run tests/turn/acceptance.test.ts` で実行します（4 件、約 0.2 秒）。

| テスト | 確認すること |
| --- | --- |
| PASSWORD-ALGORITHMS SHA-256, MD5（9章） | 実際の werift-ice-server（既定）と SHA-256 を交渉する。cookie は `obMatJos2gAAA`。request と応答が MESSAGE-INTEGRITY-SHA256 で署名され、データが relay を通る |
| PASSWORD-ALGORITHMS MD5 だけ（9章） | 同じ流れで MD5 を交渉する |
| PASSWORD-ALGORITHMS なし（9章） | coturn / pion/turn と同じ RFC 5389 形式。MESSAGE-INTEGRITY のまま通る |
| 1章 | cookie なしで MD5 だけを挙げる challenge（scripted）で、Allocate が 1 回の再試行で成功する |

クライアント側 4 か所とサーバー側 4 か所を 1 つずつ壊し、いずれでもこのファイルのどれかの件が落ちることを確認しました。修正前の develop では 4 件すべて落ちます（チケット §10）。

## 2. 修正前と修正後

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<div style="flex:1;min-width:300px;border:1px solid #c0392b;border-radius:8px;padding:12px">
<b style="color:#c0392b">修正前</b>
<ul style="margin:8px 0 0 18px;padding:0;line-height:1.7">
<li>クライアント: PASSWORD-ALGORITHMS があると<b>常に再試行しない</b>。MD5 だけを挙げるサーバーでも Allocate が 401 で止まる</li>
<li>クライアント: 長期認証は常に MESSAGE-INTEGRITY + MD5 鍵</li>
<li>サーバー: NONCE に cookie がない（§9.2 の MUST に反する）。PASSWORD-ALGORITHMS も送らない</li>
<li>サーバー: USERNAME / REALM / NONCE が欠けた署名付き request にも 401 を返す</li>
</ul>
</div>
<div style="flex:1;min-width:300px;border:1px solid #1e8449;border-radius:8px;padding:12px">
<b style="color:#1e8449">修正後</b>
<ul style="margin:8px 0 0 18px;padding:0;line-height:1.7">
<li>クライアント: 一覧の最初の MD5 / SHA-256 を選ぶ。<b>PASSWORD-ALGORITHM(S) + MESSAGE-INTEGRITY-SHA256</b> で再試行し、後続の request も同じ形にする</li>
<li>クライアント: PASSWORD-ALGORITHMS のない challenge（coturn / pion）には従来の形で答える</li>
<li>サーバー: <code>obMatJos2gAAA…</code> の NONCE と、PASSWORD-ALGORITHMS = SHA-256, MD5</li>
<li>サーバー: §9.2.4 の順に検証する（400 → algorithm → ユーザー → 署名 → NONCE の期限）</li>
</ul>
</div>
</div>

図のキャプション: クライアントとサーバーで、PASSWORD-ALGORITHMS の扱いがどう変わったか。

## 3. 主要変更

### 共通（`packages/ice-server/src/turn/auth.ts`）

- `PasswordAlgorithm`、`makeLongTermKey`（MD5 なら 16 バイト、SHA-256 なら 32 バイト。§18.5.1）、PASSWORD-ALGORITHM(S) の encode / parse、`encodeNonceCookie` を追加しました。クライアントもここを使います。

### クライアント（`packages/ice`）

- [packages/ice/src/turn/credential.ts:95](review-file:packages/ice/src/turn/credential.ts:95) `passwordAlgorithmOf()` は §9.2.5 の判定です。再試行しないのは次の場合です。
  - cookie に Password algorithms bit があるのに PASSWORD-ALGORITHMS がない（MUST NOT）
  - username anonymity bit がある（USERHASH は未実装）
  - PASSWORD-ALGORITHMS が不正・重複している、または対応する algorithm がない（MUST NOT）
- [packages/ice/src/turn/credential.ts:145](review-file:packages/ice/src/turn/credential.ts:145) `credentialRetryDecisionOf()` は、REALM と 438 の規則を従来どおりに保ちます。NONCE の重複は拒否します。
- [packages/ice/src/turn/protocol.ts:756](review-file:packages/ice/src/turn/protocol.ts:756) で、交渉済みなら PASSWORD-ALGORITHM(S) を付けて MESSAGE-INTEGRITY-SHA256 で署名し、そうでなければ MESSAGE-INTEGRITY で署名します。
- [packages/ice/src/turn/protocol.ts:906](review-file:packages/ice/src/turn/protocol.ts:906) PASSWORD-ALGORITHMS のない 438 では、交渉済みの algorithm を保ちます。新しい REALM での再試行は、従来どおり成功してから認証状態を入れ替えます。
- 交渉結果は `TurnProtocol.passwordAlgorithm`（`@internal`）に持ちます。公開の型と生成 docs は変わりません。

### サーバー（`packages/ice-server/src/turn/protocol.ts`）

- [packages/ice-server/src/turn/protocol.ts:985](review-file:packages/ice-server/src/turn/protocol.ts:985) `authenticateRequest()` は §9.2.4 の順に検証します。
  1. 署名がない → 401
  2. USERNAME / REALM / NONCE が欠けている → 署名なしの 400
  3. algorithm の判定（[1052 行](review-file:packages/ice-server/src/turn/protocol.ts:1052)）
  4. 未知のユーザー → 401
  5. 署名が合わない → 401
  6. NONCE の期限切れ → 438
- 応答の integrity は、request が PASSWORD-ALGORITHM(S) を持てば MESSAGE-INTEGRITY-SHA256、持たなければ MESSAGE-INTEGRITY です。
- `passwordAlgorithms: []` を指定すると、全 bit 0 の cookie になり、PASSWORD-ALGORITHMS を送りません（werift-ice 0.29.3 以前向け）。

### 相互接続試験とテスト

- `packages/ice/scripts/run-coturn.sh` と `npm run test:coturn`（`tests/ice/coturn.integration.test.ts`）を追加しました。既存の `npm run test:pion-turn` には、Refresh / CreatePermission / ChannelBind と署名の形の確認を足しました。どちらも Docker を使い、環境変数がなければ skip します。
- 単体テスト:
  - `packages/ice/tests/turn/credential.test.ts`
  - `packages/ice/tests/ice/turn-long-term-credential.test.ts`（UDP / TCP）
  - `packages/ice-server/tests/turn-long-term-credential.test.ts`（共通の Arrange は `turnCredentialUtils.ts`）
- E2E: `packages/ice/tests/ice/turn-credential-e2e.test.ts` に「werift-ice-server と SHA-256 を交渉する」ケースを追加しました（UDP / TCP / TLS）。
- `packages/webrtc/tests/interop/develop`: develop 側（旧クライアント）が加わる組み合わせでは、TURN サーバーを `passwordAlgorithms: []` で起動します。

## 4. 判断理由

- **cookie の有無で分けない**: §9.2.5 は PASSWORD-ALGORITHMS の扱いを cookie で分けていません。前の版の「cookie なしなら無視」は RFC 原文にない解釈なので、やめました。
- **coturn / pion との互換**: どちらも PASSWORD-ALGORITHMS のない challenge を返すので、署名の形は従来どおりです（Docker で実測）。
- **当初の不具合**: cookie なしで MD5 だけを挙げる challenge で Allocate が 401 で止まる件は、RFC どおりに交渉する実装で解決します（`credential.test.ts` の「cookie のない NONCE と MD5 のみ」で確認）。
- **サーバーの既定は SHA-256 を先頭にする**: §18.5.1.1 は、MD5 を legacy との互換のためだけに使うよう定めています。RFC 5389 のクライアント（ブラウザ）は PASSWORD-ALGORITHM(S) を送らないので、MD5 として処理されます。
- **bit の番号**: 原文の §18.1（bit 0 = 最上位ビット）に従い、`0x800000` → `gAAA` にしました。クライアントは、従来どおり erratum 6290 の読み方も受け付けます。
- **challenge 中の PASSWORD-ALGORITHM / USERHASH は無視する**: RFC 上の意味がないので、前の版の「矛盾属性として拒否する」はやめました。

## 5. レビュアーが確認すべき点・リスク

- **旧 werift クライアントとの組み合わせ**: werift-ice 0.29.3 以前は、Password algorithms bit 付きの cookie を見ると再試行しません。そのため、既定設定の新しい werift-ice-server は使えません。回避策は `passwordAlgorithms: []` で、changelog の Behavior changes と README に書きました。この挙動は旧コードの判定から読み取ったもので、旧クライアントを実際に新サーバーへ接続しては試していません。
- **サーバーの応答コードの変更**: 署名付きで USERNAME / REALM / NONCE が欠けた request は、401 ではなく 400 になりました。署名を検証してから NONCE の期限を見るので、署名が不正でかつ古い NONCE の request は、438 ではなく 401 になります。
- **USERHASH は実装していません。**
- **develop interop スイート（`npm run test:interop-develop`）は実行していません。**

## 6. 検証結果

対象は HEAD `b7b6422d3` と未コミットの変更です。

- **Docker での相互接続**:
  - coturn 4.19.2（`npm run test:coturn`）: UDP / TCP の Allocate / Refresh / CreatePermission / ChannelBind / ChannelData と、relay だけの ICE が 3/3 成功しました。誤ったパスワードでは 3/3 失敗します。
  - pion/turn（`npm run test:pion-turn`）: 5/5 成功しました。誤ったパスワードでは 5/5 失敗します。
- **ブラウザ**:
  - `packages/ice-server` の Chrome E2E（chrome turn relay）は 4/4 成功しました。
  - `e2e/tests/datachannel/turnRelay.test.ts`: Chrome は UDP / TCP / TLS の 3/3、Firefox は UDP / TCP の 2/2 が成功しました（Firefox の TLS は従来から skip）。
- **ミューテーション**: サーバーの 6 規則とクライアントの 6 規則を 1 つずつ外し、いずれもテストが失敗することを確認しました。
- **テスト一式（キュー経由）**: `packages/ice` の `npm test` は 3405 passed / 15 skipped、`packages/ice-server` の vitest は 87 passed でした。`npm run type` と `npm run test:types --workspace import-test` も成功しました。`npm run doc` の差分は `packages/ice/doc/README.md` だけです。
- **環境依存の失敗**: 1 回目の一式実行で、TURN を使わない IPv6 / ICE 猶予のテストが 3 件失敗しました。以後の 3 回では再現していません。develop との比較はしていません。
