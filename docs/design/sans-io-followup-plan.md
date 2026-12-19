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
| 時刻・乱数・HMAC・hash | `Date`、`Math.random()`、`performance`、Web `crypto`、`crypto` / `node:crypto` の乱数 export（`randomBytes` / `randomInt` / `randomUUID` / `randomFillSync` / `getRandomValues`）と HMAC・hash の export（`createHmac` / `createHash` / `timingSafeEqual`）の named import は、静的検査では禁止しない（HMAC・hash は 2026-12-19 から。8 章）。`--lib` ビルドが通ればマーカーを付けてよい。lowering のない API を使うファイルはビルドで落ちる（0.4.11 では `performance.timeOrigin`。0.6.0 では通る。3.4） | `npm run sans-io:scriptc` のみ |
| それ以外の I/O | ファイル自身と、それが**実行時に** import するすべてのファイルが、I/O（socket / file / `process` / `fetch`）、timer、`async` / `Promise`、カスタム `Event`、`common/src/log.ts` / `console`、動的コード、上の named import 以外の Node builtin（`node:crypto` の cipher・署名・鍵の API、`crypto` の namespace / default import と re-export を含む）と npm パッケージの実行時 import を持たない。`import type` は対象外。`Buffer` は許可する | `npm run sans-io:check`（CI）。`sans-io:scriptc` の最初でも実行する |

- I/O・送信・暗号（cipher・署名・鍵交換）・ログは、引数・戻り値・`import type` した interface で呼び出し側から注入する。時刻・乱数・HMAC・hash は `--lib` で落ちる場合だけ注入する。
- barrel は 2 種類ある。従来の barrel（`common/src/index.ts`、`imports/common.ts` など。マーカーなし）と、Sans-I/O 専用の barrel（マーカー付き、マーカー付きモジュールの re-export だけ。`common/src/sansio.ts`、`imports/commonSansIo.ts`）。
- static-only coverage の error 0 は `--lib` ビルドの成功を保証しない（例: `srtp/session.ts` は coverage を通るが、facade 経由の `--lib` で `ContextCls: any` が SC1090 になった。波 4b で直してマーカー付きにした）。マーカーの可否は facade 経由の `--lib` で決める。

### マーカー付きファイルの一覧

この文書には一覧を書かない。マーカーそのものが正（SSOT）で、次のコマンドで列挙できる。

```sh
node tools/sans-io/check.mjs --list
```

### 検査

| コマンド | 内容 | 実行される場面 |
| --- | --- | --- |
| `npm run sans-io:check` | マーカー位置、実行時 import の閉包、禁止 API（時刻・乱数・HMAC・hash を除く）の静的検査（`tools/sans-io/check.mjs`、Node 22.18+、追加依存なし） | `test:small`（ローカル + CI） |
| `npm run test:sans-io` | 静的検査のテスト（例示 + property） | `test:small`（ローカル + CI） |
| `npm run sans-io:scriptc` | 静的検査 → facade の網羅 → 全マーカー付きファイルと facade の static-only coverage → パッケージごとの `--lib` smoke（`SCRIPTC_VERSION` で固定） | 手動のみ（Node 24+。初回は約 550MB のダウンロード） |

## 2. これまでの結果（要約）

| 段階 | チケット | マーカー付き | 主な内容 |
| --- | --- | --- | --- |
| 第 1 段階 | — | 48 件 | 静的検査と scriptc 検査の導入、変更なしで通るファイルへのマーカー付与、条件の `--lib` への一本化 |
| 第 2 段階 | 597ba26a | 109 件（+61） | common の Sans-I/O barrel（`common/src/sansio.ts`）と 5 パッケージの `imports/commonSansIo.ts`、specifier の書き換え 55 文、局所修正（`Object.assign` のコンストラクタ 15 クラスなど）、非 Sans-I/O 部分の分離（`objectSummary.ts`、`overconstrainedError.ts`、`credentialMessage.ts`、`passwordAlgorithm.ts`） |
| 第 3 段階 | 1e39f8ec | 187 件（+78） | scriptc 0.6.0 更新、波 0〜3（`common/src/ip.ts`、rtp の Sans-I/O barrel、IP 判定の純粋化、ログの callback 注入、`RtpHeader` / RTCP / codec の局所修正）。詳細は 3.5・7 章 |
| 第 4 段階 | 16ff4d16 | 215 件（+28） | 波 4a（HMAC・hash の規則の変更、STUN / TURN と DTLS 1.3 の鍵導出・cookie、+17）と波 4b の着手（SRTP の AES provider、DTLS 1.2 PRF、+11）。詳細は 3.6・3.7・8 章・9 章 |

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
- **暗号**: `createHmac` は 0.6.0 の `--lib` で通る。`createCipheriv` は 0.6.0 でも SC4005（`reaches crypto.createCipheriv and createDecipheriv`）。HMAC・hash は 2026-12-19 に `--lib` での判定に任せる規則にした（8 章）。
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

