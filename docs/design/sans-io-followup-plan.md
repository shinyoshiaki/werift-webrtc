# Sans-I/O モジュールの後続プラン

`// werift:sans-io` マーカー（ファイル 1 行目）の付いたモジュール、つまり scriptc のライブラリモード（`--lib`）でビルドできるモジュールを増やすための計画である。後続チケットはこの文書を元に起票する。

この文書は次の 4 点に絞る。

- 規約と検査
- これまでに決めたこと
- scriptc 0.6.0 で通る書き方
- 現状と今後の計画

各段階の作業経過と検証記録は、各チケット（`docs/tickets/`）とこの文書の git 履歴にある。

---

## 1. 定義と検査

規約の本文はルート `AGENTS.md` の Do 14（Sans-I/O modules）にあり、ここには要約を置く。

マーカーの条件は、固定版の scriptc（`tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION`、現在 0.6.0）の `--lib` でビルドできることである。合否は `npm run sans-io:scriptc` で決まる。静的検査（`sans-io:check`）は、CI で速く回すための前段のガードにあたる。

| 条件 | 内容 | 判定する検査 |
| --- | --- | --- |
| scriptc `--lib` でビルドできる（マーカーの条件） | `scriptc coverage --tier static-only --fail-on blockers` で reached / unreached / deferred のどこにも error がない。かつ、パッケージの facade（`tools/sans-io/scriptc/<pkg>.entry.mts`）経由の `scriptc build --lib` で `.lib.a` を生成できる | `npm run sans-io:scriptc`（ローカル + CI の `sans-io-scriptc.yml`） |
| 時刻・乱数・HMAC・hash | 次は静的検査では禁止せず、`--lib` でビルドできればよい（3.1）。<br>・`Date`、`Math.random()`、`performance`、Web `crypto`<br>・`crypto` / `node:crypto` の乱数の export（`randomBytes` / `randomInt` / `randomUUID` / `randomFillSync` / `getRandomValues`）の named import<br>・HMAC・hash の export（`createHmac` / `createHash` / `timingSafeEqual`）の named import | `npm run sans-io:scriptc` のみ |
| それ以外の I/O | ファイル自身と、それが**実行時に** import するすべてのファイルが、次の実行時 import を持たない。`import type` は対象外で、`Buffer` は許可する。<br>・I/O（socket / file / `process` / `fetch`）、timer、`async` / `Promise`<br>・カスタム `Event`、`common/src/log.ts` / `console`<br>・動的コード<br>・上の named import 以外の Node builtin（cipher・署名・鍵の API、`crypto` の namespace / default import と re-export を含む）<br>・npm パッケージ | `npm run sans-io:check`（CI）。`sans-io:scriptc` も最初にこれを実行する |

- **注入**: I/O・送信・暗号（cipher・署名・鍵交換）・ログは、引数・戻り値・`import type` した interface で、呼び出し側から注入する。時刻・乱数・HMAC・hash は、`--lib` で落ちる場合だけ注入する。
- **barrel の 2 種類**: 従来の full barrel（`common/src/index.ts`、`imports/common.ts` など。マーカーなし）と、Sans-I/O barrel がある。
  - Sans-I/O barrel はマーカー付きで、マーカー付きのモジュールの re-export だけを持つ（`common/src/sansio.ts`、`rtp/src/sansio.ts`、`imports/commonSansIo.ts`、`webrtc/src/imports/rtpSansIo.ts`）。
- **coverage と `--lib` の関係**: static-only coverage の error が 0 でも、`--lib` のビルドが通るとは限らない（4 章の SC4005）。マーカーの可否は facade 経由の `--lib` で決める。
- **一覧の正**: マーカー付きファイルの一覧はこの文書に書かない。マーカーそのものが正であり、`node tools/sans-io/check.mjs --list` で列挙できる。

| コマンド | 内容 | 実行される場面 |
| --- | --- | --- |
| `npm run sans-io:check` | マーカーの位置、実行時 import の閉包、禁止 API の静的検査（`tools/sans-io/check.mjs`、Node 22.18+） | `test:small`（ローカル + CI） |
| `npm run test:sans-io` | 静的検査のテスト（例示 + property） | `test:small`（ローカル + CI） |
| `npm run sans-io:scriptc` | 次の 4 段を順に行う。<br>1. 静的検査<br>2. facade の網羅（実行時 export を持つマーカー付きファイルを facade がすべて import しているか）<br>3. 全マーカー付きファイルと facade の static-only coverage<br>4. パッケージごとの `--lib` ビルド | ローカル（Node 24+。初回は約 550 MB のダウンロード）と、CI の `.github/workflows/sans-io-scriptc.yml`（`packages/*/src/**`・`packages/*/package.json`・`packages/*/tsconfig*.json`・`tools/sans-io/**`・`package-lock.json`・ワークフロー自身が変わった PR と push。必須の check ではない） |
| `npm run sans-io:inventory` | 未マーカーのファイルの棚卸し（2.3）。区分 A〜D の件数とファイル、根ごとの経由件数を出す。`--coverage` で区分 A・B の static-only coverage の診断を足す（Node 24+）。`--json`、`--top <n>` | 手動（計画の着手時） |

