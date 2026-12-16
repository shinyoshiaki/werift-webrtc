---
ide:
  viewer: review-document
  version: 1
  title: "素の UDP の dual-stack client は、pion 型の server にだけ 2 秒後に message_seq 1 で送り直して接続する"
  dock: right
  baseCommit: "13d2f824c7b41bf9012d97d7da456d7588bd96aa"
---
# 素の UDP の dual-stack client は、pion 型の server にだけ 2 秒後に message_seq 1 で送り直して接続する

`protocolVersions: [1.3, 1.2]` で素の UDP（既定の `peerIdentityMode: "datagram-address"`）を使う `DtlsClient` は、pion/dtls（v2 / v3）と接続できるようになりました。これまでは HelloVerifyRequest（HVR、server が送り元を確かめるために cookie を返すメッセージ）に答える cookie 付き ClientHello を `message_seq` 0 でしか送らず、`message_seq` 1 しか受け付けない pion とのハンドシェイクが止まっていました。

今回、次の 3 つがそろったときだけ、使用中の cookie のまま `message_seq` 1 で 1 回だけ送り直します。pion とは約 2 秒遅れて接続します。

1. HVR が、client の送った ClientHello のレコード番号を返していない（エコーしない）。
2. その HVR の cookie が使用中の cookie と同じ。
3. 最初の cookie 付き ClientHello から 2 秒（往復が長い経路では 2 往復）たっても ServerHello が来ない。

ICE の経路と、レコード番号をエコーする server（werift、OpenSSL）の挙動は変わりません。偽の HVR で昇格させられたり cookie を差し替えられたりしないよう、cookie の差し替えはエコーした HVR に限り、レコード番号の開始値を乱数にしました。

## 変更前後の流れ（pion/dtls が相手の場合）