### 3.6 波 4a の実施後の状態（2026-12-19）

`packages/*/src` は 462 件（増減なし）。マーカー付きは 204 件（187 件から +17）、未マーカーは 258 件（テスト専用の `pbt` 6 件を除く製品コード 252 件）。パッケージ別は common 10、dtls 58、ice 19、ice-server 10、rtp 67、sctp 3、webrtc 37。

3.3 の方法（全ファイルにマーカーを仮に付けた一時コピーで `check.mjs` を実行し、実行時の閉包に自身の違反を持つファイルがあるかで分ける）で、未マーカーの 252 件を取り直した。

| 区分 | 件数 | 内容 | 行き先 |
| --- | --- | --- | --- |
| 静的検査の閉包が閉じている（scriptc だけが障害） | 21 | dtls `alert.ts`・`record/builder.ts`（8 章、`DtlsContext`）・`objectSummary.ts`、ice `exceptions.ts`・`candidateError.ts`（8 章）、rtp `extra/processor/{dtxCallback,interface,jitterBufferCallback,ntpTimeCallback}`・`srtp/session.ts`・`transport.ts`、`sctp/chunk.ts`、webrtc `media/{stats,receiver/statistics}`・`media/routing/{pendingRoutes,routeTable,unknownSsrc}`・`negotiation/{offerMunging,transceiverPairing}`・`overconstrainedError`・`polyfill/selectSettings` | 波 5・対象外（`srtp/session.ts` は波 4b） |
| 暗号（cipher・署名・鍵）の import だけが根 | 11 | dtls `cipher/{ec,namedCurve,prf,signature12,utils}.ts`、`cipher/tls13/{aead,signature}.ts`、`context/{certificate,cipher}.ts`、rtp `extra/container/webm/{container,index}.ts` | 波 4b |
| それ以外 | 220 | `common/src/{event,log,network,promise,transport}.ts` への依存、timer、`async`、socket など（X）。SRTP の `srtp/cipher/**`・`context/**`・`srtp.ts`・`srtcp.ts` もここに入る（cipher の import のほかに、`srtp/cipher/index.ts` が re-export だけの barrel でないことと、`gcm.ts` が実行時に import する `rtp/src/helper.ts` の `setTimeout` が根） | 波 4b・対象外 |

### 3.7 波 4b（着手）の実施後の状態（2026-12-19）

`packages/*/src` は 467 件（3.6 の 462 件に、本件で足した 4 件 `rtp/src/srtp/cipher/{base,provider,nodeAes}.ts`・`dtls/src/cipher/preMasterSecret.ts` と、develop から入った `webrtc/src/negotiation/answerCodecs.ts` の 1 件）。マーカー付きは 215 件（204 件から +11）、未マーカーは 252 件（テスト専用の `pbt` 6 件を除く製品コード 246 件）。パッケージ別は common 10、dtls 60、ice 19、ice-server 10、rtp 76、sctp 3、webrtc 37。

3.6 の表からの移動:

- 「静的検査の閉包が閉じている」21 件から `rtp/src/srtp/session.ts` が抜けた（マーカー付き）。残り 20 件。
- 「暗号の import だけが根」11 件から dtls `cipher/prf.ts`・`cipher/utils.ts` が抜けた（マーカー付き）。残り 9 件（dtls `cipher/{ec,namedCurve,signature12}.ts`、`cipher/tls13/{aead,signature}.ts`、`context/{certificate,cipher}.ts`、rtp `extra/container/webm/{container,index}.ts`）。行き先は波 4b の残り（9 章）。
- 「それ以外」から SRTP の `srtp/cipher/{index,ctr,gcm}.ts`・`srtp/context/{context,srtp,srtcp}.ts` が抜けた（マーカー付き）。`srtp/srtp.ts`・`srtp/srtcp.ts` は既定の AES 実装（`nodeAes.ts`、`node:crypto` の cipher）を渡す公開クラスなので、マーカーを付けない。新しく足した `srtp/cipher/nodeAes.ts` と `dtls/src/cipher/preMasterSecret.ts`（ECDH）は、cipher・鍵交換の実装を置くための非 Sans-I/O のファイル。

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

### 波 4: 暗号の扱い

#### 波 4a: STUN / TURN と DTLS 1.3 の鍵導出・cookie — 完了（チケット 16ff4d16、2026-12-19）

- **方法**: provider の注入ではなく、HMAC・hash・`timingSafeEqual` の named import を `--lib` での判定に任せる規則にした（6 章、8 章）。
- **結果**: ice-server 6 件、ice 7 件、dtls 4 件の 17 件をマーカー付きにした（187 → 204 件）。詳細は 8 章。

#### 波 4b: SRTP と DTLS の cipher — 着手（SRTP と DTLS 1.2 PRF は完了、チケット 16ff4d16、2026-12-19）

