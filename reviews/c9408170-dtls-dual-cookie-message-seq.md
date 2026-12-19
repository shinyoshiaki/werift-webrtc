---
ide:
  viewer: review-document
  version: 1
  title: "素の UDP の dual-stack client も cookie 付き ClientHello を message_seq 1 で送る（偽造 HVR のリスクは文書化）"
  dock: right
  baseCommit: "5b5a3a8f91ef843bd0900b7762f2f866101c2f89"
---
# 素の UDP の dual-stack client も cookie 付き ClientHello を message_seq 1 で送る（偽造 HVR のリスクは文書化）

## 概要

`protocolVersions: [1.3, 1.2]` の `DtlsClient` が、素の UDP（既定の `peerIdentityMode: "datagram-address"`）でも HelloVerifyRequest（HVR）への cookie 付き ClientHello を `message_seq` 1 で送るようになりました。ICE では以前から 1 です。

- **直ったこと**: pion/dtls（v2 / v3）と OpenSSL の `DTLSv1_listen()` に、待ち時間なしで DTLS 1.2 で接続できます。develop（v0.29.4）では、どちらとも handshake が完了しませんでした。
- **受け入れたリスク**: 素の UDP の HVR は認証されません。偽の HVR が本物の ServerHello より先に届くと、BoringSSL 系の DTLS 1.3 server が handshake を切ります（`EXCESS_HANDSHAKE_DATA`）。これを「生の DTLS の既知のセキュリティリスク」として README と changelog に書き、BoringSSL 実機テストで固定しました。
- **コードの変更量**: src は [packages/dtls/src/client.ts:885](review-diff:packages/dtls/src/client.ts:885) の条件 1 か所だけです。以前の「条件がそろえば 2 秒後に 1 へ昇格する」実装は方針変更により全部削除しました。

| 相手（素の UDP） | develop（v0.29.4） | このブランチ |
| --- | --- | --- |
| pion/dtls v3 / v2 | 接続しない | 接続（待ち時間なし） |
| OpenSSL `DTLSv1_listen()` | 接続しない | 接続 |
| werift 1.2、OpenSSL の通常の accept | 接続 | 接続 |
| werift の DTLS 1.3 server | 接続 | 接続 |
| BoringSSL 系 DTLS 1.3 server | 接続（偽の HVR があっても） | 接続。ただし偽の HVR が先に届くと切断（2 章） |

## 全体マップ

箱の番号は章の番号です。緑の矢印がこのブランチで変わった経路です。

<style>
.c94map text{font:12px var(--review-mono);fill:currentColor}
.c94map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c94map .same{stroke:var(--review-muted);fill:none}
.c94map .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c94map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c94map [data-review-link]{cursor:pointer}
.c94map [data-review-link]:hover rect,.c94map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c94map" viewBox="0 0 700 290" role="img" aria-label="変更の全体マップ">
  <defs>
    <marker id="c94map-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/dtls/src/client.ts:885" tabindex="0">
    <rect x="10" y="20" width="220" height="44" rx="6"/>
    <text x="20" y="38">1章 DtlsClient [1.3, 1.2]</text><text x="20" y="54">client.ts:885 cookie CH → seq 1</text>
  </g>
  <g class="box">
    <rect x="470" y="20" width="220" height="44" rx="6"/>
    <text x="480" y="38">pion/dtls・DTLSv1_listen</text><text x="480" y="54">strict な DTLS 1.2 server</text>
  </g>
  <g class="box">
    <rect x="470" y="110" width="220" height="44" rx="6"/>
    <text x="480" y="128">BoringSSL 系 DTLS 1.3</text><text x="480" y="144">偽 HVR 時に切断（2章）</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/README.md:127" tabindex="0">
    <rect x="10" y="110" width="220" height="44" rx="6"/>
    <text x="20" y="128">2章 README / changelog</text><text x="20" y="144">README.md:127 リスクを明記</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:113" tabindex="0">
    <rect x="470" y="210" width="220" height="44" rx="6"/>
    <text x="480" y="228">3章 pion 実機ハーネス</text><text x="480" y="244">tests/e2e/pion（新規）</text>
  </g>
  <g class="box" data-review-link="review-diff:scripts/vitest-cache-path.mjs:11" tabindex="0">
    <rect x="10" y="210" width="220" height="44" rx="6"/>
    <text x="20" y="228">4章 Vitest キャッシュ</text><text x="20" y="244">vitest-cache-path.mjs（冗長）</text>
  </g>
  <path class="added" d="M230 42H468" marker-end="url(#c94map-arrow)"/>
  <text x="262" y="34">cookie CH seq 1 → 接続</text>
  <path class="added" d="M230 56L468 124" marker-end="url(#c94map-arrow)"/>
  <text x="300" y="104">偽 HVR 時も seq 1</text>
  <path class="same" d="M230 132H468" marker-end="url(#c94map-arrow)"/>
  <text x="262" y="150">挙動を記述</text>
  <path class="added" d="M580 210V66" marker-end="url(#c94map-arrow)"/>
  <text x="586" y="190">Docker で実機接続</text>
  <path class="added" d="M230 232H468" marker-end="url(#c94map-arrow)"/>
  <text x="262" y="226">Dockerfile が import 先をコピー</text>
  <g transform="translate(10 266)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