## 2. 経緯と現状

### 2.1 これまでの段階

| 段階 | チケット | マーカー付き | 主な内容 |
| --- | --- | --- | --- |
| 第 1 段階 | — | 48 件 | 静的検査と scriptc 検査の導入。マーカーの条件を `--lib` に一本化 |
| 第 2 段階 | 597ba26a | 109 件（+61） | ・common の Sans-I/O barrel と各パッケージの `imports/commonSansIo.ts`<br>・`Object.assign` のコンストラクタなどの局所修正<br>・非 Sans-I/O 部分の分離（`objectSummary.ts`、`overconstrainedError.ts`、`credentialMessage.ts`、`passwordAlgorithm.ts`） |
| 第 3 段階 | 1e39f8ec | 187 件（+78） | 波 0〜3:<br>・scriptc を 0.4.11 から 0.6.0 に更新し、`binaryData.encode` を generic 化<br>・`rtp.ts`・codec・RTCP の局所修正<br>・ログの callback 注入と rtp の Sans-I/O barrel<br>・`node:net` の `isIPv4` / `isIPv6` を純粋な関数（`common/src/ip.ts`）に置き換え |
| 第 4 段階 | 16ff4d16 | 215 件（+28） | 波 4a: HMAC・hash を `--lib` で判定する規則に変更。STUN / TURN と DTLS 1.3 の鍵導出・cookie（+17）<br>波 4b の一部: SRTP の AES の注入と DTLS 1.2 の PRF（+11） |
| 第 5 段階 | f0066af1 | 218 件（+3） | T1: `sans-io:scriptc` の CI job（`sans-io-scriptc.yml`）<br>T2: 棚卸しスクリプト（`npm run sans-io:inventory`）<br>計画 1: ice `candidate.ts`・`internal/checkMessages.ts`、dtls `engine/v1_3/types.ts`（`log` をマーカーなしの `engine/v1_3/log.ts` に移した） |

公開 API に影響した変更は、すべて `changelog.md` に書いた。挙動とパケット形式は変えていない。変更の中身は次のとおり。

- `FifoQueue` の引数を配列にした。
- `props` を受けるコンストラクタが、宣言済みのフィールドだけをコピーするようにした。
- `binaryData.encode` に型引数を足した。
- `packetize` に optional の第 3 引数を足した。
- ログを optional の callback にした。
- `isIPv4` / `isIPv6` を足した。
- SRTP の context に AES の実装を引数で渡すようにした。

### 2.2 現状の件数（2026-12-19、第 5 段階の後、`npm run sans-io:inventory`）

`packages/*/src` には 468 件のファイルがある。マーカー付きは 218 件で、パッケージ別には common 10、dtls 61、ice 21、ice-server 10、rtp 76、sctp 3、webrtc 37 になる。未マーカーは 250 件あり、テスト専用の `pbt` 6 件を除いた製品コードは 244 件である。

製品コード 244 件を、2.3 の方法で次の 4 区分に分けた。第 5 段階の前（`6e8337bf6`）は、製品コード 246 件、A 20、B 10、C 65、D 145 だった。

| 区分 | 件数 | 内容 | 行き先 |
| --- | --- | --- | --- |
| A: 静的検査の閉包が閉じている（scriptc だけが障害） | 20 | 5.1 の表 | 計画 2（波 5） |
| B: 自身に違反がなく、full barrel から `Event` / `debug` を取るためだけに閉じない | 8（と full barrel 6 件） | 5.2 の表。full barrel は `common/src/index.ts` と、dtls / ice / rtp / sctp / webrtc の `imports/common.ts` | 計画 3 |
| C: 自身に違反がなく、別の未マーカーのファイルを経由して閉じない | 65 | webrtc の `utils.ts`（直接の依存元 8 件）・`sdp.ts`（6 件）・`media/codecCompatibility.ts`（6 件）などを経由するもの | 計画 3 |
| D: 自身に違反がある | 145 | 次の表 | 計画 4・5 |

