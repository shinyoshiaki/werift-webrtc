---
ide:
  viewer: review-document
  version: 1
  title: "Sans-I/O ネイティブライブラリ（N1・W1・7-N2・7-N3）の解説"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    ".": "755a9a000b21d9d17a7a51ee0e3e5fe332435ad8"
---
## 1. 概要

`// werift:sans-io` 付きのプロトコルコードを、Rust・Kotlin・Swift から使えるネイティブライブラリにする最初の段です。`native/` を新設し、TURN / STUN server と SRTP / SRTCP の 2 つの縦切りを、ABI・コード生成・Rust の crate・言語バインディングまで通しました。npm の利用者に見える変更は、SRTCP の index を使い切ると送信を止めること、IPv6 アドレスの文字列表現、`getBit` の例外、`createAlertRecord` の型の拡大と、SRTP 受信の軽量化です。

対象は `develop` との分岐点 `b9c4b6271` から `755a9a000` まで（156 ファイル、+21498 / -316）です。多くは `native/` の新規コード、テスト、生成物です。前の版（`677c52177` まで）の後に再レビューで直した内容は、⑤〜⑦ にまとめました。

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
<g class="box"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">packages/*/src</text><text x="20" y="57">① dtls ④⑦ srtp ⑤ ip</text></g>
<g class="box new"><rect x="250" y="20" width="200" height="46" rx="6"/><text x="260" y="39">native/slices</text><text x="260" y="57">②⑤ セッション表と ABI</text></g>
<g class="box new"><rect x="490" y="20" width="200" height="46" rx="6"/><text x="500" y="39">scriptc --lib</text><text x="500" y="57">werift_native の archive</text></g>
<g class="box new"><rect x="490" y="110" width="200" height="46" rx="6"/><text x="500" y="129">native/rust</text><text x="500" y="147">③⑥ thread・I/O ④ 暗号</text></g>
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
| ⑤ | IP アドレスを 1 つの表記にそろえて照合する | `werift-ice-server` / `werift-ice` の IPv6 の文字列が変わる |
| ⑥ | relay 同士の通信の送信元を、このホストの IP だけ読み替える | なし（新規の native のみ） |
| ⑦ | SRTCP index を使い切ったら送信を止める | **挙動の変更**（例外を投げる） |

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
<g class="box new" data-review-link="review-diff:native/rust/src/turn.rs:66" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① TurnServer::handle</text><text x="20" y="57">turn.rs:66</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:275" tabindex="0"><rect x="270" y="20" width="190" height="46" rx="6"/><text x="280" y="39">② run()</text><text x="280" y="57">turnServer.mts:275</text></g>
<g class="box"><rect x="500" y="20" width="190" height="46" rx="6"/><text x="510" y="39">TurnServerProtocol</text><text x="510" y="57">既存の状態機械</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:183" tabindex="0"><rect x="500" y="120" width="190" height="46" rx="6"/><text x="510" y="139">③ enqueue()</text><text x="510" y="157">turnServer.mts:183</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:415" tabindex="0"><rect x="270" y="120" width="190" height="46" rx="6"/><text x="280" y="139">④ 出力の queue</text><text x="280" y="157">turnPollOutput</text></g>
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

① Rust の `TurnServer::handle` が、入力と host の時刻 `now_ms` を export に渡します。ライブラリは時計を読みません。[native/rust/src/turn.rs:66](review-diff:native/rust/src/turn.rs:66)

② `run()` はセッションと時刻を検査してから、プロトコルを 1 step 進めます。例外は `error` の出力と `RESULT_FAILED` になります。scriptc は export から例外が出るとプロセスを abort するためです。[native/slices/turnServer.mts:275](review-diff:native/slices/turnServer.mts:275)

③ `enqueue()` が `TurnServerAction` をバイナリに変換します。TCP / TLS の `send-client` だけは、ChannelData を 4 バイト境界まで padding します。[native/slices/turnServer.mts:183](review-diff:native/slices/turnServer.mts:183) / [native/slices/turnServer.mts:197](review-diff:native/slices/turnServer.mts:197)

