---
ide:
  viewer: review-document
  version: 1
  title: "素の UDP の dual-stack client は、HVR がエコーしない server に限り message_seq 1 で送り直す"
  dock: right
  baseCommit: "a7dd66550d33c2885584fd4afa3ec9c8cf112d39"
---
# 素の UDP の dual-stack client は、HVR がレコード番号をエコーしない server に限り message_seq 1 で送り直す

素の UDP（`peerIdentityMode: "datagram-address"`）の dual-stack client（`[1.3, 1.2]`）は、cookie 付き ClientHello を `message_seq` 0 だけで送っていたため、`message_seq` 1 を求める pion/dtls（v2 / v3）とのハンドシェイクが止まっていました。今回、**HelloVerifyRequest（HVR）が client の ClientHello のレコード番号をエコーせず、最初の cookie 付き ClientHello から 2 s（または往復 2 回分）以内に ServerHello が届かない**ときだけ、1 回だけ `message_seq` 1 で送り直すようにしました。pion/dtls には約 2 s 遅れて接続し、エコーする server（werift 1.2、OpenSSL）と ICE の経路は変わりません。

## 1. 変更前後の流れ

pion の HVR は、client が送った ClientHello のレコード番号を返しません。server 自身の連番（0, 1, 2…）を使います。同じ cookie・`message_seq` 0 の HVR は、`isStaleHelloVerifyRequest` で「古い」と判定され、無視され続けていました。

<div style="font-family:sans-serif;font-size:13px;display:flex;gap:16px;flex-wrap:wrap">
<svg viewBox="0 0 420 330" width="420" role="img" aria-label="修正前">
<rect x="0" y="0" width="420" height="330" rx="8" fill="#fff5f5" stroke="#d33"/>
<text x="12" y="22" font-weight="bold" fill="#b00">修正前: pion との接続が止まる</text>
<rect x="20" y="40" width="130" height="30" rx="4" fill="#eee" stroke="#888"/><text x="30" y="60">client (dual, 素の UDP)</text>
<rect x="270" y="40" width="130" height="30" rx="4" fill="#eee" stroke="#888"/><text x="290" y="60">pion/dtls server</text>
<line x1="85" y1="70" x2="85" y2="320" stroke="#aaa"/><line x1="335" y1="70" x2="335" y2="320" stroke="#aaa"/>
<line x1="85" y1="95" x2="335" y2="95" stroke="#555" marker-end="url(#a)"/><text x="120" y="90">CH-A (seq 0)</text>
<line x1="335" y1="125" x2="85" y2="125" stroke="#555"/><text x="120" y="120">HVR (seq 0, 自分の連番)</text>
<line x1="85" y1="160" x2="335" y2="160" stroke="#555"/><text x="95" y="155">cookie 付き CH (seq 0)</text>
<line x1="335" y1="190" x2="85" y2="190" stroke="#d33"/><text x="95" y="185" fill="#b00">HVR (同じ cookie, seq 0)</text>
<rect x="95" y="205" width="230" height="38" rx="4" fill="#fdd" stroke="#d33"/>
<text x="102" y="221" fill="#b00">isStaleHelloVerifyRequest → stale</text>
<text x="102" y="236" fill="#b00">CH-A の再送への遅れた応答と区別不能</text>
<text x="95" y="280" fill="#b00" font-weight="bold">無視し続けて handshake が止まる</text>
</svg>
<svg viewBox="0 0 420 330" width="420" role="img" aria-label="修正後">
<rect x="0" y="0" width="420" height="330" rx="8" fill="#f3fbf3" stroke="#2a8"/>
<text x="12" y="22" font-weight="bold" fill="#060">修正後: 条件を満たすと seq 1 に昇格</text>
<rect x="20" y="40" width="130" height="30" rx="4" fill="#eee" stroke="#888"/><text x="30" y="60">client (dual, 素の UDP)</text>
<rect x="270" y="40" width="130" height="30" rx="4" fill="#eee" stroke="#888"/><text x="290" y="60">pion/dtls server</text>
<line x1="85" y1="70" x2="85" y2="320" stroke="#aaa"/><line x1="335" y1="70" x2="335" y2="320" stroke="#aaa"/>
<line x1="85" y1="95" x2="335" y2="95" stroke="#555"/><text x="120" y="90">CH-A (seq 0)</text>
<line x1="335" y1="125" x2="85" y2="125" stroke="#555"/><text x="120" y="120">HVR (seq 0, 自分の連番)</text>
<line x1="85" y1="160" x2="335" y2="160" stroke="#555"/><text x="95" y="155">cookie 付き CH (seq 0)</text>
<line x1="335" y1="190" x2="85" y2="190" stroke="#555"/><text x="95" y="185">HVR (エコーなし) = 証拠</text>
<rect x="95" y="200" width="230" height="38" rx="4" fill="#dfd" stroke="#2a8"/>
<text x="102" y="216" fill="#060">noteDualCookieHelloVerifyRequest</text>
<text x="102" y="231" fill="#060">2 s 経過・ServerHello なし → 昇格</text>
<line x1="85" y1="262" x2="335" y2="262" stroke="#2a8" stroke-width="2"/><text x="95" y="257" fill="#060" font-weight="bold">cookie 付き CH (seq 1)</text>
<text x="95" y="300" fill="#060" font-weight="bold">pion が handshake を進める（約 2 s）</text>
</svg>
</div>

