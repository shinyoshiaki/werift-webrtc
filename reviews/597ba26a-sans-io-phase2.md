---
ide:
  viewer: review-document
  version: 1
  title: "sans-io 対応ファイルの拡大（第 2 段階）レビュー解説"
  dock: right
  baseCommit: 714056e114be350264f423c40aaa177bd9ae89db
---
# sans-io 対応ファイルの拡大（第 2 段階）レビュー解説

## 1. 概要

`// werift:sans-io` マーカー付きファイルを 48 から 109 に増やしました（+61）。手段は、common に Sans-I/O barrel を追加して import 経路を切り離す再統合と、ファイル内の局所修正、ファイル分割の 3 つです。

公開 API の構造は変えていません。ただし 3 点の挙動・型の変更があり、`changelog.md` の Unreleased に書いています（[changelog.md:5](review-diff:changelog.md:5)）。

- `FifoQueue` のコンストラクタ引数が `Iterable<T>` から `readonly T[]` になった
- `props` を受けるコンストラクタが、宣言済みフィールドだけをコピーするようになった
- `paddingByte` / `paddingBits` が桁あふれで例外を投げなくなった

最終承認時（reviewIteration 1）の HEAD は `714056e11` です。前回の解説（`6509cdc54`）以降に増えたのは、develop の merge（`76b9d23e0`）、静的検査 `tools/sans-io/check.mjs` の取りこぼし修正（[tools/sans-io/check.mjs](review-diff:tools/sans-io/check.mjs)。shorthand プロパティ・export specifier・計算キーの分割代入の検出、`.mts` / `.cts` / `.tsx` の走査、BOM 付きや `// werift:sans-iox` のような紛らわしいマーカー行の扱い）と、そのテスト（[tools/sans-io/check.property.test.mjs](review-file:tools/sans-io/check.property.test.mjs)）、CI 失敗への対応（`714056e11`。`e2e/vitest.*.config.mts` と `packages/ice-server/chrome-e2e/vitest.config.mts` の設定）です。merge で入った develop 側の変更（`scripts/ci.mjs`、DTLS alert 関連の `doc/`、`packages/common/src/event.ts` の追加 29 行など）はこのチケットの変更ではありません。`event.ts` は非 Sans-I/O のままで、[packages/common/src/index.ts:1](review-file:packages/common/src/index.ts:1) 側の re-export に含まれるため、Sans-I/O barrel には影響しません。

## 2. 変更の全体像

<div style="font-family:sans-serif;font-size:13px;display:flex;gap:16px;flex-wrap:wrap">
<div style="flex:1;min-width:300px;border:1px solid #c44;border-radius:6px;padding:10px">
<b style="color:#c44">Before</b><br>
dtls / rtp / webrtc のファイル<br>
→ <code>common/src/index.ts</code>（全 barrel）<br>
→ <code style="color:#c44">event / log / network / transport</code> を巻き込む<br>
→ <code>sans-io:check</code> 違反、マーカーを付けられない
</div>
<div style="flex:1;min-width:300px;border:1px solid #2a7;border-radius:6px;padding:10px">
<b style="color:#2a7">After</b><br>
dtls / rtp / webrtc のファイル<br>
→ <code style="color:#2a7">imports/commonSansIo.ts</code> / <code style="color:#2a7">common/src/sansio.ts</code><br>
→ <code>binary / binaryData / crc / number / queue / type</code> だけ（すべてマーカー付き）<br>
→ 閉包が閉じ、マーカーを付けられる
</div>
</div>

図の要点: 構成員 6 モジュールのうち `crc` / `binary` / `queue` は scriptc `--lib` で落ちていたため、barrel を足す前に直しています（直さないと barrel を使う全ファイルが落ちます）。

## 3. 主要変更

### 3.1 common の構成員の修正と Sans-I/O barrel（R + E2）

- [packages/common/src/sansio.ts:1](review-file:packages/common/src/sansio.ts:1) を新設しました。マーカー付きの 6 モジュールだけを re-export します。
- [packages/common/src/index.ts:1](review-diff:packages/common/src/index.ts:1) は `export * from "./sansio"` と、非 Sans-I/O の 5 モジュール（`event` / `log` / `network` / `promise` / `transport`）の re-export になりました。実行時 export の一覧は変更前後で一致するはずです（チケット記載の実測は 44 個）。
- [packages/common/src/crc.ts:14](review-diff:packages/common/src/crc.ts:14) は `new Array(256)` を `new Int32Array(256)` にしました。
- [packages/common/src/binary.ts:117](review-diff:packages/common/src/binary.ts:117) は `[...Array(n)].map` を `padStart` にしました。
- [packages/common/src/queue.ts:23](review-diff:packages/common/src/queue.ts:23) は 2 点を変えています。コンストラクタ引数を `readonly T[]` にしたこと、generator をやめて `next()` を持つ iterator object を返すようにしたことです。generator と同じく、最初の `next()` で位置を取り、尽きた後は done のままです。