④ host は `turnPollOutput` を空になるまで呼びます。次の timer は `turnPollTimeout` で読みます。[native/slices/turnServer.mts:415](review-diff:native/slices/turnServer.mts:415)

⑤ 送信・relay の bind・timer は host が実行します。bind の結果は `turnRelayBound` / `turnRelayBindFailed` で返します。[native/slices/turnServer.mts:375](review-diff:native/slices/turnServer.mts:375)

ABI の定義は [native/profile.json:4](review-file:native/profile.json:4) と [native/schema.json:127](review-file:native/schema.json:127) の 2 つだけです。C ヘッダ、Rust の宣言、各言語の encoder / decoder は [tools/native/generate.mjs:4](review-file:tools/native/generate.mjs:4) が生成し、`native:check` が差分を落とします。規約の全文は [native/README.md:52](review-file:native/README.md:52) にあります。

読み順: [native/entry.mts:7](review-diff:native/entry.mts:7) → [native/slices/turnServer.mts:77](review-diff:native/slices/turnServer.mts:77) → [native/slices/turnServer.mts:267](review-diff:native/slices/turnServer.mts:267) → [native/slices/turnServer.mts:275](review-diff:native/slices/turnServer.mts:275) → [native/rust/src/library.rs:70](review-diff:native/rust/src/library.rs:70) → [native/rust/src/turn.rs:66](review-diff:native/rust/src/turn.rs:66)

## 4. ③ Rust の I/O と言語バインディング

結論: ライブラリの 1 instance は 1 thread に固定し、パケットごとに thread をまたがない形にしました。

| 入口 | 使い方 | リンク |
| --- | --- | --- |
| `TurnServer` | 呼び出し側の thread でそのまま動かす | [native/rust/src/turn.rs:136](review-diff:native/rust/src/turn.rs:136) |
| `TurnServerDriver` | 専用の thread に、まとめて渡す | [native/rust/src/driver.rs:100](review-diff:native/rust/src/driver.rs:100) |
| `UdpTurnServer` | socket と timer まで 1 thread で回す | [native/rust/src/server.rs:192](review-diff:native/rust/src/server.rs:192) |
| JNI / C ABI | Kotlin と Swift のデータ経路 | [native/rust/ffi/src/jni.rs:16](review-diff:native/rust/ffi/src/jni.rs:16) / [native/rust/ffi/src/capi.rs:91](review-diff:native/rust/ffi/src/capi.rs:91) |
| UniFFI | server の開始・停止・統計（制御） | [native/rust/ffi/src/control.rs:165](review-diff:native/rust/ffi/src/control.rs:165) |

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
- event handler の中からの `stop` は、停止を頼むだけで戻ります。[native/rust/src/server.rs:298](review-diff:native/rust/src/server.rs:298)
- client に知らせる relay アドレスが `0.0.0.0` / `::` なら、起動を拒否します。[native/rust/src/server.rs:192](review-diff:native/rust/src/server.rs:192)
- 同じ server の relay 同士の通信では、送信元を client に知らせたアドレスに読み替えます。[native/rust/src/server.rs:674](review-diff:native/rust/src/server.rs:674)
- IPv6 link-local の相手には、受信した interface を覚えて返します。[native/rust/src/udp.rs:78](review-diff:native/rust/src/udp.rs:78)

