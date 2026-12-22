# Sans-I/O モジュールの後続プラン

`// werift:sans-io` マーカー（ファイル 1 行目）の付いたモジュール、つまり scriptc のライブラリモード（`--lib`）でビルドできるモジュールを増やすための計画である。後続チケットはこの文書を元に起票する。

最終目標は、`--lib` でビルドしたモジュールを、Rust・Kotlin・Swift のそれぞれが最少量の個別実装でネイティブライブラリとして使えるようにすることである（8 章）。実装の量と性能がぶつかるときは、性能を優先する（2026-12-22、ユーザーが指示）。マーカーを増やすのはそのための手段で、優先順位は 6 章で決める。

この文書は次の 5 点に絞る。

- 規約と検査
- これまでに決めたこと
- scriptc 0.6.0 で通る書き方
- 現状と今後の計画
- ネイティブライブラリにする方針（8 章）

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
| `npm run sans-io:scriptc` | 次の 4 段を順に行う。<br>1. 静的検査<br>2. facade の網羅（マーカー付きファイルの実行時 export を facade が参照しているか。呼べないものは `tools/sans-io/scriptc/<pkg>.allow.json` に理由付きで許可）<br>3. 全マーカー付きファイルと facade の static-only coverage<br>4. パッケージごとの `--lib` ビルド<br>`-- --bisect <pkg>` で、落ちる facade export の最小の組と診断を出力する | ローカル（Node 24+。初回は約 550 MB のダウンロード）と、CI の `.github/workflows/sans-io-scriptc.yml`（`packages/*/src/**`・`packages/*/package.json`・`packages/*/tsconfig*.json`・`tools/sans-io/**`・`package-lock.json`・ワークフロー自身が変わった PR と push。必須の check ではない） |
| `npm run sans-io:inventory` | 未マーカーのファイルの棚卸し（2.3）。区分 A〜D の件数とファイル、根ごとの経由件数を出す。`--coverage` で区分 A・B の static-only coverage の診断を足す（Node 24+）。`--json`、`--top <n>` | 手動（計画の着手時） |

## 2. 経緯と現状

### 2.1 これまでの段階

| 段階 | チケット | マーカー付き | 主な内容 |
| --- | --- | --- | --- |
| 第 1 段階 | — | 48 件 | 静的検査と scriptc 検査の導入。マーカーの条件を `--lib` に一本化 |
| 第 2 段階 | 597ba26a | 109 件（+61） | ・common の Sans-I/O barrel と各パッケージの `imports/commonSansIo.ts`<br>・`Object.assign` のコンストラクタなどの局所修正<br>・非 Sans-I/O 部分の分離（`objectSummary.ts`、`overconstrainedError.ts`、`credentialMessage.ts`、`passwordAlgorithm.ts`） |
| 第 3 段階 | 1e39f8ec | 187 件（+78） | 波 0〜3:<br>・scriptc を 0.4.11 から 0.6.0 に更新し、`binaryData.encode` を generic 化<br>・`rtp.ts`・codec・RTCP の局所修正<br>・ログの callback 注入と rtp の Sans-I/O barrel<br>・`node:net` の `isIPv4` / `isIPv6` を純粋な関数（`common/src/ip.ts`）に置き換え |
| 第 4 段階 | 16ff4d16 | 215 件（+28） | 波 4a: HMAC・hash を `--lib` で判定する規則に変更。STUN / TURN と DTLS 1.3 の鍵導出・cookie（+17）<br>波 4b の一部: SRTP の AES の注入と DTLS 1.2 の PRF（+11） |
| 第 5 段階 | f0066af1 | 218 件（+3） | T1: `sans-io:scriptc` の CI job（`sans-io-scriptc.yml`）<br>T2: 棚卸しスクリプト（`npm run sans-io:inventory`）<br>計画 1: ice `candidate.ts`・`internal/checkMessages.ts`、dtls `engine/v1_3/types.ts`（`log` をマーカーなしの `engine/v1_3/log.ts` に移した）<br>T3/T4（追加要件）: `sans-io:scriptc -- --bisect <pkg>` と facade の export 単位の網羅 |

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

2026-12-20（`f0f2fbc1f`、第 6 段階の着手前）に取り直しても、件数と区分は同じだった。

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

facade は provider に facade 内の鍵付き XOR（AES ではない）を渡して、SRTP の往復を `--lib` でビルドする。ネイティブの host がこの interface を使うのは鍵導出だけにし、パケットの暗号は「計画」と「実行」に分ける（8.5 の D2）。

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
| I/O を持つクラス型（`DtlsContext`、`Message`、`RTCRtpReceiver`、`RTCRtpTransceiver`、`RTCRtpCodecParameters`、SDP の `GroupDescription` など）を、引数や field に持つ | SC2009 / SC2001 | 必要な値だけを受け取る形にするか、構造的な interface / generics で受ける。元のクラスがその interface を構造的に満たせば、呼び出し側は変えずに済む（dtls `record/builder.ts` / `alert.ts` で coverage と `tsc` を試作して確認、2026-12-20） |
| マーカー付きの `Message`（ice `stun/message.ts`）を class field の型にする（`response?: Message`、`response: Message`） | SC2009（`'appendRawAttribute().appendRawAttribute' … return type 'Message' does not compile`）。`import type` を実行時の import に変えても同じ | 関数の引数の型なら通る（`internal/checkMessages.ts`）。field には必要な値だけを持たせる（6.2 の 7-N4 で確かめる。2026-12-20 の試作） |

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

`library mode requires an async_free module graph, and this graph reaches calls into Node.js` は、facade の 1 行目にしか位置が出ない。また、facade のほかの export との組み合わせで出たり消えたりする。`npm run sans-io:scriptc -- --bisect <pkg>` は、facade の export を分割して `scriptc build --lib --profile` を試し、落ちる export の 1-minimal な組と診断を出す。手で絞るときは次の順で原因の箇所まで絞る。