区分 D の違反の種類を、件数（ファイル数、重複あり）の多い順に並べる。

| 違反 | 件数 |
| --- | --- |
| `async` / `Promise` | 96 |
| timer（`setTimeout` など） | 26 |
| `AbortController` | 17 |
| 暗号（cipher・署名・鍵） | 13 |
| socket・file・OS の builtin | `dgram` 9、`net` 7、`fs/promises` 5、`os` 5、`tls` 3 など |

閉じない原因の「根」（それ自身に違反があり、ほかのファイルが実行時に経由するファイル）を、経由する未マーカーの製品コードのファイル数で数えると、次のとおりになる。件数は根そのものを含む。

| 根 | 経由する件数（244 件中、根を含む） |
| --- | --- |
| `common/src/{event,log,network,promise,transport}.ts`（full barrel が re-export する） | 174〜175 |
| rtp の `srtp/cipher/nodeAes.ts` | 102 |
| rtp の `helper.ts` と `rtp/mediaClock.ts`（timer） | 100 |
| `rtp/src/index.ts`（`import "buffer"`） | 99 |
| dtls の `cipher/ec.ts` などの暗号 | 76〜83 |

dtls の暗号を経由するファイルの多くは、DTLS の flight や engine である。これらは自身も `async` を持つので、暗号を外しても閉じない。

### 2.3 棚卸しの方法

件数は develop の変更で動くので、計画に着手するときに `npm run sans-io:inventory` で取り直す（`tools/sans-io/inventory.mjs`。`check.mjs` の export だけを使う）。

1. 準備:
   1. `packages/*/src` を一時ディレクトリに複製する。
   2. 複製の未マーカーの全ファイルにマーカーを付ける。
   3. `checkSansIo({ rootDir })`（`tools/sans-io/check.mjs`）を実行する。
2. 区分の判定（`packages/pbt` は製品コードから除く）:
   - 「`runtime import of non-Sans-I/O module`」で始まらない違反を持つファイルが、区分 D（根の候補）になる。この文言への依存は `inventory.test.mjs` で固定している。
   - full barrel（`common/src/index.ts`、`*/src/imports/common.ts`）は、A〜C とは別に数える。
   - 各未マーカーのファイルの `runtimeClosure` に D のファイルがなければ、区分 A になる。
   - 閉包の D のファイルが `common/src/{event,log,network,promise,transport}.ts` だけなら区分 B、それ以外は区分 C になる。
   - 根ごとの件数は、閉包にその根を含む未マーカーの製品コードのファイル数で、根そのものを含む。
3. `--coverage`（Node 24+）を付けると、A・B の各ファイル（複製ではなくリポジトリのファイル）に `npx --yes scriptc@<SCRIPTC_VERSION> coverage --tier static-only --fail-on blockers --print diagnostics <file>` を当て、error の診断を `code [scope] file:line: message` で出す。

## 3. 決めたこと

### 3.1 HMAC・hash・`timingSafeEqual` は `--lib` で判定する（2026-12-19、ユーザーが承認）

マーカー付きのファイルは、`crypto` / `node:crypto` から次の named import を実行時に持てる。可否は facade 経由の `--lib` で決まる。

- 乱数の export
- `createHmac`、`createHash`、`timingSafeEqual`

次は引き続き静的検査で禁止する。

- cipher（`createCipheriv` / `createDecipheriv`）
- 署名・検証（`sign`、`createSign`、`createVerify`）
- 鍵（`createPrivateKey`、`createPublicKey`、`generateKeyPair*`、`createECDH`、`diffieHellman`）
- `X509Certificate`、`hkdfSync`、`pbkdf2*`
- 許可名と禁止名を混ぜた import、namespace / default import、re-export

実装は `check.mjs` の `LIB_JUDGED_CRYPTO_EXPORTS` と `isLibJudgedCryptoImport` で、例示テストと property テスト（C1）がある。

理由は 2 つある。

- HMAC と hash は I/O・時刻・状態を持たない計算で、0.6.0 の `--lib` で通ることを実測した。
- provider での注入には大きな公開 API の変更が要る。
  - `Message` の公開メソッド（`addMessageIntegrity` など）は内部で HMAC を使う。
  - そのため、既定の provider（`node:crypto` を import する）をマーカー付きのファイルに置けない。
  - provider を module 状態で差し替える方法も、`AGENTS.md` で禁止されている。

### 3.2 cipher・署名・鍵交換は interface で注入する

