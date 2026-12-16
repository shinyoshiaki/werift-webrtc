---
ide:
  viewer: review-document
  version: 1
  title: "common の Sans-I/O barrel 経由に切り替え、マーカー付きファイルを 48 から 109 に増やした"
  dock: right
  baseCommit: "e73ff1bbe175def38e7590dd8f56dfd8d2b47679"
---
# common の Sans-I/O barrel 経由に切り替え、マーカー付きファイルを 48 から 109 に増やした

`// werift:sans-io` マーカー（I/O を持たず、固定版 scriptc の `--lib` でビルドできることの印）を付けたファイルが、48 から 109 に増えました（+61）。多くのファイルが Sans-I/O にできなかったのは、ファイル自体ではなく **import 先の werift-common の全体 barrel** が `event` / `log` / `network` / `transport` を連れてきていたためです。Sans-I/O の symbol だけを re-export する barrel を新しく作り、import 先をそちらに切り替えました。

利用者に見える変更は 3 点で、`changelog.md` の Unreleased の Breaking changes に書いています（[changelog.md:9](review-file:changelog.md:9)）。

- `FifoQueue` のコンストラクタは配列（`readonly T[]`）だけを受け取る。以前は `Iterable<T>`
- `props` を受け取るコンストラクタ（RTCP の 12 クラス、`RTCRtp*Parameters` 系 7 クラス）は、宣言済みのフィールドだけをコピーする
- `paddingByte` / `paddingBits` は、指定した桁数を超える値を受けても例外を投げずにそのまま返す

## 1. import の閉包が閉じて、マーカーを付けられるようになった

`packages/rtp/src/rtcp/header.ts` を例に、import をたどった先がどう変わったかを示します。ファイルに書かれている `bufferReader` などの名前は同じで、変えたのは import 文の specifier だけです。

<div style="font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="display:flex;gap:12px;flex-wrap:wrap">
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;padding:6px">
<div style="font-weight:bold;color:var(--review-danger)">Before: 全体 barrel 経由</div>
<svg viewBox="0 0 320 250" width="100%" role="img" aria-label="before import closure">
<defs><marker id="sio597a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke="var(--review-border)">
<rect x="80" y="6" width="160" height="30" rx="5"/>
<rect x="80" y="62" width="160" height="30" rx="5"/>
<rect x="80" y="118" width="160" height="30" rx="5"/>
<rect x="6" y="186" width="140" height="56" rx="5"/>
<rect x="174" y="186" width="140" height="56" rx="5" stroke="var(--review-danger)" stroke-width="2"/>
</g>
<g stroke="var(--review-muted)" marker-end="url(#sio597a)">
<line x1="160" y1="36" x2="160" y2="60"/><line x1="160" y1="92" x2="160" y2="116"/>
<line x1="130" y1="148" x2="76" y2="184"/><line x1="190" y1="148" x2="244" y2="184" stroke="var(--review-danger)"/>
</g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)">
<text x="160" y="25">rtp/src/rtcp/header.ts</text>
<text x="160" y="81">rtp/src/imports/common.ts</text>
<text x="160" y="137">common/src/index.ts</text>
<text x="76" y="206">binary / crc / number</text><text x="76" y="222">queue / type</text>
<text x="244" y="206" fill="var(--review-danger)">event / log</text><text x="244" y="222" fill="var(--review-danger)">network / transport</text>
</g>
<text x="244" y="238" font-size="10" text-anchor="middle" fill="var(--review-danger)">I/O・Event・logging</text>
</svg>
<div style="color:var(--review-danger)">sans-io:check 違反。マーカーを付けられない</div>
</div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;padding:6px">
<div style="font-weight:bold;color:var(--review-success)">After: Sans-I/O barrel 経由</div>
<svg viewBox="0 0 320 250" width="100%" role="img" aria-label="after import closure">
<defs><marker id="sio597b" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke="var(--review-border)">
<rect x="80" y="6" width="160" height="30" rx="5"/>
<rect x="80" y="62" width="160" height="30" rx="5" stroke="var(--review-success)" stroke-width="2"/>
<rect x="80" y="118" width="160" height="30" rx="5" stroke="var(--review-success)" stroke-width="2"/>
<rect x="6" y="186" width="140" height="56" rx="5" stroke="var(--review-success)" stroke-width="2"/>
<rect x="174" y="186" width="140" height="56" rx="5" stroke-dasharray="4 3"/>
</g>
<g stroke="var(--review-muted)" marker-end="url(#sio597b)">
<line x1="160" y1="36" x2="160" y2="60"/><line x1="160" y1="92" x2="160" y2="116"/>
<line x1="130" y1="148" x2="76" y2="184"/>
</g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)">
<text x="160" y="25">rtp/src/rtcp/header.ts</text>
<text x="160" y="81" fill="var(--review-success)">rtp/src/imports/commonSansIo.ts</text>
<text x="160" y="137" fill="var(--review-success)">common/src/sansio.ts（新設）</text>
<text x="76" y="206">binary / crc / number</text><text x="76" y="222">queue / type（全てマーカー付き）</text>
<text x="244" y="206" fill="var(--review-muted)">event / log</text><text x="244" y="222" fill="var(--review-muted)">network / transport</text>
</g>
<text x="244" y="238" font-size="10" text-anchor="middle" fill="var(--review-muted)">到達しない</text>
</svg>
<div style="color:var(--review-success)">閉包がマーカー付きファイルだけで閉じる</div>
</div>
</div>
<div style="margin-top:6px;color:var(--review-muted)">凡例: 赤 = Sans-I/O を壊す到達先、緑 = 今回追加・変更した経路、点線 = 到達しなくなったモジュール。分かれ目は 2 段目の barrel の選び方です。</div>
</div>