1. facade の profile の `exports` を部分集合にして `scriptc build --lib --profile` を実行し、2 分探索で、落ちる export の最小の組を見つける。
2. その組で、関係するクラスのメソッドの本体を 1 つずつ `throw` に置き換え、どのメソッドが原因かを特定する。
3. 特定したメソッドの中で、文を 1 つずつ外す。

1 回のビルドは 5〜50 秒で終わる。facade の profile は `scriptc.mjs` が `<pkg>.exports.json` から作るので、同じ形の profile を一時ディレクトリに置いて試す。

## 5. 残りのファイル

### 5.1 scriptc だけが障害のもの（区分 A、20 件）

診断は static-only coverage（0.6.0）の結果で、行は現在のファイルの行である。2026-12-20 に `npm run sans-io:inventory -- --coverage`（`f0f2fbc1f`）で取り直した。「段階」の列は 6.2 の割り当てである。

| ファイル | 主な診断 | 直し方 | 段階 |
| --- | --- | --- | --- |
| dtls `alert.ts`、`record/builder.ts` | SC2009 reached（引数 `DtlsContext` の `transport.onError` が `(e: any) => void`） | 必要な値だけを受け取る interface にする（`record/receive.ts` と同じ根）。試作で coverage の error 0 を確認した（`--lib` は未確認） | 第 6 段階（W1） |
| dtls `objectSummary.ts` | 取り直した coverage では error 0（以前は SC2020（`Object.entries`））。`--lib` は未確認 | facade から呼んで `--lib` を試す。落ちれば明示的な集計に分けるか、非 Sans-I/O のままにする | 後回し（6.2 の 7c） |
| ice `exceptions.ts`、`candidateError.ts` | SC2009 reached（field `response?: Message`）、SC1090（`TransactionError` / `TransactionFailed` を継承するクラス、`instanceof` の対象）。`Message` を実行時に import しても、基底から field を消しても閉じない（4.1。基底から消すと、派生の `response: Message` の SC2009 と、`addr` の再宣言の SC1090 が出る） | field に必要な値だけを持たせ、継承したフィールドを再宣言しない。案は 6.2 の W3 の項 | 7-N4（ICE の状態機械とあわせて。6.2） |
| rtp `extra/processor/{interface,dtxCallback,jitterBufferCallback,ntpTimeCallback}.ts` | SC2008 unreached（mixin の交差型 `(new (...args: any[]) => SimpleProcessorCallbackMixin<…>) & typeof XxxBase`）。`interface.ts` 自身は error 0 | mixin をやめ、`muteCallback.ts` と同じ明示的なクラスにする。試作（`dtxCallback.ts`）で coverage の error 0 を確認した。公開の `SimpleProcessorCallbackBase` は残す | 後回し（6.2。ネイティブからは、マーカー付きの `XxxBase` を使う） |
| rtp `transport.ts` | SC2009 / SC2001（`rinfo: Partial<…>`） | 明示した型で受ける。ただし `UdpTransport` は `dgram` の socket を包む I/O の adapter で、`import type` した `Socket` のメソッド呼び出しが `--lib` で通るかは未確認。通らなければ対象外にする | 後回し（6.2 の 7c） |
| sctp `chunk.ts` | SC1090（継承したフィールドの再宣言、`BaseInitChunk` / `BaseParamsChunk` の継承、クラス値経由の static `type`） | 公開のクラス階層なので、影響を見て個別にチケットにする | 7d（7-N6 の前。6.2） |
| webrtc `media/stats.ts`、`media/receiver/statistics.ts` | SC1090 unreached（`RTCStatsReport extends Map` とクラス値による生成）、SC2009 deferred（field の `RtpHeader`） | `Map` を field に持つ形にし、`RtpHeader` は実行時に import する。`RTCStatsReport` は W3C の maplike の公開 API で、合成にすると `instanceof Map` が false になる。着手前に互換の方針を決める | 後回し（6.2 の 7b） |
| webrtc `media/routing/{pendingRoutes,routeTable,unknownSsrc}.ts` | SC2009 / SC1090（`RTCRtpReceiver` / `RTCRtpTransceiver` / `RTCRtpCodecParameters` を要素や引数に持つ。分割代入の束縛） | routing が使う値（SSRC・RID・payload type・codec の判定）だけを持つ interface で受ける（第 6 段階の W1 と同じ手法） | 後回し（6.2 の 7a） |
| webrtc `negotiation/{offerMunging,transceiverPairing}.ts` | SC2009 / SC2001（`RTCRtpTransceiver`、`RTCRtpCodecParameters`、SDP の `GroupDescription`） | 同上。SDP 側の型は構造的な型にする | 後回し（6.2 の 7a） |
| webrtc `overconstrainedError.ts`、`polyfill/selectSettings.ts` | `DOMException` の継承、ブラウザー API の表面 | 対象外 | — |

### 5.2 full barrel だけが原因のもの（区分 B、8 件）

| ファイル | full barrel から取っているもの | 直し方 |
| --- | --- | --- |
| dtls `record/receive.ts` | `debug` | ログを callback で渡す（3.3）。あわせて 5.1 の `DtlsContext` を直す（第 6 段階の W1） |
| dtls `engine/v1_3/log.ts` | `debug` | 対象外。DTLS 1.3 の engine の `log` を持つためのマーカーなしのファイル（第 5 段階で `types.ts` から移した）。使うのはマーカーなしの engine と flight だけ |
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

最終目標は、`--lib` でビルドしたモジュールを、Rust・Kotlin・Swift のそれぞれから、最少量の個別実装でネイティブライブラリとして使えるようにすることである（2026-12-20、ユーザーが指示。方針は 8 章）。

