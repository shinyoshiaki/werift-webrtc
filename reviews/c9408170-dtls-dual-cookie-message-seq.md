---
ide:
  viewer: review-document
  version: 1
  title: "素の UDP の dual-stack client も cookie 付き ClientHello を message_seq 1 で送り、偽造 HVR のリスクは文書化する"
  dock: right
  baseCommit: "a7cb01a8f39db6726f8c9a320abce00df066a600"
---
# 素の UDP の dual-stack client も cookie 付き ClientHello を message_seq 1 で送り、偽造 HVR のリスクは文書化する

`protocolVersions: [1.3, 1.2]` の `DtlsClient` は、素の UDP（既定の `peerIdentityMode: "datagram-address"`）でも、HelloVerifyRequest（HVR、server が送り元を確かめるために cookie を返すメッセージ）に答える cookie 付き ClientHello を `message_seq` 1 で送るようになりました。ICE ではもともと 1 でした。これで pion/dtls（v2 / v3）と OpenSSL の `DTLSv1_listen()` に、待ち時間なしで接続できます。

その代わり、偽造した HVR で BoringSSL 系の DTLS 1.3 server との handshake を切られることがあります。これは素の UDP（生の DTLS）の既知のセキュリティリスクとして README と changelog に書きました。以前の「条件がそろったら 2 秒後に 1 へ昇格する」仕組みは、方針変更により削除しました。

## 変更前後の流れ（pion/dtls が相手の場合）

<style>
.c95-seq{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.c95-seq>div{flex:1 1 360px;min-width:320px}
.c95-seq svg text{fill:var(--review-fg);font-size:12px}
.c95-seq svg .muted{fill:var(--review-muted)}
.c95-seq svg .bad{fill:var(--review-danger);font-weight:bold}
.c95-seq svg .good{fill:var(--review-success);font-weight:bold}
.c95-seq svg .life{stroke:var(--review-border);stroke-dasharray:3 3}
.c95-seq svg .msg{stroke:var(--review-muted);stroke-width:1.2}
.c95-seq svg .msgBad{stroke:var(--review-danger);stroke-width:1.6}
.c95-seq svg .msgGood{stroke:var(--review-success);stroke-width:2}
.c95-seq svg .box{fill:var(--review-surface);stroke:var(--review-border)}
.c95-legend{font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px}
.c95-legend b.bad{color:var(--review-danger)} .c95-legend b.good{color:var(--review-success)}
</style>

<div class="c95-seq">
<div>
<svg viewBox="0 0 380 300" width="100%" role="img" aria-label="変更前: pion との handshake が止まる">
<defs><marker id="c95a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker></defs>
<text x="8" y="18" class="bad">Before（develop / v0.29.4）</text>
<rect class="box" x="10" y="30" width="140" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="230" y="30" width="140" height="28" rx="4"/><text x="252" y="48">pion/dtls server</text>
<line class="life" x1="80" y1="58" x2="80" y2="290"/><line class="life" x1="300" y1="58" x2="300" y2="290"/>
<line class="msg" x1="80" y1="85" x2="298" y2="85" marker-end="url(#c95a)"/><text x="90" y="80">CH-A（message_seq 0、cookie なし）</text>
<line class="msg" x1="300" y1="115" x2="82" y2="115" marker-end="url(#c95a)"/><text x="90" y="110">HVR（cookie X）</text>
<line class="msgBad" x1="80" y1="155" x2="298" y2="155" marker-end="url(#c95a)"/><text x="90" y="150" class="bad">cookie 付き CH（message_seq 0）</text>
<text x="170" y="175" class="bad">pion は 0 を無視</text>
<text x="90" y="225" class="bad">素の UDP だけ 0 にしていたため、</text>
<text x="90" y="243" class="bad">再送し続けてタイムアウト</text>
</svg>
</div>
<div>
<svg viewBox="0 0 380 300" width="100%" role="img" aria-label="変更後: message_seq 1 で接続する">
<defs><marker id="c95b" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker><marker id="c95c" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-success)"/></marker></defs>
<text x="8" y="18" class="good">After（このブランチ）</text>
<rect class="box" x="10" y="30" width="140" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="230" y="30" width="140" height="28" rx="4"/><text x="252" y="48">pion/dtls server</text>
<line class="life" x1="80" y1="58" x2="80" y2="290"/><line class="life" x1="300" y1="58" x2="300" y2="290"/>
<line class="msg" x1="80" y1="85" x2="298" y2="85" marker-end="url(#c95b)"/><text x="90" y="80">CH-A（message_seq 0、cookie なし）</text>
<line class="msg" x1="300" y1="115" x2="82" y2="115" marker-end="url(#c95b)"/><text x="90" y="110">HVR（cookie X）</text>
<line class="msgGood" x1="80" y1="155" x2="298" y2="155" marker-end="url(#c95c)"/><text x="90" y="150" class="good">cookie 付き CH（message_seq 1）</text>
<line class="msg" x1="300" y1="190" x2="82" y2="190" marker-end="url(#c95b)"/><text x="90" y="185">ServerHello … （flight 4）</text>
<text x="90" y="225" class="good">ICE と同じ規則で、待ち時間なしに</text>
<text x="90" y="243" class="good">DTLS 1.2 で接続</text>
</svg>
</div>
</div>
<div class="c95-legend">同じ pion の HVR から始まり、cookie 付き ClientHello の message_seq だけが違います。<b class="bad">赤</b>は止まる経路、<b class="good">緑</b>は変更した箇所です。</div>