scriptc 0.6.0 の `--lib` は `createCipheriv` / `createDecipheriv` を SC4005 で拒否する。そこで、必要な操作を interface にまとめ、マーカー付きのファイルでは `import type` で受け取る。`node:crypto` を使う実装はマーカーなしのファイルに置き、公開クラスがそれを既定値として渡す。公開クラスのコンストラクタの引数は変えない。

この方式は SRTP に適用した。

- `rtp/src/srtp/cipher/provider.ts` の `SrtpAesProvider` は、次の 4 操作を持つ。
  - `ecbEncryptBlock`
  - `ctr`
  - `gcmSeal`
  - `gcmOpen`（認証に失敗したら `undefined` を返す）
- `node:crypto` による実装は `cipher/nodeAes.ts` の `nodeSrtpAes` である。
- `SrtpSession` / `SrtcpSession` が `start` の中でこれを渡す。
- `Context` / `SrtpContext` / `SrtcpContext` と `CipherAesCtr` / `CipherAesGcm` は、provider を必須の引数で受け取る。これらはパッケージの実行時 export ではない。
- HMAC-SHA1 は 3.1 の規則で、マーカー付きのファイルにそのまま置く。

DTLS 1.2 の PRF については、ECDH を使う `prfPreMasterSecret` を `dtls/src/cipher/preMasterSecret.ts`（マーカーなし）に分けた。これで `cipher/prf.ts` と `cipher/utils.ts` にマーカーを付けられた。

facade は provider に facade 内の鍵付き XOR（AES ではない）を渡して、SRTP の往復を `--lib` でビルドする。ネイティブの host は、本物の AES を同じ interface で渡す。

### 3.3 ログは optional の callback で渡す

マーカー付きのファイルは `debug` を import しない。ログを出す関数は、optional の callback を引数や options で受け取る。werift 内部の呼び出し側（マーカーなし）は、従来と同じ namespace の `debug` を渡す。そのため `DEBUG=werift*` の出力は変わらない。

## 4. scriptc 0.6.0 で通る書き方

ここでいう「通る」は、`--lib` と static-only coverage の両方でエラーにならないことを指す。

### 4.1 型

| 書き方 | 結果 | 対応 |
| --- | --- | --- |
| `Iterable<T>` を `for...of` / `Array.from` / `[Symbol.iterator]()` で走査する | `--lib` で SC4005 | 引数を `readonly T[]` にする |
| generator、`array.entries()` / `keys()` / `[...Array(n).keys()]` | SC4005 / SC2009 | index の `for` にするか、`next()` を持つ iterator object を返す |
| `new Array(n)`（要素型なし）、`any[]` | SC2009 | `new Array<number>(n)`、型付き配列、要素型の付いた配列 |
| `any` 型・`{}` 型・`Record<…>` 型・callback の union 型の class field、`msgType = X as any` | SC1090 | 名前付きの interface か具体的な型を付ける |
| `Partial<…>` の値（プロパティの読み取り、引数） | SC1090 / SC2009 / SC2001 | 元の型（`RTCRtpCodec` など）や明示した型で受ける |
| generic class の型引数に `undefined` を明示する | SC1090 | 使わない型引数は `unknown` にする |
| 関数を持つ object（`binaryData` の `DataType`）を、再帰的な union や `unknown` の変数で受ける | coverage は通るが `--lib` で SC4005 | generic の型引数（`<S extends TypeOrSchema>`）で受ける |
| `import type` しただけのクラスを、引数・field・Map の値の型に使う | SC2001 / SC2009 | 構造的な型にするか、実行時に import する。値を `as` で cast するだけなら通る（`internal/checkMessages.ts` の `isRoleConflict`） |
| I/O を持つクラス型（`DtlsContext`、`Message`、`RTCRtpReceiver`、`RTCRtpTransceiver`、`RTCRtpCodecParameters`、SDP の `GroupDescription` など）を、引数や field に持つ | SC2009 / SC2001 | 必要な値だけを受け取る形にするか、構造的な interface / generics で受ける |

### 4.2 クラス