- 1 章: 振る舞いの変更そのもの（src の 1 行）。
- 2 章: その代償として受け入れたリスクを、ドキュメントと BoringSSL 実機テストで固定。
- 3 章: pion/dtls と実際に接続できることを確かめる Docker ハーネス（このチケットで新規）。
- 4 章: 途中の CI 失敗への対応。develop の同じ目的の修正とマージで重なり、**現在は効いていません**（後述）。

## 1章 cookie 付き ClientHello の message_seq を経路によらず 1 にする

**結論**: `peerIdentityMode` の条件を外し、素の UDP でも ICE と同じく `message_seq` 1 にしました。DTLS 1.2 のみの client と同じ規則（RFC 6347 §4.2.2）です。

<style>
.c94f1 text{font:12px var(--review-mono);fill:currentColor}
.c94f1 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c94f1 .same{stroke:var(--review-muted);fill:none}
.c94f1 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c94f1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c94f1 [data-review-link]{cursor:pointer}
.c94f1 [data-review-link]:hover rect,.c94f1 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c94f1" viewBox="0 0 700 270" role="img" aria-label="cookie 付き ClientHello の Before / After">
  <defs>
    <marker id="c94f1-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-file:packages/dtls/src/client.ts:826" tabindex="0">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① continueDualAfterHvr</text><text x="20" y="54">client.ts:826 HVR(cookie)</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/client.ts:885" tabindex="0">
    <rect x="250" y="20" width="200" height="44" rx="6"/>
    <text x="260" y="38">② resendDual…WithCookie</text><text x="260" y="54">client.ts:885 seq の決定</text>
  </g>
  <g class="box" data-review-link="review-file:packages/dtls/src/client.ts:890" tabindex="0">
    <rect x="490" y="20" width="200" height="44" rx="6"/>
    <text x="500" y="38">③ Flight1.exec</text><text x="500" y="54">client.ts:890 送信</text>
  </g>
  <g class="box">
    <rect x="490" y="150" width="200" height="44" rx="6"/>
    <text x="500" y="168">④ server が受理</text><text x="500" y="184">ServerHello… → 接続</text>
  </g>
  <g class="box">
    <rect x="250" y="150" width="200" height="44" rx="6"/>
    <text x="260" y="168">⑤ server が無視</text><text x="260" y="184">再送のみ → タイムアウト</text>
  </g>
  <path class="same" d="M210 42H248" marker-end="url(#c94f1-arrow)"/>
  <path class="added" d="M450 42H488" marker-end="url(#c94f1-arrow)"/>
  <text x="252" y="88">素の UDP: seq 0 → 1</text>
  <path class="added" d="M600 64V148" marker-end="url(#c94f1-arrow)"/>
  <text x="606" y="110">seq 1</text>
  <path class="removed" d="M540 64L420 148" marker-end="url(#c94f1-arrow)"/>
  <text x="470" y="130">seq 0</text>
  <text x="10" y="228">pion / DTLSv1_listen が相手の場合。ICE は Before も seq 1 だった。</text>
  <g transform="translate(10 240)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

**①** HVR を受けた dual-stack client は、DTLS 1.3 用に作った最初の ClientHello（CH-A）の本体を使い回し、cookie だけ差し替えて再送します。入口は [packages/dtls/src/client.ts:826](review-file:packages/dtls/src/client.ts:826) の `continueDualAfterHvr` で、ここは変えていません。

