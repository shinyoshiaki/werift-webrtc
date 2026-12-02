---
ide:
  viewer: review-document
  version: 1
  title: "werift 配布型宣言の修正"
  dock: right
  baseCommit: 3f11d914ee3c96843b977f085fdb10cbfd607b64
---
# werift 配布型宣言の修正（`skipLibCheck: false` で通る .d.ts）

## 1. 概要

werift 0.28.0〜0.29.2 の `.d.ts` は、`stripInternal` で削除された型を参照したまま配布されていました。そのため `skipLibCheck: false` の利用側（Homebridge Config UI X）では `import ... from "werift"` が型エラーになり、同プロジェクトは変数経由の動的 import と手書き型 `werift-types.ts` で回避していました。

今回の変更では、参照元の内部メンバーにも `@internal` を付けて宣言から外し、`TransceiverOrigin` は公開型にしました。`@types/multicast-dns` は依存関係に移しました。さらに npm tarball の宣言を `skipLibCheck: false` で型検査する `import-test/type-check.mjs` を追加しました。ランタイムの挙動、`exports`、ESM/CJS の入口は変わりません。

## 2. 修正前と修正後の流れ

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="修正前">
<text x="10" y="18" font-weight="bold" fill="#c0392b">Before（0.28.0〜0.29.2）</text>
<rect x="10" y="30" width="340" height="40" rx="6" fill="#eee" stroke="#999"/>
<text x="20" y="55">src: RTCRtpReceiver.bindFallbackSsrc（@internalなし）</text>
<rect x="10" y="85" width="340" height="40" rx="6" fill="#eee" stroke="#999"/>
<text x="20" y="102">src: FallbackStream / DeferredRemoteRtp</text>
<text x="20" y="118">（@internal の型）</text>
<rect x="10" y="140" width="340" height="40" rx="6" fill="#fde8e6" stroke="#c0392b"/>
<text x="20" y="165">stripInternal: 型だけ削除、メソッドは残る</text>
<rect x="10" y="195" width="340" height="40" rx="6" fill="#fde8e6" stroke="#c0392b"/>
<text x="20" y="212">rtpReceiver.d.ts が未定義の型を参照</text>
<text x="20" y="228">利用側 tsc: TS2304 / TS2694 / TS2305</text>
</svg>
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="修正後">
<text x="10" y="18" font-weight="bold" fill="#1e8449">After（本変更）</text>
<rect x="10" y="30" width="340" height="40" rx="6" fill="#eee" stroke="#999"/>
<text x="20" y="55">src: bindFallbackSsrc に @internal を付与</text>
<rect x="10" y="85" width="340" height="40" rx="6" fill="#eee" stroke="#999"/>
<text x="20" y="102">src: FallbackStream / DeferredRemoteRtp</text>
<text x="20" y="118">（@internal の型、変更なし）</text>
<rect x="10" y="140" width="340" height="40" rx="6" fill="#e6f4ea" stroke="#1e8449"/>
<text x="20" y="165">stripInternal: メソッドも型も一緒に削除</text>
<rect x="10" y="195" width="340" height="40" rx="6" fill="#e6f4ea" stroke="#1e8449"/>
<text x="20" y="212">.d.ts に未定義の参照が残らない</text>
<text x="20" y="228">利用側 tsc: 0 errors</text>
</svg>
</div>

赤は問題の経路、緑は修正後の経路です。同じ起点（内部メンバーの宣言）から、型だけが消えるか、メンバーも一緒に消えるかが分かれます。

## 3. 主要変更

### 3.1 内部メンバーを宣言から外す

