# 更なる werift:sans-io 対応を進める（第 6 段階: ネイティブ ABI の基盤から SRTP の縦切りまで）

## 1. 目的と背景

### 1.1 最終目標

最終目標は、scriptc のライブラリモード（`--lib`）でビルドしたモジュールを、Rust・Kotlin・Swift のそれぞれが、最少量の個別実装でネイティブライブラリとして使えるようにすることである（2026-12-20、ユーザーが指示）。

個別実装は少なく保つが、性能とぶつかるときは性能を優先する（2026-12-22、ユーザーが指示）。分担は次のとおりである（後続プラン 8.1・8.5）。

- **Rust の crate に 1 回だけ書く**: C の関数を呼ぶ層（大半は生成）、暗号、I/O の loop、データ用の JNI と C ABI。
- **Kotlin・Swift**: 薄い層（`Flow` / `AsyncStream`、キャンセル、回線の監視）とパッケージング。制御用の API は UniFFI で生成する。

プロトコルの処理・状態・エンコードは、暗号の演算を除いてすべて scriptc のライブラリの中に置く。方針の全体は `docs/design/sans-io-followup-plan.md`（以下「後続プラン」）の 8 章に、ロードマップは 6.2 にある。

### 1.2 これまでと本チケットの位置付け

第 5 段階（チケット f0066af1、PR #973 でマージ済み）までで、次が揃った。

- `// werift:sans-io` マーカー付きのファイル 218 件。
- `sans-io:scriptc` の CI job。
- 棚卸し（`npm run sans-io:inventory`）。
- `--bisect <pkg>` と、facade の export 単位の網羅検査。

ただし、今の facade（`tools/sans-io/scriptc/<pkg>.entry.mts`）は、`--lib` でビルドできるかを判定するための smoke である。host が実際に使う ABI（セッション・入出力・エラー）はまだない。また、どの言語からも呼んだことがない。

本チケットは、最終目標の最初の段として、次の 4 つを行う。当初は N1 と W1 だけだったが、後続プラン 6.2 の 7-N3 まで広げた（2026-12-22、ユーザーが指示）。間にある 7-N2 も含む。

| 項目 | 内容 | 目標への寄与 |
| --- | --- | --- |
| N1: ネイティブ ABI の基盤と最初の縦切り | ice-server の `TurnServerProtocol`（マーカー付き、STUN の Binding も扱う状態機械）を、製品 facade として ABI に出す。profile と出力のスキーマから、C ヘッダ・Rust の宣言・encoder / decoder を生成し、Linux で C と Rust から呼ぶ smoke を作る | ネイティブで使える縦切り 1 つと、後の縦切りが使い回す ABI の規約・生成器 |
| W1: DTLS 1.2 record の `DtlsContext` 依存を外す | dtls `record/builder.ts`、`alert.ts`、`record/receive.ts` にマーカーを付ける | DTLS の状態機械（後続プラン 6.2 の 7-N5）の部品 |
| 7-N2: 言語バインディングと I/O | Rust の crate に、I/O の loop、データ用の JNI と C ABI、制御用の UniFFI を足す。Kotlin・Swift の薄い層と、Android / iOS のパッケージングの script を作る | N1 の縦切りを、Rust・Kotlin・Swift から使える形にする |
| 7-N3: SRTP の縦切りと暗号 | SRTP / SRTCP を「計画」（TS）と「実行」（Rust）に分け、パケットの本文を TS に読み戻さずに protect / unprotect する | 性能が効くデータの経路の最初の 1 つ。DTLS・メディアの縦切りの前提 |

着手の順は N1 → 7-N2 → 7-N3 とする。W1 はほかに依存しないので、いつ行ってもよい。各段は、5 章のその段の条件を満たしてから次に進み、commit も段ごとに分ける。

当初の案（2026-12-20 の最初の詳細化）にあった次の 2 つは、ネイティブの目標への寄与が低いので、本チケットから外して後に回す（後続プラン 6.2）。

- W2: rtp processor の mixin。ネイティブから使うのは、マーカー付きの `DtxBase` / `JitterBufferBase` / `NtpTimeBase` で、`pipe` の callback クラスは JS 向けの API である。
- W3: ice の例外クラス。ICE の状態機械（7-N4）で直す。

調べた事実と直し方は、後続プラン 4.1・5.1・6.2 に残してある。

範囲外は次のとおりである。

- モバイルの CI（計画全体の範囲外）。
- iOS のビルドの確認と、BSD socket と Network framework の比較。macOS のホストが要るため。script とコードは作るが、確認は後続プラン 6.2 の「7-N2 の残り」に回す。
- Android の実機での動作確認。scriptc の Android 向けは arm64 だけで、このホストにある emulator の image は x86_64 だけのため。これも「7-N2 の残り」に回す。
- DTLS の handshake と、そこからの SRTP の鍵の受け渡し（7-N5）。7-N3 では、鍵を設定として受け取る。
- ICE・SCTP・メディアの縦切り（7-N4、7-N6、7-N7）。
- crate・AAR・XCFramework の公開（crates.io、Maven Central など）。
- 計画 2 の残り、計画 3〜5。

### 1.3 起点（調査で確認した事実）

#### 棚卸し

- 調査したリビジョンは `f0f2fbc1f`。後続プランへの今回の追記だけが未コミットである。このホストの Node.js は v24.18.0。
- `node tools/sans-io/check.mjs --list` の結果は 218 件。
- `npm run sans-io:inventory` の結果は、後続プラン 2.2 と一致した。
  - 全 468 件、未マーカー 250 件（うち `pbt` 6 件）、製品コード 244 件。
  - 区分は A 20、B 8（と full barrel 6 件）、C 65、D 145。

#### scriptc 0.6.0 のライブラリモードの ABI

一時ディレクトリの小さな entry と profile で実測した。詳細は後続プラン 8.2 にある。

- 引数の型は `f64` / `bool` / `string` / `cstring` / `bytes` / `u8` / `u32` / `i32` / `i64` / `u64`、戻り値の型は `f64` / `bool` / `string` / `cstring` / `bytes` / `void` / `i64` / `u64`。オブジェクトの handle の型はない。
- C での形は次のとおり。
  - `bytes` / `string` の引数: `(const uint8_t* ptr, int64_t len)`。
  - 戻り値: `(uint8_t** out, int64_t* out_len)` の出力引数。メモリはライブラリの arena にあり、`result_reset_symbol` で解放する。
- entry の module に置いたセッション表（`Map<number, …>`）と数値の ID で、状態を保てた。`create` → `step(id, …)`、`bytes` と `string` の往復を、次の 3 つから呼んで確かめた。
  - C（gcc 15、`gcc main.c x.lib.a -lm -lpthread -ldl`）
  - Rust（rustc 1.90、`#[link(kind = "static")]`）
  - Java 25 の FFM（`gcc -shared -Wl,--whole-archive` で作った `.so`）
- export から例外が外に出ると、sink に通知が届き、sink が戻るとプロセスが abort する（exit 134）。sink の型は `void (*)(void *ctx, const uint8_t *msg, size_t msg_len, uint64_t address)` である。sink の中で専用の thread を止めて戻らなければ、プロセスは生き残った。
- `result_reset_symbol` を宣言すると、出力のメモリは、その関数を呼ぶまで有効である。
- 1 つの instance に、複数の thread から入ってはいけない。
- 2 つの archive を同じバイナリにリンクすると、runtime の symbol が衝突した。
- 別の module の関数を re-export するだけの entry でも、ビルドして呼べた。
- host への callback（`callbacks`）は、戻り値がスカラーに限られる。`bytes` を返す callback は profile の検証で拒否された。
- `scriptc build --lib` は C ヘッダを出力しない。
- 時間（後続プラン 8.2 の計測）:
  - ABI の往復は、1212 バイトの入出力で約 0.05 µs。`poll_output` で 1 件ずつ取り出しても問題ない。
  - 別の thread への受け渡しは、1 件ずつだと往復で約 2.6 µs。ABI の呼び出しよりずっと重い。

#### 既存のコード

- `TurnServerProtocol`（`packages/ice-server/src/turn/protocol.ts`）の入力は次の 5 つである。
  - `handleClientDatagram`
  - `handleRelayPacket`
  - `handleRelayBound`
  - `handleClientClosed`
  - `handleTimer(now)`
- 出力は `TurnServerAction[]` で、種類は `send-client` / `send-relay` / `bind-relay` / `close-relay` / `close-client` / `schedule-timeout` / `ignore` である。
- 時刻は `options.now` で、パスワードは `options.getPassword` で渡す。これらは facade の中の TS の closure で与えられる。
- smoke の facade（`ice-server.entry.mts`）の `turnServerResponse` などは、呼ぶたびに新しい server を作る使い捨ての関数で、セッションを持たない。

#### ホストの toolchain

- あるもの: Rust 1.90、`cargo-ndk`、JDK 17 / 21 / 25、Android NDK 27.1、Gradle に同梱の Kotlin 2.0.21（JDK 17 で動く）。
- あるもの（Android）: SDK（platform 34〜36、build-tools 35 / 36）、Gradle 8.14.3 / 9.2.0。`@scriptc/runtime-android-arm64` 0.6.0 は npm にある。
- ないもの: Swift のコンパイラ、macOS、zig（Android 向けの scriptc のビルドに 0.15.2 が要る。コンテナにはある）、arm64 の Android の emulator image。
- チケットの隔離コンテナ（sysbox）: 2026-12-22 に IDE の設定を変え、次を入れたイメージを用意した。ネイティブの検証はコンテナの中で行える。
  - Rust 1.90.0（rustfmt、clippy、`aarch64-linux-android`）、`cargo-ndk` 4.1.2、JDK 17、Gradle 8.14.3（Kotlin 2.0.21 を同梱）、zig 0.15.2
  - Android SDK（platform 36、build-tools 36.0.0、platform-tools）、NDK 27.1.12297006
  - 環境変数 `JAVA_HOME` / `ANDROID_HOME` / `ANDROID_NDK_HOME` / `RUSTUP_HOME`
  - イメージの中で確かめたこと: `aws-lc-rs` の Linux と Android arm64 向けのビルド、scriptc 0.6.0 の `--lib` の Linux と Android arm64 向けのビルド。
  - 着手の前に、このチケットのコンテナを再起動して新しいイメージに替える。替わったかは、コンテナの中の `rustc --version` で確かめる。
  - Dockerfile はリポジトリの外（ホストの `~/.config/werift-sysbox/context/Dockerfile.sysbox-project`）にあり、リポジトリの `Dockerfile.sysbox-project` に toolchain を足したものである。
  - Swift のコンパイラと macOS はない。Swift は 2.4.5 のとおり、コンテナの中の Docker で公式の image を使う（未確認）。