| 書き方 | 結果 | 対応 |
| --- | --- | --- |
| `Object.assign(this, props)`、`Object.assign(a, b)`、object spread（`{ ...state }`） | SC2020、`--lib` で SC4005 | フィールドを明示的にコピーする。`props` は `Object.keys(props)` で own enumerable なキーだけを判定し、旧来の意味を保つ |
| `Object.entries` | SC2020 | 明示的なフィールドで組み立てる |
| 基底と異なる override のシグネチャ | SC1090 | 引数の型を基底に揃える（codec の `packetize` は optional の第 3 引数） |
| `extends DOMException` / `Map`、program 外のクラスの継承、mixin（computed `extends`、交差型） | SC1090 / SC2008 | 継承をやめて合成にする |
| 継承したフィールドを初期値なしで再宣言する。派生が再宣言する static をクラス値経由で読む | SC1090 | 基底に寄せるか、合成にする |
| `return super.method()`（戻り値が基底の型になる） | SC1090 | `super.method(); return this;` |
| 抽象メソッドを基底クラスから呼ぶ | SC9001（内部エラー「no concrete override」） | 基底では呼ばず、処理を派生クラスに置く |
| メソッドの本体が `return [] as any` の stub | SC2003 | 基底から外し、型を具象クラスの union にする |
| コンストラクタの先頭で代入しない field の `field!:` | SC1090 | コンストラクタの先頭で代入するか、`undefined` を型に含める |
| static メソッドの中の `this` | SC1090 | クラス名で参照する |

### 4.3 呼び出しと値

| 書き方 | 結果 | 対応 |
| --- | --- | --- |
| 関数を値に持つ class field を直接呼ぶ（`this.clock()`） | `--lib` で SC4005（coverage は通る） | optional の field にして `this.clock?.()` で呼ぶ |
| `Buffer.equals` | SC2020 | `Buffer.compare(a, b) !== 0` |
| `Number.parseInt(n as any)` | SC2012 | `String(n)` を経由する |
| 値が `(number \| bigint)[]` の `createBufferWriter` で、bigint を渡す呼び出し元がある | `--lib` で SC4005 | `Buffer` に直接書く |
| `RtpHeader` のインスタンスを、同じクラスの別のメソッドや、union 型の receiver（`CipherAesCtr \| CipherAesGcm`）のメソッドに渡す | facade がほかの RTP / RTCP の処理にも届くときだけ `--lib` で SC4005 | 必要な数値（SSRC・sequence number）を渡すか、`instanceof` で 1 つのクラスに絞ってから呼ぶ |
| facade の export が、配列の添字や分岐で `Buffer` を返す | SC4003（戻り値が union になり `bytes` に変換できない） | 分岐ごとに直接 `return` する |

### 4.4 Node.js の API

- **通る**: `Date.now()`、`new Date().getTime()`、`Math.random()`、`performance.now()`、`performance.timeOrigin`、乱数の export、`createHmac`、`createHash`、`timingSafeEqual`。
- **通らない**: `createCipheriv` / `createDecipheriv` は SC4005。署名・鍵交換の API は、静的検査で禁止しているので測っていない。

### 4.5 位置のない SC4005 の絞り込み方

`library mode requires an async_free module graph, and this graph reaches calls into Node.js` は、facade の 1 行目にしか位置が出ない。また、facade のほかの export との組み合わせで出たり消えたりする。次の順で原因の箇所まで絞る。

1. facade の profile の `exports` を部分集合にして `scriptc build --lib --profile` を実行し、2 分探索で、落ちる export の最小の組を見つける。
2. その組で、関係するクラスのメソッドの本体を 1 つずつ `throw` に置き換え、どのメソッドが原因かを特定する。
3. 特定したメソッドの中で、文を 1 つずつ外す。

1 回のビルドは 5〜50 秒で終わる。facade の profile は `scriptc.mjs` が `<pkg>.exports.json` から作るので、同じ形の profile を一時ディレクトリに置いて試す。

## 5. 残りのファイル

### 5.1 scriptc だけが障害のもの（区分 A、20 件）

診断は static-only coverage（0.6.0）の結果で、行は現在のファイルの行である。