<style>
.c94-seq{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.c94-seq>div{flex:1 1 360px;min-width:320px}
.c94-seq svg text{fill:var(--review-fg);font-size:12px}
.c94-seq svg .muted{fill:var(--review-muted)}
.c94-seq svg .bad{fill:var(--review-danger);font-weight:bold}
.c94-seq svg .good{fill:var(--review-success);font-weight:bold}
.c94-seq svg .life{stroke:var(--review-border);stroke-dasharray:3 3}
.c94-seq svg .msg{stroke:var(--review-muted);stroke-width:1.2}
.c94-seq svg .msgBad{stroke:var(--review-danger);stroke-width:1.6}
.c94-seq svg .msgGood{stroke:var(--review-success);stroke-width:2}
.c94-seq svg .box{fill:var(--review-surface);stroke:var(--review-border)}
.c94-seq svg .boxBad{fill:none;stroke:var(--review-danger);stroke-width:1.5}
.c94-seq svg .boxGood{fill:none;stroke:var(--review-success);stroke-width:1.5}
.c94-legend{font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px}
.c94-legend b.bad{color:var(--review-danger)} .c94-legend b.good{color:var(--review-success)}
</style>

<div class="c94-seq">
<div>
<svg viewBox="0 0 380 360" width="100%" role="img" aria-label="変更前: pion との handshake が止まる">
<defs><marker id="c94a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker></defs>
<text x="8" y="18" class="bad">Before（develop / v0.29.4）</text>
<rect class="box" x="10" y="30" width="140" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="230" y="30" width="140" height="28" rx="4"/><text x="252" y="48">pion/dtls server</text>
<line class="life" x1="80" y1="58" x2="80" y2="350"/><line class="life" x1="300" y1="58" x2="300" y2="350"/>
<line class="msg" x1="80" y1="85" x2="298" y2="85" marker-end="url(#c94a)"/><text x="90" y="80">CH-A（message_seq 0、cookie なし）</text>
<line class="msg" x1="300" y1="115" x2="82" y2="115" marker-end="url(#c94a)"/><text x="90" y="110">HVR（cookie X、server 自身の番号）</text>
<text x="90" y="135" class="muted">1.3 engine を park、Flight3 へ</text>
<line class="msg" x1="80" y1="160" x2="298" y2="160" marker-end="url(#c94a)"/><text x="90" y="155">cookie 付き CH（message_seq 0）</text>
<text x="200" y="178" class="bad">pion は 0 を無視</text>
<line class="msgBad" x1="300" y1="205" x2="82" y2="205" marker-end="url(#c94a)"/><text x="90" y="200">CH-A 再送への HVR（cookie X、seq 0）</text>
<rect class="boxBad" x="88" y="218" width="270" height="44" rx="4"/>
<text x="96" y="236" class="bad">isStaleHelloVerifyRequest → stale</text>
<text x="96" y="253" class="muted">古い CH への遅れた応答と区別できない</text>
<text x="88" y="300" class="bad">cookie 付き CH を seq 0 で再送し続け、</text>
<text x="88" y="318" class="bad">タイムアウトする</text>
</svg>
</div>
<div>
<svg viewBox="0 0 380 360" width="100%" role="img" aria-label="変更後: 2 秒後に message_seq 1 で送り直して接続する">
<defs><marker id="c94b" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-muted)"/></marker><marker id="c94c" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-success)"/></marker></defs>
<text x="8" y="18" class="good">After（このブランチ）</text>
<rect class="box" x="10" y="30" width="140" height="28" rx="4"/><text x="20" y="48">DtlsClient [1.3, 1.2]</text>
<rect class="box" x="230" y="30" width="140" height="28" rx="4"/><text x="252" y="48">pion/dtls server</text>
<line class="life" x1="80" y1="58" x2="80" y2="350"/><line class="life" x1="300" y1="58" x2="300" y2="350"/>
<line class="msg" x1="80" y1="85" x2="298" y2="85" marker-end="url(#c94b)"/><text x="90" y="80">CH-A（message_seq 0、cookie なし）</text>
<line class="msg" x1="300" y1="115" x2="82" y2="115" marker-end="url(#c94b)"/><text x="90" y="110">HVR（cookie X、server 自身の番号）</text>
<text x="90" y="135" class="muted">park、番号の開始を 0x10000 + 乱数に</text>
<line class="msg" x1="80" y1="160" x2="298" y2="160" marker-end="url(#c94b)"/><text x="90" y="155">cookie 付き CH（message_seq 0）</text>
<line class="msg" x1="300" y1="205" x2="82" y2="205" marker-end="url(#c94b)"/><text x="90" y="200">CH-A 再送への HVR（cookie X、seq 0）</text>
<rect class="boxGood" x="88" y="218" width="270" height="44" rx="4"/>
<text x="96" y="236" class="good">noteHelloVerifyRequest: 証拠として記録</text>
<text x="96" y="253" class="muted">エコーなし・cookie X は使用中の cookie</text>
<text x="90" y="282" class="good">2 秒経過・ServerHello なし → 昇格</text>
<line class="msgGood" x1="80" y1="300" x2="298" y2="300" marker-end="url(#c94c)"/><text x="90" y="295" class="good">cookie 付き CH（message_seq 1、cookie X）</text>
<text x="90" y="330" class="good">pion が flight 4 を返し、DTLS 1.2 で接続</text>
</svg>
</div>
</div>
<div class="c94-legend">凡例: 灰色は変更前後で同じ処理、<b class="bad">赤</b>は止まる箇所、<b class="good">緑</b>は追加した処理です。どちらも同じ pion の HVR から始まり、CH-A 再送への HVR をどう扱うかで分かれます。</div>

pion の HVR は client の ClientHello のレコード番号を返さず、server 自身の連番を使います。v3 は `message_seq` 0 の cookie 付き ClientHello を黙って捨て、v2 は同じ HVR を返し直します。どちらの場合も、変更前の client は届いた HVR を古い ClientHello への遅れた応答とみなして無視していました（[packages/dtls/src/flight/client/flight3.ts:152](review-file:packages/dtls/src/flight/client/flight3.ts:152) の `isStaleHelloVerifyRequest`）。この規則は classic DTLS 1.2 client と共通なので変えていません。代わりに、昇格を判断する状態を別に持たせました。

## 昇格の判定

判定の状態は新規ファイル [packages/dtls/src/flight/client/dualCookieMessageSeq.ts:62](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:62) の `DualCookieMessageSeqPromotion` に置き、`DtlsClient` の `@internal` フィールドとして持たせています。module scope の状態はありません。