マーカー付きファイルの数は、そのための手段にすぎない。優先順位は、ネイティブライブラリとして使える「縦切り」が増えるかどうかで決める。縦切りとは、入力（datagram・時刻・設定）から出力（送信・timer・イベント）までが `--lib` の中で閉じた機能単位を指す。facade が呼んでいないコードは `--lib` で確かめていないので、マーカーが付いていても、縦切りの製品 facade（8.3）から呼ばれるまでは使える状態とみなさない。

この計画は次の 3 つを進める。

- ネイティブ ABI の基盤を作り、縦切りを 1 つずつ増やす（8 章、6.2）。
- 縦切りに要るモジュールから、マーカーを増やす（計画 2〜5）。
- scriptc の版を上げるときに、回避策と ABI の制約を見直す（7 章）。

### 6.1 マーカーを増やす計画

| 計画 | 対象 | 方法 | 見込み | 公開 API への影響 | ネイティブの目標への寄与 |
| --- | --- | --- | --- | --- | --- |
| 2: 構造の変更（旧称の波 5） | 5.1 の 18 件（対象外の 2 件を除く）と 5.2 の `record/receive.ts` | 原因ごとにまとめて直す。チケットへの割り当ては 6.2。<br>・`DtlsContext` の 3 件（`record/receive.ts` を含む）<br>・ice の例外 2 件<br>・processor の mixin 4 件<br>・`stats` の 2 件<br>・webrtc の routing・negotiation の 5 件<br>・rtp `transport.ts`<br>・`objectSummary.ts`<br>`sctp/chunk.ts` は別チケットにする | 最大 19 件 | `sctp/chunk.ts`、processor の公開クラス（コンストラクタの型）、`RTCStatsReport` に影響しうる。チケットごとに判断する | 件による。DTLS record（W1）と sctp `chunk.ts` は、DTLS / SCTP の状態機械（計画 5）の部品なので高い。processor の callback クラス・stats・routing・negotiation は、JS の公開 API（`pipe`、`RTCRtpTransceiver`、`RTCStatsReport`）に結びついているので低い |
| 3: `Event` と hub の分離 | 5.2 の `Event` を使う 6 件と、区分 C の hub（webrtc `utils.ts`、`sdp.ts`、`media/codecCompatibility.ts`） | `Event` を使うクラスは、状態と計算をマーカー付きのクラスに分け、`Event` での通知はマーカーなしの薄いクラスに残す。hub は、I/O を持たない関数をマーカー付きのファイルに移し、元のファイルから re-export して import 先を保つ | 6 件と、hub を経由する区分 C の一部。件数は着手時に `npm run sans-io:inventory` で hub ごとに測ってから決める | 公開クラスの `Event` の field は残す | 中。SDP の parse / 生成（`sdp.ts`）は、ネイティブで offer / answer を扱うなら必要になる |
| 4: 暗号（波 4b の残り） | 5.3 の 10 件 | 3.2 の provider。計画 2 の `DtlsContext` の後に行う | 約 10 件 | DTLS の公開クラスの引数は変えない | 高い。ただし ABI の制約（8.2: callback は buffer を返せない）があるので、ネイティブでは 8.5 の D2 に従い、handshake の暗号は同期の callback、パケットの暗号は「計画」と「実行」の分離で実装する |
| 5: I/O 本体の状態機械化 | 区分 D の `async` / timer を持つもの（ICE の checklist、DTLS の flight・engine、SCTP の association など） | ice-server の `StunServerProtocol` / `TurnServerProtocol` と同じ形にする。入力（datagram・timer の発火・現在時刻）を受け取り、送信や次の timer を戻り値で返す状態機械を作り、I/O の側をその呼び出しに置き換える | 1 モジュールで数十件。全体の根が `async` なので、いちばん大きい | 大きい。モジュールごとに設計して起票する | **最も高い**。WebRTC の transport（ICE → DTLS → SCTP / SRTP）は、ここを抜けないとネイティブで動かない。以前は「需要が出たとき」としていたが、主線に上げる（6.2） |

各計画では、着手時に `npm run sans-io:inventory` で件数を取り直し、facade 経由の `--lib` で判定し、通らないものは診断の code・位置・到達区分を 5 章に記録する。`--lib` で落ちる原因の特定には `npm run sans-io:scriptc -- --bisect <pkg>` を使う。

### 6.2 ロードマップ（2026-12-22 時点）

第 6 段階は、当初の N1 と W1 から 7-N3 まで広げた（2026-12-22、ユーザーが指示）。着手前で、マーカーも製品 facade もまだない。完了したら 2.1 の表に行を足し、この節の第 6 段階を消す。

#### 第 6 段階（チケット 93a5c1ff、N1 → 7-N2 → 7-N3 の順。W1 は独立）

詳細はチケット（`docs/tickets/TICKET-ticket-93a5c1ff-bc0d-43c2-b035-b89b7c28a6a1.md`）にある。