変更は [packages/dtls/src/client.ts:888](review-file:packages/dtls/src/client.ts:888) の 1 か所です。`resendDualClientHelloWithCookie` で `message_seq` を 1 にする条件から、`peerIdentityMode === "authenticated-single-peer"`（ICE のときだけ）を外しました。これで DTLS 1.2 のみの client と同じ扱いになります。OpenSSL の `DTLSv1_listen()` も cookie の後は `message_seq` 1 から続けるため、親チケットで既知の制約としていた「dual client と `DTLSv1_listen()` が完了しない」も解消しました。

## 素の UDP で受け入れたセキュリティリスク

素の UDP では HVR に認証がありません。BoringSSL 系の DTLS 1.3 server が相手のとき、偽の HVR が本物の ServerHello より先に届くと、次のように handshake が切れます。

<style>
.c95-risk{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.c95-risk>div{flex:1 1 360px;min-width:320px}
.c95-risk svg text{fill:var(--review-fg);font-size:12px}
.c95-risk svg .muted{fill:var(--review-muted)}
.c95-risk svg .bad{fill:var(--review-danger);font-weight:bold}
.c95-risk svg .good{fill:var(--review-success);font-weight:bold}
.c95-risk svg .warn{fill:var(--review-warning);font-weight:bold}
.c95-risk svg .life{stroke:var(--review-border);stroke-dasharray:3 3}
.c95-risk svg .msg{stroke:var(--review-muted);stroke-width:1.2}
.c95-risk svg .msgWarn{stroke:var(--review-warning);stroke-width:1.6;stroke-dasharray:5 4}
.c95-risk svg .msgBad{stroke:var(--review-danger);stroke-width:2}
.c95-risk svg .msgGood{stroke:var(--review-success);stroke-width:2}
.c95-risk svg .box{fill:var(--review-surface);stroke:var(--review-border)}
.c95-risk-legend{font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px}
.c95-risk-legend b.bad{color:var(--review-danger)} .c95-risk-legend b.good{color:var(--review-success)} .c95-risk-legend b.warn{color:var(--review-warning)}
</style>

<div class="c95-risk">
<div>
<svg viewBox="0 0 380 320" width="100%" role="img" aria-label="変更前: 偽の HVR が来ても DTLS 1.3 で接続">
<defs><marker id="c95r1" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker></defs>
<text x="8" y="18" class="good">Before: message_seq 0（develop）</text>
<rect class="box" x="10" y="30" width="130" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="240" y="30" width="130" height="28" rx="4"/><text x="250" y="48">BoringSSL DTLS 1.3</text>
<line class="life" x1="75" y1="58" x2="75" y2="310"/><line class="life" x1="305" y1="58" x2="305" y2="310"/>
<line class="msg" x1="75" y1="82" x2="303" y2="82" marker-end="url(#c95r1)"/><text x="85" y="77">CH-A（1.3 と 1.2 の両方を提示）</text>
<line class="msgWarn" x1="200" y1="105" x2="77" y2="118" marker-end="url(#c95r1)"/><text x="130" y="100" class="warn">偽の HVR（攻撃者）</text>
<line class="msg" x1="305" y1="150" x2="77" y2="150" marker-end="url(#c95r1)"/><text x="85" y="145">ServerHello（1.3）を送信済み</text>
<line class="msg" x1="75" y1="185" x2="303" y2="185" marker-end="url(#c95r1)"/><text x="85" y="180">cookie 付き CH（message_seq 0）</text>
<text x="85" y="210" class="good">BoringSSL: CH-A の再送とみなして無視</text>
<text x="85" y="260" class="good">DTLS 1.3 で接続</text>
</svg>
</div>
<div>
<svg viewBox="0 0 380 320" width="100%" role="img" aria-label="変更後: 偽の HVR で BoringSSL が切断">
<defs><marker id="c95r2" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker><marker id="c95r3" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-danger)"/></marker></defs>
<text x="8" y="18" class="bad">After: message_seq 1（このブランチ）</text>
<rect class="box" x="10" y="30" width="130" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="240" y="30" width="130" height="28" rx="4"/><text x="250" y="48">BoringSSL DTLS 1.3</text>
<line class="life" x1="75" y1="58" x2="75" y2="310"/><line class="life" x1="305" y1="58" x2="305" y2="310"/>
<line class="msg" x1="75" y1="82" x2="303" y2="82" marker-end="url(#c95r2)"/><text x="85" y="77">CH-A（1.3 と 1.2 の両方を提示）</text>
<line class="msgWarn" x1="200" y1="105" x2="77" y2="118" marker-end="url(#c95r2)"/><text x="130" y="100" class="warn">偽の HVR（攻撃者）</text>
<line class="msg" x1="305" y1="150" x2="77" y2="150" marker-end="url(#c95r2)"/><text x="85" y="145">ServerHello（1.3）を送信済み</text>
<line class="msgBad" x1="75" y1="185" x2="303" y2="185" marker-end="url(#c95r3)"/><text x="85" y="180" class="bad">cookie 付き CH（message_seq 1）</text>
<text x="85" y="210" class="bad">BoringSSL: ServerHello の後の新しい</text>
<text x="85" y="226" class="bad">ClientHello → EXCESS_HANDSHAKE_DATA</text>
<text x="85" y="260" class="bad">handshake が切断される</text>
</svg>
</div>
</div>
<div class="c95-risk-legend">同じ偽の HVR を入力にしています。cookie 付き ClientHello の message_seq が 0 なら BoringSSL は再送とみなして無視し、1 なら新しいメッセージとして拒否します。<b class="warn">黄</b>は攻撃者の偽造、<b class="bad">赤</b>は切断の経路です。</div>