要点:

- Sans-I/O barrel は [packages/common/src/sansio.ts:7](review-file:packages/common/src/sansio.ts:7) で、マーカー付きの 6 モジュールだけを re-export します。全体 barrel の [packages/common/src/index.ts:5](review-diff:packages/common/src/index.ts:5) は `export * from "./sansio"` に非 Sans-I/O の 5 モジュールを加える形になり、実行時の export は変更前後とも 44 個で一致します。
- 各パッケージの入口は `imports/commonSansIo.ts` です（例: [packages/ice/src/imports/commonSansIo.ts:4](review-file:packages/ice/src/imports/commonSansIo.ts:4)）。import 先を書き換えたのは、Sans-I/O の symbol だけを named import している 55 文です（develop 取り込み後の 4 文を含む）。例: [packages/rtp/src/rtcp/header.ts:3](review-diff:packages/rtp/src/rtcp/header.ts:3)。
- barrel を作る前に、構成員のうち scriptc `--lib` で落ちていた 3 つを直しました。1 つでも落ちる構成員があると、barrel を使うファイルがすべて落ちるためです。
  - `crc`: テーブルを `new Array(256)` から `Int32Array` に変更（[packages/common/src/crc.ts:14](review-diff:packages/common/src/crc.ts:14)）
  - `binary`: `[...Array(n)].map` を `padStart` に変更（[packages/common/src/binary.ts:100](review-diff:packages/common/src/binary.ts:100)）。範囲内の値の結果は旧実装と一致します。桁あふれのときに `RangeError` を投げなくなった点が、上の 3 点目の変更です。
  - `queue`: generator をやめ、`next()` を持つ普通の iterator object にしました。汎用の iterable はどの書き方でも走査できなかったため、コンストラクタは配列だけを受け取ります（2 章）。

## 2. `FifoQueue` の iterator は、最初の `next()` で走査位置を決める

generator をやめたとき、最初のレビューで指摘された違いがありました。iterator を取得してから最初の `next()` を呼ぶまでの間にキューを変えると、結果が generator と変わっていたのです。

| 手順（`q = new FifoQueue([1, 2])`） | 変更前（generator） | 指摘時の実装 | 現在 |
| --- | --- | --- | --- |
| `i = q[Symbol.iterator]()` | 位置は未確定 | **この時点で位置を記録** | 位置は未確定 |
| `q.unshift(0)` | — | — | — |
| `i.next()` | `0` | **`1`（`0` を飛ばす）** | `0` |

現在は、最初の `next()` で位置を決めます（[packages/common/src/queue.ts:120](review-file:packages/common/src/queue.ts:120) の `started`）。走査中の `shift()` に追従することと、尽きた後は done のままであることは generator と同じです。回帰テストは [packages/common/tests/queue.test.ts:101](review-file:packages/common/tests/queue.test.ts:101) です。

generator ではないので、`q[Symbol.iterator]()` が返す値はそれ自体を `for...of` に渡せません。`for...of` やスプレッドで `q` を直接走査する使い方は変わりません。この違いは changelog に書いています。

