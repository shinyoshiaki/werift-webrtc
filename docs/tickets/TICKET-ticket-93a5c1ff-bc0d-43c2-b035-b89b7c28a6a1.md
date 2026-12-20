# 更なる werift:sans-io 対応を進める（第 6 段階: 計画 2 の DTLS record と rtp processor）

## 1. 目的と背景

`docs/design/sans-io-followup-plan.md`（以下「後続プラン」）は、`// werift:sans-io` マーカー付きのファイル（固定版 scriptc 0.6.0 の `--lib` でビルドできるファイル）を増やす計画である。第 5 段階（チケット f0066af1、PR #973 でマージ済み）までで次が揃った。

- マーカー付きは 218 件。
- `sans-io:scriptc` の CI job（`sans-io-scriptc.yml`、必須ではない）。
- 棚卸し（`npm run sans-io:inventory`）。
- `--bisect <pkg>` と、facade の export 単位の網羅検査。

後続プランの次の段は「計画 2: 構造の変更（旧称の波 5）」である。対象は区分 A（静的検査の閉包は閉じていて、scriptc だけが障害のファイル）で、原因ごとに 1 チケットとする方針になっている（後続プラン 6.1）。

本チケットでは、計画 2 のうち公開 API への影響が小さく、試作で直し方を確かめられた 2 つの原因を扱う。

| 項目 | 対象 | 原因 | 見込み |
| --- | --- | --- | --- |
| W1: DTLS 1.2 record の `DtlsContext` 依存 | dtls `record/builder.ts`、`alert.ts`、`record/receive.ts` | 引数の型 `DtlsContext`（区分 D のクラス）が SC2009 になる。`receive.ts` は、ほかに full barrel の `debug` も使っている | +3 |
| W2: rtp processor の mixin | rtp `extra/processor/interface.ts`、`dtxCallback.ts`、`jitterBufferCallback.ts`、`ntpTimeCallback.ts` | `SimpleProcessorCallbackBase`（mixin）の交差型が SC2008 になる | +4 |
| W3（調査のみ、時間を区切る） | ice `exceptions.ts`、`candidateError.ts` | 後続プラン 5.1 の直し方では閉じないことがわかった（1.2） | 0〜+2 |

計画 2 の残り（webrtc の `stats`・routing・negotiation の 7 件、sctp `chunk.ts`、rtp `transport.ts`、dtls `objectSummary.ts`）と、計画 3〜5 は本チケットの範囲外とする。

### 1.1 起点（調査で確認した事実）

- 調査したリビジョンは `f0f2fbc1f`（本チケットのブランチ、作業ツリーはクリーン）。このホストの Node.js は v24.18.0。
- `node tools/sans-io/check.mjs --list` の結果は 218 件。
- `npm run sans-io:inventory` の結果は後続プラン 2.2 と一致した。
  - 全 468 件、未マーカー 250 件（うち `pbt` 6 件）、製品コード 244 件。
  - 区分は A 20、B 8（と full barrel 6 件）、C 65、D 145。
- `npm run sans-io:inventory -- --coverage` で、区分 A・B の static-only coverage の error を確認した。本件の対象に関係する結果は次のとおり。

| ファイル | error | 内容 |
| --- | --- | --- |
| dtls `alert.ts` | 2 | SC2009 reached（71〜72 行）。引数 `dtls: DtlsContext` のメンバー `options.transport.onError.onerror` の型が `(e: any) => void` |
| dtls `record/builder.ts` | 2 | SC2009 reached（35 行）。原因は上と同じ |
| dtls `record/receive.ts` | 22 | SC2009 / SC2001 reached（47〜48 行の `DtlsContext`）と、full barrel 経由で入る `common/src/{event,log,network,transport}.ts` の診断 |
| dtls `objectSummary.ts` | **0** | 後続プラン 5.1 では SC2020（`Object.entries`）とされているが、現在の coverage では error が出ない。`--lib` は確かめていない |
| rtp `extra/processor/interface.ts` | **0** | 自身には error がない |
| rtp `dtxCallback.ts` / `jitterBufferCallback.ts` / `ntpTimeCallback.ts` | 各 1 | SC2008 unreached。`(new (...args: any[]) => SimpleProcessorCallbackMixin<…>) & typeof XxxBase` の交差型 |
| ice `exceptions.ts` | 4 | SC2009 reached（5 行の field `response?: Message`）、SC1090（`TransactionError` / `TransactionFailed` を継承するクラス） |
| ice `candidateError.ts` | 8 | `exceptions.ts` の診断と、そこから波及する SC2004 / SC1090（`instanceof`） |

