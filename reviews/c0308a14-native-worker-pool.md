---
ide:
  viewer: review-document
  version: 1
  title: "ネイティブライブラリのワーカープール化"
  dock: right
  baseCommit: "0f4c4de49e39f28129dfbfbe934f36256302d9ea"
  lineBase:
    ".": "863b12c2abd40f156aeba73d75e173913bcaaa64"
---
# ネイティブライブラリのワーカープール化（チケット c0308a14）

## 概要

`UdpTurnServer` と `TurnServerDriver` を「1 セッション = 1 thread」から、上限付きの長寿命ワーカーに割り当てる方式へ変えました。thread を終えても scriptc の instance は破棄されず、開始と停止を繰り返すとメモリが増え続けたためです。あわせて、instance 1 つに残る量を約 163〜171 KiB から約 51 KiB に減らしました。

利用者から見た変化は 3 つです。

- 開始と停止を繰り返してもメモリが増えません（driver 1000 回で +191 MiB → +0.1 MiB）。
- 上限（既定は CPU の数）を超えたセッションは同じ thread に同居します。**同居すると trap の影響も共有し、速度は専用 thread より下がります。**
- event handler の中からの `start` / `spawn` / `handle_batch` は `Error::OnWorkerThread` になります（**動作の変更**）。

差分の比較元は親ブランチ `ticket/1567fd23-…` との分岐点で、このチケットの変更だけが入っています。コードはコミット `4e877a46d` が最後で、その後の取り込みはテスト補助と文書だけです。

## 全体マップ