| 項目 | 対象 | 方法 | 見込み |
| --- | --- | --- | --- |
| N1: ネイティブ ABI の基盤と最初の縦切り | ice-server の `StunServerProtocol` / `TurnServerProtocol`（マーカー付き、状態機械の形になっている） | 8.3 の製品 facade（セッション表と、poll 型の export）と、1 つの定義（profile と出力のスキーマ）から C ヘッダ・Rust の `extern "C"`・出力の encoder / decoder を生成するスクリプトを作る。Linux で、C と Rust から STUN / TURN の応答を往復させる smoke を作る | ネイティブで使える縦切り 1 つ |
| W1: DTLS 1.2 record | dtls `record/builder.ts`、`alert.ts`、`record/receive.ts` | `DtlsContext` / `CipherContext` を、使うメンバーだけの構造的な interface で受ける。`receive.ts` のログは callback にする（3.3）。smoke の facade に、record の組み立て・alert・parse の export を足す | マーカー +3。DTLS の状態機械（計画 5）の部品 |
| 7-N2: 言語バインディングとパッケージング | N1 の Rust の crate、`native/kotlin`、`native/swift` | 8.3・8.4 の方式で、次を足す。<br>・UDP の I/O の loop（ライブラリと同じ thread。まとめて送受信する）と、datagram を外から渡す API<br>・データ用の JNI と C ABI、制御用の UniFFI（0.33 系。JNI 版の生成器とも比べる）<br>・Kotlin・Swift の薄い層<br>・Android の AAR と iOS の XCFramework を作る script | N1 の縦切りを Rust と Kotlin/JVM から使える。Android はビルドまで、iOS は script まで（このホストに macOS と arm64 の実行環境がないため） |
| 7-N3: SRTP の縦切りと暗号 | rtp `srtp/`、`native/slices/srtp.mts`、Rust の暗号 | 8.5 の D2 の方式で作る。<br>・rtp の SRTP / SRTCP を「計画」「確定」に分け、JS の context も同じ関数を使う<br>・Rust が本文をその場で暗号化・復号・認証する<br>・鍵導出だけは callback で行う<br>・受信側と AES-CM + HMAC-SHA1 を測り、`SrtpReplayWindow` の BigInt が遅ければ固定長の配列に変える | ネイティブで使える縦切り 1 つ（SRTP / SRTCP の protect / unprotect） |

当初に第 6 段階に入れていた次の 2 つは、ネイティブの目標への寄与が低いので後に回す（6.1 の右端の列）。

- W2: processor の mixin（rtp `extra/processor/{interface,dtxCallback,jitterBufferCallback,ntpTimeCallback}.ts`）。ネイティブから使うのは、すでにマーカー付きの `DtxBase` / `JitterBufferBase` / `NtpTimeBase`（`processInput` が出力の配列を返す）で、`pipe` の callback クラスは JS 向けの API である。直し方は試作で確かめた（`muteCallback.ts` と同じ明示的なクラスにする。coverage の error 0）。
- W3: ice の例外（`exceptions.ts`、`candidateError.ts`）。ICE の状態機械（7-N4）で、例外を投げる代わりに結果の値を返す形にするときに、あわせて直す。調べた案（(a) 必要な値だけを field に持つ、(b) 継承したフィールドを再宣言しない、(c) `any` を含まない構造的な interface）は 4.1 と 5.1 にある。

#### 次のチケットの候補（第 7 段階以降）

| 候補 | 内容 | 着手前に決めること |
| --- | --- | --- |
| 7-N2 の残り: iOS と実機 | 第 6 段階で作った script とコードを、macOS と実機で確かめる。<br>・iOS の XCFramework のビルドと、Swift の薄い層の動作<br>・iOS の BSD socket と Network framework の比較（8.4）<br>・Android（arm64）の実機での動作と、パケットごとの時間 | macOS のホストと arm64 の実機の用意。ほかの候補とは独立に行える |
| 7-N4: ICE の状態機械（計画 5） | ICE の connectivity check（`checklist` など）を、`TurnServerProtocol` と同じ入力 → actions の形にする。STUN の message・`internal/checkMessages.ts`・`candidate.ts` はマーカー付き。W3（例外）もここで直す | 状態機械の API（入力・出力の型）の設計。JS の `Connection` は、その状態機械の上の薄い I/O 層にする |
| 7-N5: DTLS の状態機械（計画 4・5） | DTLS 1.2 / 1.3 の handshake を状態機械にする。第 6 段階の W1 と、計画 4（暗号の provider）が前提 | `flight` / `engine` の `async` をどう解くか。handshake の暗号は同期の callback（D2）なので、暗号の完了を待つ状態は要らない。アプリのデータの record は、本文を TS に読み戻さない形にする（D2） |
| 7-N6: SCTP / DataChannel の状態機械（計画 5） | SCTP の association と DCEP を状態機械にする。7d（`chunk.ts`）が前提 | SCTP の速度の目標。chunk の処理と CRC32c は TS の中で動き、まだ測っていない。DataChannel ではここが次の上限になりうるので、着手時に 1 パケットあたりの時間を測る |
| 7-N7: RTP / RTCP のメディアの縦切り | packet・codec の depacketizer・jitter buffer・NACK・TWCC など、すでにマーカー付きのものを、セッション単位の製品 facade にまとめる | セッションの単位（SSRC ごと、transceiver ごと） |
| 7d: sctp `chunk.ts` | 継承したフィールドの再宣言、`BaseInitChunk` / `BaseParamsChunk` の継承、クラス値経由の static `type` を直す | 公開のクラス階層の変更範囲。7-N6 の前に行う |
| 後回し（JS の API 側の整理） | W2、7a（webrtc の routing・negotiation）、7b（stats。`RTCStatsReport` は W3C の maplike の公開 API で、合成にすると `instanceof Map` が変わる）、7c（rtp `transport.ts`・dtls `objectSummary.ts`）、計画 3 の `Event` の 6 件 | 縦切りで必要になったときに起票する |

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
- **scriptc を CI の必須にするか**: `sans-io-scriptc.yml` の job は、必須でない状態で回している。初回の実行時間とキャッシュの再利用を確かめ、安定したら必須にする。必須にするときは、ワークフローの `paths` を外すか、常に起動して中で判定する形に変える（`paths` で起動しなかったワークフローの required check は pending のまま残るため）。
- **ライブラリモードの ABI**: scriptc の版を上げるときは、8.2 の表を取り直す。とくに次の 5 点を確かめ、変わっていれば 8.3〜8.5 を見直す。
  - オブジェクトの handle の型が増えたか
  - callback が `bytes` を返せるようになったか、`--ffi` を `--lib` で使えるようになったか（どちらかが通れば、handshake の暗号の結果の読み出しを 1 回の呼び出しに減らせる。パケットの暗号は、本文を TS に戻さない今の分け方のほうが速いので変えない）
  - C ヘッダを出力するようになったか
  - 例外の扱い（abort するか）
