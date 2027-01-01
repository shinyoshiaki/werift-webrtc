---
ide:
  viewer: review-document
  version: 1
  title: "VP9 / AV1 キーフレーム自動判定の解説"
  dock: right
  baseCommit: "23cdaae6eff33875be1e15cf71a00a6ec28dd85e"
  lineBase:
    ".": "23cdaae6eff33875be1e15cf71a00a6ec28dd85e"
---
# VP9 / AV1: キーフレーム情報を省略しても再生できるようにする変更

## 概要

`Vp9Packetizer` と `Av1Packetizer` は、呼び出し側がキーフレーム情報を渡さないと、フレーム自体を読んでキーフレームを判定するようになりました。以前は VP9 の全フレームが P=1、AV1 の全 temporal unit が N=0 で送られ、ブラウザがキーフレームを待ち続けて映像が出ませんでした。あわせて、判定に使う `parseVp9FrameHeader()` と `parseAv1FrameHeader()` を `werift-rtp` / `werift` の公開 API に追加しています。

明示指定した値は、従来どおりフレームの内容より優先されます。

差分の範囲は `2f9b61268..495aa0c6e` です。大部分は生成ドキュメントとテストで、実装の中心は 2 ファイルです。

| 変更 | 中心のファイル | 章 |
| --- | --- | --- |
| VP9 のヘルパーと P ビットのデフォルト | `packages/rtp/src/codec/vp9.ts` | 1 |
| AV1 のヘルパーと N ビットのデフォルト | `packages/rtp/src/codec/av1.ts` | 2 |
| E2E、Sans-I/O ファサード、ドキュメント | `e2e/`、`tools/`、README | 3 |

## 1. VP9: 指定がなければ uncompressed header から P を決める

**結論: 無指定で正しい key フレームを渡した場合だけ、P が 1 から 0 に変わります。**