### 1.2 試作の結果（一時 worktree での実測、検証後に削除済み）

一時 worktree（`git worktree add --detach /tmp/...`）で、次の書き換えを static-only coverage（`npx --yes scriptc@0.6.0 coverage --tier static-only --fail-on blockers --print diagnostics <file>`）と `tsc --noEmit` で確かめた。マーカーの付与、facade の変更、`--lib` のビルドは試していない。

| 試作 | 結果 |
| --- | --- |
| `record/builder.ts`: 引数の型を `DtlsContext` から構造的な interface に変える（2.1.1 の `Dtls12RecordState`） | coverage の error 0（`binaryData.ts` の SC6101 と `DTLS12_RECORD_EXPANSION` の変換の warning だけ）。dtls の `tsc` も通過した（`DtlsContext` はこの interface を構造的に満たす） |
| `alert.ts`: `dtls` を上の interface、`cipher` を `{ encryptPacket(pkt: DtlsPlaintext): DtlsPlaintext }` にする | coverage の error 0。dtls の `tsc` も通過した |
| `dtxCallback.ts`: mixin をやめ、`muteCallback.ts`（マーカー付き）と同じ明示的なクラス（`extends DtxBase implements SimpleProcessorCallback<…>`）にする | coverage の error 0。rtp の `tsc` も通過した |
| `exceptions.ts`: `import type { Message }` を実行時の import に変える | **効果なし**。SC2009 は同じ内容のまま残る |
| `exceptions.ts`: 基底の `TransactionError` から `response?: Message` を消す | 新たに 2 つの error が出る。<br>・`TransactionFailed` の field `response: Message` そのものが SC2009（`values of type 'Message' cannot be compiled: … 'appendRawAttribute().appendRawAttribute' … return type 'Message' does not compile`）<br>・継承したフィールド `addr` の再宣言が SC1090 |

ice の例外クラスから、次の 2 点がわかった。

- マーカー付きの `stun/message.ts` の `Message` を引数の型に使う関数は、`internal/checkMessages.ts` で通っている。一方、**クラスの field の型**に使うと、0.6.0 では record として扱われ、SC2009 になる。
- そのため、後続プラン 5.1 の「field を構造的な型にし、継承を合成にする」の具体的な形は、まだ決まっていない。

`TransactionError` などの例外クラスは、ice のパッケージ入口（`packages/ice/src/index.ts`）から export されていない（入口が export するのは `IceRestartedError` だけ）。利用箇所は ice の内部（`provisional.ts`、`turn/protocol.ts`、`stun/protocol.ts`、`stun/tcpProtocol.ts`、`candidateGatherer.ts`、`internal/checkMessages.ts`、`candidateError.ts`）に限られる。

## 2. 実装すべき変更

### 2.1 W1: DTLS 1.2 record の `DtlsContext` 依存を外す

#### 2.1.1 `record/builder.ts`

- 次の構造的な interface を定義して export し（名前は仮）、`import type { DtlsContext }` をやめる。

  ```ts
  /** The DTLS 1.2 association state the record builder reads and advances. */
  export interface Dtls12RecordState {
    options: { mtu?: number };
    version: { major: number; minor: number };
    epoch: number;
    sequenceNumber: number;
    lastFlight: Handshake[];
    nextRecordSequenceNumber(epoch?: number): number;
  }
  ```

- 引数 `dtls: DtlsContext` を `dtls: Dtls12RecordState` にする。対象は次の関数である。
  - `dtls12MaxFragmentLength`
  - `dtls12DatagramSize`
  - `createFragments`
  - `createPlaintext`
  - `serializeFlightRecords`
