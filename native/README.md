# werift native library

`packages/*/src` のうち `// werift:sans-io` マーカー付きのプロトコルコードを、scriptc のライブラリモード（`scriptc build --lib`）で静的ライブラリにし、Rust・Kotlin・Swift から使えるようにしたものである。方針と計測は `docs/design/sans-io-followup-plan.md` の 8 章にある。npm の公開物には入らない。

## 構成

| パス | 内容 |
| --- | --- |
| `profile.json`、`schema.json` | ABI の唯一の定義。export の一覧と、出力・設定のバイナリ形式 |
| `entry.mts`、`entry.sctp.mts`、`slices/*.mts` | 製品 facade。縦切り（機能単位）ごとに 1 つの module。`entry.sctp.mts` は SCTP を足したもの |
| `generated/`、`include/werift_native.h`、`rust/src/generated/`、`kotlin/**/generated/`、`swift/**/Generated/` | `npm run native:generate` の生成物。手で直さない |
| `rust/` | Rust の crate `werift`。ライブラリの呼び出し、thread、UDP の I/O |
| `rust/ffi/` | crate `werift-ffi`。Kotlin と Swift の入口（JNI、C ABI `include/weriftrs.h`、UniFFI） |
| `rust/uniffi-bindgen/` | UniFFI の生成器を、`werift-ffi` と同じ版で動かすためのもの |
| `kotlin/` | Kotlin の薄い層。`jvm`（Linux x64 の jar）と `android`（arm64 の AAR）が同じソースを使う |
| `swift/` | Swift の薄い層。`native:package` が `build/swift` に package を組み立てる |
| `smoke/` | 各言語の smoke |
| `tests/` | Node.js だけで動く、製品 facade のテスト（大半は property test） |
| `build/` | archive、UniFFI の生成物、jar / AAR など（コミットしない） |

動作を保証するのは、Rust の crate を通した使い方だけである。C ABI（`include/werift_native.h`）を直接使うときは、次の「ABI の規約」をすべて利用者が守る。

## コマンド

リポジトリのルートで実行する。

| コマンド | 内容 | 要るもの |
| --- | --- | --- |
| `npm run native:generate` | `profile.json` / `schema.json` から生成物を作る | Node.js |
| `npm run native:check` | 生成物と fixture・test vector の差分、型、生成器のテスト、製品 facade の property test（`test:small` と CI に入る） | Node.js |
| `npm run native:pbt:deep` | `tests/pbt` の property を多くの seed で回す（オプションは `packages/pbt/README.md`） | Node.js |
| `npm run native:build` | `build/host/libwerift_native.a` を作る。`-- --target <Rust の target 名>` なら `build/<target>/` に作る。`--with-sctp` を付けると、SCTP を含む archive をその下の `sctp/` に作る（下の「SCTP」） | Node.js 24+、scriptc（`npx` が取得する） |
| `npm run native:smoke` | archive を作り、C・Rust・Kotlin/JVM の smoke を回す。`-- c rust` で選べる | 上に加えて `cc`、Rust 1.90、JDK 17、Gradle 8.14 |
| `npm run native:smoke -- swift` | Swift の層を Linux でコンパイルしてテストする | Docker（`swift:6.2-noble`、約 5 GB） |
| `npm run native:package -- jvm` | `build/kotlin/jvm/libs/` に jar を作る | JDK 17、Gradle |
| `npm run native:package -- android` | `build/kotlin/android/outputs/aar/` に arm64 の AAR を作る | Android SDK 36、NDK 27、`cargo-ndk`、zig 0.15.2 |
| `npm run native:package -- ios` | `build/swift` に、XCFramework を含む Swift package を作る | macOS、Xcode、`rustup target add aarch64-apple-ios aarch64-apple-ios-sim` |
| `npm run native:bench` | 1 パケットあたりの時間を測る。TURN と SRTP は既定の archive で、SCTP は `--with-sctp` の archive で測る。SCTP を同じ手順で Node.js で測るのは `node --import ./tools/node-ts/register.mjs native/tests/benchSctp.mts` | 同上 |
| `npm run native:bench:layouts -- <比較元の worktree> [example] [秒数] [example の引数]` | 変更の前後の時間を比べる。両方を、関数の並びを変えて 12 通りずつリンクし、交互に動かして、配置の中央値を比べる。数 % の差はリンクの配置だけでも出るので、前後の判断にはこれを使う。TURN を呼び出し側の thread で測るなら `/tmp/base bench_turn 60 calling-thread` | 上に加えて `lld`。比較元には `node_modules` が要る |
| `cargo run --release --example bench_sessions -- <udp\|driver> <セッション数> <件数>`（`rust/` で） | 複数のセッションのスループット・遅延・CPU 時間・メモリ・thread 数を測る。`bench_workers -- <上限> …` はプールの上限を変える。`leak` は残るメモリを測る | archive、Rust |
| `npm run native:vectors` | SRTP の test vector を、Node.js の `packages/rtp` から記録し直す | Node.js |
| `npm run native:fixtures` | C の smoke の期待値を、Node.js で動かした製品 facade から記録し直す | Node.js |

