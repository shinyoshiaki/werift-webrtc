# Sans-I/O モジュールの後続プラン

`// werift:sans-io` マーカー（ファイル 1 行目）を付けたモジュールを増やすための計画。現状の棚卸しと、scriptc の更新（波 0）、障害の根ごとに切った波 1〜5 をまとめる。後続チケットはこの文書を元に起票する。

2026-12-18 に、第 2 段階までの後続 A〜E を棚卸しからやり直して書き直した（チケット 1e39f8ec）。旧 A〜E と波の対応は 4 章の末尾にある。第 1・2 段階の詳しい検証記録は、この文書の git 履歴（`5be0de4bb` 以前の版）にある。

---

## 1. 定義と検査

規約の本文はルート `AGENTS.md` の Do 14（Sans-I/O modules）にある。ここでは要約だけを書く。

マーカーの条件は「**固定版 scriptc（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`、現在 0.4.11。波 0 で 0.6.0 に上げる）の `--lib` でビルドできること**」に一本化している（2026-11-13）。判定の正は `npm run sans-io:scriptc` で、静的検査は CI で速く回すための前段のガード。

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

### 3.1 件数（`4174e358d`、develop `5be0de4bb`）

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

## 4. 波

障害の根ごとに波を切り、「1 箇所直すと何件通るか」と「公開 API と挙動へのリスク」で順番を決める。各波のマーカー付与は 1 件ずつ（または同じ根を持つ組ごとに）facade の検査対象に入れ、診断の code・位置・到達区分を記録して判定する。

### 波 0: scriptc の更新 — 実施中（チケット 1e39f8ec）

- **対象**: `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を 0.4.11 から 0.6.0 にする。0.6.0 の `--lib` で落ちる `common/src/binaryData.ts` の `encode` を直す。
- **方法**: `encode` を `decode` と同じ `<S extends TypeOrSchema>(obj, typeOrSchema: S)` の形にし、内部の `encodeCommon` / `encodeSchema` は、`--lib` で通っている `decodeCommon` / `decodeSchema` と同じ形に揃える。`npm run sans-io:scriptc` で既存の 109 件と facade 7 個がすべて通ることを確かめてから、波 1 以降を 0.6.0 で判定する。ほかの版差（3.4）に合わせて、この文書と、版や診断を書いている箇所を更新する。
- **前提**: なし。波 1〜3 の判定はすべて 0.6.0 で行う。
- **公開 API への影響**: `binaryData.encode` の型引数が増えるが、既存の呼び出しは型推論でそのまま通る。挙動は変えない。

### 波 1: scriptc だけが障害で、ファイル内の修正で閉じるもの — 実施中（チケット 1e39f8ec）

- **対象**: S0 27 件、S1（`rtp.ts` と連鎖 13 件）、S2 4 件。
- **方法**:
  - S0: マーカーと facade の呼び出しを足し、`--lib` で判定する。落ちたものは診断と行き先の波を記録して除外する。`srtp/session.ts` は除外の見込み（波 4）。
  - S2: tls13 の 3 クラスは `msgType: HandshakeType = HandshakeType.…` にする。`stripUnsupportedConstraints` は spread をやめ、既知のキーを明示的にコピーする。
  - S1: `RtpHeader` のコンストラクタを `"f" in props` の明示代入にし、`deSerialize` の配列に要素型を付け（CSRC は 1 回だけ読む）、`RtpPacket.clone()` の spread を明示的な複製にする（ヘッダーだけ別インスタンス、配列と `payload` は参照を共有）。
- **公開 API への影響**: `RtpHeader` のコンストラクタは宣言済みのフィールドだけをコピーするようになる（changelog に書く）。

### 波 2: RTP の残りと rtp の Sans-I/O barrel — 実施中（チケット 1e39f8ec）

- **対象**: L（`record/receive.ts` を除く 12 件）、S3 の codec 3 件と `rtp/util.ts`、R。
- **方法**:
  1. **ログの注入**: マーカーを付けるファイルから `debug` を外す。第一候補は、ログを出していた関数に optional の callback（`import type` した型）を渡す形。werift 内部の呼び出し側（マーカーなし）が従来と同じ namespace の `debug` を渡し、`DEBUG=werift*` の出力を保つ。scriptc が callback を lower できない場合は、警告を戻り値で返す内部関数に分け、ログは呼び出し側で出す。
  2. **局所修正**: `twcc.ts` の `Object.assign`、`psfb/index.ts` / `rtpfb/index.ts` の definite assignment assertion、`av1.ts` の `any[]`。`webm/util.ts` の specifier を `imports/commonSansIo.js` に替える。`normalizeFamilyNodeV18` をマーカー付きのファイル（波 3 の `common/src/ip.ts`）に移し、`network.ts` からは re-export して互換を保つ。
  3. **codec の override**: `h264` / `vp9` / `telephoneEvent` / `av1` の `packetize(data, ts, options)` を、基底 `PacketizerBase` / `Packetizer` と型の揃ったシグネチャにする。static の `this` はクラス名にする。公開型が変わる場合は影響と互換策を changelog に書く。公開型を保ったまま直せないものは除外して記録する。
  4. **rtp の Sans-I/O barrel**: `rtp/src/sansio.ts`（マーカー付き、マーカー付きモジュールの re-export だけ）を足す。`rtp/src/index.ts`（`import "buffer"` を持つ公開 entry）と package の `exports` は変えない。webrtc / dtls のうち必要なパッケージに `imports/rtpSansIo.ts` を足し、R のファイルの specifier を書き換えて判定する。`*Callback` の mixin や `dtls-srtp.ts`（SRTP の暗号）のように別の根が残るものは記録して後の波に回す。
- **前提**: 波 1（`rtp.ts` と codec 群）。
- **公開 API への影響**: ログの出力経路（werift 内部の呼び出しでは同じ出力を保ち、ユーザーが直接呼んだ場合は出ないことがある）、codec の `packetize` の型。changelog に書く。

### 波 3: `node:net` の純粋化 — 実施中（チケット 1e39f8ec）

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