#### SRTP の既存のコード（7-N3 の対象）

- profile は `AES128_CM_HMAC_SHA1_80` と `AEAD_AES_128_GCM` の 2 つ（`packages/rtp/src/srtp/const.ts`）。
- `srtp/context/{context,srtp,srtcp}.ts`、`srtp/cipher/{base,ctr,gcm,provider}.ts`、`srtp/{packet,replay}.ts` は、すべてマーカー付きである。
- ROC の推定と確定は、すでに `estimateRolloverCounter` / `commitPacketIndex` に分かれている。一方、IV・counter の計算、認証、復号、再送検査は `decryptRtp` / `decryptRTCP` の中で一続きになっている。
- `SrtpReplayWindow` は werift-rtp の公開 export（`index.ts`、`sansio.ts`）で、中身は 1024 bit の BigInt である。`SrtpContext` / `SrtcpContext` は公開 export ではない。
- 試作では、AES-GCM の送信は、読み戻す方式の 5.0 µs に対して 0.27 µs だった（後続プラン 8.2）。受信と AES-CM は測っていない。

#### W1 の試作（一時 worktree での実測、検証後に削除済み）

- `record/builder.ts` の引数の型を、構造的な interface（2.2.1 の `Dtls12RecordState`）にした。static-only coverage の error は 0 になり、dtls の `tsc` も通過した。
- `alert.ts` の `dtls` と `cipher` を構造的な型にした。これも error 0 で、`tsc` も通過した。
- マーカーの付与、facade の変更、`--lib` のビルドは試していない。

## 2. 実装すべき変更

### 2.1 N1: ネイティブ ABI の基盤と最初の縦切り（TURN / STUN server）

#### 2.1.1 製品 facade（新規、`native/`。構成は後続プラン 8.3）

- `native/entry.mts` は、縦切りの module を re-export するだけにする。archive は 1 つ（`werift_native`）にまとめる（D3）。
- `native/slices/turnServer.mts` に、`TurnServerProtocol` のセッション表（`Map<number, Session>`）を置く。
  - module の状態になるが、ABI に handle がないので避けられない（後続プラン 8.3）。
  - 宣言にその理由のコメントを付ける。
  - `packages/*/src` の外に置く。
- export は poll 型にする（後続プラン 8.3）。名前と引数は仮である。

  | export | 引数 → 戻り値 | 内容 |
  | --- | --- | --- |
  | `turn_new` | `config: bytes` → `f64` | realm、認証情報（username / password の組）、各種 lifetime、software を受け取り、セッション ID を返す。0 は失敗。`config` も `native/schema.json` で定義し、出力と同じ形式にする |
  | `turn_client_datagram` | `id, now_ms: f64, transport: u32, addr: string, port: f64, data: bytes` → `f64`（結果のコード） | `handleClientDatagram`。出力は内部の queue に積む |
  | `turn_relay_packet` / `turn_relay_bound` / `turn_client_closed` | 同様 | 対応する `handle*` |
  | `turn_timer` | `id, now_ms` → `f64`（結果のコード） | `handleTimer` |
  | `turn_poll_output` | `id` → `bytes` | queue から 1 件取り出し、エンコードして返す。空なら出力なし |
  | `turn_poll_timeout` | `id` → `f64` | 次に `turn_timer` を呼ぶ時刻（`schedule-timeout` から求める）。なければ負の値 |
  | `turn_free` | `id` → `void` | セッションを捨てる |
- 時刻は host が引数の `now_ms` で渡す。facade は、それを返す closure を `options.now` に与える。ライブラリの中で `Date.now()` を使わない（テストで時刻を固定できるようにするため）。
- 例外の扱い:
  - すべての export の本体を `try` / `catch` で包む。
  - 例外は、負の結果のコードと、`poll_output` で取れる `error` の出力に変える。
  - ABI の外に例外を出さない（abort するため）。
- `TurnServerAction` の出力のエンコード:
  - 形式は後続プラン 8.5 の D3 に従う（種類の番号と、固定順のフィールド）。
  - 定義は `native/schema.json` の 1 か所に置き、TS の encoder と Rust の decoder を生成する。
- スキーマの hash を返す export（例: `native_schema_hash`）を足す。Rust の側は、起動時に照合する。

#### 2.1.2 profile とスキーマからの生成

- `native/profile.json`（`exports.json` と同じ形の export の一覧）と `native/schema.json` を置く。
- 生成スクリプト（例: `tools/native/generate.mjs`）で、次を生成する。
  - C ヘッダ `native/include/werift_native.h`（`init` / `sink` / `reset` の symbol と、各 export の C の型）
  - Rust の `extern "C"` の宣言
  - TS の encoder と、Rust の decoder
- 生成したファイルはコミットする。生成し直した結果との差分を、検査で落とせるようにする（`doc:check` と同じ考え方）。
- archive は `scriptc build --lib --profile` で作る。`tools/sans-io/scriptc.mjs` の `buildFacadeProfile` を使い回せるかを確かめ、使えるなら使う。

#### 2.1.3 smoke（Linux）

| 言語 | 内容 |
| --- | --- |
| C | 生成したヘッダを include し、archive にリンクする。Binding request → success response と、TURN の Allocate（401 → 認証付きの再送 → success と `bind-relay`）を往復させる |
| Rust | `native/rust` の crate から、同じシナリオを回す。crate には、次だけを入れる（JNI・UniFFI・I/O は 2.4、暗号は 2.5 で足す）。<br>・生成した宣言と decoder<br>・ライブラリを、呼び出し側の thread でそのまま動かす核の型。別の thread に渡せない型（`!Send`）にして、作った後で別の thread に移すことを、コンパイル時に防ぐ。instance はプロセスに 1 つなので、2 つ目の核の作成は実行時にエラーにする（`abi.instance_per_thread` を使うなら thread ごとに 1 つ）<br>・核を crate の駆動 thread で動かし、複数の thread から queue で使える型。まとめて渡せるようにする<br>・trap を受けたら、その thread を止めてエラーを返す sink |

Rust の smoke では、次も確かめる。

- **1 パケットあたりの時間**: Binding request の処理と TURN の中継を、呼び出し側の thread で動かす場合と、駆動 thread に渡す場合（1 件ずつ / 32 件まとめて）で測る。値は記録するだけで、合否の基準にしない（ホストの負荷で変わるため）。
- **`abi.instance_per_thread`**: この設定でビルドでき、2 本の thread で独立したセッションを動かせるか。駄目なら理由を後続プラン 8.3 に書き、instance は 1 つのままにする。

JVM の smoke は作らない。Kotlin は Rust の crate を通して使う（D1）ので、JNI とあわせて 2.4 で作る。

- 入力の datagram は、テスト用に TS で組み立てた固定の bytes にする。たとえば ice の `Message` で作り、hex か fixture のファイルにする。
- 応答は、件数・種類・STUN の message type で確かめる。
- 実行はローカルの手動 script（例: `npm run native:smoke`）にする。
  - CI に入れるかは、所要時間を測ってから決める。
  - npm の workspace にして `test` を持たせる場合は、`scripts/ci.mjs` のレーンに足す（AGENTS.md Maintenance）。

#### 2.1.4 ドキュメント

- `native/README.md` に、次を書く。
  - ABI の規約（ID、結果のコード、出力のエンコード、`reset` を呼ぶ時期、例外、thread、sink）。C ABI を直接使う利用者も読む前提で書き、動作を保証するのは Rust の crate を通した使い方だけであることを明記する。
  - 性能の規約（パケットごとに thread をまたがない。UI の thread や共有の thread pool から直接呼ばない）。
  - ビルドと smoke の手順、計測の方法。

### 2.2 W1: DTLS 1.2 record の `DtlsContext` 依存を外す

#### 2.2.1 `record/builder.ts`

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

- `dtls12MaxFragmentLength` / `dtls12DatagramSize` / `createFragments` / `createPlaintext` / `serializeFlightRecords` の `dtls: DtlsContext` を `Dtls12RecordState` にする。
- 呼び出し側（`socket.ts`、`flight/flight.ts`、`flight/server/flight2.ts`、`alert.ts`）は変えなくてよい（試作の `tsc` で確認済み）。
- マーカーを付ける。

#### 2.2.2 `alert.ts`

- `createAlertRecord(dtls, cipher, alert)` の引数の型を次のように変える。
  - `dtls`: `Dtls12RecordState`
  - `cipher`: `{ encryptPacket(pkt: DtlsPlaintext): DtlsPlaintext }`
- `createAlertRecord` は werift-dtls の公開 export なので、引数の型が広がる。互換は保たれる。`npm run doc` で生成した docs が変わる。
- マーカーを付ける。

#### 2.2.3 `record/receive.ts`

- `parsePlainText(dtls, cipher)` の引数を、構造的な interface で受ける。使っているのは次のメンバーである。
  - `dtls`: `options.protocolVersions`、`sessionId`、`epoch`、`remoteEpoch`（読み書き）
  - `cipher`: `decryptPacket`
- `debug` の import をやめ、ログを optional の callback にする（後続プラン 3.3）。
  - `socket.ts` は、従来と同じ namespace（`werift-dtls : packages/dtls/record/receive.ts : log` / `: err`）の `debug` を渡す。