- 呼び出し側（`socket.ts`、`flight/flight.ts`、`flight/server/flight2.ts`、`alert.ts`）は `DtlsContext` を渡したままでよい。型が広がるだけなので、呼び出し側の変更は要らない（試作の `tsc` で確認済み）。
- マーカーを付ける。

#### 2.1.2 `alert.ts`

- `createAlertRecord(dtls, cipher, alert)` の引数の型を次のように変える。
  - `dtls`: `Dtls12RecordState`
  - `cipher`: `{ encryptPacket(pkt: DtlsPlaintext): DtlsPlaintext }`（名前付きの interface にしてもよい）
- `import type { CipherContext }` と `import type { DtlsContext }` をやめる。
- `createAlertRecord` は werift-dtls の公開 export（`packages/dtls/src/index.ts`）なので、引数の型が広がる。互換は保たれるが、`npm run doc` で生成した docs が変わる。
- マーカーを付ける。

#### 2.1.3 `record/receive.ts`

- `parsePlainText(dtls, cipher)` の引数を、構造的な interface で受ける。使っているのは次のメンバーである。
  - `dtls`: `options.protocolVersions`、`sessionId`、`epoch`、`remoteEpoch`（読み書き）
  - `cipher`: `decryptPacket(pkt: DtlsPlaintext): Buffer`
- `import { debug } from "../imports/common"` をやめる。後続プラン 3.3 に従い、ログを optional の callback にする（例: `parsePlainText(dtls, cipher, { log?, err? })`）。
  - 呼び出し側の `socket.ts`（956 行付近、マーカーなし）は、従来と同じ namespace の `debug`（`werift-dtls : packages/dtls/record/receive.ts : log` / `: err`）を作って渡す。これで `DEBUG=werift*` の出力を変えない。
  - `parsePacket` はログを使わないので、変更は要らない。
- `offersDtls13` は `normalizeProtocolVersions`（`version.ts`）を使う。`version.ts` がマーカー付きかは、着手時に `check.mjs --list` で確かめる（未確認）。マーカーがなければ、`receive.ts` はまだ閉じない。
- マーカーを付ける。
- `parsePlainText` は dtls のパッケージ入口から export されていない（未確認: `internal.ts` からの export の有無を、着手時に確かめる）。

#### 2.1.4 facade（`tools/sans-io/scriptc/dtls.entry.mts` / `dtls.exports.json`）

- `createPlaintext` / `createFragments` / `dtls12DatagramSize` / `serializeFlightRecords` / `packDatagrams` / `createAlertRecord` / `parsePacket` / `parsePlainText` などを、facade 内の小さな state object（`Dtls12RecordState` を満たす record）と、facade 内の cipher（たとえば恒等変換か鍵付き XOR。SRTP と同じ考え方、後続プラン 3.2）で呼ぶ export を足す。引数と戻り値は `bytes` / `f64` / `string` にする。
- `alert.ts` の `DtlsAlertError` と `classifyAlert` も facade から参照する（T4 の網羅検査）。
- 呼べない export がある場合だけ、理由を付けて `tools/sans-io/scriptc/dtls.allow.json`（今はない。新規）に置く。

### 2.2 W2: rtp processor の mixin をやめる

#### 2.2.1 `dtxCallback.ts` / `jitterBufferCallback.ts` / `ntpTimeCallback.ts`

- `muteCallback.ts` と同じ形の、明示的なクラスにする。

  ```ts
  export class DtxCallback
    extends DtxBase
    implements SimpleProcessorCallback<DtxInput, DtxOutput>
  {
    cb?: (o: DtxOutput) => void;
    destructor?: () => void;
    pipe = (cb, destructor?) => { this.cb = cb; this.destructor = destructor; return this; };
    input = (input) => { for (const output of this.processInput(input)) if (this.cb) this.cb(output); };
    destroy = () => { … };
  }
  ```