## 3. `Object.assign(this, props)` を、宣言済みフィールドへの代入に書き換えた

scriptc は `Object.assign` を lower できません（SC2020）。そこで 23 クラス（RTCP 12、`RTCRtp*Parameters` 系 7、DTLS 拡張 4）のコンストラクタを、フィールドごとの `if ("f" in props) this.f = props.f!;` に書き換えました。代表例は [packages/rtp/src/rtcp/header.ts:31](review-diff:packages/rtp/src/rtcp/header.ts:31) です。

| `props` の例（`RTCRtpCodecParameters`） | `Object.assign` | 現在 |
| --- | --- | --- |
| `{ payloadType: 96 }`（`clockRate` を省略） | 既定値のまま | 既定値のまま（同じ） |
| `{ clockRate: undefined }` | `undefined` で上書き | `undefined` で上書き（同じ。`in` で判定するため） |
| `{ sdpFmtpLine: "..." }`（宣言されていない） | インスタンスにコピーされる | **コピーされない** |

3 行目が利用者に見える変化です。`!== undefined` で判定すると 2 行目の互換が崩れるので、`in` を使いました。テストは [packages/webrtc/tests/media/parameters.test.ts](review-file:packages/webrtc/tests/media/parameters.test.ts) と [packages/rtp/tests/rtcp/constructor.test.ts](review-file:packages/rtp/tests/rtcp/constructor.test.ts) です。

## 4. TURN の credential 判定を、`Message` を読む部分と純粋関数に分けた

`ice/src/turn/credential.ts` は `Message`（scriptc `--lib` で落ちる）を読んでいました。さらに develop で RFC 8489 の PASSWORD-ALGORITHMS 交渉が入り、鍵導出に `node:crypto` の hash を使う `ice-server/src/turn/auth.ts` も import していました。過去のコンフリクト解決で develop 版がそのまま採られ、分割が失われていたので、develop の交渉ロジックに合わせて分け直しています。

<div style="font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="display:flex;gap:12px;flex-wrap:wrap">
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-top:4px solid var(--review-danger);border-radius:6px;padding:6px">
<div style="font-weight:bold;color:var(--review-danger)">Before（develop）</div>
<svg viewBox="0 0 320 200" width="100%" role="img" aria-label="before credential split">
<defs><marker id="cr597a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke="var(--review-border)">
<rect x="90" y="6" width="140" height="28" rx="5"/>
<rect x="60" y="62" width="200" height="40" rx="5" stroke="var(--review-danger)" stroke-width="2"/>
<rect x="6" y="140" width="140" height="40" rx="5" stroke="var(--review-danger)"/>
<rect x="174" y="140" width="140" height="40" rx="5" stroke="var(--review-danger)"/>
</g>
<g stroke="var(--review-muted)" marker-end="url(#cr597a)"><line x1="160" y1="34" x2="160" y2="60"/><line x1="120" y1="102" x2="76" y2="138"/><line x1="200" y1="102" x2="244" y2="138"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)">
<text x="160" y="24">turn/protocol.ts</text>
<text x="160" y="80">turn/credential.ts</text><text x="160" y="95" fill="var(--review-danger)">Message を読み、判定もする</text>
<text x="76" y="158">stun/message.ts</text><text x="76" y="173" fill="var(--review-danger)">Message（--lib 不可）</text>
<text x="244" y="158">ice-server turn/auth.ts</text><text x="244" y="173" fill="var(--review-danger)">node:crypto の hash</text>
</g></svg>
<div style="color:var(--review-danger)">credential.ts にマーカーを付けられない</div>
</div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-top:4px solid var(--review-success);border-radius:6px;padding:6px">
<div style="font-weight:bold;color:var(--review-success)">After</div>
<svg viewBox="0 0 320 200" width="100%" role="img" aria-label="after credential split">
<defs><marker id="cr597b" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--review-muted)"/></marker></defs>
<g fill="none" stroke="var(--review-border)">
<rect x="90" y="6" width="140" height="28" rx="5"/>
<rect x="60" y="62" width="200" height="40" rx="5" stroke="var(--review-accent)" stroke-width="2"/>
<rect x="6" y="140" width="140" height="40" rx="5" stroke="var(--review-success)" stroke-width="2"/>
<rect x="174" y="140" width="140" height="40" rx="5" stroke="var(--review-success)" stroke-width="2"/>
</g>
<g stroke="var(--review-muted)" marker-end="url(#cr597b)"><line x1="160" y1="34" x2="160" y2="60"/><line x1="120" y1="102" x2="76" y2="138"/><line x1="146" y1="160" x2="172" y2="160"/></g>
<g font-size="11" text-anchor="middle" fill="var(--review-fg)">
<text x="160" y="24">turn/protocol.ts</text>
<text x="160" y="80" fill="var(--review-accent)">turn/credentialMessage.ts（新設）</text><text x="160" y="95">Message から値とワイヤ上の個数を取る</text>
<text x="76" y="158" fill="var(--review-success)">turn/credential.ts ✓</text><text x="76" y="173">純粋関数で判定</text>
<text x="244" y="158" fill="var(--review-success)">turn/passwordAlgorithm.ts ✓</text><text x="244" y="173">hash を使わない codec</text>
</g></svg>
<div style="color:var(--review-success)">✓ = マーカー付き。auth.ts は codec を re-export</div>
</div>
</div>
<div style="margin-top:6px;color:var(--review-muted)">凡例: 赤 = --lib で落ちる依存、青 = マーカーなしの薄い wrapper、緑 = マーカー付き。分かれ目は、判定が Message ではなく抽出済みの値（CredentialChallenge）を受け取るかどうかです。</div>
</div>

