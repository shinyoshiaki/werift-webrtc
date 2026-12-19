# Sans-I/O モジュールの後続プラン

`// werift:sans-io` マーカー（ファイル 1 行目）を付けたモジュールを増やすための計画。現状の棚卸しと、scriptc の更新（波 0）、障害の根ごとに切った波 1〜5 をまとめる。後続チケットはこの文書を元に起票する。

2026-12-18 に、第 2 段階までの後続 A〜E を棚卸しからやり直して書き直した（チケット 1e39f8ec）。旧 A〜E と波の対応は 4 章の末尾にある。第 1・2 段階の詳しい検証記録は、この文書の git 履歴（`5be0de4bb` 以前の版）にある。

---

## 1. 定義と検査

規約の本文はルート `AGENTS.md` の Do 14（Sans-I/O modules）にある。ここでは要約だけを書く。

マーカーの条件は「**固定版 scriptc（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`、現在 0.6.0）の `--lib` でビルドできること**」に一本化している（2026-11-13）。判定の正は `npm run sans-io:scriptc` で、静的検査は CI で速く回すための前段のガード。

| 条件 | 内容 | 判定する検査 |
| --- | --- | --- |
| scriptc `--lib` ビルド可能（マーカーの条件） | `scriptc coverage --tier static-only --fail-on blockers` で reached / unreached / deferred のどこにも error の group がなく、パッケージの facade（`tools/sans-io/scriptc/<pkg>.entry.mts`）経由の `scriptc build --lib` で `.lib.a` を生成できる | `npm run sans-io:scriptc`（手動） |
| 時刻・乱数 | `Date`、`Math.random()`、`performance`、Web `crypto`、`crypto` / `node:crypto` の乱数 export（`randomBytes` / `randomInt` / `randomUUID` / `randomFillSync` / `getRandomValues`）の named import は、静的検査では禁止しない。`--lib` ビルドが通ればマーカーを付けてよい。lowering のない API を使うファイルはビルドで落ちる（0.4.11 では `performance.timeOrigin`。0.6.0 では通る。3.4） | `npm run sans-io:scriptc` のみ |
| それ以外の I/O | ファイル自身と、それが**実行時に** import するすべてのファイルが、I/O（socket / file / `process` / `fetch`）、timer、`async` / `Promise`、カスタム `Event`、`common/src/log.ts` / `console`、動的コード、乱数以外の Node builtin（`node:crypto` の cipher / HMAC / hash を含む）と npm パッケージの実行時 import を持たない。`import type` は対象外。`Buffer` は許可する | `npm run sans-io:check`（CI）。`sans-io:scriptc` の最初でも実行する |

- I/O・送信・暗号・ログは、引数・戻り値・`import type` した interface で呼び出し側から注入する。時刻・乱数は `--lib` で落ちる場合だけ注入する。
- barrel は 2 種類ある。従来の barrel（`common/src/index.ts`、`imports/common.ts` など。マーカーなし）と、Sans-I/O 専用の barrel（マーカー付き、マーカー付きモジュールの re-export だけ。`common/src/sansio.ts`、`imports/commonSansIo.ts`）。
- static-only coverage の error 0 は `--lib` ビルドの成功を保証しない（例: `srtp/session.ts` は coverage を通るが、facade 経由の `--lib` で `ContextCls: any` が SC1090 になった）。マーカーの可否は facade 経由の `--lib` で決める。

### マーカー付きファイルの一覧

この文書には一覧を書かない。マーカーそのものが正（SSOT）で、次のコマンドで列挙できる。

```sh
node tools/sans-io/check.mjs --list
```

### 検査

| コマンド | 内容 | 実行される場面 |
| --- | --- | --- |
| `npm run sans-io:check` | マーカー位置、実行時 import の閉包、禁止 API（時刻・乱数を除く）の静的検査（`tools/sans-io/check.mjs`、Node 22.18+、追加依存なし） | `test:small`（ローカル + CI） |
| `npm run test:sans-io` | 静的検査のテスト（例示 + property） | `test:small`（ローカル + CI） |
| `npm run sans-io:scriptc` | 静的検査 → facade の網羅 → 全マーカー付きファイルと facade の static-only coverage → パッケージごとの `--lib` smoke（`SCRIPTC_VERSION` で固定） | 手動のみ（Node 24+。初回は約 550MB のダウンロード） |

## 2. これまでの結果（要約）

| 段階 | チケット | マーカー付き | 主な内容 |
| --- | --- | --- | --- |
| 第 1 段階 | — | 48 件 | 静的検査と scriptc 検査の導入、変更なしで通るファイルへのマーカー付与、条件の `--lib` への一本化 |
| 第 2 段階 | 597ba26a | 109 件（+61） | common の Sans-I/O barrel（`common/src/sansio.ts`）と 5 パッケージの `imports/commonSansIo.ts`、specifier の書き換え 55 文、局所修正（`Object.assign` のコンストラクタ 15 クラスなど）、非 Sans-I/O 部分の分離（`objectSummary.ts`、`overconstrainedError.ts`、`credentialMessage.ts`、`passwordAlgorithm.ts`） |
| 第 3 段階 | 1e39f8ec | 187 件（+78） | scriptc 0.6.0 更新、波 0〜3（`common/src/ip.ts`、rtp の Sans-I/O barrel、IP 判定の純粋化、ログの callback 注入、`RtpHeader` / RTCP / codec の局所修正）。詳細は 3.5・7 章 |

### scriptc で分かった書き方（0.4.11。0.6.0 でも同じ診断になることを 3.4 で確認）

| 書き方 | 結果 | 対応 |
| --- | --- | --- |
| `Iterable<T>` を `for...of` / `Array.from` / `[Symbol.iterator]()` で走査する | `--lib` で SC4005 | 引数を `readonly T[]` にする |
| generator（`*[Symbol.iterator]`） | `--lib` で SC4005 | `next()` を持つ iterator object を返す |
| `Object.assign(this, props)` | SC2020 | `if ("f" in props) this.f = props.f!;` の列。未宣言のプロパティはコピーされなくなる（changelog に書く） |
| `new Array(n)`（要素型なし）、`any[]` | SC2009 | `new Int32Array(n)` / `new Array<number>(n)` / 要素型の付いた配列 |
| facade で object literal をクラス型の引数に渡す | SC2002 | 引数を `Pick<Class, …>` などの構造的な型にする |
| `Object.entries` | SC2020 | 明示的なフィールドで組み立てるか、マーカーのないファイルに分ける |
| any 型の class field（`msgType = X as any` を含む）、`{}` 型の field | SC1090 | 型を付ける |
| 基底と異なる override のシグネチャ | SC1090 | 引数の型を基底に揃える |
| `extends DOMException` / `Map` の継承、program 外の class の継承、mixin（computed `extends`） | SC1090 | 継承をやめて合成にするか、マーカーのないファイルに分ける |
| I/O を持つクラス型（`DtlsContext`、`Message`、`RTCRtpReceiver` など）を引数や field に持つ | SC2009 / SC2001 | 必要な値だけを受け取る形にするか、構造的な interface / generics で受ける |
| （0.6.0）関数を持つ object（`binaryData` の `DataType`）を、再帰的な union（`TypeOrSchema`）や `unknown` の型の値として持つ | coverage は通るが、`--lib` で SC4005（Node.js の呼び出しに到達。位置は出ない） | generic の型引数（`<S extends TypeOrSchema>`）で受ける。`decode` はこの形なので通る |

### 公開 API への影響（第 2 段階）

`FifoQueue` のコンストラクタ引数（`readonly T[]`）と iterator、`props` を受けるコンストラクタ（RTCP 12 クラスと `RTCRtp*Parameters` 7 クラス）が宣言済みフィールドだけをコピーすること、`paddingByte` / `paddingBits` が桁あふれで例外を投げないこと。`changelog.md` に記載済み。

## 3. 現状の棚卸し

### 3.1 件数（着手時 `4174e358d`、develop `5be0de4bb`）

波 0〜3 の実施後の件数と残りは 3.5。以下の表は着手時の棚卸し（基準）。

`packages/*/src` の 456 件のうち、マーカー付きは 109 件（違反 0）、未マーカーは 347 件。テスト専用の `pbt` 6 件を除いた製品コード 341 件を、次のように分類した。

| 区分 | 件数 | 内容 | 行き先 |
| --- | --- | --- | --- |
| S: 静的検査は閉じている（scriptc だけが障害） | 66 | — | — |
| └ S0: static-only coverage の error が 0 | 27 | dtls 16（`cipher/dtls12Suites`、`engine/v1_3/{epoch0-record-sequence,handshake-flights}`、`handshake/extensions/{ids,signatureAlgorithms,supportedVersions,unique}`、`handshake/message/tls13/{ack,certificate,certificateRequest,certificateVerify}`、`handshake/validation`、`objectSummary`、`peer`、`record/v1_3/header`、`retransmission`）、ice 4（`gatheringError`、`sped/draft00/{codec,constants,types}`）、rtp 2（`extra/processor/interface`、`srtp/session`）、webrtc 5（`api/compatibilityOptions`、`media/sender/writtenTimeline`、`polyfill/{targets,trackStop}`、`webidl`） | 波 1 |
| └ S1: `rtp/rtp.ts` の 3 箇所だけが障害 | 本体 + 13 | `rtp.ts` の `Object.assign`（SC2020）、`any[]`（SC2009）、`RtpHeader` の object spread（SC1090）。同じ診断だけで止まっているのは `rtp/{padding,rtx,continuity,sendHeaderExtensions}`、`srtp/packet`、`codec/{base,g711,g722,h265,mp4a,opus,vp8}`、webrtc の `media/sender/retransmissionHistory` | 波 1 |
| └ S2: ファイル内の 1 箇所の局所修正 | 4 | dtls `handshake/message/tls13/{encryptedExtensions,keyUpdate,newSessionTicket}`（`msgType = … as any`）、webrtc `media/trackConstraints`（index signature を持つ object の spread） | 波 1 |
| └ S3: 自前の障害がある、または構造の変更が必要 | 21 | codec `h264` / `vp9` / `telephoneEvent`（static の `this`、`packetize` の override シグネチャ、`any[]`）と `rtp/util.ts`（`RtpMediaClock` を含む union）は波 2。残りの `extra/processor/dtxCallback`（mixin）、`transport.ts`（`Partial`）、`srtp/cipher/index`、`sctp/chunk`（class 階層）、`ice/{exceptions,candidateError}`、`stun/rawAttributeValue`（ice / ice-server。`Message` 型）、webrtc の `routing/{pendingRoutes,routeTable,unknownSsrc}`、`negotiation/{offerMunging,transceiverPairing}`、`media/{stats,receiver/statistics}` は波 4・5、`overconstrainedError` / `polyfill/selectSettings` は対象外 | 波 2・4・5・対象外 |
| L: `debug` だけが原因で full barrel に依存 | 13 | `rtp/rtcp/{rtcp,psfb/index,rtpfb/index,rtpfb/twcc,rtpfb/twccReceiveTiming}`、`rtp/red/{packet,encoder}`、`codec/{av1,index}`、`extra/container/webm/util`（specifier だけ）、dtls `record/{receive,message/reassembler}`、ice `internal/selectAddresses`（`network.ts` の `normalizeFamilyNodeV18` だけ） | 波 2（`receive.ts` は波 5） |
| R: `rtp/src/index.ts`（`import "buffer"`）経由 | 13 | `extra/processor/{jitterBuffer,mute,ntpTime}` とその `*Callback`、`rtp/red/handler`、webrtc の `media/extension/rtpExtension`、`media/sender/{cumulativeResult,estimators/twccFeedbackAdapter}`、`transport/dtls-srtp`、full barrel の `dtls/src/imports/rtp.ts` / `webrtc/src/imports/rtp.ts` | 波 2 |
| N: `node:net` の `isIPv4` / `isIPv6` | 5 + 連鎖 | `ice-server/stun/ip.ts`、`ice/internal/resolveHostAddresses.ts`、webrtc `transport/iceCandidateAttribute.ts`、`sdp.ts`、ice `candidate.ts`。前の 3 件の置き換えで `ice-server/stun/attributes.ts`、`ice/stun/attributes.ts`、`ice/internal/hostPreference.ts` の閉包も閉じる | 波 3 |
| C: 暗号の実行時 import | 多数 | 根の影響が大きいのは `ice-server/stun/message.ts`（ice / ice-server の 8 件が依存）、`rtp/srtp/context/context.ts`（4 件）、dtls の `cipher/**` | 波 4 |
| X: 本質的に I/O | 残り | socket / timer / `async` / `Promise` / `Event` / fs / stream を本体に持つもの（ICE・DTLS のフライトとエンジン、SCTP・PeerConnection 本体、recorder など） | 対象外 |

### 3.2 波 2・3 の事前の実測

一時 worktree で依存だけを外し、静的検査の閉包と static-only coverage を確認した（本体のコードは変えていない）。

- **L（`debug` を no-op に置き換え、specifier を `commonSansIo` に替えた場合）**: 13 件とも静的検査の閉包が閉じる。coverage は `red/{packet,encoder}`、`webm/util`、`record/message/reassembler` が error 0。残る診断は次のとおり。
  - `rtpfb/twcc.ts:59` の `Object.assign`（SC2020）。`rtcp.ts`、`rtpfb/index.ts`、`twccReceiveTiming.ts` はこれを経由して止まる。
  - `psfb/index.ts:18` と `rtpfb/index.ts:26` の、コンストラクタの先頭で代入しない field への definite assignment assertion（`feedback!:`、SC1090）。
  - `codec/av1.ts:144` の `any[]`（SC2009）と `:521` の `packetize` の override シグネチャ（SC1090）。`codec/index.ts` は全 codec を経由する。
  - `record/receive.ts` の引数 `DtlsContext`（transport の callback を含む、SC2009）。構造の変更が要るため波 5 に回す。
- **N（`isIPv4` / `isIPv6` を純粋な関数に置き換えた場合）**: `ice-server/stun/ip.ts`、`ice/internal/{resolveHostAddresses,hostPreference}.ts`、webrtc の `transport/iceCandidateAttribute.ts` は coverage の error 0。`ice-server/stun/attributes.ts`（`ice/stun/attributes.ts` はその re-export）は、`ATTRIBUTES` 表の pack 関数の型（`attributes.ts:167`、可変長の関数値を別のシグネチャの位置に置く、SC1090）だけが残る。`sdp.ts` と ice の `candidate.ts` は、ほかの依存（`crypto`、webrtc の transport 群）で引き続き閉じない。

### 3.3 再現方法

1. `tools/sans-io/check.mjs` の export（`listSourceFiles`、`runtimeModuleReferences`、`classifySpecifier`、`findForbiddenApis`、`hasMarker`）を使う使い捨てのスクリプトで、未マーカーの全件をマーカー付きと仮定する。自身に違反があるファイルと、それに実行時依存するファイルを不動点まで除き、残ったものを S とする。除かれたファイルは、到達する「自身に違反があるファイル」の組で L / R / N / C / X に分ける。
2. S の各ファイルに `npx --yes scriptc@<SCRIPTC_VERSION> coverage --tier static-only --fail-on blockers --print diagnostics <file>` を当て、error の group を数える。
3. 依存を外した場合の効果は、`git worktree add --detach <tmp-dir> HEAD` の一時 worktree で該当の import だけを置き換えて 1・2 をやり直す。

スクリプトはリポジトリに置かない。件数は develop の変更で動くため、着手時に取り直す。

### 3.4 scriptc 0.6.0 の実測（2026-12-18）

最新の scriptc は 0.6.0（2026-12-15 公開、Node.js 24 以上）。`6b157f3a7` の一時 worktree で `SCRIPTC_VERSION` だけを 0.6.0 に替えて測った。3.1・3.2 の件数は 0.4.11 で取ったもので、0.6.0 での差はこの節にまとめる。

- **CLI**: `coverage --tier static-only --fail-on blockers --print diagnostics` と `build --lib --profile` はそのまま使える（`build --lib` は `--tier` を受け付けず、ライブラリは常に static tier）。`tools/sans-io/scriptc.mjs` は版の定数を変えるだけで動く。
- **既存のマーカー付き 109 件**: static-only coverage は 109 件と facade 7 個すべてで error 0。`--lib` smoke は ice / ice-server / rtp / sctp / webrtc は成功し、**common と dtls が SC4005**（`library mode requires an async_free module graph, and this graph reaches calls into Node.js (@scriptc/node)`、位置は facade の 1 行目だけ）で失敗する。
  - 原因の切り分け: facade の export を 1 つに絞っても全件落ちる。モジュール単位では、`binaryData` の schema を読み込み時に作る dtls の 20 件（handshake の extension 4 件とメッセージ 12 件、`handshake/random.ts`、record のメッセージ 3 件）が落ち、common の各モジュールは単独では通る。呼び出し単位の probe では `binaryData.encode` だけが落ちる。さらに絞ると、`DataType` の値を `TypeOrSchema` 型の変数に入れるだけで落ちる（`unknown` 型の引数でも同じ）。generic の型引数（`<S extends TypeOrSchema>`）で受ける版は通る。
  - 対応: `encode(obj, typeOrSchema: TypeOrSchema)` を `decode` と同じ generic の形にする。公開型は TypeScript 上は互換。直した後、facade の全 export で `--lib` が通ることを確かめる（波 0）。
- **時刻・乱数**: `randomBytes` / `randomInt` / `randomUUID`（`crypto`）、Web `crypto.getRandomValues`、`Date.now()`、`new Date().getTime()`、`Math.random()`、`performance.now()` は 0.4.11・0.6.0 とも `--lib` で通る。`performance.timeOrigin` は 0.6.0 では `--lib` で通る（0.4.11 では SC2020）。
- **暗号**: `createHmac` は 0.6.0 の `--lib` で通る。`createCipheriv` は 0.6.0 でも SC4005（`reaches crypto.createCipheriv and createDecipheriv`）。静的検査は乱数以外の `crypto` の実行時 import を禁止しているので、HMAC を許すかどうかは規則の判断になる（6 章）。
- **候補 66 件（S）の coverage**: 63 件は 0.4.11 と同じ error 数。差は次の 3 件で、どれも区分は変わらない。
  - `webrtc/media/stats.ts`（3 → 2）と `media/receiver/statistics.ts`（4 → 3）: `performance.timeOrigin` の SC2020 が消え、`Map` の継承とクラス値による生成だけが残る。
  - `rtp/extra/processor/dtxCallback.ts`（2 → 1）: computed `extends` の SC1090 が消え、mixin の値の型（SC2008）だけが残る。
- **3.2 の probe（L・N）**: L は 0.4.11 と同じ診断。N では `ice-server/stun/attributes.ts` と `ice/stun/attributes.ts` の SC1090（`attributes.ts:167`）が消え、6 件とも error 0 になった。

### 3.5 実施後の状態（2026-12-18、波 0〜3 完了）

`packages/*/src` は 462 件（新規追加した `common/src/ip.ts`、`rtp/src/sansio.ts`、`rtp/src/codec/depacketize.ts`、`rtp/src/rtcp/psfb/feedback.ts`、`rtp/src/rtcp/rtpfb/feedback.ts`、`webrtc/src/imports/rtpSansIo.ts` を含む）。マーカー付きは 187 件（着手時 109 件から +78）、未マーカーは 275 件（テスト専用の `pbt` 6 件を除く製品コード 269 件）。

パッケージ別のマーカー付き件数（着手時 → 実施後）: common 9 → 10、dtls 35 → 54、ice 4 → 12、ice-server 2 → 4、rtp 31 → 67、sctp 3 → 3、webrtc 25 → 37（合計 109 → 187）。

- **必達 36 件**: すべてマーカー付きで facade 経由の `--lib` を通した（波 1 は S1 14 件・S2 4 件、波 2 は L 10 件と `rtp/src/sansio.ts`、波 3 は 7 件）。`rtp/src/sansio.ts` はマーカー付きの rtp モジュールと共通の `imports/commonSansIo.ts` だけを re-export する。完了条件の「`packages/*/src` に `node:net` の `isIPv4` / `isIPv6` の実行時 import を残さない」に合わせ、`ice/src/internal/defaultRoute.ts` の `isIPv6` も `imports/commonSansIo` に差し替えた。
- **判定の対象 44 件**: 38 件をマーカー付きにし（S0 24 件、codec 5 件、`rtp/src/util.ts`、R 8 件）、残り 6 件を見送りとして記録した。facade の `--lib` で落ちたものの診断は次のとおり（行位置はマーカーなしの現在のファイル行）。
  - dtls `src/objectSummary.ts:9:3` — `SC2020`（`Object.entries` に scriptc の lowering がない）→ 波 5（明示的な集計に分けるか非 Sans-I/O のまま）
  - rtp `src/extra/processor/interface.ts:51:5` — `SC1090`（`((o: Output) => void) | undefined` 型の class field）→ 波 5（mixin を合成へ）
  - rtp `src/extra/processor/jitterBufferCallback.ts:8` — `SC2008`（`SimpleProcessorCallbackBase` の mixin の交差型に runtime shape がない）→ 波 5
  - rtp `src/extra/processor/ntpTimeCallback.ts:4` — `SC2008`（同上）→ 波 5
  - rtp `src/srtp/session.ts:16` — `SC1090`（`private ContextCls: any` の class field）→ 波 4（SRTP cipher provider の注入と合わせる）
  - webrtc `src/transport/dtls-srtp.ts` — `SrtpSession` / `SrtcpSession` が上記 `rtp/src/srtp/session.ts` と暗号に依存し、実行時の閉包が閉じない（`session.ts:16` の `SC1090` を継承）→ 波 4
  - なお R の `muteCallback` は mixin を使わないためマーカー付きにできた。R の残り 8 件（`jitterBuffer`、`mute`、`muteCallback`、`ntpTime`、`red/handler`、`extension/rtpExtension`、`cumulativeResult`、`twccFeedbackAdapter`）はマーカー付き。dtls-srtp は `imports/rtpSansIo.ts` を取り込める部分だけ差し替えたが、SRTP session の実行時 import が残るため対象外のまま。
  - 判定対象のうち codec の `h264` / `vp9` / `telephoneEvent` / `av1` と `codec/index`、R の 8 件は、`packetize` の override シグネチャを基底の optional 第 3 引数に合わせ、static の `this` をクラス名にし、ログを callback に注入し、`rtp/src/codec/depacketize.ts` に実装を分けた。

新たに分かった scriptc 0.6.0 の書き方:

- 関数を持つ object（`DataType` / `Schema`）を `Schema` 型の変数で受けて `encode` に渡すと `--lib` で `SC4005` になる。`encode<S extends TypeOrSchema>` の型引数で受けるか、dtls の `encodeBuffer` のように `<S extends Schema>` の generic で受ける。
- optional の callback を class field に持って `this.clock()` のように直接呼ぶと `--lib` で `SC4005`（coverage は通る）。`this.clock?.() ?? Date.now()` の optional call なら通る（`HandshakeReassembler`）。ログ callback の `this.log?.(...)` も同じ形で通る。
- generic class の型引数に `undefined` を明示すると concrete instantiation にならず `SC1090` になる。未使用の第 2 引数は `unknown` にする（codec の `PacketizerBase<unknown, Buffer>`）。
- `for (const x of array.entries())` / `[...Array(n).keys()]` は generator lowering を経由して `SC4005` / `SC2009` になる。index の `for` に置き換える（`dtls12Suites.ts`、`vp9.ts`、`av1.ts`）。`Map` の `delete` を number key の index signature にするのも `SC1090`。`jitterBuffer` は `Map<number, RtpPacket>` にした。
- `Record<…>` 型の class field、`{}` 型の static field、callback union の class field は `SC1090`。フィールドを名前付き interface にするか、空 body は直接 `Buffer.alloc(0)` にする（`ServerHelloDone`）。
- 型だけを import した class を parameter / Map value の record に使うと、その class が runtime の依存グラフに入らず `SC2001` / `SC2009` になる。構造的な型にするか、runtime import（`retransmissionHistory` の `rtp.ts` など）を足す。
- `Object.entries` は `SC2020`。`Number.parseInt(number as any)` は `SC2012` になるため `String(n)` を使う（`common/src/number.ts` の `int`）。

公開 API への影響: `binaryData.encode` の型引数、`Packetizer` / `PacketizerBase.packetize` の optional 第 3 引数、`RtpHeader` / `RtpPacket` と RTCP / `TelephoneEventRtpPayload` のコンストラクタの宣言済みフィールドだけのコピー、`RtpHeader` / `RtpPacket` の型の構造化（`RtpContinuity.assign`、`stampHopByHopExtensions`、`RtpBuilderProps.clock`）、ログの optional callback 化、werift-common の `isIPv4` / `isIPv6` 追加と `normalizeFamilyNodeV18` の `network.ts` re-export 維持。詳細は `changelog.md` の Unreleased に書いた。挙動とパケット形式は既存利用者で変えていない（直接ログを期待する呼び出しだけ callback が必要）。

検証の結果は 7 章。

## 4. 波

障害の根ごとに波を切り、「1 箇所直すと何件通るか」と「公開 API と挙動へのリスク」で順番を決める。各波のマーカー付与は 1 件ずつ（または同じ根を持つ組ごとに）facade の検査対象に入れ、診断の code・位置・到達区分を記録して判定する。

### 波 0: scriptc の更新 — 完了（チケット 1e39f8ec、2026-12-18）

- **対象**: `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を 0.4.11 から 0.6.0 にした。0.6.0 の `--lib` で落ちる `common/src/binaryData.ts` の `encode` を直す。
- **方法**: `encode` を `decode` と同じ `<S extends TypeOrSchema>(obj, typeOrSchema: S)` の形にし、内部の `encodeCommon` / `encodeSchema` は、`--lib` で通っている `decodeCommon` / `decodeSchema` と同じ形に揃える。`npm run sans-io:scriptc` で既存の 109 件と facade 7 個がすべて通ることを確かめてから、波 1 以降を 0.6.0 で判定する。ほかの版差（3.4）に合わせて、この文書と、版や診断を書いている箇所を更新する。
- **前提**: なし。波 1〜3 の判定はすべて 0.6.0 で行う。
- **公開 API への影響**: `binaryData.encode` の型引数が増えるが、既存の呼び出しは型推論でそのまま通る。挙動は変えない。

### 波 1: scriptc だけが障害で、ファイル内の修正で閉じるもの — 完了（チケット 1e39f8ec、2026-12-18。S0 は 24 件採用・3 件見送り）

- **対象**: S0 27 件、S1（`rtp.ts` と連鎖 13 件）、S2 4 件。
- **方法**:
  - S0: マーカーと facade の呼び出しを足し、`--lib` で判定する。落ちたものは診断と行き先の波を記録して除外する。`srtp/session.ts` は除外の見込み（波 4）。
  - S2: tls13 の 3 クラスは `msgType: HandshakeType = HandshakeType.…` にする。`stripUnsupportedConstraints` は spread をやめ、既知のキーを明示的にコピーする。
  - S1: `RtpHeader` のコンストラクタを `"f" in props` の明示代入にし、`deSerialize` の配列に要素型を付け（CSRC は 1 回だけ読む）、`RtpPacket.clone()` の spread を明示的な複製にする（ヘッダーだけ別インスタンス、配列と `payload` は参照を共有）。
- **公開 API への影響**: `RtpHeader` のコンストラクタは宣言済みのフィールドだけをコピーするようになる（changelog に書く）。

### 波 2: RTP の残りと rtp の Sans-I/O barrel — 完了（チケット 1e39f8ec、2026-12-18。codec / util / R は 14 件採用・3 件見送り）

- **対象**: L（`record/receive.ts` を除く 12 件）、S3 の codec 3 件と `rtp/util.ts`、R。
- **方法**:
  1. **ログの注入**: マーカーを付けるファイルから `debug` を外す。第一候補は、ログを出していた関数に optional の callback（`import type` した型）を渡す形。werift 内部の呼び出し側（マーカーなし）が従来と同じ namespace の `debug` を渡し、`DEBUG=werift*` の出力を保つ。scriptc が callback を lower できない場合は、警告を戻り値で返す内部関数に分け、ログは呼び出し側で出す。
  2. **局所修正**: `twcc.ts` の `Object.assign`、`psfb/index.ts` / `rtpfb/index.ts` の definite assignment assertion、`av1.ts` の `any[]`。`webm/util.ts` の specifier を `imports/commonSansIo.js` に替える。`normalizeFamilyNodeV18` をマーカー付きのファイル（波 3 の `common/src/ip.ts`）に移し、`network.ts` からは re-export して互換を保つ。
  3. **codec の override**: `h264` / `vp9` / `telephoneEvent` / `av1` の `packetize(data, ts, options)` を、基底 `PacketizerBase` / `Packetizer` と型の揃ったシグネチャにする。static の `this` はクラス名にする。公開型が変わる場合は影響と互換策を changelog に書く。公開型を保ったまま直せないものは除外して記録する。
  4. **rtp の Sans-I/O barrel**: `rtp/src/sansio.ts`（マーカー付き、マーカー付きモジュールの re-export だけ）を足す。`rtp/src/index.ts`（`import "buffer"` を持つ公開 entry）と package の `exports` は変えない。webrtc / dtls のうち必要なパッケージに `imports/rtpSansIo.ts` を足し、R のファイルの specifier を書き換えて判定する。`*Callback` の mixin や `dtls-srtp.ts`（SRTP の暗号）のように別の根が残るものは記録して後の波に回す。
- **前提**: 波 1（`rtp.ts` と codec 群）。
- **公開 API への影響**: ログの出力経路（werift 内部の呼び出しでは同じ出力を保ち、ユーザーが直接呼んだ場合は出ないことがある）、codec の `packetize` の型。changelog に書く。

### 波 3: `node:net` の純粋化 — 完了（チケット 1e39f8ec、2026-12-18）

- **対象**: N の 5 件（`isIPv4` / `isIPv6` の import をすべて置き換える）と、それで閉包が閉じる `ice-server/stun/attributes.ts`、`ice/stun/attributes.ts`、`ice/internal/hostPreference.ts`。0.6.0 ではこの 6 件とも、置き換えだけで coverage の error が 0 になる（3.4）。
- **方法**:
  1. `packages/common/src/ip.ts`（マーカー付き）に、`node:net` の `isIPv4` / `isIPv6` と同じ判定をする純粋な関数を置き、`common/src/sansio.ts` から re-export する。IPv6 は zone ID（`%eth0`）、IPv4 埋め込み（`::ffff:1.2.3.4`）、`::` の省略、大文字小文字を `node:net` と一致させる。
  2. 5 件の import を差し替える。`sdp.ts` と ice の `candidate.ts` はほかの依存でマーカーを付けられないが、`node:net` の実行時 import をなくす。
  3. `attributes.ts:167` の `ATTRIBUTES` 表の関数型は、0.4.11 では SC1090 だったが 0.6.0 では通るので直さない。`--lib` で落ちた場合だけ、pack / unpack 関数の型を揃える。
  4. `ip.ts`、`ice-server/stun/{ip,attributes}.ts`、`ice/stun/attributes.ts`、`ice/internal/{resolveHostAddresses,hostPreference}.ts`、webrtc の `transport/iceCandidateAttribute.ts` にマーカーを付け、各 facade に呼び出しを足す。
- **前提**: なし（波 2 の `normalizeFamilyNodeV18` の移動先を兼ねるため、波 2 より先に `ip.ts` を足す）。
- **公開 API への影響**: werift-common の実行時 export に `isIPv4` / `isIPv6`（と `normalizeFamilyNodeV18` の移動）が加わる。判定結果は `node:net` と一致させるので、挙動は変えない。

### 波 4: 暗号 provider の注入

- **対象**: C。先に `ice-server/stun/message.ts`（ice / ice-server の 8 件が依存）。SRTP（`srtp/context/**`、`srtp/{session,cipher/index}.ts`）と DTLS の `cipher/**` は、需要と scriptc の対応を見て判断する。
- **方法**: 必要な操作（`hmac(algorithm, key, data)`、`crc32`、`encrypt(key, iv, data)` など）を interface にまとめ、マーカー付きファイルでは `import type` で受け取る。`node:crypto` を使う実装はマーカーのないファイルに置き、公開クラスのコンストラクタでは既定の provider を使って引数を変えない。scriptc の `--lib` は 0.6.0 でも `createCipheriv` / `createDecipheriv` を SC4005 で拒否するため、ネイティブ化するときは host 側の callback で提供する。HMAC（`createHmac`）は 0.6.0 の `--lib` で通るので、STUN の `message.ts` は、HMAC を静的検査で許すか provider で注入するかを先に決める（6 章）。
- **前提**: 波 2。
- **公開 API への影響**: 内部構造の変更が大きい。SRTP / DTLS / STUN の公開クラスのコンストラクタ引数は変えない。

### 波 5: 構造の変更

- **対象**: S3 の残り（webrtc の `routing/{pendingRoutes,routeTable,unknownSsrc}` と `negotiation/{offerMunging,transceiverPairing}`、`sctp/chunk.ts`、`ice/{exceptions,candidateError}.ts`、`stun/rawAttributeValue.ts`、`rtp/transport.ts`、`extra/processor/dtxCallback.ts` などの mixin、`media/{stats,receiver/statistics}.ts`）と dtls の `record/receive.ts`。
- **方法**: I/O を持つクラス型を、必要な値だけを受け取る形、構造的な interface、generics で受ける。class 階層は override を揃えるか合成にする。`stats.ts` は `Map` の継承をやめる（`performance.timeOrigin` は 0.6.0 で lowering があるため、注入しなくてよい）。
- **前提**: ファイルごとに判断する。公開 class 階層（`sctp/chunk.ts`）と公開型の変更は、利用側への影響を見て個別にチケットにする。

### 対象外

- X（本質的に I/O）。マーカーの対象にするには状態機械への作り替えが必要で、需要が出たときに別途計画する。
- 非 Sans-I/O の部分を分けた先のファイル（`dtls/src/objectSummary.ts` は `--lib` で判定する、`webrtc/src/overconstrainedError.ts`、`ice/src/turn/credentialMessage.ts`）と、ブラウザー API の表面（`polyfill/selectSettings.ts`、`api/peerConnectionEvents.ts`）。

### 旧 A〜E との対応

| 旧 | 状態・行き先 |
| --- | --- |
| A（Sans-I/O barrel） | 手順 1〜6 は第 2 段階で完了。手順 7（rtp の Sans-I/O barrel）は波 2 |
| B（log の注入） | rtp / dtls / ice の log は波 2。`stats.ts` の `performance.timeOrigin` は 0.6.0 で不要になった（`Map` の継承は波 5） |
| C（scriptc 固有の blocker） | 波 1・2・5 に分けた |
| D（暗号 provider） | 波 4 |
| E（`node:net` の除去） | 波 3 |

## 5. 実施順と依存関係

```text
波 0 ──> 波 1 ──> 波 2 ──> 波 4
            波 3 ─┘（ip.ts を波 2 より先に）
波 5（個別に判断）
```

- 波 0〜3 はチケット 1e39f8ec でまとめて実施する。波 0（scriptc 0.6.0 と `binaryData.encode` の修正）を最初に済ませ、波 1〜3 の判定は 0.6.0 で行う。実施結果（マーカーの増減、除外したファイルと診断、新たに分かった scriptc の書き方）はこの文書に節を足して書く。
- 波 4 は波 2 の rtp barrel の後に着手する。STUN の `message.ts` を先にし、SRTP / DTLS は需要で判断する。

## 6. 見直し条件

- **棚卸しの取り直し**: 波に着手するとき、または develop に大きな機能が入ったときに 3.3 の方法で取り直し、3 章の件数と行き先を更新する。
- **scriptc を CI で実行するか**: scriptc が 1.0 になったとき、またはマーカー付きファイルが大きく増えたとき（波 2 の完了時など）に、Node 24 の CI job（`paths` で `packages/*/src/**` と `tools/sans-io/**` に限定）の追加を検討する。それまでは `sans-io:scriptc` を手動で実行し、結果を PR に書く。
- **HMAC / hash の扱い**: 0.6.0 の `--lib` は `createHmac` を通す。静的検査が禁止している乱数以外の `crypto` のうち、`--lib` で通る HMAC / hash を許すか（時刻・乱数と同じく `--lib` に判定を任せるか）は、波 4 の着手時に決める。
- **波 4 の方式**: scriptc の `--lib` が `createCipheriv` / `createDecipheriv` を扱えるようになったら（0.6.0 でもまだ扱えない）、host callback ではなく scriptc 内で暗号を使う方式を再検討する（`node:crypto` の乱数以外の実行時 import を禁止する規則を維持するかも含めて判断する）。
- **scriptc のバージョンを上げるとき**: `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を変えて `sans-io:scriptc` を実行する。時刻・乱数の可否もこのビルドで決まる。診断コードと対応範囲が変わるため、失敗したファイルは個別に原因を確認し、3 章の分類と除外理由も更新する。


## 7. 波 0〜3 の実施結果（2026-12-18）

- **レビュー指摘への対応（2026-12-18）**: `Red.deSerialize` は公開宣言を `Buffer | ArrayBuffer` の union overload のまま（実装だけ `unknown`）にして、union 型の変数を渡す呼び出しを `packages/rtp/tools/publicTypes/consumer.ts` で検査するようにした。props コンストラクタ 18 ファイル（32 クラス）は `Object.keys(props)` で own enumerable なキーだけを判定し、`Object.assign` の「継承・非列挙をコピーしない／明示的な own enumerable の undefined はコピーする」意味を維持した。rtp / dtls / webrtc に `constructorProps` の property test（own / inherited、enumerable / non-enumerable、undefined を生成し、各コンストラクタを旧 `Object.assign` 相当と比較）を追加した。
- **マーカー**: 109 → 187 件（+78）。パッケージ別は 3.5 のとおり。除外は 6 件（`objectSummary.ts`、`extra/processor/interface.ts`、`jitterBufferCallback.ts`、`ntpTimeCallback.ts`、`srtp/session.ts`、`webrtc/transport/dtls-srtp.ts`）で、診断と行き先は 3.5 に記録した。追加したマーカー付きファイルは `common/src/ip.ts`、`rtp/src/sansio.ts`、`rtp/src/codec/depacketize.ts`、`rtp/src/rtcp/psfb/feedback.ts`、`rtp/src/rtcp/rtpfb/feedback.ts`、`webrtc/src/imports/rtpSansIo.ts`。
- **scriptc**: `SCRIPTC_VERSION = "0.6.0"`。`node tools/sans-io/scriptc.mjs` で 187 件のマーカー付きファイルと facade 7 個の static-only coverage が error 0、7 パッケージすべての `--lib` archive を生成できた。0.4.11 → 0.6.0 の差（`binaryData.encode` の generic 化、dtls の `encodeBuffer`、`performance.timeOrigin` の lowering、`createHmac` の `--lib` 通過、`createCipheriv` の SC4005 継続）は 1 章・3.4 のとおり。
- **新たな scriptc の書き方**: 3.5 に列挙した（callback field の optional call、generic 型引数に `undefined` を使わない、generator を避ける、型だけの class import、`Record` / `{}` field、`Object.entries`、`Schema` 型変数の `encode`）。
- **公開 API**: `changelog.md` の Unreleased に、`binaryData.encode` の型引数、`Packetizer` の optional 第 3 引数、`RtpHeader` / RTCP / `TelephoneEventRtpPayload` のコンストラクタの宣言フィールドのみのコピー、`RtpHeader` / `RtpPacket` とその構造的な型、ログの callback 化、werift-common の `isIPv4` / `isIPv6` と `normalizeFamilyNodeV18` の移動を記録した。
- **検証（2026-12-18、Node.js v24.24.0、scriptc 0.6.0）**:
  - `npm run sans-io:check` 成功（187 件、違反 0）、`npm run test:sans-io` 成功（65 tests）。
  - `npm run sans-io:scriptc` 成功（187 件のマーカー付きファイルと facade 7 個の static-only coverage error 0、7 パッケージの `.lib.a` 生成成功）。
  - `npm run type` 成功。変更パッケージの test（common / rtp（`type:public` を含む）/ dtls / ice / ice-server / webrtc）と `npm run test:small`（全 workspace テスト + import-test の build・宣言型検査）成功。最後の内部ログ callback の調整後も webrtc の dtls / receiverTwcc テストと ice の対象テスト・型検査を再実行して成功。
  - `packages/ice` の `npm run pbt:deep` 成功（新設の `ipAddress` 300 tests を含む全 10 suite が 0 failed / 0 pre-existing / 0 flaky）。`npm run test:coturn` 成功、`npm run test:pion-turn` は初回に既存の `check-list-before-candidates-end` のタイミングテストが 1 件落ちたが、単独再実行と再試行で成功。
  - `npm run e2e`（`npm run install:browsers` 実行後）、`npm run wpt`、`packages/rtp` の `npm run test:browser` 成功。
  - `npm run format` 成功、その後の `node tools/sans-io/check.mjs --list` は 187 件（基準 109 件から対象の追加のみで減少なし）。
  - `npm run doc` で生成 doc（root `doc/` と `packages/*/doc`）を更新。作業ツリーでは生成物が未コミットのため `npm run doc:check` は `git status` の差分を報告する（コミット後は一致）。`import-test` の宣言型検査は `test:small` 内で 5 モードとも 0 errors。
  - レビュー修正後の再検証: `npm run format`、`npm run type`、`npm run sans-io:check`、`npm run test:sans-io`、`npm run sans-io:scriptc`（187 件・0 blockers・7 archives）成功。`npm run test:small` 成功（rtp の `type:public` と新規 `constructorProps` property test、`publicTypes` の `Buffer \| ArrayBuffer` 呼び出しを含む）。`packages/ice npm run pbt:deep` を再実行し、`ipAddress` 300 tests を含む全 10 suite が 0 failed / 0 pre-existing / 0 flaky で完了。