- 公開の型の互換:
  - `cb` / `destructor` は public のまま残す（`muteCallback.ts` は `private cb` だが、これに合わせてはいけない）。`tests/processor/callbackTypes.test.ts` は、`NtpTimeCallback` の `piped.cb` / `piped.destructor` / `processInput` を型付きで参照している。
  - `pipe` は `this` を返す。
- 型の変化: mixin の戻り値の型は `new (...args: any[]) => …` だった。そのため、従来は `new DtxCallback(...)` の引数が型検査されていなかった。明示的なクラスにすると、基底のコンストラクタの型（`DtxBase(ptime: number, dummyPacket: Buffer)`、`JitterBufferBase(clockRate, options?)`、`NtpTimeBase(clockRate)`）で検査される。実行時の挙動は変わらないが、型の上では厳しくなる。`changelog.md` の Breaking changes に書く。
- 旧 mixin の `pipe` にあった `cb = undefined as any; destructor = undefined;`（引数のローカル変数を消すだけ）は、新しいクラスでは不要である。
- マーカーを付ける。

#### 2.2.2 `interface.ts` と `SimpleProcessorCallbackBase`

- `SimpleProcessorCallbackBase` と `SimpleProcessorCallbackMixin` は、werift-rtp の公開 API である。`extra/processor/index.ts` が `export *` している。また、次が利用している。
  - `rtp/tools/publicTypes/consumer.ts`（利用者がこれを継承する例）
  - `tests/processor/callbackTypes.test.ts`（static メンバーの継承の型テスト）
  - werift 内部の `depacketizerCallback.ts` / `rtpTimeCallback.ts` / `nackHandlerCallback.ts`（いずれも区分 C）

  そのため削除しない。
- `interface.ts` にマーカーを付ける方法は、次の順で試す。
  1. `interface.ts` にそのまま残してマーカーを付ける。facade の網羅検査（T4）で `SimpleProcessorCallbackBase` を呼べなければ、`rtp.allow.json` に理由（「利用者が継承するための公開 mixin factory。werift 自身の callback は明示的なクラスにした」）を付けて許可する。そのうえで `--lib` が通るか確かめる。
  2. 1 で `--lib` か coverage が落ちる場合は、factory を新しいマーカーなしのファイル（例: `extra/processor/simpleProcessorCallbackBase.ts`）に移す。`interface.ts` には型だけを残し、`index.ts` から両方を export する。マーカー付きのファイルは、マーカーなしのファイルを re-export できない（AGENTS.md Do 14）。そのため、`interface.ts` から factory を re-export してはいけない。
- `depacketizerCallback.ts` / `rtpTimeCallback.ts` / `nackHandlerCallback.ts` は、ほかの根（区分 C）があるので、本件ではマーカーが付かない。2 の場合は import 元だけを直す。明示的なクラスに揃えるかは任意とし、揃える場合は 2.2.1 と同じ型の互換の注意に従う。

#### 2.2.3 facade（`tools/sans-io/scriptc/rtp.entry.mts` / `rtp.exports.json`）

- `DtxCallback` / `JitterBufferCallback` / `NtpTimeCallback` を生成して `pipe` → `input` → `destroy` を呼び、出力の件数や値を数値で返す export を足す。既存の `processorBasesSummary`（859 行付近）を拡張してもよい。
- callback の field を呼ぶ形が、`--lib` の SC4005（後続プラン 4.3「関数を値に持つ class field を直接呼ぶ」）に当たらないかを確かめる。`muteCallback.ts` は同じ `if (this.cb) this.cb(o)` の形で通っている。

### 2.3 W3: ice の例外クラス（調査のみ、時間を区切る）

1.2 のとおり、`Message` を class field の型に持つと 0.6.0 では落ちる。次の案を、static-only coverage と `--lib`（`--bisect ice`）で試す。

