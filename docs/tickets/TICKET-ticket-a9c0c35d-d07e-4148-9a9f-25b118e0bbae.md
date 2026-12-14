# packages 以下の scriptc ライブラリビルド可能な Sans-I/O モジュールにマーカーを付け、AGENTS.md でその性質の維持を宣言する

- 調査基準: `ticket/a9c0c35d-…` HEAD `7839e34cf`（develop `739bf515e` + チケットファイル作成のみ）
- 調査環境: Node.js v24.18.0 / Linux x64、`scriptc@0.4.11`（npm latest。`/tmp` に一時インストールして実測。リポジトリには何も追加していない）
- 対象: `packages/{common,ice,dtls,rtp,sctp,webrtc,ice-server}/src`、ルート `AGENTS.md`（必要に応じてパッケージ `AGENTS.md`）
- 決定事項（2026-11-11 確定。根拠は 6 章）:
  - `node:crypto` は実行時 import を禁止する（`import type` は可）。
  - scriptc を使わない静的検査は `npm run test:small` に組み込む（`ci` からも実行される）。scriptc を使う検査は手動で行い、AGENTS.md で実行を義務づける。nightly ジョブは作らない。
  - 第 2 段階（Sans-I/O barrel の追加、log 依存の除去など）はこのチケットに含めず、後続チケットにする。（2026-11-13、決定 5）当初含めていた `random16` / `random32` の分離は不要になった。
  - （2026-11-13 追加）後続 A は leaf 化ではなく **2 barrel 方式**にする。従来の barrel（`common/src/index.ts`、`imports/common.ts`）は残し、Sans-I/O 専用の barrel（`common/src/sansio.ts`、`imports/commonSansIo.ts`）を足す。このチケットの静的検査は、マーカー付きの barrel を許可する規則にしておく（決定 4）。
  - （2026-11-13 修正）scriptc の coverage は `--tier static-only` で判定する。既定の `auto` では `--lib` ビルドで落ちる dynamic tier の構文を見逃すため。これに伴い、第 1 段階の候補から `common/src/crc.ts` を外して **55 ファイル**にした（3.2.2）。
  - （2026-11-13 追加要件。ユーザー指示）`werift:sans-io` の条件を「**固定版 scriptc（`SCRIPTC_VERSION`、0.4.11）の `--lib` でビルドできること**」として明確化し直す。時刻・乱数は、scriptc の `--lib` でビルドできることを確認できればマーカーを付ける（静的検査では禁止しない）。詳細は 2 章、4.2、決定 5、7 章の「追加要件」。
- 成果物（2026-11-11 確定）:
  - 4.1〜4.4 の実装（マーカー、検証スクリプト、`AGENTS.md` の更新）
  - 後続プランの Markdown `docs/design/sans-io-followup-plan.md`（4.5）
- 対象外: PR の作成と、後続チケットの起票。後続チケットは、後続プランを元に別途起票する。
- （2026-12-14 追加）E2E ハーネスの修正を含む（4.4）。このチケットの CI（`npm run ci`）を通すために必要になった。チケット実行用コンテナでは `$HOME/.local/share` などが root 所有で、Chrome が起動しなかったため。Sans-I/O のマーカーとは独立した変更なので、レビューと bisect では `e2e/`、`scripts/`、`packages/ice-server/chrome-e2e/` の差分を分けて見る。

---

## 1. 目的と背景