### 3.2 specifier の書き換え（R）

`packages/{dtls,rtp,sctp,webrtc}/src/imports/commonSansIo.ts` を追加しました（例: [packages/dtls/src/imports/commonSansIo.ts:1](review-file:packages/dtls/src/imports/commonSansIo.ts:1)）。Sans-I/O の symbol だけを named import している文の specifier を、全体で 51 文書き換えています（例: [packages/rtp/src/rtcp/header.ts:3](review-diff:packages/rtp/src/rtcp/header.ts:3)）。named import の中身は変えていません。

### 3.3 `Object.assign(this, props)` の明示代入（E2）

scriptc は `Object.assign` を lower できません（SC2020）。そこで、宣言済みフィールドごとに `if ("f" in props) this.f = props.f!;` へ書き換えました。`in` を使うので、明示的な `undefined` は従来どおり上書きされます。

- 代表例: [packages/rtp/src/rtcp/header.ts:28](review-diff:packages/rtp/src/rtcp/header.ts:28)
- 対象: RTCP 12 クラス、`werift` の `RTCRtp*Parameters` 系 7 クラス（[packages/webrtc/src/media/parameters.ts](review-diff:packages/webrtc/src/media/parameters.ts)）、DTLS 拡張 4 クラス

### 3.4 ファイル分割（R）

| 元ファイル | 分けたもの | 理由 |
| --- | --- | --- |
| [packages/dtls/src/helper.ts](review-diff:packages/dtls/src/helper.ts) | [packages/dtls/src/objectSummary.ts:1](review-file:packages/dtls/src/objectSummary.ts:1)（`getObjectSummary`。マーカーなし） | `Object.entries` が `--lib` で落ちる。`FragmentedHandshake.summary` は [packages/dtls/src/record/message/fragment.ts](review-diff:packages/dtls/src/record/message/fragment.ts) で明示的なフィールドにした |
| [packages/webrtc/src/errors.ts](review-diff:packages/webrtc/src/errors.ts) | [packages/webrtc/src/overconstrainedError.ts:1](review-file:packages/webrtc/src/overconstrainedError.ts:1) | `extends DOMException` が `--lib` で落ちる |
| [packages/ice/src/turn/credential.ts](review-diff:packages/ice/src/turn/credential.ts) | [packages/ice/src/turn/credentialMessage.ts](review-file:packages/ice/src/turn/credentialMessage.ts)（`Message` から値とワイヤ上の個数を取り出す薄い wrapper。マーカーなし） | `Message` が `--lib` で落ちる。判定（develop の RFC 8489 PASSWORD-ALGORITHMS 交渉を含む）は、属性値と個数（`CredentialChallenge`）を受け取る純粋関数 `credentialRetryDecisionOfChallenge` にした |
| [packages/ice-server/src/turn/auth.ts](review-diff:packages/ice-server/src/turn/auth.ts) | [packages/ice-server/src/turn/passwordAlgorithm.ts](review-file:packages/ice-server/src/turn/passwordAlgorithm.ts)（PASSWORD-ALGORITHM(S) / nonce cookie の codec。マーカー付き、`auth.ts` が re-export） | `auth.ts` は鍵導出に `node:crypto` の hash を使うため、`credential.ts` から import できない |

### 3.5 その他の局所修正（E2）

- [packages/dtls/src/cipher/suites/null.ts](review-diff:packages/dtls/src/cipher/suites/null.ts): override のシグネチャを基底に揃えた
- [packages/dtls/src/handshake/message/server/helloDone.ts](review-diff:packages/dtls/src/handshake/message/server/helloDone.ts): `spec` に型を付け、`deSerialize` を修正した
- [packages/rtp/src/extra/processor/dtx.ts](review-diff:packages/rtp/src/extra/processor/dtx.ts): `internalStats` に型を付けた
- [packages/webrtc/src/negotiation/internalState.ts](review-diff:packages/webrtc/src/negotiation/internalState.ts): `WeakMap` のキーを `object` にした
- [packages/webrtc/src/negotiation/iceRestartRequest.ts](review-diff:packages/webrtc/src/negotiation/iceRestartRequest.ts): 引数を構造的な interface にした

### 3.6 facade とドキュメント