- (a) `TransactionFailed` が保持する値を、必要なものだけにする。利用者が読むのは、主に `response.getAttributeValue("ERROR-CODE")` と、`candidateError.ts` での USERNAME / REALM / NONCE である。たとえば `errorCode` / `reason` / マスク対象の文字列を、コンストラクタで取り出して field に持つ。`response` は、getter か別の非公開の経路で残せるかを確かめる。
- (b) 基底の `TransactionError` に field を宣言せず、各派生クラスで宣言する（`addr` の再宣言の SC1090 を避ける）。
- (c) `response` の型を、`getAttributeValue` だけを持つ構造的な interface にする（`any` を含めないこと）。

ice の内部の利用箇所（1.2 の最後に列挙）をすべて追従させる必要がある。時間内に `--lib` まで通らない場合は、マーカーを付けずに、確かめた診断と案の結果を後続プラン 5.1 に記録して終える。

### 2.4 ドキュメントと記録

| 対象 | 変更 |
| --- | --- |
| `docs/design/sans-io-followup-plan.md` | 計画の部分は、詳細化の段階（2026-12-20、実装前）で更新済みである。具体的には、4.1 に `Message` の field と構造的な interface の実測を足し、5.1 に取り直した診断と「段階」の列を足し、6.1 の計画 2 の行を直し、6.2「今のチケットと次のチケット」（第 6 段階の W1〜W3 と、次の候補 7a〜7d・計画 3・4）を新設した。完了時には次を行う。<br>・2.1 の表に第 6 段階の行を足す（件数・チケット ID・主な内容）<br>・2.2 の件数を `npm run sans-io:inventory` で取り直す<br>・5.1 / 5.2 から完了したファイルの行を消し、6.2 の第 6 段階の小節を消す<br>・W3 の結果で、5.1 の ice の行と 4.1 の `Message` の行を書き直す。閉じなかった場合は 7c に残す<br>・`--lib` で新しくわかった書き方を 4 章に足す |
| `changelog.md`（Unreleased） | ・`DtxCallback` / `JitterBufferCallback` / `NtpTimeCallback` のコンストラクタの型の変化（Breaking changes）<br>・`createAlertRecord` の引数の型の拡大<br>・`parsePlainText` のログを callback にしたこと（公開でなければ書かない）<br>・W3 で ice の公開型が変わる場合はそれ |
| `packages/dtls/doc`、`packages/rtp/doc` | `npm run doc` で再生成する（手で編集しない） |
| 各 package の `AGENTS.md` | コマンドや検証の要件が変わらなければ、変更しない |

## 3. 技術的なアプローチ（要点）

- 判定の正は facade 経由の `--lib`（`npm run sans-io:scriptc`）である。static-only coverage の error が 0 でも、`--lib` は SC4005 で落ちることがある（後続プラン 1 章・4.5）。位置のない SC4005 は `npm run sans-io:scriptc -- --bisect <pkg>` で絞る。
- I/O を持つクラス（`DtlsContext`、`CipherContext`、`Message` を field に持つクラス）を、マーカー付きのファイルの引数や field の型に使わない。必要なメンバーだけの構造的な interface で受ける。`DtlsContext` / `CipherContext` は構造的にそれを満たすので、呼び出し側は変えずに済む。
- mixin（交差型の戻り値）は、合成か明示的な継承にする。既存のお手本は `muteCallback.ts` である。
- ログは optional の callback にし、呼び出し側（マーカーなし）が `debug` を渡す（後続プラン 3.3）。
- マーカーは 1 行目に置き、空行を挟む。マーカーの文言は既存のファイル（`// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").`）に揃える。

## 4. 制約と注意点