読み順: [native/rust/src/server.rs:192](review-diff:native/rust/src/server.rs:192) → [native/rust/src/server.rs:382](review-diff:native/rust/src/server.rs:382) → [native/rust/src/server.rs:674](review-diff:native/rust/src/server.rs:674) → [native/kotlin/src/main/kotlin/werift/TurnServer.kt:24](review-diff:native/kotlin/src/main/kotlin/werift/TurnServer.kt:24)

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
<g class="box new" data-review-link="review-diff:native/rust/src/srtp.rs:306" tabindex="0"><rect x="490" y="130" width="200" height="46" rx="6"/><text x="500" y="149">② unprotect_rtp</text><text x="500" y="167">srtp.rs:306</text></g>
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
<g class="box new" data-review-link="review-diff:native/rust/src/srtp.rs:417" tabindex="0"><rect x="250" y="240" width="210" height="46" rx="6"/><text x="260" y="259">再送なら拒否</text><text x="260" y="277">本文を消す</text></g>
</svg>

① 計画はヘッダと状態だけを読み、受信の状態を変えません。再送はここで一度拒否します。[packages/rtp/src/srtp/context/srtp.ts:47](review-diff:packages/rtp/src/srtp/context/srtp.ts:47)

② JS は自分の cipher で、native は Rust（`aws-lc-rs`）で認証と復号をします。native は計画を [native/slices/srtp.mts:188](review-diff:native/slices/srtp.mts:188) から受け取ります。[native/rust/src/srtp.rs:306](review-diff:native/rust/src/srtp.rs:306)

③ 確定は再送をもう一度検査してから、window と ROC を進めます。計画と確定の間に同じパケットが入っても、2 回は受理しません。[packages/rtp/src/srtp/context/srtp.ts:77](review-diff:packages/rtp/src/srtp/context/srtp.ts:77)

native の確定は、padding の長さも復号後の最後の 1 バイトで検査します（[native/slices/srtp.mts:214](review-diff:native/slices/srtp.mts:214)）。拒否したら、Rust は復号した本文を 0 で消します（[native/rust/src/srtp.rs:417](review-diff:native/rust/src/srtp.rs:417)）。

同じ分割に伴う変更は次のとおりです。

- 送信側の `planRtpProtection`: [packages/rtp/src/srtp/context/srtp.ts:34](review-diff:packages/rtp/src/srtp/context/srtp.ts:34)。JS の `encryptRtp` はこれを使いません。header の直列化に失敗したときに状態を進めないためです。
- SRTCP: [packages/rtp/src/srtp/context/srtcp.ts:48](review-diff:packages/rtp/src/srtp/context/srtcp.ts:48)
- 再送 window を `BigInt` から固定長の `Uint32Array` に変更: [packages/rtp/src/srtp/replay.ts:24](review-diff:packages/rtp/src/srtp/replay.ts:24)
- `getBit` を数値演算に変更: [packages/common/src/bits.ts:33](review-diff:packages/common/src/bits.ts:33)
- 鍵導出の AES だけは、callback で Rust に頼みます: [native/rust/src/crypto.rs:54](review-diff:native/rust/src/crypto.rs:54)

読み順: [packages/rtp/src/srtp/context/srtp.ts:47](review-diff:packages/rtp/src/srtp/context/srtp.ts:47) → [packages/rtp/src/srtp/context/srtp.ts:77](review-diff:packages/rtp/src/srtp/context/srtp.ts:77) → [packages/rtp/src/srtp/context/srtp.ts:111](review-diff:packages/rtp/src/srtp/context/srtp.ts:111) → [native/slices/srtp.mts:188](review-diff:native/slices/srtp.mts:188) → [native/rust/src/srtp.rs:306](review-diff:native/rust/src/srtp.rs:306)

## 6. ⑤ IP アドレスを 1 つの表記にそろえて照合する

