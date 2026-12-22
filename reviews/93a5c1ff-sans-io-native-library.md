---
ide:
  viewer: review-document
  version: 1
  title: "Sans-I/O ネイティブライブラリ（N1・W1・7-N2・7-N3）の解説"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    ".": "677c52177d48cd5069a086a4db1936af412cbf20"
---
## 1. 概要

`// werift:sans-io` 付きのプロトコルコードを、Rust・Kotlin・Swift から使えるネイティブライブラリにする最初の段です。`native/` を新設し、TURN / STUN server と SRTP / SRTCP の 2 つの縦切りを、ABI の定義・コード生成・Rust の crate・言語バインディングまで通しました。npm の公開物で挙動が変わるのは、dtls の record 層（型を広げた）と rtp の SRTP（処理を分割し、受信を軽くした）です。

対象は `develop` との分岐点 `b9c4b6271` から `677c52177` まで（141 ファイル、+19233 / -255）です。多くは `native/` の新規コード、テスト、生成物です。

### 全体マップ

<style>
.f93 text{font:12px var(--review-mono);fill:currentColor}
.f93 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f93 .new rect{stroke:var(--review-success);stroke-width:2}
.f93 .same{stroke:var(--review-muted);fill:none}
.f93 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f93 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f93 [data-review-link]{cursor:pointer}
.f93 [data-review-link]:hover rect,.f93 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f93" viewBox="0 0 700 250" role="img" aria-label="変更の全体マップ">
<defs><marker id="m93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">packages/*/src</text><text x="20" y="57">① dtls  ④ rtp srtp</text></g>
<g class="box new"><rect x="250" y="20" width="200" height="46" rx="6"/><text x="260" y="39">native/slices</text><text x="260" y="57">② セッション表と ABI</text></g>
<g class="box new"><rect x="490" y="20" width="200" height="46" rx="6"/><text x="500" y="39">scriptc --lib</text><text x="500" y="57">werift_native の archive</text></g>
<g class="box new"><rect x="490" y="110" width="200" height="46" rx="6"/><text x="500" y="129">native/rust</text><text x="500" y="147">③ thread・I/O  ④ 暗号</text></g>
<g class="box new"><rect x="250" y="110" width="200" height="46" rx="6"/><text x="260" y="129">rust/ffi</text><text x="260" y="147">③ JNI・C ABI・UniFFI</text></g>
<g class="box new"><rect x="10" y="110" width="200" height="46" rx="6"/><text x="20" y="129">kotlin / swift</text><text x="20" y="147">③ 薄い層</text></g>
<path class="added" d="M210 43H250" marker-end="url(#m93)"/>
<path class="added" d="M450 43H490" marker-end="url(#m93)"/>
<path class="added" d="M590 66V110" marker-end="url(#m93)"/>
<path class="added" d="M490 133H450" marker-end="url(#m93)"/>
<path class="added" d="M250 133H210" marker-end="url(#m93)"/>
<text x="10" y="190">矢印はコードが組み込まれ、使われる向き</text>
<line class="same" x1="10" y1="225" x2="34" y2="225"/><text x="40" y="229">変わらない</text><line class="removed" x1="150" y1="225" x2="174" y2="225"/><text x="180" y="229">消えた経路</text><line class="added" x1="290" y1="225" x2="314" y2="225"/><text x="320" y="229">足した経路・部品</text>
</svg>

| 章 | 内容 | 既存の利用者への影響 |
| --- | --- | --- |
| ① W1 | DTLS 1.2 record の `DtlsContext` 依存を外す | `createAlertRecord` の引数の型が広がる |
| ② N1 | ネイティブ ABI と TURN / STUN server | なし（新規） |
| ③ 7-N2 | Rust の I/O、JNI・C ABI・UniFFI、Kotlin・Swift | なし（新規） |
| ④ 7-N3 | SRTP の「計画 → 暗号 → 確定」と Rust の暗号 | SRTP / SRTCP の内部構造と速度、`getBit` の例外 |

## 2. ① DTLS record 層を Sans-I/O にする

結論: 型の依存を「使うメンバーだけの interface」に替え、ログを引数の callback にして、3 ファイルにマーカーを付けました。

<style>
.f93 text{font:12px var(--review-mono);fill:currentColor}
.f93 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f93 .new rect{stroke:var(--review-success);stroke-width:2}
.f93 .same{stroke:var(--review-muted);fill:none}
.f93 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f93 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f93 [data-review-link]{cursor:pointer}
.f93 [data-review-link]:hover rect,.f93 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f93" viewBox="0 0 700 250" role="img" aria-label="DTLS record の依存の Before / After">
<defs><marker id="a93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/dtls/src/socket.ts:82" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">DtlsSocket</text><text x="20" y="57">socket.ts:82</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/record/receive.ts:71" tabindex="0"><rect x="270" y="20" width="200" height="46" rx="6"/><text x="280" y="39">parsePlainText</text><text x="280" y="57">receive.ts:71</text></g>
<g class="box"><rect x="510" y="20" width="180" height="46" rx="6"/><text x="520" y="39">DtlsContext</text><text x="520" y="57">transport を持つ</text></g>
<g class="box new" data-review-link="review-diff:packages/dtls/src/record/receive.ts:11" tabindex="0"><rect x="270" y="120" width="200" height="46" rx="6"/><text x="280" y="139">Dtls12ReceiveState</text><text x="280" y="157">receive.ts:11</text></g>
<g class="box"><rect x="10" y="120" width="190" height="46" rx="6"/><text x="20" y="139">debug()</text><text x="20" y="157">ログの実体</text></g>
<path class="same" d="M200 43H270" marker-end="url(#a93)"/>
<path class="removed" d="M470 43H510" marker-end="url(#a93)"/>
<path class="added" d="M370 66V120" marker-end="url(#a93)"/>
<text x="380" y="98">必要な型だけ</text>
<path class="added" d="M105 66V120" marker-end="url(#a93)"/>
<text x="115" y="98">receiveLogs を作る</text>
<path class="removed" d="M270 55L200 130" marker-end="url(#a93)"/>
<line class="same" x1="10" y1="215" x2="34" y2="215"/><text x="40" y="219">変わらない</text><line class="removed" x1="150" y1="215" x2="174" y2="215"/><text x="180" y="219">消えた経路</text><line class="added" x1="290" y1="215" x2="314" y2="215"/><text x="320" y="219">足した経路・部品</text>
</svg>

- `record/builder.ts`: `DtlsContext` の代わりに `Dtls12RecordState` を受けます。[packages/dtls/src/record/builder.ts:16](review-diff:packages/dtls/src/record/builder.ts:16)
- `record/receive.ts`: `Dtls12ReceiveState` と `Dtls12RecordOpener` を受け、`debug` の import をやめました。[packages/dtls/src/record/receive.ts:11](review-diff:packages/dtls/src/record/receive.ts:11) / [packages/dtls/src/record/receive.ts:71](review-diff:packages/dtls/src/record/receive.ts:71)
- `socket.ts`: 従来と同じ namespace の `debug` を作って渡します。[packages/dtls/src/socket.ts:82](review-diff:packages/dtls/src/socket.ts:82)
- `alert.ts`: `createAlertRecord` の引数が `Dtls12RecordState` と `Dtls12RecordProtector` になります。公開 export ですが、`DtlsContext` / `CipherContext` はそのまま渡せます。[packages/dtls/src/alert.ts:68](review-diff:packages/dtls/src/alert.ts:68)

確認: [packages/dtls/tests/record/parsePlainText.test.ts:32](review-file:packages/dtls/tests/record/parsePlainText.test.ts:32) が、`DtlsContext` なしの読み取りとログの受け渡しを検査します。

読み順: [packages/dtls/src/record/builder.ts:16](review-diff:packages/dtls/src/record/builder.ts:16) → [packages/dtls/src/alert.ts:68](review-diff:packages/dtls/src/alert.ts:68) → [packages/dtls/src/record/receive.ts:11](review-diff:packages/dtls/src/record/receive.ts:11) → [packages/dtls/src/socket.ts:82](review-diff:packages/dtls/src/socket.ts:82)

## 3. ② ネイティブ ABI と TURN / STUN server

結論: ABI にはオブジェクトの handle がないため、数値の ID とセッション表で状態を持ち、出力を 1 件ずつ取り出す poll 型にしました。

<style>
.f93 text{font:12px var(--review-mono);fill:currentColor}
.f93 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f93 .new rect{stroke:var(--review-success);stroke-width:2}
.f93 .same{stroke:var(--review-muted);fill:none}
.f93 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f93 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f93 [data-review-link]{cursor:pointer}
.f93 [data-review-link]:hover rect,.f93 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f93" viewBox="0 0 700 330" role="img" aria-label="TURN の 1 入力の流れ">
<defs><marker id="b93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:native/rust/src/turn.rs:62" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① TurnServer::handle</text><text x="20" y="57">turn.rs:62</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:217" tabindex="0"><rect x="270" y="20" width="190" height="46" rx="6"/><text x="280" y="39">② run()</text><text x="280" y="57">turnServer.mts:217</text></g>
<g class="box"><rect x="500" y="20" width="190" height="46" rx="6"/><text x="510" y="39">TurnServerProtocol</text><text x="510" y="57">既存の状態機械</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:127" tabindex="0"><rect x="500" y="120" width="190" height="46" rx="6"/><text x="510" y="139">③ enqueue()</text><text x="510" y="157">turnServer.mts:127</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:351" tabindex="0"><rect x="270" y="120" width="190" height="46" rx="6"/><text x="280" y="139">④ 出力の queue</text><text x="280" y="157">turnPollOutput</text></g>
<g class="box new"><rect x="10" y="120" width="190" height="46" rx="6"/><text x="20" y="139">⑤ host が実行</text><text x="20" y="157">送信・bind・timer</text></g>
<g class="box new"><rect x="270" y="220" width="190" height="46" rx="6"/><text x="280" y="239">error の出力</text><text x="280" y="257">RESULT_FAILED</text></g>
<path class="added" d="M200 43H270" marker-end="url(#b93)"/>
<path class="added" d="M460 43H500" marker-end="url(#b93)"/>
<path class="added" d="M595 66V120" marker-end="url(#b93)"/>
<text x="605" y="98">actions</text>
<path class="added" d="M500 143H460" marker-end="url(#b93)"/>
<path class="added" d="M270 143H200" marker-end="url(#b93)"/>
<path class="added" d="M365 66V100H245V243H270" marker-end="url(#b93)"/>
<text x="20" y="247">例外は ABI の外に出さない</text>
<line class="same" x1="10" y1="305" x2="34" y2="305"/><text x="40" y="309">変わらない</text><line class="removed" x1="150" y1="305" x2="174" y2="305"/><text x="180" y="309">消えた経路</text><line class="added" x1="290" y1="305" x2="314" y2="305"/><text x="320" y="309">足した経路・部品</text>
</svg>

① Rust の `TurnServer::handle` が、入力と host の時刻 `now_ms` を export に渡します。ライブラリは時計を読みません。[native/rust/src/turn.rs:62](review-diff:native/rust/src/turn.rs:62)

② `run()` はセッションと時刻を検査してから、プロトコルを 1 step 進めます。例外は `error` の出力と `RESULT_FAILED` になります。scriptc は export から例外が出るとプロセスを abort するためです。[native/slices/turnServer.mts:217](review-diff:native/slices/turnServer.mts:217)

③ `enqueue()` が `TurnServerAction` をバイナリに変換します。TCP / TLS の `send-client` だけは、ChannelData を 4 バイト境界まで padding します。[native/slices/turnServer.mts:127](review-diff:native/slices/turnServer.mts:127) / [native/slices/turnServer.mts:141](review-diff:native/slices/turnServer.mts:141)

④ host は `turnPollOutput` を空になるまで呼びます。次の timer は `turnPollTimeout` で読みます。[native/slices/turnServer.mts:351](review-diff:native/slices/turnServer.mts:351)

⑤ 送信・relay の bind・timer は host が実行します。bind の結果は `turnRelayBound` / `turnRelayBindFailed` で返します。[native/slices/turnServer.mts:312](review-diff:native/slices/turnServer.mts:312)

ABI の定義は [native/profile.json:4](review-file:native/profile.json:4) と [native/schema.json:127](review-file:native/schema.json:127) の 2 つだけです。C ヘッダ、Rust の宣言、各言語の encoder / decoder は [tools/native/generate.mjs:4](review-file:tools/native/generate.mjs:4) が生成し、`native:check` が差分を落とします。規約の全文は [native/README.md:44](review-file:native/README.md:44) にあります。

読み順: [native/entry.mts:7](review-diff:native/entry.mts:7) → [native/slices/turnServer.mts:74](review-diff:native/slices/turnServer.mts:74) → [native/slices/turnServer.mts:210](review-diff:native/slices/turnServer.mts:210) → [native/slices/turnServer.mts:217](review-diff:native/slices/turnServer.mts:217) → [native/rust/src/library.rs:70](review-diff:native/rust/src/library.rs:70) → [native/rust/src/turn.rs:62](review-diff:native/rust/src/turn.rs:62)

## 4. ③ Rust の I/O と言語バインディング

結論: ライブラリの 1 instance は 1 thread に固定し、パケットごとに thread をまたがない形にしました。

| 入口 | 使い方 | リンク |
| --- | --- | --- |
| `TurnServer` | 呼び出し側の thread でそのまま動かす | [native/rust/src/turn.rs:132](review-diff:native/rust/src/turn.rs:132) |
| `TurnServerDriver` | 専用の thread に、まとめて渡す | [native/rust/src/driver.rs:100](review-diff:native/rust/src/driver.rs:100) |
| `UdpTurnServer` | socket と timer まで 1 thread で回す | [native/rust/src/server.rs:191](review-diff:native/rust/src/server.rs:191) |
| JNI / C ABI | Kotlin と Swift のデータ経路 | [native/rust/ffi/src/jni.rs:16](review-diff:native/rust/ffi/src/jni.rs:16) / [native/rust/ffi/src/capi.rs:91](review-diff:native/rust/ffi/src/capi.rs:91) |
| UniFFI | server の開始・停止・統計（制御） | [native/rust/ffi/src/control.rs:145](review-diff:native/rust/ffi/src/control.rs:145) |

thread と停止の扱いが、この章でいちばん壊れやすい部分です。

```mermaid
sequenceDiagram
    participant C as 呼び出し側
    participant T as server の thread
    participant L as scriptc のライブラリ
    C->>T: start
    T->>L: load（sink を登録して init）
    T-->>C: 起動の成否
    C->>T: stop（flag と waker）
    alt 通常の終了
        T-->>C: Exit の通知（trapped = false）
        C->>T: join
    else 致命的な trap
        L->>T: sink
        T-->>C: Exit の通知（trapped = true）
        Note over T: thread は park したまま。join しない
    end
```

- sink が戻るとプロセスが abort するので、sink はエラーを知らせて thread を止めたままにします。[native/rust/src/library.rs:135](review-diff:native/rust/src/library.rs:135)
- 止めた thread を `join` すると戻らないため、`Exit` が trap の有無を見て判断します。[native/rust/src/exit.rs:26](review-diff:native/rust/src/exit.rs:26)
- event handler の中からの `stop` は、停止を頼むだけで戻ります。[native/rust/src/server.rs:297](review-diff:native/rust/src/server.rs:297)
- client に知らせる relay アドレスが `0.0.0.0` / `::` なら、起動を拒否します。[native/rust/src/server.rs:191](review-diff:native/rust/src/server.rs:191)
- 同じ server の relay 同士の通信では、送信元を client に知らせたアドレスに読み替えます。[native/rust/src/server.rs:663](review-diff:native/rust/src/server.rs:663)
- IPv6 link-local の相手には、受信した interface を覚えて返します。[native/rust/src/udp.rs:78](review-diff:native/rust/src/udp.rs:78)

読み順: [native/rust/src/server.rs:191](review-diff:native/rust/src/server.rs:191) → [native/rust/src/server.rs:379](review-diff:native/rust/src/server.rs:379) → [native/rust/src/server.rs:663](review-diff:native/rust/src/server.rs:663) → [native/kotlin/src/main/kotlin/werift/TurnServer.kt:24](review-diff:native/kotlin/src/main/kotlin/werift/TurnServer.kt:24)

## 5. ④ SRTP を「計画 → 暗号 → 確定」に分ける

結論: ROC・再送検査・IV は TypeScript に残し、本文の暗号だけを Rust がその場で実行します。JS の `decryptRtp` も同じ関数の上に組み直しました。

<style>
.f93 text{font:12px var(--review-mono);fill:currentColor}
.f93 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f93 .new rect{stroke:var(--review-success);stroke-width:2}
.f93 .same{stroke:var(--review-muted);fill:none}
.f93 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.f93 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f93 [data-review-link]{cursor:pointer}
.f93 [data-review-link]:hover rect,.f93 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f93" viewBox="0 0 700 350" role="img" aria-label="SRTP 受信の Before / After">
<defs><marker id="c93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/context/srtp.ts:111" tabindex="0"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">decryptRtp</text><text x="20" y="57">srtp.ts:111</text></g>
<g class="box new" data-review-link="review-diff:packages/rtp/src/srtp/context/srtp.ts:47" tabindex="0"><rect x="250" y="20" width="210" height="46" rx="6"/><text x="260" y="39">① planRtpUnprotection</text><text x="260" y="57">srtp.ts:47</text></g>
<g class="box"><rect x="490" y="20" width="200" height="46" rx="6"/><text x="500" y="39">cipher.decryptRtp</text><text x="500" y="57">JS の暗号</text></g>
<g class="box new" data-review-link="review-diff:packages/rtp/src/srtp/context/srtp.ts:77" tabindex="0"><rect x="250" y="130" width="210" height="46" rx="6"/><text x="260" y="149">③ commitRtpUnprotection</text><text x="260" y="167">srtp.ts:77</text></g>
<g class="box new" data-review-link="review-diff:native/rust/src/srtp.rs:305" tabindex="0"><rect x="490" y="130" width="200" height="46" rx="6"/><text x="500" y="149">② unprotect_rtp</text><text x="500" y="167">srtp.rs:305</text></g>
<g class="box"><rect x="10" y="130" width="200" height="46" rx="6"/><text x="20" y="149">状態の更新</text><text x="20" y="167">ROC と再送 window</text></g>
<path class="added" d="M210 43H250" marker-end="url(#c93)"/>
<path class="same" d="M460 43H490" marker-end="url(#c93)"/>
<path class="added" d="M590 66V100H420V130" marker-end="url(#c93)"/>
<text x="495" y="93">JS: 復号の後</text>
<path class="added" d="M460 35H475V153H490" marker-end="url(#c93)"/>
<text x="365" y="200">native: plan → 復号 → commit</text>
<path class="added" d="M490 165H460" marker-end="url(#c93)"/>
<path class="added" d="M250 153H210" marker-end="url(#c93)"/>
<path class="removed" d="M110 66V130" marker-end="url(#c93)"/>
<text x="120" y="98">一続きの処理（削除）</text>
<line class="same" x1="10" y1="320" x2="34" y2="320"/><text x="40" y="324">変わらない</text><line class="removed" x1="150" y1="320" x2="174" y2="320"/><text x="180" y="324">消えた経路</text><line class="added" x1="290" y1="320" x2="314" y2="320"/><text x="320" y="324">足した経路・部品</text>
<path class="added" d="M355 176V240" marker-end="url(#c93)"/>
<g class="box new" data-review-link="review-diff:native/rust/src/srtp.rs:416" tabindex="0"><rect x="250" y="240" width="210" height="46" rx="6"/><text x="260" y="259">再送なら拒否</text><text x="260" y="277">本文を消す</text></g>
</svg>

① 計画はヘッダと状態だけを読み、受信の状態を変えません。再送はここで一度拒否します。[packages/rtp/src/srtp/context/srtp.ts:47](review-diff:packages/rtp/src/srtp/context/srtp.ts:47)

② JS は自分の cipher で、native は Rust（`aws-lc-rs`）で認証と復号をします。native は計画を [native/slices/srtp.mts:172](review-diff:native/slices/srtp.mts:172) から受け取ります。[native/rust/src/srtp.rs:305](review-diff:native/rust/src/srtp.rs:305)

③ 確定は再送をもう一度検査してから、window と ROC を進めます。計画と確定の間に同じパケットが入っても、2 回は受理しません。[packages/rtp/src/srtp/context/srtp.ts:77](review-diff:packages/rtp/src/srtp/context/srtp.ts:77)

native の確定は、padding の長さも復号後の最後の 1 バイトで検査します（[native/slices/srtp.mts:198](review-diff:native/slices/srtp.mts:198)）。拒否したら、Rust は復号した本文を 0 で消します（[native/rust/src/srtp.rs:416](review-diff:native/rust/src/srtp.rs:416)）。

同じ分割に伴う変更は次のとおりです。

- 送信側の `planRtpProtection`: [packages/rtp/src/srtp/context/srtp.ts:34](review-diff:packages/rtp/src/srtp/context/srtp.ts:34)。JS の `encryptRtp` はこれを使いません。header の直列化に失敗したときに状態を進めないためです。
- SRTCP: [packages/rtp/src/srtp/context/srtcp.ts:43](review-diff:packages/rtp/src/srtp/context/srtcp.ts:43)
- 再送 window を `BigInt` から固定長の `Uint32Array` に変更: [packages/rtp/src/srtp/replay.ts:24](review-diff:packages/rtp/src/srtp/replay.ts:24)
- `getBit` を数値演算に変更: [packages/common/src/bits.ts:32](review-diff:packages/common/src/bits.ts:32)
- 鍵導出の AES だけは、callback で Rust に頼みます: [native/rust/src/crypto.rs:54](review-diff:native/rust/src/crypto.rs:54)

読み順: [packages/rtp/src/srtp/context/srtp.ts:47](review-diff:packages/rtp/src/srtp/context/srtp.ts:47) → [packages/rtp/src/srtp/context/srtp.ts:77](review-diff:packages/rtp/src/srtp/context/srtp.ts:77) → [packages/rtp/src/srtp/context/srtp.ts:111](review-diff:packages/rtp/src/srtp/context/srtp.ts:111) → [native/slices/srtp.mts:172](review-diff:native/slices/srtp.mts:172) → [native/rust/src/srtp.rs:305](review-diff:native/rust/src/srtp.rs:305)

## 6. 具体例: TCP の client への中継データ

peer から relay にパケットが届き、TCP の client に ChannelData で返す場合を追います。

1. `server.rs` の UDP server は UDP だけを扱うので、TCP の場合は host が自分の socket を持ち、`TurnServer` に入力を渡します（②の①）。
2. relay に届いた本文は `turnRelayPacket` に入ります（[native/slices/turnServer.mts:293](review-diff:native/slices/turnServer.mts:293)）。
3. `TurnServerProtocol` が permission と channel を調べ、`send-client` を返します。
4. `enqueue()` が transport を見て、TCP なので `padTurnFrame` を通します（②の③）。
5. host は `data` を、そのまま stream に書けます。

この経路は、レビューの指摘で padding の漏れが見つかって直した箇所です。回帰テストは [native/rust/tests/turn_server.rs:156](review-file:native/rust/tests/turn_server.rs:156) と [native/tests/pbt/turnStream/turnStreamProperty.test.mts:184](review-file:native/tests/pbt/turnStream/turnStreamProperty.test.mts:184) です。

## 7. 判断理由

| 決めたこと | 理由 | 採らなかった案 |
| --- | --- | --- |
| Rust の crate を核にし、データは JNI と C ABI、制御は UniFFI | 暗号・I/O・thread を 1 回だけ書ける | 言語ごとに直接呼ぶ案（性能の利点がない）。すべて UniFFI（Kotlin の 1 往復が 24 µs） |
| パケットの暗号は Rust、状態は TS | 本文を TS に読み戻さずに済む | callback で暗号を頼む（約 5 µs。鍵導出には使う） |
| archive は 1 つ | 2 つリンクすると runtime の symbol が衝突する | 縦切りごとに分ける |
| `abi.instance_per_thread` | thread ごとに独立し、trap した後も新しい thread で作り直せる | プロセスで 1 instance |
| UDP は `libc` の `recvmmsg` / `sendmmsg` と `mio` | 1 socket から多数の相手へまとめて送れる | `quinn-udp`（宛先ごとに 1 回の送信になる） |
| JNI は手書き | 生成器より同等以上に速く、buffer をその場で書き換えられる | UniFFI 0.33 の JNI 版の生成器 |

詳細は後続プラン [docs/design/sans-io-followup-plan.md:529](review-file:docs/design/sans-io-followup-plan.md:529) にあります。

## 8. レビュアーが確認すべき点・リスク

**既存の npm 利用者への影響**

- `getBit` は、byte でない値に `RangeError` を投げます（`undefined` は以前 `TypeError`）。`changelog.md` に記載があります。
- index を持てないほど短い SRTCP は、以前は cipher に任せていましたが、計画の段階で `SrtpAuthenticationError` を投げるようになりました。[packages/rtp/src/srtp/context/srtcp.ts:43](review-diff:packages/rtp/src/srtp/context/srtcp.ts:43)
- `SrtpReplayWindow` の公開メンバーと判定は変えていません。
- `createAlertRecord` は型が広がるだけで、record のバイト列は変わりません。

**ネイティブの制約**

- 保証するのは Rust の crate を通した使い方だけです。C ABI を直接使う利用者は、規約をすべて自分で守ります。
- thread を終えても約 160 KB が戻りません。trap した thread の資源も戻りません。
- TS 側の SRTP の鍵は、セッションを解放しても、メモリが使い回されるまで消えません。
- 受信側は `keyExhausted` を返しません。認証前のパケットで鍵の更新を促さないためです。
- module の状態（セッション表、`lastError`）が `native/slices/` にあります。ABI に handle がないためで、`packages/*/src` の外です。[native/slices/turnServer.mts:210](review-diff:native/slices/turnServer.mts:210)

**未確認**

- Android は AAR のビルドまでで、実機とエミュレーターでは動かしていません。
- iOS は未確認です。XCFramework の script は実行しておらず、`NetworkChanges.swift` はコンパイルしていません。
- `native:smoke` は toolchain が要るため CI に入りません。`native/` を変えるときは手元で回す必要があります。

## 9. 検証結果

この文書の作成で実行したのは、`npm run sans-io:check`（221 件 OK）と、文書の `validate` だけです。文書の作成を始めた後の 2026-12-22 22:48 (UTC) に `npm run ci` が動き始めたのを確認しましたが、結果は見ていません。

次は、チケット [docs/tickets/TICKET-ticket-93a5c1ff-bc0d-43c2-b035-b89b7c28a6a1.md:418](review-file:docs/tickets/TICKET-ticket-93a5c1ff-bc0d-43c2-b035-b89b7c28a6a1.md:418) の 6 章の記録です（いずれも成功と記録されています）。

| 実行時点 | 内容 |
| --- | --- |
| 3 回目の指摘対応の最終コード | `test:small`、`type`、`native:smoke`（C・Rust・Kotlin、Swift は Docker）、Android の AAR、`native:pbt:deep` 600 件、`cargo clippy` / `fmt` |
| `c547aa386` | dtls 2753、ice-server 93、rtp 962、webrtc 6646 passed。rtp の `pbt:deep` 4200、`doc:check`、`test:types` |

`sans-io:scriptc`、`doc:check`、`test:types`、rtp の `pbt:deep` は、3 回目の対応後には再実行していません。その後の `packages/` の変更は計測ツール `srtpBench.ts` だけであることを、`git diff` で確認しました。

性能は、JS の SRTP が変更前より 10% を超えて遅くならない条件（中央値）を満たしたと記録されています。負荷の高いホストでの計測なので、絶対値は目安です。

主なテスト: [native/rust/tests/srtp.rs:57](review-file:native/rust/tests/srtp.rs:57)（Node.js との一致）、[packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:105](review-file:packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:105)（分割前の実装との一致）、[native/tests/pbt/turnNodeHost/turnNodeHostProperty.test.mts:279](review-file:native/tests/pbt/turnNodeHost/turnNodeHostProperty.test.mts:279)（`NodeTurnServer` との差分）、[native/rust/tests/udp_server.rs:33](review-file:native/rust/tests/udp_server.rs:33)、[native/rust/tests/turn_batch.rs:157](review-file:native/rust/tests/turn_batch.rs:157)。