<style>
.flow{width:100%;max-width:660px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 250" role="img" aria-label="Vp9Packetizer の P ビット決定の変更前後">
<defs><marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/rtp/src/codec/vp9.ts:395" tabindex="0"><rect x="10" y="30" width="180" height="44" rx="6"/><text x="20" y="48">① packetize</text><text x="20" y="64">vp9.ts:395</text></g>
<g class="box"><rect x="440" y="30" width="190" height="44" rx="6"/><text x="450" y="48">② 指定値で P を決定</text><text x="450" y="64">key 0 / delta 1</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/codec/vp9.ts:280" tabindex="0"><rect x="220" y="140" width="200" height="44" rx="6"/><text x="230" y="158">③ parseVp9FrameHeader</text><text x="230" y="174">vp9.ts:280</text></g>
<g class="box"><rect x="470" y="110" width="160" height="44" rx="6"/><text x="480" y="128">④ P=0</text><text x="480" y="144">key</text></g>
<g class="box"><rect x="470" y="175" width="160" height="44" rx="6"/><text x="480" y="193">⑤ P=1</text><text x="480" y="209">それ以外</text></g>
<path class="same" d="M190 52H440" marker-end="url(#a1)"/><text x="270" y="44">指定あり</text>
<path class="added" d="M100 74V162H220" marker-end="url(#a1)"/><text x="108" y="154">指定なし</text>
<path class="added" d="M420 154L470 134" marker-end="url(#a1)"/>
<path class="same" d="M420 172L470 196" marker-end="url(#a1)"/>
<path class="removed" d="M60 74V215H470" marker-end="url(#a1)"/><text x="130" y="232">指定なし → 常に false（削除）</text>
<line class="same" x1="10" y1="12" x2="34" y2="12"/><text x="40" y="16">変わらない</text>
<line class="removed" x1="150" y1="12" x2="174" y2="12"/><text x="180" y="16">消えた経路</text>
<line class="added" x1="290" y1="12" x2="314" y2="12"/><text x="320" y="16">足した経路</text>
</svg>

① [packages/rtp/src/codec/vp9.ts:395](review-diff:packages/rtp/src/codec/vp9.ts:395) で優先順位を組み立てます。順序は `frameType`、呼び出しの `isKeyframe`、コンストラクタの `isKeyframe`、自動判定です。コンストラクタの値は `?? false` をやめて `boolean | undefined` のまま持つため、「明示した `false`」と「未指定」を区別できます。

② 指定がある場合はヘッダーを読みません。ヘッダーと矛盾する値でも指定が勝ちます。

③ [packages/rtp/src/codec/vp9.ts:280](review-diff:packages/rtp/src/codec/vp9.ts:280) は先頭フレームの uncompressed header だけを読みます。profile 3 は予約ビットの分だけ後続の位置がずれるため、固定マスクではなくビット単位で読んでいます。

④⑤ `key` だけが P=0 です。`intra-only`、`inter`、`show-existing`、判定不能（`undefined`）は P=1 で、判定できないデータも例外にせず送ります。

確認方法は [packages/rtp/tests/codec/vp9.test.ts:237](review-file:packages/rtp/tests/codec/vp9.test.ts:237)（ヘルパー）と [packages/rtp/tests/codec/vp9.test.ts:334](review-file:packages/rtp/tests/codec/vp9.test.ts:334)（デフォルトと優先順位）です。GStreamer `rtpvp9pay` の P ビットと一致することも確かめています。

読み順は [vp9.ts:280](review-diff:packages/rtp/src/codec/vp9.ts:280)、次に [vp9.ts:395](review-diff:packages/rtp/src/codec/vp9.ts:395) です。

## 2. AV1: 表示される key と Sequence Header がそろえば N=1

**結論: 無指定で、表示される key フレームと Sequence Header OBU が同じ temporal unit にある場合だけ、N が 0 から 1 に変わります。**

<svg class="flow" viewBox="0 0 660 260" role="img" aria-label="Av1Packetizer の N ビット決定の変更前後">
<defs><marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/rtp/src/codec/av1.ts:665" tabindex="0"><rect x="10" y="30" width="190" height="44" rx="6"/><text x="20" y="48">① Sequence Header あり</text><text x="20" y="64">av1.ts:665</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/codec/av1.ts:763" tabindex="0"><rect x="270" y="30" width="160" height="44" rx="6"/><text x="280" y="48">② isKeyframe</text><text x="280" y="64">av1.ts:763</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/codec/av1.ts:527" tabindex="0"><rect x="250" y="140" width="210" height="44" rx="6"/><text x="260" y="158">③ parseFirstFrameHeader</text><text x="260" y="174">av1.ts:527</text></g>
<g class="box"><rect x="510" y="110" width="140" height="44" rx="6"/><text x="520" y="128">④ N=1</text><text x="520" y="144">表示される key</text></g>
<g class="box"><rect x="510" y="180" width="140" height="44" rx="6"/><text x="520" y="198">⑤ N=0</text><text x="520" y="214">それ以外</text></g>
<path class="same" d="M200 52H270" marker-end="url(#a2)"/>
<path class="added" d="M320 74V140" marker-end="url(#a2)"/><text x="232" y="110">指定なし</text>
<path class="added" d="M460 154L510 134" marker-end="url(#a2)"/>
<path class="same" d="M460 174L510 198" marker-end="url(#a2)"/>
<path class="removed" d="M415 74V100H490V205H510" marker-end="url(#a2)"/><text x="425" y="94">常に false（削除）</text>
<path class="same" d="M100 74V235H580V224" marker-end="url(#a2)"/><text x="110" y="228">Sequence Header なし</text>
<line class="same" x1="10" y1="12" x2="34" y2="12"/><text x="40" y="16">変わらない</text>
<line class="removed" x1="150" y1="12" x2="174" y2="12"/><text x="180" y="16">消えた経路</text>
<line class="added" x1="290" y1="12" x2="314" y2="12"/><text x="320" y="16">足した経路</text>
</svg>

① [packages/rtp/src/codec/av1.ts:665](review-diff:packages/rtp/src/codec/av1.ts:665) では、`startsNewCodedVideoSequence` の指定があればそれをそのまま使います。指定がなければ、Sequence Header の有無を先に見て、ある場合だけキーフレームかどうかを調べます。

② [packages/rtp/src/codec/av1.ts:763](review-diff:packages/rtp/src/codec/av1.ts:763) の優先順位は VP9 と同じです。指定がある場合は N をその値で決めます（図では省略しています）。

③ [packages/rtp/src/codec/av1.ts:527](review-diff:packages/rtp/src/codec/av1.ts:527) は最初の Frame Header / Frame OBU を読みます。`reduced_still_picture_header=1` の場合、該当ビットが存在しないため常に「表示される key」とします。

④⑤ 非表示の key（forward key frame）、`inter`、`intra-only`、`switch`、`show-existing`、判定不能は N=0 です。

公開ヘルパー [packages/rtp/src/codec/av1.ts:501](review-diff:packages/rtp/src/codec/av1.ts:501) は、途中で切れた OBU などの例外を内部で受けて `undefined` を返します。packetizer 側が不正な OBU 列で例外を投げる動作は変えていません。

確認方法は [packages/rtp/tests/codec/av1.test.ts:537](review-file:packages/rtp/tests/codec/av1.test.ts:537) 以降です。

読み順は [av1.ts:527](review-diff:packages/rtp/src/codec/av1.ts:527)、[av1.ts:501](review-diff:packages/rtp/src/codec/av1.ts:501)、[av1.ts:763](review-diff:packages/rtp/src/codec/av1.ts:763)、[av1.ts:665](review-diff:packages/rtp/src/codec/av1.ts:665) です。

## 3. 周辺の変更

- E2E: [e2e/server/codecRtpUtils.ts:422](review-diff:e2e/server/codecRtpUtils.ts:422) に、packetizer へオプションを渡さない経路を追加しました。[e2e/tests/mediachannel/codecRtp.test.ts:341](review-diff:e2e/tests/mediachannel/codecRtp.test.ts:341) で `packetize_auto_vp9` / `packetize_auto_av1` を実行します。
- Sans-I/O: [tools/sans-io/scriptc/rtp.entry.mts:709](review-diff:tools/sans-io/scriptc/rtp.entry.mts:709) と [tools/sans-io/scriptc/rtp.entry.mts:819](review-diff:tools/sans-io/scriptc/rtp.entry.mts:819) から、新ヘルパーと自動判定の経路を呼びます。
- ドキュメント: [packages/rtp/README.md:399](review-diff:packages/rtp/README.md:399) に優先順位と制限を追記し、[changelog.md:9](review-diff:changelog.md:9) を Behavior changes に載せました。`doc/` と `packages/rtp/doc/` は再生成です。
- テストベクタ: ffmpeg で生成した小さい実フレームと、生成スクリプト `packages/rtp/tools/generateVectors/generateFrameVectors.ts` を追加しました。

## 具体例: VP9 の fixture を無指定で送る

1. E2E の `packetize_auto_vp9` が `vp9.webm` を demux し、`packetize(sample.data, rtpTimestamp)` をオプションなしで呼びます。
2. 章 1 の ① で指定がないため、③ に進みます。
3. key フレームは先頭が `82 49 83 42`（frame marker と sync code）なので `key` と判定され、全パケットが P=0 になります（④）。
4. 後続の inter フレームは P=1 です（⑤）。

## 判断理由

- **intra-only は P=1**: フレーム単体では参照を使いませんが、受信側（libwebrtc と werift の `Vp9RtpPayload`）は P=0 を「復号を開始できる位置」と解釈します。P=0 が必要な呼び出し側は明示指定できます。
- **種別を返すヘルパー**: `isKeyframe` の真偽値ではなく種別を返し、P / N への変換は packetizer が行います。P ビットと key は同義ではないためです。
- **VP9 と AV1 で実装を分ける**: ビットの意味と判定条件が違うため、共通の基底クラスは作らず、優先順位だけをそろえています。
- **対象を VP9 と AV1 に限定**: VP8 は受信側がペイロードから判定し、H.264 / H.265 は packetizer が判定済みで、音声にはキーフレームの区別がありません。

## レビュアーが確認すべき点・リスク

- **挙動の変更**: キーフレーム情報を省略していた呼び出しでは、key の送出値が変わります。コンストラクタに `isKeyframe: false` を渡せば以前の値に戻ります。changelog は AV1 について `startsNewCodedVideoSequence: false` も挙げていますが、コード上はコンストラクタの指定だけで自動判定が止まります。
- **VP9 SVC**: 空間レイヤーを 1 つずつ渡すと、key ピクチャの上位レイヤーは `inter`（P=1）と判定されます。レイヤー別に送る場合は明示指定が必要です。
- **AV1 の帯域外 Sequence Header**: `av1C` などにだけ持つ入力は N=0 のままで、`startsNewCodedVideoSequence: true` が必要です。
- **AV1 の繰り返し Sequence Header**: シーケンス途中の表示される key に Sequence Header が付く入力も N=1 になります。避けるには `startsNewCodedVideoSequence: false` を渡します。
- **実ベクタで未確認**: AV1 の `intra-only`、`switch`、非表示の key、reduced still picture は、組み立てた OBU でのみ確認しています。
- **Firefox の実行記録**: 差分に含まれる `e2e/firefox-runs/20261231T081148Z-751b8cacf-dirty.json` は未コミット状態（`dirty: true`）で取得したものです。`e2e/firefox-runs/README.md` は、コミットする記録を clean な HEAD で取るよう求めています。残すか、取り直すか、外すかを判断してください。
- **範囲外の整形コミット**: 最終レビュー後に `23cdaae6e`（`[Agent Hook]`）が追加されました。`e2e/simulations/README.md` と `packages/webrtc/tests/` の 4 ファイルの整形（表の桁揃えや改行位置）で、今回の機能とは関係ありません。このブランチの PR 差分には含まれます。
- **レビューで出た軽微な指摘（非ブロッキング）**: 新規テストの一部が意図説明のない `// Act / Assert` コメントのままです。profile 3 の sync code 4 バイト目を壊すテストはありません。`rtp.entry.mts` の変更行は biome の整形と一致しません。

## 検証結果

この解説の作成時に実行したのは、次の 1 件だけです。

| 実行内容（HEAD `495aa0c6e`） | 結果 |
| --- | --- |
| `packages/rtp` で `npx vitest run tests/codec/vp9.test.ts tests/codec/av1.test.ts` | 2 ファイル、83 テスト成功 |

次は最終レビュー（`495aa0c6e`）の報告の引用で、この作成時には再実行していません。

| 項目 | 報告された結果 |
| --- | --- |
| `packages/rtp` の `npm test` | 68 ファイル、2277 テスト成功 |
| `packages/rtp` の `test:browser` | 4 テスト成功 |
| `npm run type`、`npm run doc:check` | 成功 |
| `sans-io:check`、`test:sans-io`、`sans-io:scriptc` | 成功 |
| `import-test` の `test:types` | 全 5 モードでエラーなし |
| `npm run e2e`（Chrome、DTLS） | 成功 |
| Firefox E2E（上記の記録ファイル） | 87 成功、9 skip、0 失敗 |
| `npm run test:small` の単独実行 | 15 分の時間切れで未完了 |

チケットの CI は、この作成時点で `pending`（キュー待ち）でした。