- `version.ts` のマーカーの有無と、`parsePlainText` が `internal.ts` から export されているかは、着手時に確かめる（未確認）。
- マーカーを付ける。

#### 2.2.4 smoke の facade（`tools/sans-io/scriptc/dtls.entry.mts` / `dtls.exports.json`）

- record の組み立て（`createPlaintext` / `createFragments` / `serializeFlightRecords` / `packDatagrams`）、`createAlertRecord`、`parsePacket` / `parsePlainText`、`DtlsAlertError`、`classifyAlert` を呼ぶ export を足す。
  - state は、facade の中の record で与える。
  - cipher は、facade の中の恒等変換か鍵付き XOR で与える。
- 呼べない export がある場合だけ、理由を付けて `dtls.allow.json`（新規）に置く。

### 2.3 ドキュメントと記録（全体）

| 対象 | 変更 |
| --- | --- |
| `docs/design/sans-io-followup-plan.md` | 計画の部分は、詳細化の段階（2026-12-20 と 2026-12-22、実装前）で更新済みである。<br>・冒頭の最終目標<br>・6 章（優先順位、6.1 の「ネイティブの目標への寄与」の列、6.2 のロードマップ: 第 6 段階 = N1・W1・7-N2・7-N3、次の候補と後回しの項目）<br>・8 章（目標、ABI の実測、アーキテクチャ、バインディング、決定事項 D1〜D3）<br>・7 章（ABI の見直し条件）<br>・4.1 と 5.1 の実測<br><br>完了時には次を行う。<br>・2.1 の表に第 6 段階の行を足す<br>・2.2 の件数を取り直す<br>・5.1 / 5.2 から W1 の行を消す<br>・6.2 の第 6 段階の小節を消す<br>・smoke と計測の結果を 8.2 に書き、8.3〜8.5 と食い違えば直す<br>・3.2 の SRTP の記述を、「計画」と「実行」に分けた形に合わせる |
| `changelog.md`（Unreleased） | `createAlertRecord` の引数の型の拡大を書く。`parsePlainText` のログの callback 化は、公開 API でなければ書かない。N1・7-N2 と、7-N3 の Rust の側は、npm の公開物に入れないので書かない。7-N3 で werift-rtp の公開 export や速度が変われば書く |
| `packages/dtls/doc`、`packages/rtp/doc`、`doc/` | `npm run doc` で再生成する |
| ルート `AGENTS.md` | `native:smoke` などの script を足した場合は、Commands の表と Validation に足す。`native/` に固有の規約があれば、`native/AGENTS.md` を新しく作る（Maintenance の節の順序に従う） |

### 2.4 7-N2: 言語バインディングと I/O

方式は後続プラン 8.3・8.4 と 8.5 の D1 に従う。対象の縦切りは N1 の TURN / STUN server である。

#### 2.4.1 I/O の loop（`native/rust`）

- 駆動 thread の中で、socket の受信 → ライブラリ → 送信・timer を回す。パケットごとに thread をまたがない。
- 対象は UDP だけにする。TCP / TLS の client は、datagram を外から渡す API で扱える形を保つ。
- 次の出力を実行する: `send-client`、`send-relay`、`bind-relay`（relay の socket を開き、結果を `turn_relay_bound` で返す）、`close-relay`、`schedule-timeout`。
- 複数のパケットをまとめて送受信する（Linux / Android の `recvmmsg` / `sendmmsg`）。crate は `quinn-udp` を第一候補とし、着手時に、1 つの socket から多数の相手へ送る使い方と、Android / iOS への対応を確かめて決める（未確認）。
- 停止すると、thread を終わらせ、socket をすべて閉じる。

#### 2.4.2 datagram を外から渡す API

- I/O の loop を使わず、利用者の thread で datagram と時刻を渡し、送信と次の timer を受け取る。N1 の「呼び出し側の thread で動く核」をそのまま公開する。
- 複数件を 1 回で渡せる形にする。

#### 2.4.3 言語ごとの入口

| 入口 | 内容 |
| --- | --- |
| JNI（Kotlin のデータ用） | direct `ByteBuffer` に複数の datagram を詰めて渡し、出力も同じ形で受け取る。詰め方は `native/schema.json` で定義し、Kotlin の読み書きも生成する |
| C ABI（Swift のデータ用） | Rust の crate が公開する C の関数。scriptc の ABI（`werift_native.h`）とは別のヘッダにする。詰め方は JNI と同じ |
| UniFFI（制御用） | server の作成・設定・開始・停止、状態と統計、エラー。0.33 系を使う |

- UniFFI 0.33 の JNI 版の生成器（実験的）を、同じデータ用の操作で手書きの JNI と比べる。時間が同じ程度で、direct `ByteBuffer` を扱えるなら、手書きの JNI をやめて置き換える。結果は後続プラン 8.4 に書く。
- Rust の panic を、JNI と C ABI の外に出さない。

#### 2.4.4 Kotlin・Swift の薄い層

- `native/kotlin`: イベントの `Flow`、`suspend` の開始・停止、coroutine のキャンセルでの停止、`AutoCloseable`。
- `native/swift`: イベントの `AsyncStream`、`async` の開始・停止、`Task` のキャンセルでの停止。
- 回線の監視（Android の `ConnectivityManager`、iOS の `NWPathMonitor`）は、変化を Rust に知らせる入口だけを作る。TURN server では使い道がなく、使うのは ICE の縦切り（7-N4）からである。

#### 2.4.5 パッケージング

| 対象 | 内容 | この環境での確認 |
| --- | --- | --- |
| Kotlin/JVM（Linux x64） | jar と `.so`。Kotlin の smoke をここで回す | できる |
| Android（arm64） | scriptc の archive（zig 0.15.2）→ `cargo ndk` → AAR を作る script | ビルドまで。実機では動かさない |
| iOS（`aarch64-apple-ios` / `-sim`） | XCFramework を作る script | できない（macOS が要る）。script とコードのレビューだけ |

- Swift の薄い層は、Linux 用の Swift の container image（`swift`）でコンパイルし、可能なら smoke も回す。Apple 専用の API は `#if canImport(Network)` で分ける。image を使えなければ、コンパイル未確認と記録する。

#### 2.4.6 smoke と計測

- Rust と Kotlin/JVM から、本物の UDP socket（loopback）で、STUN の Binding、TURN の Allocate、permission を作った後の中継を往復させる。
- 開始・停止・キャンセルを繰り返しても、thread と socket が残らないことを確かめる。
- 中継の 1 パケットあたりの時間を、I/O の loop と、JNI（1 件ずつ / 32 件まとめて）で測る。

### 2.5 7-N3: SRTP の縦切りと暗号

方式は後続プラン 8.5 の D2 に従う。

#### 2.5.1 rtp: 「計画」と「確定」の API

- `packages/rtp/src/srtp` に、パケットの本文を読まない関数（またはメソッド）を足す。名前は着手時に決める。

  | 操作 | 入力 | 出力 |
  | --- | --- | --- |
  | 送信の計画（SRTP） | ヘッダを含むパケット | ヘッダの長さ、ROC、IV（AES-CM は counter）。ROC の状態を進める |
  | 受信の計画（SRTP） | 受信したパケット | 同上と packet index。長さ・ヘッダの不正と再送は拒否する。状態は変えない |
  | 受信の確定（SRTP） | SSRC、packet index、復号後の最後の 1 バイト | 受理か拒否。受理なら ROC と再送の window を更新する |
  | 送信・受信の計画と確定（SRTCP） | 同様 | SRTCP index、E bit、AAD に要る値 |

- 次の 3 点は、分けたことで壊れやすい。
  - **再送検査**: 「計画」と「確定」の間に同じパケットの計画を挟むと、両方が受理されうる。「確定」でもう一度検査し、拒否されたら本文を渡さない。
  - **padding**: 今は復号後に padding の長さを検査し、不正なら状態を変えずに捨てる（`finalizeSrtpRtpHeader`）。「確定」に最後の 1 バイトを渡して、同じ判定をする。
  - **状態の更新**: 認証に失敗したパケットで、ROC・window・SSRC の表を変えない。
- JS の `encryptRtp` / `decryptRtp` / `encryptRTCP` / `decryptRTCP` も、同じ関数の上に組み直す。計算を 2 か所に書かない。公開 API、パケットのバイト列、投げる error の型とメッセージは変えない。
- `SrtpReplayWindow` を測り、BigInt が目立って遅ければ、固定長の配列に変える。公開の `size` / `check` / `accept` と定数は保つ。

#### 2.5.2 製品 facade（`native/slices/srtp.mts`）

- export は、作成（profile、両方向の master key / salt）、session key の取り出し、2.5.1 の各操作、解放とする。方向は local / remote で分ける。
- 鍵導出の AES-ECB だけを、callback（`hostCrypto` / `hostCryptoRead`）で Rust に頼む。
- session key は ABI の戻り値で Rust に渡す。Rust は写した後に `reset` を呼び、解放時に自分の写しを消す。
- 計画の戻り値は、1 パケットごとに確保する量を抑えるため、固定長の小さな `bytes` にする。

#### 2.5.3 Rust の暗号（`native/rust`）

- `aws-lc-rs` で、本文をその場（in place）で処理する。
  - AES-GCM: seal / open。
  - AES-CM: 認証（HMAC-SHA1-80、暗号文と ROC）→ counter mode。HMAC の比較は定数時間で行う。`HMAC_SHA1_FOR_LEGACY_USE_ONLY` と、counter を指定できる `less_safe_encrypt` があることは確かめた。パケットごとの準備の時間は未確認である。
- 受信は 1 パケットごとに「計画 → 認証と復号 → 確定」を終えてから、次のパケットに進む。まとめて受け取っても、この順序を守る。
- 認証か確定で失敗したら、復号した本文を利用者に渡さない。
- 公開するのは、複数パケットをまとめて protect / unprotect する API（Rust、JNI、C ABI）である。結果はパケットごとに返す。