結論: protocol はアドレスを文字列で比べるため、host の入力とメッセージ内のアドレスを同じ表記にしました。表記が違うと、peer からの中継が黙って捨てられていました。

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
<svg class="f93" viewBox="0 0 700 270" role="img" aria-label="IP アドレス照合の Before / After">
<defs><marker id="d93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">host の入力</text><text x="20" y="57">socket のアドレス</text></g>
<g class="box new" data-review-link="review-diff:packages/ice-server/src/stun/ip.ts:99" tabindex="0"><rect x="270" y="20" width="200" height="46" rx="6"/><text x="280" y="39">① canonicalIpAddress</text><text x="280" y="57">ip.ts:99</text></g>
<g class="box"><rect x="500" y="20" width="190" height="46" rx="6"/><text x="510" y="39">TurnServerProtocol</text><text x="510" y="57">文字列で照合</text></g>
<g class="box" data-review-link="review-diff:packages/ice-server/src/stun/ip.ts:53" tabindex="0"><rect x="500" y="130" width="190" height="46" rx="6"/><text x="510" y="149">② bufferToIpAddress</text><text x="510" y="167">ip.ts:53</text></g>
<g class="box new" data-review-link="review-diff:native/slices/turnServer.mts:161" tabindex="0"><rect x="270" y="130" width="200" height="46" rx="6"/><text x="280" y="149">③ peerAddress</text><text x="280" y="167">turnServer.mts:161</text></g>
<path class="removed" d="M110 20V8H595V20" marker-end="url(#d93)"/>
<path class="added" d="M210 43H270" marker-end="url(#d93)"/>
<path class="added" d="M470 43H500" marker-end="url(#d93)"/>
<path class="same" d="M595 130V66" marker-end="url(#d93)"/>
<path class="added" d="M470 153H485V55H500" marker-end="url(#d93)"/>
<text x="120" y="98">そのまま渡すと不一致（削除）</text>
<text x="605" y="98">RFC 5952</text>
<line class="same" x1="10" y1="250" x2="34" y2="250"/><text x="40" y="254">変わらない</text><line class="removed" x1="150" y1="250" x2="174" y2="250"/><text x="180" y="254">消えた経路</text><line class="added" x1="290" y1="250" x2="314" y2="250"/><text x="320" y="254">足した経路・部品</text>
</svg>

① facade の 4 つの入力は、`TurnSession.address` を通して表記をそろえます。`::` の位置、大文字、zone ID の違いを吸収し、IPv4-mapped は IPv4 にします。アドレスでない文字列は `INVALID_ARGUMENT` です。[packages/ice-server/src/stun/ip.ts:99](review-diff:packages/ice-server/src/stun/ip.ts:99) / [native/slices/turnServer.mts:126](review-diff:native/slices/turnServer.mts:126)

② メッセージから読むアドレスも、Node.js と同じ RFC 5952（最長の 0 の連続を縮める）にしました。これは `packages/*/src` の変更なので、`NodeTurnServer` と `werift-ice` にも効きます。[packages/ice-server/src/stun/ip.ts:53](review-diff:packages/ice-server/src/stun/ip.ts:53)

③ IPv6 の client は IPv4 の peer を `::ffff:a.b.c.d` でしか指定できません。その client の relay に来た IPv4 の peer は、mapped の表記で照合します。[native/slices/turnServer.mts:161](review-diff:native/slices/turnServer.mts:161)

あわせて `ipAddressToBuffer` が `::2:3:4:5:6:7:8` の最後の語を落とす不具合も直しました。[packages/ice-server/src/stun/ip.ts:9](review-diff:packages/ice-server/src/stun/ip.ts:9)

確認: [native/tests/pbt/turnAddress/turnAddressProperty.test.mts:333](review-file:native/tests/pbt/turnAddress/turnAddressProperty.test.mts:333)、[native/tests/turnMappedPeer.test.mts:107](review-file:native/tests/turnMappedPeer.test.mts:107)、[native/rust/tests/udp_server.rs:341](review-file:native/rust/tests/udp_server.rs:341)

読み順: [packages/ice-server/src/stun/ip.ts:9](review-diff:packages/ice-server/src/stun/ip.ts:9) → [packages/ice-server/src/stun/ip.ts:53](review-diff:packages/ice-server/src/stun/ip.ts:53) → [packages/ice-server/src/stun/ip.ts:99](review-diff:packages/ice-server/src/stun/ip.ts:99) → [native/slices/turnServer.mts:126](review-diff:native/slices/turnServer.mts:126) → [native/slices/turnServer.mts:161](review-diff:native/slices/turnServer.mts:161)