`native:smoke` の Rust のテストは、SCTP なしの workspace 全体と、feature `sctp` の両方で動く。`native:smoke` 以降は toolchain が要るので、CI には入れていない。

`UdpTurnServer` が外部の送信元を自分の relay と取り違えないことは、どのアドレスでも bind できる環境（`net.ipv4.ip_nonlocal_bind=1`）で確かめる。`native:smoke` には入っていないので、`rust/src/server.rs` の `advertised_source` か `rust/src/local_ips.rs` を変えたら、archive を作ってから次を実行する。

```sh
cd native/rust
test=$(cargo test --locked --test udp_server --no-run 2>&1 | sed -n 's/.*Executable.*(\(.*\))/\1/p')
docker run --rm --network none --sysctl net.ipv4.ip_nonlocal_bind=1 -v "$PWD/$test:/test:ro" swift:6.2-noble /test --ignored
```

## ABI の規約

### 初期化と thread

- archive は `abi.instance_per_thread` でビルドする。**1 つの thread に 1 つの独立した instance** があり、セッションは作った thread からしか使えない。
- 各 thread で、最初に `werift_sink` を登録し、`werift_init` を呼ぶ。`werift_init` をもう一度呼ぶと、その thread のセッションと戻り値はすべて消える。
- 次に `werift_schema_hash` を `WERIFT_SCHEMA_HASH` と比べる。違えば、ヘッダと archive の版が食い違っているので使わない。
- thread を終えても、その instance の定数など約 51 KiB（SCTP を含む archive では約 123 KiB）は戻らない（scriptc 0.6.0 に破棄の関数がない）。thread を短い間隔で作り直さず、専用の thread を使い回す。セッションは `*_free` で終えれば、いくつ作り直しても増えない。Rust の `UdpTurnServer` と `TurnServerDriver` は、下の「ワーカープール」が使い回す。
- UI の thread や、共有の thread pool（coroutine、Swift concurrency）から呼ばない。致命的なエラーのとき、その thread が止まるためである（下の「例外と sink」）。

### セッション ID

- `*_new` は `double` の ID を返す。`0` は失敗で、理由は `werift_last_error` で読む。SRTP の master key と salt の長さが profile に合わないときも失敗になる。
- `*_free` で捨てる。捨てた ID を使うと `WERIFT_RESULT_UNKNOWN_SESSION` が返る。

### 結果のコード

`double` を返す入力の関数は、次を返す。

| 値 | 意味 |
| --- | --- |
| 0 以上 | 成功。TURN の入力では、`*_poll_output` で取り出せる出力の件数。SCTP では 0 で、`werift_sctp_send` だけは送信の ID（1 以上） |
| -1 `WERIFT_RESULT_FAILED` | プロトコルのコードが例外を投げた。出力に `error` が積まれている。セッションは使い続けられる |
| -2 `WERIFT_RESULT_UNKNOWN_SESSION` | ID のセッションがない |
| -3 `WERIFT_RESULT_INVALID_ARGUMENT` | 引数が範囲外（時刻が負か非有限、port が 65535 を超える、未知の transport、IP アドレスでない文字列）。何も処理していない |

受け取った datagram が壊れているのはエラーではなく、TURN では `ignored` の出力になる。SCTP では `WERIFT_RESULT_FAILED` と `error` の出力になり、association はそのまま使える。

### 時刻と timer