#### 2.5.4 テストと計測

- **JS の回帰**: 既存の `packages/rtp/tests/srtp` を変えずに通す。分ける前の実装を oracle にした property test を `packages/rtp/tests/pbt/srtp/` に足し、順序の入れ替わり・重複・欠落・改ざん・ROC の繰り上がりを混ぜる。
- **Node.js との一致**: Node.js で作った固定の test vector を Rust で読み、バイト単位で比べる。両 profile、SRTP / SRTCP、両方向について、次を含める。
  - CSRC と header extension、padding、空の payload
  - ROC の繰り上がりと、その前後の順序の入れ替わり
  - 再送、改ざん（ヘッダ・本文・タグ）、短すぎるパケット
  - 暗号化されていない SRTCP（E bit = 0）
- **本文を読み戻していないこと**: 鍵導出の後は、protect / unprotect の間に暗号の callback が 1 回も呼ばれないことを、回数で確かめる。
- **計測**: 両 profile・両方向で、1 パケットあたりの時間を、ネイティブの暗号だけの場合と並べて記録する。JS の `SrtpSession` も、変更の前後で測る。

## 3. 技術的なアプローチ（要点）

- **ABI**: handle がないので、セッション ID（`f64`）とライブラリの中のセッション表で状態を持つ。
- **データの向き**: callback は buffer を返せないので、データの流れを一方向にそろえる。
  - host → ライブラリ: export の引数。
  - ライブラリ → host: `poll_output` の戻り値。
- **例外**: ABI の外に出さない。
- **生成**: C ヘッダ・Rust の宣言・encoder / decoder は、profile とスキーマから生成する。手で宣言を書かない。
- **thread**: 1 つの instance は 1 つの thread からだけ呼ぶ。核は呼び出し側の thread でそのまま動かせる形にし、thread への受け渡しは、その上に重ねた任意の層にする（後続プラン 8.3）。
- **性能**: 後続プラン 8.1 の 3 原則に従う。
  - パケットの通り道をネイティブの中に置く。
  - 暗号のために、本文を TS へ読み戻さない。
  - パケットごとに thread をまたがない。
- **SRTP**: ROC・再送検査・IV は TS の 1 か所に置き、JS とネイティブで共有する。Rust には暗号の演算だけを書く。
- **W1**: I/O を持つクラス（`DtlsContext` / `CipherContext`）を、マーカー付きのファイルの引数の型に使わない。使うメンバーだけの構造的な interface で受ける。判定の正は、facade 経由の `--lib`（`npm run sans-io:scriptc`）である。位置のない SC4005 は `-- --bisect dtls` で絞る。
- **マーカー**: 1 行目に置き、空行を挟む。文言は既存のファイルに揃える。

## 4. 制約と注意点

- **作業ツリー**: 試作は一時 worktree か `/tmp` で行い、終わったら消す。アクティブな worktree で checkout / reset / stash をしない（AGENTS.md Do 7）。
- **長い検証**: 前に、リビジョン・未コミットの変更・意図を書き残す（Do 8）。重い検証（`sans-io:scriptc`、各 package の `npm test`、`test:small`）は、`ticket queue-command` で CI と同じキューに投入する。
- **module state**: 製品 facade のセッション表は、ABI の制約による process-wide な状態である。`packages/*/src` には置かない。宣言に理由をコメントする（AGENTS.md Don't）。
- **時刻と乱数**:
  - 時刻は host から `now_ms` で受ける。
  - TURN の nonce やトランザクション ID の乱数は、ライブラリの中の `randomBytes`（`--lib` で通る。後続プラン 4.4）をそのまま使う。
  - 決定的なテストが要るなら、乱数の注入点を検討する（未確認: `TurnServerProtocol` に乱数の注入点があるか）。
- **公開 API**:
  - W1 の `createAlertRecord` は型の拡大だけである。`npm run doc:check` と `npm run test:types --workspace import-test` を通す。
  - N1 と 7-N2 は、npm の公開 API を変えない。7-N3 も変えない（`SrtpReplayWindow` の公開メンバーを含む）。足した関数を公開 barrel に出すかは、`sansio.ts` の規則に合わせて決める。
- **CI**: Rust や JDK が要る検証は、`npm run ci` と `test:small` に入れない（GitHub Actions の CI に toolchain がないため。チケットのコンテナにはある）。Node.js だけで動く生成物の差分検査は入れる。
- **Rust の依存**: 版を固定し、`Cargo.lock` をコミットする。`aws-lc-rs` などのライセンスを確かめ、必要なら `NOTICE` に足す。`native/rust/target` などの生成物は `.gitignore` に足す。
- **鍵**: test vector には、テスト専用の鍵だけを使う。ログと error に、鍵や復号した本文を出さない。
- **erasable syntax**: `enum` とパラメーター プロパティを使わない。製品 facade の `.mts` も同じにする。
- **ログ**: `receive.ts` のログの namespace を変えない。
- **マーカーを外して回避しない**（AGENTS.md Don't）。
- **リリースの版**: 本件では上げない。
- **ホスト依存の既知の失敗**: このホストでは、develop でも落ちるテストがある。失敗が出たら、develop の一時 worktree で切り分ける。
- **推測・未確認の点**:
  - W1 の `--lib` が通るか。
  - 製品 facade の `TurnServerProtocol` が、`--lib` で通るか。smoke の facade では、`turnServerResponse` などで通っている。セッション表と queue を足しても通るかは、まだ試していない。
  - `abi.instance_per_thread` でのビルドと動作（N1 で確かめる）。
  - `quinn-udp` が、多数の相手に送る使い方と、Android / iOS に合うか（2.4.1）。
  - UniFFI 0.33 の JNI 版の生成器の安定性と速度（2.4.3）。試作で使ったのは 0.29 である。
  - SRTP の受信と AES-CM の時間、2.5.1 に分けた後のコードが `--lib` で通るか。試作で通したのは、AES-GCM の送信の計画だけである。
  - Android の実機と iOS での動作（範囲外。Android の arm64 向けのリンクは試作で通った）。

## 5. 完了条件

| # | 条件 | 確認方法 |
| --- | --- | --- |
| 1 | N1: 製品 facade の archive が `scriptc build --lib --profile` で作れる。生成したファイル（C ヘッダ、Rust の宣言、encoder / decoder）がコミットされ、再生成と一致する | 生成スクリプトの検査モード（例: `npm run native:generate:check`）。archive の生成のコマンド |
| 2 | N1: C と Rust の smoke で、STUN の Binding と、TURN の Allocate（401 → 認証 → success、`bind-relay` の出力）が通る。不正な入力で、プロセスが abort せず、エラーの結果のコードが返る。Rust の crate は、呼び出し側の thread でも、駆動 thread を通して複数の thread からでも動く。1 パケットあたりの時間と `abi.instance_per_thread` の可否が記録されている | `npm run native:smoke`（名前は仮）。実行結果と計測値を PR に書く |
| 3 | N1: ABI の規約（ID、結果のコード、出力のエンコード、`reset`、例外、thread、sink）が `native/README.md` に書かれ、後続プラン 8 章と食い違わない | ドキュメントのレビュー |
| 4 | W1: `record/builder.ts`、`alert.ts`、`record/receive.ts` にマーカーが付いている。付けられなかったものは、理由と診断を後続プラン 5 章に記録している | `node tools/sans-io/check.mjs --list`（221 件と、7-N3 で足したファイルの数） |
| 5 | 静的検査、`--lib`、facade の網羅検査が通る | `npm run sans-io:check`、`npm run test:sans-io`、`npm run sans-io:scriptc`（Node 24+。結果の `OK — N marked file(s) …` を PR に書く） |
| 6 | 既存の挙動が変わらない（SRTP は 13 も見る） | `cd packages/dtls && npm test`、`cd packages/ice-server && npm test`、`cd packages/rtp && npm test`、`npm run test:small` |
| 7 | 型と公開 API の整合 | `npm run type`、`npm run test:types --workspace import-test`、`npm run doc` の後の `npm run doc:check` |
| 8 | DTLS のログの namespace が変わらない | `socket.ts` が渡す `debug` をコードレビューで確かめる |
| 9 | 後続プランが更新されている（2.3 の「完了時」の項目） | `npm run sans-io:inventory` の件数が後続プラン 2.2 と一致する |
| 10 | 整形済み | `npm run format`。Rust は `cargo fmt --check` と `cargo clippy` |
| 11 | 7-N2: Rust と Kotlin/JVM の smoke で、loopback の UDP を使った Binding・Allocate・中継が通る。開始・停止・キャンセルを繰り返しても thread と socket が残らない。中継の時間と、JNI 版の生成器との比較が記録されている | `npm run native:smoke`。結果と計測値を PR に書く |
| 12 | 7-N2: Android の AAR が script で作れる。iOS の script と Swift の薄い層がある。Swift のコンパイル、iOS、Android の実機のうち確かめていないものが、「未確認」として `native/README.md` と後続プランに書かれている | AAR を作る script の実行結果。Swift は Linux の container image でのコンパイル結果 |
| 13 | 7-N3: JS の SRTP / SRTCP が、分けた関数の上で今までと同じバイト列・状態・error になる | `cd packages/rtp && npm test`（既存の `tests/srtp` と、足した property test）、`npm run pbt:deep --workspace packages/rtp`、`cd packages/webrtc && npm test` |
| 14 | 7-N3: Rust の protect / unprotect が、2.5.4 の test vector のすべてで Node.js と一致する。protect / unprotect の間に、暗号の callback が呼ばれない | `npm run native:smoke`（回数の検査を含む） |
| 15 | 7-N3: 両 profile・両方向の 1 パケットあたりの時間が、ネイティブの暗号だけの場合と並べて後続プラン 8.2 に記録されている。JS の `SrtpSession` が、変更前より 10% を超えて遅くなっていない（中央値） | 計測の script。値は同じホストで前後を交互に測る |