## 7. ⑥ relay 同士の通信の送信元を読み替える条件

結論: 「bind できれば自分のアドレス」という判定をやめ、interface の一覧と比べます。`net.ipv4.ip_nonlocal_bind=1` のホストではどのアドレスでも bind できるため、permission のない第三者のデータが client に届いていました。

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
<svg class="f93" viewBox="0 0 700 270" role="img" aria-label="relay の送信元判定の Before / After">
<defs><marker id="e93" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">relay に届く packet</text><text x="20" y="57">開いた relay の port</text></g>
<g class="box"><rect x="270" y="20" width="200" height="46" rx="6"/><text x="280" y="39">bind を試す</text><text x="280" y="57">成功なら自分</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/server.rs:674" tabindex="0"><rect x="270" y="130" width="200" height="46" rx="6"/><text x="280" y="149">① advertised_source</text><text x="280" y="167">server.rs:674</text></g>
<g class="box new" data-review-link="review-diff:native/rust/src/local_ips.rs:23" tabindex="0"><rect x="500" y="130" width="190" height="46" rx="6"/><text x="510" y="149">② LocalIps::contains</text><text x="510" y="167">local_ips.rs:23</text></g>
<g class="box"><rect x="500" y="20" width="190" height="46" rx="6"/><text x="510" y="39">読み替えた送信元</text><text x="510" y="57">client に知らせた IP</text></g>
<path class="removed" d="M210 43H270" marker-end="url(#e93)"/>
<path class="removed" d="M470 43H500" marker-end="url(#e93)"/>
<path class="added" d="M110 66V153H270" marker-end="url(#e93)"/>
<path class="added" d="M470 153H500" marker-end="url(#e93)"/>
<path class="added" d="M595 130V66" marker-end="url(#e93)"/>
<text x="120" y="140">getifaddrs と比べる</text>
<text x="605" y="102">自分の IP</text>
<line class="same" x1="10" y1="250" x2="34" y2="250"/><text x="40" y="254">変わらない</text><line class="removed" x1="150" y1="250" x2="174" y2="250"/><text x="180" y="254">消えた経路</text><line class="added" x1="290" y1="250" x2="314" y2="250"/><text x="320" y="254">足した経路・部品</text>
</svg>

① 読み替えるのは、送信元の port が開いている relay のもので、IP もこのホストのものであるときだけです。`relay_ip` が特定のアドレスなら、そのアドレスとだけ比べます。[native/rust/src/server.rs:674](review-diff:native/rust/src/server.rs:674)

② 一覧は `getifaddrs` で読み、1 秒覚えます。取得に失敗したら読み替えません。誤って自分と見なすと第三者が通るためです。[native/rust/src/local_ips.rs:23](review-diff:native/rust/src/local_ips.rs:23) / [native/rust/src/local_ips.rs:42](review-diff:native/rust/src/local_ips.rs:42)

確認: [native/rust/src/server/tests.rs:191](review-file:native/rust/src/server/tests.rs:191)（`NodeTurnServer` の規則と比べる PBT）、[native/rust/tests/udp_server.rs:303](review-file:native/rust/tests/udp_server.rs:303)（`ignored`。README の Docker の手順で実行）

読み順: [native/rust/src/local_ips.rs:42](review-diff:native/rust/src/local_ips.rs:42) → [native/rust/src/local_ips.rs:23](review-diff:native/rust/src/local_ips.rs:23) → [native/rust/src/server.rs:674](review-diff:native/rust/src/server.rs:674)

## 8. ⑦ SRTCP index を使い切ったら送信を止める