- 時刻は host が `now_ms`（ミリ秒、単調増加、0 以上）で渡す。負の時刻で渡した入力は処理されず、`INVALID_ARGUMENT` になる。JVM の `System.nanoTime()` は負にもなるので、起点との差を渡す。ライブラリは時計を読まない。
- 入力を渡すたびに `*_poll_timeout` を読み、その時刻に `*_timer` を呼ぶ。負の値なら timer は要らない。

### 出力のエンコード

- `*_poll_output` は出力を 1 件ずつ返す。空なら、もう出力はない。入力を渡すたびに、空になるまで取り出す。
- 形式は `schema.json` にある。`u8` の種類の番号の後に、フィールドを定義の順に並べる。
  - 整数は big-endian の固定長、`f64` は big-endian の IEEE 754、`bool` と enum は `u8`。
  - `string`（UTF-8）と `bytes` は、`u32` の長さが前に付く。
  - `T?` は、有無を表す `u8`（0 / 1）が前に付く。`T[]` は、`u32` の件数が前に付く。
- `*_new` の `config` と、まとめて渡す入力（batch）も同じ形式である。batch は、エンコードを区切りなしに並べたものになる。
- encoder と decoder は同じ定義から作って一緒に配る。版の違う組み合わせは扱わない。

### アドレスと listener

- 入力の IP アドレスは、IPv4 / IPv6 のどの表記でもよい（`::` の有無と位置、大文字、先頭の 0）。ライブラリが 1 つの表記にそろえてから、メッセージの中のアドレスと比べる。
  - zone ID は無視する。IPv6 の `%` 以降をすべて捨てるので、zone の名前はどの文字を含んでいてもよい（`fe80::1%eth0`、`fe80::1%rmnet_data0`）。IPv4 には付けられない。link-local の相手へ返す interface は、host が覚える。
  - IPv4-mapped の IPv6（`::ffff:192.0.2.1`）は、IPv4 として扱う。dual-stack の socket で受けた IPv4 の相手を、そのまま渡せる。
- 出力の IP アドレスは、そろえた後の表記である。入力に渡した文字列と同じとは限らないので、接続を探すときは、文字列ではなくアドレスとして比べる。IPv4-mapped でしか送れない socket では、IPv4 のアドレスを戻してから送る。
  - 例外は IPv6 の client の peer である。IPv6 の client は IPv4 の peer を IPv4-mapped でしか指定できないので、`sendRelay` の宛先は `::ffff:192.0.2.1` のままになる。IPv4 だけの relay socket から送るときは、IPv4 に直す。peer から届いた packet は、どちらの表記で渡してもよい。
- 同じ server の relay 同士の通信では、`relayPacket` に渡す送信元を、その relay の `relayBound` で知らせたアドレスに、host が読み替える。client は相手をそのアドレスで許可しているためである。`UdpTurnServer` は自分で行う。自分の socket で動かす host は、port と IP の両方が自分の relay のものであるときだけ読み替える（条件は「Rust の crate」の `UdpTurnServer` を参照）。
- client は、transport とアドレス・port だけで見分ける。**1 つのセッションにつなぐ listener は、transport ごとに 1 つにする**。複数の listener で待つなら、listener ごとにセッションを分ける。1 つにまとめると、同じアドレスから別の listener に来た client が混ざる。

### TCP / TLS の client

- 入力は、受信した chunk をそのまま渡す。どこで切れていてもよい。
- `sendClient` の `data` は、そのまま stream に書ける。ChannelData は 4 バイト境界まで padding 済みである（RFC 8656 12.5）。UDP の ChannelData には padding を付けない。
- `closeClient` を受けたら接続を閉じる。自分で閉じたときも、相手が閉じたときも、`clientClosed` を渡す。渡さなければ、その client の allocation が期限まで残る。
- 正しさは、出力をつないだ stream の分割と、Node.js の `NodeTurnServer` との比較で確かめる（`tests/pbt`）。

### 戻り値のメモリと `werift_reset`

`string` / `bytes` の戻り値はライブラリの領域を指し、`werift_reset` か `werift_init` を呼ぶまで有効である。読み終えたら `werift_reset` を呼ぶ。呼ばなければ解放されず、増え続ける。

### 例外と sink