要点:

- 判定は [packages/ice/src/turn/credential.ts:160](review-file:packages/ice/src/turn/credential.ts:160) の `credentialRetryDecisionOfChallenge` です。NONCE と PASSWORD-ALGORITHMS のワイヤ上の個数も引数の `CredentialChallenge` に入れ、develop の「重複していたらリトライしない」判定をそのまま残しました（同じ関数の `duplicate NONCE` の分岐）。
- `Message` から値を取り出すのは [packages/ice/src/turn/credentialMessage.ts:24](review-file:packages/ice/src/turn/credentialMessage.ts:24) の `credentialChallengeOf` で、このファイルにはマーカーを付けていません。
- hash を使わない PASSWORD-ALGORITHM(S) と nonce cookie の codec は [packages/ice-server/src/turn/passwordAlgorithm.ts:8](review-file:packages/ice-server/src/turn/passwordAlgorithm.ts:8) に分けました。公開 API を変えないよう、[packages/ice-server/src/turn/auth.ts:5](review-file:packages/ice-server/src/turn/auth.ts:5) で re-export しています。
- 401 / 438 で何を返すかは変えていません。純粋関数の 401 / 438 / 重複の分岐と、`Message` を読む部分の両方にテストがあります（[packages/ice/tests/turn/credential.test.ts](review-file:packages/ice/tests/turn/credential.test.ts)）。

## 5. 同じ方法で分けたもの、局所修正だけで済んだもの

ファイル分割（`--lib` で落ちる部分だけをマーカーなしのファイルに移す）:

- `getObjectSummary`（`Object.entries` が落ちる）は [packages/dtls/src/objectSummary.ts](review-file:packages/dtls/src/objectSummary.ts) へ移しました。`FragmentedHandshake.summary` は明示的なフィールドで組み立てます（[packages/dtls/src/record/message/fragment.ts](review-diff:packages/dtls/src/record/message/fragment.ts)）。
- `OverconstrainedError`（`extends DOMException` が落ちる）は [packages/webrtc/src/overconstrainedError.ts](review-file:packages/webrtc/src/overconstrainedError.ts) へ移しました。polyfill から同じクラスが見えることをテストしています。

局所修正（型やシグネチャの修正で済んだもの）:

- [packages/dtls/src/cipher/suites/null.ts](review-diff:packages/dtls/src/cipher/suites/null.ts): override のシグネチャを基底クラスに合わせた
- [packages/dtls/src/handshake/message/server/helloDone.ts](review-diff:packages/dtls/src/handshake/message/server/helloDone.ts): `spec` に型を付け、`deSerialize` を修正した
- [packages/rtp/src/extra/processor/dtx.ts](review-diff:packages/rtp/src/extra/processor/dtx.ts)、[packages/webrtc/src/negotiation/internalState.ts](review-diff:packages/webrtc/src/negotiation/internalState.ts)、[packages/webrtc/src/negotiation/iceRestartRequest.ts](review-diff:packages/webrtc/src/negotiation/iceRestartRequest.ts): 型を具体化した