結論: index `0x7fffffff` の次に 0 へ戻り、同じ SSRC と鍵で IV を再利用していました。`develop` からある挙動で、AES-GCM と AES-CM の安全性を壊すため、本チケットで直しました。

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
<svg class="f93" viewBox="0 0 700 270" role="img" aria-label="SRTCP index の Before / After">
<defs><marker id="f93a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/context/srtcp.ts:90" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">encryptRTCP</text><text x="20" y="57">srtcp.ts:90</text></g>
<g class="box" data-review-link="review-diff:packages/rtp/src/srtp/context/srtcp.ts:34" tabindex="0"><rect x="260" y="20" width="210" height="46" rx="6"/><text x="270" y="39">① planRtcpProtection</text><text x="270" y="57">srtcp.ts:34</text></g>
<g class="box"><rect x="500" y="20" width="190" height="46" rx="6"/><text x="510" y="39">index 0 に戻る</text><text x="510" y="57">IV を再利用</text></g>
<g class="box new" data-review-link="review-diff:packages/rtp/src/srtp/context/context.ts:309" tabindex="0"><rect x="260" y="130" width="210" height="46" rx="6"/><text x="270" y="149">② IndexOverflowError</text><text x="270" y="167">context.ts:309</text></g>
<g class="box new" data-review-link="review-diff:native/slices/srtp.mts:98" tabindex="0"><rect x="500" y="130" width="190" height="46" rx="6"/><text x="510" y="149">③ keyExhausted</text><text x="510" y="167">srtp.mts:98</text></g>
<path class="same" d="M200 43H260" marker-end="url(#f93a)"/>
<path class="removed" d="M470 43H500" marker-end="url(#f93a)"/>
<path class="added" d="M365 66V130" marker-end="url(#f93a)"/>
<path class="added" d="M470 153H500" marker-end="url(#f93a)"/>
<text x="375" y="102">最後の index の後</text>
<line class="same" x1="10" y1="250" x2="34" y2="250"/><text x="40" y="254">変わらない</text><line class="removed" x1="150" y1="250" x2="174" y2="250"/><text x="180" y="254">消えた経路</text><line class="added" x1="290" y1="250" x2="314" y2="250"/><text x="320" y="254">足した経路・部品</text>
</svg>

① `planRtcpProtection` は、最後の index を使った後は例外を投げ、状態を変えません。JS の `encryptRTCP` も同じ計画を使います。[packages/rtp/src/srtp/context/srtcp.ts:90](review-diff:packages/rtp/src/srtp/context/srtcp.ts:90) / [packages/rtp/src/srtp/context/srtcp.ts:34](review-diff:packages/rtp/src/srtp/context/srtcp.ts:34)

② `SrtcpIndexOverflowError` を足しました。`setIndex` は剰余を取るのをやめ、31 bit の外を `RangeError` にします。[packages/rtp/src/srtp/context/context.ts:309](review-diff:packages/rtp/src/srtp/context/context.ts:309) / [packages/rtp/src/srtp/context/context.ts:275](review-diff:packages/rtp/src/srtp/context/context.ts:275)

③ native では `keyExhausted` になり、host は新しい鍵でセッションを作り直します。[native/slices/srtp.mts:98](review-diff:native/slices/srtp.mts:98)

確認: [packages/rtp/tests/srtp/context/srtcp.test.ts:153](review-file:packages/rtp/tests/srtp/context/srtcp.test.ts:153)、[packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:216](review-file:packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:216)

読み順: [packages/rtp/src/srtp/context/srtcp.ts:34](review-diff:packages/rtp/src/srtp/context/srtcp.ts:34) → [packages/rtp/src/srtp/context/context.ts:309](review-diff:packages/rtp/src/srtp/context/context.ts:309) → [native/slices/srtp.mts:98](review-diff:native/slices/srtp.mts:98)

## 9. 具体例: TCP の client への中継データ

peer から relay にパケットが届き、TCP の client に ChannelData で返す場合を追います。