- **CI のキャッシュ**: npx のキャッシュの key は `SCRIPTC_VERSION` だけである。`SCRIPTC_VERSION` の書き方（`export const SCRIPTC_VERSION = "…";` の 1 行）を変えるときは、ワークフローの `sed` も直す。

## 8. ネイティブライブラリ（Rust・Kotlin・Swift）

### 8.1 目標と優先順位

`--lib` でビルドしたモジュールを、Rust・Kotlin・Swift のそれぞれから、ネイティブライブラリとして使えるようにする（2026-12-20、ユーザーが指示）。個別実装は少なく保つが、性能とぶつかるときは性能を優先する（2026-12-22、ユーザーが指示）。

性能のための原則は次の 3 つである（根拠は 8.2 の計測）。

1. **パケットの通り道は、すべてネイティブの中に置く**。socket・プロトコル・暗号の間で、Kotlin や Swift に戻らない。
2. **パケットの本文を、暗号のために TS へ読み戻さない**。TS は、ヘッダと状態だけで決まる計算をする。
3. **パケットごとに thread をまたがない**。またぐときは、まとめて渡す。

| 置き場所 | 書くもの |
| --- | --- |
| scriptc のライブラリ（TS） | プロトコルの処理・状態・エンコード |
| Rust の crate（1 回だけ書く） | C の関数を呼ぶ層（大半は生成）、暗号、I/O の loop（socket・timer・時計）、データ用の JNI と C ABI |
| Kotlin・Swift | 薄い層（8.4）と、パッケージング（AAR・XCFramework） |

I/O の loop は、Sans-I/O の状態機械に datagram と時刻を渡し、返った送信と timer を実行するだけのものにする。プロトコルのロジックを、Rust や言語ごとの層に書き直さない。例外は暗号の演算だけで、Rust の crate に置く（8.5 の D2）。

### 8.2 scriptc 0.6.0 のライブラリモードの ABI（2026-12-20 と 2026-12-22 の実測）

次は、`/tmp` に置いた小さな entry と profile を `scriptc build --lib --profile` でビルドし、C（gcc 15）・Rust（rustc 1.90）・Java 25（FFM）から呼んで確かめた。契約（arena・sink・callback・thread）は、scriptc のパッケージに同梱された runtime のソース（`scr_core.h`、`scr_library.c`）で確かめた。

| 項目 | 実測した内容 |
| --- | --- |
| 引数の型（profile の `params`） | `f64` / `bool` / `string` / `cstring` / `bytes` / `u8` / `u32` / `i32` / `i64` / `u64`。`cstring` は `profile_format` 2 が必要 |
| 戻り値の型（`returns`） | `f64` / `bool` / `string` / `cstring` / `bytes` / `void` / `i64` / `u64` |
| オブジェクトの handle | **ない**。クラスのインスタンスや record は ABI を越えられない。状態は、ライブラリの中のセッション表（`Map<number, Session>`）に置き、数値の ID を返す形で動いた（`create` → `step(id, …)` を C・Rust・JVM から呼べた） |
| `bytes` / `string` の C での形 | 引数は `(const uint8_t* ptr, int64_t len)`。戻り値は `void f(…, uint8_t** out, int64_t* out_len)` の出力引数。出力のメモリはライブラリの arena にある。`abi.result_reset_symbol` を宣言すると、その関数を呼ぶまで有効で、宣言しないと、次の export の呼び出しで無効になる。init と collect でも無効になる |
| ABI の補助 symbol | `abi.init_symbol`（最初に呼ぶ）、`abi.sink_register_symbol`（`(fn, ctx)` を登録する。`fn` の型は `void (*)(void *ctx, const uint8_t *msg, size_t msg_len, uint64_t address)`）、`abi.result_reset_symbol`、`abi.callback_register_symbol`（`(name, fn, ctx)`。`fn` は第 1 引数に `ctx` を取る）。`abi.collect_symbol`（循環参照の回収）、`abi.instance_per_thread`（thread ごとに独立した instance）、`abi.localize_runtime`（runtime の symbol を archive の中に閉じる）もある |
| host への callback（`callbacks`） | 引数は `f64` / `bool` / `string` / `cstring` / `bytes` / `u8` / `u32` / `i32`。**戻り値はスカラーだけ**で、`bytes` を返すと「a buffer flowing host → library needs an ownership contract the mode does not define」で拒否される。つまり、host が計算した buffer（AES の結果など）を、callback の戻り値でライブラリに返せない。TS では `declare function` で宣言して同期で呼ぶ。callback の中から、ライブラリの関数を呼んではいけない（SC4026 の trap）。channel は 32 個まで |
| buffer を返す回避策 | 計算を頼む callback（戻り値は長さ、失敗は -1）と、結果を 6 バイトずつ `f64` で読む callback の 2 つに分けると、同期のまま buffer を受け取れる。werift の `SrtpContext` を、この方式の `SrtpAesProvider` と Rust の AES で `--lib` にして動かし、次を確かめた（payload 1201 バイト、AES-CM と AES-GCM）。<br>・出力が Node.js と同じバイト列になり、往復でき、改ざんを拒否する<br>・protect は 1 パケット約 4.3 µs（同じホストの Node.js では 19〜33 µs）<br>時間の大半は結果の読み戻しである（下の計測）。そのため、この方式は handshake と鍵導出だけに使う（8.5 の D2） |
| `--ffi`（TS から C の関数を呼ぶ） | `mutable-bytes` で buffer を受け取れるが、実行ファイルのビルド専用で、`--lib` とは併用できない（公式ドキュメントと CLI の検査） |
| 例外 | export から例外が外に出ると、sink に通知が 1 回届き、sink が戻るとプロセスが abort する（exit 134）。その後、その instance は使えない。sink の中で thread を止めて戻らなければ、プロセスは生き残る（専用の thread で確かめた）。製品 facade は、すべての例外を TS の中で捕まえ、結果のコードとして返す |
| thread | 1 つの instance に、複数の thread から入ってはいけない（runtime の契約） |
| 複数の archive | 同じバイナリに 2 つの archive をリンクすると、runtime の symbol が衝突する（`scr_library_trap_overlays` の multiple definition）。`abi.localize_runtime` で避けられるが、ビルドに `clang` が要り、runtime が archive の数だけ重複する |
| entry の構成 | entry の module が、別の module の関数を re-export するだけでもビルドでき、呼べた |
| C ヘッダ | `scriptc build --lib` は C ヘッダを出力しない（`.lib.a` と `.lib.ll` だけ）。ヘッダは profile から自分で生成する |
| リンク | Linux では `gcc main.c x.lib.a -lm -lpthread -ldl` でリンクできた。`gcc -shared -Wl,--whole-archive` で `.so` にもでき、Java 25 の FFM から呼べた |
| モバイルの target | ライブラリモードの archive だけを作れる。arm64 だけに対応する。`SCRIPTC_TARGET` と、target ごとの `@scriptc/runtime-<target>` が要る。<br>・Android（`aarch64-linux-android`、API 26）: Linux のホストで、zig 0.15.2 と `@scriptc/runtime-android-arm64` を使ってビルドできた。Rust の cdylib に入れて `cargo ndk` でリンクでき、strip 後は約 1.6 MB（SRTP と暗号）だった。実機では動かしていない<br>・iOS（`aarch64-apple-ios` / `-simulator`、iOS 15.0）: darwin のホストでしか作れない。試していない |