- facade はすべての例外を捕まえて結果のコードに変える。入力が原因で sink が呼ばれることはない想定である（壊したメッセージの fuzz で確かめている。`rust/tests/turn_server.rs`）。
- 内部のエラーや、ABI の契約違反（ありえない長さなど）は致命的な trap になり、sink が 1 回呼ばれる。**sink が戻ると、プロセスが abort する**。
- Rust の crate の sink は、呼び出し側にエラー（`Error::Trapped`）を返してから、その thread を止めたままにする。その thread のセッションはすべて失われる。新しい thread で作り直せば、使い続けられる（プールは、上限の範囲で自動的に作り直す）。
- 止めた thread が持っていた資源は戻らない。

## 性能の規約

- パケットごとに thread をまたがない。またぐときは、まとめて渡す（`TurnServerDriver::handle_batch`）。
- パケットの本文を、暗号のために TS へ渡して読み戻さない（下の「SRTP」）。
- 計測値は後続プランの 8.2 に記録する。比べるときは、同じホストで前後を交互に測る。

## SRTP

1 パケットを「計画 → 暗号 → 確定」の順に処理する。ROC・SRTCP index・再送の window と IV の計算は TS にあり、本文の暗号化・復号・認証は Rust（`aws-lc-rs`）がその場で行う。

| 手順 | export | 内容 |
| --- | --- | --- |
| 計画 | `werift_srtp_plan_*` | `SrtpPlan`（結果、ヘッダの長さ、ROC、packet index、IV）を返す。送信では状態を進める。受信では再送と長さを調べるだけで、状態を変えない |
| 暗号 | host | 認証に失敗したら、確定を呼ばずに捨てる |
| 確定（受信だけ） | `werift_srtp_commit_*` | padding と再送をもう一度調べ、ROC と window を進める。`SrtpStatus.ok` 以外なら、復号した本文を捨てる |

- 受信は 1 パケットずつ確定まで終える。計画だけを先にまとめると、同じまとまりの中の重複を見逃す。
- 鍵導出の AES だけは、`werift_callback` で登録した `hostCrypto` と `hostCryptoRead` が計算する。登録は thread（instance）ごとで、`werift_init` をまたいで残る。callback の中からライブラリを呼ぶと致命的な trap になる。
- session key は `werift_srtp_session_keys` で渡す。暗号の鍵を作ったら `werift_reset` を呼ぶ。鍵と復号した本文は、ログにもエラーにも出さない。TS の側の鍵は、セッションを解放しても、メモリが使い回されるまで消えない。
- Rust・Kotlin・Swift の `SrtpSession` は、この手順をまとめたものである。等間隔に並べた複数のパケットを 1 回で処理し、結果はパケットごとに、新しい長さか、負の理由で返す。1 件が失敗しても続ける。
- `keyExhausted` は、その SSRC で ROC（SRTP）か 31-bit の index（SRTCP）を使い切ったことを示す。続けると同じ鍵で IV を再利用するので、新しい鍵でセッションを作り直す。返すのは protect だけである。ROC を使い切った後の番号に見える受信パケットは `failed` になる。まだ認証していないので偽造と区別できず、鍵の更新のきっかけにしてはいけないためである。
- 正しさは、Node.js で記録した `smoke/srtp_vectors.txt`（`npm run native:vectors`、テスト専用の鍵）と、Rust の出力をバイト単位で比べて確かめる。

## SCTP

SCTP の association 1 つを 1 つのセッションとして動かす。プロトコルは JS の `werift-sctp` と同じ `SctpAssociation`（`packages/sctp/src/sctp.ts`）で、`slices/sctp.mts` は ID・型の変換・例外の処理だけを持つ。DTLS は含まない。host が DTLS で運び、**認証した相手のパケットだけを渡す**（後続プラン 6.2 の「SCTP の長さ 0 のパラメータ」）。