凡例: 赤は止まる経路、緑は変わった経路です。灰色の線は両方で同じ処理です。どちらも同じ入力（pion の HVR）から始めています。分かれるのは、HVR をエコーの有無で見て昇格を判断する箇所です。

## 2. 主要変更

- 昇格の判定と状態: [packages/dtls/src/flight/client/dualCookieMessageSeq.ts:42](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:42) の `DualCookieMessageSeqPromotion` です。待ち時間は [`DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS`（:13）](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:13) で `2 × INITIAL_RTO_MS` = 2 s です。時計は単調時計（`performance.now()`、:16）で、constructor から注入できます。ラッチは [`markPromoted`（:137）](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:137) です。
- client 側の配線: [packages/dtls/src/client.ts:1417](review-file:packages/dtls/src/client.ts:1417) の `noteDualCookieHelloVerifyRequest` が HVR ごとに証拠を数えます。昇格は [:1491](review-file:packages/dtls/src/client.ts:1491) です。HVR 分岐の呼び出しは [:1541](review-file:packages/dtls/src/client.ts:1541) です。差分は [packages/dtls/src/client.ts](review-diff:packages/dtls/src/client.ts:1417) で確認できます。
- `Flight3.exec` に `messageSeq` 引数を追加しました。指定時は stale 判定を飛ばし、その `message_seq` で送り直します（[packages/dtls/src/flight/client/flight3.ts:99](review-file:packages/dtls/src/flight/client/flight3.ts:99)、[差分](review-diff:packages/dtls/src/flight/client/flight3.ts:99)）。classic 1.2 client の判定規則は変えていません。
- 状態は `DtlsClient.dualCookieMessageSeq`（`@internal`）に持ち、`dualResume` を捨てる 3 か所（候補の close、commit12、commit13）で捨てます。module state はありません。
- ドキュメント: [changelog.md](review-diff:changelog.md)、[packages/dtls/README.md](review-diff:packages/dtls/README.md)、[packages/dtls/AGENTS.md](review-diff:packages/dtls/AGENTS.md) を更新しました。

### 昇格の条件

| 条件 | 内容 |
| --- | --- |
| 対象 | `datagram-address` の dual cookie 経路、`probing` 中、ServerHello 未受信、未昇格（ICE では状態を作らない） |
| 証拠 | HVR のレコード番号が、送った CH と park 後の CH-A 再送のどの番号とも一致せず、既に見た HVR の番号でもない（エコーする server は証拠にならない） |
| 待ち | 最初の cookie 付き CH から `max(2 s, 2 × 往復)` |
| 昇格後 | 1 回だけ。以後は `message_seq` 1 のまま（0 に戻らない） |

## 3. 判断理由と採らなかった案