## 6. 自動レビューの指摘への対応（2026-12-22）

**現在のコードの検証結果と、キューを使わない確認方法は 6.9 にある。** 今回の変更が及ばない検証の結果は 6.8 にある。6.1〜6.7 は、それぞれの時点の記録である。

| 指摘 | 対応 | 回帰テスト |
| --- | --- | --- |
| 1. `stop()` のデッドロック / 2. trap で戻らない | server の thread かを lock の前に判定する。`join` は、終了か trap の通知（`native/rust/src/exit.rs`）の後で、trap していないときだけ行う。`TurnServerDriver` も同じにした | `native/rust/src/server/tests.rs`、`driver.rs` |
| 3. `TurnServerDriver` の出力の消失 | `handle_batch` / `handle_timer` は `&mut Vec<u8>` に追記し、失敗の前の出力を残す | `native/rust/tests/turn_batch.rs`（PBT）、Kotlin の `batchesGiveWhatSingleInputsGive` |
| 4. Kotlin の二重 `close` | 解放後の呼び出しは何もしない。`stats` は閉じた時点の値を返す | `TurnServerLifecycleTest.closedServerAcceptsFurtherCalls` |
| 5. handler の panic | 捕まえて server を続ける。server の thread の panic は `Error::Panicked` の `Stopped` になる | `server/tests.rs` |
| 6. テストのコメント | 説明のない Act / Assert に日本語の説明を足した | — |
| PBT で追加で検出 | Kotlin の `Dispatchers.Unconfined` の collector は native の thread で動き、そこで停止を待つとデッドロックした。イベントを `Dispatchers.Default` から中継する | `TurnServerLifecycleTest` |

検証: `cargo test` / `clippy -D warnings` / `fmt --check`、`native:check`、`native:smoke`（C・Rust・Kotlin、Swift は Linux の Docker）、Android の AAR のビルドが成功した。`packages/*/src` は変えていない。`native:bench` は測り直していない。AES-GCM の測り直しは後続プラン 8.2 にある（負荷の低いホストでは未測定）。

### 6.1 必須検証の完了結果（要件 6・7・13）

確認レビュー（2 回目）で「結果が不明」とされた検証は、すべて完了し、終了コード 0 だった。対象は `c547aa386` で、2026-12-22 12:13〜12:40 (UTC) にキューから実行した。`c547aa386` の後に `packages/`、`native/`、`tools/`、`package.json`、`package-lock.json` の変更はない（`git diff c547aa386 -- packages native tools package.json package-lock.json` が空）。後の変更はこのチケットファイルだけなので、結果は現在のコードにそのまま当てはまる。

| 条件 | コマンド | 結果 | 時間 | ログ |
| --- | --- | --- | --- | --- |
| 6 | `npm run test:small` | 終了コード 0（`sans-io:check` 221 件 OK、`native:check`、全 workspace の test） | 約 13 分 | `test_small.log` |
| 6 | `packages/dtls` の `npm test` | 2753 passed、24 skipped | 400 秒 | `dtls.log` |
| 6 | `packages/ice-server` の `npm test` | 93 passed、chrome-e2e 4 passed | 数秒 | `ice_server.log` |
| 6・13 | `packages/rtp` の `npm test` | 962 passed | テスト 8 秒 | `rtp.log` |
| 13 | `npm run pbt:deep --workspace packages/rtp` | 4200 passed（srtp 1800、jitterBuffer 2100、constructorProps 300）、失敗・flaky 0 | 28 秒 | `pbt_rtp.log` |
| 13 | `packages/webrtc` の `npm test` | 6646 passed、218 skipped | 306 秒 | `webrtc.log` |
| 7 | `npm run type`、`npm run doc:check`、`npm run test:types --workspace import-test` | 終了コード 0 | — | `type.log`、`doc_check.log`、`test_types.log` |

ログはチケットのコンテナの `/tmp/v93/` にあり、終了コードは `pk.result` と `pk2.result` にある（コンテナを作り直すと消える）。

キューを待たずに変更箇所を確かめるときは、次を直接実行できる（12:41 以降に同じコードで実行し、すべて成功）。

| コマンド | 結果 | 時間 |
| --- | --- | --- |
| `npm run sans-io:check` | 221 件 OK | 1 秒未満 |
| `cd packages/rtp && npx vitest run tests/srtp tests/pbt/srtp` | 219 passed | 3 秒 |
| `cd packages/dtls && npx vitest run tests/alert.test.ts tests/record` | 132 passed、1 skipped | 14 秒 |
| `cd packages/ice-server && npx vitest run --config ./vitest.config.mts` | 93 passed | 1 秒 |

### 6.2 確認レビュー（3 回目）の指摘への対応

| 指摘 | 対応 | 回帰テスト |
| --- | --- | --- |
| 1. TCP / TLS の ChannelData の padding | `native/slices/turnServer.mts` の `send-client` で、TCP / TLS のときだけ `padTurnFrame` を通す。`schema.json` と `native/README.md` に、そのまま stream に書けることと、`closeClient` の後に `clientClosed` を渡すことを書いた | `native/tests/pbt/turnStream`、`turn_server.rs` の `relayed_data_keeps_the_frames_of_a_tcp_or_tls_stream`、C の fixture の TCP の 5 手順 |
| 2. IPv6 link-local の応答 | 受信した interface を socket ごとに覚え（上限 1024 件）、送信で使う（`udp.rs` の `Scopes`）。残る制限は README に書いた | `udp.rs` の unit test。2 つの network につないだコンテナで、修正前は 2 つ目の client が timeout し、修正後は両方に届くことを手動で確認した |
| 3. `0.0.0.0` / `::` の relay アドレス | client に知らせるアドレスが未指定なら、`start` が `Error::Config` を返す（Kotlin・Swift では `InvalidConfig`） | `udp_server.rs`、Kotlin の `failedStartReportsWhy` |
| 4. 停止後の `open_relays` | 停止・panic・trap のすべてで 0 に戻す | `udp_server.rs`、`server/tests.rs` |
| 5. `next_timeout` の中の trap | lock の外で読む。trap を注入し、修正前のコードで呼び出しが戻らないことを確かめた | `driver.rs` の `a_trap_in_next_timeout_answers_the_caller` |
| 6. 受信側の `KeyExhausted` | 挙動は変えない。未認証のパケットで鍵の更新を促さないためである。protect だけが返すことを README と各言語の定義に書いた | — |
| Node.js の host との比較で追加で検出（コードの突き合わせ） | 同じ server の relay 同士の通信で、送信元が `external_relay_ip` と違うと permission に合わず捨てられた。`NodeTurnServer` と同じように、送信元を client に知らせたアドレスに読み替える | `udp_server.rs` の `two_relays_of_one_server_reach_each_other_at_the_external_address` |
| 完了条件 15 | 計測ツールが、版ごとに別のプロセスで測るようにした。AES-GCM の送信は SRTP -2.6% / -8.1%、SRTCP +3.6% / +1.6%（2 回の中央値）で、10% 以内である | 後続プラン 8.2 |

PBT は 2 つ足し、`native:check`（`test:small` と CI）に入れた。修正前の facade では、262 件中 229 件が失敗する。

- `turnStream`: TCP / TLS の stream の往復。
- `turnNodeHost`: 本物の socket で動かした `NodeTurnServer` と、製品 facade の差分。UDP / TCP / TLS。

`packages/*/src` は変えていない（`packages` の変更は計測ツールだけ）。最終のコードで実行した結果は次のとおりで、すべて終了コード 0 だった（ログは `/tmp/v93/`）。

| コマンド | 結果 | ログ |
| --- | --- | --- |
| `npm run test:small`（約 17 分） | ice-server 93 + 4、rtp 962、webrtc 6646 passed / 218 skipped など。`native:check` を含む | `r4-small.log` |
| `npm run type` | 成功 | `r4-type.log` |
| `npm run native:smoke`（C・Rust・Kotlin） | 成功。C は 26 手順 | `r3-smoke.log` |
| `npm run native:smoke -- swift`、`npm run native:package -- android` | 成功 | `r4-swift.log`、`r4-android.log` |
| `npm run native:pbt:deep` | 600 件、失敗 0 | `r4-deep.log` |
| ライフサイクル 3000 seed、batch 10000 seed、`--lib` と `udp_server` の 10 回反復 | 成功 | `r4-life.log`、`r4-batch.log`、`r4-stress.log` |
| `cargo clippy -D warnings`、`cargo fmt --check` | 成功 | `r3-clippy.log` |

`test:small` と `type` の後に変えたのは、`packages/rtp/tools/srtpBench.ts` と文書だけである。その後に `native:check` と rtp の `type` を流し直した。`sans-io:scriptc`、`doc:check`、`test:types`、rtp の `pbt:deep` は、対象のコードが変わっていないので再実行していない（6.1）。

キューを待たずに確かめるときは、`npm run native:check`（約 15 秒）と、`cd native/rust && cargo test --locked --workspace`（archive は `npm run native:build` で作る）を直接実行できる。

### 6.3 確認レビュー（4 回目）の指摘への対応

