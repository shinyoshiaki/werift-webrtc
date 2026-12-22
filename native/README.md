# werift native library

`packages/*/src` のうち `// werift:sans-io` マーカー付きのプロトコルコードを、scriptc のライブラリモード（`scriptc build --lib`）で静的ライブラリにし、Rust・Kotlin・Swift から使えるようにしたものである。方針と計測は `docs/design/sans-io-followup-plan.md` の 8 章にある。npm の公開物には入らない。

## 構成

| パス | 内容 |
| --- | --- |
| `profile.json`、`schema.json` | ABI の唯一の定義。export の一覧と、出力・設定のバイナリ形式 |
| `entry.mts`、`slices/*.mts` | 製品 facade。縦切り（機能単位）ごとに 1 つの module |
| `generated/`、`include/werift_native.h`、`rust/src/generated/`、`kotlin/**/generated/`、`swift/**/Generated/` | `npm run native:generate` の生成物。手で直さない |
| `rust/` | Rust の crate `werift`。ライブラリの呼び出し、thread、UDP の I/O |
| `rust/ffi/` | crate `werift-ffi`。Kotlin と Swift の入口（JNI、C ABI `include/weriftrs.h`、UniFFI） |
| `rust/uniffi-bindgen/` | UniFFI の生成器を、`werift-ffi` と同じ版で動かすためのもの |
| `kotlin/` | Kotlin の薄い層。`jvm`（Linux x64 の jar）と `android`（arm64 の AAR）が同じソースを使う |
| `swift/` | Swift の薄い層。`native:package` が `build/swift` に package を組み立てる |
| `smoke/` | 各言語の smoke |
| `build/` | archive、UniFFI の生成物、jar / AAR など（コミットしない） |

動作を保証するのは、Rust の crate を通した使い方だけである。C ABI（`include/werift_native.h`）を直接使うときは、次の「ABI の規約」をすべて利用者が守る。

## コマンド

リポジトリのルートで実行する。

| コマンド | 内容 | 要るもの |
| --- | --- | --- |
| `npm run native:generate` | `profile.json` / `schema.json` から生成物を作る | Node.js |
| `npm run native:check` | 生成物と fixture の差分、型、生成器のテスト（`test:small` と CI に入る） | Node.js |
| `npm run native:build` | `build/host/libwerift_native.a` を作る | Node.js 24+、scriptc（`npx` が取得する） |
| `npm run native:smoke` | archive を作り、C・Rust・Kotlin/JVM の smoke を回す。`-- c rust` で選べる | 上に加えて `cc`、Rust 1.90、JDK 17、Gradle 8.14 |
| `npm run native:smoke -- swift` | Swift の層を Linux でコンパイルしてテストする | Docker（`swift:6.2-noble`、約 5 GB） |
| `npm run native:package -- jvm` | `build/kotlin/jvm/libs/` に jar を作る | JDK 17、Gradle |
| `npm run native:package -- android` | `build/kotlin/android/outputs/aar/` に arm64 の AAR を作る | Android SDK 36、NDK 27、`cargo-ndk`、zig 0.15.2 |
| `npm run native:package -- ios` | `build/swift` に、XCFramework を含む Swift package を作る | macOS、Xcode |
| `npm run native:bench` | 1 パケットあたりの時間を測る | 同上 |
| `npm run native:fixtures` | C の smoke の期待値を、Node.js で動かした製品 facade から記録し直す | Node.js |

`native:smoke` 以降は toolchain が要るので、CI には入れていない。

## ABI の規約

### 初期化と thread

- archive は `abi.instance_per_thread` でビルドする。**1 つの thread に 1 つの独立した instance** があり、セッションは作った thread からしか使えない。
- 各 thread で、最初に `werift_sink` を登録し、`werift_init` を呼ぶ。`werift_init` をもう一度呼ぶと、その thread のセッションと戻り値はすべて消える。
- 次に `werift_schema_hash` を `WERIFT_SCHEMA_HASH` と比べる。違えば、ヘッダと archive の版が食い違っているので使わない。
- thread を終えても、その instance の定数など約 160 KB は戻らない（scriptc 0.6.0 に破棄の関数がない）。thread を短い間隔で作り直す使い方は避ける。
- UI の thread や、共有の thread pool（coroutine、Swift concurrency）から呼ばない。致命的なエラーのとき、その thread が止まるためである（下の「例外と sink」）。

### セッション ID

- `*_new` は `double` の ID を返す。`0` は失敗で、理由は `werift_last_error` で読む。
- `*_free` で捨てる。捨てた ID を使うと `WERIFT_RESULT_UNKNOWN_SESSION` が返る。

### 結果のコード

`double` を返す入力の関数は、次を返す。

| 値 | 意味 |
| --- | --- |
| 0 以上 | 成功。`*_poll_output` で取り出せる出力の件数 |
| -1 `WERIFT_RESULT_FAILED` | プロトコルのコードが例外を投げた。出力に `error` が積まれている。セッションは使い続けられる |
| -2 `WERIFT_RESULT_UNKNOWN_SESSION` | ID のセッションがない |
| -3 `WERIFT_RESULT_INVALID_ARGUMENT` | 引数が範囲外（時刻が負か非有限、port が 65535 を超える、未知の transport）。何も処理していない |

受け取った datagram が壊れているのはエラーではなく、`ignored` の出力になる。

### 時刻と timer