- facade: `tools/sans-io/scriptc/<pkg>.entry.mts` / `.exports.json` にマーカー付きファイルの呼び出しを足しました（例: [tools/sans-io/scriptc/dtls.entry.mts](review-diff:tools/sans-io/scriptc/dtls.entry.mts)）。
- 後続プラン: [docs/design/sans-io-followup-plan.md](review-diff:docs/design/sans-io-followup-plan.md) に 2.2 章（第 2 段階の結果）を足しました。
- 生成 doc: `FifoQueue`、`paddingByte` / `paddingBits` の doc を再生成しています（`doc/` と `packages/rtp/doc/`）。

## 4. 判断理由

| 判断 | 採用 | 採らなかった案 |
| --- | --- | --- |
| barrel の構成 | common の Sans-I/O barrel と `imports/commonSansIo.ts` の 2 本立てにし、既存の全 barrel は温存した | 全 barrel を分割する案。公開 API の import 経路が変わるため避けた |
| `FifoQueue` のコンストラクタ | `readonly T[]` に狭めた | `Iterable<T>` のまま。`Array.isArray` で分岐しても `--lib` で SC4005 になった（プランに実測を記載） |
| `Object.assign` | `in` による明示代入 | `!== undefined` による代入。明示 `undefined` の互換が崩れる |
| `OverconstrainedError` など | 落ちる部分だけを別ファイルへ | ファイル全体を対象外にする案。残りが sans-io になれる |
| 対象外にしたもの | `rtp/rtp/rtp.ts` と依存する codec 群、`sctp/chunk.ts` など | 公開 class の中心に及ぶ書き換えが必要なため、後続 C へ回した |

## 5. レビュアーが確認すべき点・リスク

1. **公開型・挙動の変更 3 点**（上記の概要）。`changelog.md` の記述と実装が一致しているか見てください。`FifoQueue` は `werift-rtp` / `werift-sctp` の公開型に当たります。`[...iterable]` を渡せば移行できます。
2. **`props` コピーの互換**。宣言されていないプロパティはコピーされなくなります（例: ブラウザの codec が持つ `sdpFmtpLine`）。`webrtc` の `RTCRtpCodecParameters` はユーザーが直接構築する公開クラスなので、特に確認してください。テストは [packages/webrtc/tests/media/parameters.test.ts](review-file:packages/webrtc/tests/media/parameters.test.ts) と [packages/rtp/tests/rtcp/constructor.test.ts](review-file:packages/rtp/tests/rtcp/constructor.test.ts) にあります。
3. **`paddingByte` / `paddingBits`**。桁あふれで `RangeError` を期待する呼び出し元がないこと。テストは [packages/common/tests/binary.test.ts](review-file:packages/common/tests/binary.test.ts) です。
4. **`FifoQueue` の iterator**。generator でなくなったため、`queue[Symbol.iterator]()` の戻り値はそれ自体が iterable ではありません。走査中の `shift()` の挙動は [packages/common/tests/queue.test.ts](review-file:packages/common/tests/queue.test.ts) で固定しています。
5. **マーカーの維持**。`npm run format` 後も、マーカーが 1 行目に残ることを確認してください。

## 6. 検証結果

上段は `docs/design/sans-io-followup-plan.md` の 2.2 章に実装担当が記録した結果です。この解説の作成中に私が再実行していません。

| 検査 | 記録された結果 |
| --- | --- |
| `npm run sans-io:scriptc` | coverage の blocker 0、7 パッケージの `.lib.a` を生成 |
| `npm run type` / `npm run test:small` | 成功 |
| `npm run ci` | exit 0（1007 秒）。ice-server Chrome E2E 4 テスト、e2e Chrome 88 テスト、DTLS 43 テストが成功 |
| `npm run wpt` | 成功（REGRESSION 0）。`overconstrainederror.html` は allowlist 外のため、`polyfillSelectSettings.test.ts` と `polyfillOverconstrainedError.test.ts` で代替確認 |

HEAD `714056e11` で、私が実行して確認した結果です。

| 検査 | 結果 |
| --- | --- |
| `npm run sans-io:check` | マーカー付き 109 ファイルが OK（違反 0） |
| `npm run test:sans-io` | 65 テスト成功、失敗 0 |
| `packages/*/src` の行頭マーカー数 | 109 件（grep） |

上の 2 表のうち、私が実行していないコマンド（scriptc、type、test:small、ci、wpt）は、`714056e11` の CI 対応（e2e の vitest 設定）の後に再実行された結果かどうかを確認していません。前者の記録は、設定変更前の実行を含む可能性があります。