**②** `resendDualClientHelloWithCookie` が送信前に `message_seq` を決めます。変更はここだけです（[packages/dtls/src/client.ts:885](review-diff:packages/dtls/src/client.ts:885)）。

```diff
-    if (
-      legacyCookie &&
-      legacyCookie.length > 0 &&
-      this.peerIdentityMode === "authenticated-single-peer"
-    ) {
+    if (legacyCookie && legacyCookie.length > 0) {
       this.dtls.sequenceNumber = 1;
     }
```

cookie があれば経路によらず 1 です。直前のコメントも、リスクと固定テストを指す内容に書き換えました（[packages/dtls/src/client.ts:875](review-diff:packages/dtls/src/client.ts:875)）。

**③** `Flight1.exec` が `dtls.sequenceNumber` を `message_seq` にして送ります（[packages/dtls/src/client.ts:890](review-file:packages/dtls/src/client.ts:890)、変更なし）。

**④⑤** pion/dtls は cookie 付き ClientHello の `message_seq` が 1 でなければ無視し、OpenSSL の `DTLSv1_listen()` は cookie の後を `message_seq` 1 から続けます。develop では素の UDP だけ 0 だったため ⑤ になり、再送を続けてタイムアウトしていました。変更後は ④ で DTLS 1.2 として接続します。

### 確認方法

- [packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:21](review-diff:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:21): ICE（`authenticated-single-peer`）と素の UDP（`datagram-address`）の両方で、`message_seq` 1 以外の cookie 付き ClientHello を捨てる経路を通して、送った ClientHello が `["0:false", "1:true"]`（seq:cookie の有無）で接続することを確かめます。観測ヘルパーは [packages/dtls/tests/utils.ts:1492](review-diff:packages/dtls/tests/utils.ts:1492) に移しました。
- [packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442](review-diff:packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442): 素の UDP の dual-stack client が OpenSSL `s_server -listen` に DTLS 1.2 で接続します（新規）。② を旧条件に戻すと `no "listen_dual_stack" within 10000 ms` で失敗することを確かめています。
- pion/dtls 実機での確認は 3 章。

### 差分の読み順

1. [packages/dtls/src/client.ts:885](review-diff:packages/dtls/src/client.ts:885)
2. [packages/dtls/tests/utils.ts:1492](review-diff:packages/dtls/tests/utils.ts:1492)
3. [packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:21](review-diff:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:21)
4. [packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442](review-diff:packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442)

## 2章 受け入れたリスク: 偽の HVR で BoringSSL 系 DTLS 1.3 server が切断する

**結論**: 同じ偽の HVR を入力にすると、develop は DTLS 1.3 で接続し、このブランチは切断されます。この差を「素の UDP の既知のリスク」として README・changelog に書き、BoringSSL 実機テストで固定しました。

<style>
.c94f2 text{font:12px var(--review-mono);fill:currentColor}
.c94f2 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c94f2 .box.warn rect{stroke:var(--review-warning);stroke-width:2}
.c94f2 .same{stroke:var(--review-muted);fill:none}
.c94f2 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c94f2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c94f2 [data-review-link]{cursor:pointer}
.c94f2 [data-review-link]:hover rect,.c94f2 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c94f2" viewBox="0 0 700 330" role="img" aria-label="偽の HVR を受けたときの Before / After">
  <defs>
    <marker id="c94f2-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box warn">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① 偽の HVR</text><text x="20" y="54">ServerHello より先に到着</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/client.ts:885" tabindex="0">
    <rect x="250" y="20" width="200" height="44" rx="6"/>
    <text x="260" y="38">② resendDual…WithCookie</text><text x="260" y="54">client.ts:885</text>
  </g>
  <g class="box">
    <rect x="490" y="20" width="200" height="44" rx="6"/>
    <text x="500" y="38">③ BoringSSL DTLS 1.3</text><text x="500" y="54">ServerHello 送信済み</text>
  </g>
  <g class="box">
    <rect x="490" y="140" width="200" height="44" rx="6"/>
    <text x="500" y="158">④ CH-A 再送とみなす</text><text x="500" y="174">無視 → DTLS 1.3 で接続</text>
  </g>
  <g class="box warn">
    <rect x="250" y="140" width="200" height="44" rx="6"/>
    <text x="260" y="158">⑤ 新しい ClientHello</text><text x="260" y="174">EXCESS_HANDSHAKE_DATA</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/README.md:127" tabindex="0">
    <rect x="10" y="240" width="200" height="44" rx="6"/>
    <text x="20" y="258">⑥ README / changelog</text><text x="20" y="274">README.md:127</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/boringssl/interop.test.ts:412" tabindex="0">
    <rect x="250" y="240" width="200" height="44" rx="6"/>
    <text x="260" y="258">⑦ BoringSSL 実機テスト</text><text x="260" y="274">interop.test.ts:412</text>
  </g>
  <path class="same" d="M210 42H248" marker-end="url(#c94f2-arrow)"/>
  <path class="same" d="M450 42H488" marker-end="url(#c94f2-arrow)"/>
  <text x="456" y="34">cookie CH</text>
  <path class="removed" d="M600 64V138" marker-end="url(#c94f2-arrow)"/>
  <text x="606" y="104">seq 0</text>
  <path class="added" d="M540 64L410 138" marker-end="url(#c94f2-arrow)"/>
  <text x="420" y="104">seq 1</text>
  <path class="added" d="M300 184L140 238" marker-end="url(#c94f2-arrow)"/>
  <text x="120" y="212">明記</text>
  <path class="added" d="M350 184V238" marker-end="url(#c94f2-arrow)"/>
  <text x="356" y="216">固定</text>
  <g transform="translate(10 300)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
  <g transform="translate(380 300)">
    <rect x="0" y="2" width="20" height="14" rx="3" fill="none" stroke="var(--review-warning)" stroke-width="2"/><text x="26" y="14">攻撃・リスク</text>
  </g>