- **常に 1 にする**: 偽 HVR 1 つで BoringSSL の DTLS 1.3 server に `EXCESS_HANDSHAKE_DATA` で切断されます（親チケット 7.15）。
- **0 と 1 を両方送る**: BoringSSL は 1 を受けた時点で切断します。
- **CH-A の再送を止める**: 偽 HVR のあとで本物の 1.3 server の ServerHello が落ちると回復できません。
- **HVR の数で判定する（チケット当初の計数条件 C）**: pion v3 は CH-A のコピーにしか HVR を返さないため成り立ちません。偽造者も HVR をいくつでも作れるため、防御にもなりません。そこで「エコーでない HVR」と「待ち時間」にしました。
- **待ち時間の下限を 1 s から 2 s にした（レビュー指摘）**: 偽 HVR で park されると測った往復がほぼ 0 になり、下限が実質の待ち時間になります。1 s だと、ServerHello が 1 回落ちて再送で届く経路でも昇格しました。代償は、pion への接続が約 1 s から約 2 s になることです。
- **`Date.now()` をやめ `performance.now()` にした**: システム時計の調整で待ち時間が狂うのを避けるためです。

## 4. レビュアーが確認すべき点とリスク

- **残余リスク（受け入れ済み）**: 送信元を偽装できる off-path の攻撃者が偽 HVR を送り続け、本物の DTLS 1.3 server の ServerHello が最初の CH-A から 2 s 以内に届かないと、client が `message_seq` 1 を送り、BoringSSL 系の server に切断されます。当てはまるのは、ServerHello フライトを 2 回以上失う、1 回失い往復が 1 s を超える、往復が 2 s を超える、のいずれかです。v0.29.4 では CH-A の再送で回復していたので、この変更で新たに生じるリスクです。changelog と JSDoc に記録しています。
- 公開 API の変更はありません。`@internal` の追加だけです。ただし `package.json` に script が 2 行増えています（[packages/dtls/package.json](review-diff:packages/dtls/package.json)）。
- 接続時間: pion/dtls への接続は約 2 s かかります。ICE とエコーする server の経路は変わりません。
- OpenSSL `DTLSv1_listen` と dual client の組み合わせは、OpenSSL がレコード番号をエコーするため昇格せず、親チケットの既知の制約（`message_seq` 0 で完了しない）が残ります。
- pion/dtls v4 の DTLS 1.3 server は、公開された server 設定が確認できなかったため試していません。
- 判定規則は `isStaleHelloVerifyRequest` の既存規則を変えず、昇格用の状態を別に持っています。`clientHelloRecordSequences` に park 後の CH-A 再送の番号は入りません。

## 5. テスト

- 厳密な 1.2 server の模擬と昇格のラッチ: [packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:117](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:117)（CH-A が複数回送られた場合）、[:142](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:142)（偽 HVR が続いても 1 のまま）、[:177](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:177)（エコーする server は昇格しない）。
- pion/dtls 実機（Docker の Go、v3.1.16 / v2.2.12）: [packages/dtls/tests/e2e/pion/interop.test.ts](review-file:packages/dtls/tests/e2e/pion/interop.test.ts)。
- 偽 HVR と本物の 1.3 server の競合: [packages/dtls/tests/e2e/self13_dual_hvr_resume.test.ts](review-diff:packages/dtls/tests/e2e/self13_dual_hvr_resume.test.ts)、[packages/dtls/tests/e2e/boringssl/interop.test.ts](review-diff:packages/dtls/tests/e2e/boringssl/interop.test.ts)。
- property test: [packages/dtls/tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts](review-file:packages/dtls/tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts)（2 s 境界と待ち時間前に昇格しないこと）、[packages/dtls/tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts](review-diff:packages/dtls/tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts)（昇格の経路をモデルに追加）。

## 6. 検証結果

以下はチケットの実施記録（8.5 / 8.6）に書かれた結果です。この文書の作成時には再実行していません。

| 検証 | 結果 |
| --- | --- |
| 変更前（`6fc1aeb2f`）の一時 worktree で pion 型の模擬 4 件 | すべて接続タイムアウトで失敗（変更後は通過） |
| pion/dtls 実機（変更前） | v3 / v2 とも接続タイムアウト |
| `80b52550f` 時点: `packages/dtls` の `npm run type && npm test` | 3029 通過 |
| `pbt:deep --suite helloVerifyRequest,handshake,dualCookiePromotion` | 1100 通過、失敗 0 |
| `test:boringssl:docker` | 26 通過 |
| `test:pion:docker` | 2 通過（接続は約 2 s） |
| ルートの `npm run type` | 通過 |
| `test:interop-develop` / Pion SPED ハーネス | 8.5 の初回実装時（161 / 28 通過）のみ。8.6 の変更は ICE を通らないため再実行していません |

最終コミット `88ec9350a` に対する再実行の記録は、チケットにはありません。