#### パケットごとの時間（2026-12-22 の実測）

SRTP の AES-GCM、ヘッダ 12 バイトと payload 1200 バイトの 1 パケットあたりの時間である。scriptc 0.6.0 の archive を、Rust（`aws-lc-rs` 1.20）と JNI（JDK 17）から呼んだ。ほかの処理で負荷のある x64 Linux で測ったので、比率を目安にする。

| 処理 | 時間 |
| --- | --- |
| ABI の往復（1212 バイトの入力だけ / 入力と出力） | 0.04 / 0.05 µs |
| ネイティブの AES-GCM だけ（下限） | 0.16 µs |
| 暗号を callback に頼み、結果を 6 バイトずつ TS に読み戻す | 送信 5.0 µs、受信 5.2 µs（再送検査を含む） |
| **TS は 12 バイトのヘッダから ROC と IV だけを計算し（0.11 µs）、Rust が本文をその場で暗号化する** | **送信 0.27 µs** |
| 同じ処理を JNI の direct buffer から呼ぶ（1 件ずつ / 32 件まとめて） | 0.28 / 0.26 µs |
| JNI の呼び出しだけ / ネイティブから JVM への呼び出し | 0.006 / 0.07 µs |
| JVM の `javax.crypto` による AES-GCM | 0.42 µs |
| 別の thread への受け渡しの往復（1 件ずつ / 32 件まとめて） | 2.6 / 0.08 µs |
| UniFFI 0.29.5（JNA）で 1200 バイトを往復（別の回の計測。同期 / 専用 thread への非同期） | 24 / 144 µs |

- 太字の方式の出力は、読み戻す方式とバイト単位で一致した（ROC の繰り上がりを含む 5 パケット）。
- まだ測っていないもの: 太字の方式の受信側、AES-CM + HMAC-SHA1、DTLS の record、SCTP、Android と iOS の実機。

#### このホストの toolchain

このホストにあるのは、Rust（1.90、Android の target を含む）、`cargo-ndk`、JDK 17 / 21 / 25、Android NDK 27.1 である。Kotlin は、Gradle に同梱の 2.0.21 のコンパイラを JDK 17 で使えた（JDK 25 では落ちた）。Swift のコンパイラはない。

### 8.3 アーキテクチャ

- **2 種類の facade**
  - 今の `tools/sans-io/scriptc/<pkg>.entry.mts` は、`--lib` の可否を判定するための smoke の facade のままにする。
  - これとは別に、**製品 facade** を作る。製品 facade は、host が実際に使う ABI を定義する。縦切りごとに module を分け、1 つの entry から re-export して、1 つの archive にする（8.5 の D3）。
- **製品 facade の export の形**: Sans-I/O の poll 型にそろえる。callback が buffer を返せない（8.2）ので、host → ライブラリの buffer は export の引数で、ライブラリ → host の buffer は export の戻り値で渡す。
  - `<slice>_new(config: bytes) -> f64`（セッション ID。0 は失敗）
  - `<slice>_handle_input(id, now_ms: f64, kind: u32, data: bytes) -> f64`（結果のコード。戻り値の型に `i32` はない）
  - `<slice>_poll_output(id) -> bytes`（エンコードした出力 1 件。空なら出力なし）
  - `<slice>_poll_timeout(id) -> f64`（次の timer の時刻。なければ負の値）
  - `<slice>_free(id)`