</svg>

**①** 素の UDP の HVR には認証がありません。server のアドレスを送信元に偽装した UDP を client に送れる攻撃者が、本物の ServerHello より先に偽の HVR を届けると、client は DTLS 1.2 の cookie 経路に入ります。

**②** 1 章の変更により、このときの cookie 付き ClientHello も `message_seq` 1 になります（[packages/dtls/src/client.ts:885](review-diff:packages/dtls/src/client.ts:885)）。偽物と本物の HVR は client から区別できないので、ここでは防げません。

**③④⑤** BoringSSL 系の DTLS 1.3 server は、すでに CH-A に ServerHello を返しています。develop の `message_seq` 0 なら CH-A の再送として無視し（④、DTLS 1.3 で接続）、`message_seq` 1 なら ServerHello の後の新しい ClientHello として `EXCESS_HANDSHAKE_DATA` で切ります（⑤）。

**⑥** README の「Dual-stack cookie ClientHello `message_seq`」に、成立条件・影響を受けない構成・v0.29.4 との違いを書きました（[packages/dtls/README.md:127](review-diff:packages/dtls/README.md:127)）。HVR の既知の制約から「dual client と `DTLSv1_listen()` が完了しない」を外しました（[packages/dtls/README.md:261](review-diff:packages/dtls/README.md:261)）。changelog は Behavior changes に置きました（[changelog.md:18](review-diff:changelog.md:18)）。

**⑦** BoringSSL 実機テストを「偽の HVR でも DTLS 1.3 で接続する」から「切断する（documented risk）」に反転しました（[packages/dtls/tests/e2e/boringssl/interop.test.ts:412](review-diff:packages/dtls/tests/e2e/boringssl/interop.test.ts:412)）。`EXCESS_HANDSHAKE_DATA` で reject されることと、cookie 付き ClientHello が `message_seq` 1 であることを確かめます（[packages/dtls/tests/e2e/boringssl/interop.test.ts:436](review-diff:packages/dtls/tests/e2e/boringssl/interop.test.ts:436)）。ハーネスの説明も合わせました（[packages/dtls/tests/e2e/boringssl/README.md:145](review-diff:packages/dtls/tests/e2e/boringssl/README.md:145)）。

### 誰が起こせるか

| 状況 | develop（素の UDP で seq 0） | このブランチ |
| --- | --- | --- |
| 攻撃者なし | 接続 | 接続（DTLS 1.3 server は HVR を送らない） |
| off-path の攻撃者（通信は見えないが送信元を偽装した UDP を送れる） | 接続 | client の IP / port を知り、偽の HVR を ServerHello より先に届ければ切断。ロスや RTT の条件は要らない |
| on-path の攻撃者 | ServerHello を落とせば止められる | 同じ（偽の HVR でも止められる） |
| ICE（`authenticated-single-peer`） | 偽の HVR は届かない | 変わらない |
| werift の DTLS 1.3 server | 接続 | 接続（seq 1 の ClientHello を黙って捨てる） |
| DTLS 1.2 のみの client（`[V1_2]`） | 影響なし | 影響なし |