- **既定の archive には入らない。** 使うときは `npm run native:build -- --with-sctp` で作り、Rust では feature `sctp` を有効にする（`werift = { …, features = ["sctp"] }`）。含めると、SCTP を使わないセッションにも影響する。TURN の中継は呼び出し側の thread で約 6% 遅くなり、終えた thread ごとに残るメモリは約 51 KiB から約 123 KiB に増える（計画書 8.2）。Kotlin / Swift のパッケージは SCTP の API を持たないので、既定の archive を使う。
- `werift_sctp_start` は両側で呼ぶ。`SctpConfig` の `client` が真の側が INIT を送る。閉じた association への `start` は何もしない。
- 接続前の `reset_streams` は、接続したときに送る。
- 入力（`packet`・`send`・`reset_streams`・`timer`・`abort`・`start`）のたびに、`werift_sctp_poll_output` を空になるまで呼び、出力を 1 件ずつ処理してから次を取り出す。`packet` は取り出すときに作られる。`connected` の `state` を受けてすぐに送ったメッセージは、ハンドシェイクを終えるパケットに同乗する。
- `werift_sctp_poll_timeout` が過ぎた時刻を返すのは、SACK を返す必要があるときである。すでに届いているパケットを先に渡すと、1 つの SACK で済む。
- `werift_sctp_send` は ID を返し、`sendResult` が 1 回だけ届く。`sent` はネットワークに渡したことを示し、相手に届いたことは示さない。`abandoned` は `lifetime` で一度も送らずに諦めたもの、`discarded` は association が先に閉じたもの。
- 接続前の `send` は接続まで待たせ、接続したときに送る（`sendResult` もそのときに届く）。
- 長さ 0 の `send` は何も送らない。すぐに `sent` が届くが、相手には何も届かない。範囲外の `stream_id` は、長さ 0 でも `WERIFT_RESULT_INVALID_ARGUMENT` になる。
- 送信のキューに上限はない。`sendResult` を待っている件数か量を host が制限する。
- `lifetime`（ms）と `max_retransmits` は、負なら制限なし。両方とも、相手が PR-SCTP に対応しているときだけ効く。
- リセットの完了（`outgoing` の `streamReset`）を待たずに、同じ stream へ `send` してよい。相手がリセットを受け入れるまで送らずに待たせ、その後に送った順で届ける。待つ間も `lifetime` は進む。`sendResult` は送ったときに届き、association が先に閉じれば `discarded` になる。相手が応答しない、または拒否し続けるときは、再送の上限で association が閉じる。
- `reset_streams` の引数は、stream ID（big-endian の `u16`）を並べたものである。相手が受け入れると `streamReset` が届く。相手から来たリセットの stream で自分も送っていれば、自分の向きもリセットする（DataChannel を閉じる手順、RFC 8831）。同じ stream のリセットが、両方の向きや 2 回以上で通知されることがある。
- DCEP（DataChannel の開始）は含まない。`message` の `ppid` が 50 のものが DCEP である。
- 入力が `WERIFT_RESULT_FAILED` を返したときの `error` は、その入力が失敗する前に起こした出力（届いたメッセージなど）の後に出る。
- 正しさは、JS の `SCTP`（現在のものと、分割前に凍結したもの）と、損失・重複・入れ替えのある経路でつないで確かめる（`tests/pbt/sctpInterop`）。Rust どうしでは `rust/tests/sctp.rs` で確かめる。

## Rust の crate