- RTCRtpReceiver のフォールバック SSRC 処理。[bindFallbackSsrc](review-diff:packages/webrtc/src/media/rtpReceiver.ts:370) と [releaseFallbackSsrc](review-diff:packages/webrtc/src/media/rtpReceiver.ts:477) に `@internal` を付けました。
- 交渉ロールバックのスナップショット。[RTCRtpReceiver.snapshotNegotiationState](review-diff:packages/webrtc/src/media/rtpReceiver.ts:690)、[RTCRtpTransceiver.snapshotNegotiationState](review-diff:packages/webrtc/src/media/rtpTransceiver.ts:251)、[TransceiverManager](review-diff:packages/webrtc/src/transceiverManager.ts:207) の `snapshot` / `restore` / `revertUnappliedAssociations`、`SctpTransportManager` の同系メソッドと推論型の別名（[internalState.ts](review-diff:packages/webrtc/src/negotiation/internalState.ts:10)、[sctpManager.ts](review-diff:packages/webrtc/src/sctpManager.ts:21)）が対象です。
- ルーターのスナップショット。[RtpRouter](review-diff:packages/webrtc/src/media/router.ts:370) の `snapshotStaged` / `restoreStaged` / `snapshotRoutes` / `restoreRoutes` にも `@internal` を付けました（再レビューでの追加）。`RouterSnapshot` は `snapshotRoutes` の戻り値から推論されるため、メソッドを宣言から外すと型の別名も [internalState.ts](review-diff:packages/webrtc/src/negotiation/internalState.ts:20) で `@internal` にそろえる必要がありました。
- 交渉の内部クラス。[BundleTopology](review-diff:packages/webrtc/src/negotiation/bundleTopology.ts:32)、[DescriptionValidation](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:28)、[RemoteCandidates](review-diff:packages/webrtc/src/negotiation/remoteCandidates.ts:96)、[RemoteMediaApplication](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:68)、[TransportActivation](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:25) にクラス単位の `@internal` を付けました（再レビューでの追加）。
- 公開入口から届かない [NegotiationTransaction](review-diff:packages/webrtc/src/negotiationTransaction.ts:224) とその型。
- DTLS 1.3 の epoch-0 シーケンス注入。[connection.ts](review-diff:packages/dtls/src/engine/v1_3/connection.ts:69) と [host.ts](review-diff:packages/dtls/src/engine/v1_3/host.ts:28) の `useEpoch0RecordSequence`（0.29.2 で TS2551 / TS2305 になっていた箇所）。

### 3.2 公開型にしたもの

[TransceiverOrigin](review-diff:packages/webrtc/src/media/rtpTransceiver.ts:29) は `TransceiverManager.addTransceiver` の引数に現れるため、`@internal` を外して公開型にしました。`doc/type-aliases/TransceiverOrigin.md` が新規に生成され、`doc/classes/RTCRtpReceiver.md` などからは内部メンバーが消えています。

### 3.3 `@types/multicast-dns` を dependencies へ

`strict: true` の利用側では、`lookup.d.ts` が参照する `multicast-dns` の型が解決できず TS7016 になっていました。[packages/webrtc/package.json](review-diff:packages/webrtc/package.json:73) と [packages/ice/package.json](review-diff:packages/ice/package.json:35) で `dependencies` に移しました。[lookup.ts](review-diff:packages/ice/src/dns/lookup.ts:57) は `mdns.Options` の名前空間参照をやめ、`import type { MulticastDNS, Options, ResponsePacket }` に変えています。これで `esModuleInterop: false` の利用側でも通ります（TS1259 を避ける）。

### 3.4 配布物の型検査（回帰テスト）

[import-test/type-check.mjs](review-file:import-test/type-check.mjs:1) は、ビルド済みの `packages/webrtc` と、その場で build した `packages/ice` を `npm pack` し、ワークスペース外の一時 ESM プロジェクトへインストールします。そこで `skipLibCheck: false` の `tsc --noEmit` を 5 つの構成で実行します（[type-check.mjs](review-diff:import-test/type-check.mjs:64)）。

- werift の利用側コード [consumer.ts](review-file:import-test/types/consumer.ts:1) を、Homebridge 相当（`NodeNext`、`strict: false`）、`strict: true`、`strict: true` かつ `lib: ["ES2024"]`（DOM 型なし）の 3 構成で検査します。DOM なしの構成は、Node だけを対象とする利用者に DOM の型が公開宣言から漏れていないことを確かめます。
- `all`: werift の tarball 内の全 `.d.ts` を直接検査します。公開エントリから辿れない宣言が、`stripInternal` で消えた型を参照していないことを確かめます。除外するのは、DOM と同名のグローバルを宣言する `polyfill/**` と、polyfill だけが使う `nonstandard/userMedia`（mediabunny 経由の `@types/dom-webcodecs` が DOM の lib と衝突する）だけです。
- `ice`: werift-ice の利用側コード [ice-consumer.ts](review-file:import-test/types/ice-consumer.ts:1) と、tarball 内の全 `.d.ts` を `strict: true` で検査します。