on-path の攻撃者は、もともと handshake を止められます。新しく増えたのは「off-path で送信元を偽装できる攻撃者が、BoringSSL 系 DTLS 1.3 server との handshake を止められる」ことです。

### 確認方法

- `npm run test:boringssl:docker` で ⑦ を含む 24 件が通過（検証結果の表）。

### 差分の読み順

1. [packages/dtls/README.md:127](review-diff:packages/dtls/README.md:127)
2. [packages/dtls/README.md:261](review-diff:packages/dtls/README.md:261)
3. [changelog.md:18](review-diff:changelog.md:18)
4. [packages/dtls/tests/e2e/boringssl/interop.test.ts:412](review-diff:packages/dtls/tests/e2e/boringssl/interop.test.ts:412)
5. [packages/dtls/tests/e2e/boringssl/README.md:145](review-diff:packages/dtls/tests/e2e/boringssl/README.md:145)

## 3章 pion/dtls 実機ハーネスを追加する

**結論**: Go が無いホストでも `npm run test:pion:docker` だけで、pion/dtls v3.1.16 / v2.2.12 の DTLS 1.2 server に素の UDP の dual-stack client を接続させるテストを足しました。develop には無い新規コンポーネントなので、消えた経路はありません。

<style>
.c94f3 text{font:12px var(--review-mono);fill:currentColor}
.c94f3 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c94f3 .same{stroke:var(--review-muted);fill:none}
.c94f3 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c94f3 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c94f3 [data-review-link]{cursor:pointer}
.c94f3 [data-review-link]:hover rect,.c94f3 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c94f3" viewBox="0 0 700 250" role="img" aria-label="pion ハーネスの呼び出し関係">
  <defs>
    <marker id="c94f3-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/run-docker.sh:22" tabindex="0">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① run-docker.sh</text><text x="20" y="54">test:pion:docker</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/Dockerfile:9" tabindex="0">
    <rect x="250" y="20" width="200" height="44" rx="6"/>
    <text x="260" y="38">② Dockerfile</text><text x="260" y="54">Go で v3 / v2 をビルド</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:60" tabindex="0">
    <rect x="490" y="20" width="200" height="44" rx="6"/>
    <text x="500" y="38">③ interop.test.ts:60</text><text x="500" y="54">server 起動・client 接続</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/server/internal/echo/echo.go:32" tabindex="0">
    <rect x="490" y="140" width="200" height="44" rx="6"/>
    <text x="500" y="158">④ echo.go:32 Serve</text><text x="500" y="174">port 通知・"pion:" で返信</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:113" tabindex="0">
    <rect x="250" y="140" width="200" height="44" rx="6"/>
    <text x="260" y="158">⑤ interop.test.ts:113</text><text x="260" y="174">["0:false", "1:true"]</text>
  </g>
  <path class="added" d="M210 42H248" marker-end="url(#c94f3-arrow)"/>
  <path class="added" d="M450 42H488" marker-end="url(#c94f3-arrow)"/>
  <text x="452" y="80">npm run test:pion</text>
  <path class="added" d="M600 64V138" marker-end="url(#c94f3-arrow)"/>
  <text x="606" y="104">spawn</text>
  <path class="added" d="M490 162H452" marker-end="url(#c94f3-arrow)"/>
  <text x="456" y="200">JSON イベントと echo</text>
  <g transform="translate(10 220)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

**①** リポジトリのルートを探して Docker イメージを build し、そのまま実行します（[packages/dtls/tests/e2e/pion/run-docker.sh:22](review-diff:packages/dtls/tests/e2e/pion/run-docker.sh:22)）。

**②** 1 段目で `go.mod` / `go.sum` に固定した pion/dtls v3.1.16 と v2.2.12 の echo server をビルドし、2 段目の Node.js 24 イメージにコピーします（[packages/dtls/tests/e2e/pion/Dockerfile:9](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:9)）。

**③** server ごとに `test.each` で、バイナリを起動して port を受け取り、素の UDP の dual-stack client（`[V1_3, V1_2]`）で接続して `hello-werift` を送ります（[packages/dtls/tests/e2e/pion/interop.test.ts:60](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:60)）。バイナリが無ければ skip し、`WERIFT_REQUIRE_PION_DTLS=1`（Docker 内）のときは skip せず失敗します。