1. `server.rs` の UDP server は UDP だけを扱うので、TCP の場合は host が自分の socket を持ち、`TurnServer` に入力を渡します（②の①）。
2. relay に届いた本文は `turnRelayPacket` に入ります（[native/slices/turnServer.mts:355](review-diff:native/slices/turnServer.mts:355)）。
3. `TurnServerProtocol` が permission と channel を調べ、`send-client` を返します。
4. `enqueue()` が transport を見て、TCP なので `padTurnFrame` を通します（②の③）。
5. host は `data` を、そのまま stream に書けます。

この経路は、レビューの指摘で padding の漏れが見つかって直した箇所です。回帰テストは [native/rust/tests/turn_server.rs:156](review-file:native/rust/tests/turn_server.rs:156) と [native/tests/pbt/turnStream/turnStreamProperty.test.mts:184](review-file:native/tests/pbt/turnStream/turnStreamProperty.test.mts:184) です。

## 10. 判断理由

| 決めたこと | 理由 | 採らなかった案 |
| --- | --- | --- |
| Rust の crate を核にし、データは JNI と C ABI、制御は UniFFI | 暗号・I/O・thread を 1 回だけ書ける | 言語ごとに直接呼ぶ案（性能の利点がない）。すべて UniFFI（Kotlin の 1 往復が 24 µs） |
| パケットの暗号は Rust、状態は TS | 本文を TS に読み戻さずに済む | callback で暗号を頼む（約 5 µs。鍵導出には使う） |
| archive は 1 つ | 2 つリンクすると runtime の symbol が衝突する | 縦切りごとに分ける |
| `abi.instance_per_thread` | thread ごとに独立し、trap した後も新しい thread で作り直せる | プロセスで 1 instance |
| UDP は `libc` の `recvmmsg` / `sendmmsg` と `mio` | 1 socket から多数の相手へまとめて送れる | `quinn-udp`（宛先ごとに 1 回の送信になる） |
| アドレスの表記は facade の入口でそろえる | protocol の照合を変えずに、どの host の表記も受けられる | host ごとに表記をそろえさせる |
| IPv4-mapped の peer は protocol で拒否せず照合する | `NodeTurnServer` では両方向に届くことを実 socket で確かめた | CreatePermission を拒否する |
| 自分の IP は `getifaddrs` で調べる | `ip_nonlocal_bind=1` でも誤らない | bind の試行 |
| JNI は手書き | 生成器より同等以上に速く、buffer をその場で書き換えられる | UniFFI 0.33 の JNI 版の生成器 |

詳細は後続プラン [docs/design/sans-io-followup-plan.md:530](review-file:docs/design/sans-io-followup-plan.md:530) にあります。

## 11. レビュアーが確認すべき点・リスク

**既存の npm 利用者への影響**

- SRTCP を同じ鍵で 2^31 個送ると、その SSRC の RTCP は送れなくなります。werift は鍵を自動で更新しません。`RTCPeerConnection` はエラーをログに出します。
- IPv6 の文字列が変わります（例: `::ffff:c000:201` は `::ffff:192.0.2.1`）。文字列を保存・比較している利用者には影響します。
- `getBit` は `startIndex` が 0〜7 の外でも `RangeError` を投げます（以前は `NaN`）。
- `getBit` は、byte でない値に `RangeError` を投げます（`undefined` は以前 `TypeError`）。`changelog.md` に記載があります。
- index を持てないほど短い SRTCP は、以前は cipher に任せていましたが、計画の段階で `SrtpAuthenticationError` を投げるようになりました。[packages/rtp/src/srtp/context/srtcp.ts:48](review-diff:packages/rtp/src/srtp/context/srtcp.ts:48)
- `SrtpReplayWindow` の公開メンバーと判定は変えていません。
- `createAlertRecord` は型が広がるだけで、record のバイト列は変わりません。

**ネイティブの制約**