マーカーを付けたファイルは、すべてパッケージの facade から呼び出しています（例: [tools/sans-io/scriptc/dtls.entry.mts](review-diff:tools/sans-io/scriptc/dtls.entry.mts)）。facade は、scriptc が `--lib` で実際にビルドする入口です。パッケージごとの内訳と、まだ残っているファイルの計画は [docs/design/sans-io-followup-plan.md:117](review-file:docs/design/sans-io-followup-plan.md:117) の 2.2 章にあります。

## 6. 過去のマージで直したこと

develop の取り込み（`0017c7a7e`、`76b9d23e0`）を見直して、次の点を直しました。

- 4 章の TURN の分割が、コンフリクト解決で失われていた。分け直した
- このチケットの Breaking changes 3 項目が、リリース済みの `## v0.28.0` の節に入っていた。`## Unreleased` に戻し、リリース済みの節は develop と同じにした（[changelog.md:5](review-file:changelog.md:5)）
- develop で入った方針（AGENTS.md の Do 14。Sans-I/O の symbol だけを使うファイルは Sans-I/O barrel から import する）に、develop 側で追加された 3 ファイルと、以前から漏れていた `webrtc/src/nonstandard/dummyMedia.ts` が従っていなかった。import 先を替え、ice にも `imports/commonSansIo.ts` を足した
- develop で追加された `common/src/bits.ts` と `dtls/src/version.ts` にマーカーを付けた。develop が削除した `polyfill/rtcSessionDescription.ts` は facade からも外した

## 7. 検証結果

HEAD `e73ff1bbe` で、この文書の作成時に実行したもの:

| 条件 | 期待 | 結果 |
| --- | --- | --- |
| `npm run sans-io:check` | マーカー付きの全ファイルで違反 0 | 109 ファイル OK |
| `npm run test:sans-io` | 静的検査のテストがすべて成功 | 65 件成功、失敗 0 |
| `packages/*/src` で 1 行目がマーカーのファイル数 | 109 | 109（grep） |

6 章の修正の時点（develop の取り込み `76b9d23e0` と CI 対応 `714056e11` より前）に実行したもの:

| 条件 | 期待 | 結果 |
| --- | --- | --- |
| `npm run sans-io:scriptc`（Node 24、scriptc 0.4.11） | coverage の blocker 0、7 パッケージの `.lib.a` を生成 | 109 ファイルで blocker 0、7 パッケージとも生成 |
| `npm run type` | エラーなし | 成功 |
| `npm run test:small` | 全ワークスペース成功 | ice の `test_connect_with_stun_server` だけ失敗。公開 STUN サーバーから srflx 候補を取れなかったためで、単独で 3 回再実行するとすべて成功。そのほかは成功 |
| `npm run doc` | 生成ドキュメントに差分なし | 差分なし |
| `packages/ice` の `test:pion-turn` / `test:coturn`（Docker） | 実 TURN サーバーで relay 候補を取得できる | どちらも成功 |

その前の確認レビュー（`FifoQueue` の修正後）では、レビュー側で `test:small`、`e2e`（23 ファイル 67 テスト）、`wpt`（REGRESSION 0）、`format`、`doc` が成功しています。

### 未確認とリスク

- **HEAD での scriptc・`test:small`・`e2e`・`wpt` は未実行です。** 6 章の修正の後に、develop の取り込み（`76b9d23e0`、主に `scripts/ci*.mjs` と vitest の設定）と CI 対応（`714056e11`、e2e と ice-server chrome-e2e の vitest 設定 4 ファイル）が入りました。どちらも `packages/*/src` のマーカー付きファイルには触れていません。確認するには、キュー経由で `npm run sans-io:scriptc` と `npm run ci` を実行します。
- WPT の `overconstrainederror.html` は allowlist に入っていないので、`npm run wpt` では実行されません。同じ構築を再現する単体テストと polyfill のテストで代わりに確認しています。
- facade の型チェック（`npx tsc -p tools/sans-io/scriptc`）では、default import の扱いで型エラーが出ます（以前からの rtp の 2 件と、dtls の `NullCipher` の 1 件）。scriptc のビルドは通っており、この型チェックは CI では動いていません。
- `docs/design/sans-io-followup-plan.md` の WPT の件数（PASS / FAIL / TIMEOUT）は、私が実行したときの値です。レビュー時の実行とは件数が少し違いますが、どちらも REGRESSION 0 です。