**④** pion の echo server は port を JSON で出し、1 つの接続を受けて handshake の後に `pion:` を付けて返します（[packages/dtls/tests/e2e/pion/server/internal/echo/echo.go:32](review-diff:packages/dtls/tests/e2e/pion/server/internal/echo/echo.go:32)）。

**⑤** 送った ClientHello が `["0:false", "1:true"]`、DTLS 1.2、返信が `pion:hello-werift`、server 側も connected、エラーなしを確かめます（[packages/dtls/tests/e2e/pion/interop.test.ts:113](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:113)）。

コマンドと検証の指針は [packages/dtls/package.json:31](review-diff:packages/dtls/package.json:31) と [packages/dtls/AGENTS.md:36](review-diff:packages/dtls/AGENTS.md:36)、使い方は [packages/dtls/tests/e2e/pion/README.md](review-file:packages/dtls/tests/e2e/pion/README.md) にあります。

### 確認方法

- `npm run test:pion:docker` で v3 / v2 の 2 件が通過（検証結果の表）。
- このハーネスで develop の client（`message_seq` 0）を試した記録はありません。develop で接続しない根拠は、1 章の self12 テスト（pion と同じく seq 1 以外を捨てる経路）と、pion の挙動の調査（チケット本文）です。

### 差分の読み順

1. [packages/dtls/tests/e2e/pion/run-docker.sh:22](review-diff:packages/dtls/tests/e2e/pion/run-docker.sh:22)
2. [packages/dtls/tests/e2e/pion/Dockerfile:9](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:9)
3. [packages/dtls/tests/e2e/pion/server/internal/echo/echo.go:32](review-diff:packages/dtls/tests/e2e/pion/server/internal/echo/echo.go:32)
4. [packages/dtls/tests/e2e/pion/interop.test.ts:60](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:60)
5. [packages/dtls/tests/e2e/pion/interop.test.ts:113](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:113)

## 4章 CI の Vitest キャッシュ衝突への対応（現在は冗長）

**結論**: 並列 CI で共有の Vitest モジュールキャッシュを複数のランナーが同時に消し合い、`packages/ice` のテストが起動直後に `ENOTEMPTY` で失敗したため、ランナーごとのキャッシュ置き場を返す `ciVitestFsModuleCachePath()` を足しました（`1b4342ded`）。ただし develop が同じ目的の修正（`4c417b44a`、`test.fsModuleCachePath`）を入れ、マージ後の実効値は develop 側の設定です。**このチケットの指定は効いていません。**

<style>
.c94f4 text{font:12px var(--review-mono);fill:currentColor}
.c94f4 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c94f4 .same{stroke:var(--review-muted);fill:none}
.c94f4 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c94f4 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c94f4 [data-review-link]{cursor:pointer}
.c94f4 [data-review-link]:hover rect,.c94f4 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c94f4" viewBox="0 0 700 300" role="img" aria-label="Vitest キャッシュの置き場所の Before / After">
  <defs>
    <marker id="c94f4-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker>
  </defs>
  <g class="box">
    <rect x="10" y="20" width="200" height="44" rx="6"/>
    <text x="20" y="38">① scripts/ci.mjs</text><text x="20" y="54">WERIFT_CI_PARALLEL 並列</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/ice/vitest.config.mts:8" tabindex="0">
    <rect x="250" y="20" width="200" height="44" rx="6"/>
    <text x="260" y="38">② vitest.config.mts ×11</text><text x="260" y="54">ice/vitest.config.mts:8</text>
  </g>
  <g class="box">
    <rect x="490" y="20" width="200" height="44" rx="6"/>
    <text x="500" y="38">③ ルート共有キャッシュ</text><text x="500" y="54">node_modules/.vitest-cache</text>
  </g>
  <g class="box">
    <rect x="490" y="120" width="200" height="44" rx="6"/>
    <text x="500" y="138">④ develop 4c417b44a</text><text x="500" y="154">&lt;pkg&gt;/node_modules/…（実効）</text>
  </g>
  <g class="box" data-review-link="review-diff:scripts/vitest-cache-path.mjs:11" tabindex="0">
    <rect x="250" y="120" width="200" height="44" rx="6"/>
    <text x="260" y="138">⑤ ciVitestFsModuleCachePath</text><text x="260" y="154">トップレベル指定（無効）</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/boringssl/Dockerfile:68" tabindex="0">
    <rect x="10" y="210" width="200" height="44" rx="6"/>
    <text x="20" y="228">⑥ Dockerfile ×2</text><text x="20" y="244">.mjs をイメージへコピー</text>
  </g>
  <path class="same" d="M210 42H248" marker-end="url(#c94f4-arrow)"/>
  <path class="removed" d="M450 42H488" marker-end="url(#c94f4-arrow)"/>
  <text x="452" y="82">ENOTEMPTY</text>
  <path class="added" d="M430 64L540 118" marker-end="url(#c94f4-arrow)"/>
  <text x="470" y="108">test 内の指定</text>
  <path class="added" d="M350 64V118" marker-end="url(#c94f4-arrow)"/>
  <text x="356" y="96">import</text>
  <path class="added" d="M280 164L120 208" marker-end="url(#c94f4-arrow)"/>
  <text x="90" y="188">import 先が要る</text>
  <g transform="translate(10 272)">
    <line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
    <line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text>
    <line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text>
  </g>
