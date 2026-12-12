---
ide:
  viewer: review-document
  version: 1
  title: "SEC-01 Binding Request の認証"
  dock: right
  baseCommit: "291318b0718fbf0d6d8a70fd60fab8829ca8d757"
---
# SEC-01: 認証なしの Binding Request の破棄

## 1. 概要

既定設定（SPED なし）の ICE エージェントが、MESSAGE-INTEGRITY を検証せずに Binding Request へ応答し、ペアの状態を変えていました。そのため、候補アドレスを知っているだけの第三者が、認証なしの Binding Request 1 個で選択中の通信経路を自分のソケットへ切り替えられました。

変更後は、すべての Binding Request について、応答・役割衝突の処理・`filterStunResponse`・peer-reflexive candidate とペアの作成・early check への保存より前に、USERNAME と MESSAGE-INTEGRITY を検証します。検証に失敗した要求は応答せずに破棄します（RFC 8445 §7.3）。

## 2. 修正前の問題と修正後の仕組み

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font:13px/1.5 sans-serif">
<div style="border:1px solid #c0392b;border-radius:6px;padding:10px">
<b style="color:#c0392b">Before（SPED なし）</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>攻撃者が <code>USERNAME="x"</code>・<code>PRIORITY=0xffffffff</code>・署名なしの Binding Request を送る</li>
<li><code>handleBindingRequest</code>: 検証せず、一致する世代がなければ <code>this.localPassword</code> で処理を続ける</li>
<li><code>ensureIncomingPair</code>: 攻撃者の PRIORITY で peer-reflexive candidate とペアを作り、triggered check を送る</li>
<li>攻撃者が check を正規の相手へ中継し、応答を戻す</li>
<li><code>checkComplete</code>: 優先度最大のペアが選択され、通信が攻撃者を経由する</li>
</ol>
</div>
<div style="border:1px solid #27ae60;border-radius:6px;padding:10px">
<b style="color:#27ae60">After（全経路）</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>同じ Binding Request が届く</li>
<li><code>bindingRequestPassword</code>: USERNAME が <code>localUfrag:remoteUfrag</code> で、<code>localUfrag</code> が現在・provisional・<code>userHistory</code> のいずれかに一致するか確認する。<b style="color:#27ae60">不一致なら破棄</b></li>
<li><code>parseMessage(data, password)</code> で MESSAGE-INTEGRITY を検証する。<b style="color:#27ae60">失敗なら破棄</b></li>
<li>検証済みの要求だけが、役割衝突・フィルター・<code>ensureIncomingPair</code>・early check に進む</li>
<li>攻撃者のペアは作られず、選択中のペアは変わらない</li>
</ol>
</div>
</div>

<p style="font:12px sans-serif;color:#666">図: 同じ攻撃入力に対する処理の流れ。赤は検証なしで状態が変わる経路、緑は検証で止まる経路。</p>

## 3. 主要変更

- 認証の本体: [packages/ice/src/ice.ts:1484](review-file:packages/ice/src/ice.ts:1484)。SPED のときだけ行っていた USERNAME と MESSAGE-INTEGRITY の検証を全経路に広げました。差分は [packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:1484) です。Binding 以外のメソッドも、ローカルのパスワードで署名した 400 を返さず破棄します。
- パスワード解決: [packages/ice/src/ice.ts:1599](review-file:packages/ice/src/ice.ts:1599)（`bindingRequestPassword`）。USERNAME に `:` がない場合と、どの世代にも一致しない場合は `undefined` を返します。`Object.hasOwn` で `userHistory` を引き、プロトタイプ経由の一致を防ぎます。
- 「認証済みペア」の前提を明記: [packages/ice/src/ice.ts:3698](review-file:packages/ice/src/ice.ts:3698)、[packages/ice/src/internal/datagram.ts](review-diff:packages/ice/src/internal/datagram.ts:44)、[packages/ice/src/provisional.ts](review-diff:packages/ice/src/provisional.ts:672)。`requestsReceived` に届くのは検証済みの要求だけなので、`isAuthenticatedHandshakePair`（SEC-10）はそのまま正しくなります。ロジックの変更はなく、コメントのみです。
- ドキュメント（再レビューでの修正）: [changelog.md](review-diff:changelog.md:3)、[packages/ice/README.md](review-diff:packages/ice/README.md:86)、[packages/webrtc/README.md](review-diff:packages/webrtc/README.md:63)、[packages/ice/src/internal/sped-bind.ts](review-diff:packages/ice/src/internal/sped-bind.ts:52)、生成物の `doc/` と `packages/*/doc`。「SPED のときだけ検証する」「未検証である」と書かれていた箇所を、新しい挙動に合わせました。
- テスト: [packages/ice/tests/ice/binding-request-auth.test.ts](review-file:packages/ice/tests/ice/binding-request-auth.test.ts)（攻撃の回帰、署名なし・誤署名・不明な世代・`:` なしの各ケース、正規接続の継続）、[packages/ice/tests/utils.ts](review-file:packages/ice/tests/utils.ts)、[packages/webrtc/tests/transport/iceBindingAuth.test.ts](review-file:packages/webrtc/tests/transport/iceBindingAuth.test.ts)。既存の [packages/ice/tests/ice/ice.test.ts](review-diff:packages/ice/tests/ice/ice.test.ts) と [packages/ice/tests/sped/auth.test.ts](review-diff:packages/ice/tests/sped/auth.test.ts) は、新しい挙動に合わせて調整しました。

## 4. 判断理由

- 失敗した要求への応答: RFC 8489 §9.1.3 は 400 / 401 を返すとしています。しかし、ポートに誰でも到達でき、送信元も偽装できるため、応答すると第三者への反射に使えます（SEC-19）。SPED 経路がすでに黙って破棄していたので、それに揃えました。changelog とコードのコメントに理由を書いています。
- 状態の蓄積上限（`earlyChecks`、peer-reflexive candidate、checklist）は、チケットの推奨どおり今回は扱いません。パスワードを知らない第三者による蓄積は止まりますが、正規の相手による蓄積は SEC-19 の残りとして別チケットです。

## 5. レビュアーが確認すべき点・リスク

- 互換性: MESSAGE-INTEGRITY がない相手、USERNAME に `:` がない相手（RFC 5245 以前の Google ICE）とは接続できなくなります。ブラウザ、Pion、libwebrtc 系、過去の werift は影響を受けないと changelog に書いています。この互換性の主張は changelog の記述に基づくもので、この文書では実機での相互接続を確認していません。
- 公開 API の型は変わらず、`filterStunResponse` の説明が「認証済みの要求に対して呼ばれる」に変わっただけです。呼ばれる条件が狭まるため、このコールバックで未認証の要求を観測していた利用者には挙動の変化になります。
- 未確認: チケットの「被害側が controlled 側の場合」は、今回の調査範囲では確かめていません。ただし、検証は役割に関係なく全要求に適用されます。
- 再レビューの指摘にあった Firefox の dirty な実行記録は、今回の base からの差分には含まれていません。clean HEAD での Firefox 実行記録の有無は、この文書の作成時には再確認していません。

## 6. 検証結果

この文書の作成では、差分とチケットを読んだだけで、テストやビルドは実行していません。以下は、実行した結果を確認していない項目です。

- `npm run type`、`npm run test:small`、`npm run doc:check`: 未実行（この文書作成の範囲外）
- Firefox / Chrome との E2E、Pion との相互接続: 未実行

テストの結果はチケットのレビュー記録と CI の結果を参照してください。