| ファイル | 主な診断 | 直し方 |
| --- | --- | --- |
| dtls `alert.ts`、`record/builder.ts` | SC2009 reached（引数 `DtlsContext` の `transport.onError` が `(e: any) => void`） | 必要な値だけを受け取る interface にする（`record/receive.ts` と同じ根） |
| dtls `objectSummary.ts` | SC2020（`Object.entries`） | 明示的な集計に分けるか、非 Sans-I/O のままにする |
| ice `exceptions.ts`、`candidateError.ts` | SC2009（`import type` した `Message` を型にした field `response?: Message`）、SC1090（`TransactionError` を継承するクラス、`instanceof` の対象） | field を構造的な型にし、継承を合成にする |
| rtp `extra/processor/{interface,dtxCallback,jitterBufferCallback,ntpTimeCallback}.ts` | SC1090（`((o) => void) \| undefined` 型の field）、SC2008（mixin の交差型） | mixin をやめ、callback を持つ合成にする |
| rtp `transport.ts` | SC2009 / SC2001（`rinfo: Partial<…>`） | 明示した型で受ける |
| sctp `chunk.ts` | SC1090（継承したフィールドの再宣言、`BaseInitChunk` / `BaseParamsChunk` の継承、クラス値経由の static `type`） | 公開のクラス階層なので、影響を見て個別にチケットにする |
| webrtc `media/stats.ts`、`media/receiver/statistics.ts` | SC1090（`Map` の継承とクラス値による生成）、SC2009（field の `RtpHeader`） | `Map` を field に持つ形にし、`RtpHeader` は実行時に import する |
| webrtc `media/routing/{pendingRoutes,routeTable,unknownSsrc}.ts` | SC2009 / SC1090（`RTCRtpReceiver` / `RTCRtpTransceiver` / `RTCRtpCodecParameters` を要素や引数に持つ。分割代入の束縛） | routing が使う値（SSRC・RID・payload type・codec の判定）だけを持つ interface で受ける |
| webrtc `negotiation/{offerMunging,transceiverPairing}.ts` | SC2009 / SC2001（`RTCRtpTransceiver`、`RTCRtpCodecParameters`、SDP の `GroupDescription`） | 同上。SDP 側の型は構造的な型にする |
| webrtc `overconstrainedError.ts`、`polyfill/selectSettings.ts` | `DOMException` の継承、ブラウザー API の表面 | 対象外 |

### 5.2 full barrel だけが原因のもの（区分 B、8 件）

| ファイル | full barrel から取っているもの | 直し方 |
| --- | --- | --- |
| dtls `record/receive.ts` | `debug` | ログを callback で渡す（3.3）。あわせて 5.1 の `DtlsContext` を直す |
| dtls `engine/v1_3/log.ts` | `debug` | 対象外。DTLS 1.3 の engine の `log` を持つためのマーカーなしのファイル（計画 1 で `types.ts` から移した）。使うのはマーカーなしの engine と flight だけ |
| rtp `extra/processor/rtcpCallback.ts`、`rtp/timelineRewriter.ts`、sctp `helper.ts`、webrtc `media/sender/bandwidthEstimator.ts`、`media/sender/estimators/disabledBwe.ts`、`transport/dtls-attempt.ts` | カスタム `Event` | 計算部分と通知を分ける（計画 3） |

### 5.3 暗号が根のもの（波 4b の残り、9 件と `cipher/suites/aead.ts`）

| ファイル | 根 | 直し方 |
| --- | --- | --- |
| dtls `cipher/ec.ts`、`cipher/namedCurve.ts` | `createECDH`、`generateKeyPairSync` | 鍵交換・鍵生成の provider |
| dtls `cipher/signature12.ts`、`cipher/tls13/signature.ts` | `createVerify` / `createSign` / `createPrivateKey` / `X509Certificate` / `constants` | 署名・証明書の provider |
| dtls `cipher/tls13/aead.ts`、`cipher/suites/aead.ts` | `createCipheriv` / `createDecipheriv`（DTLS 1.3 の AES-128-GCM と record number 保護の AES-ECB、DTLS 1.2 の AES-GCM / ChaCha20-Poly1305） | `SrtpAesProvider` と同じ形の provider に、ChaCha20-Poly1305 の操作を足す |
| dtls `context/certificate.ts`、`context/cipher.ts` | `sign`、`createSign` / `createPrivateKey` / `generateKeyPair` / `X509Certificate` と上の各ファイル | 上の provider を受け取る |
| rtp `extra/container/webm/{container,index}.ts` | `createCipheriv`（許可名の乱数と同じ文で import しているので、1 件の違反になる） | AES-CTR を `SrtpAesProvider` と同じ形で注入する |

dtls の provider は、flight（`async`）から使う `CipherContext` を経由して渡す必要がある。そのため、5.1 の `DtlsContext` の整理と一緒に進める。2.2 のとおり、これらを直しても、ほかに新たに閉じるファイルは `cipher/create.ts` などに限られる。

## 6. ライブラリモードのカバレッジを上げる計画

マーカー付きファイルの数は、`--lib` でビルドできるコードの範囲を表す。ただし、facade が呼んでいないコードは `--lib` で確かめていない。そのため、この計画は次の 3 つを進める。

- 検査の基盤を整える（T1〜T4）。マーカー付きファイルの `--lib` のビルドが誰にも気付かれずに壊れることと、facade の呼び出し漏れを防ぐ。
- 2.2 の区分の中で効果の大きいものから、マーカーを増やす（計画 1〜5）。
- scriptc の版を上げるときに回避策を見直す（7 章）。

