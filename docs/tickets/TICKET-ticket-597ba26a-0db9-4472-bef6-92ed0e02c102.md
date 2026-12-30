# 容易に `werift:sans-io` 対応できるモジュールと、ファイル分割・再統合で対応できるモジュールを洗い出して対応する

- 調査基準: `ticket/597ba26a-…` HEAD `3649c1afd`（親チケット a9c0c35d の第 1 段階を取り込み済み。マーカー付きは 48 ファイル、`npm run sans-io:check` 違反 0）
- 調査環境: Node.js v24.18.0 / Linux x64、`scriptc@0.4.11`（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`。npx キャッシュ済み）
- 調査方法: 一時 worktree（`git worktree add --detach`、`node_modules` は symlink。調査後に削除済み）で、マーカーの全付与 → 静的検査の不動点、後続 A（2 barrel 方式）の機械適用、`scriptc coverage --tier static-only`、facade 相当の probe での `scriptc build --lib` を実測した（3 章）。リポジトリには何も追加していない。
- 親チケット: a9c0c35d（`docs/tickets/TICKET-ticket-a9c0c35d-d07e-4148-9a9f-25b118e0bbae.md`）。後続プラン `docs/design/sans-io-followup-plan.md` の A を主に、C の一部（局所的な修正で済むもの）を実施する。
- 対象: `packages/{common,dtls,ice,rtp,webrtc}/src` の 3.5 の候補、`tools/sans-io/scriptc/*`（facade）、各パッケージのテスト、`docs/design/sans-io-followup-plan.md`
- 対象外: 3.6 のファイル（後続 B〜E と、C のうち大きな書き換えが必要なもの）、PR の作成

---

## 1. 目的と背景

- 親チケットで `// werift:sans-io` マーカー、静的検査（`sans-io:check`）、scriptc のビルド検査（`sans-io:scriptc`）、後続プランが揃った。今マーカーが付いているのは、もともと条件を満たしていた 48 ファイルだけである。
- 後続プランの調査で、多くのファイルは次のどちらかで条件を満たせることが分かっている。
  1. **容易な対応**: コードを変えずにマーカーと facade を足すだけ、またはファイル内の局所的な型付け（`any[]`、`{}` 型の field、override のシグネチャ、`Object.assign` コンストラクタなど）で済む。
  2. **ファイルレベルの整理**: 従来の barrel 経由で `event` / `log` / `network` / `transport` を巻き込んでいるだけのもの（Sans-I/O barrel の追加 = 再統合）や、ファイルの一部だけが I/O / scriptc 非対応のもの（ファイル分割）。
- このチケットでは、これらを実測で洗い出し、公開 API を変えずに（変える場合は changelog を書いて）マーカーを付ける。マーカー付きファイルを増やし、後続 B〜E の作業を「各ファイル固有の問題」だけに絞り込むのが狙いである。

## 2. 区分の定義（このチケットで使う）

| 区分 | 内容 | 例 |
| --- | --- | --- |
| **E1: 変更なし** | 静的検査・static-only coverage・facade 経由の `--lib` がそのまま通る。マーカー・facade の呼び出し・`exports.json` を足すだけ | `webrtc/src/types/domain.ts` |
| **E2: 局所修正** | 1 ファイル内の型付けや書き換えで通る。公開されている型・振る舞いは変えない（変える場合は 5 章の扱い） | `common/src/crc.ts` の `new Array(256)` |
| **R: ファイル分割・再統合** | import の付け替え、barrel の追加、ファイルの分割で通る | 後続 A の Sans-I/O barrel、`webrtc/src/errors.ts` の分割 |
| **対象外** | 大きな書き換え、公開 API の構造変更、暗号・ログ・`node:net` の注入が必要 | `rtp/src/rtp/rtp.ts`、`sctp/src/chunk.ts` |

マーカーの条件は親チケットと同じく「固定版 scriptc（0.4.11）の `--lib` でビルドできること」で、`npm run sans-io:check` / `npm run sans-io:scriptc` の両方が通ることで判定する（ルート `AGENTS.md` Do 12）。

## 3. 調査結果

### 3.1 静的検査（閉包）での洗い出し

未マーカーの全 `packages/*/src/**/*.ts` に仮にマーカーを付け、`checkSansIo()` で違反したファイルのマーカーを外す操作を不動点まで繰り返した。

| 条件 | 新たに静的検査を通るファイル |
| --- | --- |
| 現状のまま | **30**（`common/{binary,crc,queue,type}`、`dtls/{cipher/suites/null,helper,typings/domain}`、`ice/{exceptions,turn/credential}`、`rtp/{extra/container/ogg/index,extra/container/webm/ebml/index,extra/processor/{dtx,dtxCallback,interface},srtp/session,transport}`、`webrtc/{api/peerConnectionEvents,errors,media/{codec,parameters,stats},negotiation/{iceRestartRequest,internalState},polyfill/{browserIdentity,existingMediaDevices,rtcSessionDescription,rtpCodec,selectSettings,trackStop},types/domain}`） |
| 後続 A（2 barrel 方式）を機械適用した後 | さらに **52**（dtls 23、rtp 27、sctp 1、webrtc 1。下表） |

後続 A の機械適用の内容（3.6 の実測と同じ方式）:

- `common/src/sansio.ts`（マーカー付き。`binary` / `binaryData`（`export * as`）/ `crc` / `number` / `queue` / `type` を re-export）を追加し、`common/src/index.ts` を `export * from "./sansio"` + `event` / `log` / `network` / `promise` / `transport` に変える。
- `packages/{dtls,ice,rtp,sctp,webrtc}/src/imports/commonSansIo.ts`（マーカー付き。dtls は `asn1` も）を追加する。
- named import の名前がすべて Sans-I/O barrel の export に含まれる文だけ、specifier を書き換える。**51 文**が対象になった（後続プランの 36 文から増えたのは、2026-11-13 の決定 5 で `random16` / `random32` が Sans-I/O barrel から import できるようになったため）。
- 書き換えられない文の理由は `debug`（B）、`Event` / `Transport` / `UdpTransport` など（I/O 本体）、`Address` / `InterfaceAddresses` / `TlsConnectionOptions` など（型だけの名前を `type` なしで import している）だった。

後続 A の後に静的検査を通るようになった 52 ファイル:

| パッケージ | ファイル（`src/` 相対） |
| --- | --- |
| dtls（23） | `handshake/binary.ts`、`handshake/extensions/{ellipticCurves,renegotiationIndication,signature,useSrtp}.ts`、`handshake/message/{alert,certificate,changeCipherSpec,finished}.ts`、`handshake/message/client/{certificateVerify,hello,keyExchange}.ts`、`handshake/message/server/{certificateRequest,hello,helloDone,helloVerifyRequest,keyExchange}.ts`、`handshake/random.ts`、`record/builder.ts`、`record/message/{fragment,header,plaintext}.ts`、`util/binary.ts` |
| rtp（27） | `codec/{base,g711,g722,h264,h265,mp4a,opus,telephoneEvent,vp8,vp9}.ts`、`rtcp/{header,rr,sdes,sr}.ts`、`rtcp/psfb/{fullIntraRequest,pictureLossIndication,remb}.ts`、`rtcp/rtpfb/{nack,transportWideSequence}.ts`、`rtp/{continuity,headerExtension,padding,rtp,rtx,sendHeaderExtensions}.ts`、`srtp/packet.ts`、`util.ts` |
| sctp（1） | `chunk.ts` |
| webrtc（1） | `media/receiver/statistics.ts` |

### 3.2 static-only coverage

上の 82 ファイル（後続 A 適用後の tree）に `scriptc coverage --tier static-only --fail-on blockers --print diagnostics` を実行した（8 並列で約 20 秒）。

- **53 ファイルが、Sans-I/O barrel の構成員 2 つだけで落ちていた。**
  - `common/src/crc.ts:14` の `new Array(256)`（`any[]`、SC2009）と、それへの代入（SC1090 / SC2004）
  - `common/src/binary.ts:119` の `paddingByte` / `paddingBits` の `[...Array(n)].map(...)`（`any[]`、SC2009、unreached）
- この 2 つを直すと（`new Int32Array(256)`、`toString(2).padStart(n, "0")`）、**34 ファイル**で error の group が 0 になった:
  - common: `binary`、`crc`、`queue`、`type`
  - dtls（20）: `handshake/binary`、`handshake/message/*` の 11 ファイル（`helloDone` を除く）、`handshake/random`、`helper`、`record/message/{fragment,header,plaintext}`、`typings/domain`、`util/binary`
  - rtp（6）: `extra/container/ogg/index`、`extra/container/webm/ebml/index`、`extra/processor/interface`、`rtcp/rtpfb/transportWideSequence`、`rtp/headerExtension`、`srtp/session`
  - webrtc（5）: `polyfill/{browserIdentity,existingMediaDevices,rtcSessionDescription,trackStop}`、`types/domain`
- 残る 48 ファイルの blocker（主なもの）:

| blocker | ファイル | 区分 |
| --- | --- | --- |
| `Object.assign(this, props)` のコンストラクタ（SC2020） | `dtls/handshake/extensions/{ellipticCurves,renegotiationIndication,signature,useSrtp}`、`rtp/rtcp/{header,rr,sdes,sr}`、`rtp/rtcp/psfb/{fullIntraRequest,pictureLossIndication,remb}`、`rtp/rtcp/rtpfb/nack`、`webrtc/media/parameters`（`codec` / `polyfill/rtpCodec` はこれを経由して落ちる） | E2 |
| `RtpHeader` の object spread、`Object.assign`、`any[]`（`rtp/rtp/rtp.ts`） | `rtp/codec/*` 10 ファイル、`rtp/rtp/{rtp,padding,rtx,continuity,sendHeaderExtensions}`、`rtp/util`、`rtp/srtp/packet`、`webrtc/media/receiver/statistics` | 対象外（C） |
| class 継承・型（`sctp/chunk`、`ice/exceptions`、`dtls/record/builder` の `DtlsContext`、`rtp/transport` の `Partial<…>`、`dtxCallback` の mixin、`stats` の `Map` 継承と `performance.timeOrigin`、`peerConnectionEvents` の `MediaStreamTrack` field） | 各ファイル | 対象外（C / B） |
| override のシグネチャ違い（SC1090） | `dtls/cipher/suites/null` | E2 |
| `{}` 型の field（SC1090） | `dtls/handshake/message/server/helloDone`（static `spec`）、`rtp/extra/processor/dtx`（`internalStats`） | E2 |
| 引数の型が lower できない（SC2009） | `webrtc/negotiation/iceRestartRequest`（`SessionDescription`）、`webrtc/negotiation/internalState`（`RTCRtpTransceiver`）、`ice/turn/credential`（`Message` とそのメソッド呼び出し） | E2 / R |
| `extends DOMException`（SC1090） | `webrtc/errors`（`selectSettings` はこれを構築するので落ちる） | R |

### 3.3 `--lib` ビルドの probe

coverage は SC4005（ライブラリモード固有）や、ファイル単体では到達しない本体の blocker を検出しない（親チケット 3.2.1）。そこで、一時 worktree に facade 相当の `.mts` と profile を置いて `scriptc build --lib` を実行した。

| probe | 呼び出したもの | 結果 |
| --- | --- | --- |
| 1 | `crc32`、`paddingByte` + `random16`、DTLS の `Alert` / `ClientHello` / `DtlsPlaintext` / `FragmentedHandshake` の deSerialize → serialize、`DtlsRandom`、`serializeAbsSendTime` / `deserializeAbsSendTime`、`TransportWideSeqUnwrapper.unwrap` | 最初は `FragmentedHandshake.summary` → `dtls/helper.ts` の `getObjectSummary`（`Object.entries`、SC2020）で失敗。`summary` を明示的なフィールドの object に書き換えると `.lib.a`（約 5.6MB）を生成 |
| 2 | DTLS の `Certificate` / `ChangeCipherSpec` / `CertificateVerify` / `ClientKeyExchange` / `Finished` / `ServerCertificateRequest` / `ServerHello` / `ServerHelloVerifyRequest` / `ServerKeyExchange` の round trip、`encodeBuffer`、`MACHeader`、`dtls/helper` の `divide` / `enumerate` / `dumpBuffer`、`PolyfillRTCSessionDescription`、`shouldInstallMediaDevices`、`parseUserAgentOption`、`SignalingStates` | 成功 |
| 3 | `FifoQueue` の push / shift / for-of、`DtxBase.processInput`、`ServerHelloDone` の round trip、`NullCipher.encrypt`、`IceRestartRequest`、`noteApplicationStop` / `getApplicationStopRevision` / `ridRouteKey` | 3.4 の修正後に成功。修正前は `queue.ts` が 2 か所で SC4005（`*[Symbol.iterator]` の generator と、コンストラクタの `for (const item of items)`（`Iterable<T>`））、`Session<T>` は generic class を値として扱えず（SC1090）失敗 |
| 4 | `createWebRtcDomException`、`createWebRtcTypeError`（`OverconstrainedError` を別ファイルに分けた `errors.ts`） | 成功（`new DOMException` は lower できる。問題は `extends DOMException` だけ） |
| 5 | `SimpleProcessorCallbackBase`（`rtp/extra/processor/interface.ts`）、`bindOwnTrackStop` | `interface.ts` は mixin の class field（`cb?: (o) => void`）で SC1090。`trackStop.ts` は import はできるが、`MediaStreamTrack` を facade で作れないので呼び出しを確認できない |

### 3.4 probe で通した局所修正（一時 worktree で確認済み）

| ファイル | 修正 | 確認結果 |
| --- | --- | --- |
| `common/src/crc.ts` | `new Array(256)` → `new Int32Array(256)`、`return new Int32Array(table)` → `return table` | coverage 0、`--lib` 成功 |
| `common/src/binary.ts` | `paddingByte` / `paddingBits` を `bits.toString(2).padStart(n, "0")` にする | coverage 0、`--lib` 成功 |
| `common/src/queue.ts` | `*[Symbol.iterator]` を、`next()` が `{ value, done }`（`done` は boolean）を返す iterator object にする（型注釈は付けず推論させる。`Iterator<T>` 注釈は SC2020）。コンストラクタ引数を `Iterable<T>` → `readonly T[]` にする | `--lib` 成功。ただし後者は公開型の変更（5 章） |
| `dtls/src/cipher/suites/null.ts` | `encrypt` / `decrypt` を基底の `(...args: any): Buffer` に揃え、`args[1]` を返す | coverage 0、`--lib` 成功 |
| `dtls/src/handshake/message/server/helloDone.ts` | `static readonly spec: binaryData.Schema = {}`、`deSerialize` の `...Object.values(decode(...))` をやめて `new ServerHelloDone()` を返す（`decode` は呼ぶ） | coverage 0、`--lib` 成功 |
| `dtls/src/record/message/fragment.ts` | `get summary()` を `getObjectSummary(this)` から、6 フィールド（`fragment` は `dumpBuffer`）の明示的な object にする | `--lib` 成功 |
| `rtp/src/extra/processor/dtx.ts` | `internalStats = {}` → `internalStats: Record<string, string> = {}` | coverage 0、`--lib` 成功（`randomUUID` と `new Date().toISOString()` も通る） |
| `webrtc/src/negotiation/internalState.ts` | `WeakMap<RTCRtpTransceiver, number>` と関数の引数を `object` にする | coverage 0、`--lib` 成功 |
| `webrtc/src/negotiation/iceRestartRequest.ts` | 引数を `SessionDescription` から構造的な interface（`{ media: { port: number; iceParams?: { usernameFragment?: string } }[] }`）にする | coverage 0、`--lib` 成功 |
| `rtp/src/rtcp/header.ts`、`rtp/src/rtcp/psfb/pictureLossIndication.ts`、`dtls/src/handshake/extensions/useSrtp.ts` | `Object.assign(this, props)` を `if (props.x !== undefined) this.x = props.x;` の列にする（`useSrtp` は `profiles` を `number[]` に型付け） | coverage 0（`--lib` は未確認） |
| `webrtc/src/errors.ts` | `OverconstrainedError` を別ファイルに移す | `--lib` 成功 |
| `rtp/src/srtp/session.ts` | `ContextCls: any` を構築子型にする | coverage 0。ただし facade で `Session<T>` を具体化するには `Context`（crypto を使う、マーカーなし）が要るので、呼び出しを確認できない |

### 3.5 対象候補（このチケットで対応する）

マーカーを付ける見込みは **約 58 ファイル**（barrel 6 個を含む）。実装時に `sans-io:check` / `sans-io:scriptc` で最終確認し、通らなかったものは理由を後続プランに書いて外す。

| # | 区分 | ファイル（`packages/` 相対） | 作業 |
| --- | --- | --- | --- |
| 1 | E1 | `rtp/src/extra/container/ogg/index.ts`、`rtp/src/extra/container/webm/ebml/index.ts` | マーカー（re-export だけの Sans-I/O barrel） |
| 2 | E1 | `webrtc/src/polyfill/{browserIdentity,existingMediaDevices,rtcSessionDescription}.ts`、`webrtc/src/types/domain.ts` | マーカー + facade |
| 3 | E2 | `common/src/{crc,binary}.ts` | 3.4 の型付け。Sans-I/O barrel の構成員なので **barrel より先に**直す |
| 4 | E2 | `common/src/queue.ts` | 3.4 の iterator 化と、コンストラクタの扱い（5 章の決定） |
| 5 | E1 | `common/src/type.ts` | マーカー（Sans-I/O barrel の構成員として必要） |
| 6 | R | `common/src/sansio.ts`（新規）、`common/src/index.ts`、`packages/{dtls,rtp,sctp,webrtc}/src/imports/commonSansIo.ts`（新規。ice は書き換える文があれば追加） | 後続 A の手順 3〜5。51 文の specifier を書き換える |
| 7 | R + E1 | dtls の 17 ファイル: `handshake/binary.ts`、`handshake/message/{alert,certificate,changeCipherSpec,finished}.ts`、`handshake/message/client/{certificateVerify,hello,keyExchange}.ts`、`handshake/message/server/{certificateRequest,hello,helloVerifyRequest,keyExchange}.ts`、`handshake/random.ts`、`record/message/{fragment,header,plaintext}.ts`、`util/binary.ts` | 6 の後にマーカー + facade（`fragment.ts` は 8 と一緒に直す） |
| 8 | R | `dtls/src/helper.ts`、`dtls/src/record/message/fragment.ts`、`dtls/src/cipher/suites/aead.ts` | `getObjectSummary`（`Object.entries`）をマーカーのない別ファイル（例: `dtls/src/objectSummary.ts`）へ移し、`aead.ts` の import を変える。`fragment.ts` の `summary` は 3.4 のとおり明示的にする。`helper.ts` にマーカー |
| 9 | R + E1 | `rtp/src/rtcp/rtpfb/transportWideSequence.ts`、`rtp/src/rtp/headerExtension.ts` | 6 の後にマーカー + facade |
| 10 | E2 | `dtls/src/cipher/suites/null.ts`、`dtls/src/handshake/message/server/helloDone.ts`、`rtp/src/extra/processor/dtx.ts`、`webrtc/src/negotiation/{internalState,iceRestartRequest}.ts` | 3.4 の修正 + マーカー + facade |
| 11 | E2 | `Object.assign` コンストラクタ: `dtls/src/handshake/extensions/{ellipticCurves,renegotiationIndication,signature,useSrtp}.ts`、`rtp/src/rtcp/{header,rr,sdes,sr}.ts`、`rtp/src/rtcp/psfb/{fullIntraRequest,pictureLossIndication,remb}.ts`、`rtp/src/rtcp/rtpfb/nack.ts`、`webrtc/src/media/parameters.ts`（+ 経由で落ちていた `webrtc/src/media/codec.ts`、`webrtc/src/polyfill/rtpCodec.ts`） | 宣言済みフィールドごとの明示代入に書き換える（5 章の注意）。`--lib` は未確認なので、facade 経由で通ったものだけマーカー |
| 12 | R | `webrtc/src/errors.ts` | `OverconstrainedError` を `webrtc/src/overconstrainedError.ts`（マーカーなし）へ移し、`polyfill/{api,install,globals,mediaDevices,registers/mp4Webm}.ts` の import を付け替える。`errors.ts` にマーカー |
| 13 | R（要確認） | `ice/src/turn/credential.ts` | `credentialRetryOf(response: Message, …)` の判定部分を、属性値（`ERROR-CODE` / `NONCE` / `REALM` / `PASSWORD-ALGORITHMS` の有無）を受け取る純粋関数に分ける。`Message` から値を取り出す薄い wrapper は呼び出し側（`turn/protocol.ts`）かマーカーのないファイルに置く。`--lib` で通ればマーカー |

### 3.6 対象外（理由と後続）

| ファイル | 理由 | 後続 |
| --- | --- | --- |
| `rtp/src/rtp/rtp.ts` と依存する `rtp/codec/*` 10 件、`rtp/rtp/{padding,rtx,continuity,sendHeaderExtensions}`、`rtp/util`、`rtp/srtp/packet`、`webrtc/media/receiver/statistics` | `RtpHeader` の object spread / `Object.assign` / `any[]` の書き換えが公開クラス `RtpPacket` / `RtpHeader` の中心に及ぶ。codec は override のシグネチャと static の `this` も要る | C |
| `sctp/src/chunk.ts` | class 継承（program 外の class、継承フィールドの再宣言、static member の class 値経由読み出し）。公開 class 階層 | C |
| `dtls/src/record/builder.ts` | 引数 `DtlsContext`（transport の callback を含む） | C |
| `ice/src/exceptions.ts` | `Error` 継承と `Message` field | C |
| `rtp/src/srtp/session.ts`、`rtp/src/srtp/cipher/index.ts` | facade で `Context`（crypto）なしに具体化できない。`cipher/index.ts` は自前のコードを持つ `index.ts` で、`RtpHeader` にも依存する | D / C |
| `rtp/src/extra/processor/{interface,dtxCallback}.ts` | mixin（computed `extends`、関数型の optional field） | C |
| `rtp/src/transport.ts` | `Partial<…>` 型の引数 | C |
| `webrtc/src/media/stats.ts` | `performance.timeOrigin`（lowering なし）、`Map` の継承 | B / C |
| `webrtc/src/polyfill/{trackStop,selectSettings}.ts`、`webrtc/src/api/peerConnectionEvents.ts` | `MediaStreamTrack` / `OverconstrainedError` を扱うブラウザ API の表面で、facade から意味のある呼び出しができない | なし（必要になったら再判定） |
| `debug` を import するファイル（`rtp/rtcp/{rtcp,psfb/index,rtpfb/index,rtpfb/twcc}`、`rtp/codec/av1`、`rtp/rtp/red/packet`、`dtls/context/dtls`、`dtls/record/receive` など） | ログの注入が要る | B |
| crypto を使うファイル、`node:net` を使うファイル | 親チケットの決定 1 / 後続 E | D / E |
| `webrtc/src/utils.ts` の純粋な関数（`andDirection`、`compactNtp` など） | 分割しても、利用側（`senderStats.ts` など）が `imports/rtp`（`rtp/src/index.ts`）や `Event` に依存していて、マーカーを増やせない | rtp の Sans-I/O barrel（後続 A の手順 7）の後に再判定 |

## 4. 実装内容

### 4.1 作業順

構成員を直す前に Sans-I/O barrel を足すと、barrel を使う全員が `--lib` で落ちる（親チケット 3.6）。次の順で進め、各段階で `npm run sans-io:check` と対象パッケージの `npm test` を通す。

1. **common の構成員の型付け**（3.5 の 3〜5）: `crc.ts`、`binary.ts`、`queue.ts` を直してマーカーを付ける。`type.ts` にもマーカーを付ける。common の facade（`tools/sans-io/scriptc/common.entry.mts` / `common.exports.json`）に `crc32` / `paddingByte` / `random16` / `FifoQueue` の呼び出しを足す。
2. **Sans-I/O barrel の追加と specifier の書き換え**（3.5 の 6）:
   - `common/src/sansio.ts` を追加し、`common/src/index.ts` を `export * from "./sansio"` + Sans-I/O でない 5 モジュールの re-export にする。
   - `imports/commonSansIo.ts` を追加する（dtls は `asn1` も re-export）。
   - named import の名前がすべて Sans-I/O barrel の export に含まれる文だけ、`imports/common` → `imports/commonSansIo`、`common/src` → `common/src/sansio` に書き換える。named import の中身は変えない。
   - 書き換えの漏れと過剰をなくすため、一覧は実装時に AST で取り直す（調査時点で 51 文）。
3. **E1 / R のマーカー付与**（3.5 の 1、2、7、9）と、`dtls/helper.ts` の分割（3.5 の 8）。
4. **E2 の局所修正**（3.5 の 10、11）。
5. **ファイル分割**（3.5 の 12、13）。
6. `npm run sans-io:scriptc` で全体を確認し、通らなかったファイルはマーカーを外して理由を記録する。

### 4.2 マーカーと facade

- マーカーの書式・位置は親チケット 4.1 と同じ（1 行目、続けて空行、既存ヘッダはその下）。
- `sans-io:scriptc` は、実行時 export を持つマーカー付きファイル（barrel を含む）が `<pkg>.entry.mts` から実行時 import されていることを要求する。facade には、ファイルごとに主要 API を最低 1 つ呼ぶ関数を足し、`<pkg>.exports.json` に symbol を足す（prefix は `werift_<pkg>_`）。
  - DTLS の handshake / record メッセージ: `bytes -> bytes` の deSerialize → serialize の round trip（3.3 の probe と同じ形）。
  - RTCP: deSerialize → serialize の round trip。
  - barrel: barrel 経由で import した関数を 1 つ呼ぶ。
- `type.ts` のように実行時 export を持たないファイルは、facade への追加は要らない（`fileHasRuntimeExports` が false）。

### 4.3 公開 API の確認

- `common/src/index.ts` の実行時 export の一覧が、変更前後で一致することを確認する（親チケットの実測では 44 個）。`rtp/src/index.ts` は `export * from "../../common/src"`、`sctp/src/index.ts` は `FifoQueue` を re-export しているので、werift-rtp / werift-sctp の公開面も同じ確認で守られる。
- `type:public` を含む各パッケージの `npm test` と、`npm run type` を通す。
- `webrtc/src/errors.ts` の分割後も、`OverconstrainedError` が `DOMException` のサブクラスで、`polyfill` の公開面（`globals.ts` の型、`install.ts`）から同じ class が見えること。

### 4.4 テスト

ルート `AGENTS.md` Do 6 に従い、Arrange / Act / Assert で書き、Act / Assert のコメントは日本語にする。共通の Arrange は各テスト領域の既存の utility（`common/tests/utils.ts`、`dtls/tests/utils.ts` など）に置く。

| 対象 | 確認すること |
| --- | --- |
| `crc.ts` | `crc32` / `crc32c` の既知ベクトルが変更前と一致する（既存テストがなければ足す） |
| `binary.ts` | `paddingByte` / `paddingBits` の出力が変更前と一致する。桁あふれ時の挙動（5 章）をテストで固定する |
| `queue.ts` | 既存の `common/tests/queue.test.ts` が通る。走査中の `shift()` で、削除済みの要素を飛ばし、生きている要素を飛ばさないこと |
| `helloDone.ts`、`null.ts` | round trip と `encrypt` / `decrypt` が入力をそのまま返すこと |
| `fragment.ts` の `summary` | 変更前の `getObjectSummary(this)` と同じキー・値になること |
| `Object.assign` を書き換えたクラス | `new X(props)` の各フィールドが変更前と同じになること（省略したフィールドは既定値のまま）。deSerialize → serialize の既存テストが通ること |
| `iceRestartRequest.ts`、`internalState.ts` | 既存の negotiation テストが通る（型を広げただけなので振る舞いは変わらない） |
| `errors.ts` の分割 | `webrtc/tests/nonstandard/polyfill*.test.ts` と、WPT の `overconstrainederror.html` が通る |
| `credential.ts` の分割 | 既存の TURN の credential retry テストが通る。純粋関数に対する 401 / 438 の分岐のテストを足す |

### 4.5 ドキュメント

- `docs/design/sans-io-followup-plan.md`:
  - 2 章に「第 2 段階（このチケット）の実施結果」を足す。検証した revision / Node.js / scriptc のバージョン、パッケージ別のマーカー数、3.5 の候補から外したファイルと理由、各検査の結果を書く。マーカー付きファイルの一覧は書かない（マーカーが SSOT）。
  - 3 章の A を「実施済み」にし、A の手順 1〜6 の結果と、手順 7（rtp の Sans-I/O barrel）が残っていることを書く。
  - C の対象から、このチケットで済んだもの（`null.ts`、`iceRestartRequest.ts`、`internalState.ts`、`errors.ts`、`credential.ts`、`dtls/helper.ts`、`Object.assign` のうち済んだもの）を除き、3.6 の対象外を反映する。
- ルート `AGENTS.md` の Do 12 は、2 種類の barrel と `imports/*.ts` をすでに定義しているので、変更は要らない見込み。`common/src/sansio.ts` と `imports/commonSansIo.ts` の使い分け（Sans-I/O の symbol だけを使うなら Sans-I/O barrel から import する）を書き足すかは、実装時にルートとパッケージ `AGENTS.md` の記述を見て判断する。
- 公開型を変えた場合（5 章の `FifoQueue`）は `changelog.md` に書く。

## 5. 制約と注意点

- **作業順を守る。** `crc.ts` / `binary.ts` / `queue.ts` を直す前に Sans-I/O barrel を足すと、barrel を使う全ファイルが `--lib` で落ちる（3.2 の実測で 53 ファイル）。
- **coverage だけで判断しない。** `dtls/helper.ts` は単体の coverage では 0 件だが、`fragment.ts` から `getObjectSummary` に到達すると `--lib` で落ちる。`queue.ts` の SC4005 も coverage は検出しない。マーカーは `sans-io:scriptc`（facade 経由の `--lib`）が通ってから付ける。
- **`Object.assign` の置き換えは挙動が完全には同じでない。**
  - `Object.assign` は、明示的に `undefined` を渡したプロパティも上書きし、宣言されていないプロパティもコピーする。明示代入では、宣言済みフィールドだけを `!== undefined` のときに代入する。
  - 呼び出し元が `decode()` の結果（spec のキーだけを持つ）や、型どおりの object を渡していることを確認する。違う使い方が見つかったファイルは対象から外す。
  - `RTCRtpCodecParameters` などは利用者が直接構築する公開クラスなので、`undefined` を明示的に渡す使い方の互換に特に注意する。
- **`FifoQueue` のコンストラクタ（`Iterable<T>`）**: `for...of` で汎用の iterable を回すと SC4005 になる。`readonly T[]` に狭めると `--lib` は通るが、werift-rtp / werift-sctp の公開型の変更になる。
  - 先に `Iterable<T>` のまま通る書き方（`Array.isArray` で配列だけを分岐するなど）を probe で試す。
  - 通らなければ `readonly T[]` にし、`changelog.md` に書く。リポジトリ内の呼び出し（`common/tests/utils.ts`、`sctp/tests/utils.ts` など）は配列だけを渡している。
- **`paddingByte` / `paddingBits` の桁あふれ**: 今の実装は、桁数が指定より多いと `Array(負数)` で `RangeError` を投げる。`padStart` は投げずに長い文字列を返す。呼び出し元（`getBit` 系、dtls / rtp のビット操作）が桁あふれに依存していないことを確認し、どちらの挙動にするかをテストで固定する。
- **型だけの名前を `type` なしで import している文**（`Address`、`InterfaceAddresses` など）は、Sans-I/O barrel への書き換えの対象外になる。必要なら `import type` と Sans-I/O の import に分ける。今回の候補は、これが原因でマーカーを付けられないものはない。
- `rtp/src/index.ts` は `import "buffer"` の副作用を持つ公開 entry で、削除禁止（`packages/rtp/AGENTS.md`）。rtp の Sans-I/O barrel はこのチケットでは追加しない（後続 A の手順 7。`rtp.ts` が C でマーカー付きになってから）。
- 一時 worktree と scriptc の出力はリポジトリの外に置き、終わったら削除する（ルート `AGENTS.md` Do 7）。長い検証の前に revision・未コミット差分・意図を書き残す（Do 8）。
- `Date` / `Math.random` / `randomBytes` / `randomUUID` を使うファイル（`binary.ts`、`dtls/handshake/random.ts`、`dtx.ts`）は、静的検査では禁止しない。`--lib` が通ることで判定する（親チケットの決定 5）。

## 6. 決定事項（提案）

1. **後続 A（2 barrel 方式）をこのチケットで実施する。** タイトルの「ファイルレベルでの再統合」に当たり、マーカーを増やすための最大の障害（barrel 経由の `log` / `event`）を取り除く。公開 API は変わらない。
2. **後続 C は、1 ファイル内で済み、公開型を変えないものだけを取り込む。** `rtp.ts` の `RtpHeader`、`sctp/chunk.ts` の class 階層、codec の override など、公開 class の中心に及ぶものは後続 C に残す。
3. **マーカーを付ける判定は、ファイルごとに `sans-io:scriptc` が通ることとする。** 3.5 の候補のうち通らなかったものは、理由を後続プランに書いてマーカーを付けない（このチケット内で深追いしない）。
4. **facade から意味のある呼び出しができないファイルには、マーカーを付けない**（`trackStop.ts`、`srtp/session.ts` など）。import だけでは `--lib` の確認として弱いため。

## 7. 完了条件

### 実装

- [ ] `common/src/{crc,binary,queue,type}.ts` が 3.4 の修正（`queue` は 5 章の決定に従う）を受けてマーカー付きになり、common の facade から呼ばれている。
- [ ] `common/src/sansio.ts` と `packages/<pkg>/src/imports/commonSansIo.ts` がマーカー付きの re-export だけの barrel として追加されている。`common/src/index.ts` は `export * from "./sansio"` と Sans-I/O でないモジュールの re-export だけになっている。
- [ ] Sans-I/O の symbol だけを import する文の specifier が Sans-I/O barrel に書き換わっている。`common/src/index.ts` の実行時 export が変更前後で一致することを確認している。
- [ ] 3.5 の候補が、`sans-io:check` と `sans-io:scriptc` を通った上でマーカー付きになっている。各パッケージの facade（`tools/sans-io/scriptc/<pkg>.entry.mts` / `.exports.json`）から主要 API が呼ばれている。通らなかった候補は、理由が後続プランに書かれている。
- [ ] `dtls/src/helper.ts` から `getObjectSummary` が分離され、`FragmentedHandshake.summary` の出力が変更前と同じである。
- [ ] `webrtc/src/errors.ts` から `OverconstrainedError` が分離され、polyfill の公開面と WPT の挙動が変わっていない。
- [ ] 4.4 のテストが Arrange / Act / Assert（日本語コメント）で書かれ、通る。
- [ ] 既存のマーカー付き 48 ファイルの性質を壊していない（`sans-io:check` / `sans-io:scriptc` が全体で通る）。

### 検証

- [ ] `npm run sans-io:check`、`npm run test:sans-io` が通る。
- [ ] `npm run sans-io:scriptc`（Node 24 以上）が通る。static-only coverage の error 0、crash 0、facade の網羅、7 パッケージの `.lib.a` の生成。
- [ ] `npm run type`、`npm run test:small` が通る。
- [ ] DTLS / RTCP / negotiation / polyfill に触れるので、`npm run e2e` と `npm run wpt` が通る。
- [ ] `npm run format` の後もマーカーが 1 行目に残っている。公開型を変えた場合は `npm run doc` で生成物を更新し、`changelog.md` に書いている。

### ドキュメント

- [ ] `docs/design/sans-io-followup-plan.md` に、このチケットの実施結果（revision / Node.js / scriptc のバージョン、パッケージ別のマーカー数、外した候補と理由、各検査の結果）が書かれ、A が実施済みに、C の対象が更新されている。マーカー付きファイルの一覧は重複して書いていない。