この挙動は BoringSSL 実機のテスト [packages/dtls/tests/e2e/boringssl/interop.test.ts:412](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts:412) で固定しています。このテストは、cookie 付き ClientHello が `message_seq` 1 であることと、接続が `EXCESS_HANDSHAKE_DATA` で失敗することを確かめます。

### 誰が起こせるか

| 状況 | develop（素の UDP で `message_seq` 0） | このブランチ |
| --- | --- | --- |
| 攻撃者なし | 接続 | 接続。DTLS 1.3 server は HVR を送らないので、cookie 経路に入らない |
| off-path の攻撃者（通信は見えないが、server を装った UDP を送れる） | 接続 | 偽の HVR が本物の ServerHello より先に届けば切断。ロスや往復時間の条件は要らない |
| on-path の攻撃者（中間者など） | ServerHello を落とせば止められる | 同じ。偽の HVR でも止められる |
| ICE（`authenticated-single-peer`） | 偽の HVR は届かない | 変わらない |
| werift の DTLS 1.3 server | 接続 | 接続。`message_seq` 1 の ClientHello を黙って捨てる（親チケット 7.15） |
| DTLS 1.2 のみの client（`[V1_2]`） | 影響なし | 影響なし。切られる DTLS 1.3 handshake がない |

off-path の攻撃者が成功するには、client の IP と port を知り、送信元を偽装した UDP が client まで届き、本物の ServerHello より先に偽の HVR を届ける必要があります。ただし、以前の昇格方式で必要だった「ServerHello が 2 秒以内に届かない」という条件は要らなくなりました。その分、攻撃は成立しやすくなっています。

リスクの記述は [packages/dtls/README.md:127](review-diff:packages/dtls/README.md:127) の「Dual-stack cookie ClientHello `message_seq`」と、[changelog.md:7](review-diff:changelog.md:7)（Behavior changes）にあります。