- **結果**: SRTP の AES を `SrtpAesProvider`（`import type` で受け取る interface）で注入し、`srtp/cipher/{provider,base,index,ctr,gcm}.ts`・`srtp/context/{context,srtp,srtcp}.ts`・`srtp/session.ts` の 9 件をマーカー付きにした。dtls は `cipher/prf.ts` から ECDH（`prfPreMasterSecret`）を `cipher/preMasterSecret.ts` に分け、`cipher/prf.ts`・`cipher/utils.ts` の 2 件をマーカー付きにした（204 → 215 件）。詳細は 9 章。
- **残り**: dtls の署名・鍵交換・証明書・AEAD（`cipher/{ec,namedCurve,signature12}.ts`、`cipher/tls13/{aead,signature}.ts`、`cipher/suites/aead.ts`、`context/{certificate,cipher}.ts`）と rtp の `extra/container/webm/{container,index}.ts`。理由と方針は 9 章の「残り」。

以下は着手前の計画（残りにも同じ方針を使う）。


- **対象**: SRTP（`rtp/src/srtp/{cipher/**,context/**,session.ts,srtp.ts,srtcp.ts}`）、dtls の `cipher/**` のうち cipher・ECDH・署名・PRF を使うもの、`context/certificate.ts`、`rtp/src/extra/container/webm/container.ts`。
- **方法**: 必要な操作（`encrypt(key, iv, data)`、署名、鍵交換など）を interface にまとめ、マーカー付きファイルでは `import type` で受け取る。`node:crypto` を使う実装はマーカーのないファイルに置き、公開クラスのコンストラクタでは既定の provider を使って引数を変えない。scriptc の `--lib` は 0.6.0 でも `createCipheriv` / `createDecipheriv` を SC4005 で拒否するため、ネイティブ化するときは host 側の callback で提供する。署名と鍵交換の `--lib` はまだ測っていない。
- **前提**: 波 2（完了）。需要と scriptc の対応を見て判断する。
- **公開 API への影響**: 内部構造の変更が大きい。SRTP / DTLS の公開クラスのコンストラクタ引数は変えない。

### 波 5: 構造の変更

- **対象**: S3 の残り（webrtc の `routing/{pendingRoutes,routeTable,unknownSsrc}` と `negotiation/{offerMunging,transceiverPairing}`、`sctp/chunk.ts`、`ice/{exceptions,candidateError}.ts`、`rtp/transport.ts`、`extra/processor/dtxCallback.ts` などの mixin、`media/{stats,receiver/statistics}.ts`）と dtls の `record/receive.ts`・`alert.ts`・`record/builder.ts`（`DtlsContext` の根、8 章）。`stun/rawAttributeValue.ts`（ice / ice-server）は波 4a で済んだ。
- **方法**: I/O を持つクラス型を、必要な値だけを受け取る形、構造的な interface、generics で受ける。class 階層は override を揃えるか合成にする。`stats.ts` は `Map` の継承をやめる（`performance.timeOrigin` は 0.6.0 で lowering があるため、注入しなくてよい）。
- **前提**: ファイルごとに判断する。公開 class 階層（`sctp/chunk.ts`）と公開型の変更は、利用側への影響を見て個別にチケットにする。

### 対象外

- X（本質的に I/O）。マーカーの対象にするには状態機械への作り替えが必要で、需要が出たときに別途計画する。
- 非 Sans-I/O の部分を分けた先のファイル（`dtls/src/objectSummary.ts` は `--lib` で判定する、`webrtc/src/overconstrainedError.ts`）。`ice/src/turn/credentialMessage.ts` は波 4a でマーカー付きにしたと、ブラウザー API の表面（`polyfill/selectSettings.ts`、`api/peerConnectionEvents.ts`）。

### 旧 A〜E との対応

| 旧 | 状態・行き先 |
| --- | --- |
| A（Sans-I/O barrel） | 手順 1〜6 は第 2 段階で完了。手順 7（rtp の Sans-I/O barrel）は波 2 |
| B（log の注入） | rtp / dtls / ice の log は波 2。`stats.ts` の `performance.timeOrigin` は 0.6.0 で不要になった（`Map` の継承は波 5） |
| C（scriptc 固有の blocker） | 波 1・2・5 に分けた |
| D（暗号 provider） | 波 4（4a は規則の変更で完了、4b は SRTP と DTLS 1.2 PRF まで完了し、DTLS の署名・鍵交換・AEAD と webm が残り） |
| E（`node:net` の除去） | 波 3 |

## 5. 実施順と依存関係

```text
波 0 ──> 波 1 ──> 波 2 ──> 波 4a（完了）──> 波 4b（SRTP・PRF は完了、DTLS の署名・鍵交換・AEAD が残り）
            波 3 ─┘（ip.ts を波 2 より先に）
波 5（個別に判断）
```