<style>
.fl text{font:12px var(--review-mono);fill:currentColor}
.fl .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fl .same{stroke:var(--review-muted);fill:none}
.fl .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fl .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fl [data-review-link]{cursor:pointer}
.fl [data-review-link]:hover rect,.fl [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fl" viewBox="0 0 660 190" width="100%" role="img" aria-label="変更の全体マップ">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:native/kotlin/src/main/kotlin/werift/TurnServer.kt:126" tabindex="0"><rect x="10" y="10" width="190" height="44" rx="6"/><text x="20" y="28">章⑤ Kotlin / Swift</text><text x="20" y="45">TurnServer</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/server.rs:219" tabindex="0"><rect x="235" y="10" width="190" height="44" rx="6"/><text x="245" y="28">章③ Rust の入口</text><text x="245" y="45">server / driver</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/pool.rs:216" tabindex="0"><rect x="460" y="10" width="190" height="44" rx="6"/><text x="470" y="28">章② WorkerPool</text><text x="470" y="45">割り当て</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:440" tabindex="0"><rect x="460" y="100" width="190" height="44" rx="6"/><text x="470" y="118">章③④ Worker</text><text x="470" y="135">ループと停止</text></g>
<g class="box"><rect x="235" y="100" width="190" height="44" rx="6"/><text x="245" y="118">Library instance</text><text x="245" y="135">thread ごとに 1 つ</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/ip.ts:73" tabindex="0"><rect x="10" y="100" width="190" height="44" rx="6"/><text x="20" y="118">章① common</text><text x="20" y="135">instance の残留削減</text></g>
<path class="added" d="M200 32H235" marker-end="url(#m0)"/>
<path class="added" d="M425 32H460" marker-end="url(#m0)"/>
<path class="added" d="M555 54V100" marker-end="url(#m0)"/>
<path class="added" d="M460 122H425" marker-end="url(#m0)"/>
<path class="same" d="M200 122H235" marker-end="url(#m0)"/>
</svg>

矢印は呼び出しや利用の向きです。箱の番号が本文の章に対応します。

## 章① instance に残るメモリを減らした

残留の大半は、`werift_init` が作るモジュール変数でした。大きいものを 2 つ archive から外しています。

<style>
.fl text{font:12px var(--review-mono);fill:currentColor}
.fl .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fl .same{stroke:var(--review-muted);fill:none}
.fl .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fl .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fl [data-review-link]{cursor:pointer}
.fl [data-review-link]:hover rect,.fl [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fl" viewBox="0 0 660 220" width="100%" role="img" aria-label="instance に残るメモリの Before / After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/common/src/ip.ts:64" tabindex="0"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">① isIPv4 / isIPv6</text><text x="20" y="55">ip.ts:64</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/crc.ts:15" tabindex="0"><rect x="10" y="110" width="190" height="44" rx="6"/><text x="20" y="128">② crc.ts</text><text x="20" y="145">CRC32 の表だけ</text></g>
<g class="box"><rect x="240" y="20" width="190" height="44" rx="6"/><text x="250" y="38">正規表現 2 つ</text><text x="250" y="55">約 256 KiB</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/crc32c.ts:16" tabindex="0"><rect x="240" y="110" width="190" height="44" rx="6"/><text x="250" y="128">③ crc32c.ts</text><text x="250" y="145">CRC32C の表</text></g>
<g class="box"><rect x="470" y="65" width="180" height="44" rx="6"/><text x="480" y="83">archive の instance</text><text x="480" y="100">thread ごとに残る</text></g>
<path class="removed" d="M200 42H240" marker-end="url(#m1)"/>
<path class="removed" d="M430 42H470" marker-end="url(#m1)"/>
<path class="added" d="M105 20V6H560V65" marker-end="url(#m1)"/>
<path class="same" d="M105 154V180H560V109" marker-end="url(#m1)"/>
<path class="removed" d="M200 132H240" marker-end="url(#m1)"/>
<path class="removed" d="M430 132H470" marker-end="url(#m1)"/>
<text x="215" y="16">文字の走査</text>
<text x="215" y="176">表は CRC32 だけ</text>
<g transform="translate(10 198)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① `isIPv4` / `isIPv6` は、正規表現の代わりに文字を 1 回ずつ走査します。結果は `node:net` と同じで、文字列でない値には `false` を返します。[packages/common/src/ip.ts:64](review-diff:packages/common/src/ip.ts:64) と [packages/common/src/ip.ts:73](review-diff:packages/common/src/ip.ts:73) です。IPv4 の判定は [packages/common/src/ip.ts:25](review-diff:packages/common/src/ip.ts:25) が受け持ち、IPv6 の末尾の IPv4 にも使います。

② `crc.ts` には CRC32 と表だけが残りました。[packages/common/src/crc.ts:15](review-diff:packages/common/src/crc.ts:15)。表の生成と計算は、どの barrel にも入れない `crcCore.ts` に移しています。

③ CRC32C は SCTP だけが使うので、別ファイルにしました。[packages/common/src/crc32c.ts:16](review-diff:packages/common/src/crc32c.ts:16)。Sans-I/O barrel からは re-export せず（[packages/common/src/sansio.ts:6](review-diff:packages/common/src/sansio.ts:6)）、SCTP が個別に読み込みます（[packages/sctp/src/imports/commonSansIo.ts:3](review-diff:packages/sctp/src/imports/commonSansIo.ts:3)）。`werift-common` の公開 export は `index.ts` で保っています。

確認方法: [packages/common/tests/ip.test.ts:40](review-diff:packages/common/tests/ip.test.ts:40)（文字列でない値）、[packages/common/tests/pbt/ipCheck/ipCheckProperty.test.ts:9](review-file:packages/common/tests/pbt/ipCheck/ipCheckProperty.test.ts:9)（`node:net` との一致）、残留の計測は [native/rust/examples/leak.rs:15](review-file:native/rust/examples/leak.rs:15) です。

差分の読み順: [packages/common/src/ip.ts:25](review-diff:packages/common/src/ip.ts:25) → [packages/common/src/ip.ts:73](review-diff:packages/common/src/ip.ts:73) → [packages/common/src/crc32c.ts:16](review-diff:packages/common/src/crc32c.ts:16) → [tools/sans-io/inventory.test.mjs:116](review-diff:tools/sans-io/inventory.test.mjs:116)（マーカー付きファイルを barrel 同期の期待値から除く修正）。

## 章② セッションはプールのワーカーに割り当てる

開始のたびに thread を作る代わりに、空いたワーカー、新しいワーカー、最少のワーカーの順で選びます。

<style>
.fl text{font:12px var(--review-mono);fill:currentColor}
.fl .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fl .same{stroke:var(--review-muted);fill:none}
.fl .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fl .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fl [data-review-link]{cursor:pointer}
.fl [data-review-link]:hover rect,.fl [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fl" viewBox="0 0 660 230" width="100%" role="img" aria-label="セッションの配置の Before / After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="70" width="150" height="44" rx="6"/><text x="20" y="88">start / spawn</text><text x="20" y="105">呼び出し側</text></g>
<g class="box"><rect x="200" y="10" width="200" height="44" rx="6"/><text x="210" y="28">専用 thread を作る</text><text x="210" y="45">停止で thread 終了</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/pool.rs:133" tabindex="0"><rect x="200" y="120" width="200" height="44" rx="6"/><text x="210" y="138">① reserve</text><text x="210" y="155">pool.rs:133</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/pool.rs:216" tabindex="0"><rect x="450" y="120" width="200" height="44" rx="6"/><text x="460" y="138">② reserve の規則</text><text x="460" y="155">pool.rs:216</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:355" tabindex="0"><rect x="450" y="10" width="200" height="44" rx="6"/><text x="460" y="28">③ 長寿命ワーカー</text><text x="460" y="45">worker.rs:355</text></g>
<path class="removed" d="M85 70V32H200" marker-end="url(#m2)"/>
<path class="removed" d="M400 32H450" marker-end="url(#m2)"/>
<path class="added" d="M85 114V142H200" marker-end="url(#m2)"/>
<path class="added" d="M400 142H450" marker-end="url(#m2)"/>
<path class="added" d="M550 120V54" marker-end="url(#m2)"/>
<text x="96" y="24">毎回</text>
<text x="462" y="92">空き→新規→最少</text>
<g transform="translate(10 208)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① `reserve` はプールの lock の中で場所を予約し、新規ならその場で thread を作ります。[native/rust/src/pool.rs:133](review-diff:native/rust/src/pool.rs:133)。OS が thread を作れなければ数えずに `Error::Io` を返します。予約した直後にワーカーが失敗した場合は、別のワーカーでやり直します（[native/rust/src/pool.rs:106](review-diff:native/rust/src/pool.rs:106)）。

② 選ぶ規則は thread に依存しない純粋な計算です。[native/rust/src/pool.rs:216](review-diff:native/rust/src/pool.rs:216)。予約の時点でセッション数を増やすので、同時に開始した 2 つが空きを残して同居することはありません。生成の総数は `max_workers + max_replacements` までです。

③ ワーカーは `Library` を 1 つ読み込み、thread の寿命の間持ち続けます。[native/rust/src/worker.rs:355](review-diff:native/rust/src/worker.rs:355)。セッションは途中で移りません。

既定のプールは process 全体で 1 つの `static` です（[native/rust/src/pool.rs:71](review-diff:native/rust/src/pool.rs:71)）。thread 数の上限をプロセス全体で効かせる必要があり、UniFFI の入口にはプールの handle がないためです。

確認方法: [native/rust/src/pool/tests.rs:80](review-diff:native/rust/src/pool/tests.rs:80)（任意の順の開始・停止・失敗）、[native/rust/src/pool/tests.rs:155](review-diff:native/rust/src/pool/tests.rs:155)（並行）、[native/rust/tests/worker_reuse.rs:21](review-diff:native/rust/tests/worker_reuse.rs:21)（1000 回で生成 1 回）。

差分の読み順: [native/rust/src/pool.rs:29](review-diff:native/rust/src/pool.rs:29) → [native/rust/src/pool.rs:216](review-diff:native/rust/src/pool.rs:216) → [native/rust/src/pool.rs:133](review-diff:native/rust/src/pool.rs:133) → [native/rust/src/pool.rs:106](review-diff:native/rust/src/pool.rs:106)。

## 章③ 1 本のワーカーが順番に処理する

待ちを 1 つの `mio::Poll` にまとめ、1 回の番の処理量に上限を付けました。driver も `Condvar` で待つ専用 thread から、このループに移っています。

<style>
.fl text{font:12px var(--review-mono);fill:currentColor}
.fl .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fl .same{stroke:var(--review-muted);fill:none}
.fl .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fl .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fl [data-review-link]{cursor:pointer}
.fl [data-review-link]:hover rect,.fl [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fl" viewBox="0 0 660 260" width="100%" role="img" aria-label="ワーカーのループ">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="10" width="190" height="44" rx="6"/><text x="20" y="28">専用ループ</text><text x="20" y="45">server 1 件分</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:451" tabindex="0"><rect x="10" y="90" width="190" height="44" rx="6"/><text x="20" y="108">① poll</text><text x="20" y="125">worker.rs:451</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:465" tabindex="0"><rect x="235" y="90" width="190" height="44" rx="6"/><text x="245" y="108">② 命令 最大 32 件</text><text x="245" y="125">worker.rs:465</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:479" tabindex="0"><rect x="460" y="90" width="190" height="44" rx="6"/><text x="470" y="108">③ 各セッション 1 番</text><text x="470" y="125">worker.rs:479</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:490" tabindex="0"><rect x="460" y="170" width="190" height="44" rx="6"/><text x="470" y="188">④ 期限の timer</text><text x="470" y="205">worker.rs:490</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/server.rs:634" tabindex="0"><rect x="235" y="10" width="190" height="44" rx="6"/><text x="245" y="28">⑤ UdpSession</text><text x="245" y="45">4 socket まで</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/driver.rs:282" tabindex="0"><rect x="460" y="10" width="190" height="44" rx="6"/><text x="470" y="28">⑥ DriverSession</text><text x="470" y="45">入力 32 件まで</text></g>
<path class="removed" d="M105 54V90" marker-end="url(#m3)"/>
<path class="added" d="M200 112H235" marker-end="url(#m3)"/>
<path class="added" d="M425 112H460" marker-end="url(#m3)"/>
<path class="added" d="M555 134V170" marker-end="url(#m3)"/>
<path class="added" d="M460 192H105V134" marker-end="url(#m3)"/>
<path class="added" d="M510 90L360 54" marker-end="url(#m3)"/>
<path class="added" d="M580 90V54" marker-end="url(#m3)"/>
<text x="115" y="74">置き換え</text>
<g transform="translate(10 238)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① 処理が残っていれば timeout 0、なければ最も早い期限まで待ちます。[native/rust/src/worker.rs:451](review-diff:native/rust/src/worker.rs:451)。token は使い回さないので、閉じた socket の遅れたイベントは他のセッションに届きません。

② 開始・停止・番の依頼は 1 周に 32 件までです。開始と停止が集中しても、下の番と timer が回ります。[native/rust/src/worker.rs:465](review-diff:native/rust/src/worker.rs:465)。

③ 番を待つセッションを 1 回ずつ処理し、残りがあれば列の最後に戻します。[native/rust/src/worker.rs:479](review-diff:native/rust/src/worker.rs:479)。

④ 期限の来たセッションの timer を動かします。[native/rust/src/worker.rs:490](review-diff:native/rust/src/worker.rs:490)。driver の timer は今までどおり呼び出し側が動かします。期限は毎周、全セッションの保存値を走査して求めます（ABI は呼びません）。

⑤ UDP は 1 番で 4 socket まで、socket ごとに 1 batch（32 件）を処理します。[native/rust/src/server.rs:634](review-diff:native/rust/src/server.rs:634)。受信 buffer はワーカーで共有し、受信から送信まで thread をまたぎません。

⑥ driver は入力を合計 32 件で中断し、次の番で続きから処理します。[native/rust/src/driver.rs:282](review-diff:native/rust/src/driver.rs:282)。分割の位置は `handle_some` が返します（[native/rust/src/turn.rs:144](review-diff:native/rust/src/turn.rs:144)）。出力の順序と「失敗前の出力は残る」契約は変えていません。

確認方法: [native/rust/src/worker/tests.rs:300](review-diff:native/rust/src/worker/tests.rs:300)（大量の入力があっても隣が待たされない）、[native/rust/src/worker/tests/neighbors.rs:118](review-diff:native/rust/src/worker/tests/neighbors.rs:118)（命令が積もっても番が回る）、[native/rust/src/driver/tests.rs:145](review-diff:native/rust/src/driver/tests.rs:145)（長い batch の順序）。

差分の読み順: [native/rust/src/worker.rs:53](review-diff:native/rust/src/worker.rs:53) → [native/rust/src/worker.rs:440](review-diff:native/rust/src/worker.rs:440) → [native/rust/src/server.rs:634](review-diff:native/rust/src/server.rs:634) → [native/rust/src/driver.rs:282](review-diff:native/rust/src/driver.rs:282)。

## 章④ 停止・panic・trap はワーカーを保ったまま扱う

停止は thread の join ではなく、セッション単位の完了通知になりました。panic はそのセッションだけを終え、trap はワーカーごと隔離します。

<style>
.fl text{font:12px var(--review-mono);fill:currentColor}
.fl .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fl .same{stroke:var(--review-muted);fill:none}
.fl .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fl .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fl [data-review-link]{cursor:pointer}
.fl [data-review-link]:hover rect,.fl [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fl" viewBox="0 0 660 260" width="100%" role="img" aria-label="trap したときの Before / After">
<defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="10" width="190" height="44" rx="6"/><text x="20" y="28">trap（致命的）</text><text x="20" y="45">sink は戻らない</text></g>
<g class="box"><rect x="235" y="10" width="190" height="44" rx="6"/><text x="245" y="28">1 server が失敗</text><text x="245" y="45">thread を停止</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/worker.rs:255" tabindex="0"><rect x="10" y="90" width="190" height="44" rx="6"/><text x="20" y="108">① fail</text><text x="20" y="125">worker.rs:255</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/pool.rs:159" tabindex="0"><rect x="235" y="90" width="190" height="44" rx="6"/><text x="245" y="108">② quarantine</text><text x="245" y="125">pool.rs:159</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/server.rs:173" tabindex="0"><rect x="460" y="90" width="190" height="44" rx="6"/><text x="470" y="108">③ close_sockets</text><text x="470" y="125">server.rs:173</text></g>
<g class="box" data-review-link="review-diff:native/rust/src/driver.rs:86" tabindex="0"><rect x="460" y="170" width="190" height="44" rx="6"/><text x="470" y="188">④ refuse と待ちの解放</text><text x="470" y="205">driver.rs:86</text></g>
<g class="box"><rect x="235" y="170" width="190" height="44" rx="6"/><text x="245" y="188">⑤ Stopped を通知</text><text x="245" y="205">同居する全 session</text></g>
<path class="removed" d="M200 32H235" marker-end="url(#m4)"/>
<path class="added" d="M105 54V90" marker-end="url(#m4)"/>
<path class="added" d="M200 112H235" marker-end="url(#m4)"/>
<path class="added" d="M425 112H460" marker-end="url(#m4)"/>
<path class="added" d="M555 134V170" marker-end="url(#m4)"/>
<path class="added" d="M460 192H425" marker-end="url(#m4)"/>
<g transform="translate(10 238)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① trap の handler は、止まる thread の上でワーカーを終わらせます。ループ自体の panic も同じ経路です。[native/rust/src/worker.rs:255](review-diff:native/rust/src/worker.rs:255)。

② そのワーカーをプールから外します。[native/rust/src/pool.rs:159](review-diff:native/rust/src/pool.rs:159)。作り直せる数は `max_replacements` までで、尽きて 1 本もなければ `Error::NoWorker` です。

③ 止まった thread の stack にある socket は、fd を直接閉じます。[native/rust/src/server.rs:173](review-diff:native/rust/src/server.rs:173)。一方、epoll と waker の fd は閉じません。外の handle がまだ `wake` を呼ぶので、番号が使い回された別の fd に書かないためです。

④ 開始・`handle_batch`・停止の待ちを、最初の event handler より先にすべて解放します。handler がそれらを待つことがあるためです。[native/rust/src/driver.rs:86](review-diff:native/rust/src/driver.rs:86)。

⑤ 最後に、各セッションへ `Stopped` を 1 回ずつ通知します。

通常の停止では、プールの予約を返してから通知し、待ちを解放します（[native/rust/src/worker.rs:225](review-diff:native/rust/src/worker.rs:225)）。停止直後の開始が、同じワーカーを空きとして選べます。panic は処理ごとに `catch_unwind` し、該当セッションだけを終えます（[native/rust/src/worker.rs:572](review-diff:native/rust/src/worker.rs:572)）。開始に失敗した場合は、アプリの handler をワーカー上で破棄せず、呼び出し側へ渡します（[native/rust/src/worker.rs:235](review-diff:native/rust/src/worker.rs:235)）。handler の panic は、payload の破棄で再び panic する場合も外へ出しません（[native/rust/src/server.rs:113](review-diff:native/rust/src/server.rs:113)）。

確認方法: [native/rust/src/worker/tests.rs:165](review-diff:native/rust/src/worker/tests.rs:165)（trap）、[native/rust/src/worker/tests.rs:229](review-diff:native/rust/src/worker/tests.rs:229)（ループの panic）、[native/rust/src/worker/tests.rs:252](review-diff:native/rust/src/worker/tests.rs:252)（handler からの停止と開始）、[native/rust/src/pool/tests.rs:234](review-diff:native/rust/src/pool/tests.rs:234)（置換の上限）、[native/rust/src/worker/tests/neighbors.rs:73](review-diff:native/rust/src/worker/tests/neighbors.rs:73)（開始の失敗）、[native/rust/src/worker/tests/neighbors.rs:227](review-diff:native/rust/src/worker/tests/neighbors.rs:227)（隣への影響の property test）。

差分の読み順: [native/rust/src/worker.rs:74](review-diff:native/rust/src/worker.rs:74) → [native/rust/src/worker.rs:572](review-diff:native/rust/src/worker.rs:572) → [native/rust/src/worker.rs:225](review-diff:native/rust/src/worker.rs:225) → [native/rust/src/worker.rs:255](review-diff:native/rust/src/worker.rs:255) → [native/rust/src/server.rs:173](review-diff:native/rust/src/server.rs:173) → [native/rust/src/driver.rs:86](review-diff:native/rust/src/driver.rs:86)。

## 章⑤ 公開 API と binding

既存の `start` / `spawn` の呼び方は変わりません。次を足しています。

- Rust: `WorkerPool`、`start_on`、`spawn_on`（[native/rust/src/server.rs:219](review-diff:native/rust/src/server.rs:219)、[native/rust/src/driver.rs:124](review-diff:native/rust/src/driver.rs:124)）。
- UniFFI / Kotlin / Swift: `configureWorkerPool` と `workerPoolStats`（[native/rust/ffi/src/control.rs:189](review-diff:native/rust/ffi/src/control.rs:189)、[native/kotlin/src/main/kotlin/werift/TurnServer.kt:126](review-diff:native/kotlin/src/main/kotlin/werift/TurnServer.kt:126)）。
- エラー: `NoWorker`、`OnWorkerThread`、`PoolConfigured`（[native/rust/src/error.rs:24](review-diff:native/rust/src/error.rs:24)）。

呼び出し側の thread で動く `Library`・`TurnServer`・`SrtpSession`、C ABI / JNI はプールを使いません。SRTP の新しい driver API は作らず、同居できることだけをテスト用のセッションで確かめています（[native/rust/src/worker/tests.rs:447](review-diff:native/rust/src/worker/tests.rs:447)）。

## 具体例: 上限 1 のプールで server を 2 つ動かす

`max_workers = 1` で server A、B の順に開始し、A を止める場合です。

| 段階 | 通る場所 | 状態 |
| --- | --- | --- |
| A を開始 | 呼び出し側で bind（[native/rust/src/server.rs:245](review-diff:native/rust/src/server.rs:245)）→ `reserve`（章②） | ワーカーを 1 本生成、session 1 |
| B を開始 | 同じ経路。上限に達しているので最少のワーカー | 生成せず、session 2 |
| A に packet | `poll`（章③①）→ `socket_ready` → A の番（③⑤） | 同じ thread で受信・処理・送信 |
| A を停止 | 命令（③②）→ session を破棄 → 予約を返す → `Stopped`（章④） | socket は閉じ、session 1。thread は残る |
| B で trap | `fail`（章④） | ワーカーを隔離。次の開始は置換の枠があれば新規 |

A と B が同居している間に trap が起きると、両方が失われます。

## 判断理由

- **instance を破棄しない理由**: scriptc 0.6.0 に破棄の関数がありません。このプールは回避策で、破棄機能の代わりではありません。版も上げていません（0.6.1 は未公開）。
- **負荷はセッション数で測る**: 決定的でテストしやすいためです。通信量の偏りは反映しません。
- **セッションを移動しない**: library のセッションは作った thread でしか使えません。
- **handler からの開始を拒否**: 自分のワーカーの処理を待って固まる可能性があるためです。以前は別の server を開始できました。
- **CRC32C の表を遅延生成にしない**: 読み込み後にモジュールの状態を書き換えることを、ルートの `AGENTS.md` が禁じています。

## レビュアーに確認してほしい点・リスク

1. **多重化時の性能**: 上限までは専用 thread とほぼ同じですが、超えると下がります。合否の目安は単一セッションだけに置いています。下の表の値を受け入れるかが判断点です。
2. **互換性**: handler 内の `start` / `spawn` / `handle_batch` はエラーになります。`Error` は `#[non_exhaustive]` ではないので、網羅的に `match` している Rust の利用側は variant の追加でコンパイルできなくなります。`Panicked` のメッセージも変わりました。
3. **`Stopped` の順序**: `stop()` と trap が重なると、`stop()` が戻った後に `Stopped` が届くことがあります。
4. **handler の遅さ**: 同居する全セッションと、その `stop` を待たせます。
5. **設定の順序**: `configureWorkerPool` は、最初の server の開始と `workerPoolStats` より前に 1 回だけ呼べます。
6. **常駐するメモリ**: ワーカーは process の終了まで残ります。作ったプールを捨てても、1 本あたり約 51 KiB は戻りません。
7. **npm パッケージへの影響**: 章①は `native/` の外の `ice`・`webrtc`・`sctp` が使うコードも変えています。
8. **PR の順序**: チケットの記録（2026-12-26）では、親の 1567fd23 が `develop` に未マージです。先にこの変更の PR を出すと、差分が混ざります。
9. **未確認**: Android の実機、iOS、モバイルに適した既定の上限、scriptc 0.6.1。

## 検証結果

この文書の作成では、テストもベンチも実行していません。以下はチケット 7 章と設計資料 8.2 の記録の転記です。

| 検証 | 記録された結果 |
| --- | --- |
| `npm run type`、`test:small`、`sans-io:scriptc`（225 件） | 成功 |
| rtp の `test:browser`、`doc:check`、`test:types`、common の `pbt:deep` | 成功 |
| `native:smoke`（C・Rust・Kotlin、`-- swift`）、`native:package -- android` | 成功 |
| `cargo fmt --check`、`clippy -D warnings`、`ip_nonlocal_bind` のテスト | 成功 |
| レビュー指摘の対応後: `cargo test --workspace`、ユニットテスト 100 回、property test 1200 seed、`native:check`、`native:smoke` | 成功 |

計測（x64 Linux、load average 20〜40 の共有ホスト）:

| 項目 | 結果 |
| --- | --- |
| thread 1 本の残留 | 163.5 → 51.3 KiB（目安 60 KiB 以下） |
| 章①の前後の比（`bench_turn`） | 0.97〜1.03（目安 5% 以内） |
| 単一セッション 32 件の前後の比（`bench_turn`） | UDP の CPU 0.97〜0.99、driver 0.98〜1.08（目安 10% 以内） |

多重化したときのスループット比（プール既定値 13 ÷ 専用 thread、32 件、`bench_sessions`）:

| セッション数 | UDP | driver |
| --- | --- | --- |
| 1 | 1.01 | 0.90 |
| 4 | 1.00 | 1.02 |
| 16 | 0.76 | 0.60 |
| 64 | 0.86 | 0.62 |

driver の 1 件ずつは `bench_sessions` で約 1.5 倍速く、`bench_turn` ではほぼ同じでした。この差の理由は調べていません。全条件の値は [docs/design/sans-io-followup-plan.md:444](review-file:docs/design/sans-io-followup-plan.md:444) からの節にあります。