| 条件 | 内容 | 根拠 |
| --- | --- | --- |
| 対象 | 素の UDP の dual cookie 経路で、`probing` 中、ServerHello 未受信、未昇格。ICE ではこの状態を作らない | [packages/dtls/src/client.ts:1429](review-file:packages/dtls/src/client.ts:1429) `noteDualCookieHelloVerifyRequest` |
| 証拠 | HVR のレコード番号が、送ったどの ClientHello とも park 後の CH-A 再送とも一致しない。かつ cookie が使用中の cookie と同じ | [dualCookieMessageSeq.ts:139](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:139) `noteHelloVerifyRequest` |
| 待ち時間 | 最初の cookie 付き ClientHello から `max(2 s, 2 × 往復)`。下限は `2 × INITIAL_RTO_MS` | [dualCookieMessageSeq.ts:13](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:13) |
| 昇格時点 | 最後の証拠の cookie が、その時点の使用中の cookie と同じ | [dualCookieMessageSeq.ts:164](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:164) `readyToPromote` |
| 昇格後 | 1 回だけ。その後は `message_seq` 0 に戻らない | [dualCookieMessageSeq.ts:177](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:177) `markPromoted` |

- 待ち時間は単調な時計（`performance.now()`、[dualCookieMessageSeq.ts:25](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:25)）で測ります。時計は constructor で注入できます。往復は、CH-A を送り始めてから engine を park させた HVR が届くまでの時間です。この起点は `connect()` のたびに取り直します（[packages/dtls/src/client.ts:1345](review-file:packages/dtls/src/client.ts:1345)）。
- 昇格の処理は [packages/dtls/src/client.ts:1480](review-file:packages/dtls/src/client.ts:1480) の `promoteDualCookieMessageSeq` です。待ち時間まで 1 回だけ眠り、タイマーが単調時計より早く起きた場合は眠り直します。条件を確かめ直してから [packages/dtls/src/flight/client/flight3.ts:88](review-file:packages/dtls/src/flight/client/flight3.ts:88) の `Flight3.resendWithMessageSeq(1)` を呼びます。証拠の HVR の cookie は使わず、使用中の cookie 付き ClientHello を `message_seq` だけ変えて送り直します。
- 保持する状態は、自分の CH-A 再送のレコード番号（engine の再送上限で数が決まる）と、証拠の cookie 1 個だけです。偽の HVR をいくつ受けても増えません。

## 偽の HVR への備え

素の UDP では HVR に認証がなく、送信元を偽装できる off-path の攻撃者も HVR を送れます。昇格の仕組みが新しい攻撃手段にならないよう、次の 3 か所で止めています。いずれも素の UDP の dual cookie 経路でだけ有効にし、classic DTLS 1.2 client と ICE は変えていません。