### 6.1 検査の基盤（最初に行う）

| 項目 | 内容 | 理由 |
| --- | --- | --- |
| T1: `sans-io:scriptc` を CI で実行する（第 5 段階で完了） | `.github/workflows/sans-io-scriptc.yml` に Node 24 の job を置いた。`paths` で `packages/*/src/**`・`packages/*/package.json`・`packages/*/tsconfig*.json`・`tools/sans-io/**`・`package-lock.json`・ワークフロー自身に限り、npx のキャッシュ（`~/.npm/_npx`）を `SCRIPTC_VERSION` を key にして保存する。`.github/workflows/actions.lock` を `gh actions-lock` で更新した。必須の check にはしていない（7 章） | 第 4 段階まで、`sans-io:scriptc` は手動でしか実行していなかった。そのため、develop の `7ec2895bd` で入った `media/codec.ts` の `Partial<…>` の読み取り（SC1090）が、webrtc の `--lib` を落としたまま取り込まれ、次のチケットで初めて見つかった |
| T2: 棚卸しのスクリプトを置く（第 5 段階で完了） | 2.3 の手順を `tools/sans-io/inventory.mjs`（`npm run sans-io:inventory`）にした。区分 A〜D、根ごとの件数、区分 A・B の coverage の診断を出す | 着手のたびに使い捨てのスクリプトを書き直している。数値を毎回同じ方法で取れるようにする |
| T3: SC4005 の絞り込みを自動化する | 4.5 の 1（profile の `exports` の 2 分探索）を `sans-io:scriptc` のオプションにする | 位置のない SC4005 の特定に、波 4b では最も時間がかかった |
| T4: facade の網羅を export 単位にする | 網羅の検査を、「ファイルを import しているか」から「マーカー付きファイルの実行時 export を facade が参照しているか」に広げる。呼べないものは理由付きの許可リストに置く。既存の 218 件の不足分は、パッケージごとに順に足す | SC4005 は、`--lib` で到達するコードでしか出ない。波 4b の 2 件（`RtpHeader` の受け渡し）は、facade に SRTP の呼び出しを足して初めて見つかった |

### 6.2 マーカーを増やす順番

| 計画 | 対象 | 方法 | 見込み | 公開 API への影響 |
| --- | --- | --- | --- | --- |
| 1: 局所修正（第 5 段階で完了） | ice `candidate.ts` / `internal/checkMessages.ts`、dtls `engine/v1_3/types.ts` | `isIPv4` を Sans-I/O barrel から取り、`candidate.ts` の `fromSdp` の `as any` を型付きのフィールドにし、`types.ts` の `log` をマーカーなしの `engine/v1_3/log.ts` に移した | 3 件（ほかに新たに閉じたファイルはなかった） | なし |
| 2: 構造の変更（旧称の波 5） | 5.1 の 18 件（対象外の 2 件を除く） | 原因ごとにまとめて直す。<br>・`DtlsContext` の 3 件（`record/receive.ts` を含む）<br>・ice の例外 2 件<br>・processor の mixin 4 件<br>・`stats` の 2 件<br>・webrtc の routing・negotiation の 5 件<br>・rtp `transport.ts`<br>・`objectSummary.ts`<br>`sctp/chunk.ts` は別チケットにする | 最大 18 件 | `sctp/chunk.ts` と processor の公開クラスに影響しうる。チケットごとに判断する |
| 3: `Event` と hub の分離 | 5.2 の `Event` を使う 6 件と、区分 C の hub（webrtc `utils.ts`、`sdp.ts`、`media/codecCompatibility.ts`） | `Event` を使うクラスは、状態と計算をマーカー付きのクラスに分け、`Event` での通知はマーカーなしの薄いクラスに残す。hub は、I/O を持たない関数をマーカー付きのファイルに移し、元のファイルから re-export して import 先を保つ | 6 件と、hub を経由する区分 C の一部。件数は T2 で hub ごとに測ってから決める | 公開クラスの `Event` の field は残す |
| 4: 暗号（波 4b の残り） | 5.3 の 10 件 | 3.2 の provider。計画 2 の `DtlsContext` の後に行う | 約 10 件 | DTLS の公開クラスの引数は変えない |
| 5: I/O 本体の状態機械化 | 区分 D の `async` / timer を持つもの（ICE の checklist、DTLS の flight・engine、SCTP の association など） | ice-server の `StunServerProtocol` / `TurnServerProtocol` と同じ形にする。入力（datagram・timer の発火・現在時刻）を受け取り、送信や次の timer を戻り値で返す状態機械を作り、I/O の側をその呼び出しに置き換える | 1 モジュールで数十件。全体の根が `async` なので、いちばん大きい | 大きい。需要が出たときに、モジュールごとに設計して起票する |