</svg>

**①** `npm run ci` は `WERIFT_CI_PARALLEL` を付けて複数パッケージのテストを並列に起動します。変更なし。

**②** このチケットで 11 個の `vitest.config.mts` のトップレベルに `fsModuleCachePath: ciVitestFsModuleCachePath()` を足しました（例: [packages/ice/vitest.config.mts:8](review-diff:packages/ice/vitest.config.mts:8)）。

**③** 以前は全ランナーがルートの `node_modules/.vitest-cache` を共有し、lockfile 変更後に同時に消そうとして `ENOTEMPTY: directory not empty, rmdir '/workspace/node_modules/.vitest-cache'` で `packages/ice` が 0.2 s で失敗しました。

**④** develop の `4c417b44a` は `test` の中に `fsModuleCachePath: <cwd>/node_modules/.vitest-cache` を入れて同じ衝突を解消しています。マージ後のワークツリーで `packages/ice` の解決済み設定を `createVitest` で読むと、`WERIFT_CI_PARALLEL=1` のとき `/workspace/packages/ice/node_modules/.vitest-cache`（develop 側の値）、無いとき `undefined` でした。

**⑤** つまり [scripts/vitest-cache-path.mjs:11](review-diff:scripts/vitest-cache-path.mjs:11) の返す `node_modules/.vitest-cache/ci/<project>` は使われていません。

**⑥** 一方、② の import のため、Docker ハーネスのイメージにこのファイルが無いと設定の読み込みで失敗します。それで BoringSSL と pion の Dockerfile にコピーを足しました（[packages/dtls/tests/e2e/boringssl/Dockerfile:68](review-diff:packages/dtls/tests/e2e/boringssl/Dockerfile:68)、[packages/dtls/tests/e2e/pion/Dockerfile:29](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:29)）。チケット 8.10 には「develop の `4c417b44a` でこの import が入り、develop でも Docker テストが失敗していた」とありますが、誤りです。develop の `vitest.config.mts` はこのファイルを import しておらず、import を足したのはこのチケットの `1b4342ded` です。

### 確認方法

- 実効値は上の `createVitest` による確認だけです。CI（`npm run ci`）はこの文書の作成時には再実行していません。

### 差分の読み順

1. [scripts/vitest-cache-path.mjs:11](review-diff:scripts/vitest-cache-path.mjs:11)
2. [packages/ice/vitest.config.mts:8](review-diff:packages/ice/vitest.config.mts:8)
3. [packages/dtls/tests/e2e/boringssl/Dockerfile:68](review-diff:packages/dtls/tests/e2e/boringssl/Dockerfile:68)
4. [packages/dtls/tests/e2e/pion/Dockerfile:29](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:29)

## 具体例の通し追跡: pion/dtls v3 に素の UDP で接続する

入力: `new DtlsClient({ protocolVersions: [V1_3, V1_2] })`（`peerIdentityMode` は既定の `datagram-address`）を、pion/dtls v3.1.16 の echo server に向けて `connect()` する（3 章 ③ のテストそのもの）。