エラーがあれば失敗し、検査対象の宣言が実際に読まれたかも `--listFiles` で確認します。失敗フラグは `process.exitCode = 1` で設定し、Windows 用の `npm.cmd` 分岐は Windows 非対応のため置いていません。[import-test/package.json](review-diff:import-test/package.json:8) の `npm test` に組み込み、`test:types` も追加しました。[packages/webrtc/package.json](review-diff:packages/webrtc/package.json:51) の `deploy` では publish の前にこの検査を実行します。

`all` を追加する際、辿れない宣言に既存の未解決参照が 5 件見つかったため、合わせて直しました。`dtls/src/internal.ts` と `ice/src/internal/sped.ts` は、ファイル冒頭の JSDoc に付いた internal タグが最初の import に掛かり、`DualAssociationPhase` / `Connection` の import が宣言から消えていました。冒頭を通常のコメントに変え、`DtlsInternalOptions` の再エクスポートと、internal の関数だけが使う型 import を internal にしています。`extra/processor` の `retryTransientFsError` / `createWebmFileWriter` は internal のテスト用オプション型を引数に取るため、関数も internal にしました（どちらもパッケージのエントリからは export されていません）。

検査に使う TypeScript はワークスペースの版です。公開宣言は `@types/node` 22 のジェネリクス `Buffer` を使うため、TypeScript 5.7 以上が前提です（5.6 では TS2315）。これを changelog に明記しました。

### 3.5 文書

[changelog.md](review-diff:changelog.md:3) に修正内容と、Homebridge 側で暫定型を置き換える手順を記載しました。[AGENTS.md](review-diff:AGENTS.md:65) には検査コマンドと実行条件を追記しました。

## 4. 判断理由

| 選択 | 理由 | 採用しなかった代替案 |
| --- | --- | --- |
| 内部メンバーにも `@internal` | 公開 API ではなく、型だけを残すと内部型の公開が広がる | 内部型を公開（`stripInternal` の意図に反する）、`any` やアンビエント宣言で吸収（完了条件が禁止） |
| `TransceiverOrigin` のみ公開 | 公開メソッドの引数に現れるため、削除できない | 引数型を文字列リテラルへ展開（型名が分散する） |
| `@types/multicast-dns` を dependencies へ | 公開宣言が直接参照している | `lookup.d.ts` から外部型を消す（実装上の型が弱くなる） |
| tarball を一時プロジェクトで検査 | ワークスペースの検査は `stripInternal` 後の欠落を検出できない | ワークスペースの `npm run type` のみ |

## 5. レビュアーが確認すべき点・リスク

- 公開 API の縮小。`RTCRtpReceiver` / `RTCRtpTransceiver` / `TransceiverManager` の内部メソッドが宣言から消えます。型だけで依存していた外部コードは型エラーになります（ランタイムのメソッド自体は残ります）。changelog の列挙が実差分（[doc/](review-file:doc/globals.md:1) の差分）と合っているか確認してください。
- 依存関係の増加。`@types/multicast-dns` が production 依存になり、`@types/node` などが利用側に入ります。`@types/dns-packet` は `@types/node` を範囲 `*` で要求するため、利用側の `@types/node` の隣に 2 つ目が入る場合があります（changelog に記載済み）。
- 再レビューで `@internal` の対象が広がりました。`RtpRouter` のスナップショット系と交渉の内部クラスが宣言から消えます。公開入口から届かないことを [doc/](review-file:doc/globals.md:1) と tarball の型検査で確認してください。
- `werift/polyfill` は DOM 型が必要なため、`skipLibCheck` か DOM `lib` が引き続き必要です。今回の検査対象外です。
- `werift-ice` 単体の tarball は `import-test` の検査対象外です（changelog は手動確認済みと記載）。
- Homebridge 側の置き換え（`werift-types.ts` の削除）は、修正版が npm に公開された後の下流作業です。

## 6. 検証結果

このドキュメントの作成では検証コマンドを再実行していません。再レビューで追加した `nodom` 設定と `@internal` の結果も、実行結果は未確認です。次はコミット済みの changelog に記録されている結果で、今回は未再確認です。

- 修正前の 0.28.0 は Homebridge `fac2de6` で `npm run typecheck:server` が失敗し、修正版の tarball では `typecheck:server` と `build:server` が終了コード 0 になる。
- `werift-ice` の tarball は `strict: true`、`skipLibCheck: false` でコンパイルできる。
- Homebridge のカメラ E2E は未実施と記載されている。