- `Library::load()` で、その thread の instance を得る。`Send` でないので、別の thread には移せない。同じ thread で 2 つ目を作ると `Error::AlreadyLoaded` になる。
- `TurnServer`: 呼び出し側の thread でそのまま動く核。時刻と入力を渡し、出力を受け取る。
- `TurnServerDriver`: 核をワーカーの thread で動かし、どの thread からも使えるようにしたもの。`handle_batch` が途中の入力で失敗しても、それまでの出力は `out` に残る（server の状態は進んでいるので、実行する）。
- `SrtpSession`: SRTP / SRTCP の protect / unprotect。`Library` と同じ thread で使う。
- `SctpSession`（feature `sctp`）: SCTP の association。`Library` と同じ thread で使い、`poll` に渡した closure で出力を 1 件ずつ読む。出力は session が持つバッファにコピーしてから渡すので、closure の中でほかの session を使える。driver・UDP の I/O・Kotlin / Swift の API はまだない。
- `UdpTurnServer`: UDP の socket と timer まで含めた server。1 本のワーカーが、受信・処理・送信・timer をすべて行う。`stop`（または破棄）が戻った時点で、socket はすべて閉じ、`Stopped` が届いている（同時に trap したときだけ、`Stopped` は少し遅れうる）。ワーカーの thread は次のセッションのために残る。
  - Linux と Android では `recvmmsg` / `sendmmsg` でまとめて送受信する。ほかの環境では 1 件ずつになる。
  - client に知らせる relay のアドレスは、`external_relay_ip`、なければ `relay_ip` である。それが `0.0.0.0` / `::` なら、起動は `Error::Config` になる。
  - 同じ server の relay 同士の通信では、送信元を、client に知らせたアドレスに読み替える（`NodeTurnServer` にもある処理）。読み替えるのは、port が開いている relay のもので、IP がこのホストのものであるときだけである。`relay_ip` が `0.0.0.0` / `::` なら、有効な interface の一覧（`getifaddrs`、1 秒ごとに取り直す）と比べる。一覧を取れないときは読み替えない。
  - `listen` や `relay_ip` が `::` のとき、IPv4 の相手とも通信できるかは OS の設定に従う（Linux では `net.ipv6.bindv6only=0` のときだけ。`NodeTurnServer` の UDP も同じ）。
  - IPv6 link-local の相手には、最後に受信した interface から返す。相手は socket ごとに 1024 件まで覚え、超えると古いものから忘れる。まだ何も送ってきていない link-local の peer へは、interface が分からないので、届くとは限らない。同じアドレスと port が 2 つの link にあると、区別できない。
  - イベントは relay の開閉や停止などで、パケットごとには出さない。ワーカーの thread で呼び、その間は同居するセッションもすべて待つので、すぐに戻ること。
  - handler の中の `stop` と破棄は、別の server や driver のものでも、停止を頼むだけで戻る。handler の中の開始（`start`、`spawn`）と `handle_batch` は `Error::OnWorkerThread` になる。再起動は別の thread から行う。
  - handler から、同じワーカーのセッションを止めたり使ったりする別の thread を待たない（デッドロックする）。
  - `Stopped` は 1 回だけで、最後に届く。handler の panic は捕まえて、server は動き続ける。server の処理の panic は `Error::Panicked`、trap は `Error::Trapped` になる。

### ワーカープール

`UdpTurnServer` と `TurnServerDriver` は、`WorkerPool` のワーカー（1 つの instance を持つ、長寿命の thread）で動く。thread を作り直すたびにメモリが残るのを防ぐためである。`start` / `spawn` はプロセスに 1 つの既定のプールを使い、`start_on` / `spawn_on` は渡したプールを使う。

- **割り当て**: ワーカーは最初に必要になったときに作る。新しいセッションは、空いているワーカー、新しいワーカー（上限まで）、セッション数が最少のワーカーの順に入る。通信量は見ない。入った後は移動しない。
- **上限**: `max_workers`（既定は `available_parallelism()`）と、`max_replacements`（既定は同じ値）。作る thread の総数は、この合計を超えないので、`max_replacements` は失われたワーカーを作り直せる数になる（まだ作っていない枠は、0 でも使われる）。既定のプールの上限は、最初に使う前に `WorkerPool::configure_process` で 1 回だけ変えられる。プールの状態は `stats()` で見る。
- **多重化すると、障害も共有する**: `max_workers` を超えて同じワーカーに入ったセッションは、1 つの trap ですべて失われる。設定の誤りや panic は、そのセッションだけを終える。
- **trap**: そのワーカーは止めたままにし、以後は使わない。作り直しの上限に達すると、残りのワーカーに多重化する。1 本も残っていなければ、開始は `Error::NoWorker` になる。
- **待ち時間**: 1 回の番で処理する量には上限がある（UDP は 32 件の batch を 4 socket 分、driver は 32 件）。開始と停止などの命令も、1 周に 32 件までである。1 つのセッションに大量の packet や巨大な batch が来ても、開始と停止が集中しても、同居するセッションと timer は進む。`stop` は、同居するセッションの番と handler が終わるのを待つことがある。
- **プールの破棄**: 作ったプールをすべて捨てると、最後のセッションの後にワーカーの thread が終わる。1 本あたり約 51 KiB（SCTP を含むと約 123 KiB）は戻らないので、プールを短い間隔で作り直さない。既定のプールは、プロセスの終了まで残る。
- 呼び出し側の thread で動く `Library`・`TurnServer`・`SrtpSession`・`SctpSession` と、Kotlin / Swift の `TurnSession`・`SrtpSession` は、プールを使わない。

## Kotlin と Swift

2 つの入口があり、どちらも同じ native library（`werift-ffi`）を使う。