<style>
.c94-gate{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.c94-gate>div{flex:1 1 360px;min-width:320px}
.c94-gate svg text{fill:var(--review-fg);font-size:12px}
.c94-gate svg .muted{fill:var(--review-muted)}
.c94-gate svg .bad{fill:var(--review-danger);font-weight:bold}
.c94-gate svg .good{fill:var(--review-success);font-weight:bold}
.c94-gate svg .n{fill:var(--review-surface);stroke:var(--review-border)}
.c94-gate svg .nBad{fill:var(--review-surface);stroke:var(--review-danger);stroke-width:1.8}
.c94-gate svg .nGood{fill:var(--review-surface);stroke:var(--review-success);stroke-width:1.8}
.c94-gate svg line{stroke:var(--review-muted)}
.c94-gate svg line.bad{stroke:var(--review-danger);stroke-width:1.6}
.c94-gate svg line.good{stroke:var(--review-success);stroke-width:1.6}
.c94-gate-legend{font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px}
.c94-gate-legend b.bad{color:var(--review-danger)} .c94-gate-legend b.good{color:var(--review-success)}
</style>

<div class="c94-gate">
<div>
<svg viewBox="0 0 380 330" width="100%" role="img" aria-label="昇格だけを足した場合: 偽の cookie が昇格した ClientHello に入る">
<text x="8" y="18" class="bad">昇格だけを足した場合（2・3 回目のレビューで指摘）</text>
<rect class="n" x="20" y="32" width="340" height="40" rx="5"/><text x="30" y="50">偽の HVR: 別の cookie Y、message_seq 1、</text><text x="30" y="65">送っていない番号（または予測できた 0x10000）</text>
<line x1="190" y1="72" x2="190" y2="92"/>
<rect class="nBad" x="20" y="92" width="340" height="40" rx="5"/><text x="30" y="110" class="bad">isStaleHelloVerifyRequest → 新しい再チャレンジ</text><text x="30" y="125" class="muted">message_seq ≥ 1 なら従う既存の規則</text>
<line class="bad" x1="190" y1="132" x2="190" y2="152"/>
<rect class="nBad" x="20" y="152" width="340" height="32" rx="5"/><text x="30" y="173" class="bad">使用中の cookie が X → Y に替わる</text>
<line class="bad" x1="190" y1="184" x2="190" y2="204"/>
<rect class="nBad" x="20" y="204" width="340" height="40" rx="5"/><text x="30" y="222" class="bad">証拠ありで 2 秒後に昇格</text><text x="30" y="237" class="muted">cookie は照合していない</text>
<line class="bad" x1="190" y1="244" x2="190" y2="264"/>
<rect class="nBad" x="20" y="264" width="340" height="52" rx="5"/><text x="30" y="282" class="bad">pion: cookie Y の CH を access_denied で拒否</text><text x="30" y="298" class="bad">seq 0 を受け付ける 1.2 server: transcript が</text><text x="30" y="312" class="bad">食い違い handshake_failure</text>
</svg>
</div>
<div>
<svg viewBox="0 0 380 330" width="100%" role="img" aria-label="このブランチ: 偽の HVR は cookie を替えられず、証拠にもならない">
<text x="8" y="18" class="good">このブランチ（最終 HEAD）</text>
<rect class="n" x="20" y="32" width="340" height="40" rx="5"/><text x="30" y="50">偽の HVR: 別の cookie Y、message_seq 1、</text><text x="30" y="65">送っていない番号（開始番号は 0x10000 + 乱数）</text>
<line x1="190" y1="72" x2="190" y2="92"/>
<rect class="nGood" x="20" y="92" width="340" height="40" rx="5"/><text x="30" y="110" class="good">isStaleHelloVerifyRequest → stale</text><text x="30" y="125" class="muted">エコー以外の再チャレンジには従わない</text>
<line class="good" x1="190" y1="132" x2="190" y2="152"/>
<rect class="nGood" x="20" y="152" width="340" height="32" rx="5"/><text x="30" y="173" class="good">使用中の cookie は X のまま</text>
<line class="good" x1="190" y1="184" x2="190" y2="204"/>
<rect class="nGood" x="20" y="204" width="340" height="40" rx="5"/><text x="30" y="222" class="good">noteHelloVerifyRequest: Y ≠ X なので証拠にしない</text><text x="30" y="237" class="muted">readyToPromote も昇格時点の cookie で照合</text>
<line class="good" x1="190" y1="244" x2="190" y2="264"/>
<rect class="nGood" x="20" y="264" width="340" height="52" rx="5"/><text x="30" y="282" class="good">pion: 本物の HVR（cookie X）が証拠になり、</text><text x="30" y="298" class="good">cookie X の seq 1 で接続</text><text x="30" y="312" class="muted">エコーする server: 昇格しない</text>
</svg>
</div>
</div>
<div class="c94-gate-legend">同じ偽の HVR を入力にしています。分かれるのは 2 段目（cookie を替えるか）と 4 段目（証拠にするか）です。<b class="bad">赤</b>は壊れる経路、<b class="good">緑</b>は今回の変更で止める箇所です。</div>

| 偽の HVR の狙い | 止める仕組み | 根拠 |
| --- | --- | --- |
| 別の cookie で使用中の cookie を差し替える（`message_seq` ≥ 1 なら従う、という既存の規則を突く） | この経路では、cookie の差し替えはエコーした HVR に限る | [packages/dtls/src/context/dtls.ts:83](review-file:packages/dtls/src/context/dtls.ts:83) `followOnlyEchoedCookieRechallenge`、[packages/dtls/src/flight/client/flight3.ts:169](review-file:packages/dtls/src/flight/client/flight3.ts:169) |
| エコーを装う（cookie 付き ClientHello の番号は 0x10000 から始まり予測できた） | 開始番号に `randomInt(0, 2^32)` を足す | [packages/dtls/src/client.ts:213](review-file:packages/dtls/src/client.ts:213) |
| 証拠を作って昇格させ、DTLS 1.3 server や `message_seq` 0 を受け付ける 1.2 server との handshake を壊す | 証拠は使用中の cookie と同じ cookie の HVR に限る。off-path の攻撃者は使用中の cookie を知らない | [dualCookieMessageSeq.ts:139](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:139) |

攻撃者が知っている cookie は、自分の HVR で engine を park させた場合の偽の cookie だけです。エコーする server は偽の cookie を拒否して再チャレンジし、client はそのエコーに従って正しい cookie に替えます。そのため、攻撃者の証拠は昇格時点の cookie 照合で無効になります。

最終修正の差分は [packages/dtls/src/client.ts](review-diff:packages/dtls/src/client.ts:commit:3cddf5810)、[packages/dtls/src/flight/client/dualCookieMessageSeq.ts](review-diff:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:commit:3cddf5810)、[packages/dtls/src/flight/client/flight3.ts](review-diff:packages/dtls/src/flight/client/flight3.ts:commit:3cddf5810)、[packages/dtls/src/context/dtls.ts](review-diff:packages/dtls/src/context/dtls.ts:commit:3cddf5810) で確認できます。

## server の種類ごとの結果

| 相手 | develop（v0.29.4） | このブランチ |
| --- | --- | --- |
| pion/dtls v3 / v2（エコーしない、同じ cookie を繰り返す） | 接続しない | 約 2 秒後に `message_seq` 1 で接続 |
| werift 1.2、OpenSSL（エコーする） | 接続 | 変わらない。ロスや偽の HVR があっても昇格しない |
| BoringSSL 系、werift の DTLS 1.3 server | 1.3 で接続 | ServerHello が最初の CH-A から 2 秒以内に届けば変わらない。届かない場合は下の残余リスク (1) |
| HVR ごとに cookie を変える strict な 1.2 server | 接続しない | 昇格せず、接続しない |
| `message_seq` 0 を受け付けるが、エコーせず同じ cookie を繰り返す 1.2 server（該当実装は未確認） | 接続 | flight 4 が待ち時間内に届かないと失敗する。下の残余リスク (2) |
| OpenSSL の `DTLSv1_listen` | 接続しない | 変わらない（エコーするので昇格しない。親チケットの既知の制約） |
| ICE（`authenticated-single-peer`） | 最初から `message_seq` 1 | 変わらない |

## BoringSSL 系と問題が起きる条件（攻撃者の種類ごと）

中間者攻撃だけではありません。攻撃者がいなければ問題は起きません。経路上にいない攻撃者でも、送信元を偽装できて、ネットワークの条件がそろえば起こせます。

- **攻撃者がいない**: 起きません。DTLS 1.3 server は HelloVerifyRequest（HVR）を送りません（1.3 の cookie は HelloRetryRequest で運ぶ）。そのため、BoringSSL の 1.3 server が相手なら client は cookie 経路に入らず、`message_seq` 1 を送る場面がありません。
- **経路上の攻撃者（on-path、中間者を含む）**: 起こせます。ただしこの攻撃者は、ServerHello を落とし続けるだけで develop でも handshake を止められます。この変更で新しくできるようになることはありません。
- **経路上にいない攻撃者（off-path）**: 通信は見えませんが、server のアドレスを送信元に偽装した UDP を client に送れます。このブランチでは、次の両方がそろったときだけ起こせます。
  1. 偽の HVR が、本物の server の最初の応答より先に client へ届く。
  2. 本物の ServerHello が、最初の CH-A から 2 秒以内に届かない。ServerHello を 2 回以上失う、1 回失って往復が 1 秒を超える、または往復が 2 秒を超える場合です。

<style>
.c94-thr{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.c94-thr>div{flex:1 1 380px;min-width:320px}
.c94-thr svg text{fill:var(--review-fg);font-size:12px}
.c94-thr svg .muted{fill:var(--review-muted)}
.c94-thr svg .bad{fill:var(--review-danger);font-weight:bold}
.c94-thr svg .good{fill:var(--review-success);font-weight:bold}
.c94-thr svg .warn{fill:var(--review-warning);font-weight:bold}
.c94-thr svg .n{fill:var(--review-surface);stroke:var(--review-border)}
.c94-thr svg .nBad{fill:var(--review-surface);stroke:var(--review-danger);stroke-width:1.8}
.c94-thr svg .nWarn{fill:var(--review-surface);stroke:var(--review-warning);stroke-width:1.8}
.c94-thr svg .path{stroke:var(--review-muted);stroke-width:2}
.c94-thr svg .spoof{stroke:var(--review-warning);stroke-width:1.6;stroke-dasharray:5 4}
.c94-thr svg .cut{stroke:var(--review-danger);stroke-width:2}
.c94-thr-legend{font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:6px}
.c94-thr-legend b.bad{color:var(--review-danger)} .c94-thr-legend b.warn{color:var(--review-warning)}
</style>

<div class="c94-thr">
<div>
<svg viewBox="0 0 400 300" width="100%" role="img" aria-label="攻撃者の位置とできること">
<defs><marker id="c94t1" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L8,4L0,8z" fill="var(--review-warning)"/></marker></defs>
<text x="8" y="18" font-weight="bold">攻撃者の位置とできること</text>
<rect class="n" x="10" y="40" width="110" height="44" rx="6"/><text x="20" y="58">werift client</text><text x="20" y="74" class="muted">[1.3, 1.2]、素の UDP</text>
<rect class="n" x="280" y="40" width="110" height="44" rx="6"/><text x="290" y="58">BoringSSL 系</text><text x="290" y="74" class="muted">DTLS 1.3 server</text>
<line class="path" x1="120" y1="62" x2="160" y2="62"/><line class="path" x1="240" y1="62" x2="280" y2="62"/>
<rect class="nBad" x="160" y="44" width="80" height="36" rx="6"/><text x="168" y="60" class="bad">on-path</text><text x="168" y="74" class="muted">中間者など</text>
<text x="150" y="102" class="muted">見る・落とす・偽造する</text>
<text x="150" y="118" class="bad">ServerHello を落とせば常に止まる</text>
<rect class="nWarn" x="140" y="180" width="120" height="44" rx="6"/><text x="150" y="198" class="warn">off-path</text><text x="150" y="214" class="muted">通信は見えない</text>
<line class="spoof" x1="140" y1="190" x2="70" y2="88" marker-end="url(#c94t1)"/>
<text x="10" y="150" class="warn">送信元を server に偽装した HVR</text>
<text x="140" y="246" class="muted">client の IP / port と送る時期を</text>
<text x="140" y="262" class="muted">当てる必要がある</text>
<text x="140" y="284" class="warn">送れるが、落とせない</text>
</svg>
</div>
<div>
<svg viewBox="0 0 420 300" width="100%" role="img" aria-label="off-path の攻撃者がいるときの時間軸">
<text x="8" y="18" font-weight="bold">off-path の偽 HVR が先に届いたとき（このブランチ）</text>
<g class="muted"><text x="56" y="44">0 s</text><text x="156" y="44">1 s</text><text x="256" y="44">2 s</text><text x="356" y="44">3 s</text></g>
<line x1="60" y1="50" x2="400" y2="50" stroke="var(--review-border)"/>
<line x1="260" y1="50" x2="260" y2="250" stroke="var(--review-danger)" stroke-dasharray="4 3"/>
<text x="196" y="268" class="bad">2 s: まだ ServerHello がなければ</text><text x="196" y="284" class="bad">message_seq 1 を送る → 切断</text>
<g font-size="11">
<text x="4" y="80">ロスなし</text><text x="4" y="93" class="muted">往復 0.3 s</text>
<line x1="60" y1="84" x2="90" y2="84" stroke="var(--review-muted)" stroke-width="3"/><circle cx="90" cy="84" r="5" fill="var(--review-success)"/><text x="100" y="88" class="good">0.3 s で 1.3 に確定</text>
<text x="4" y="130">1 回ロス</text><text x="4" y="143" class="muted">往復 0.8 s</text>
<line x1="60" y1="134" x2="240" y2="134" stroke="var(--review-muted)" stroke-width="3"/><text x="150" y="128" class="muted">1 s で CH-A 再送</text><circle cx="240" cy="134" r="5" fill="var(--review-success)"/><text x="160" y="152" class="good">1.8 s で確定</text>
<text x="4" y="180">1 回ロス</text><text x="4" y="193" class="muted">往復 1.2 s</text>
<line x1="60" y1="184" x2="280" y2="184" stroke="var(--review-muted)" stroke-width="3"/><circle cx="280" cy="184" r="5" fill="var(--review-danger)"/><text x="288" y="188" class="bad">2.2 s（遅い）</text>
<text x="4" y="225">ロスなし</text><text x="4" y="238" class="muted">往復 2.2 s</text>
<line x1="60" y1="229" x2="280" y2="229" stroke="var(--review-muted)" stroke-width="3"/><circle cx="280" cy="229" r="5" fill="var(--review-danger)"/><text x="288" y="233" class="bad">2.2 s（遅い）</text>
</g>
</svg>
</div>
</div>
<div class="c94-thr-legend">左: 攻撃者の位置。<b class="bad">on-path</b> は通信を落とせるので、この変更がなくても handshake を止められます。<b class="warn">off-path</b> は偽の HVR を送れるだけです。右: 本物の ServerHello が届く時刻。2 秒の線より前に届けば DTLS 1.3 で確定し、後なら切断されます。</div>

右図の 1 回ロスの行は、CH-A の最初の再送（1 秒後）への ServerHello が「1 秒 + 往復」に届くことを表しています。2 秒という値の根拠はこの計算です（[packages/dtls/src/flight/client/dualCookieMessageSeq.ts:13](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:13)）。

### 方式ごとの比較

| 状況 | develop（素の UDP では常に `message_seq` 0） | このブランチ | 素の UDP でも常に `message_seq` 1（pion に寄せる案） |
| --- | --- | --- | --- |
| 攻撃者なし | 1.3 で接続 | 1.3 で接続 | 1.3 で接続 |
| off-path、ServerHello が 2 秒以内に届く | 1.3 で接続 | 1.3 で接続 | **偽の HVR が先に届けば切断** |
| off-path、ServerHello が 2 秒以内に届かない | 1.3 で接続（CH-A の再送で回復） | **切断**（残余リスク (1)） | **切断** |
| on-path | ServerHello を落とせば止まる | 同左。偽の HVR でも止められる | 同左 |
| pion/dtls との接続 | 接続しない | 約 2 秒後に接続 | すぐ接続 |

develop の振る舞い（偽の HVR が先に届いても 1.3 で接続）は、BoringSSL の実機テスト [packages/dtls/tests/e2e/boringssl/interop.test.ts:394](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts:394) で固定しています。このブランチで同じ条件のまま昇格しないことは [:425](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts:425) で、ServerHello を 1 回落としても昇格しないことは [:456](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts:456) で確かめています。2 秒の境界は property test [packages/dtls/tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts](review-file:packages/dtls/tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts) で固定しています。

**確かめていないこと**: off-path の攻撃が実際に成功しやすいかどうかは、評価していません。攻撃者は、client の IP と port、server のアドレスを知っている必要があります。さらに、送信元を偽装した UDP を client まで届けられ（経路上で送信元検証のフィルタがない）、本物の応答より先に偽の HVR を届けなければなりません。上の表の結論は、コードとテストから導いたものです。

## 残余リスク

changelog の該当エントリ（[changelog.md](review-diff:changelog.md:commit:3cddf5810)）と [packages/dtls/README.md](review-diff:packages/dtls/README.md:commit:3cddf5810) の「Dual-stack cookie ClientHello `message_seq`」に、同じ内容を記載しています。

1. **BoringSSL 系の DTLS 1.3 server との切断**: 偽の HVR で先に engine を park させ、その後も自分の cookie で HVR を送り続ける off-path の攻撃者がいるとします。このとき、本物の server の ServerHello が最初の CH-A から 2 秒以内に届かないと、client は `message_seq` 1 を送り、server に切断されます。2 秒以内に届かないのは、ServerHello を 2 回以上失う場合、1 回失って往復が 1 秒を超える場合、往復が 2 秒を超える場合です。develop ではこれらの場合も CH-A の再送で回復していたので、この変更で生じたリスクです。on-path の攻撃者は、ServerHello を 2 秒落とすだけで同じことを起こせます。
2. **`message_seq` 0 を受け付け、エコーせず同じ cookie を繰り返す DTLS 1.2 server**: flight 4 が待ち時間内に届かないと昇格します。server は `message_seq` 0 の ClientHello で transcript を計算済みなので、`handshake_failure` になります。werift と OpenSSL はエコーするので該当しません。
3. **pion 型の server と偽造者**: 偽の HVR が pion の HVR より先に届いて park させると、偽の cookie が使用中になり、pion は `access_denied` で拒否します。v0.29.4 でも pion とは接続しなかったので、悪化ではありません。

## 採らなかった案

| 案 | 採らなかった理由 |
| --- | --- |
| 素の UDP でも最初から `message_seq` 1 | 偽の HVR 1 個で、BoringSSL の DTLS 1.3 server が `EXCESS_HANDSHAKE_DATA` で切断する（親チケット 7.15） |
| `message_seq` 0 と 1 を両方送る | BoringSSL は 1 を受けた時点で切断する |
| HVR の数で判定する（チケット 3.2 の条件 C） | pion v3 は CH-A の再送にしか HVR を返さないので成り立たない。偽造者も HVR をいくつでも作れる |
| 待ち時間の下限を 1 秒にする | 偽の HVR で park されると測った往復がほぼ 0 になる。ServerHello を 1 回失うだけで 1.3 server との接続が切れた。2 秒にした代わりに、pion との接続は約 1 秒から約 2 秒に遅くなった |
| 証拠の HVR の cookie で送り直す | 偽の cookie で上書きされ、pion との接続が回復しなくなる |
| cookie の一致を条件にしない（チケット 3.4 の当初案） | 偽造者が `message_seq` 0 を受け付ける 1.2 server との接続を壊せる。代わりに、cookie を毎回変える strict server は昇格しなくなった |

## テスト

- e2e（[packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts)）:
  - [:87](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:87) pion 型の模擬（v3 型・v2 型）に昇格して接続する。
  - [:188](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:188) エコーする server には昇格しない。
  - [:222](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:222) 別の cookie の偽の HVR（`message_seq` 1 / 2、0x10000 を名乗る 0）で cookie が替わらない。
  - [:281](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts:281) werift 1.2 server の flight 4 を 2.6 秒落とし、偽の HVR を加えても接続する。
- 実機の pion/dtls（Docker の Go、v3.1.16 / v2.2.12）: [packages/dtls/tests/e2e/pion/interop.test.ts](review-file:packages/dtls/tests/e2e/pion/interop.test.ts)。`npm run test:pion:docker` で動かします。
- DTLS 1.3 server と偽の HVR の競合: [packages/dtls/tests/e2e/self13_dual_hvr_resume.test.ts](review-file:packages/dtls/tests/e2e/self13_dual_hvr_resume.test.ts)、[packages/dtls/tests/e2e/boringssl/interop.test.ts](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts)。
- property test（[packages/dtls/tests/pbt/suites.ts](review-file:packages/dtls/tests/pbt/suites.ts) に登録）:
  - [dualCookiePromotion](review-file:packages/dtls/tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts): DTLS 1.3 server と偽造者の競争。ServerHello が最初の CH-A から 2 秒以内に届けば昇格しない、という境界を固定します。
  - [strictServerPromotion](review-file:packages/dtls/tests/pbt/strictServerPromotion/strictServerPromotionProperty.test.ts): pion 型の模擬に、`message_seq` とレコード番号の種類を変えた偽の HVR を混ぜても、cookie 付き ClientHello はすべて server の cookie を使い、接続します。
  - [lenientServerPromotion](review-file:packages/dtls/tests/pbt/lenientServerPromotion/lenientServerPromotionProperty.test.ts)、[lenientServerE2e](review-file:packages/dtls/tests/pbt/lenientServerPromotion/lenientServerE2eProperty.test.ts): `message_seq` 0 を受け付ける 1.2 server で transcript が食い違うのは、残余リスク (2) の条件のときだけです。
  - [helloVerifyRequest](review-file:packages/dtls/tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts): 証拠の条件、cookie の交代、状態の数が HVR の数で増えないこと。

## 検証結果

チケットの実施記録（8.8）からの転記です。この文書の作成時には再実行していません。対象は `3a4433ae1` と当時の未コミットの変更で、その内容は `3cddf5810` としてコミットされています。その後の develop のマージ（`b3b325166`）の後には再実行していません。

| 検証 | 期待 | 結果 |
| --- | --- | --- |
| 修正前（`3a4433ae1`）で、e2e の追加 5 件 | 失敗する（偽の cookie が昇格した ClientHello に入る、など） | 5 件すべて失敗 |
| `packages/dtls` の `npm run type` と `npm test` | すべて通過 | 3342 通過（26 skipped、retry なし） |
| `pbt:deep`（helloVerifyRequest、dualCookiePromotion、strictServerPromotion、lenientServerPromotion、lenientServerE2e） | 失敗 0 | 1260 通過 |
| `pbt:deep`（handshake、hybridHandshake） | 開始番号の乱数化で壊れない | 400 通過 |
| `test:boringssl:docker` | すべて通過 | 26 通過 |
| `test:pion:docker`（pion/dtls v3.1.16 / v2.2.12） | 両方と接続 | 2 通過 |
| ルートの `npm run type` | 通過 | 通過 |
| mutation（証拠の cookie 条件、エコー限定の判定、開始番号の乱数を、1 つずつ外す） | どれも何かのテストが失敗する | 3 つとも失敗を確認 |

**未確認**

- ICE の経路（`test:interop-develop`、Pion WebRTC SPED ハーネス）は、最初の実装時（161 / 28 通過）以降、作業側では再実行していません。変更した処理はこの経路では動きません。2 回目のレビューでは、レビュー側が SPED ハーネスを実行して 28 件通過を確認しています。
- pion/dtls v4 の DTLS 1.3 server は、server 用の設定が公開されていないため試していません。
- 残余リスク (2) に当たる実装が実在するかは確認していません。