- client は transport とアドレス・port だけで見分けます。1 つのセッションにつなぐ listener は、transport ごとに 1 つにします。
- SRTP の作成は、master key と salt の長さが profile に合わないと失敗します。
- `TurnServerConfig` の `passwordAlgorithms` を Kotlin・Swift から設定できます。省略すると SHA-256、MD5 の順です。
- `relay_ip` が特定のアドレスのとき、Node.js はこのホストの別のアドレスも relay と見なしますが、native は見なしません。
- 保証するのは Rust の crate を通した使い方だけです。C ABI を直接使う利用者は、規約をすべて自分で守ります。
- thread を終えても約 160 KB が戻りません。trap した thread の資源も戻りません。
- TS 側の SRTP の鍵は、セッションを解放しても、メモリが使い回されるまで消えません。
- 受信側は `keyExhausted` を返しません。認証前のパケットで鍵の更新を促さないためです。
- module の状態（セッション表、`lastError`）が `native/slices/` にあります。ABI に handle がないためで、`packages/*/src` の外です。[native/slices/turnServer.mts:267](review-diff:native/slices/turnServer.mts:267)

**本チケットで直していない、`develop` からある点**（後続プランの候補）: TURN の nonce の Map に上限がない、peer のアドレス種別を client と比べている、dual-stack の `NodeTurnServer` で IPv4 の client の CreatePermission が 443 になる。[docs/design/sans-io-followup-plan.md:319](review-file:docs/design/sans-io-followup-plan.md:319)

**未確認**

- ブラウザの E2E（`npm run e2e`）は実行していません。
- Android は AAR のビルドまでで、実機とエミュレーターでは動かしていません。
- iOS は未確認です。XCFramework の script は実行しておらず、`NetworkChanges.swift` は、`Network` を代役にして Linux でコンパイルしただけです。
- `native:smoke` は toolchain が要るため CI に入りません。`native/` を変えるときは手元で回す必要があります。

## 12. 検証結果

この文書の更新で実行したのは、`npm run sans-io:check`（221 件 OK）と、文書の `validate` だけです。次は、チケット [docs/tickets/TICKET-ticket-93a5c1ff-bc0d-43c2-b035-b89b7c28a6a1.md:572](review-file:docs/tickets/TICKET-ticket-93a5c1ff-bc0d-43c2-b035-b89b7c28a6a1.md:572) の 6.5 と 6.5.1 の記録です（いずれも最終的に成功）。

| 対象 | 内容 |
| --- | --- |
| ⑦ の修正後 | `test:small` の中身（分けて実行）、rtp の `pbt:deep`、`native:pbt:deep`、`sans-io:scriptc`（221 件、blocker 0）、`type`、`test:types`、`doc:check`、`cargo clippy` / `fmt`、Swift（Linux の Docker）、Android の AAR |
| `edb951dc6` | `native:check`（471 passed と tools 6）、`native:smoke`（C 26 手順、Rust 55 passed / 1 ignored、Kotlin 15 件） |
| `805f02fd9` | `ip_nonlocal_bind=1` のテスト 1 件（それ以後は未実行） |

`755a9a000` は `edb951dc6` の後のコミットで、`native:check` と `native:smoke` の結果をチケットに記録したものです。性能は、JS の SRTP が変更前より 10% を超えて遅くならない条件（中央値）を満たしたと記録されています。

主なテスト: [native/rust/tests/srtp.rs:57](review-file:native/rust/tests/srtp.rs:57)（Node.js との一致）、[packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:108](review-file:packages/rtp/tests/pbt/srtp/srtpProperty.test.ts:108)（分割前の実装との一致）、[native/tests/pbt/turnNodeHost/turnNodeHostProperty.test.mts:296](review-file:native/tests/pbt/turnNodeHost/turnNodeHostProperty.test.mts:296)（`NodeTurnServer` との差分）、[native/rust/tests/udp_server.rs:33](review-file:native/rust/tests/udp_server.rs:33)、[native/rust/tests/turn_batch.rs:157](review-file:native/rust/tests/turn_batch.rs:157)。