- **出力とイベントのエンコード**: 送信先アドレス・イベントの種類などを、8.5 の D3 の形式で `bytes` に詰める。TS の encoder と Rust の decoder は、1 つのスキーマから生成する。
- **例外**: 製品 facade のすべての export は、本体を `try` / `catch` で包み、結果のコードと、`poll_output` で取れるエラーのイベントに変える。例外を ABI の外に出さない（8.2）。
- **状態**: セッション表は製品 facade の module に置く。ABI に handle がないので、これは避けられない。`packages/*/src` の module state の禁止（AGENTS.md Don't）の対象外である `native/` の下に置き、宣言にその理由のコメントを付ける。
- **thread**: 1 つの instance には、1 つの thread からしか入れない（8.2 の契約）。socket の送受信・timer・ライブラリの呼び出し・暗号を、同じ thread（以下「駆動 thread」）で行い、パケットごとの受け渡しをなくす。
  - **既定**: Rust の crate が駆動 thread を作り、I/O の loop を回す。アプリとの間だけ queue でまとめて受け渡す。
  - **外から駆動**: 利用者が用意した専用の thread で、datagram を渡して呼べるようにする。UI の thread や、coroutine・Swift concurrency の共有の thread pool では呼ばない（trap のときに thread が止まるため）。
  - **拡張**: 1 本で足りなければ、`abi.instance_per_thread` で駆動 thread を増やし、接続ごとに割り当てる。接続は途中で別の thread に移さない。この設定でのビルドと速度は未確認で、N1 で確かめる。
- **致命的な trap**: sink は、駆動 thread のエラーを記録して、その thread を止める（戻らない）。以後の呼び出しは、Rust の側でエラーを返す。ホストのプロセスは落とさない。その instance の接続はすべて失われる。同じプロセスでの復旧は、`abi.instance_per_thread` で新しい thread を作れば可能かもしれないが、未確認である。
- **置き場所**: `native/` にまとめる。
  - `entry.mts`、`slices/<slice>.mts`: 製品 facade
  - `profile.json`、`schema.json`: 1 つの定義
  - `include/werift_native.h`: 生成した C ヘッダ
  - `rust/`: Rust の crate（生成した `extern "C"` と decoder、駆動 thread、暗号、I/O、データ用の JNI と C ABI、制御用の UniFFI の API）
  - `kotlin/`、`swift/`: 言語ごとの薄い層とパッケージング（7-N2）
  - `smoke/`: 各言語の smoke

### 8.4 各言語のバインディング

Rust の crate を核にし、呼び出しの頻度で経路を分ける（8.5 の D1）。

```text
packages/*/src（マーカー付き） ─ native/entry.mts ─ scriptc --lib ─ werift_native の archive
                                                                      │ C ABI（profile から生成）
                     native/rust（駆動 thread・socket・暗号） ─ Rust の利用者
                        │ データ: JNI（Kotlin）・C ABI（Swift）   │ 制御: UniFFI（生成）
                              Kotlin（AAR / JVM）・Swift（XCFramework）の薄い層
```

| 経路 | 使うもの | 方式 |
| --- | --- | --- |
| データ | 外から渡す datagram、メディアのフレーム、DataChannel のメッセージ | Kotlin は JNI と direct `ByteBuffer`、Swift は C ABI を直接呼ぶ。どちらも、複数件を 1 回で渡せる形にする |
| 制御 | 接続の作成・設定・終了、状態の変化、統計 | UniFFI で生成する |

- **生成するもの**: C ヘッダ、Rust の `extern "C"`、出力の encoder / decoder は、`profile.json` と `schema.json` からリポジトリ内のスクリプトで作る。制御用の Kotlin と Swift は、Rust の公開 API から UniFFI が作る。
- **Kotlin・Swift の薄い層に書くもの**: 生成したコードだけでは使いやすい API にならないので、次を手で書く。
  - イベントを Kotlin の `Flow` と Swift の `AsyncStream` にする。
  - キャンセルを伝える。UniFFI 0.29.5 が生成する Swift のコードは、`Task` のキャンセルを Rust に伝えない（生成コードのテンプレートで確認）。Kotlin は、future の破棄まで伝わる。
  - 回線の切り替えを監視して Rust に知らせる（Android の `ConnectivityManager`、iOS の `NWPathMonitor`）。
- **I/O の差し替え口**: Rust の socket を既定にする。datagram を外から渡して送信を受け取る API も正式に提供し、OS の API で socket を用意する場合（Android の `Network.bindSocket`、iOS の Network framework など）に使う。
  - Apple は、1 対 1 の UDP には Network framework を最善としている（TN3151）。一方、ICE は 1 つの socket から多数の相手に送るので、候補の確認中は合わせにくいとみられる（未検証）。まず BSD socket で作り、macOS を使えるときに比べて決める（6.2 の「7-N2 の残り」）。
- **C ABI を直接使う利用者**: 規約を `native/README.md` に書いて公開する。動作を保証するのは、Rust の crate を通した使い方だけにする。
- **確かめたこと**（2026-12-22、UniFFI 0.29 を使用）
  - Kotlin/JVM: 生成したコードを手直しせずに動かし、Node.js と同じバイト列になった。ただし JNA の往復が遅く（8.2）、データの経路には使えない。
  - Swift: コードと modulemap を生成できた。コンパイルはしていない。
- **依存**: UniFFI が生成する Kotlin のコードは JNA を使う。

### 8.5 決定事項（2026-12-22、ユーザーの指示で検討して決定。D1 と D2 は同日、性能を優先する前提で改めた）

#### D1: Rust の crate を核にし、データは JNI と C ABI、制御は UniFFI にする

| 案 | 判断 |
| --- | --- |
| A: Kotlin・Swift から scriptc のライブラリを直接使い、暗号と I/O も言語ごとに書く | 採らない。Rust を通すこと自体の時間は無視できる（8.2: Rust から 0.27 µs、JNI を挟んで 0.28 µs）ので、性能の利点がない。逆に、パケットごとに言語の境界をまたぐことになる。片方の言語だけに提供する場合や、OS の暗号が必須の場合には向くが、今回は当たらない |
| B: Rust の crate を核にし、すべて UniFFI で生成する | 採らない（当初の決定）。実装は最も少ないが、Kotlin では 1 往復に 24 µs かかる |
| **C: Rust の crate を核にし、データは JNI と C ABI、制御は UniFFI にする** | **採用**。データの経路の時間は A と同じで、暗号・I/O・thread の扱いは 1 回だけ書けばよい |