- werift のプロトコル層には、パケットの parse / serialize、ヘッダ拡張、replay window、輻輳制御（GCC）推定器など、**I/O を持たない純粋なロジック**が多くある。一方で、同じパッケージの中に socket・timer・`Event` 通知・`crypto`・ログ出力を持つファイルが混ざっていて、どのファイルが純粋なのかはコードを読まないと分からない。
- [scriptc](https://github.com/vercel-labs/scriptc)（Vercel Labs、Apache-2.0、experimental）は、TypeScript をネイティブ実行ファイルや static archive / Wasm reactor にコンパイルするツールで、`scriptc build --lib --profile <p.json>` のライブラリモードを持つ。I/O を持たず、scriptc のコンパイル可能なサブセットに収まるモジュールは、Node.js なしでネイティブ / Wasm ライブラリとして再利用できる。
- 狙い:
  1. **今その性質を満たしているファイル**をファイル先頭のマーカーコメントで明示し、機械的に検出できるようにする。
  2. `AGENTS.md` で「マーカー付きファイルは Sans-I/O かつ scriptc ライブラリビルド可能な状態を保つ」と宣言し、エージェントや人がそのファイルに I/O（timer / socket / `Event` / ログ / 乱数 / 時刻）を持ち込んで性質を壊すのを防ぐ。
  3. 宣言が形骸化しないように、マーカー付きファイルを検証するスクリプトを用意する。

## 2. 用語の定義（このチケットで確定させる）

> **2026-11-13 の明確化（追加要件、決定 5）**: マーカーの条件は「固定版 scriptc の `--lib` でビルドできること」（下の「scriptc ライブラリビルド可能」）に一本化する。下の Sans-I/O の表は、静的検査（`sans-io:check`）が CI で速く弾く範囲として残す。ただし**時刻・乱数の 2 行は禁止しない**。`Date`、`Math.random()`、`performance`、Web `crypto`、`crypto` / `node:crypto` の乱数 export（`randomBytes` / `randomInt` / `randomUUID` / `randomFillSync` / `getRandomValues`）の named import は、`--lib` ビルドが通ればマーカーを付けてよい。timer は引き続き禁止する。

### Sans-I/O（このリポジトリでの定義）

マーカー付きファイルは、ファイル自身と、それが**実行時に import するすべてのファイル**（`import type` は除く）について、次をすべて満たす。

| 禁止するもの | 例 |
| --- | --- |
| ネットワーク / ファイル / プロセス | `dgram` `net` `tls` `fs` `os` `child_process` `worker_threads` `dns`、`process.*`、`Transport` 実装への依存 |
| 時刻・タイマー | `Date.now()` / 引数なしの `new Date()`、`performance.now()`、`setTimeout` / `setInterval` / `setImmediate`、`timers`（2026-11-13: 時刻は禁止から外し `--lib` ビルドで判定する。timer は禁止のまま） |
| 乱数 | `Math.random()`、`crypto.randomBytes` など（2026-11-13: 禁止から外し `--lib` ビルドで判定する） |
| 非同期と通知 | `async` / `Promise`、カスタム `Event` クラス（`common/src/event.ts`）、`events` の EventEmitter |
| 副作用のあるログ | `common/src/log.ts`（`debug()` は `process.env` / `stderr` / `Date.now` を使う） |
| 暗号 / ハッシュ API（`node:crypto` / `crypto` の**実行時** import。hash / HMAC も含めてすべて。2026-11-13 から乱数 export の named import だけは除く） | `createCipheriv` `createDecipheriv` `createHmac` `createHash` `timingSafeEqual` など。`import type { CipherGCMTypes } from "crypto"` のような型だけの import は許可する（6 章の決定 1） |

- 送信・タイマーが必要なら、引数や戻り値（例: `now: number` を受け取り、送るパケットの配列を返す）で呼び出し側から注入する。時刻・乱数は、`--lib` で落ちる API（`performance.timeOrigin` など）を使う場合だけ注入する（決定 5）。
- 暗号が必要なら、マーカー付きファイルでは interface（例: `encrypt(key, iv, data): Uint8Array`）を `import type` で受け取るだけにする。`node:crypto` を使う実装はマーカーのないファイルに置き、呼び出し側から渡す。
- `Buffer` は**許可**する。scriptc は `Buffer` / `DataView` / 数値の typed array / `bigint` / `Map` / `Set` / class / closure / union を lower でき、既存コードの大半は `Buffer` を前提にしているため。

### scriptc ライブラリビルド可能

**マーカーの条件そのもの**（2026-11-13 に明確化）。判定は固定版 scriptc（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`）の `npm run sans-io:scriptc` で行う。時刻・乱数を使うファイルの可否も、この判定だけで決める。

マーカー付きファイルが、次の両方を満たすこと。

1. `scriptc coverage --tier static-only --fail-on blockers <file>` が exit 0 で、**reached と unreached のどちらにも blocker がない**（`--print diagnostics` の JSON で判定する）。
2. 各パッケージの scriptc 検証用エントリ（4.2）から実際に呼ばれる経路で、`scriptc coverage --tier static-only --fail-on blockers` が通り、`scriptc build --lib --profile` で static archive（`<name>.lib.a`）を生成できる。

> `--tier static-only` は省略できない。`--lib` ビルドは dynamic tier（`any[]` など、実行時にしか型が決まらない値）をエラーにするが、既定の `--tier auto` の coverage はそれを warning（dynamic slot、SC6104）にするだけで exit 0 になる（3.2.2）。

> 1 だけでは足りない。ファイル単体の coverage は export された関数本体を十分に解析しないことがある。例: `dtls/src/helper.ts` は単体では「2 statements, fully static」だが、`getObjectSummary()` を呼ぶエントリから解析すると `Object.entries` が SC2020 blocker になる。

## 3. 調査結果

### 3.1 scriptc の仕様（実測と公式ドキュメント）

- CLI（`scriptc --help`、0.4.11）:
  - `scriptc coverage <file>`: そのファイルのうちどれだけが静的にコンパイルできるかと、できない理由を出す。`--fail-on blockers|node-islands|dynamic-slots|…` を付けると exit code で判定できる。`--print diagnostics` はバージョン付きの JSON を出す。
  - `scriptc build --lib --profile <p.json>`: ライブラリモード。入力ファイルは取らず、`--emit` / `--optimization` / `--strip` などは指定できない。
- `--lib` profile の最小構成（実測で `common/src/number.ts` から `werift_number.lib.a`（約 3.8MB）と `.ll` の生成に成功）:

  ```json
  {
    "profile_format": 1,
    "name": "werift_number",
    "emission": "llvm",
    "entry": "<abs path>/packages/common/src/number.ts",
    "abi": { "prefix": "werift_", "init_symbol": "werift_init", "sink_register_symbol": "werift_sink" },
    "exports": [
      { "export": "uint16Add", "symbol": "werift_uint16_add", "params": ["f64", "f64"], "returns": "f64" },
      { "export": "uint32Gt",  "symbol": "werift_uint32_gt",  "params": ["f64", "f64"], "returns": "bool" }
    ]
  }
  ```

  - `emission` は `"llvm"` 以外を受け付けない（C emission は削除済み）。
  - `callbacks` が空なのに `callback_register_symbol` を書くと SC4001 になる。
  - export の ABI 型は `f64` `bool` `u8` `u32` `i32` `i64` `u64` `string` `bytes` `cstring` `void` だけ。**class instance は ABI 越しに渡せない**ので、class ベースの API（`RtpPacket` など）は `bytes -> bytes` の薄い facade 関数で包む必要がある。
  - ライブラリモードは async / Promise / timer を扱えない。この点は Sans-I/O の定義と一致する。
- 型チェックが通らないと解析しない。リポジトリの `node_modules`（`@types/node`）がある状態で実行すること。`@types/node` がない一時 worktree では型の世界が変わり、`localStorage.getItem` や `dgram.SocketType` が TS エラーになる。
- 検証用エントリ自体は `.mts` にする（パッケージが CommonJS なので、`.ts` で ESM 構文を書くと SC1013）。
- npm パッケージ: `scriptc@0.4.11` は `bin/scriptc.exe` と platform 別の optional dependency（`@scriptc/cli-*`、`llvm-*`、`runtime-*`）から成り、`engines.node >= 24`。サイズが大きい。Windows（`win32-x64-msvc`）向けもあるが、werift は Windows を対象にしていない。
- 出力の既定先は `.scriptc/<name>`。`-o` で出力先を指定できるので、4.2 では `os.tmpdir()` 配下に出す（coverage は何も書き出さないことを確認済み）。

### 3.2 全ファイルの実測（`--tier auto --fail-on blockers`、直接の I/O 参照がない 202 ファイル）

直接の I/O 参照（上表の API と `Event` / `.subscribe(` / `.execute(`）を grep で除外した 202 ファイルに `scriptc coverage --fail-on blockers` を 8 並列で実行した（約 1.5 分）。

| 結果 | 件数 |
| --- | --- |
| exit 0（blocker なし） | 71 |
| exit 1（blocker あり） | 120 |
| exit 134（scriptc 自体が abort / core dump） | 11（`ice/src/index.ts`、`webrtc/src/{index,sdpManager}.ts`、`webrtc/src/media/{router,codecCompatibility,index}.ts`、`webrtc/src/api/peerConfig.ts` など。いずれも Sans-I/O 候補ではない） |

blocker の発生源（その blocker を含むファイル数）:

| 発生源 | 件数 | 内容 |
| --- | --- | --- |
| `common/src/log.ts` | 111 | spread 引数（SC1090）、`localStorage.getItem`（SC2020）、`process` の dynamic slot |
| `common/src/event.ts` | 108 | `Event<[Error]>` の `EventExecute` 型（SC2009） |
| その他（ファイル固有） | 少数 | `sctp/chunk.ts`（継承フィールドの再宣言、program 外 class の継承、static member の class 値経由読み出し）、`rtp/rtcp/psfb/index.ts`、`dtls/handshake/extensions/useSrtp.ts`、`dtls/cipher/suites/aead.ts`、`ice-server/stun/attributes.ts`、`rtp/extra/container/mp4/container.ts`（`mediabunny` の SC2013）、`webrtc/helper.ts`、`webrtc/media/parameters.ts`（unreached の `Object.assign`）など |

- **90 ファイルは `log.ts` / `event.ts` だけが原因で失敗している。** これらは `import … from "../../../common/src"` や `./imports/common`（`common/src/index.ts` の barrel）を経由して、`event` / `log` / `network` / `transport` まで実行時に読み込んでいる。
- 一時 worktree で import を leaf ファイルへ書き換えて確認した:
  - `rtp/src/rtp/rtp.ts`: `common/src` を `common/src/binary` に変えると exit 0 になる（99% static）。
  - `sctp/src/chunk.ts`: crc を `common/src/crc` から直接 import しても、class 継承に関する固有の blocker（SC1090 ×15）が残る。
- `common/src/binary.ts` は scriptc 上は 100% static だが、`random16()` / `random32()` のために `crypto.randomBytes` を import している。そのため（当時の定義では）Sans-I/O ではない。2026-11-13 の決定 5 で `randomBytes` は許可され、`random16` / `random32` 自体は `--lib` でビルドできた。現在の blocker は同じファイルの `any[]`（SC2009）だけ（後続 A の手順 2）。

### 3.2.1 `node:crypto` の実測（決定 1 の根拠）

| 確認したこと | 結果 |
| --- | --- |
| crypto を使う既存ファイル（`rtp/srtp/cipher/{ctr,gcm}.ts`、`dtls/cipher/{prf,suites/aead}.ts`、`ice-server/stun/message.ts`）の coverage | すべて exit 1。ただし原因は crypto ではなく、barrel 経由の `log.ts` / `event.ts`（87〜89% static） |
| `.mts` の probe で `createCipheriv`（aes-128-ctr / aes-128-gcm、`setAAD` / `getAuthTag`）、`createHmac`（sha1 / sha256）、`createHash`（md5）、`timingSafeEqual`、`randomBytes` を使う | coverage は 100% static で exit 0 |
| 同じ API を `--lib` でビルドする | `createCipheriv` / `createDecipheriv` は **SC4005**（「library mode requires an async_free module graph」。v1 のライブラリ成果物は event loop / thread を持たない）で拒否された。`createHmac` だけなら `.lib.a` を生成できた |

- **coverage は SC4005 を検出しない。** coverage が通っても `--lib` ビルドで落ちることがあるので、4.2 の `--lib` smoke は省略できない。
- crypto を許可しても、SRTP / SRTCP / DTLS の AEAD のような AES を使う層は、scriptc 0.4.11 のライブラリモードでは条件 2 を満たせない。許可して得られるのは、HMAC / hash だけを使う STUN の integrity 程度に限られる。

### 3.2.2 `--tier auto` と `static-only` の違い（2026-11-13 実測）

3.2 の数値は既定の `--tier auto` で測ったもの。2 barrel 方式の検証（3.6）で `RtpPacket` の round trip を `--lib` ビルドしたところ、coverage では warning だった構文が error になった:

- `common/src/crc.ts:12` の `new Array(256)`（`any[]`）
- `rtp/rtp.ts` の `Object.assign`、`any[]`、`RtpHeader` の object spread

このため、3.3 の候補 56 ファイルを `--tier static-only --fail-on blockers` で測り直した。

| 結果 | 件数 |
| --- | --- |
| exit 0 | 55 |
| exit 1 | 1（`common/src/crc.ts`: `any[]` の SC2009、非配列要素への代入の SC1090） |

- `crc.ts` を外しても、残り 55 ファイルの実行時 import は閉じたままだった（AST で再確認）。`crc.ts` を import している候補はない。
- `crc.ts` は後続 A の前提作業（型付け）に回す（3.4）。
- 以降、coverage の判定はすべて `--tier static-only` で行う（4.2）。

### 3.3 マーカー付与候補（第 1 段階: コード変更なしで両条件を満たすもの）

`--tier static-only` の coverage が exit 0 で、Explore 調査（推移的 import を含む I/O 判定）でも pure と判定されたもの。合計 **55 ファイル**。

- TypeScript AST（`typescript` 6.0.3 の `createSourceFile`）で実行時 import の閉包も確認した。一覧の外への実行時 import は `dtls/cipher/suites/null.ts → abstract.ts` の 1 件だけだった。
- `abstract.ts` は `import type … from "crypto"` があったため最初の grep で外れていたが、型だけの import なので許可される。coverage も 100% static だったので一覧に加えた。
- **実装時に 4.2 の検証スクリプトで最終確認する。**

| パッケージ | ファイル（`src/` 相対） |
| --- | --- |
| common | `asn1.ts`、`binaryData.ts`、`number.ts`、`queue.ts`（`crc.ts` は 3.2.2 の理由で除外） |
| dtls | `cipher/const.ts`、`cipher/key-exchange.ts`、`cipher/suites/{abstract,null}.ts`、`context/srtp.ts`、`handshake/const.ts`、`handshake/extensions/extendedMasterSecret.ts`、`record/antiReplayWindow.ts`、`record/const.ts` |
| ice | `stun/const.ts`、`stun/tcpFrame.ts`、`turn/credential.ts` |
| ice-server | `stun/const.ts` |
| rtp | `const.ts`、`codec/assertPayload.ts`、`codec/leb128.ts`、`rtcp/rtpfb/const.ts`、`rtcp/rtpfb/twccReferenceTime.ts`、`srtp/{const,error,replay,session}.ts`、`srtp/cipher/index.ts`、`extra/container/mp4/{chunk,exp-golomb,h264,sps-parser}.ts`、`extra/container/ogg/{parser,writer}.ts`、`extra/container/webm/ebml/{ebml,id,typedArrayUtils}.ts` |
| sctp | `const.ts`、`param.ts` |
| webrtc | `errors.ts`、`media/extension/rtcpFeedback.ts`、`negotiation/{iceRestartRequest,internalState}.ts`、`media/sender/estimators/gcc/` の 13 ファイル（`acknowledgedBitrateEstimator` `aimdRateControl` `alrDetector` `bandwidthLimitedCause` `constants` `interArrivalDelta` `intervalBudget` `linkCapacityEstimator` `lossBasedBwe` `overuseDetector` `probeController` `rttBasedBackoff` `trendlineEstimator`。`gccBwe.ts` と `index.ts` は `Event` を使うので除く） |

coverage は通るが**付与しない**もの（理由付き）:

- `dtls/context/transport.ts`: `Transport` の adapter で、I/O 境界そのもの。
- `dtls/helper.ts`: 呼び出し経路から解析すると `Object.entries` が blocker になる（2 章の注記）。
- `webrtc/media/parameters.ts`: unreached に `Object.assign` の blocker がある。
- `rtp/extra/processor/{dtxCallback,interface}.ts`: callback 型の processor 基盤。`dtxCallback.ts` が import する `dtx.ts` は I/O 判定で除外されている（scriptc は timer などを lower できるため、coverage が通っても Sans-I/O とは限らない例）。
- `webrtc/polyfill/*`、`webrtc/api/peerConnectionEvents.ts`: ブラウザ API / `Event` 型の表面で、Sans-I/O ライブラリとして切り出す意味が薄い。
- barrel（`index.ts`、`imports/*.ts`）と、実行時コードを持たない型専用ファイル（`common/type.ts`、`dtls/typings/domain.ts`、`webrtc/types/domain.ts` など）: 付与しなくてよい。`import type` は closure 判定の対象外にする。既存の barrel にはマーカーを付けない。後続 A で追加する Sans-I/O 用の barrel（3.6）には付ける。

### 3.4 対象外: 第 2 段階以降の後続チケット（決定 3）

このチケットでは、以下のファイルのコードを書き換えず、マーカーも付けない。後続 A〜E は、このチケットの成果物である後続プラン `docs/design/sans-io-followup-plan.md`（4.5）に詳しく書く。チケットの起票はこのチケットの対象外で、プランを元に別途行う。

| 後続 | 内容 | 主な対象 | 公開 API への影響 |
| --- | --- | --- | --- |
| A. Sans-I/O barrel の追加（2 barrel 方式、決定 4） | 1. （決定 5 で不要になった）`random16` / `random32` の `common/src/random.ts` への分離。`randomBytes` は `--lib` でビルドできるので、`binary.ts` に残したまま barrel の構成員にする。<br>2. barrel の構成員になる common のファイルの dynamic tier の構文を型付けし、`--tier static-only` で通るようにする（`crc.ts:12` の `new Array(256)`、`binary.ts:107,112` の `any[]`、`binaryData.ts:60,208` の型のない `obj`）。<br>3. マーカー付きの `common/src/sansio.ts` を追加する（`binary` / `binaryData` / `crc` / `number` / `queue` / `type` を re-export）。`common/src/index.ts` は `export * from "./sansio"` と、Sans-I/O でないモジュール（`event` / `log` / `network` / `promise` / `transport`）の re-export だけにする。<br>4. マーカー付きの `packages/<pkg>/src/imports/commonSansIo.ts` を追加する（dtls は今の `imports/common.ts` と同じく `asn1` も re-export する）。<br>5. Sans-I/O の symbol だけを import している文の specifier を、`common/src` → `common/src/sansio`、`imports/common` → `imports/commonSansIo` に書き換える（named import の中身は変えない）。 | 3.6 の実測では、77 ファイルのうち 36 ファイル・36 文が対象になる。`debug` を import するファイルは B の対象になる。`random16` / `random32` だけを import するファイルは、決定 5 で A の対象に入る（A の実施時に一覧を取り直す） | なし。`common/src/index.ts` の実行時 export 44 個が変更前後で一致することを確認済み（3.6） |
| B. log の注入（時刻・乱数は `--lib` で落ちる場合だけ。決定 5） | `log.ts` への依存をやめる（ログ関数を注入するか、戻り値で状態を返す）。時刻・乱数は、`--lib` で落ちる API（`performance.timeOrigin` など）を使う場合だけ引数で受け取る。 | `dtls/record/receive.ts`、`dtls/context/dtls.ts`、`dtls/handshake/random.ts`、`webrtc/sdp.ts`（session id）、`rtp/extra/processor/jitterBuffer.ts` | 内部 API の引数が増える可能性がある。公開 API はデフォルト値で互換を保つ |
| C. scriptc 固有の blocker の解消 | class 継承（フィールドの再宣言、program 外 class の継承、static member の class 値経由読み出し）を書き換える。`Object.entries` / `Object.assign`、object spread、`any[]` を置き換える。 | `sctp/chunk.ts`、`rtp/rtcp/psfb/index.ts`、`dtls/handshake/extensions/useSrtp.ts`、`dtls/helper.ts`、`webrtc/media/parameters.ts`。A の後に static-only で残るもの（3.6 では `rtp/rtcp/{header,rr}.ts` の `Object.assign`、`rtp/rtp/rtp.ts` の `Object.assign` / `any[]` / `RtpHeader` の spread など） | `sctp/chunk.ts` の class 階層は sctp パッケージの export に含まれるため要確認 |
| D. 暗号 provider の注入 | AES-CTR / GCM / HMAC を interface 越しに受け取る形にする（決定 1 による）。scriptc の `--lib` が `createCipheriv` を扱えない（SC4005）ので、ネイティブ化する場合は host 側の callback で提供する。 | `rtp/srtp/{cipher,context}/**`、`ice-server/stun/message.ts`、`ice/stun/message.ts`、`dtls/cipher/**` | 内部構造の変更が大きい。A〜C の後に要否を判断する |
| E. `node:net` の除去 | `isIPv4` / `isIPv6` を純粋な実装に置き換える。 | `ice-server/stun/{attributes,ip}.ts` | なし |

- A がほかの後続の前提になる（Sans-I/O barrel に切り替えないと、従来の barrel 経由の `log` / `event` で必ず blocker になる）。
- 後続でファイルが条件を満たしたら、そのチケットでマーカーを付ける。

### 3.5 リポジトリ側の前提

- 既存のパッケージ `AGENTS.md` は `rtp` `webrtc` `ice-server` の 3 つだけ（`common` `ice` `dtls` `sctp` にはない）。どれも Purpose / Scope / Do / Don't / Commands / Validation / Maintenance の章立て。
- ルート `AGENTS.md` の Do 3 に「asynchronous notifications through the custom `Event` class」とある。Sans-I/O ファイルでは `Event` を使えないので、例外を明記する必要がある。
- ファイル先頭の既存の慣習:
  - `/*!` の libwebrtc ライセンスヘッダ（GCC 15 ファイル、`rtp/rtcp/rtpfb/transportWideSequence.ts`）
  - `// RFC NNNN — Title`（rtp codec）
  - `/** … */` の doc コメント（17 ファイル）
  - `// Adapted from ts-crc32 (MIT)`（`crc.ts`）
  - パケット図のコメント（`sctp/chunk.ts`、`sctp/param.ts`）
  - `@module` / SPDX / `biome-ignore` の慣習はない。
- formatter は Biome 2.6.2。先頭のコメントは保持される。ただし**先頭コメントの直後に空行がないと、import の並べ替えで最初の import と一緒に動く**。
- Node.js は `devEngines >= 22.18.0`、CI は 24.x / 26.x。scriptc の npm wrapper は Node 24 以上が必要。
- CI（`.github/workflows/nodejs.yml`、`push` / `pull_request` / `workflow_dispatch`）は `npm run ci` を実行する。`ci` は `type:all build test doc wpt wpt:coverage`、`test` は `test:small e2e` で、`test:small` に入れたものは CI でも動く。ルートのツールのテストは、`test:node-ts`（`node --test tools/node-ts/register.test.mjs`）が別ステップで動く前例がある。schedule（nightly）で動く workflow はない。
- ルート devDependencies に `typescript` 6.0.3 と `npm-run-all2`（`run-s`）がある。静的検査は追加の依存なしで書ける。

### 3.6 2 barrel 方式の実測（2026-11-13、決定 4 の根拠）

一時 worktree（`git worktree add --detach`、`node_modules` は symlink）で、後続 A の 1・3・4・5 を機械的に適用して測った（2 の型付けはしていない）。

**import の使われ方**: 3.2 で `log` / `event` だけが原因で失敗していた 90 ファイルのうち、barrel 自身を除く 77 ファイルを対象にした。

- 51 ファイルが barrel から実行時 import している。残りは、それらを経由して推移的に巻き込まれている。
- import しているシンボルは、ほぼすべて Sans-I/O にできる common の機能だった。多い順に `binaryData` 19、`bufferWriter` 10、`bufferReader` 8、`getBit` 7、`BitWriter` 4。ほかに `uint16Add` / `uint32Add` / `paddingByte` / `BitStream` / `BitWriter2` / `bufferWriterLE` / `uint16Gt` などがあった。
- 例外は `debug`（6 文）と `random16` / `random32`（4 文）。これらは barrel を分けても解決しない（後続 B）。（2026-11-13、決定 5）`random16` / `random32` は `--lib` でビルドできるため例外ではなくなり、Sans-I/O barrel から import できる。残る例外は `debug` だけ。

**書き換えの規模**:

| 方式 | 書き換える文 | 1 文あたりの変更 | 結果 |
| --- | --- | --- | --- |
| 2 barrel | 36 ファイル・36 文 | specifier を 1 か所変えるだけ。named import の中身はそのまま | 38 files changed, 38 insertions(+), 52 deletions(-)（barrel の追加と `common/src/index.ts`、`binary.ts` の分割を含む） |
| leaf 化 | 同じ 36 文 | 36 文はどれも 1 つの leaf モジュールに収まるので、行数はほぼ同じ。ただし dtls の 19 文（`binaryData`）は `import * as binaryData from ".../common/src/binaryData"` への書き換えになり、パッケージから common の内部ファイル構成を直接参照する形になる | — |

- **公開 API**: `common/src/index.ts` を `export * from "./sansio"` + 残りの re-export にしても、実行時 export 44 個は変更前後で完全に一致した（node の type stripping で import して比較）。
- **scriptc（`--tier auto`）**: 77 ファイル + 新しい barrel 7 個のうち 43 が exit 0 になった。barrel 7 個と、新たに通るようになった 36 ファイルで、変更前は 0 だった。`export * as binaryData` の namespace re-export も問題なかった。残る 40 ファイルの失敗原因は、すべて `log.ts` / `event.ts`（B の対象を推移的に import しているもの）だった。
- **scriptc（`--tier static-only`）**: 43 ファイルすべてが exit 1 になった。原因は次のとおり。
  - barrel の構成員である `crc.ts`（43 ファイル）、`binary.ts`（43）、`binaryData.ts`（33）の dynamic tier の構文
  - 各ファイル固有の `Object.assign` / spread（`rtp/rtcp/header.ts`、`rtp/rtp/rtp.ts` など）
- **`--lib` ビルド**: `RtpPacket.deSerialize(...).serialize()` を `bytes -> bytes` で export した profile は、`crc.ts` の `any[]` と `rtp.ts` の `Object.assign` / `any[]` / spread で失敗した。static-only の結果と一致する。

**分かったこと**:

- barrel は、利用者が使っていない構成員まで module graph に入れる。そのため **barrel の構成員のどれか 1 つでも lib ビルドできないと、その barrel を使う全員が落ちる**。実測でも、rtp の RTCP は `crc` を使わないのに `crc.ts` で落ちた。leaf 化ならこの巻き込みは起きない。
- 一方で、Sans-I/O barrel 自体にマーカーを付ければ、閉包判定と static-only の coverage が **barrel 単体で** その問題を検出する。崩れたときに見る場所は 1 か所になる。そこで A では、barrel を追加する前に構成員（`crc` / `binary` / `binaryData`）を型付けする（3.4 の A の手順 2）。
- leaf 化しても、`binary.ts` の `any[]` と各ファイル固有の `Object.assign` などは残る。C の作業量は方式によらない。

## 4. 実装内容

### 4.1 マーカーコメントの仕様

- 書式（1 行、`//` コメント）:

  ```ts
  // werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").
  ```

  - 機械判定には行頭の `// werift:sans-io` だけを使う。説明文の言い回しは実装時に調整してよいが、全ファイルで同じ文面にする。
  - `/** */` にはしない。TypeDoc が module コメントとして拾い、`npm run doc` の生成物が変わるのを避けるため。
- 位置: **ファイルの 1 行目**。既存の `/*!` ライセンスヘッダ、RFC コメント、パケット図よりも前に置く。直後に既存ヘッダがなく import が続く場合は空行を 1 行入れる（Biome の import 並べ替え対策）。
- このチケットでは 3.3 の候補にだけ付与する（決定 3）。

### 4.2 検証スクリプト

検証は 2 つに分ける。scriptc を使わない**静的検査**は常に実行し、scriptc を使う**ビルド検査**は手動で実行する（決定 2）。

ファイル構成（ルート `tools/` の `.mjs`。`tools/node-ts/` と同じく、TypeScript runner なしで素の `node` で動かす）:

| パス | 役割 |
| --- | --- |
| `tools/sans-io/check.mjs` | 静的検査の本体。マーカーの列挙、閉包判定、禁止 API の検査を export し、CLI としてはリポジトリ全体を検査する |
| `tools/sans-io/check.test.mjs` | 静的検査のテスト（`node:test`） |
| `tools/sans-io/testUtil.mjs` | テスト共通の Arrange（一時ディレクトリに fixture のファイルを書き出す helper）。root `AGENTS.md` Do 6 に従い 1 ファイルにまとめる |
| `tools/sans-io/scriptc.mjs` | scriptc のビルド検査。固定バージョンの定数 `SCRIPTC_VERSION = "0.4.11"` を持つ |
| `tools/sans-io/scriptc/<pkg>.entry.mts` | パッケージごとの facade エントリ（`bytes` / 数値の関数でマーカー付きモジュールを包む） |
| `tools/sans-io/scriptc/<pkg>.exports.json` | facade の C ABI export 一覧（`export` / `symbol` / `params` / `returns`） |

- facade を `packages/<pkg>/` ではなく `tools/` に置く理由: パッケージの `files`（`lib` のみ）、tsconfig の `include`（`src` / `tests`）、Biome の対象に影響させないため。scriptc 自体がエントリを型チェックする。

ルート `package.json` の scripts:

| script | 内容 | 実行される場面 |
| --- | --- | --- |
| `sans-io:check` | `node tools/sans-io/check.mjs` | `test:small` から（ローカル + CI） |
| `test:sans-io` | `node --test tools/sans-io/check.test.mjs` | `test:small` から（ローカル + CI） |
| `test:workspaces` | `npm run test --workspaces --if-present`（今の `test:small` の中身） | `test:small` から |
| `test:small` | `run-s sans-io:check test:sans-io test:workspaces` に変更 | 今と同じ（`test` → `ci` → CI） |
| `sans-io:scriptc` | `node tools/sans-io/scriptc.mjs` | **手動のみ**（Node 24 以上） |

#### 静的検査（`sans-io:check`、Node 22.18 以上、追加依存なし）

- 実装にはルート devDependency の `typescript`（`ts.createSourceFile`）を使い、AST で判定する。コメントと文字列は AST 上で自然に除外される。
- 実測では、候補 56 ファイル（`crc.ts` を外す前）の閉包判定に約 0.2 秒かかった。
- 処理:
  1. **マーカーの列挙**: `packages/*/src/**/*.ts` のうち、1 行目が `// werift:sans-io` で始まるファイルを集める。1 行目以外にマーカーがあるファイルもエラーにする（付け間違いの検出）。
  2. **閉包判定**: 実行時 import と re-export（`import type`、`export type`、全 specifier が `type` 付きの named import は除外）が、すべてマーカー付きファイルへ解決されること。次はどれもエラーにする:
     - Node builtin（`node:` の有無を問わない）、外部 npm パッケージ、マーカーのないファイル。従来の barrel（`common/src/index.ts`、`imports/common.ts` など）はマーカーがないので、この規則で弾かれる
     - **マーカー付きの barrel は許可する**（決定 4）。ただし、マーカー付きの barrel は re-export（`export … from`）だけで構成し、自前のコードを持たないこと。re-export 先もすべてマーカー付きであることを、閉包判定で確認する
     - 動的な `import()` と `require()`
  3. **禁止 API**: 次をグローバル参照として使っていたらエラーにする。
     - `setTimeout` `setInterval` `setImmediate` `clearTimeout` `clearInterval` `clearImmediate` `queueMicrotask`
     - `process` `performance` `fetch` `localStorage` `globalThis`
     - `Math.random`、`Date.now`、引数なしの `new Date()`（**2026-11-13 に撤回**。下の「時刻・乱数の扱い」を参照）
     - `async` 修飾子、`await`、`Promise`
     - （2026-11-13 追加。レビューで `Date["now"]()`、`Date()`、`const { random } = Math` が順に見つかったため）表記ごとの禁止リストをやめ、**許可した形以外は違反**にする。
       - `Date` は `new Date(<1 個以上の spread でない引数>)`、`Date.UTC`、`Date.parse`、`x instanceof Date` だけを許可する。`Math` は `random` 以外の静的メンバー（`Math.floor`、`Math["max"]` など）だけを許可する。`Date()`、別名（`const D = Date`）、分割代入（`const { random } = Math`）、計算キー、spread 引数、値渡し（`Reflect.construct(Date, [])`）はすべて違反にする。型位置（`date: Date`、`typeof Math`）は対象外。
       - 時刻・乱数・I/O に届く他のグローバルも値として参照したら違反にする。対象は Web `crypto`、`console`、`Intl`、`global` / `self` / `window`、`eval` / `Function` / `Reflect`、`Event` / `EventTarget` / `AbortSignal` / `MessageChannel` などで、一覧は `check.mjs` の `FORBIDDEN_GLOBALS` にある。`.constructor` / `__proto__` の読み取りと `import.meta` も違反にする。
       - `declare const process: …` のようなアンビエント宣言はローカル束縛として扱わない（実行時は本物のグローバルを指すため）。
       - 静的検査の対象外: 任意のオブジェクトに実行時に組み立てたキーでアクセスする書き方（`o["con" + "structor"]`）。レビューと scriptc の static-only coverage で補う。
     - （2026-11-13 追加要件）**時刻・乱数の扱い**: `Date`（`Date()`・別名・分割代入を含む）、`Math.random`、`performance`、Web `crypto` は禁止 API にしない。上の「許可した形以外は違反」の `Date` / `Math` 規則も削除した。閉包判定では、`crypto` / `node:crypto` からの乱数 export（`RANDOM_CRYPTO_EXPORTS`: `randomBytes` / `randomFillSync` / `randomInt` / `randomUUID` / `getRandomValues`）だけの named import を許可する。default / namespace import、re-export、乱数以外の export を含む import は従来どおり違反にする。可否は `sans-io:scriptc` の `--lib` ビルドで決める。
     - `Event` と `node:crypto` は閉包判定（2）で検出する。
     - 判定は**グローバル参照だけ**を対象にする（ローカル宣言や import で束縛された名前、プロパティ名、メソッド名は除く）。正規表現で実装すると誤検出する。56 候補を grep した結果、一致したのは誤検出の 2 件だけだった。`gcc/probeController.ts:547` の `process(nowMs: number)` メソッドと、`gcc/constants.ts` の文字列リテラル中の単語である。
  4. 違反は `file:line: 理由` の形で全件出力し、exit 1 にする。
- テスト（`check.test.mjs`、Arrange / Act / Assert、Act / Assert のコメントは日本語）で最低限次を確認する:
  - 正常系: マーカー付き同士の import、マーカー付き barrel 経由の import、`import type` による builtin や未マーカーファイルの参照
  - 異常系: マーカーのないファイルの実行時 import、マーカーのない barrel 経由の import、未マーカーファイルを re-export するマーカー付き barrel、自前のコードを持つマーカー付き barrel、`node:crypto` の実行時 import、`setTimeout` / `async` の追加（`Date.now()` は 2026-11-13 に異常系から正常系へ移した）、2 行目以降のマーカー
  - （2026-11-13 追加）`console` / `global` / `eval` / `Function` / `.constructor` / `import.meta`、角括弧の固定キーでの `.constructor` / `__proto__`、アンビエント宣言による上書き（異常系）
  - （2026-11-13 追加要件で変更）時刻・乱数（`Date.now()`、`Date()`、`new Date()`、`Math.random()`、`Math` の分割代入、`performance.now()`、Web `crypto`、`crypto` / `node:crypto` の乱数 export の named import）を違反にしないこと（正常系）。乱数以外の `crypto` export、namespace import、`crypto` の re-export を違反にすること（異常系）。旧規則の `Date` / `Math` の異常系テストは削除した

#### ビルド検査（`sans-io:scriptc`、手動、Node 24 以上）

- `npx --yes scriptc@${SCRIPTC_VERSION}` で起動する。**devDependencies には入れない。** 初回は約 550MB（`@scriptc/cli-*` 163MB、`runtime-*` 250MB、`llvm-*` 60MB、wrapper 83MB。linux-x64-gnu の実測）をダウンロードする。
- Node 24 未満で実行したら、理由を表示して exit 1 にする（黙ってスキップしない）。
- 処理:
  1. 静的検査を先に実行し、失敗したら中断する。
  2. **coverage**: マーカー付きファイルごとに `scriptc coverage --tier static-only --fail-on blockers --print diagnostics` を並列実行し、reached / unreached のどちらにも blocker がないことを確認する。exit 134（scriptc の crash）も失敗にする。
  3. **`--lib` smoke**:
     - パッケージごとに `<pkg>.exports.json` と絶対パスの `entry` から profile を `os.tmpdir()` 配下へ生成する（`emission: "llvm"`、`abi.prefix` は `werift_<pkg>_`）。
     - `scriptc build --lib --profile <tmp>/profile.json -o <tmp>/<pkg>.lib.a` が成功し、`.lib.a` ができることを確認する。
     - 出力はリポジトリの外に置くので、`.gitignore` の変更は不要。
  4. facade の網羅: 静的検査と同じ AST 解析で、各パッケージのマーカー付きファイルのうち実行時 export を持つものが、すべて `<pkg>.entry.mts` から（直接か推移的に）実行時 import されていることを確認する。coverage が SC4005 のようなライブラリモード固有のエラーを検出せず、ファイル単体の coverage が export の本体を取りこぼす（`dtls/helper.ts`）ことへの対策。
- facade は主要 API（parse → serialize の round trip、推定器の 1 ステップ更新など）を、ファイルごとに最低 1 つ呼べばよい。全 export を ABI に出す必要はない。class instance は ABI を越えられないので、facade の中で生成して `bytes` / 数値で返す。

### 4.3 AGENTS.md の更新

- **ルート `AGENTS.md`**（リポジトリ全体の規約なのでルートに置く）:
  - Do に「Sans-I/O modules」の項目を追加する。内容:
    - 1 行目に `// werift:sans-io` があるファイルは、Sans-I/O（2 章の定義）で scriptc ライブラリビルド可能な状態を保つ。
    - （2026-11-13 追加要件）マーカーの条件は固定版 scriptc の `--lib` でビルドできること（`npm run sans-io:scriptc`）。時刻・乱数はこのビルドだけで判定し、通ればマーカーを付けてよい。
    - I/O、timer、`Event`、ログ、`async`、乱数以外の `node:crypto` を含む Node builtin の実行時 import、マーカーのない barrel（`common/src/index.ts`、`imports/common.ts` など）の import を持ち込まない。必要なものは引数・戻り値・`import type` した interface で注入する。
    - barrel は 2 種類ある。従来の barrel（全機能）と、マーカー付きの Sans-I/O barrel（re-export だけで、Sans-I/O のモジュールだけを束ねる）。マーカー付きファイルは Sans-I/O barrel か、マーカー付きの leaf を import する。Sans-I/O barrel に Sans-I/O でないモジュールを足さない。足すモジュールは、単体で `--tier static-only` の coverage を通るものに限る。
    - 実行時に import してよいのはマーカー付きファイルだけ。
    - 新しく条件を満たしたファイルにはマーカーを付ける。条件を満たしていないファイルを対応させる計画は、`docs/design/sans-io-followup-plan.md` を参照する（1 行の参照だけにする）。
  - Do 3（`Event` で通知する規約）に「Sans-I/O modules を除く」と追記する。
  - Don't に追加する: 性質を壊す変更をするためにマーカーを黙って外さない。外す場合は理由を PR に書き、呼び出し側の分離（I/O を外側に出す）を先に検討する。
  - Commands の表に追加する:
    - `npm run sans-io:check`（Sans-I/O の静的検査。`test:small` に含まれる）
    - `npm run sans-io:scriptc`（scriptc のビルド検査。手動、Node 24 以上、初回は大きなダウンロードがある）
    - `test:small` の行の説明に「Sans-I/O の静的検査を含む」と足す。
  - Validation に追加する:
    - マーカー付きファイル、マーカーの付け外し、`tools/sans-io/**` を変更したら、`npm run sans-io:check` と `npm run test:sans-io` を実行する（`test:small` でも実行される）。
    - さらに `npm run sans-io:scriptc` を Node 24 以上で実行し、結果を PR に書く。
    - CI は scriptc を実行しないので、この手動検査を省略しない。
- **パッケージ `AGENTS.md`**:
  - 既存の `rtp` `webrtc` `ice-server` には、ルートの規約を参照する 1 行だけを Do に足す（ファイル一覧は書かない。一覧はマーカーそのものが正とする）。
  - `common` `ice` `dtls` `sctp` に、このためだけの `AGENTS.md` を新しく作ることはしない。ルートの規約で足りる。
- Maintenance 規約に従い、`AGENTS.md` の章立ては変えない。

### 4.4 その他

- `.gitignore` は変更しない。scriptc の出力は `os.tmpdir()` 配下に置き、coverage は何も書き出さない。
- `knip.json` は変更しない。`entry` / `project` が `packages/**` だけなので、`tools/sans-io/**` は対象外になる。
- `changelog.md` / README: 公開 API は変わらないので必須ではない。開発者向けの一文を入れるかどうかは任意。
- `npm run doc`: `//` コメントは生成ドキュメントに影響しないはず。念のため 1 パッケージで差分が出ないことを確認する。
- （2026-11-13 レビュー指摘への対応）完了条件の `npm run test:small` を満たすため、sctp の `tests/burst.test.ts` の処理時間比テストが develop でも失敗する原因を直した。`packages/sctp/src/sctp.ts` が SACK ごとに `sentQueue` 全体を走査していた（reneging 検出と `transmitOnce` の再送走査）ため、損失のない転送で費用が「SACK 数 × in-flight 数」になっていた。gap-ack / reneged と再送対象のチャンクがあり得るときだけ走査する保守的なフラグを入れた。テストの測定方法と閾値は変えていない。比の中央値は 6.8〜7.6 から 4.7〜5.1 になり、`npm run test:small` は 3 回連続で成功した。
  - （2026-12-14 追記）この修正は最終差分に含まれない。develop には別チケット（16df0c0c）で同じ目的の修正（`renegingCandidateCount` / `retransmitCount` のカウンタで走査を省く）が先に入っており、develop を取り込んだときのコンフリクト解消（`8b048d85e`）で develop 側の実装を採った。そのため、このチケットは `packages/sctp/src/sctp.ts` を変更しない。develop にリベースした後の `npm run test:small` でも、`tests/burst.test.ts` の処理時間比テストは成功した。
- （2026-12-14 追加。CI 対応）E2E ハーネスの修正。チケット実行用コンテナでは、HOME の下の `.local/share`、`.config`、`.cache` が root 所有になっている。`npm run ci` では次の 2 か所で失敗した。どちらも開発機と GitHub Actions では起きない。
  - Chrome が `~/.local/share/applications` を作れず、crashpad が `--database is required` で SIGTRAP になって起動しなかった（`e2e/` の Chromium E2E）。
  - ice-server の Chrome E2E がブラウザを入れるとき、共有の installer が全パッケージ分を既定の `~/.cache/ms-playwright` にインストールしようとして EACCES になった。
  - 対応は 3 点。
    1. 共通の helper `scripts/writable-directory.js` を追加した。`isWritableDirectory` はディレクトリを作り、書き込みと検索ができるか（`W_OK | X_OK`）を調べる。`canUseDirectory` は何も作らず、ディレクトリか最も近い既存の祖先について同じことを調べる。検索権限（`X_OK`）がないと、ブラウザは配下を作ることも開くこともできないため（確認レビューの指摘で追加）。書き込めないとみなすエラーコード（EACCES / EEXIST / ENOTDIR / EPERM / EROFS）は、両方のハーネスで共通にした。
    2. `e2e/ensure-browser.js` の `ensureBrowserUserDirsEnv`: XDG（`XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_CACHE_HOME`）は、使えないときだけ `e2e/.cache/xdg/*` に差し替える。設定済みのパスは、書き込めるディレクトリでなければ差し替える。未設定なら HOME の下の既定パスを `canUseDirectory` で調べ、使えなければ差し替える。既定パスが使える開発機や GitHub Actions では env を変えない。`e2e/tools/tests/ensureBrowser.test.js` に、未設定で既定パスが使えるときに env を変えず何も作らないこと、未設定で既定パスが使えないときにそのキーだけ差し替えることのテストを足した。書き込み可・検索不可（0666）のディレクトリを、設定済みのパスと既定パスのそれぞれで差し替えるテストもある。この 2 件は、`W_OK` だけで判定する以前の helper では失敗する。
    3. ice-server の Chrome E2E: `ensure-browser.js` が `WERIFT_PLAYWRIGHT_PACKAGE_DIR` に自分のディレクトリを渡し、共有の installer（`scripts/install-playwright-browsers.js`）は自分のパッケージの Chromium だけを入れる。入れる先は `run-ci.js` が起動に使うディレクトリと同じにした。書き込めない `PLAYWRIGHT_BROWSERS_PATH` が指定されていた場合は、ハーネスのキャッシュに差し替える（`browsers-path.js`）。環境変数を指定しない `npm run install:browsers` の挙動は変わらない。

### 4.5 後続プランの Markdown（`docs/design/sans-io-followup-plan.md`）

このチケットの成果物として新しく作る。後続チケットを起票するときの元資料になり、このチケットの検証結果の記録先も兼ねる。PR を作らないので、PR 本文の代わりにここへ残す。

ルート `AGENTS.md` の Sans-I/O の項目から、このファイルへ 1 行で参照する（詳細は `AGENTS.md` に書かない）。

構成:

1. **目的と前提**
   - Sans-I/O / scriptc ライブラリビルド可能の定義は、2 章の要約と、ルート `AGENTS.md` への参照にする。
   - **マーカー付きファイルの一覧は書かない。** マーカーそのものが正（SSOT）で、`npm run sans-io:check` で列挙できることを書く。このリポジトリは、表をドキュメントに持たず実装とテストを SSOT にする方針を採っている（コミット `290f19854`）。
2. **第 1 段階の実施結果**（このチケットの実装後に書く）
   - 検証した revision、Node.js のバージョン、`scriptc` のバージョン
   - マーカーを付けたファイル数（パッケージ別の件数のみ）
   - 3.3 の候補から検査で除外したファイルとその理由
   - `sans-io:check` / `test:sans-io` / `sans-io:scriptc` の結果の要約（coverage の失敗 0、`--lib` smoke で生成した `.lib.a` のパッケージ一覧）
3. **後続 A〜E**（3.4 を展開する）。各後続について次を書く。
   - 目的
   - 対象ファイル。A は、その時点で barrel 由来の blocker だけで失敗しているファイルを、検査で再取得した一覧にする。
   - 作業手順
   - 前提となる後続（A が B〜E の前提）
   - 公開 API への影響と互換の保ち方
   - 検証コマンド。少なくとも `npm run sans-io:check`、`npm run sans-io:scriptc`、変更したパッケージの `npm test`。protocol や公開 API に触れる後続では `npm run type` / `npm run test:small` と、必要に応じて `npm run e2e` / `npm run wpt`。
   - 完了条件（対象ファイルにマーカーが付き、上の検証が通る）
4. **推奨する実施順と依存関係**。A → B / C / E → D。D は A〜C の後に要否を判断する。
   - A は決定 4 の 2 barrel 方式で書く。手順は「random の分離 → 構成員の型付け → Sans-I/O barrel の追加 → specifier の書き換え → マーカーの付与」の順にする。rtp の Sans-I/O barrel（`imports/rtp.ts` の対になるもの）を追加する時期も書く。
5. **見直し条件**。決定 2 の「scriptc が 1.0 になったとき、またはマーカー付きファイルが大きく増えたときに、Node 24 の CI job を検討する」と、決定 1 の「scriptc の `--lib` が `createCipheriv` を扱えるようになったら、後続 D の方式を再検討する」。

書式は既存の `docs/design/*.md` に合わせる（日本語、見出しと表）。

## 5. 制約と注意点

- **scriptc は experimental（0.4.x）。** 診断コードと対応範囲はバージョンで変わる。バージョンを固定し、`AGENTS.md` には「固定バージョンで検証する」とだけ書く（細かい対応表は書かない）。
- **coverage が通ることと Sans-I/O であることは別の条件。** scriptc は `crypto` / timer / `events` などの Node API も一部 lower できるので、coverage が通っても I/O を持つことがある（`dtxCallback.ts` の例）。closure 判定と禁止 API 検査は必ず併用する。
- **ファイル単体の coverage は export の本体を取りこぼすことがある**（`dtls/helper.ts`）。**coverage はライブラリモード固有の SC4005 も検出しない**（`createCipheriv` の例）。facade エントリ経由の `--lib` smoke を省略しない。
- **従来の barrel の再 export が最大の障害。** マーカー付きファイルは `imports/common.ts` や `common/src/index.ts` を経由してはならない。このチケットでは import の書き換えも Sans-I/O barrel の追加もしない（決定 3）。ただし静的検査は、後続 A の Sans-I/O barrel をそのまま受け入れられる規則（マーカー付き barrel は許可）で作る（決定 4）。
- **Sans-I/O barrel は全利用者を巻き込む。** barrel は使っていない構成員まで module graph に入れるので、構成員の 1 つが static-only で通らなくなると、その barrel を使う全員の `--lib` ビルドが落ちる（3.6）。barrel 自身にマーカーを付けて単体で検査し、構成員を足すときは static-only を通すことを前提にする。
- **静的検査はビルド検査の代わりにならない。** I/O・時刻・乱数・`Event`・閉包の崩れは CI の静的検査で止まる。scriptc 固有の非対応構文（`Object.entries`、spread 引数、class 継承の一部など）は手動の `sans-io:scriptc` でしか検出できない。AGENTS.md の Validation で手動実行を義務づけて補う。
- `test:small` を `run-s` の連結に変えるので、`npm run test:small` の失敗出力の先頭に静的検査の結果が出る。workspace のテストより先に実行し、短時間で失敗させる。
- 既存のファイル先頭コメント（`/*!` ライセンス、RFC 番号、パケット図）は消さず、マーカーをその上に 1 行足すだけにする。
- 公開 API（`random16` の export 元など）、`build`、型生成（`type:public`）に影響する変更は第 1 段階では行わない。
- 検証で使う一時 worktree は `git worktree add --detach` で作り、終わったら削除する（root `AGENTS.md` Do 7）。scriptc の出力先はリポジトリの外か、gitignore したディレクトリにする。
- 長い検証の前には、revision・未コミット差分・意図を書き残す（root `AGENTS.md` Do 8）。
- 検証用エントリは `.mts` にする（SC1013）。type-check の対象に入れるなら tsconfig の `include` を確認し、`erasableSyntaxOnly` に反しない書き方にする。

## 6. 決定事項と根拠

### 決定 1: `node:crypto` の実行時 import を禁止する（`import type` は許可）

- **許可しても得るものがほとんどない。** crypto を最も使う SRTP / SRTCP（AES-CTR / GCM）と DTLS AEAD は、scriptc 0.4.11 の `--lib` で `createCipheriv` / `createDecipheriv` が SC4005 になる（3.2.1）。crypto を許可しても、条件 2（ライブラリビルド可能）を満たせない。
- **許可範囲が不安定になる。** `createHmac` / `createHash` は今は `--lib` で通るが、API ごとの許可リストを experimental な scriptc のバージョンに合わせて保守することになる。しかも coverage は SC4005 を検出しないので、境界が黙って動く。
- **規則を単純にできる。** 乱数（`randomBytes`）はもともと禁止で、同じ `crypto` module にある。「Node builtin の実行時 import は一律禁止、`import type` は可」という 1 つの規則にすれば、閉包判定だけで機械的に検出できる。
- **Sans-I/O の一般的な設計と合う。** 暗号は host が提供する能力として、interface で注入する（rustls / quinn-proto の crypto provider と同じ考え方）。Wasm やネイティブに移すときも、host 側の実装（scriptc の `callbacks`）に差し替えられる。
- **今の影響はない。** 55 候補に crypto を実行時 import するファイルはない。`dtls/cipher/suites/abstract.ts` の `import type { CipherGCMTypes } from "crypto"` は許可される。
- crypto を使う層を Sans-I/O にする作業は、後続 D（暗号 provider の注入）で扱う。
- **（2026-11-13 修正、決定 5）** 乱数 export（`randomBytes` など）の named import だけは禁止から外す。cipher / HMAC / hash の禁止は維持する。

### 決定 2: 静的検査は `test:small` に組み込む。scriptc の検査は手動にし、nightly にはしない

- 静的検査を `test:small` に入れる理由:
  - 追加の依存がない（`typescript` は既存の devDependency）。決定的で、約 0.2 秒で終わる。Node 22.18 以上で動く。
  - `test:small` は、root `AGENTS.md` が cross-package の変更で要求する検証コマンドで、`test` → `ci` 経由で CI（Node 24.x / 26.x）でも動く。エージェントのローカル検証と CI の両方で、I/O の持ち込みと閉包の崩れという主な退行を止められる。
  - `ci` だけに入れると、ローカルの通常の検証（`test:small`）で検出できない。
- scriptc の検査を CI / nightly に入れない理由:
  - 実行ごとに約 550MB のダウンロードがあり、ネットワークに依存する。npm wrapper は Node 24 以上が必要で、`devEngines`（22.18 以上）と合わない。
  - experimental（0.4.x）で、今回も 11 ファイルで scriptc 自体が crash（exit 134）した。バージョンを上げるたびに診断が変わる。CI に入れると werift と関係のない失敗が混ざる。
  - リポジトリに schedule の workflow がない。nightly の失敗は PR の作者に結びつかず、放置されやすい。
  - その代わり、マーカー付きファイルを変更したときの `sans-io:scriptc` の手動実行と PR への結果の記載を、`AGENTS.md` の Validation で義務づける。
- 見直す条件: scriptc が 1.0 になったとき、または後続 A でマーカー付きファイルが大きく増えたとき。その時点で、Node 24 の CI job（`paths` で `packages/*/src/**` と `tools/sans-io/**` に限定）の追加を検討する。

### 決定 3: 第 2 段階はこのチケットに含めず、後続チケット A〜E（3.4）にする

- **タイトルの範囲と合う。** このチケットは「ビルドでき、Sans-I/O といえる」ファイルに印を付け、性質の維持を宣言するもの。満たさないファイルを満たすように書き換えるのは、別の性質の変更になる。
- **規模とリスクが違う。** A だけでも rtp / dtls / webrtc の約 90 ファイルの import を書き換える。B は内部 API の引数を変え、C は sctp の公開 class 階層に触れる。どれも e2e / WPT（`npm run ci`、`npm run e2e`）までの検証が必要になる。一方このチケットはコメント・ツール・ドキュメントの追加だけで、`npm run type` / `npm run test:small` で検証できる。混ぜるとレビューと bisect が難しくなる。
  - （2026-12-14 追記）CI を通すために E2E ハーネスの修正（4.4）が入った。テストの実行環境だけの変更で、パッケージのコードと公開 API には影響しない。
- **第 1 段階は第 2 段階に依存しない。** 55 候補の実行時 import は閉じている（3.2.2 / 3.3 で AST により確認済み）。
- **順序として先に土台が要る。** このチケットで入る静的検査と `sans-io:scriptc` があれば、後続の各チケットは「書き換え → マーカー付与 → 検査が通る」の単位で少しずつ進められる。
- 後続は、このチケットで後続プラン（4.5）にまとめるところまでを行う。PR の作成と後続チケットの起票は対象外とする（2026-11-11 のユーザー指示）。

### 決定 4: 後続 A は 2 barrel 方式にする（従来の barrel + Sans-I/O barrel）。静的検査はこのチケットからマーカー付き barrel を許可する

2026-11-13 にユーザーから提案があり、3.6 で実測して採用した。

- **運用の差分が小さい。**
  - 今の「パッケージは `imports/common.ts`（または `common/src`）経由で common を import する」という慣習を変えずに済む。書き換えは specifier だけで、`imports/common` が `imports/commonSansIo` に、`common/src` が `common/src/sansio` になる。named import の中身は変えず、common の内部ファイル構成（どの関数がどの leaf にあるか）を利用者が知る必要もない。
  - leaf 化すると、dtls の 19 文（`binaryData`）は namespace import に変わり、パッケージから common の内部ファイルを直接参照する形が広がる。
  - 行数で見ると、36 文の書き換えはどちらの方式でもほぼ同じ（3.6）。差が出るのは import の形と、今後の運用である。
- **公開 API が変わらない。** `common/src/index.ts` は `export * from "./sansio"` で Sans-I/O barrel を取り込むので、re-export の一覧を二重に持たない。実行時 export 44 個が変更前後で一致した。
- **Sans-I/O の範囲を 1 か所で管理できる。** どの common の機能を Sans-I/O として使えるかは `common/src/sansio.ts` を見れば分かる。barrel 自身にマーカーを付けるので、閉包判定と static-only の coverage が barrel 単体で崩れを検出する。
- **欠点と対策:** barrel は使っていない構成員まで module graph に入れるので、構成員の 1 つが lib ビルドできないと全利用者が落ちる（3.6 の static-only で 43 ファイルすべてが `crc` / `binary` / `binaryData` で落ちた）。そこで次のようにする。
  - A では、barrel を追加する前に構成員を static-only で通るように型付けする。
  - AGENTS.md に「Sans-I/O barrel に足すモジュールは単体で static-only を通す」と明記する。
  - leaf import を禁止はしない。閉包判定はマーカー付きであれば leaf / barrel を区別しない。barrel を入れたくない特殊な場合は leaf を使える。
- **このチケットでの扱い:**
  - Sans-I/O barrel の追加と import の書き換えは、引き続き後続 A で行う（決定 3）。
  - 静的検査の規則は、最初から「マーカー付き barrel は許可、ただし re-export のみで、re-export 先もマーカー付き」にしておく（4.2）。こうすると、A で検査ツールを直す必要がない。
  - ルート `AGENTS.md` の Sans-I/O 規約にも、2 種類の barrel の使い分けを書いておく（4.3）。
- **他パッケージへの適用:** `imports/rtp.ts`（dtls / webrtc から rtp を使う barrel）にも同じ方式を使える。ただし、rtp の codec / RTCP などがマーカー付きになってからにする。`rtp/src/index.ts` は公開 entry で、`import "buffer"` の副作用を持つ（`packages/rtp/AGENTS.md` で削除禁止）。そのため rtp の Sans-I/O barrel は、公開 entry とは別の内部ファイル（例: `rtp/src/sansio.ts`）にし、package の `exports` には出さない。

### 決定 5: マーカーの条件を固定版 scriptc の `--lib` ビルドに一本化し、時刻・乱数はその判定に任せる（2026-11-13 追加要件）

- **指示**: 「werift:sans-io の条件を固定版 scriptc の `--lib` でビルドできることで明確化しなおし、時刻・乱数については scriptc の `--lib` でビルドできることを確認できれば werift:sans-io のマーカを付ける」（ユーザー、2026-11-13）。
- **実測（scriptc 0.4.11）**: `/tmp` の probe で、`Date.now()`、`new Date().getTime()`、`Math.random()`、`performance.now()`、`import { randomBytes } from "crypto"` は、`coverage --tier static-only` で error 0、`build --lib` で `.lib.a` を生成できた。一方、`webrtc/src/media/stats.ts` の `performance.timeOrigin` は SC2020（lowering なし）で `--lib` に失敗した。時刻・乱数でも API によって可否が分かれるので、静的検査の禁止リストではなく、ビルドで判定する。
- **静的検査の役割**: `sans-io:check` は、I/O・timer・`async`・`Event`・ログ・動的コード・閉包を CI で速く弾くためのガードとして残す。時刻・乱数の規則（`Date` / `Math` の許可形、`performance`、Web `crypto`）は削除した。これで、前回のレビューで指摘された `Date()` と `const { random } = Math` の検出漏れは、静的検査の対象ではなくなった（`--lib` ビルドで判定する）。
- **timer を残す理由**: timer は時刻の読み取りではなく、非同期の callback 実行である。`--lib` は async-free の module graph を要求し、Sans-I/O の「呼び出し側が実行を駆動する」性質にも反する。
- **再判定の結果**（詳細は後続プラン 2 章）:
  - 新しい規則で新たに静的検査を通る未マーカーのファイルは 4 件（`common/src/binary.ts`、`rtp/src/extra/processor/{dtx,dtxCallback}.ts`、`webrtc/src/media/stats.ts`）。どれも時刻・乱数以外の blocker（または `performance.timeOrigin`）で `--lib` の条件を満たさないため、マーカーは付けていない。`binary.ts` の `random16` / `random32`（`randomBytes`）自体は `--lib` でビルドできた。
  - `webrtc/src/media/sender/senderReportHistory.ts`（時刻を引数で受け取る純粋なロジック。チケットの調査後に develop の merge で入った）は、静的検査・coverage・facade 経由の `--lib` を通ったため、マーカーを付けた。マーカー付きは 48 件になった。
- **後続への影響**: 後続 A の「`random16` / `random32` の `common/src/random.ts` への分離」は不要になった。後続 B は log の注入が中心になり、時刻・乱数は `--lib` で落ちる API だけを注入する。

## 7. 完了条件

完了条件は、**実装（4.1〜4.4）と後続プランの Markdown（4.5）の作成**。PR の作成と後続チケットの起票は含めない。

### 実装

- [ ] 4.1 の書式のマーカーが、3.3 の 55 候補（検査で最終確認したもの）の 1 行目にあり、既存のヘッダコメントを壊していない。検査で除外したファイルがあれば、理由を後続プランの「第 1 段階の実施結果」に書いている。
- [ ] `npm run sans-io:check` が通る（Node 22.18 以上）。対象は全マーカー付きファイルの閉包判定と禁止 API 検査。
- [ ] `npm run test:sans-io` が通る。4.2 の正常系・異常系（未マーカーファイルの実行時 import、マーカーのない barrel、マーカー付き barrel の許可と制約、`node:crypto`、`setTimeout` / `async`（2026-11-13 から `Date.now()` は正常系）、2 行目のマーカー）がテストされ、テストは Arrange / Act / Assert で書かれ、共通の Arrange は `testUtil.mjs` にまとまっている。
- [ ] `test:small` が `sans-io:check` → `test:sans-io` → workspace テストの順で実行され、`npm run test:small` が通る。
- [ ] `npm run sans-io:scriptc` を Node 24 以上で実行すると、`scriptc@0.4.11` で次がすべて成功する。結果の要約は後続プランの「第 1 段階の実施結果」に書く。
  - 全マーカー付きファイルの `--tier static-only` coverage（reached / unreached とも blocker 0、crash なし）
  - 各パッケージの facade の網羅確認
  - `scriptc build --lib` smoke（`.lib.a` の生成）
- [ ] Node 24 未満で `sans-io:scriptc` を実行すると、理由を表示して exit 1 になる。
- [ ] ルート `AGENTS.md` に次の追記がある:
  - Sans-I/O の宣言（維持の義務、`node:crypto` を含む Node builtin の実行時 import の禁止、注入の方針、マーカーの付け外しのルール）
  - `Event` 規約の例外
  - Commands への `sans-io:check` / `sans-io:scriptc` の追加
  - Validation（マーカー付きファイルを変更したら `sans-io:scriptc` を手動で実行し、PR に記載する）

  - 後続プラン `docs/design/sans-io-followup-plan.md` への 1 行の参照

  既存のパッケージ `AGENTS.md`（rtp / webrtc / ice-server）にはルートへの参照がある。
- [ ] `npm run format` の後もマーカーが 1 行目に残っている。
- [ ] `npm run type` が通る。`npm run doc` の生成物にマーカー由来の差分がない。

### 追加要件（2026-11-13、決定 5）

- [ ] ルート `AGENTS.md` の Sans-I/O の項目（develop で項目が増え、現在は Do 14）で、マーカーの条件を「固定版 scriptc の `--lib` でビルドできること（`npm run sans-io:scriptc`）」と定義し、時刻・乱数はこのビルドだけで判定すると書いている。
- [ ] `sans-io:check` が時刻・乱数（`Date`、`Math.random`、`performance`、Web `crypto`、`crypto` / `node:crypto` の乱数 export の named import）を違反にしない。timer、乱数以外の `crypto`、ほかの I/O は従来どおり違反にする。`test:sans-io` にその正常系・異常系がある。
- [ ] 時刻・乱数を使う未マーカーのファイルを再判定し、`--lib` の条件を満たすものにマーカーを付け、facade から呼んでいる。満たさないものは理由を後続プランに書いている。
- [ ] `npm run sans-io:check`、`npm run test:sans-io`、`npm run sans-io:scriptc`（Node 24 以上）、`npm run type` が通る。

### 後続プラン

- [ ] `docs/design/sans-io-followup-plan.md` があり、4.5 の構成（目的と前提、第 1 段階の実施結果、後続 A〜E、実施順と依存関係、見直し条件）をすべて含む。
- [ ] 「第 1 段階の実施結果」に、実装後の実測値が書かれている。対象は、検証した revision / Node.js / scriptc のバージョン、パッケージ別のマーカー数、除外したファイルと理由、各検査の結果。
- [ ] 後続 A〜E のそれぞれに、目的、対象ファイル、作業手順、前提となる後続、公開 API への影響、検証コマンド、完了条件が書かれている。A の対象ファイルは、実装後の検査で再取得した一覧になっている。
- [ ] マーカー付きファイルの一覧を、プランに重複して書いていない（マーカーが SSOT）。