- 時刻は host が `now_ms`（ミリ秒、単調増加）で渡す。ライブラリは時計を読まない。
- 入力を渡すたびに `*_poll_timeout` を読み、その時刻に `*_timer` を呼ぶ。負の値なら timer は要らない。

### 出力のエンコード

- `*_poll_output` は出力を 1 件ずつ返す。空なら、もう出力はない。入力を渡すたびに、空になるまで取り出す。
- 形式は `schema.json` にある。`u8` の種類の番号の後に、フィールドを定義の順に並べる。
  - 整数は big-endian の固定長、`f64` は big-endian の IEEE 754、`bool` と enum は `u8`。
  - `string`（UTF-8）と `bytes` は、`u32` の長さが前に付く。
  - `T?` は、有無を表す `u8`（0 / 1）が前に付く。`T[]` は、`u32` の件数が前に付く。
- `*_new` の `config` と、まとめて渡す入力（batch）も同じ形式である。batch は、エンコードを区切りなしに並べたものになる。
- encoder と decoder は同じ定義から作って一緒に配る。版の違う組み合わせは扱わない。

### 戻り値のメモリと `werift_reset`

`string` / `bytes` の戻り値はライブラリの領域を指し、`werift_reset` か `werift_init` を呼ぶまで有効である。読み終えたら `werift_reset` を呼ぶ。呼ばなければ解放されず、増え続ける。

### 例外と sink

- facade はすべての例外を捕まえて結果のコードに変える。入力が原因で sink が呼ばれることはない想定である（壊したメッセージの fuzz で確かめている。`rust/tests/turn_server.rs`）。
- 内部のエラーや、ABI の契約違反（ありえない長さなど）は致命的な trap になり、sink が 1 回呼ばれる。**sink が戻ると、プロセスが abort する**。
- Rust の crate の sink は、呼び出し側にエラー（`Error::Trapped`）を返してから、その thread を止めたままにする。その thread のセッションはすべて失われる。新しい thread で作り直せば、使い続けられる。
- 止めた thread が持っていた資源は戻らない。

## 性能の規約

- パケットごとに thread をまたがない。またぐときは、まとめて渡す（`TurnServerDriver::handle_batch`）。
- 計測値は後続プランの 8.2 に記録する。比べるときは、同じホストで前後を交互に測る。

## Rust の crate

- `Library::load()` で、その thread の instance を得る。`Send` でないので、別の thread には移せない。同じ thread で 2 つ目を作ると `Error::AlreadyLoaded` になる。
- `TurnServer`: 呼び出し側の thread でそのまま動く核。時刻と入力を渡し、出力を受け取る。
- `TurnServerDriver`: 核を専用の thread で動かし、どの thread からも使えるようにしたもの。
- `UdpTurnServer`: UDP の socket と timer まで含めた server。1 本の thread が、受信・処理・送信・timer をすべて行う。`stop`（または破棄）が戻った時点で、thread は終わり、socket はすべて閉じている。
  - Linux と Android では `recvmmsg` / `sendmmsg` でまとめて送受信する。ほかの環境では 1 件ずつになる。
  - イベントは relay の開閉や停止などで、パケットごとには出さない。server の thread で呼ぶので、すぐに戻ること。

## Kotlin と Swift

2 つの入口があり、どちらも同じ native library（`werift-ffi`）を使う。

| 用途 | Kotlin | Swift | 中身 |
| --- | --- | --- | --- |
| server を動かす（制御） | `TurnServer`、`withTurnServer` | 同じ名前 | UniFFI。パケットは言語の側に出てこない |
| 自分の socket で動かす（データ） | `TurnSession` | `TurnSession` | Kotlin は JNI と direct `ByteBuffer`、Swift は `weriftrs.h` |

- `withTurnServer` は、block が終わるか、失敗するか、キャンセルされると server を止める。`start` の途中でキャンセルしても何も残らない。
- `events` は Kotlin では `Flow`、Swift では `AsyncStream` で、読むのは 1 か所だけにする。`Stopped` の後に終わる。読まないと、古いものから捨てる（1024 件）。
- `TurnSession` は、作った thread からしか使えない。別の thread からの呼び出しは、解放も含めてエラーになる。coroutine の dispatcher や Swift の task ではなく、専用の thread で使う（ライブラリの内部エラーで、その thread が止まるため）。
- データの詰め方は `schema.json` の `TurnInput` / `TurnOutput` で、読み書きのコードも生成する。Kotlin で出力の `ByteBuffer` は次の呼び出しまで有効である。
- `networkChanged` は回線の変化を知らせる入口で、`followNetworkChanges` が `ConnectivityManager`（Android）と `NWPathMonitor`（Apple）につなぐ。TURN server では件数を数えるだけである。
- `TurnCredential` はパスワードを持つ。Kotlin の `toString` と Swift の文字列化に現れるので、ログに出さない。

### 確認の状況

| 対象 | 状況 |
| --- | --- |
| Kotlin/JVM（Linux x64） | smoke が通る（loopback の Binding・Allocate・中継、開始・停止・キャンセルの反復、JNI） |
| Swift（Linux） | `swift:6.2-noble` でコンパイルし、テストが通る（loopback の Binding、認証なしの Allocate への 401、反復、C ABI） |
| Android（arm64） | AAR のビルドまで。**実機・エミュレーターでは未確認** |
| iOS | **未確認**。`native:package -- ios` は実行したことがない。`NetworkChanges.swift` はコンパイルもしていない |