## server の種類ごとの結果

| 相手（素の UDP） | develop（v0.29.4） | このブランチ |
| --- | --- | --- |
| pion/dtls v3 / v2 | 接続しない | 接続（待ち時間なし） |
| OpenSSL `DTLSv1_listen()` | 接続しない | 接続 |
| werift 1.2、OpenSSL の通常の accept | 接続 | 接続 |
| BoringSSL 系 DTLS 1.3 | 接続（偽の HVR があっても） | 接続。偽の HVR が先に届くと切断（上のリスク） |
| werift の DTLS 1.3 | 接続 | 接続 |

## この方式を選んだ理由

以前の実装は、偽の HVR への耐性を保つために「エコーしない HVR、cookie の一致、2 秒の待ち時間」がそろったときだけ `message_seq` 1 に昇格していました。その結果、次の問題が残りました。

- レコード番号の乱数化やエコーに限った再チャレンジなど、判定と状態が増えた。
- pion との接続が約 2 秒遅れる。
- それでも BoringSSL 系の切断は、ロスや高い往復時間の条件で残った。

素の UDP の HVR は、そもそも認証できません。そこで「生の DTLS にはセキュリティリスクがある」と明記したうえで、RFC 6347 §4.2.2 どおりの `message_seq` 1 に統一しました。

- src の develop との差分は [packages/dtls/src/client.ts](review-diff:packages/dtls/src/client.ts:888) の 1 か所だけです。
- 昇格のために足した `dualCookieMessageSeq.ts`、`Flight3.resendWithMessageSeq`、`DtlsContext.followOnlyEchoedCookieRechallenge` と、関連する property test は削除しました。

## テスト

- [packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts): ICE と素の UDP の両方で、`message_seq` 1 以外の cookie 付き ClientHello を受け付けない server と `["0:false", "1:true"]` で接続します。
- [packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442](review-file:packages/dtls/tests/e2e/self12_openssl_record_recovery.test.ts:442): 素の UDP の dual-stack client が OpenSSL の `-listen`（`DTLSv1_listen()`）に DTLS 1.2 で接続します（新規）。
- [packages/dtls/tests/e2e/pion/interop.test.ts](review-file:packages/dtls/tests/e2e/pion/interop.test.ts): pion/dtls v3.1.16 / v2.2.12 の実機に `["0:false", "1:true"]` で接続します（`npm run test:pion:docker`）。
- [packages/dtls/tests/e2e/boringssl/interop.test.ts:412](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts:412): 上のリスクを固定します。
- Docker のハーネスは、develop の変更（`vitest.config.mts` が `scripts/vitest-cache-path.mjs` を読む）で設定の読み込みに失敗していました。[packages/dtls/tests/e2e/boringssl/Dockerfile:68](review-diff:packages/dtls/tests/e2e/boringssl/Dockerfile:68) と [packages/dtls/tests/e2e/pion/Dockerfile:29](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:29) で、このファイルをコピーするようにしました。

## 検証結果

いずれも `a7cb01a8f` に未コミットの変更を加えた状態で、`ticket queue-command` を使って実行しました。

| 検証 | 期待 | 結果 |
| --- | --- | --- |
| OpenSSL `-listen` の新規テストを、旧条件（ICE だけ 1）に一時的に戻して実行 | 失敗する | `no "listen_dual_stack" within 10000 ms` で失敗。戻すと通過 |
| `packages/dtls` の `npm test` | すべて通過 | 2720 通過（24 skipped、retry なし） |
| `packages/dtls` とルートの `npm run type` | 通過 | 通過 |
| `test:boringssl:docker` | 偽の HVR のテストを含めて通過 | 24 通過（Dockerfile 修正前は設定の読み込みで失敗） |
| `test:pion:docker` | v3 / v2 と接続 | 2 通過 |
| `pbt:deep --suite helloVerifyRequest,handshake` | 失敗 0 | 300 / 200 通過 |

**未確認**

- ICE の経路（`test:interop-develop`、Pion WebRTC SPED ハーネス）は再実行していません。ICE は従来から `message_seq` 1 で、今回の変更は ICE の動作を変えないためです。
- off-path の攻撃が実環境でどれくらい成立しやすいかは評価していません。