代わりに、JNI の層と、言語ごとの薄い層（8.4）を手で書いて保守する。ビルドには Rust の toolchain が要る。

#### D2: 暗号は Rust の crate に 1 つだけ置き、パケットの暗号は「計画」と「実行」に分ける

| 案 | 判断 |
| --- | --- |
| **パケットは、TS がヘッダと状態から計画（ROC・IV など）を返し、Rust が本文をその場で処理する** | **採用（パケットの暗号）**。本文を TS に読み戻さないので、callback の約 18 倍速い（8.2） |
| **host が同期の callback で渡す** | **採用（handshake と鍵導出だけ）**。呼び出しが少なく、`SrtpAesProvider` の interface と処理の流れを変えずに済む。パケットに使うと、結果の読み戻しで約 5 µs かかる |
| `poll_output` で要求を出し、結果を export で返す | handshake には採らない。処理が途中で止まる形になり、全体を非同期の状態機械に変える必要がある |
| Kotlin・Swift の側の暗号を使う | 採らない。JVM の `javax.crypto` は 0.42 µs で、ネイティブの 0.16 µs より遅い |
| TS で暗号を実装する | 採らない。scriptc の生成コードで定数時間を保証できず、監査の責任も負う |
| scriptc の対応を待つ | 採らない。時期が分からない。対応したら 7 章で見直す |

パケットの暗号の分担は次のとおりである。

| | TS（scriptc のライブラリ） | Rust |
| --- | --- | --- |
| 送信 | ヘッダを読み、ROC を求めて状態を進め、IV（AES-CM では counter）と ROC を返す | 本文を暗号化し、認証タグを付けて送る |
| 受信 | ヘッダを読み、ROC の推定と再送検査をして、IV と packet index を返す。認証に成功したと知らされてから、再送をもう一度検査し、ROC と再送の window を更新する（「確定」） | 認証と復号をその場で行い、成否を TS に知らせる。失敗したら捨てる |

- 受信の状態の更新は、認証の後に限る（RFC 3711 3.3.2。今の `decryptRtp` と同じ順序）。まとめて受け取っても、1 パケットずつ「計画 → 認証と復号 → 確定」を終える。先に計画だけをまとめると、同じバッチの中の重複を見逃すためである。
- 復号後にしか分からない padding の長さは、最後の 1 バイトを「確定」に渡して TS で検査する。
- ROC と再送検査は TS の 1 か所に残し、JS の `SrtpContext` / `SrtcpContext` も同じ関数を使う。Rust に書き直さない。
- DTLS のアプリのデータも、同じ考え方にする。復号した本文は、読み戻しではなく SCTP の入力の引数として TS に渡す。詳細は 7-N5 で決める。

決めた細部は次のとおりである。

- **channel**: 計算を頼む `hostCrypto` と、結果を読む `hostCryptoRead` の 2 つにする。操作は番号で分ける。
- **エラー**: 認証の失敗は戻り値の -1 で表す。Rust の callback から panic を外に出さない。
- **秘密鍵**: DTLS の署名鍵と ECDH の秘密鍵は Rust の側に置き、ライブラリには番号だけを渡す。SRTP の session key は、TS の鍵導出の結果なので値で渡す。
- **暗号ライブラリ**: `aws-lc-rs` を使う。
  - 理由: AES-ECB / CTR / GCM、ChaCha20-Poly1305、X25519、P-256 / P-384、ECDSA、RSA、ML-KEM-768 が 1 つの crate で揃い、保守されている。
  - 確認: AES-ECB / CTR、ECDSA、ML-KEM の鍵生成は Linux で実行し、ほかは名前の解決だけを確かめた（1.20.0、feature `unstable` を有効にした）。Android の arm64 でもビルドできた。iOS は未確認で、通らなければ RustCrypto に替える（8.2 の SRTP の試作は RustCrypto で動かした）。
  - X.509 の解析と自己署名証明書の生成は含まれない。別の crate を 7-N5 で選ぶ。
- **HMAC・hash・乱数**: 3.1 のとおり、ライブラリの中で計算する。例外は AES-CM の SRTP / SRTCP の HMAC-SHA1 で、暗号文の全体を読むので Rust で計算する。
- **Node.js の側**: 今までどおり `node:crypto` の provider を使い、変えない。

#### D3: ライブラリは 1 つにまとめ、出力は固定順の小さなバイナリ形式にする

- **単位**: 縦切りをすべて 1 つの archive（`werift_native`）に入れる。
  - 複数に分けると runtime の symbol が衝突する（8.2）。
  - WebRTC では ICE・DTLS・SCTP・SRTP を一緒に使うので、分ける利点が小さい。
  - 小さなバイナリが要る場合は、縦切りを選ぶ profile を足して対応する。
- **形式**: `u8` の種類の番号の後に、スキーマの順でフィールドを並べる。
  - 整数は big-endian の固定長、時刻は `f64`、文字列（UTF-8）と `bytes` は `u32` の長さを前に付ける。
  - アドレスは、文字列の IP と `u16` の port で表す。
  - 省略できるフィールドは、`u8` の有無を前に付ける。
- **入力の設定**: `<slice>_new` の `config` も、同じスキーマと形式で定義する。
- **互換**: encoder と decoder は、同じスキーマから生成して一緒に配る。版の異なる組み合わせは扱わない。そのため、protobuf などの既存の形式や、フィールドごとの tag は使わない。食い違いは、スキーマの hash を返す export を起動時に照合して検出する。

#### 範囲外

モバイルの CI（macOS の runner や、Android / iOS の自動ビルドと実機テスト）は、この計画では扱わない。