| 指摘 | 対応 | 回帰テスト |
| --- | --- | --- |
| 1. IPv6 の表記が違うと、peer から client への中継が捨てられる | アドレスを受け取る 4 つの入口で、表記をそろえてから比べる（`native/slices/turnServer.mts` の `TurnSession.address`、`packages/ice-server/src/stun/ip.ts` の `canonicalIpAddress`）。zone ID は外し、IPv4-mapped は IPv4 にする。アドレスでない文字列は `WERIFT_RESULT_INVALID_ARGUMENT` にする。`bufferToIpAddress` は最長の 0 の連続を縮め、Node.js の表記と一致させた（`NodeTurnServer` でも起きていた）。受け付ける形と出力の形は `schema.json` と `native/README.md` に書いた | PBT の `ipText`・`turnAddress`、`turnNodeHost` に IPv6 を追加、Rust の `an_address_may_be_written_in_any_form`・`an_ipv6_client_and_peer_reach_each_other`、Kotlin の `ipv6AddressesOfTheJvmAreFound` |
| 1 の修正中に検出 | `ipAddressToBuffer` が、`::2:3:4:5:6:7:8` のように先頭の `::` が 1 個の 0 を表す表記で、最後の語を落としていた。直した | `ipText` |
| 2. 複数の listener で client が混ざる | 「1 つのセッションにつなぐ listener は、transport ごとに 1 つ」という制約を、README・`schema.json`・`weriftrs.h`・Rust / Kotlin / Swift の説明に書いた。接続 ID は加えていない | — |
| 3. `srtpNew` の長さ | key と salt の長さを検査し、合わなければ 0 と理由を返す | `native/tests/srtp.test.mts` |
| 3. `getBit` の `startIndex` | 0〜7 の外は `RangeError` にした | `bits.test.ts` |
| 3. `advertised_source` の bind | 調べた結果を 5 秒、1024 件まで覚える。送信元の IP を変え続けられた場合は、これまでどおり packet ごとに調べる | `a_source_address_is_looked_up_once_for_a_while` |
| 3. コメントと KDoc | `build.gradle.kts` の参照先、`step` の `data` の寿命、テストの Act / Assert の説明を直した | — |
| 4. develop からある 3 点 | このチケットでは直さず、後続プラン 6.2 の候補に書いた | — |

修正前のコードで新しいテストが落ちることも確かめた。

- slice だけを戻すと、`turnAddress` は全件、`turnNodeHost` は IPv6 の seed の全件、`srtp.test.mts` の 2 件が失敗する。
- `ip.ts` を戻すと、`ipText` は 71 件中 55 件が失敗する。
- `fd00:0:0:1::2` を持つコンテナの実 socket で、修正前の `UdpTurnServer` は peer のデータが client に届かず timeout し、修正後は届いた（`WERIFT_NATIVE_TEST_IPV6` でアドレスを渡す）。`::1` は 0 の連続が 1 か所なので、このテストは修正前でも通る。

最終のコードで実行した結果は次のとおり（ログは `/tmp/v94/`）。`doc:check` 以外は終了コード 0 だった。

| コマンド | 結果 | ログ |
| --- | --- | --- |
| `npm run test:small`（約 14 分） | ice-server 164 + 4、dtls 2753、rtp 962、webrtc 6646 passed / 218 skipped、native 467 など | `f-small.log` |
| `npm run type`、`npm run test:types --workspace import-test` | 成功 | `f-type.log`、`f-types.log` |
| `npm run sans-io:scriptc` | 221 ファイル、blocker 0 | `f-scriptc.log` |
| `npm run doc:check` | **終了コード 1**。`getBit` の説明を変えた 2 ファイルが未コミットの差分として出る。再生成した内容を入れてあり、もう一度 `npm run doc` を流しても変わらない。コミット後の `doc:check` は未確認 | `f-doc.log`、`f-doc2.log` |
| `npm run native:check`、`native:smoke`（C・Rust・Kotlin）、`-- swift`、`native:package -- android` | 成功 | `f-check.log`、`f-smoke.log`、`f-swift.log`、`f-android.log` |
| `npm run native:pbt:deep`、ice-server の `pbt:deep` | 900 件と 300 件、失敗 0 | `f-deep.log`、`f-deepice.log` |
| `cargo clippy -D warnings`、`cargo fmt --check`、ライフサイクル 3000 seed | 成功 | `f-clippy.log`、`f-fmt.log`、`f-life.log` |

表記をそろえる処理は、最初の形では中継 1 件あたり約 0.2 µs 増えた。結果をセッションごとに覚えるようにして、修正前と同じ範囲に戻した（7 回の中央値。呼び出し側の thread で client → peer 1.71 → 1.67 µs、peer → client 1.75 → 1.54 µs。差は負荷のぶれの範囲、`bench2.log`）。

iOS と Android の実機は未確認のままである。

### 6.4 確認レビュー（5 回目）の指摘への対応

| 指摘 | 対応 | 回帰テスト |
| --- | --- | --- |
| 1. `ip_nonlocal_bind=1` のホストで、外部の送信元を自分の relay と取り違える | bind の試行をやめ、有効な interface の一覧（`getifaddrs`）と比べる（`native/rust/src/local_ips.rs`）。一覧は、relay の port からの packet が来たときに、1 秒に 1 回まで取り直す。6.3 の「送信元の IP ごとに 5 秒、1024 件まで覚える」処理はなくなり、送信元の IP を変え続けられても、調べる回数は増えない。取得に失敗したら読み替えない。判定は、一覧を引数に取る関数 `advertised_source` に分けた | PBT `only_a_relay_of_this_host_gets_the_advertised_address`（`NodeTurnServer` の規則と比べる）、`local_ips.rs` の 3 件、`a_stranger_at_the_port_of_a_relay_has_no_permission`（Docker で実行する。手順は `native/README.md`） |
| 2. IPv4-mapped の peer に返信が届かない | `NodeTurnServer` は同じ操作で両方向に届くことを実 socket で確かめた。このため、protocol で拒否せず、slice を Node.js に合わせた。IPv6 の client の relay に来た IPv4 の peer は、client が指定した `::ffff:a.b.c.d` として照合する（`TurnSession.peerAddress`）。`UdpTurnServer` は、IPv4 だけの relay socket からもこの宛先に送れる | `native/tests/turnMappedPeer.test.mts`（Node.js の host と facade）、`turnAddress` に mapped の peer を追加、Rust の `an_ipv6_client_reaches_an_ipv4_peer` |
| 3. `passwordAlgorithms` を Kotlin・Swift で設定できない | UniFFI の `TurnServerConfig` に、省略できる `passwordAlgorithms` を足した（最後のフィールドなので、既存の呼び出しは変わらない） | Rust・Kotlin・Swift に 1 件ずつ |
| 3. `srtp.rs` の「no payload is copied」 | 「本文を読み戻さない」に直した。計画の関数がパケットを受け取ることも書いた | — |
| 4. develop からある 3 点 | 変えていない（後続プラン 6.2 の候補） | — |

修正前のコードで新しいテストが落ちることも確かめた。

- `ip_nonlocal_bind=1` のコンテナで、修正前の `UdpTurnServer` は、permission のない `198.51.100.7` のデータを client に届けた。修正後は捨て、同じ port の自分のアドレスからのデータは届いた。
- slice だけを戻すと、`turnAddress`（203 件）と `turnMappedPeer`（2 件）で、合わせて 73 件が失敗する。

`NodeTurnServer` との差が 1 つ残る。`relay_ip` が特定のアドレスのとき、Node.js はこのホストの別のアドレスも relay と見なすが、native は見なさない。relay はそのアドレスからしか送らないので、native の判定のほうが狭く、中継は失われない。

最終のコードで実行した結果は次のとおりで、すべて終了コード 0 だった（ログは `/tmp/v95/`）。

| コマンド | 結果 |
| --- | --- |
| `npm run native:check` | 469 passed |
| `npm run native:smoke`（C・Rust・Kotlin）、`-- swift`、`npm run native:package -- android` | 成功 |
| `npm run native:pbt:deep` | 900 件、失敗 0 |
| `cargo clippy -D warnings`、`cargo fmt --check`、`npm run sans-io:check` | 成功 |
| 送信元の読み替えの PBT 300 万 seed、ライフサイクル 1000 seed | 成功 |

`packages/*/src` は変えていないので、`test:small` の package のテスト、`sans-io:scriptc`、`doc:check`、E2E は再実行していない。中継の時間は、修正前後を交互に 5 回測った中央値で差がなかった（`bench.txt`）。iOS と Android の実機は未確認のままである。

#### 6.4.1 修正の再確認（2026-12-23）

`6b936f689..805f02fd9` の差分を、README・`schema.json`・上の表、および `NodeTurnServer` と突き合わせた。説明との食い違いも、native だけに欠ける処理も見つからなかった。コードは変えず、README に次の 2 点を足した。

- 自分の socket で動かす host（`TurnSession` など）も、relay 同士の通信では送信元を読み替える必要がある。
- `::` で待つときに IPv4 の相手とも通信できるかは、`net.ipv6.bindv6only` に従う。1 にしたコンテナでは、`UdpTurnServer` の `an_ipv6_client_reaches_an_ipv4_peer` が timeout し、`NodeTurnServer` も `::` の listener で IPv4 の client に応答しなかった（0 ではどちらも成功）。両方の host で同じなので、挙動は変えていない。

コードは `805f02fd9` のままで、次を実行した。すべて終了コード 0 だった（ログは `/tmp/v96/`）。

| コマンド | 結果 |
| --- | --- |
| `npm run native:check` | 469 passed |
| `npm run sans-io:check` | 221 ファイル |
| `npm run native:smoke`（キュー） | C 26 手順、Rust は失敗 0、Kotlin 15 件 |
| `ip_nonlocal_bind=1` のテスト（README の Docker の手順） | 1 passed |

Rust の fmt・clippy、Swift、Android、`native:pbt:deep`、package のテスト、`sans-io:scriptc`、`doc:check` は、コードを変えていないので再実行していない。

### 6.5 確認レビュー（6 回目）の指摘への対応

指摘のとおり、`planRtcpProtection` は SRTCP index `0x7fffffff` の次に 0 へ戻り、同じ SSRC・鍵の IV を再利用していた。6.3・6.4 では develop からある挙動として変えていなかったが、ここで直した。

- **rtp**: 最後の index を使った後は `SrtcpIndexOverflowError` を投げ、状態を変えない。`0x7fffffff` は最後の 1 回として使える。ほかの SSRC には影響しない。`encryptRTCP` も同じ計画を使う。`setIndex` も剰余で小さい index に戻っていたので、0〜`0x7fffffff` の外は `RangeError` にした。
- **native**: facade がこのエラーを `keyExhausted` にする。Rust・Kotlin・Swift は、既存の `KeyExhausted` としてそのまま受け取る。説明は「ROC または SRTCP index」に直した。
- **webrtc**: コードは変えていない。`sendRtcp` の呼び出し元は、どれも例外を捕まえてログに出す。使い切った SSRC の RTCP は送られなくなる。werift は鍵を自動では更新しない。
- 後続プラン 6.2 の候補から、この項目を消した。