- **作業ツリー**: 比較や試作は `git worktree add --detach <tmp> <rev>` の一時 worktree で行い、終わったら削除する。アクティブな worktree で checkout / reset / stash をしない（AGENTS.md Do 7）。一時 worktree では `node_modules` の symlink で十分だった（本調査で確認）。
- **長い検証の前**に、リビジョン・未コミットの変更・意図を書き残す（AGENTS.md Do 8）。`sans-io:scriptc` は、npx のキャッシュがあっても全体で約 2 分かかる（第 5 段階の実測）。
- **公開 API**: `createAlertRecord`（型の拡大）と `DtxCallback` などのコンストラクタの型は公開 API に当たる。`npm run doc:check` と `npm run test:types --workspace import-test`（`rtp/tools/publicTypes` を含む型の互換）を通す。`SimpleProcessorCallbackBase` / `SimpleProcessorCallbackMixin` は削除しない。
- **Sans-I/O barrel**: マーカー付きのファイルは、マーカーなしのファイルを実行時に import / re-export できない。`interface.ts` から factory を移す場合は、`index.ts`（マーカーなし）から export する。
- **module state と monkey-patch の禁止**（AGENTS.md Don't）: ログの callback や cipher を module 変数で差し替えず、引数で渡す。
- **erasable syntax**: `enum` やパラメーター プロパティを使わない。
- **ログの出力を変えない**: `receive.ts` の namespace（`werift-dtls : packages/dtls/record/receive.ts : log` / `: err`）を、呼び出し側でそのまま使う。
- **マーカーを外して回避しない**: 既存のマーカー付きのファイル（`muteCallback.ts`、`record/message/plaintext.ts` など）を壊す変更になる場合は、マーカーを外すのではなく原因を直す（AGENTS.md Don't）。
- **リリースの版**: 本件の Breaking changes は型の上の小さな変化なので、版を上げる場合も patch とする（AGENTS.md Do 13）。本件では版を上げない。
- **ホスト依存の既知の失敗**: このホストでは、develop でも落ちるテストがある（ice の tcp active-only の件数、`setConfiguration` など）。失敗が出たら、develop の一時 worktree で同じテストを流して切り分ける。
- **推測を含む点**:
  - W1・W2 の `--lib` が通るかは、まだ試していない。
  - `version.ts` のマーカーの有無を確かめていない。
  - `parsePlainText` が `internal.ts` から export されているかを確かめていない。
  - W3 の各案は、まだ試していない。

## 5. 完了条件

| # | 条件 | 確認方法 |
| --- | --- | --- |
| 1 | W1 の 3 件（`record/builder.ts`、`alert.ts`、`record/receive.ts`）と、W2 の 4 件（`interface.ts`、`dtxCallback.ts`、`jitterBufferCallback.ts`、`ntpTimeCallback.ts`）にマーカーが付いている。付けられなかったファイルがあれば、理由と診断（code・位置・到達区分）を後続プラン 5 章に記録している | `node tools/sans-io/check.mjs --list`（225 件。W3 の結果によっては最大 227 件） |
| 2 | 静的検査とそのテストが通る | `npm run sans-io:check`、`npm run test:sans-io` |
| 3 | 全マーカー付きファイルの static-only coverage に error がなく、全パッケージの `--lib` のビルドが通る。新しいマーカー付きファイルの実行時 export を facade が参照している（許可リストを使う場合は理由付き） | `npm run sans-io:scriptc`（Node 24+）。結果（`OK — N marked file(s), coverage blockers 0, --lib archives: …`）を PR に書く |
| 4 | 既存の挙動が変わらない | `cd packages/dtls && npm test`（`tests/record/builder.test.ts`、`receive.test.ts`、`alertDecryptFallback.test.ts`、`sequenceNumber.test.ts`、record packing と sequence の property テストを含む）、`cd packages/rtp && npm test`（`tests/processor/*`、`callbackTypes.test.ts`）。W3 を行った場合は `cd packages/ice && npm test` |
| 5 | 型と公開 API の整合 | `npm run type`、`npm run test:types --workspace import-test`、`npm run doc` で再生成したあとの `npm run doc:check` |
| 6 | パッケージをまたぐ変更の回帰がない | `npm run test:small` |
| 7 | `DEBUG=werift*` の DTLS のログの namespace が変わらない | `socket.ts` が渡す `debug` の namespace をコードレビューで確かめる。必要なら、`DEBUG=werift-dtls*` で dtls の e2e を 1 本流して目視で確かめる |
| 8 | ドキュメントが更新されている | 後続プランの 2.1 / 2.2 / 4 / 5 章、`changelog.md`（Unreleased）、生成した docs。`npm run sans-io:inventory` の件数が後続プラン 2.2 と一致する |
| 9 | 整形済み | `npm run format` |
