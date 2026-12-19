---
ide:
  viewer: review-document
  version: 1
  title: "Sans-I/O 対応の拡大（波 0〜3）レビュー解説"
  dock: right
  baseCommit: "3b85652c953a0ccc2b4dedf9a783e0353bb03eaa"
---
# Sans-I/O 対応の拡大（波 0〜3）レビュー解説

## 1. 概要

`// werift:sans-io` マーカー付きのファイルを 109 件から 187 件に増やしました（+78）。scriptc を 0.4.11 から 0.6.0 に上げ、`node:net` と `debug` への依存を外し、`Object.assign` や継承の書き方など scriptc `--lib` が lower できない箇所を書き換えて実現しています。

最新のレビュー指摘（`3b85652c9`）にも対応済みです。`Red.deSerialize` の公開シグネチャを `Buffer | ArrayBuffer` の union に戻しました。props コンストラクタは `Object.keys` で判定し、旧 `Object.assign` と同じく列挙可能な own プロパティだけをコピーします。

公開 API への影響は `changelog.md` の Unreleased に記録しています。波 4（暗号 provider）と波 5（構造変更）、および 6 件の見送りは本チケットの対象外です。

## 2. 全体マップ

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same{stroke:var(--review-muted);fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
</style>
<svg class="map" viewBox="0 0 640 190" role="img" aria-label="波 0 から波 3 の依存関係">
  <defs>
    <marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box"><rect x="10" y="20" width="140" height="44" rx="6"/><text x="20" y="38">① 波 0 scriptc 0.6.0</text><text x="20" y="54">scriptc.mjs:36</text></g>
  <g class="box"><rect x="180" y="20" width="140" height="44" rx="6"/><text x="190" y="38">② 波 3 ip.ts</text><text x="190" y="54">common/src/ip.ts</text></g>
  <g class="box"><rect x="350" y="20" width="140" height="44" rx="6"/><text x="360" y="38">③ 波 1 rtp.ts 連鎖</text><text x="360" y="54">rtp/src/rtp/rtp.ts</text></g>
  <g class="box"><rect x="500" y="20" width="130" height="44" rx="6"/><text x="510" y="38">④ 波 2 sansio.ts</text><text x="510" y="54">rtp/src/sansio.ts</text></g>
  <g class="box"><rect x="180" y="110" width="200" height="44" rx="6"/><text x="190" y="128">⑤ facade 7 個で判定</text><text x="190" y="144">tools/sans-io/scriptc/</text></g>
  <path class="same" d="M150 42H180" marker-end="url(#a1)"/>
  <path class="same" d="M320 42H350" marker-end="url(#a1)"/>
  <path class="added" d="M490 42H500" marker-end="url(#a1)"/>
  <path class="added" d="M280 64V110" marker-end="url(#a1)"/>
  <path class="added" d="M420 64V90H340V110" marker-end="url(#a1)"/>
  <path class="added" d="M565 64V90H380" marker-end="url(#a1)"/>
  <text x="440" y="106">マーカー付きだけ通す</text>
</svg>

波 3 の `ip.ts` を波 2 より先に足すのは、波 2 の `normalizeFamilyNodeV18` の移動先になるためです。

## 3. 変更ごとの章

### 3.1 波 0: scriptc 0.6.0 と `binaryData.encode`

結論: `SCRIPTC_VERSION` を `"0.6.0"` にし、`encode` を `decode` と同じ generic 形にしました。出力バイト列は変わりません。

① [tools/sans-io/scriptc.mjs:36](review-diff:tools/sans-io/scriptc.mjs:36) で版を上げています。0.6.0 は `performance.timeOrigin` と `createHmac` を `--lib` で通しますが、`createCipheriv` は SC4005 のままです。

② [packages/common/src/binaryData.ts:182](review-diff:packages/common/src/binaryData.ts:182) の `encodeCommon` は、`DataType` を再帰的な union の値として持つと SC4005 になっていました。`<S extends TypeOrSchema>(obj, typeOrSchema: S)` に変えて回避しています。

確認: `npm run sans-io:scriptc` が既存 109 件と facade 7 個を通ることで確認しました。

### 3.2 波 3: 純粋な IP 判定

結論: `node:net` の `isIPv4` / `isIPv6` を、マーカー付きの純粋関数に置き換えました。

<style>
.ipf text{font:12px var(--review-mono);fill:currentColor}
.ipf .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.ipf .same{stroke:var(--review-muted);fill:none}
.ipf .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.ipf .added{stroke:var(--review-success);stroke-width:2;fill:none}
</style>
<svg class="ipf" viewBox="0 0 600 190" role="img" aria-label="IP 判定の Before / After">
  <defs>
    <marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box"><rect x="10" y="20" width="170" height="44" rx="6"/><text x="20" y="38">① ice / sdp / stun</text><text x="20" y="54">isIPv4 / isIPv6 呼び出し</text></g>
  <g class="box"><rect x="220" y="100" width="150" height="44" rx="6"/><text x="230" y="118">② node:net</text><text x="230" y="134">実行時 import</text></g>
  <g class="box"><rect x="420" y="20" width="170" height="44" rx="6"/><text x="430" y="38">③ common/src/ip.ts:25</text><text x="430" y="54">isIPv4 / isIPv6</text></g>
  <path class="removed" d="M95 64V122H220" marker-end="url(#a2)"/>
  <path class="added" d="M180 42H420" marker-end="url(#a2)"/>
  <g transform="translate(10 160)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

① 呼び出し元は ice の `candidate.ts` / `resolveHostAddresses.ts` / `defaultRoute.ts`、ice-server の `stun/ip.ts`、webrtc の `sdp.ts` / `iceCandidateAttribute.ts` です。いずれも `common` の Sans-I/O barrel か `network.ts` 経由で読みます。

② `node:net` の実行時 import は `packages/*/src` から無くなりました。

③ [packages/common/src/ip.ts:25](review-diff:packages/common/src/ip.ts:25) と [packages/common/src/ip.ts:30](review-diff:packages/common/src/ip.ts:30) が判定本体です。`normalizeFamilyNodeV18` もここへ移し、[packages/common/src/network.ts](review-diff:packages/common/src/network.ts) から re-export して既存の import 先を保ちます。

確認: [packages/common/tests/ip.test.ts](review-file:packages/common/tests/ip.test.ts) の例示と、[packages/ice/tests/pbt/ipAddress/ipAddressProperty.test.ts](review-file:packages/ice/tests/pbt/ipAddress/ipAddressProperty.test.ts) の `node:net` との一致 property test（300 tests）です。

### 3.3 波 1・波 2: RTP と RTCP の書き換え

結論: scriptc が lower できない書き方を、挙動を変えずに明示的なコードへ置き換え、ログは callback で注入しました。

<style>
.rtpf text{font:12px var(--review-mono);fill:currentColor}
.rtpf .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.rtpf .same{stroke:var(--review-muted);fill:none}
.rtpf .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.rtpf .added{stroke:var(--review-success);stroke-width:2;fill:none}
</style>
<svg class="rtpf" viewBox="0 0 620 200" role="img" aria-label="props コンストラクタとログの Before / After">
  <defs>
    <marker id="a3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box"><rect x="10" y="20" width="160" height="44" rx="6"/><text x="20" y="38">① new RtpHeader(props)</text><text x="20" y="54">rtp.ts:113</text></g>
  <g class="box"><rect x="230" y="100" width="160" height="44" rx="6"/><text x="240" y="118">② Object.assign</text><text x="240" y="134">scriptc で lower 不可</text></g>
  <g class="box"><rect x="430" y="20" width="170" height="44" rx="6"/><text x="440" y="38">③ Object.keys(props)</text><text x="440" y="54">宣言フィールドだけ代入</text></g>
  <path class="removed" d="M90 64V122H230" marker-end="url(#a3)"/>
  <path class="added" d="M170 42H430" marker-end="url(#a3)"/>
  <text x="250" y="36">own かつ enumerable のみ</text>
  <g transform="translate(10 165)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

① [packages/rtp/src/rtp/rtp.ts:113](review-diff:packages/rtp/src/rtp/rtp.ts:113) の `RtpHeader` コンストラクタです。省略したフィールドは既定値を保ち、own で列挙可能な `undefined` はそのまま代入します。

② `Object.assign` は宣言していないプロパティもコピーしていました。これは [changelog.md](review-diff:changelog.md) に互換性の変更として書いています。継承プロパティと非列挙プロパティはもともとコピーされず、今も同じです。

③ 同じ書き換えを RTCP（[header.ts](review-diff:packages/rtp/src/rtcp/header.ts)、[sr.ts](review-diff:packages/rtp/src/rtcp/sr.ts)、[rr.ts](review-diff:packages/rtp/src/rtcp/rr.ts)、[sdes.ts](review-diff:packages/rtp/src/rtcp/sdes.ts)、[twcc.ts](review-diff:packages/rtp/src/rtcp/rtpfb/twcc.ts) ほか）と、webrtc の [parameters.ts](review-diff:packages/webrtc/src/media/parameters.ts) に適用しています。

そのほかの変更は次のとおりです。

- `RtpHeader.deSerialize`: CSRC を 1 回だけ読み、配列に要素型を付けました（[rtp.ts:141](review-diff:packages/rtp/src/rtp/rtp.ts:141)）。
- `RtpPacket.clone()`: ヘッダーだけ別インスタンスにし、`csrc` / `extensions` / `payload` は共有します（[rtp.ts:392](review-diff:packages/rtp/src/rtp/rtp.ts:392)）。
- codec の `packetize`: 基底に optional な第 3 引数 `options` を足し、各 override と型を揃えました（[base.ts:41](review-diff:packages/rtp/src/codec/base.ts:41)）。
- ログ: `debug` の代わりに optional callback を受けます（例: [reassembler.ts:52](review-diff:packages/dtls/src/record/message/reassembler.ts:52)）。werift 内部の呼び出し側は従来の namespace の `debug` を渡すので、`DEBUG=werift*` の出力は変わりません。
- barrel: [packages/rtp/src/sansio.ts](review-file:packages/rtp/src/sansio.ts) と [packages/webrtc/src/imports/rtpSansIo.ts](review-file:packages/webrtc/src/imports/rtpSansIo.ts) を新設しました。マーカー付きモジュールだけを re-export し、`rtp/src/index.ts` の `import "buffer"` と package の `exports` は変えていません。

確認: [packages/rtp/tests/rtp/packetSansIo.test.ts](review-file:packages/rtp/tests/rtp/packetSansIo.test.ts)、[packages/rtp/tests/rtcp/rtcp.test.ts](review-file:packages/rtp/tests/rtcp/rtcp.test.ts)、[packages/rtp/tests/srtp/packet.test.ts](review-file:packages/rtp/tests/srtp/packet.test.ts) です。

### 3.4 再レビュー指摘（`3b85652c9`）への対応

結論: 2 件とも直し、再発を防ぐ検査を足しました。

① [packages/rtp/src/rtp/red/packet.ts:29](review-diff:packages/rtp/src/rtp/red/packet.ts:29) の `Red.deSerialize` は、別々の overload が `Buffer | ArrayBuffer` の union 引数を受けられず、従来の呼び出しがコンパイルできなくなっていました。公開宣言を union 1 本に戻し、実装だけ `unknown` にしました。[packages/rtp/tools/publicTypes/consumer.ts:45](review-diff:packages/rtp/tools/publicTypes/consumer.ts:45) が union 型の変数を渡して検査します。

② `"x" in props` は継承プロパティや非列挙プロパティも拾うため、`Object.create({ payloadType: 96 })` を渡すと既定値 0 の代わりに 96 になっていました。`Object.keys(props)` に替えて元の意味を戻しています。対象は 18 ファイル（32 クラス）です。

③ 回帰検出として、own / inherited、enumerable / non-enumerable、`undefined` を生成し、旧 `Object.assign` の結果と比べる property test を rtp / dtls / webrtc に足しました。[packages/rtp/tests/pbt/constructorProps/constructorPropsProperty.test.ts](review-file:packages/rtp/tests/pbt/constructorProps/constructorPropsProperty.test.ts) が代表で、`tests/pbt/suites.ts` に登録して `pbt:deep` の対象にしています。

## 4. 具体例の通し追跡

入力 `Object.create({ payloadType: 96 })` を `new RtpHeader(props)` に渡す場合を追います。

1. 修正前の `"payloadType" in props` は inherited の 96 を拾い、`RtpHeader.payloadType` が 96 になっていました。
2. 旧 `Object.assign` では own enumerable ではないので 0（既定値）です。
3. 現在は `Object.keys(props)` が空配列を返し、既定値 0 のままです。`Object.assign` と一致します。

## 5. 判断理由

- `Object.assign` を残す代案は、scriptc が lower できないため採りませんでした。`in` 判定も、継承・非列挙の意味が変わるため止めました。
- ログの注入は、module 状態での logger 差し替えやモンキーパッチを避け（ルート `AGENTS.md` Don't）、optional callback にしました。
- `rtp/src/index.ts` を Sans-I/O barrel にする案は、`import "buffer"` を含むので採らず、`sansio.ts` を別に足しました。
- 6 件は診断を記録して見送りました。`objectSummary.ts`（SC2020）、`extra/processor/interface.ts`（SC1090）、`jitterBufferCallback.ts` / `ntpTimeCallback.ts`（SC2008）、`srtp/session.ts`（SC1090、波 4）、webrtc `dtls-srtp.ts`（波 4）です。詳細は [docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md) の 3.5 にあります。

## 6. レビュアーが確認すべき点・リスク

- 破壊的な変更は次のとおりです。props コンストラクタは宣言済みフィールドだけをコピーします。`binaryData.encode` に型引数が増えました。`FifoQueue` は配列を受けます。`paddingByte` / `paddingBits` は範囲外で `RangeError` を投げず、そのままの値を返します。
- ログは、callback を渡さずに直接呼ぶと出なくなります。内部の呼び出しでは出力が変わりません。
- `Red.deSerialize` の公開型が変わっていないこと（`type:public`）。
- マーカーを付けたファイルが増えるため、今後の変更は `npm run sans-io:check` と `sans-io:scriptc` に縛られます。
- `doc/` と `packages/*/doc` は `npm run doc` で再生成した生成物です。同じ差分に混ざるので、手書きの変更と分けて見てください。

## 7. 検証結果

[docs/design/sans-io-followup-plan.md](review-file:docs/design/sans-io-followup-plan.md) の 7 章に記録されている結果です。このドキュメントの作成時には再実行していません。

- Node.js v24.24.0、scriptc 0.6.0。
- `npm run sans-io:check`（187 件、違反 0）と `npm run test:sans-io`（65 tests）が成功しました。
- `npm run sans-io:scriptc` が成功しました（static-only coverage で error 0、7 パッケージの `.lib.a` を生成）。
- `npm run type` と `npm run test:small` が成功しました（rtp の `type:public` と import-test を含む）。
- ice の `pbt:deep` が全 10 suite で 0 failed でした（`ipAddress` 300 tests を含む）。
- `npm run e2e`、`npm run wpt`、rtp の `test:browser`、`test:coturn` が成功しました。
- `test:pion-turn` は初回に既存のタイミングテストが 1 件落ち、単独再実行で成功しました。
- `npm run doc:check` は、生成物が未コミットの間は差分を報告します（コミット後に一致する見込みです）。