1. **全体マップ**: 1 章の箱から「pion/dtls・DTLSv1_listen」の箱へ向かう緑の矢印を通ります。
2. **CH-A**: client は 1.3 と 1.2 の両方を提示した ClientHello を `message_seq` 0、cookie なしで送ります（形は `0:false`）。
3. **HVR**: pion は DTLS 1.2 を選び、cookie 付きの HVR を返します。1 章の図の ① に入ります。
4. **seq の決定**: 1 章の図の ② で cookie があるので `message_seq` 1。develop ならここで 0 になり、図の赤い点線（⑤）へ進んでいました。
5. **送信と受理**: ③ で `1:true` の ClientHello を送り、pion は ④ で受理して ServerHello 以降を返します。DTLS 1.2 で接続します（`isDtls13 === false`）。
6. **確認**: client が `hello-werift` を送り、pion が `pion:hello-werift` を返します。3 章 ⑤ のアサーションがすべて通ります。

同じ client が BoringSSL 系 DTLS 1.3 server に向かい、途中で偽の HVR が先に届いた場合は、手順 3 が 2 章の図の ① に置き換わり、手順 5 で ⑤（切断）に進みます。

## 判断理由

以前の実装は、偽の HVR への耐性を保つため「エコーしない HVR・cookie の一致・2 秒の待ち時間」がそろったときだけ `message_seq` 1 に昇格していました。しかし次の問題が残りました。

- レコード番号の乱数化やエコー限定の再チャレンジなど、判定と状態が増えた。
- pion との接続が約 2 秒遅れる。
- それでも BoringSSL 系の切断は、ロスや高 RTT の条件で残った。

素の UDP の HVR はそもそも認証できないので、ユーザーの決定（「生の DTLS にはセキュリティリスクがある」という立て付けで、シンプルかつ互換性重視にする）に従い、RFC 6347 §4.2.2 どおりの `message_seq` 1 に統一しました。昇格のために足した `dualCookieMessageSeq.ts`、`Flight3.resendWithMessageSeq`、`DtlsContext.followOnlyEchoedCookieRechallenge` と、関連する property test（`dualCookiePromotion` / `strictServerPromotion` / `lenientServerPromotion`）は削除し、src の develop との差分は 1 章の 1 か所だけです。

## リスク

- **偽の HVR による切断（2 章）**: 受け入れたリスクです。昇格方式で必要だった「ServerHello が 2 秒以内に届かない」という条件が無くなったので、off-path の攻撃は以前より成立しやすくなっています。実環境での成立しやすさは評価していません。
- **4 章の冗長な CI 設定**: 11 個の `vitest.config.mts` の `ciVitestFsModuleCachePath()`、`scripts/vitest-cache-path.mjs`、2 つの Dockerfile の COPY は、現在は効果がありません。残すと「キャッシュは `.vitest-cache/ci/<project>` にある」と誤解させ、Docker ハーネスに余計な依存を作ります。develop の版に戻して削除するのが妥当ですが、この文書の作成では変更していません。

## 検証結果

`a7cb01a8f` に方針変更の変更を加えた状態で、`ticket queue-command` を使って実行しました（その後自動コミットされ、develop をマージしています。マージ後の再実行はしていません）。

| 検証 | 期待 | 結果 |
| --- | --- | --- |
| OpenSSL `-listen` の新規テストを旧条件（ICE だけ seq 1）に戻して実行 | 失敗する | `no "listen_dual_stack" within 10000 ms` で失敗。戻すと通過 |
| `packages/dtls` の `npm test` | すべて通過 | 2720 通過（24 skipped、retry なし） |
| `packages/dtls` とルートの `npm run type` | 通過 | 通過 |
| `test:boringssl:docker` | 偽の HVR のテストを含めて通過 | 24 通過（Dockerfile の COPY 追加前は設定の読み込みで失敗） |
| `test:pion:docker` | v3 / v2 と接続 | 2 通過 |
| `pbt:deep --suite helloVerifyRequest,handshake` | 失敗 0 | 300 / 200 通過 |
| `packages/ice` の解決済み `fsModuleCachePath`（`createVitest`、この文書の作成時） | — | `WERIFT_CI_PARALLEL=1` で develop 側の値。トップレベルの指定は使われない |

**未確認**

- ICE の経路（`test:interop-develop`、Pion WebRTC SPED ハーネス）は再実行していません。ICE は従来から `message_seq` 1 で、今回の変更は ICE の動作を変えないためです。
- develop マージ（`c1e5b1561`）後のテスト一式と CI は再実行していません。
- off-path の攻撃が実環境でどれくらい成立しやすいかは評価していません。