計画 1・T1・T2 は第 5 段階で終えた。T3・T4 は、すぐ着手できる。計画 2・3 は原因ごとに 1 チケットとし、計画 4・5 は需要を見て判断する。各計画では、着手時に T2 で件数を取り直し、facade 経由の `--lib` で判定し、通らないものは診断の code・位置・到達区分を 5 章に記録する。

### 6.3 次のチケットで行うこと

次のチケットは、T3・T4 をまとめて行う。どちらも公開 API を変えず、計画 2 以降で `--lib` の問題を早く見つけて絞り込むための道具になる。

#### 作業

1. **T3: SC4005 の絞り込みの自動化**
   - 4.5 の 1（facade の profile の `exports` の 2 分探索）を、`sans-io:scriptc` のオプション（例: `--bisect <pkg>`）にする。
   - `scriptc.mjs` の `runScriptc` / `mapLimit` を使う。`--lib` のビルドは 1 回 5〜50 秒なので、export の数に対して対数回で終わるようにする。
   - 出力は、落ちる export の最小の組と、そのときの診断。
2. **T4: facade の網羅を export 単位にする**
   - `checkFacade` の網羅の判定を、「ファイルを import しているか」から「マーカー付きファイルの実行時 export を、facade が参照しているか」に広げる。
   - 呼べないもの（型だけで使う定数、host が渡す interface の既定値など）は、理由付きの許可リスト（`tools/sans-io/scriptc/<pkg>.allow.json` など）に置く。
   - 既存の 218 件の不足分は、パッケージごとに順に facade に足す。足した呼び出しで `--lib` が落ちたら、4 章に記録し、T3 で絞り込む。

#### 完了条件

- T3 のオプションで、落ちる export の最小の組を出せる（一時的に `--lib` で落ちる変更を入れて確かめる）。
- `sans-io:scriptc` が export 単位の網羅を検査し、許可リストにないものの漏れで落ちる。
- `npm run sans-io:scriptc` が通り、マーカー付きファイルは 218 件から減らない。

#### 検証

- `npm run sans-io:check`、`npm run test:sans-io`、Node 24 での `npm run sans-io:scriptc`。
- CI の `sans-io-scriptc.yml` が PR 上で通ること。

## 7. 見直し条件

- **棚卸しの取り直し**: 計画に着手するとき、または develop に大きな機能が入ったときに、`npm run sans-io:inventory`（2.3）で取り直し、2.2 と 5 章を更新する。
- **scriptc の版を上げるとき**:
  - `SCRIPTC_VERSION` を変えて `sans-io:scriptc` を実行する。診断コードと対応範囲が変わるので、落ちたファイルは個別に原因を確かめる。
  - 4 章の回避策を元の書き方に戻して試し、通るものは戻す。とくに次の 2 つを試す。
    - `SrtpContext` の `instanceof` による絞り込み
    - `CipherAesGcm` の IV に渡す数値の引数
  - 位置のない SC4005 の組み合わせ依存と SC9001 は、scriptc の不具合の可能性がある。最小の再現を作り、scriptc への報告を検討する（外部への公開は事前に確認する）。
- **HMAC / hash**: 新しい版の `--lib` で落ちるようになったら、落ちたファイルのマーカーを外すのではなく、3.2 の provider で直すか、3.1 の規則を戻すかを決め直す。
- **暗号の方式**: `--lib` が `createCipheriv` / `createDecipheriv` を扱えるようになったら、host が provider を渡す方式をやめて、scriptc の中で暗号を使う方式を再検討する。cipher・署名・鍵の実行時 import を禁止する規則を続けるかも、あわせて決める。
- **scriptc を CI の必須にするか**: T1 の job（`sans-io-scriptc.yml`）は、必須でない状態で回している。初回の実行時間とキャッシュの再利用を確かめ、安定したら必須にする。必須にするときは、ワークフローの `paths` を外すか、常に起動して中で判定する形に変える（`paths` で起動しなかったワークフローの required check は pending のまま残るため）。
- **CI のキャッシュ**: npx のキャッシュの key は `SCRIPTC_VERSION` だけである。`SCRIPTC_VERSION` の書き方（`export const SCRIPTC_VERSION = "…";` の 1 行）を変えるときは、ワークフローの `sed` も直す。