回帰テストは次のとおり。

- `srtcp.test.ts`: 両 profile で、最後の index までは復号でき、その後は拒否し続けること。`setIndex` の範囲。
- PBT `srtp`: 使い切った後の拒否と、SSRC と index の組が 2 度使われないこと。使い切りが実際に起きたことも数える。
- `native/tests/srtp.test.mts`: facade が `keyExhausted` を返し続けること。

修正前の `src` では、rtp の 28 件と native の 2 件が失敗した。ABI から index は設定できないので、コンパイル済みのライブラリは、最初の index を `0x7ffffffd` にした `/tmp` の複製で確かめた。両 profile で 2 回成功し、その後の 3 回は Rust の `SrtpError::KeyExhausted` になった。この確認は常設のテストにはしていない。

検証の結果は次のとおりで、最終の終了コードはすべて 0 だった（キューで実行。ログは `/tmp/v97/`）。`native:check` は、1 回目に新しいテストの型エラーで失敗し、型注釈を足して再実行した。

| コマンド | 結果 |
| --- | --- |
| `npm run native:check` | 471 passed（ほかに tools のテスト 6 件） |
| `npm run native:smoke`（C・Rust・Kotlin）、`-- swift`、`npm run native:package -- android` | 成功 |
| `cargo clippy -D warnings`、`cargo fmt --check` | 成功 |
| `test:small` の中身（`sans-io:check`、`test:sans-io`、`native:check`、全 workspace の `test`） | 分けて並行に実行し、すべて成功 |
| `npm run pbt:deep`（rtp の全スイート）、`npm run native:pbt:deep` | 失敗 0 |
| `npm run sans-io:scriptc` | 221 ファイル、blocker 0 |
| `npm run type`、`test:types`、`doc:check` | 成功 |

ブラウザの E2E（`npm run e2e`）は実行していない。iOS と Android の実機は未確認のままである。

#### 6.5.1 `native:check` と `native:smoke` の完了結果（2026-12-23）

7 回目の確認レビューでは、コードの不具合の指摘はなかった。`native:check` がキュー待ちで終わらず、`native:smoke` も未実施だったことが懸念とされた。そこで、6.5 の修正を含む `edb951dc6`（未コミットの変更なし）で、両方をキューに入れて最後まで実行した。どちらも終了コード 0 で、コードは変えていない（ログは `/tmp/v98/check.log` と `/tmp/v98/smoke.log`）。

| 確認できていなかった点 | コマンド | 結果 |
| --- | --- | --- |
| 生成物 | `npm run native:check` | 生成ファイル 6 件、fixture 26 手順、SRTP の vector 328 行が、すべて最新 |
| facade の property test | 同上（型検査も含む） | 471 passed、tools のテスト 6 passed |
| C の実動作 | `npm run native:smoke` | 26 手順、失敗 0 |
| Rust の実動作 | 同上 | 55 passed、失敗 0、ignored 1（`ip_nonlocal_bind=1` のテスト。Docker で実行する。今回は未実行、前回の結果は 6.4.1） |
| Kotlin/JVM の実動作 | 同上 | 15 件すべて PASSED |

実行時間は `native:check` が 12 秒、`native:smoke` が 14 秒で、残りはキューの待ち時間である。

### 6.6 確認レビュー（8 回目）の指摘への対応

修正が必要な問題はないという結果だった。任意の提案のうち、このチケットで作った説明の不一致だけを直した。ライブラリの挙動は変えていない。

- **IPv4-mapped の例外**: Swift の `TurnSession` に、IPv6 の client が IPv4 の peer を指定したときは、`sendRelay` の宛先が `::ffff:a.b.c.d` になることを書いた。
- **時刻は 0 以上**: Swift・Kotlin・Rust・C ヘッダ・README で、「どの monotonic clock でもよい」を改めた。負の時刻で渡した入力は処理されず、エラーになる。Kotlin と README には、`System.nanoTime()` は起点との差を渡すことも書いた。Kotlin の `misuseThrowsAndKeepsTheSession` に、負の時刻の入力が例外になることを足した。
- **別チケットに回すもの**: ICE のテストのメモリ枯渇（develop からある不具合。優先）は、再現方法と PBT の案を後続プラン 6.2 の候補に足した。原因は調べていない。nonce の上限と、dual-stack の `NodeTurnServer` の 443 は、すでに同じ表にある。

`npm run native:check`（471 passed）、`npm run native:smoke`（C 26 手順、Rust、Kotlin 15 件）、`-- swift`、`cargo fmt --check`、`cargo clippy -D warnings`、`cargo doc` は、すべて終了コード 0 だった（ログは `/tmp/v98/`）。`packages/*` は変えていないので、package のテスト・`sans-io:scriptc`・`doc:check` は再実行していない。Android 向けのビルドと E2E も実行していない。iOS と Android の実機は未確認のままである。

### 6.7 確認レビュー（9 回目）の指摘への対応

| 指摘 | 対応 |
| --- | --- |
| 1. `native:package -- ios` が simulator のビルドで必ず失敗する | target の名前を、Rust の名前（`aarch64-apple-ios-sim`）に統一した。`native:build` の引数・出力先・`cargo --target` が同じ名前になるので、`build.rs` は変えずに archive を見つけ、案内のコマンドもそのまま動く。scriptc の名前（`aarch64-apple-ios-simulator`）は、`tools/native/build.mjs` の `CROSS_TARGETS` から scriptc に渡すときだけ使う。未知の target は、directory を作る前に断る。README に、`rustup target add` が要ることも書いた |
| 1 のテスト（提案 2） | `generate.test.mjs` に、全 target の表のテストを足した（`native:check` に入る）。Rust と scriptc の名前の対応、package に使う target がすべて表にあること、出力先と `build.rs` が探す directory の一致を確かめる |
| 2. 鍵の使い切りの error を class で判別できない | `SrtcpIndexOverflowError` と `SrtpRolloverCounterOverflowError` を `srtp/error.ts` に移し、`werift-rtp` から export した。生成文書と changelog も更新した。テストは公開の入口から import する |
| 3. nonce の上限 | 変えていない（後続プラン 6.2 の候補。別チケット） |

iOS のビルドは macOS でしかできないので（scriptc も、iOS の archive は darwin の host だけで作る）、このコンテナでは次の範囲を確かめた。**実際の XCFramework のビルドは未確認のままである。**

- `ios()` の手順を、`cargo`・`npx`・`xcodebuild` を代役にして最後まで通した。代役の `cargo` は、target を `rustc --print target-list` で調べ、本物の `build.rs` を動かす。修正前は simulator で `could not find specification for target "aarch64-apple-ios-simulator"` になり、修正後は `xcodebuild -create-xcframework` まで進んだ。この代役は常設のテストにはしていない。
- scriptc 0.6.0 の本体の説明に `aarch64-apple-ios` と `aarch64-apple-ios-simulator` があり、simulator の runtime package の triple は `arm64-apple-ios15.0.0-simulator` だった。

次を実行し、すべて終了コード 0 だった（ログは `/tmp/v99/`）。

| コマンド | 結果 |
| --- | --- |
| `npm run native:check` | 471 passed、tools のテスト 7 passed |
| `npm run native:smoke`、`-- swift`、`npm run native:package -- android` | 成功 |
| rtp / webrtc の `npm test` | 965 passed / 6646 passed（218 skipped） |
| `npm run pbt:deep`（rtp）、`npm run native:pbt:deep` | 失敗 0 |
| `npm run sans-io:scriptc`、`npm run test:sans-io` | 221 ファイル、blocker 0 |
| `npm run type`、`test:types` | 成功 |
| `npm run doc` | 2 回の出力が一致。`doc:check` は未コミットの `doc/` があると失敗するため、代わりにこれで確かめた |

ほかの package のテスト（dtls、ice、ice-server、sctp、common）は、変更が及ばないので再実行していない。`npm run e2e` も実行していない。iOS と Android の実機は未確認のままである。

### 6.8 develop の取り込み後の検証（2026-12-23）

10 回目の確認レビューでは、コードの不具合の指摘はなかった。`native:check` がキュー待ちで終わらなかったことが非承認の理由である。同じ時期に develop（`09e274a6d`）の取り込みが始まり、`packages/rtp/src/rtp/rtp.ts` などが変わったので、6.7 までの結果は現在のコードのものではなくなった。そこで、取り込み後の内容で検証をやり直した。

- **対象**: `413588cb3` に develop の `09e274a6d` を取り込んだ作業ツリー（tree `acabcde997fe7c0495d6a4c81637822b86d032e2`）。検証の間に変えたのは文書（`docs/`、`native/README.md`、`reviews/`）だけである。取り込みは `b2eb432b4`、文書は `c54282786` としてコミットされ、文書以外はこの tree と一致する。
- **現在の HEAD に使えるかの確かめ方**: `git diff acabcde997fe HEAD -- packages native tools package.json package-lock.json` に、文書以外の差分がなければ使える。
- **コードの変更**: ない。レビューの懸念 3（error class が公開の入口にない）は、`packages/rtp/src/index.ts` の `export * from "./srtp/error"` で、6.7 のときに解消している。

すべて終了コード 0 だった（ログは `/tmp/v100/`）。

