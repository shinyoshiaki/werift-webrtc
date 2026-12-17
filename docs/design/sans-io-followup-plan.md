# Sans-I/O モジュールの後続プラン

`// werift:sans-io` マーカー（ファイル 1 行目）を付けたモジュールを増やすための後続作業 A〜E をまとめる。後続チケットはこの文書を元に起票する。

---

## 1. 目的と前提

### 定義（要約）

規約の本文はルート `AGENTS.md` の Do 14（Sans-I/O modules）にある。ここでは要約だけを書く。

マーカーの条件は「**固定版 scriptc（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`、現在 0.4.11）の `--lib` でビルドできること**」に一本化した（2026-11-13）。`npm run sans-io:scriptc` が判定の正で、静的検査は CI で速く回すための前段のガードにあたる。

| 条件 | 内容 | 判定する検査 |
| --- | --- | --- |
| scriptc `--lib` ビルド可能（マーカーの条件） | `scriptc coverage --tier static-only --fail-on blockers` で reached / unreached / deferred のどこにも error の group がなく、パッケージの facade（`tools/sans-io/scriptc/<pkg>.entry.mts`）経由の `scriptc build --lib` で `.lib.a` を生成できる | `npm run sans-io:scriptc`（手動） |
| 時刻・乱数 | `Date`（`Date.now()`、`Date()`、引数なしの `new Date()` を含む）、`Math.random()`、`performance`、Web `crypto`、`crypto` / `node:crypto` の乱数 export（`randomBytes` / `randomInt` / `randomUUID` / `randomFillSync` / `getRandomValues`）の named import は、静的検査では禁止しない。上の `--lib` ビルドが通ればマーカーを付けてよい。scriptc に lowering がない API（`performance.timeOrigin` など）を使うファイルは、ビルドで落ちるので対象外になる | `npm run sans-io:scriptc` のみ |
| それ以外の I/O | ファイル自身と、それが**実行時に** import するすべてのファイルが、I/O（socket / file / `process` / `fetch`）、timer、`async` / `Promise`、カスタム `Event`、`common/src/log.ts` / `console`、動的コード、乱数以外の Node builtin（`node:crypto` の cipher / HMAC / hash を含む）と npm パッケージの実行時 import を持たない。`import type` は対象外。`Buffer` は許可する | `npm run sans-io:check`（CI）。`sans-io:scriptc` の最初でも実行する |

- I/O・送信・暗号は、引数・戻り値・`import type` した interface で呼び出し側から注入する。時刻・乱数は、`--lib` で落ちる場合だけ注入する。
- barrel は 2 種類にする（2 barrel 方式）。従来の barrel（`common/src/index.ts`、`imports/common.ts` など。マーカーなし）は残し、Sans-I/O 専用の barrel（マーカー付き、re-export だけ）を足す。静的検査はマーカー付き barrel をすでに許可している。

### マーカー付きファイルの一覧

この文書には一覧を書かない。マーカーそのものが正（SSOT）で、次のコマンドで列挙できる。

```sh
node tools/sans-io/check.mjs --list
```

### 検査

| コマンド | 内容 | 実行される場面 |
| --- | --- | --- |
| `npm run sans-io:check` | マーカー位置、実行時 import の閉包、禁止 API（時刻・乱数を除く）の静的検査（`tools/sans-io/check.mjs`、Node 22.18+、追加依存なし） | `test:small`（ローカル + CI） |
| `npm run test:sans-io` | 静的検査のテスト（`tools/sans-io/check.test.mjs`） | `test:small`（ローカル + CI） |
| `npm run sans-io:scriptc` | 静的検査 → facade の網羅 → 全マーカー付きファイルと facade の static-only coverage → パッケージごとの `--lib` smoke（`tools/sans-io/scriptc.mjs`、`SCRIPTC_VERSION` で固定） | 手動のみ（Node 24+。初回は約 550MB のダウンロード） |

## 2. 実施結果

### 2.1 第 1 段階

#### 検証環境

| 項目 | 値 |
| --- | --- |
| revision | `d181883e7`（develop を merge 済みの ticket worktree）+ 第 1 段階の未コミット差分 |
| Node.js | v24.22.2（`sans-io:check` / `test:sans-io` は v22.23.5 でも確認） |
| scriptc | 0.4.11（`npx --yes scriptc@0.4.11`） |

#### マーカーを付けたファイル数

| パッケージ | 件数 |
| --- | --- |
| common | 3 |
| dtls | 8 |
| ice | 2 |
| ice-server | 1 |
| rtp | 17 |
| sctp | 2 |
| webrtc | 15 |
| 合計 | 48 |

#### 候補から除外したファイルと理由

チケットの候補 55 件のうち、次の 8 件は検査で条件 2（scriptc ライブラリビルド可能）を満たさなかったため、マーカーを付けていない。どれも Sans-I/O ではある。候補の調査はファイル単体の coverage の exit code で判定していたが、exit code は unreached の blocker を反映せず、ファイル単体では呼ばれない本体の blocker と、ライブラリモード固有の SC4005 も検出しない。

| ファイル | 検出した検査 | 理由 | 対応する後続 |
| --- | --- | --- | --- |
| `common/src/queue.ts` | `--lib` smoke | `*[Symbol.iterator]()` の generator が SC4005（library mode requires an async_free module graph） | A（Sans-I/O barrel の構成員なので、barrel を作る前に直す） |
| `dtls/src/cipher/suites/null.ts` | `--lib` smoke（facade から `encrypt` を呼んだとき） | 基底クラスとシグネチャの違う override（`encrypt(session: any, data: Buffer)` vs `encrypt(...args: any)`）が SC1090 | C |
| `rtp/src/srtp/session.ts` | `--lib` smoke（facade から `Session` を生成したとき） | `any` 型の class field（`ContextCls: any`）が SC1090 | C |
| `rtp/src/srtp/cipher/index.ts` | coverage（unreached / deferred） | `return [] as any` の union 変換（SC2003）、`RtpHeader` 型（SC2001 / SC2009） | C（`RtpHeader` は A の後に C で直す `rtp.ts` に依存） |
| `ice/src/turn/credential.ts` | coverage（unreached） | `credentialRetryOf()` の引数 `Message`（`setAttribute(key, value: any)`）が SC2009、メソッド呼び出しが SC1090 | C（`Message` の型付け、または `Message` を受けない関数への分割） |
| `webrtc/src/errors.ts` | coverage（unreached） | `class OverconstrainedError extends DOMException` が SC1090 | C（`DOMException` 依存部分を別ファイルに分ける） |
| `webrtc/src/negotiation/internalState.ts` | coverage（unreached） | 引数 `RTCRtpTransceiver` の型（`RTCRtpCodecParameters` など）が SC2009 | C（`ridRouteKey` などの純粋な関数を別ファイルに分ける） |
| `webrtc/src/negotiation/iceRestartRequest.ts` | `--lib` smoke（facade から `request()` を呼んだとき） | 引数 `SessionDescription` の型（`GroupDescription`）が SC2009 | C（ufrag の配列を受け取る形にする） |

`common/src/crc.ts` は、チケットの段階で候補から外している（`new Array(256)` の `any[]` が SC2009、非配列要素への代入が SC1090）。A の手順 2 で直す。

#### 各検査の結果

| 検査 | 結果 |
| --- | --- |
| `npm run sans-io:check` | 48 ファイル、違反 0（約 0.12 秒。2026-11-13 の条件の明確化後に再確認） |
| `npm run test:sans-io` | 18 テストすべて成功（2026-11-13 の条件の明確化後、Node v24.22.2）。時刻・乱数（`Date` / `Math.random` / `performance` / Web `crypto` / `crypto` の乱数 export）は違反にしないこと（正常系）、乱数以外の `crypto` export・namespace import・re-export、timer、`console`、動的コード、角括弧での `.constructor` / `__proto__`、アンビエント宣言による上書きを違反にすること（異常系）を確認する |
| `npm run sans-io:scriptc` | static-only coverage: 48 ファイル + facade 7 個で error の group 0、crash 0。facade の網羅: 7 パッケージとも、実行時 export を持つマーカー付きファイルをすべて import し、未マーカーのファイルを実行時 import していない。`--lib` smoke: `common.lib.a` `dtls.lib.a` `ice.lib.a` `ice-server.lib.a` `rtp.lib.a` `sctp.lib.a` `webrtc.lib.a` を生成（2026-11-13 の再実行で約 6 秒。scriptc はダウンロード済み） |
| Node 22 での `sans-io:scriptc` | 理由（Node 24+ が必要）を表示して exit 1（2026-11-13 に `npx node@22`（v22.23.5）で再確認。同じ Node で `sans-io:check` は 48 ファイル違反 0） |
| `npm run type` / `npm run test:small` | 成功（2026-11-13、3 回連続で exit 0）。以前は sctp の `tests/burst.test.ts` の処理時間比テスト（2000 / 8000 メッセージの CPU 時間比、上限 8）が develop でも 8.08〜8.82 で失敗していた。原因は `sctp.ts` が SACK ごとに `sentQueue` 全体を 2 回走査していたこと（reneging 検出と `transmitOnce` の再送走査）。損失のない転送では cwnd が rwnd 上限まで伸び、`sentQueue` が最大約 1048 チャンクになるため、費用が「SACK 数 × in-flight 数」で増えていた。gap-ack / reneged と再送対象のチャンクがあり得るときだけ走査するフラグを入れ、比の中央値は単独実行で 6.8〜7.6 から 4.7〜5.1 になった |
| develop へのリベース後（2026-12-14、develop `9e3a91b34`、Node v24.24.0、キュー経由） | `npm run type` 成功。`npm run sans-io:scriptc` は coverage blocker 0、7 パッケージの `.lib.a` を生成。`npm run test:small` は 9 ワークスペースのうち ice-server 以外すべて成功（sctp の `tests/burst.test.ts` を含む）。ice-server は Chrome E2E がブラウザ導入時に `~/.cache/ms-playwright` を作れず（`/home/ubuntu/.cache` が root 所有）テスト前に終了した。`XDG_CACHE_HOME` を書き込める一時ディレクトリにして `npm run chrome-e2e` を再実行し、4 テストすべて成功。上の行の sctp のフラグ修正は最終差分に含まれない。develop に別チケットで同じ目的の修正（`renegingCandidateCount` / `retransmitCount`）が入り、develop 取り込み時のコンフリクト解消で develop 側を採ったため |
| レビュー修正後（2026-12-14、Node v24.24.0、キュー経由） | `npm run sans-io:scriptc` は coverage blocker 0、7 パッケージの `.lib.a` を生成。`npm run test:sans-io` は 20 テストすべて成功（BOM 付きマーカー、1 行目のマーカーに似た行、分割代入による `constructor` / `__proto__` を追加）。`npm run test:small` は 1 回の実行で exit 0（ice-server の Chrome E2E を含む）。E2E ハーネスの修正は、チケットの 4.4 を参照。その後、書き込み可・検索不可のディレクトリを使えないと判定するよう `scripts/writable-directory.js` を直した（e2e の `npm run test:tools` 21 件成功）。このハーネスの修正は、コンテナ環境（HOME の下が root 所有）への一時的な回避策で、環境の修正後に develop の版へ戻した（次の行） |
| E2E ハーネスを develop の版に戻した後（2026-12-14、Node v24.24.0、キュー経由） | コンテナの `~/.cache`、`~/.config`、`~/.local`、`~/.local/share` はすべて `ubuntu:ubuntu`（755）で、`~/.cache` と `~/.local/share` の下に mkdir / rmdir できることを確認した。`e2e/`、`scripts/`、`packages/ice-server/chrome-e2e/` は develop と同一（`scripts/writable-directory.js` は削除）。`PLAYWRIGHT_BROWSERS_PATH` / `XDG_*` / `HOME` を設定せずに `npm run ci`（`lint:imports type:all doc:check build test`）が exit 0（1007 秒）。ice-server の Chrome E2E は 2 ファイル 4 テスト、e2e の Chrome は 31 ファイル 88 テスト、e2e の DTLS（Playwright Chromium）は 4 ファイル 43 テストが成功し、EACCES / crashpad / SIGTRAP は出なかった。`npm run sans-io:check` は 48 ファイル違反 0、`npm run test:sans-io` は 20 件、e2e の `npm run test:tools` は 16 件（develop と同じ）成功 |
| 静的検査の取りこぼし修正後（2026-12-14、Node v24.24.0） | shorthand プロパティ・export specifier・計算キーの分割代入・分割代入式を検出し、`.mts` / `.cts` / `.tsx` も走査するようにした。`npm run sans-io:check` は 48 ファイル違反 0。`npm run test:sans-io` は 65 件（例示 24 件 + property 41 件）成功。property test を修正前の `check.mjs` に当てると 41 件中 30 件が失敗した。`WERIFT_SANS_IO_CHECK_SEEDS=500 WERIFT_SANS_IO_CHECK_STEPS=30` の深い探索は 1001 件成功。Node v22.24.0 でも `sans-io:check` と 65 件が成功。`scriptc.mjs` は npx の起動失敗を exit 1 で報告し、マーカーのないパッケージの facade を問題として報告する。キュー経由の `npm run sans-io:scriptc` は coverage blocker 0、7 パッケージの `.lib.a` を生成。`npm run test:small` は exit 0 |
| `npm run format` 後のマーカー | 48 ファイルとも 1 行目に残る |
| `npm run doc`（webrtc の typedoc を一時ディレクトリへ生成して `doc/` と比較） | マーカー由来の差分なし |

#### 条件の明確化（2026-11-13）と時刻・乱数の再判定

ユーザー指示により、マーカーの条件を固定版 scriptc の `--lib` ビルドに一本化した。時刻・乱数は静的検査で禁止せず、`--lib` ビルドで判定する。

- **scriptc 0.4.11 の実測**（`/tmp` の probe。tsconfig は `strict` と `strictNullChecks` を有効にした）: `Date.now()`、`new Date().getTime()`、`Math.random()`、`performance.now()`、`import { randomBytes } from "crypto"` は、`coverage --tier static-only` で error 0、`build --lib` で `.lib.a` を生成できた。`performance.timeOrigin` は SC2020（lowering なし）で落ちた。
- **再判定の方法**: 新しい静的検査の規則で、未マーカーのファイルを全件、マーカー付きと仮定して閉包を不動点まで絞り込んだ。旧規則と比べて新たに通るファイルを、static-only coverage と、時刻・乱数の経路を呼ぶ `--lib` probe で確認した。
- **新たに静的検査を通るようになった 4 件**。どれも時刻・乱数以外の blocker で `--lib` の条件を満たさないため、マーカーは付けていない。

| ファイル | 時刻・乱数の `--lib` | マーカーを付けない理由（scriptc 0.4.11） | 対応する後続 |
| --- | --- | --- | --- |
| `common/src/binary.ts` | `random16` / `random32`（`randomBytes`）を呼ぶ probe は成功 | 同じファイルの `any[]`（117 行目など）が SC2009（unreached） | A |
| `rtp/src/extra/processor/dtx.ts` | — | `{}` 型の class field（`internalStats = {}`）が SC1090 | C |
| `rtp/src/extra/processor/dtxCallback.ts` | — | `dtx.ts` の blocker と、mixin による `extends` が SC1090 / SC2008 | C |
| `webrtc/src/media/stats.ts` | `getStatsTimestamp()` が `performance.timeOrigin` の SC2020 で失敗 | 時刻 API 自体の lowering がない。ほかに `Map` の継承（SC1090）など | C（`timeOrigin` を引数で受け取るか、scriptc の対応を待つ） |

- **新たにマーカーを付けた 1 件**: `webrtc/src/media/sender/senderReportHistory.ts`。時刻（単調時刻の秒）を引数で受け取って RTT を求める純粋なロジックで、チケットの候補調査の後に develop の merge で入ったファイル。静的検査と coverage を通り、webrtc の facade に `senderReportRttSec` を足して `--lib` ビルドが通ることを確認した。これでマーカー付きは 48 件（webrtc 15）になった。
- 時刻・乱数を使っていても、従来の barrel（`common/src/index.ts`、`imports/common.ts`、`rtp/src/index.ts`）経由で閉包が崩れるファイル（`dtls/src/handshake/random.ts`、`rtp/src/extra/processor/jitterBuffer.ts` など）は、引き続き A の後に判定する。
- 参考: 再判定の過程で、時刻・乱数と関係なく静的検査と単体の coverage を通る未マーカーのファイルも見つかった（`common/src/type.ts`、`dtls/src/typings/domain.ts`、`rtp/src/extra/processor/interface.ts`、`rtp/src/extra/container/{ogg,webm/ebml}/index.ts`、`webrtc/src/polyfill/{browserIdentity,existingMediaDevices,rtcSessionDescription,trackStop}.ts`、`webrtc/src/types/domain.ts`）。今回の追加要件（時刻・乱数）の範囲外なので、facade での `--lib` 確認とマーカーの付与は行っていない。後続で判定する。

### 2.2 第 2 段階（後続 A の手順 1〜6 と C の一部）

チケット 597ba26a。容易に対応できるモジュール（マーカーと facade の追加、ファイル内の局所修正）と、ファイルの分割・再統合（Sans-I/O barrel の追加）で対応できるモジュールを洗い出して対応した。

#### 検証環境

| 項目 | 値 |
| --- | --- |
| revision | `9d2e65424` + 第 2 段階の未コミット差分。develop（`ecbb58778`）の取り込みと `credential.ts` の分け直しの後、`375f20868` + 未コミット差分で再検証した |
| Node.js | v24.22.2（再検証は v24.24.0） |
| scriptc | 0.4.11（`npx --yes scriptc@0.4.11`） |

#### マーカーを付けたファイル数

| パッケージ | 第 1 段階 | 第 2 段階 | 増分 |
| --- | --- | --- | --- |
| common | 3 | 9 | +6 |
| dtls | 8 | 35 | +27 |
| ice | 2 | 4 | +2 |
| ice-server | 1 | 2 | +1 |
| rtp | 17 | 31 | +14 |
| sctp | 2 | 3 | +1 |
| webrtc | 15 | 25 | +10 |
| 合計 | 48 | 109 | +61 |

#### 区分ごとの対応

| 区分 | 内容 |
| --- | --- |
| E1: 変更なし | マーカーと facade の呼び出しだけを足した。re-export だけの barrel（rtp の ogg / webm ebml）、polyfill の純粋な関数、`types/domain.ts`、`common/src/type.ts`、Sans-I/O barrel の書き換えで閉包が閉じた dtls の handshake / record メッセージ、`transportWideSequence.ts`、`headerExtension.ts` など |
| E2: 局所修正 | `crc.ts`（`Int32Array`）、`binary.ts`（`padStart`）、`queue.ts`（generator でない iterator、`readonly T[]`）、`null.ts`（override のシグネチャ）、`helloDone.ts`（`spec` の型、`deSerialize`）、`dtx.ts`（`Record<string, string>`）、`internalState.ts`（`object` のキー）、`iceRestartRequest.ts`（構造的な interface）、`useSrtp.ts`（`new Array<number>`）、`Object.assign` のコンストラクタ 15 クラス（`"f" in props` による宣言済みフィールドの明示代入）、`RTCRtpSimulcastParameters` のコンストラクタ引数（`Pick<…>`） |
| R: 分割・再統合 | `common/src/sansio.ts` と `imports/commonSansIo.ts`（5 パッケージ）の追加と 55 文（develop の取り込み後の 4 文を含む）の specifier の書き換え、`dtls/src/helper.ts` から `getObjectSummary` を `objectSummary.ts` へ、`webrtc/src/errors.ts` から `OverconstrainedError` を `overconstrainedError.ts` へ、`ice/src/turn/credential.ts` から `Message` を読む部分（`credentialChallengeOf` / `credentialRetryDecisionOf` / `credentialRetryOf`）を `credentialMessage.ts` へ（判定は属性値とワイヤ上の個数を受け取る純粋関数 `credentialRetryDecisionOfChallenge`）。分けた先はマーカーなし。`ice-server/src/turn/auth.ts` からは、hash を使わない PASSWORD-ALGORITHM(S) / nonce cookie の codec を `passwordAlgorithm.ts`（マーカー付き、`auth.ts` が re-export）へ分けた |

- develop の取り込み後の変更: `common/src/bits.ts`（develop が `binary.ts` から分けた `BitWriter` / `getBit`）と `dtls/src/version.ts`（`DtlsRandom` が downgrade sentinel を使うため）にマーカーを付けた。develop が削除した `webrtc/src/polyfill/rtcSessionDescription.ts`（`RTCSessionDescription` はコアの `sdp.ts` に統合された）は facade からも外した。`ice/src/turn/credential.ts` は develop で RFC 8489 の PASSWORD-ALGORITHMS 交渉（`ice-server/src/turn/auth.ts` の import とワイヤ上の重複検査）が入ったので、分割をそれに合わせてやり直した: NONCE / PASSWORD-ALGORITHMS のワイヤ上の個数も `CredentialChallenge` に入れ、`auth.ts` の codec を `passwordAlgorithm.ts` に分けた。develop が追加した、werift-common の Sans-I/O の symbol だけを使う 4 ファイル（`dtls/src/handshake/message/tls13/encryptedExtensions.ts`、`ice/src/sped/draft00/codec.ts`、`webrtc/src/media/sender/writtenTimeline.ts`、それと以前から残っていた `webrtc/src/nonstandard/dummyMedia.ts`）の import を Sans-I/O barrel に替え、ice にも `imports/commonSansIo.ts` を足した。`RTCRtpSimulcastParameters` のコンストラクタ引数は `restrictions` を含む `Pick<…>` にした。
- チケットの候補（3.5）はすべて `sans-io:scriptc` を通ったので、候補から外したファイルはない。
- `codec.ts` / `polyfill/rtpCodec.ts`（webrtc）は `parameters.ts` を経由して落ちていただけで、`parameters.ts` の修正後に通った。
- 第 2 段階の後に、未マーカーの全ファイルを仮にマーカー付きとして静的検査の不動点を取り直した。残る 32 件は C の表（3 章）のファイルと、`polyfill/{trackStop,selectSettings}.ts`、`api/peerConnectionEvents.ts` だけだった。

#### scriptc 0.4.11 で分かったこと

| 書き方 | 結果 | 対応 |
| --- | --- | --- |
| `Iterable<T>` を `for...of` / `Array.from` / `[Symbol.iterator]()` で走査する | `--lib` で SC4005（配列の iterator が generator として扱われる）。`Array.isArray` で分岐しても、`Iterable` 側の分岐で落ちる | `FifoQueue` のコンストラクタ引数を `readonly T[]` にした（changelog に記載） |
| generator メソッド（`*[Symbol.iterator]`） | `--lib` で SC4005 | `next()` を持つ iterator object を返す（戻り値の型注釈は付けない）。尽きた後は done のままにして generator と同じ振る舞いにした |
| `Object.assign(this, props)` | SC2020 | `if ("f" in props) this.f = props.f!;`。`in` は lower できる |
| `new Array(n)`（要素型なし） | SC2009 | `new Int32Array(n)` / `new Array<number>(n)` |
| facade で object literal をクラス型の引数に渡す | SC2002 | 引数を `Pick<Class, …>` にする（TypeScript では同じ型） |
| `Object.entries` | SC2020 | 明示的なフィールドで組み立てる（`FragmentedHandshake.summary`）か、マーカーのないファイルに分ける（`getObjectSummary`） |

#### 公開 API への影響

- `common/src/index.ts` の実行時 export は変更前後で一致した（44 個）。
- 公開型・振る舞いの変更は `changelog.md` の Unreleased に書いた: `FifoQueue` のコンストラクタ引数（`readonly T[]`）と iterator、`props` を受けるコンストラクタ（RTCP 12 クラスと `RTCRtp*Parameters` 7 クラス）が宣言済みフィールドだけをコピーすること、`paddingByte` / `paddingBits` が桁あふれで例外を投げないこと。`npm run doc` で `doc/` と `packages/rtp/doc/` を再生成した。

#### 各検査の結果

| 検査 | 結果 |
| --- | --- |
| `npm run sans-io:check` | 109 ファイル、違反 0（約 0.17 秒） |
| `npm run test:sans-io` | 18 テストすべて成功 |
| `npm run sans-io:scriptc` | static-only coverage: 109 ファイル + facade 7 個で error の group 0、crash 0。facade の網羅: 7 パッケージとも、実行時 export を持つマーカー付きファイル（barrel を含む）をすべて import し、未マーカーのファイルを実行時 import していない。`--lib` smoke: 7 パッケージの `.lib.a` を生成（約 26 秒。scriptc はダウンロード済み） |
| `npm run type` | 成功 |
| `npm run test:small` | 成功（exit 0。webrtc 82 ファイル 1732 テスト成功など） |
| `npm run e2e` | 成功（23 ファイル 67 テスト、Chrome） |
| `npm run wpt` | 成功（PASS 444 / FAIL 532 / TIMEOUT 39、REGRESSION 0）。`overconstrainederror.html` は allowlist にないため、同じ構築を再現する `webrtc/tests/nonstandard/polyfillSelectSettings.test.ts` と、polyfill の公開面が同じ class を指すことを確かめる `polyfillOverconstrainedError.test.ts` で確認した |
| `npm run format` 後のマーカー | 109 ファイルとも 1 行目に残る（`sans-io:check` で確認） |
| 再検証（develop 取り込み後） | `npm run type` 成功、`npm run sans-io:scriptc` 成功（109 ファイル、blocker 0、7 パッケージの `.lib.a`）、`npm run test:small` は ice の `test_connect_with_stun_server`（公開 STUN サーバー `stun.l.google.com` から srflx が取れない）だけが失敗し、単独の再実行では 3 回とも成功。ほかの workspace と import-test は成功。`npm run doc` で差分なし。TURN の credential 判定の分け直しは `packages/ice` の `npm run test:pion-turn` / `npm run test:coturn`（Docker）でも成功。`npm run e2e` / `npm run wpt` は再実行していない |

## 3. 後続 A〜E

### A. Sans-I/O barrel の追加（2 barrel 方式）— 手順 1〜6 は実施済み

- **状態**: 手順 1〜6 は第 2 段階（2.2）で実施済み。残りは手順 7（rtp の Sans-I/O barrel）だけ。
- **目的**: 従来の barrel 経由で `event` / `log` / `network` / `transport` を巻き込んでいるファイルを、import の specifier を変えるだけで Sans-I/O にできるようにする。
- **実施した内容**:
  1. （不要になった）`random16` / `random32` の分離。`randomBytes` は `--lib` でビルドできるため、`binary.ts` に残した。
  2. Sans-I/O barrel の構成員を直してマーカーを付けた: `crc.ts`（`Int32Array` のテーブル）、`binary.ts`（`paddingByte` / `paddingBits` を `padStart` に）、`queue.ts`（generator でない iterator、コンストラクタ引数を `readonly T[]` に）、`type.ts`（変更なし）。`binaryData.ts` は第 1 段階でマーカー付きになっていた。
  3. `common/src/sansio.ts`（マーカー付き、`binary` / `binaryData`（`export * as`）/ `crc` / `number` / `queue` / `type` の re-export）を追加し、`common/src/index.ts` を `export * from "./sansio"` と `event` / `log` / `network` / `promise` / `transport` の re-export だけにした。実行時 export の一覧（44 個）が変更前後で一致することを確認した。
  4. `packages/{dtls,ice,rtp,sctp,webrtc}/src/imports/commonSansIo.ts`（マーカー付き。dtls は `asn1` も）を追加した。ice は develop の取り込み後に、`sped/draft00/codec.ts`（`crc32`）のために追加した。
  5. named import（`export { … } from` を含む）の名前がすべて Sans-I/O barrel の export に含まれる文を AST で洗い出し、specifier だけを書き換えた（51 文）。書き換えられない文の理由は `debug`（B）、`Event` / `Transport` / `UdpTransport` など（I/O 本体）、`Address` / `InterfaceAddresses` / `TlsConnectionOptions`（型だけの名前を `type` なしで import している）だった。
  6. `sans-io:scriptc` を通ったファイルにマーカーを付け、facade に呼び出しを足した（2.2）。
- **残っている作業（手順 7）**: rtp の Sans-I/O barrel（`imports/rtp.ts` の対になるもの）は、rtp の RTCP / RTP パケット（`rtp/src/rtp/rtp.ts`、`rtp/src/rtcp/rtcp.ts` など）がマーカー付きになってから（C / B の後に）追加する。`rtp/src/index.ts` は `import "buffer"` の副作用を持つ公開 entry なので、内部ファイル（例: `rtp/src/sansio.ts`）にし、package の `exports` には出さない。`webrtc/src/utils.ts` の純粋な関数（`andDirection`、`compactNtp` など）は、利用側が `imports/rtp` に依存しているので、この barrel の後に再判定する。
- **新しく書くコード**: werift-common の Sans-I/O の symbol だけを使うファイルは、Sans-I/O barrel（`common/src/sansio.ts`、`imports/commonSansIo.ts`）から import する（ルート `AGENTS.md` Do 14）。
- **検証コマンド**: `npm run sans-io:check`、`npm run sans-io:scriptc`、変更したパッケージの `npm test`、`npm run type`、`npm run test:small`。

### B. log の注入（時刻・乱数は `--lib` で落ちる場合だけ）

- **目的**: `log.ts`（`debug()`）への依存を、引数や戻り値での注入に替える。時刻・乱数は 2026-11-13 の条件の明確化で `--lib` ビルドの判定に任せたため、`--lib` で落ちる API（`performance.timeOrigin` など）を使う場合だけ注入する。
- **対象ファイル**: `debug` を import するファイル（`dtls/src/record/receive.ts`、`dtls/src/context/dtls.ts`、rtp の codec / RTCP など、A の対象外にしたもの）と、`--lib` で落ちる時刻 API を使う `webrtc/src/media/stats.ts`（`performance.timeOrigin`）。時刻・乱数だけが理由だったファイルは、決定の変更で注入が不要になった（`dtls/src/handshake/random.ts` と `rtp/src/extra/processor/dtx.ts` は第 2 段階で `--lib` を通ってマーカー付きになった）。`webrtc/src/sdp.ts`（session id）、`rtp/src/extra/processor/jitterBuffer.ts` などは、ほかの依存（`debug`、`Event`、rtp の従来の barrel）を外した後に `--lib` で判定し、通らないものだけ B か C に回す。
- **作業手順**:
  1. ログは、関数を注入するか、状態や警告を戻り値で返す形にする。
  2. `--lib` で落ちる時刻・乱数 API だけ、時刻は `nowMs: number`、乱数は生成済みの値か生成関数を引数で受け取る。
  3. 呼び出し側（マーカーのないファイル）で、従来の `debug` と、注入に替えた時刻・乱数の API を渡す。
- **前提となる後続**: A。
- **公開 API への影響**: 内部 API の引数が増える可能性がある。公開 API はデフォルト値で互換を保つ。
- **検証コマンド**: `npm run sans-io:check`、`npm run sans-io:scriptc`、変更したパッケージの `npm test`、`npm run type`、`npm run test:small`。DTLS / SDP に触れる場合は `npm run e2e` と `npm run wpt`。
- **完了条件**: 対象ファイルにマーカーが付き、上の検証が通る。

### C. scriptc 固有の blocker の解消

- **目的**: Sans-I/O ではあるが、scriptc 0.4.11 で lower できない構文を書き換える。
- **済んだもの（第 2 段階）**: `ice/src/turn/credential.ts`（`Message` を読む部分の分離）、`dtls/src/cipher/suites/null.ts`（override のシグネチャ）、`dtls/src/handshake/message/server/helloDone.ts`（`{}` 型の `spec`）、`dtls/src/helper.ts`（`getObjectSummary` の分離）、`rtp/src/extra/processor/dtx.ts`（`{}` 型の field）、`webrtc/src/{errors,negotiation/internalState,negotiation/iceRestartRequest}.ts`、`Object.assign` のコンストラクタ（`dtls/src/handshake/extensions/{ellipticCurves,renegotiationIndication,signature,useSrtp}.ts`、`rtp/src/rtcp/{header,rr,sdes,sr}.ts`、`rtp/src/rtcp/psfb/{fullIntraRequest,pictureLossIndication,remb}.ts`、`rtp/src/rtcp/rtpfb/nack.ts`、`webrtc/src/media/parameters.ts`）。
- **対象ファイル**（第 2 段階の後、静的検査は通るが scriptc で落ちるもの）:

| ファイル | blocker（scriptc 0.4.11） | 備考 |
| --- | --- | --- |
| `rtp/src/rtp/rtp.ts` | `RtpHeader` の object spread、`Object.assign`、`any[]` | 公開クラス `RtpPacket` / `RtpHeader` の中心。直すと次の行の多くが通る見込み |
| `rtp/src/codec/{base,g711,g722,h264,h265,mp4a,opus,telephoneEvent,vp8,vp9}.ts`、`rtp/src/rtp/{continuity,padding,rtx,sendHeaderExtensions}.ts`、`rtp/src/util.ts`、`rtp/src/srtp/packet.ts`、`webrtc/src/media/receiver/statistics.ts` | `rtp.ts` の blocker を経由する。codec は override のシグネチャと static の `this` も | `rtp.ts` の後に判定する |
| `sctp/src/chunk.ts` | class 継承（program 外の class、継承フィールドの再宣言、static member の class 値経由読み出し） | 公開 class 階層 |
| `dtls/src/record/builder.ts` | 引数 `DtlsContext`（transport の callback を含む） | 必要な値だけを受け取る形にする |
| `ice/src/exceptions.ts` | `Error` 継承と `Message` field | |
| `rtp/src/srtp/session.ts`、`rtp/src/srtp/cipher/index.ts` | facade で `Context`（crypto）なしに具体化できない。`cipher/index.ts` は `return [] as any`（SC2003）と `RtpHeader` | D の後 |
| `rtp/src/extra/processor/{interface,dtxCallback}.ts` | mixin（computed `extends`、関数型の optional field） | |
| `rtp/src/transport.ts` | `Partial<…>` 型の引数 | |
| `webrtc/src/media/stats.ts` | `performance.timeOrigin`（lowering なし）、`Map` の継承 | B と合わせて |
| 第 2 段階で分けた非 Sans-I/O の部分: `dtls/src/objectSummary.ts`（`Object.entries`）、`webrtc/src/overconstrainedError.ts`（`extends DOMException`）、`ice/src/turn/credentialMessage.ts`（`Message`） | 分けた理由そのもの | マーカーは付けない |

- **対象外**: `webrtc/src/polyfill/{trackStop,selectSettings}.ts`、`webrtc/src/api/peerConnectionEvents.ts` は `MediaStreamTrack` / `OverconstrainedError` を扱うブラウザ API の表面で、facade から意味のある呼び出しができないため、必要になるまでマーカーの対象にしない。
- **作業手順**:
  1. `sans-io:scriptc` の出力（code / scope / 位置）で blocker を確認する。
  2. `Object.entries` / `Object.assign` / object spread / `any[]` / `any` 型の field を、型の付いた明示的なコードに書き換える。`Object.assign(this, props)` は `if ("f" in props) this.f = props.f!;` の列にすると、明示的な `undefined` の扱いまで同じになる（未宣言のプロパティはコピーされなくなるので changelog に書く）。class 継承の問題は、override のシグネチャを揃えるか、継承をやめて合成にする。
  3. lower できない型（`Message`、`DtlsContext` など）を引数に持つ関数は、純粋な部分を別ファイルに分けるか、必要な値だけを受け取る形にする（第 2 段階の `credential.ts` / `iceRestartRequest.ts` と同じ）。
  4. 直したファイルにマーカーを付け、facade に呼び出しを足す。facade で object literal をクラス型の引数に渡すと SC2002 になるので、引数の型は `Pick<…>` などの構造的な型にする（`RTCRtpSimulcastParameters`）。
- **前提となる後続**: A の手順 1〜6（済み）。
- **公開 API への影響**: `sctp/src/chunk.ts` の class 階層、`rtp` の `RtpHeader` / `RtpPacket` は公開 export に含まれるため、型と振る舞いの互換を確認する（`type:public` を含む `npm test`）。
- **検証コマンド**: `npm run sans-io:check`、`npm run sans-io:scriptc`、変更したパッケージの `npm test`、`npm run type`、`npm run test:small`、`npm run e2e`。WPT に関わるものは `npm run wpt`。
- **完了条件**: 対象ファイルにマーカーが付き、上の検証が通る。

### D. 暗号 provider の注入

- **目的**: AES-CTR / GCM / HMAC / hash を interface 越しに受け取る形にし、暗号を使う層も Sans-I/O にする（`node:crypto` の実行時 import は禁止。`import type` は可）。
- **対象ファイル**: `rtp/src/srtp/{cipher,context}/**`、`ice-server/src/stun/message.ts`、`ice/src/stun/message.ts`、`dtls/src/cipher/**`。
- **作業手順**:
  1. 必要な操作（`encrypt(key, iv, data)`、`hmac(algorithm, key, data)` など）を interface にまとめ、マーカー付きファイルでは `import type` で受け取る。
  2. `node:crypto` を使う実装はマーカーのないファイルに置き、呼び出し側から渡す。
  3. scriptc 0.4.11 の `--lib` は `createCipheriv` / `createDecipheriv` を SC4005 で拒否するので、ネイティブ化するときは host 側の callback（profile の `callbacks`）で提供する。
- **前提となる後続**: A〜C。A〜C の後に、ネイティブ化の需要と scriptc の対応状況を見て要否を判断する。
- **公開 API への影響**: 内部構造の変更が大きい。SRTP / DTLS / STUN の公開 class のコンストラクタ引数を変えない（既定の provider を内部で使う）。
- **検証コマンド**: `npm run sans-io:check`、`npm run sans-io:scriptc`、変更したパッケージの `npm test`、`npm run type`、`npm run test:small`、`npm run e2e`、`npm run wpt`。
- **完了条件**: 対象ファイルにマーカーが付き、上の検証が通る。

### E. `node:net` の除去

- **目的**: `isIPv4` / `isIPv6` を純粋な実装に置き換え、STUN 属性の parse / serialize を Sans-I/O にする。
- **対象ファイル**: `ice-server/src/stun/{attributes,ip}.ts`（`ice` 側で同じものを使っている箇所を含む）。
- **作業手順**:
  1. IPv4 / IPv6 の判定と正規化を純粋な関数として実装し、`node:net` の結果と一致することをテストする。
  2. `attributes.ts` 固有の scriptc blocker を確認して直す（C と同じ方法）。
  3. マーカーを付け、ice-server / ice の facade に呼び出しを足す。
- **前提となる後続**: A。
- **公開 API への影響**: なし。
- **検証コマンド**: `npm run sans-io:check`、`npm run sans-io:scriptc`、`cd packages/ice-server && npm test`、`cd packages/ice && npm test`、`npm run type`、`npm run test:small`。
- **完了条件**: 対象ファイルにマーカーが付き、上の検証が通る。

## 4. 推奨する実施順と依存関係

```text
A ──┬── B ──┐
    ├── C ──┼── D（A〜C の後に要否を判断）
    └── E ──┘
```

- A の手順 1〜6 は済んでいる（「構成員の型付け → Sans-I/O barrel の追加 → specifier の書き換え → マーカーの付与」の順で行った。構成員を直す前に barrel を足すと、barrel を使う全員が `--lib` で落ちる）。
- B / C / E は A の後なら並行して進められる。
- rtp の Sans-I/O barrel は、rtp の RTP / RTCP パケットが C でマーカー付きになってから追加する（A の手順 7）。
- D は A〜C の後に要否を判断する。

## 5. 見直し条件

- **scriptc を CI で実行するか**: scriptc が 1.0 になったとき、またはマーカー付きファイルが大きく増えたとき（A の完了時など）に、Node 24 の CI job（`paths` で `packages/*/src/**` と `tools/sans-io/**` に限定）の追加を検討する。それまでは `sans-io:scriptc` を手動で実行し、結果を PR に書く。
- **後続 D の方式**: scriptc の `--lib` が `createCipheriv` / `createDecipheriv` を扱えるようになったら、host callback ではなく scriptc 内で暗号を使う方式を再検討する（`node:crypto` の乱数以外の実行時 import を禁止する規則は維持するかも含めて判断する）。
- **scriptc のバージョンを上げるとき**: `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を変え、`sans-io:scriptc` を実行する。時刻・乱数の可否もこのビルドで決まるので、2 章の再判定（`performance.timeOrigin` など）もやり直す。診断コードと対応範囲が変わるため、失敗したファイルは個別に原因を確認し、この文書の除外理由も更新する。