- 波 0〜3 はチケット 1e39f8ec でまとめて実施する。波 0（scriptc 0.6.0 と `binaryData.encode` の修正）を最初に済ませ、波 1〜3 の判定は 0.6.0 で行う。実施結果（マーカーの増減、除外したファイルと診断、新たに分かった scriptc の書き方）はこの文書に節を足して書く。
- 波 4 は波 2 の rtp barrel の後に着手した。STUN の `message.ts` と DTLS 1.3 の鍵導出・cookie は波 4a、SRTP と DTLS 1.2 の PRF は波 4b の着手分（いずれもチケット 16ff4d16）で済んだ。DTLS の署名・鍵交換・AEAD（波 4b の残り）は需要で判断する。

## 6. 見直し条件

- **棚卸しの取り直し**: 波に着手するとき、または develop に大きな機能が入ったときに 3.3 の方法で取り直し、3 章の件数と行き先を更新する。
- **scriptc を CI で実行するか**: scriptc が 1.0 になったとき、またはマーカー付きファイルが大きく増えたとき（波 2 の完了時など）に、Node 24 の CI job（`paths` で `packages/*/src/**` と `tools/sans-io/**` に限定）の追加を検討する。それまでは `sans-io:scriptc` を手動で実行し、結果を PR に書く。
- **HMAC / hash の扱い（決定済み、2026-12-19）**: `createHmac` / `createHash` / `timingSafeEqual` の named import は、乱数と同じく静的検査では禁止せず `--lib` での判定に任せる（8 章）。scriptc の版を上げて、これらが `--lib` で落ちるようになったときは、落ちたファイルのマーカーを外すのではなく、provider の注入（波 4b と同じ方法）で直すか規則を戻すかを決め直す。
- **波 4b の方式**: scriptc の `--lib` が `createCipheriv` / `createDecipheriv` を扱えるようになったら（0.6.0 でもまだ扱えない）、host callback（SRTP は `SrtpAesProvider`）ではなく scriptc 内で暗号を使う方式を再検討する（cipher・署名・鍵の実行時 import を禁止する規則を維持するかも含めて判断する）。
- **union の receiver と `RtpHeader` の受け渡し（9 章）**: scriptc の版を上げたら、`SrtpContext` の `instanceof` による絞り込みと `CipherAesGcm` の IV の引数（数値）を元の書き方に戻して `--lib` が通るかを確かめ、通るなら戻す。
- **scriptc のバージョンを上げるとき**: `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を変えて `sans-io:scriptc` を実行する。時刻・乱数・HMAC・hash の可否もこのビルドで決まる。診断コードと対応範囲が変わるため、失敗したファイルは個別に原因を確認し、3 章の分類と除外理由も更新する。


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

## 8. 波 4a の実施結果（2026-12-19、チケット 16ff4d16）

### 規則の変更（2026-12-19 にユーザーが承認）

| | 変更前 | 変更後 |
| --- | --- | --- |
| マーカー付きファイルが実行時に import できる Node builtin | `crypto` / `node:crypto` の乱数 export（`randomBytes`、`randomFillSync`、`randomInt`、`randomUUID`、`getRandomValues`）の named import だけ。HMAC・hash も禁止 | 乱数 export に加えて、`createHmac`、`createHash`、`timingSafeEqual` の named import。可否は facade 経由の `--lib` で決める |
| 引き続き禁止するもの | — | cipher（`createCipheriv` / `createDecipheriv`）、署名・検証（`sign`、`createSign`、`createVerify`）、鍵（`createPrivateKey`、`createPublicKey`、`generateKeyPair*`、`createECDH`、`diffieHellman`）、`X509Certificate`、`hkdfSync`、`pbkdf2*` など。許可名と禁止名を混ぜた import、namespace / default import、re-export も禁止 |

- 実装: `tools/sans-io/check.mjs` の `LIB_JUDGED_CRYPTO_EXPORTS`（`RANDOM_CRYPTO_EXPORTS` と `HMAC_HASH_CRYPTO_EXPORTS` の和）と `isLibJudgedCryptoImport`。違反のメッセージは `only the randomness, HMAC and hash exports of "crypto" are allowed`。ルート `AGENTS.md` Do 14 と 1 章の表も合わせた。
- テスト: `check.test.mjs` に許可する例（HMAC・hash・`timingSafeEqual`・乱数、別名、`type` 付きの指定子）と拒否する例（`createCipheriv`、許可名と `createSign` の混在、namespace / default import、re-export、`createECDH` / `hkdfSync` / `X509Certificate`）を分けて書いた。`check.property.test.mjs` に C1（`crypto` / `node:crypto` の import の形と名前を生成し、許可名だけの named import 以外は違反がちょうど 1 件になること）を足し、被覆の検査に import の形と許可名・禁止名を加えた。
- 理由:
  - HMAC と hash は I/O・時刻・状態を持たない純粋な計算で、0.6.0 の `--lib` で通ることを実測した（`createHmac("sha1" / "sha256")`、変数のアルゴリズム、`createHash("md5" / "sha256")`、`timingSafeEqual`）。
  - provider で注入する案では、`Message` の公開メソッド（`addMessageIntegrity(key)`、`addIntegrity(key, mode)`、`parseMessage(data, integrityKey)`）が内部で HMAC を使うため、既定の provider（`node:crypto` を import する）をマーカー付きのファイルに置けない。`Message` の公開シグネチャを変えるか分割する必要があり、公開 API への影響が大きい。module 状態での provider の差し替えはルート `AGENTS.md` の Don't で禁止されている。

### マーカー

187 → 204 件（+17、減少なし）。パッケージ別: ice-server 4 → 10、ice 12 → 19、dtls 54 → 58（common 10、rtp 67、sctp 3、webrtc 37 は変わらない）。

- ice-server: `stun/message.ts`、`stun/rawAttributeValue.ts`、`turn/auth.ts`、`turn/frame.ts`、`turn/protocol.ts`、`protocol.ts`
- ice: `stun/message.ts`、`stun/rawAttributeValue.ts`、`turn/frame.ts`（いずれも ice-server の re-export）、`turn/credentialMessage.ts`、`sped/draft00/{index,mtu,session}.ts`
- dtls: `cipher/tls13/hkdf.ts`、`cipher/tls13/keySchedule.ts`、`engine/v1_3/transcript.ts`、`handshake/extensions/cookie.ts`

facade に足した呼び出し（C ABI の数値・bytes・string・bool で包む）:

- ice-server（13 → 25 export）: 署名付き Binding request（MESSAGE-INTEGRITY / -SHA256 / 両方と FINGERPRINT）、`parseMessage(data, key)` の検証、parse → 再署名、`getRawAttributeValue`、`makeTurnIntegrityKey` / `makeLongTermKey`、`StunServerProtocol.handleDatagram` の最初の送信、`TurnServerProtocol` の `handleClientDatagram`（`getPassword` あり / なし）・`handleTcpChunk`・`handleRelayPacket`・`handleRelayBound`・`handleRelayBindFailure`・`handleClientClosed`・`handleTimer`（`now` は引数で注入）、ChannelData の encode / pad / decode、`splitTurnTcpFrames`。
- ice（14 → 21 export）: `SpedSession` の `replaceL1` / `queueAck` / `decorate`、`receiveCapabilityAdvertisement` / `receiveAuthenticated` / `applyAckCrcs`、`spedDtlsMtuForIceCredentials` / `defaultSpedDtlsMtu`、`credentialChallengeOf` / `credentialRetryDecisionOf` / `credentialRetryOf`、ice の re-export を経由する `parseMessage`・`getRawAttributeValue`・ChannelData。
- dtls（44 → 49 export）: `HandshakeTranscript` → `Dtls13KeySchedule`（handshake・application の traffic secret と `trafficKeys`）、`hkdfExpandLabel`、DTLS 1.2 HelloVerifyRequest cookie・アドレス cookie（`CookieExtension` の往復を含む）・MAC cookie の mint / verify（`nowSec` は引数）。

### 局所修正（挙動は変えない）

- `Message.setAttribute`（ice-server `stun/message.ts`）: `return super.setAttribute(key, value);` を `super.setAttribute(key, value); return this;` にした。TypeScript の戻り値の型は `this` のままで、生成 doc にも差は出ない。
- `TurnServerProtocol`（ice-server `turn/protocol.ts`）: PASSWORD-ALGORITHMS の echo の比較を `echoed.equals(offered)` から `Buffer.compare(echoed, offered) !== 0` にした。`getPassword` は private の optional field にし、`options.getPassword` をそのまま代入して `this.getPassword?.(username, this.realm)` で呼ぶ（未指定のときに `undefined` になるのは従来の既定値 `() => undefined` と同じ）。`TurnServerProtocolOptions.getPassword` の型は変えていない。同じ 17 件に、callback の field を直接呼ぶ箇所はほかになかった（`nowProvider` と `StunServerProtocol.authenticateRequest` は既に optional call）。
- `getRawAttributeValue`（ice-server `stun/rawAttributeValue.ts`）: 引数を `{ readonly rawAttributes: readonly RawAttribute[] }` の構造的な型にした（package-private のまま）。
- ice `turn/credentialMessage.ts` の JSDoc を「`Message` が `--lib` でビルドできなかった頃に分けたファイルで、公開の import 先を変えないため分割を残す」に直した。

### 新たに分かった scriptc 0.6.0 の書き方

- `super.method()` の戻り値をそのまま返すと、scriptc は基底クラスの型（`AttributeRepository`）として扱い、派生クラス（`Message`）を期待する位置に置けない（SC1090、`unreached` でも error）。`super.method(); return this;` にする。
- `Buffer.equals` には lowering がない（SC2020）。`Buffer.compare(a, b) !== 0` は通る。
- callback の class field を直接呼ぶと `--lib` で SC4005（位置なし）になる（3.5 と同じ）。`TurnServerProtocol.getPassword` も optional の field にして `this.getPassword?.(…)` で呼ぶと通る。
- facade の export が、配列の添字や分岐で `Buffer` を返すと、戻り値の IR 型が union になり `bytes` に marshalling できない（SC4003）。分岐ごとに直接 `return` する。

### 見送ったファイル（3.6 の 21 件のうち本件で判定した 4 件）

static-only coverage（`--fail-on blockers`、0.6.0）の error。行はマーカーなしの現在のファイル行。

| ファイル | 診断 | 行き先 |
| --- | --- | --- |
| dtls `src/alert.ts` | SC2009 reached `alert.ts:71`・`:72`（引数 `dtls: DtlsContext` の `options.transport.onError.onerror` が `(e: any) => void`） | 波 5（`record/receive.ts` と同じ `DtlsContext` の根） |
| dtls `src/record/builder.ts` | SC2009 reached `record/builder.ts:35`（同上、2 件） | 波 5（同上） |
| ice `src/exceptions.ts` | SC2009 reached `exceptions.ts:5`（`import type` した `Message` を型にした field `response?: Message`。`appendRawAttribute()` の戻り値 `Message` に runtime の型がない）、SC1090 reached `:9`・unreached `:37`・`:46`（`TransactionError` / `TransactionFailed` を継承するクラス） | 波 5。本件の `Message` の修正では SC2009 は消えなかった。field を構造的な型にするか `Message` を実行時に import し、継承を合成にする必要がある |
| ice `src/candidateError.ts` | `exceptions.ts` の 4 件に加えて、SC2009 unreached `candidateError.ts:203`（引数 `response?: Message`）、SC2004 unreached `:210`・`:211`、SC1090 unreached `:243`（`instanceof` の対象クラスに lowering がない） | 波 5（`exceptions.ts` と一緒に） |

### 公開 API

`Message`、`parseMessage`、`StunServerProtocol`、`TurnServerProtocol`、`TurnServerProtocolOptions`、`makeTurnIntegrityKey` / `makeLongTermKey`、DTLS の cookie・鍵導出の関数のシグネチャと挙動は変えていない。`npm run doc` で再生成しても生成 doc（root `doc/` と `packages/*/doc`）に差は出なかったので、`changelog.md` は更新していない。

### 検証（2026-12-19、Node.js v24.24.0、scriptc 0.6.0、基点 `26df18922` と未コミットの本件の差分）

- `npm run format` の後の `npm run sans-io:check` 成功（204 件、違反 0）。`node tools/sans-io/check.mjs --list` は 204 件で、基準の 187 件から減ったものはない。`npm run test:sans-io` 成功（86 tests、C1 を含む）。
- `npm run sans-io:scriptc` 成功: facade の網羅漏れなし、204 件のマーカー付きファイルと facade 7 個の static-only coverage の error 0（reached / unreached / deferred）、7 パッケージすべての `.lib.a` を生成。
- `npm run type` 成功。ice-server（93 tests）・ice（3450 tests）・dtls（2749 tests）の vitest 成功。追加したテスト: `Message.setAttribute` が同じインスタンスを返し、連鎖と個別の呼び出しで wire 順序と `bytes` が一致すること、`getRawAttributeValue` が `Message` と構造的な object で同じ値を返すこと（ice-server の `wire-order.test.ts` と、ice の re-export を通す `tests/stun/wire-order.test.ts`）、`getPassword` なしのサーバーが正しく署名された Allocate に 401 を返すこと、同じ長さで順序の違う・後ろに項目を足した PASSWORD-ALGORITHMS の echo が 400 になること（`turn-long-term-credential.test.ts`）。`message-integrity.test.ts`、SPED・TURN の資格情報、DTLS の cookie・鍵導出の既存テストは変更なしで通った。
- `npm run test:small` 成功（ice-server の `chrome-e2e` 2 files / 4 tests と import-test の宣言型検査を含む）。
- `packages/ice` の `npm run test:coturn` 成功。`npm run test:pion-turn` は初回に `check-list-before-candidates-end.test.ts` のタイミングテスト 1 件が落ちた（7 章と同じ既知の不安定なテスト。pion-turn の 5 tests は成功）。そのファイルを単独で 10 回実行して 10 回成功し、`test:pion-turn` 全体の再実行も成功した。
- `npm run install:browsers` の後の `npm run e2e` 成功（31 files / 88 tests と 4 files / 43 tests）。
- `npm run doc` で生成 doc に差が出ないことを確かめ、`npm run doc:check` 成功。

## 9. 波 4b（着手分）の実施結果（2026-12-19、チケット 16ff4d16）

### 方式

SRTP の AES は scriptc 0.6.0 の `--lib` で使えない（`createCipheriv` / `createDecipheriv` が SC4005）ため、4 章の方法どおり interface で注入する。HMAC-SHA1 は 8 章の規則（`createHmac` を `--lib` で判定）で、マーカー付きのファイルにそのまま残した。

- `rtp/src/srtp/cipher/provider.ts`（マーカー付き）: `SrtpAesProvider`（`ecbEncryptBlock(key, block)`、`ctr(key, counter, data)`、`gcmSeal(key, iv, aad, plaintext)`、`gcmOpen(key, iv, aad, ciphertext, tag)`。`gcmOpen` は認証に失敗したら `undefined`）と `SrtpAeadSealed`。
- `rtp/src/srtp/cipher/nodeAes.ts`（マーカーなし）: `node:crypto` で実装した `nodeSrtpAes`（AES-128-ECB・CTR・GCM）と、`context.ts` から移した `aes128EcbEncrypt`。
- `SrtpSession` / `SrtcpSession`（`srtp/srtp.ts`・`srtcp.ts`、マーカーなし）が `start` で `nodeSrtpAes` を渡す。公開クラスのコンストラクタと `start` の引数は変えていない。
- `Context` / `SrtpContext` / `SrtcpContext` は第 4 引数、`CipherAesCtr` は第 7 引数、`CipherAesGcm` は第 5 引数で provider を受け取る（必須）。どれも `werift-rtp` の実行時 export ではない（`SrtpSession.localContext` などの型として生成 doc に出る）。
- `Session`（`srtp/session.ts`）は `ContextCls: any` と `start` をやめ、両方向の context を持つだけのクラスにした。`start` は `SrtpSession` / `SrtcpSession` がそれぞれの context クラスで持つ。
- `CipherAesBase` を `srtp/cipher/base.ts` に移した（`cipher/index.ts` は re-export だけの barrel にした）。基底からパケットのメソッド（`encryptRtp` など）を外し、`Context.cipher` の型を `CipherAesCtr | CipherAesGcm` にした。
- dtls: `cipher/prf.ts` から ECDH を使う `prfPreMasterSecret` と x25519 の DER 符号化を `cipher/preMasterSecret.ts`（マーカーなし）に分けた（import 元は `flight/client/flight5.ts`・`flight/server/flight6.ts`・`cipher/tls13/keyExchange.ts` とテスト）。`cipher/utils.ts` は `import * as crypto` を `import { createHmac }` にした。

facade に足した呼び出し（C ABI の数値・bytes・bool で包む）:

- rtp（34 → 38 export）: `srtpRoundTrip`（AES-CM / AES-GCM の `SrtpContext` で 1 パケットを保護して戻す）、`srtcpRoundTrip`、`srtpSessionKey`（KDF の session key と `generateSrtpAuthTag`）、`srtpSessionRoundTrip`（`Session` を継承したクラスで両方向の context を作る）。AES には facade 内の鍵付き XOR（`FacadeXorAes`、**AES ではない**）を渡す。ネイティブの host は本物の AES-128 を同じ interface で渡す。
- dtls（49 → 51 export）: `dtls12Prf`（master secret・extended master secret・verify_data・`prfEncryptionKeys`・`exportKeyingMaterial`）、`dtlsPHashSha256`（`cipher/utils.ts`）。

### マーカー

204 → 215 件（+11、減少なし）。パッケージ別: rtp 67 → 76、dtls 58 → 60（common 10、ice 19、ice-server 10、sctp 3、webrtc 37 は変わらない）。

- rtp: `srtp/cipher/{provider,base,index,ctr,gcm}.ts`、`srtp/context/{context,srtp,srtcp}.ts`、`srtp/session.ts`
- dtls: `cipher/prf.ts`、`cipher/utils.ts`

### 局所修正（挙動は変えない）

- `CipherAesGcm`: IV（RFC 7714 8.1 / 9.1）と SRTCP の AAD（17 章）を `createBufferWriter` ではなく `Buffer` に直接書く。IV の関数は `RtpHeader` ではなく SSRC と sequence number を受け取る。認証の失敗は `openOrThrow` で従来どおり `SrtpAuthenticationError` にする。
- `SrtpContext.decryptRtp`: `Object.assign(existingState, nextState)` とオブジェクトの spread を、フィールドごとのコピーにした。`encryptRtp` / `decryptRtp` は、cipher を `instanceof CipherAesGcm` で絞ってから呼ぶ（どちらの分岐も同じメソッドを同じ引数で呼ぶ）。
- webrtc `media/codec.ts`（develop の `7ec2895bd` で入った `cloneCodecParameters`）: `(codec as Partial<RTCRtpCodec>).sdpFmtpLine` を `(codec as RTCRtpCodec).sdpFmtpLine` にした。`Partial<…>` の値のプロパティを読むと `--lib` が SC1090 になり、`sans-io:scriptc` の webrtc が落ちていた（CI は scriptc を実行しないので develop では検出されなかった）。

### 新たに分かった scriptc 0.6.0 の書き方

`--lib` の SC4005（「library mode requires an async_free module graph」）は位置を持たず（facade の 1:1）、facade のほかの export との組み合わせで出たり消えたりする。原因は、facade の profile の `exports` を部分集合にして 2 分探索し、残った組み合わせでメソッドの本体を `throw` に置き換えて絞った。

- メソッドの本体が `return [] as any` の stub は SC2003。`import type` したクラス（`RtpHeader`）を引数の型にした基底のメソッドは SC2001 / SC2009。基底からメソッドを外し、型を具象クラスの union にした。
- 抽象メソッドを基底クラスから呼ぶ（`Session.start` → 派生の `createContext`）と SC9001（内部エラー「no concrete override」）。基底では呼ばず、派生クラスに `start` を置く。
- `Object.assign` とオブジェクトの spread（`{ ...state }`）は `--lib` で SC4005。フィールドごとにコピーする。
- 関数を値に持つ class field を直接呼ぶと SC4005（3.5・8 章と同じ）。値が `(number | bigint)[]` の `createBufferWriter` も、別の呼び出し元が bigint を渡すと SC4005 になった。
- `RtpHeader` のインスタンスを同じクラスの別のメソッドに渡す（`this.rtpInitializationVector(header, roc)`）と、facade が `rtp/headerExtension.ts` の `serializeTransportWideCC` などにも届くときに SC4005。必要な数値（SSRC・sequence number）を渡すと通る。
- union 型の receiver（`CipherAesCtr | CipherAesGcm`）のメソッドに `RtpHeader` を渡すと、facade が `RtcpPacketConverter` にも届くときに SC4005。`instanceof` で一方のクラスに絞ってから呼ぶと通る。同じ union でも、`RtpHeader` を渡さない SRTCP のメソッド（`encryptRTCP` / `decryptRTCP`）は通った。
- `Partial<Interface>` の値のプロパティを読むと SC1090。元の interface の型で読む。

### 残り（波 4b、未マーカー）

| ファイル | 根 | 方針 |
| --- | --- | --- |
| dtls `cipher/ec.ts` | `createECDH`（P-256 の鍵交換） | 鍵交換の provider を `CipherContext` 経由で注入する |
| dtls `cipher/namedCurve.ts` | `generateKeyPairSync` | 同上（鍵生成） |
| dtls `cipher/signature12.ts`、`cipher/tls13/signature.ts` | `createVerify`・`X509Certificate`・`constants`（`signature12.ts`）、`createSign` / `createVerify` / `createPrivateKey` / `X509Certificate`（`tls13/signature.ts`） | 署名・証明書の provider |
| dtls `cipher/tls13/aead.ts`、`cipher/suites/aead.ts` | `createCipheriv` / `createDecipheriv`（DTLS 1.3 の AES-128-GCM と record number 保護の AES-ECB、DTLS 1.2 の AES-GCM / ChaCha20-Poly1305） | SRTP と同じ形（`ecbEncryptBlock`・`gcmSeal` / `gcmOpen`）の provider。ChaCha20-Poly1305 の操作も要る |
| dtls `context/certificate.ts`、`context/cipher.ts` | `sign`（`certificate.ts`）、`createSign` / `createPrivateKey` / `generateKeyPair` / `X509Certificate`（`cipher.ts`）と上の各ファイル | 上の provider を受け取る形にする。`CipherContext` は flight（I/O）から使われるため、波 5 の `DtlsContext` の整理と一緒に進める |
| rtp `extra/container/webm/{container,index}.ts` | `createCipheriv`（WebM の暗号化。同じ import の `randomBytes` / `randomFillSync` は 8 章の規則で許可されるが、許可名と禁止名を混ぜた import として 1 件の違反になる） | AES-CTR を `SrtpAesProvider` と同じ形で注入する |

いずれも公開クラス（`DtlsSocket` などの内部、`WebmContainer`）の既定の実装を `node:crypto` のまま保つ必要があり、provider の受け渡しの経路が SRTP より長い。需要と scriptc の対応を見て判断する（6 章）。

### 検証（2026-12-19、Node.js v24.24.0、scriptc 0.6.0、基点 `1f3676dd4` と未コミットの本件の差分）

- `npm run sans-io:scriptc` 成功:
  - facade の網羅漏れなし。
  - 215 件のマーカー付きファイルと facade 7 個の static-only coverage の error 0。
  - 7 パッケージすべての `.lib.a` を生成。
- `npm run format` の後の検査:
  - `npm run sans-io:check` 成功（215 件、違反 0）。
  - `npm run test:sans-io` 成功（86 tests）。
- `npm run type` と `npm run test:small` 成功。
  - SRTP の既存テスト（`packages/rtp/tests/srtp` の 74 tests。AES-CM / AES-GCM の RFC ベクタ、ROC、replay、SRTCP）は、`nodeSrtpAes` を渡す形への書き換えだけで通った。
  - DTLS の PRF・鍵交換のテストは import 先の変更だけで通った。
- `npm run test:types --workspace import-test` 成功。
- `npm run e2e` 成功（31 files / 88 tests と 4 files / 43 tests）。
- `npm run doc`:
  - `SrtpSession` / `SrtcpSession` の 4 ファイルに差が出た（`start` の継承元の表記、`SrtpSession.encrypt` の戻り値の型）。
  - 再生成を 2 回行って同じ差分になることを確かめ、`changelog.md` に書いた。
