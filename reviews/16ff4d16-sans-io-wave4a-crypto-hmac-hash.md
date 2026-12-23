---
ide:
  viewer: review-document
  version: 1
  title: "波 4a: STUN/TURN と DTLS 1.3 の Sans-I/O 化"
  dock: right
  baseCommit: "f3143782957d670ce40e64a1021acbcc09f99772"
---
# 波 4a: STUN / TURN と DTLS 1.3 の鍵導出・cookie を Sans-I/O 化

## 1. 概要

`createHmac` / `createHash` / `timingSafeEqual` の named import を、乱数と同じく静的検査では禁止せず、facade 経由の scriptc `--lib` ビルドの判定に任せる規則に変えました（2026-12-19 にユーザー承認済み）。この規則変更で閉包が閉じた ice-server・ice・dtls の 17 ファイルに `// werift:sans-io` を付け、マーカー付きは 187 件から 204 件になりました。

HMAC と hash は I/O も時刻も状態も持たない純粋な計算で、scriptc 0.6.0 の `--lib` を通ることを実測しています。provider を注入する案は、`Message` の公開シグネチャを変えるか `Message` を分割する必要があるため採りませんでした。

## 2. 全体マップ

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same{stroke:var(--review-muted);fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
</style>
<svg class="map" viewBox="0 0 640 200" role="img" aria-label="規則変更と3パッケージのマーカー追加">
  <defs>
    <marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① check.mjs の規則</text><text x="20" y="54">HMAC・hash を許可</text></g>
  <g class="box"><rect x="230" y="10" width="190" height="44" rx="6"/><text x="240" y="28">② ice-server 6 件</text><text x="240" y="44">STUN / TURN 本体</text></g>
  <g class="box"><rect x="230" y="75" width="190" height="44" rx="6"/><text x="240" y="93">③ ice 7 件</text><text x="240" y="109">re-export・SPED</text></g>
  <g class="box"><rect x="230" y="140" width="190" height="44" rx="6"/><text x="240" y="158">④ dtls 4 件</text><text x="240" y="174">HKDF・cookie</text></g>
  <g class="box"><rect x="450" y="75" width="180" height="44" rx="6"/><text x="460" y="93">⑤ facade と scriptc</text><text x="460" y="109">--lib で最終判定</text></g>
  <path class="added" d="M200 42H230" marker-end="url(#a1)"/>
  <path class="added" d="M200 50L230 95" marker-end="url(#a1)"/>
  <path class="added" d="M200 60L230 160" marker-end="url(#a1)"/>
  <path class="same" d="M420 32L450 85" marker-end="url(#a1)"/>
  <path class="same" d="M420 97H450" marker-end="url(#a1)"/>
  <path class="same" d="M420 162L450 112" marker-end="url(#a1)"/>
</svg>

## 3. 規則変更（① check.mjs）

結論: HMAC・hash・`timingSafeEqual` を許可名に加え、cipher・署名・鍵 API・namespace / default import・re-export は禁止のままにしました。

<style>
.r1 text{font:12px var(--review-mono);fill:currentColor}
.r1 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.r1 .same{stroke:var(--review-muted);fill:none}
.r1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.r1 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.r1 [data-review-link]{cursor:pointer}
</style>
<svg class="r1" viewBox="0 0 640 170" role="img" aria-label="crypto import の判定の Before / After">
  <defs>
    <marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:tools/sans-io/check.mjs:314" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① crypto の named import</text><text x="20" y="54">check.mjs:314</text></g>
  <g class="box"><rect x="250" y="20" width="170" height="44" rx="6"/><text x="260" y="38">② 静的検査を通す</text><text x="260" y="54">乱数 + HMAC・hash</text></g>
  <g class="box"><rect x="470" y="20" width="160" height="44" rx="6"/><text x="480" y="38">③ --lib ビルド</text><text x="480" y="54">落ちたら対象外</text></g>
  <g class="box"><rect x="250" y="100" width="170" height="44" rx="6"/><text x="260" y="118">④ 違反として報告</text><text x="260" y="134">cipher・署名・鍵ほか</text></g>
  <path class="same" d="M200 42H250" marker-end="url(#a2)"/>
  <path class="added" d="M420 42H470" marker-end="url(#a2)"/>
  <path class="removed" d="M110 64V122H250" marker-end="url(#a2)"/>
  <text x="20" y="100">旧: HMAC・hash もここへ</text>
  <g transform="translate(450 110)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="0" y1="30" x2="24" y2="30"/><text x="30" y="34">消えた経路</text>
    <line class="added" x1="0" y1="50" x2="24" y2="50"/><text x="30" y="54">足した経路</text>
  </g>
</svg>

① [tools/sans-io/check.mjs:314](review-diff:tools/sans-io/check.mjs:314) の `isLibJudgedCryptoImport` は、named import の全名が `LIB_JUDGED_CRYPTO_EXPORTS`（[tools/sans-io/check.mjs:117](review-file:tools/sans-io/check.mjs:117)、乱数集合と HMAC・hash 集合の和）に含まれるときだけ true を返します。許可名と禁止名が混在した import は従来どおり違反です。

②〜④ 判定は呼び出し側の [tools/sans-io/check.mjs:653](review-diff:tools/sans-io/check.mjs:653) で行い、違反メッセージも「randomness, HMAC and hash」に直しています。ルート [AGENTS.md](review-diff:AGENTS.md) の Do 14 も同じ内容に更新しました。

確認方法: [tools/sans-io/check.test.mjs:430](review-diff:tools/sans-io/check.test.mjs:430) が許可例、[tools/sans-io/check.test.mjs:455](review-diff:tools/sans-io/check.test.mjs:455) が拒否例です。[tools/sans-io/check.property.test.mjs](review-diff:tools/sans-io/check.property.test.mjs) に C1（import の形の property）も足しました。

## 4. 局所修正（挙動は変えない、② ice-server）

結論: scriptc 0.6.0 が受け付けない書き方を 4 か所だけ直し、TypeScript 上の型と挙動は保っています。

<style>
.r2 text{font:12px var(--review-mono);fill:currentColor}
.r2 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.r2 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.r2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.r2 [data-review-link]{cursor:pointer}
</style>
<svg class="r2" viewBox="0 0 640 220" role="img" aria-label="4つの局所修正の Before / After">
  <defs>
    <marker id="a3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/ice-server/src/stun/message.ts:369" tabindex="0"><rect x="10" y="10" width="200" height="44" rx="6"/><text x="20" y="28">① Message.setAttribute</text><text x="20" y="44">message.ts:369</text></g>
  <g class="box" data-review-link="review-diff:packages/ice-server/src/turn/protocol.ts:1077" tabindex="0"><rect x="10" y="80" width="200" height="44" rx="6"/><text x="20" y="98">② PASSWORD-ALGORITHMS</text><text x="20" y="114">protocol.ts:1077</text></g>
  <g class="box" data-review-link="review-diff:packages/ice-server/src/turn/protocol.ts:1023" tabindex="0"><rect x="10" y="150" width="200" height="44" rx="6"/><text x="20" y="168">③ getPassword 呼び出し</text><text x="20" y="184">protocol.ts:1023</text></g>
  <g class="box" data-review-link="review-diff:packages/ice-server/src/stun/rawAttributeValue.ts:13" tabindex="0"><rect x="380" y="80" width="250" height="44" rx="6"/><text x="390" y="98">④ getRawAttributeValue</text><text x="390" y="114">rawAttributeValue.ts:13</text></g>
  <path class="removed" d="M210 32H300" marker-end="url(#a3)"/><text x="215" y="26">return super…</text>
  <path class="added" d="M210 40L300 40" marker-end="url(#a3)"/><text x="215" y="56">super…; return this</text>
  <path class="removed" d="M210 102H300" marker-end="url(#a3)"/><text x="215" y="96">equals</text>
  <path class="added" d="M210 110H300" marker-end="url(#a3)"/><text x="215" y="124">Buffer.compare</text>
  <path class="removed" d="M210 172H300" marker-end="url(#a3)"/><text x="215" y="166">直接呼び出し</text>
  <path class="added" d="M210 180H300" marker-end="url(#a3)"/><text x="215" y="194">this.getPassword?.()</text>
  <path class="removed" d="M300 102H380" marker-end="url(#a3)"/>
  <path class="added" d="M300 110H380" marker-end="url(#a3)"/>
  <text x="305" y="96">Message → 構造型</text>
</svg>

① [packages/ice-server/src/stun/message.ts:369](review-diff:packages/ice-server/src/stun/message.ts:369): `super.setAttribute()` の戻り値を返すと、scriptc は基底クラス型として扱い `Message` の位置に置けません（SC1090）。呼び出してから `this` を返す形にしました。同じインスタンスです。

② [packages/ice-server/src/turn/protocol.ts:1077](review-diff:packages/ice-server/src/turn/protocol.ts:1077): `Buffer.equals` には lowering がない（SC2020）ため `Buffer.compare(...) !== 0` にしました。

③ [packages/ice-server/src/turn/protocol.ts:223](review-diff:packages/ice-server/src/turn/protocol.ts:223) と [packages/ice-server/src/turn/protocol.ts:1023](review-diff:packages/ice-server/src/turn/protocol.ts:1023): callback の field を直接呼ぶと SC4005 になるため、field を optional にして optional call にしました。未指定時に `undefined` になる点は従来と同じです。`TurnServerProtocolOptions` の型は変えていません。

④ [packages/ice-server/src/stun/rawAttributeValue.ts:13](review-diff:packages/ice-server/src/stun/rawAttributeValue.ts:13): 引数を `{ rawAttributes }` の構造型にしました（`import type` したクラスの引数は SC2009）。barrel からは export されていない関数です。

ほかに [packages/ice/src/turn/credentialMessage.ts](review-diff:packages/ice/src/turn/credentialMessage.ts) の JSDoc を、「ビルドできないので分けた」から「分割は公開 import 先を保つために残す」に直しました。

確認方法: [packages/ice-server/tests/wire-order.test.ts](review-diff:packages/ice-server/tests/wire-order.test.ts)（同一インスタンスと wire 順序、構造型の引数）、[packages/ice-server/tests/turn-long-term-credential.test.ts](review-diff:packages/ice-server/tests/turn-long-term-credential.test.ts)（`getPassword` 未指定と PASSWORD-ALGORITHMS の echo）、[packages/ice/tests/stun/wire-order.test.ts](review-diff:packages/ice/tests/stun/wire-order.test.ts) です。

## 5. マーカー追加と facade（②③④⑤）

結論: 17 ファイルは 1 行目にマーカーと空行を足しただけで、実装は変えていません。

- ice-server（6）: [packages/ice-server/src/protocol.ts](review-diff:packages/ice-server/src/protocol.ts)、`stun/message.ts`、`stun/rawAttributeValue.ts`、`turn/auth.ts`、`turn/frame.ts`、`turn/protocol.ts`
- ice（7）: `stun/message.ts`・`stun/rawAttributeValue.ts`・`turn/frame.ts`（ice-server の re-export）、`turn/credentialMessage.ts`、`sped/draft00/{index,mtu,session}.ts`
- dtls（4）: [packages/dtls/src/cipher/tls13/hkdf.ts](review-diff:packages/dtls/src/cipher/tls13/hkdf.ts)、`cipher/tls13/keySchedule.ts`、`engine/v1_3/transcript.ts`、`handshake/extensions/cookie.ts`

⑤ マーカーの可否は facade の `--lib` で決まるため、各パッケージの facade に呼び出しを足しました。ice-server は 13 → 25 export（[tools/sans-io/scriptc/ice-server.entry.mts](review-diff:tools/sans-io/scriptc/ice-server.entry.mts)）、ice は 14 → 21（[tools/sans-io/scriptc/ice.entry.mts](review-diff:tools/sans-io/scriptc/ice.entry.mts)）、dtls は 44 → 49（[tools/sans-io/scriptc/dtls.entry.mts](review-diff:tools/sans-io/scriptc/dtls.entry.mts)）です。対応する `*.exports.json` も一致させています。

## 6. 具体例の通し追跡

署名付き Binding request を例にします。facade の入力バイト列が `parseMessage(data, key)` で `Message`（②）になり、`setAttribute` の連鎖（4 章①）で属性が付き、`addIntegrity` が `createHmac`（3 章で許可）で MESSAGE-INTEGRITY を計算し、`addFingerprint` 後の bytes を返します。この経路が `--lib` で通ることを facade が確かめます。

## 7. 判断理由

- provider 注入案は採らない。`Message` の公開メソッドが内部で HMAC を使うので、公開シグネチャの変更か分割が必要になり、`StunServerProtocol` / `TurnServerProtocol` もそのままではマーカー付きにならない。module 状態での差し替えは Don't で禁止されている。
- 見送った 4 ファイル（dtls `alert.ts`・`record/builder.ts`、ice `exceptions.ts`・`candidateError.ts`）は、static-only coverage で SC2009 / SC1090 などの診断が残るためマーカーを付けず、波 5 の対象として [docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md:324) に記録した。
- SRTP と dtls の cipher・署名は `createCipheriv` が 0.6.0 でも SC4005 のため波 4b に残した。

## 8. レビュアーが確認すべき点・リスク

- 規則緩和の範囲が 3 つの named export に収まっているか（[tools/sans-io/check.mjs:87](review-file:tools/sans-io/check.mjs:87)）。
- `getPassword` の field を optional にしたことで、未指定時の認証失敗が従来と同じか（テストあり）。
- 公開 API のシグネチャは変えていない。生成 doc に差は出ていない（`doc:check` 成功と記録）。
- 同じ diff に `examples/` の `package-lock.json` の変更が含まれるが、これはベースの差であり本件の変更ではない。

## 9. 検証結果

以下は [docs/design/sans-io-followup-plan.md:339](review-file:docs/design/sans-io-followup-plan.md:339) の記録によるものです。この文書の作成中に再実行したものはありません。

- `npm run sans-io:check` 成功（204 件、違反 0）、`npm run test:sans-io` 成功（86 tests）。
- `npm run sans-io:scriptc` 成功（204 件と facade 7 個で error 0、7 パッケージの `.lib.a` 生成）。
- `npm run type`、ice-server（93 tests）・ice（3450 tests）・dtls（2749 tests）、`npm run test:small` 成功。
- `test:coturn` 成功。`test:pion-turn` は初回に既知の不安定なテスト 1 件が落ち、単独実行の結果は計画文書に記録されている。
- `npm run e2e`、`npm run doc` と `npm run doc:check` 成功。