| 用途 | Kotlin | Swift | 中身 |
| --- | --- | --- | --- |
| server を動かす（制御） | `TurnServer`、`withTurnServer` | 同じ名前 | UniFFI。パケットは言語の側に出てこない |
| 自分の socket で動かす（データ） | `TurnSession` | `TurnSession` | Kotlin は JNI と direct `ByteBuffer`、Swift は `weriftrs.h` |
| SRTP / SRTCP（データ） | `SrtpSession` | `SrtpSession` | 同上 |

- server の thread は、プロセスの全 server で共有する（上の「ワーカープール」）。上限は `configureWorkerPool` で、最初の server を開始する前と `workerPoolStats` を呼ぶ前に、1 回だけ変えられる。既定は CPU の数で、モバイルに適した値は確かめていない。
- `withTurnServer` は、block が終わるか、失敗するか、キャンセルされると server を止める。`start` の途中でキャンセルしても何も残らない。
- `events` は Kotlin では `Flow`、Swift では `AsyncStream` で、読むのは 1 か所だけにする。`Stopped` の後に終わる。読まないと、古いものから捨てる（1024 件）。読む側は native の thread の上では動かない。
- Kotlin の `TurnServer` は、`close` の後も呼べる。`close` / `stop` / `networkChanged` は何もせず、`stats` は閉じた時点の値を返す。
- `TurnSession.step` が途中の入力で失敗すると例外になり、それまでの出力は次の `step` で受け取る。
- `TurnSession` と `SrtpSession` は、作った thread からしか使えない。別の thread からの呼び出しは、解放も含めてエラーになる。coroutine の dispatcher や Swift の task ではなく、専用の thread で使う（ライブラリの内部エラーで、その thread が止まるため）。
- データの詰め方は `schema.json` の `TurnInput` / `TurnOutput` で、読み書きのコードも生成する。Kotlin で出力の `ByteBuffer` は次の呼び出しまで有効である（`List` を返す `step` の `data` も同じ）。残すならコピーする。
- `networkChanged` は回線の変化を知らせる入口で、`followNetworkChanges` が `ConnectivityManager`（Android）と `NWPathMonitor`（Apple）につなぐ。TURN server では件数を数えるだけである。
- `TurnServerConfig` の `passwordAlgorithms` は、client に示す鍵の作り方で、省略すると SHA-256、MD5 の順になる。空にすると、この機能を拒否する client（werift-ice 0.29.3 以前）も使える。
- `TurnCredential` はパスワードを持つ。Kotlin の `toString` と Swift の文字列化に現れるので、ログに出さない。

### 依存とライセンス

バイナリを配るときは、次のライセンスの表示が要る。werift はまだ native のバイナリを配っていない。

| 依存 | ライセンス |
| --- | --- |
| `aws-lc-rs` / `aws-lc-sys`（暗号） | ISC、Apache-2.0、MIT、BSD-3-Clause など |
| `uniffi`（制御用の入口） | MPL-2.0 |
| `mio`、`libc`、`jni-sys` と、その依存 | MIT（多くは Apache-2.0 も選べる） |
| scriptc の runtime（archive に入る） | Apache-2.0 |
| JNA（Kotlin） | Apache-2.0 か LGPL-2.1 |

### 確認の状況

| 対象 | 状況 |
| --- | --- |
| Kotlin/JVM（Linux x64） | smoke が通る（loopback の Binding・Allocate・中継、IPv6 の peer、開始・停止・キャンセルの反復、thread の共有、JNI、SRTP） |
| Swift（Linux） | `swift:6.2-noble` でコンパイルし、テストが通る（loopback の Binding・Allocate・中継、開始・停止・キャンセルの反復、thread の共有、C ABI、SRTP） |
| Android（arm64） | AAR のビルドまで。**実機・エミュレーターでは未確認** |
| iOS | **未確認**。`native:package -- ios` は実行したことがない。Linux で確かめたのは次の 2 つだけである。Rust の 2 つの crate の Apple 向けの型検査と clippy（`aarch64-apple-ios`、`aarch64-apple-ios-sim`、`aarch64-apple-darwin`。C のコンパイラーは代役なので、`aws-lc` のビルドとリンクは含まない）と、`Network` を同じ宣言の代役にした `NetworkChanges.swift` のコンパイル |