| 条件 | コマンド | 結果 | 時間 |
| --- | --- | --- | --- |
| 1・6 | `npm run native:check` の 6 つの手順（並列に直接実行） | 生成物・fixture・vector は最新、型は成功、471 passed、tools のテスト 7 passed | 9 秒 |
| 2・11・14 | `npm run native:smoke`（C・Rust・Kotlin/JVM） | 成功 | 24 秒 |
| 12 | `npm run native:smoke -- swift`、`npm run native:package -- android`、`-- jvm` | 成功 | 16 秒、54 秒、7 秒 |
| 4・5 | `npm run sans-io:check`、`npm run sans-io:scriptc` | 221 件 OK、blocker 0、`--lib` の archive 7 個 | 1 秒、142 秒 |
| 6・13 | `npm test --workspace packages/rtp`、`packages/webrtc` | 1591 passed / 7405 passed（218 skipped） | 15 秒、310 秒 |
| 13 | `npm run pbt:deep --workspace packages/rtp`、`npm run native:pbt:deep` | srtp 1800 件、native 900 件など、失敗・flaky 0 | 36 秒、15 秒 |
| 7 | `npm run type:all`、`npm run test:types --workspace import-test`（webrtc の build の後） | 成功 | 42 秒、17 秒 |
| 7 | `npm run doc:check`、`npm run lint:imports`（`c54282786`） | 成功 | 1 分未満 |
| 6 | common・ice-server・sctp の Vitest（直接実行） | 100 / 164 / 685 passed | 最長 6 秒 |
| 6 | `npm test --workspace packages/dtls`（`c54282786`） | 2753 passed（24 skipped） | 410 秒 |
| — | `npm run e2e`（Chrome、`c54282786`） | 94 passed と 43 passed（DTLS） | 115 秒 |
| 9 | `npm run sans-io:inventory` | 件数が変わったので、後続プラン 2.2 と 5.1 を更新した（472 件、A 20、B 7、C 67、D 145） | 19 秒 |
| 10 | `cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings` | 成功 | 66 秒 |

6.7 の iOS と同じく「このコンテナで動かせない経路」に誤りがないかも、次の範囲で調べた。誤りは見つからなかった。常設のテストにはしていない。

- Rust の 2 つの crate を、`aarch64-apple-ios`、`aarch64-apple-ios-sim`、`aarch64-apple-darwin` 向けに `cargo clippy -D warnings` で検査した。C のコンパイラーは代役なので、`aws-lc` のビルドとリンクは含まない。
- `NetworkChanges.swift` を、`Network` を同じ宣言の代役にして `swift:6.2-noble` でコンパイルした。

キューを待たずに変更箇所を確かめるときは、次を直接実行できる（同じ内容で実行し、すべて成功）。

| コマンド | 結果 | 時間 |
| --- | --- | --- |
| `npm run native:check` の手順ごと: `native:generate:check`、`native:fixtures:check`、`native:vectors:check`、`native:type`、`test:native-tools`、`test:native-pbt` | 471 passed ほか | 最長 9 秒 |
| `cd packages/rtp && npx vitest run --retry=0 tests/srtp tests/pbt/srtp` | 222 passed | 6 秒 |
| `cd packages/rtp && npx vitest run --retry=0 tests/rtp/packet.test.ts tests/pbt/headerExtensionForm` | 633 passed | 3 秒 |
| `cd packages/dtls && npx vitest run --retry=0 tests/record tests/alert` | 132 passed、1 skipped | 15 秒 |
| `cd packages/ice-server && npx vitest run --retry=0 tests/pbt/ipText` | 71 passed | 2 秒 |

未実行・未確認: `packages/ice` の全テスト（このブランチも、今回取り込んだ develop の差分も、`packages/ice` を変えていない）、ice-server の chrome-e2e、Firefox の E2E、`ip_nonlocal_bind=1` のテスト（前回の結果は 6.4.1）、`native:bench`。XCFramework の実際のビルドと、iOS・Android の実機は未確認のままである。

### 6.9 zone ID の指摘への対応と検証（2026-12-23）

**指摘**: `canonicalIpAddress` と `ipAddressToBuffer` が、zone を付けたままの文字列を `isIPv6` で検査していた。このため、`fe80::1%rmnet_data0`・`%pdp_ip0`・`%br_lan` のように `_` などを含む zone の付いたアドレスを拒否した。「zone ID は無視する」という `native/schema.json` と `native/README.md` の契約に反する。

**対応**

- `packages/ice-server/src/stun/ip.ts`: 最初の `%` より前を返す `withoutZone` を作り、両方の関数で `isIPv6` の検査の前に使う。空の zone（`fe80::1%`）も受け取る。IPv4 に付いた zone、`%` の前が空か壊れている文字列は、今までどおり拒否する。`isIPv6` と `isIpV6Address` は変えていない。
- テスト: `spellIpv6` の zone を、空白・`/`・`:` を除く印字可能な ASCII の乱数（1〜15 文字）と、実際の interface 名にした。固定の例も足した（ipText 8 件、facade の 4 つの入口で出力を比べる 4 件、Kotlin の `anyZoneIsIgnored`）。
- `native/README.md` と changelog に、zone の名前はどの文字を含んでいてもよいことを書いた。

**修正前後の比較**（追加したテストは同じ。`--retry=0`）

| テスト | 修正前の `ip.ts` | 修正後 |
| --- | --- | --- |
| ice-server の Vitest | 58 failed、114 passed | 172 passed |
| native の `turnAddress` | 203 failed、4 passed | 207 passed |
| Kotlin の `anyZoneIsIgnored` | 失敗（ほかの 15 件は成功） | 成功 |

**検証**

- **対象**: `ce4ff8822` に今回の変更を加えた作業ツリー（tree `871fac7fea2ff9f1317316e8fea823b410689d35`）。検証の後に変えたのは、このチケットだけである。検証の間に develop の取り込みはなかった。
- **現在の HEAD に使えるかの確かめ方**: `git diff 871fac7fea2f HEAD -- packages native tools package.json package-lock.json` が空なら使える。

すべて終了コード 0 だった（ログは `/tmp/v101/`）。

| コマンド | 結果 | 時間 |
| --- | --- | --- |
| `npm run native:smoke`（archive を作り直す） | C 26 手順、Rust 55 passed（1 ignored）、Kotlin 16 件 | 33 秒 |
| `npm run sans-io:scriptc` | 221 件、blocker 0、`--lib` の archive 7 個 | 55 秒 |
| `npm run native:pbt:deep` | `turnAddress`・`turnStream`・`turnNodeHost` の計 900 件、失敗・flaky 0 | 15 秒 |
| `npm run pbt:deep --workspace packages/ice-server` | 300 件、失敗・flaky 0 | 5 秒 |
| `npm test --workspace packages/ice-server`（chrome-e2e を含む） | 172 passed、chrome-e2e 4 passed | 6 秒 |
| `npm test --workspace packages/ice` | 3492 passed（15 skipped） | 32 秒 |
| webrtc の `vitest run ./tests`（3 つの shard に分けて並行） | 7405 passed（218 skipped） | 最長 136 秒 |
| `npm run type`、`npm run doc:check` | 成功 | 45 秒、13 秒 |

`packages/ice` は ice-server の STUN のコーデックを通して `ip.ts` を使うので、ice と、その上の webrtc も実行した。

キューを使わずに確かめられるコマンド（直接実行し、すべて終了コード 0）は次のとおり。

| コマンド | 結果 | 時間 |
| --- | --- | --- |
| `cd packages/ice-server && npx vitest run --config ./vitest.config.mts` | 172 passed | 2 秒 |
| `npm run native:check` | 生成物 6 件・fixture 26 手順・vector 328 行は最新、型は成功、475 passed、tools のテスト 7 passed | 13 秒 |
| `npm run sans-io:check` | 221 件 OK | 2 秒未満 |

**6.8 の結果を使うもの**: 6.8 の tree からの差分は、`packages`・`native`・`tools`・`package.json`・`package-lock.json` の範囲では、`packages/ice-server` の `src/stun/ip.ts` と `tests/pbt/ipText`、`native/README.md`、`native` のテスト 2 件だけである（`git diff --name-only acabcde997fe -- …` で確認）。

- rtp・dtls・sctp・common のテストと、rtp の `pbt:deep`: `ip.ts` を使わない。
- Rust の fmt・clippy、Swift のソースのテスト: Rust と Swift のソースは変えていない。
- Chrome の E2E（`npm run e2e`）: `ip.ts` を通るが、今まで受け取っていたアドレスの結果は変わらない。

**未実行・未確認**: 今回の archive での `native:smoke -- swift` と `native:package`（android、jvm）、`npm run e2e`、Firefox の E2E、`ip_nonlocal_bind=1` のテスト（前回の結果は 6.4.1）、`native:bench`。XCFramework の実際のビルドと、iOS・Android の実機は未確認のままである。

### 6.10 Swift と Kotlin のラッパーの動作確認（2026-12-23）

Linux で、2 つのラッパーをネイティブライブラリにつないで実行した。製品のコードは変えていない。

| 対象 | コマンド | 結果 |
| --- | --- | --- |
| Kotlin（JVM） | `npm run native:smoke -- kotlin` | 16 件成功 |
| Swift（`swift:6.2-noble` のコンテナ） | `npm run native:smoke -- swift` | 9 件成功。続けて 20 回流しても、すべて成功 |

Kotlin には、認証付きの Allocate と中継のテストが既にあった。Swift は認証前の応答までしか確かめていなかったので、次の 3 件を足した（`native/swift/Tests/WeriftTests`）。

- `testAllocateAndRelayOverUDP`: 実際の UDP で、認証、Allocate、permission、両方向の中継、イベント、停止を確かめる。
- `testChannelRelaysAndExpires`: `TurnSession` で、ChannelBind、両方向の中継、有効期限による relay の終了を確かめる。
- `testZoneIsIgnored`: zone の付いた IPv6 の client に、zone のないアドレスで応答する（6.9 の修正）。

Swift のラッパーをわざと壊した複製で、足したテストが失敗することも確かめた（`relayBound` の ID の取り違え、停止以外のイベントの欠落）。

**未確認のまま**: Android と iOS の実機・エミュレーター、XCFramework の実際のビルド、Apple だけで使う `NetworkChanges.swift` と、Android だけで使う `NetworkChanges.kt` の動作。
