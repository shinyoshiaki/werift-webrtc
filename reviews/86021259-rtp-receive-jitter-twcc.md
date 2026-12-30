---
ide:
  viewer: review-document
  version: 1
  title: "RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）と後続修正"
  dock: right
  baseCommit: "fa41321857d661f4177b758c2a608405377b9ac9"
  lineBase:
    ".": "5fda780fce38dc99921242b1cd303c16c2544328"
---
# RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）と後続修正

## 概要

**今回のレビュー対象は、#1012 をマージした後の追加修正です（9章、ブランチ `fix/srtp-first-cycle-jump`、`fd5997300..5fda780fc`）。** 鍵が同じままで最初の 1 周に 32,768 個を超える欠落や跳びがあると、次の一周から鍵が変わるまで受信が止まっていました。SRTP の番号推定の基準を進めるようにして直しています。あわせて、分割中の RR の打ち切りと `packetsSent` の一周を直しました（6章）。1〜8章は #1012 の内容です。

RTP を受信する側の不具合を直し、処理を軽くした変更です。利用者から見ると、長時間の受信・大きな欠落・相手の DTLS 再起動・システム時刻の補正があっても、Receiver Report（RR）、NACK、TWCC feedback が正しい値で送られ続けます。#992〜#995 と #997 の取り込みに、レビューで見つかった develop 由来の問題の修正を追加要件として加えています（4〜7章）。

ソースの変更は、`packages/webrtc` の `receiver/statistics.ts`、`receiver/receiverTwcc.ts`、`receiver/nack.ts`、`rtpReceiver.ts`、`sender/senderStats.ts`、`gccBwe.ts`、`utils.ts` と、`packages/rtp` の `rtcp/rr.ts` です。後続修正では、`packages/rtp` の `srtp/context/context.ts` と、`packages/webrtc` の `rtpReceiver.ts`、`sender/senderStats.ts` の動作が変わります。公開している `milliTime()` と `RtcpReceiverInfo.packetsLost` は意味が変わります（6・7章）。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/media/rtpReceive/acceptance.test.ts](review-file:packages/webrtc/tests/media/rtpReceive/acceptance.test.ts) を `cd packages/webrtc && npx vitest run ./tests/media/rtpReceive/` で実行します（5 件、約 6 秒）。実際の `RTCPeerConnection` 同士をつなぎ、送信側に届いた報告を確かめます。

| テスト | 確認すること | develop |
| --- | --- | --- |
| #994 | timestamp が一周しても RR が届き、jitter が正しい範囲に収まる | 失敗 |
| #993・#997 | feedback は 11 個以下ごとに届き、復元した到着時刻の誤差は 125 µs 以下 | 失敗 |
| #992・#995 | 送ったとおりに届き、復号後にヘッダーを解析し直さない | 成功（同等の実装がある） |
| 追加要件（後ろの 5000、先の 25000 から再開） | DTLS の張り直しによる跳びは損失にならず、欠落した 1 個だけを RR と NACK で伝える | 2 件とも失敗 |

32 bit 化、件数の計数、丸め、ヘッダーの再利用、鍵の確認を 1 か所ずつ壊すと、それぞれ対応するテストが失敗します。4〜7章のほかの問題は、各章の個別テストと PBT で確かめています。

**用語**

- **RTP timestamp**: 送信側の時計の値です。32 bit なので、90 kHz では約 13.3 時間で一周して 0 に戻ります。
- **RR**: 受信側が欠落や jitter を送信側へ返す RTCP の報告です。
- **TWCC feedback**: 各パケットの到着時刻を送信側へ返す報告です。時刻は 250 µs 単位（1 tick）の差分（delta）の列で送ります。
- **鍵の入れ替わり**: 相手が DTLS を張り直し、受信用の SRTP の鍵が新しくなることです。

## 全体マップ

緑の枠が、このチケットでソースが変わる箇所です。数字は章番号です。

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 210" role="img" aria-label="RTP の受信と RTCP の返送の経路と、各章が扱う箇所">
  <defs><marker id="map" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box"><rect x="10" y="70" width="140" height="44" rx="6"/><text x="20" y="88">8章 decryptRtp</text><text x="20" y="104">SRTP を復号</text></g>
  <g class="box chg"><rect x="190" y="70" width="180" height="44" rx="6"/><text x="200" y="88">4章 RTCRtpReceiver</text><text x="200" y="104">鍵の入れ替わり</text></g>
  <g class="box chg"><rect x="420" y="10" width="290" height="44" rx="6"/><text x="430" y="28">1・5章 StreamStatistics / NACK</text><text x="430" y="44">jitter、番号の位置</text></g>
  <g class="box chg"><rect x="420" y="70" width="290" height="44" rx="6"/><text x="430" y="88">6章 RR / SR の組み立て</text><text x="430" y="104">欄の範囲、分割</text></g>
  <g class="box chg"><rect x="420" y="130" width="290" height="44" rx="6"/><text x="430" y="148">2・3章 ReceiverTWCC</text><text x="430" y="164">到着時刻 → feedback</text></g>
  <g class="box chg"><rect x="10" y="150" width="160" height="44" rx="6"/><text x="20" y="168">9章 SRTP Context</text><text x="20" y="184">番号推定の基準</text></g>
  <path class="same" d="M80 150V114" marker-end="url(#map)"/>
  <g class="box chg"><rect x="190" y="150" width="180" height="44" rx="6"/><text x="200" y="168">7章 単調時計</text><text x="200" y="184">milliTime、DLSR</text></g>
  <path class="same" d="M150 92H190" marker-end="url(#map)"/>
  <path class="same" d="M370 80L420 36" marker-end="url(#map)"/>
  <path class="same" d="M565 54V70" marker-end="url(#map)"/>
  <path class="same" d="M370 104L420 148" marker-end="url(#map)"/>
  <path class="same" d="M370 164L420 100" marker-end="url(#map)"/>
</svg>

## 1章 jitter を負にしない（#994）

**結論: 時刻の差を 32 bit の範囲に収め、蓄積値の計算から符号付きシフトをなくしました。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 215" role="img" aria-label="jitter 計算の変更前と変更後">
  <defs><marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:79" tabindex="0"><rect x="10" y="80" width="160" height="44" rx="6"/><text x="20" y="98">① 間隔の差</text><text x="20" y="114">statistics.ts:79</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:83" tabindex="0"><rect x="220" y="20" width="150" height="44" rx="6"/><text x="230" y="38">② 32 bit 化</text><text x="230" y="54">statistics.ts:83</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:85" tabindex="0"><rect x="420" y="80" width="150" height="44" rx="6"/><text x="430" y="98">③ 蓄積</text><text x="430" y="114">statistics.ts:85</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:157" tabindex="0"><rect x="420" y="150" width="150" height="44" rx="6"/><text x="430" y="168">④ 読み出し</text><text x="430" y="184">statistics.ts:157</text></g>
  <path class="removed" d="M170 112H420" marker-end="url(#a1)"/>
  <text x="180" y="132">そのまま蓄積（一周で約 2^32）</text>
  <path class="added" d="M90 80V42H220" marker-end="url(#a1)"/>
  <path class="added" d="M370 42H495V80" marker-end="url(#a1)"/>
  <path class="removed" d="M450 124V150" marker-end="url(#a1)"/>
  <path class="added" d="M530 124V150" marker-end="url(#a1)"/>
  <text x="580" y="136">&gt;&gt; 4 → / 16</text>
  <line class="same" x1="10" y1="205" x2="34" y2="205"/><text x="40" y="209">変わらない</text>
  <line class="removed" x1="140" y1="205" x2="164" y2="205"/><text x="170" y="209">消えた経路</text>
  <line class="added" x1="270" y1="205" x2="294" y2="205"/><text x="300" y="209">足した経路</text>
</svg>

変更前は、値が 32 bit を超える箇所が 2 つありました。timestamp の一周が約 2^32 の差として蓄積値に入り、その蓄積値を `>> 4` が符号付き 32 bit として読むため、負になっていました。

① 「到着間隔」と「timestamp の間隔」の差を求めます。両者は同じ単位（tick）なので、揺らぎがなければ 0 です。[packages/webrtc/src/media/receiver/statistics.ts:79](review-diff:packages/webrtc/src/media/receiver/statistics.ts:79)

② その差を `| 0` で符号付き 32 bit に収めます。timestamp が一周した分の 2^32 がここで消えます。[packages/webrtc/src/media/receiver/statistics.ts:83](review-diff:packages/webrtc/src/media/receiver/statistics.ts:83)

③ 差の絶対値を蓄積値 `jitter_q4`（jitter の 16 倍）に加え、1/16 ずつ減衰させます。蓄積値は最大で約 2^35 になるので、`>> 4` ではなく除算を使います。[packages/webrtc/src/media/receiver/statistics.ts:85](review-diff:packages/webrtc/src/media/receiver/statistics.ts:85)

④ 読み出すときも除算します。結果は 0〜2^31 で、RR の欄に必ず収まります。[packages/webrtc/src/media/receiver/statistics.ts:157](review-diff:packages/webrtc/src/media/receiver/statistics.ts:157)

変更前後のコードに同じ入力を与えた実測値です。

| 入力 | 変更前の jitter | 変更後の jitter |
| --- | --- | --- |
| 一周した直後のパケットが 10 ms 早く届く（8 kHz） | **−5、RR は `RangeError`** | 5 |
| 一周した直後のパケットが 10 ms 遅く届く（8 kHz） | 5 | 5 |
| 送信側の時計が止まったまま 2^31 + 1 tick 経過し、timestamp が一周（90 kHz） | **−134217728、RR は `RangeError`** | 134217728 |
| 8 時間の無送信の後、10 ms 早く再開（90 kHz） | 56 | 56 |

最後の行は、変更前から正しかった動作を保っていることの確認です。timestamp の間隔だけを先に 32 bit へ収める方法では、この入力で負になるため採用していません。

**確認方法**

- 一周した直後の早着と遅着: [packages/webrtc/tests/media/statistics.test.ts:78](review-diff:packages/webrtc/tests/media/statistics.test.ts:78)
- 6〜27 時間の無送信: [packages/webrtc/tests/media/statistics.test.ts:105](review-diff:packages/webrtc/tests/media/statistics.test.ts:105)
- 差がちょうど 2^31: [packages/webrtc/tests/media/statistics.test.ts:151](review-diff:packages/webrtc/tests/media/statistics.test.ts:151)
- 桁あふれのない BigInt の計算と毎回照合する PBT（ランダム入力のテスト）: [packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:58](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:58)

**差分の読み順**: [statistics.ts:79](review-diff:packages/webrtc/src/media/receiver/statistics.ts:79) → [statistics.ts:157](review-diff:packages/webrtc/src/media/receiver/statistics.ts:157) → [statistics.test.ts:78](review-diff:packages/webrtc/tests/media/statistics.test.ts:78) → [PBT の参照モデル:27](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:27) → [suites.ts:435](review-diff:packages/webrtc/tests/pbt/suites.ts:437)

## 2章 TWCC の未報告パケットをカウンタで数える（#993）

**結論: 受信ごとの全件列挙を `pendingCount` に置き換えました。11 件たまったら送る動作は同じです。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 700 185" role="img" aria-label="未報告パケットの数え方の変更前と変更後">
  <defs><marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:199" tabindex="0"><rect x="10" y="56" width="180" height="44" rx="6"/><text x="20" y="74">① 受信を登録</text><text x="20" y="90">receiverTwcc.ts:199</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:202" tabindex="0"><rect x="270" y="56" width="170" height="44" rx="6"/><text x="280" y="74">② 11 件に達した？</text><text x="280" y="90">receiverTwcc.ts:202</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:218" tabindex="0"><rect x="520" y="56" width="170" height="44" rx="6"/><text x="530" y="74">③ 送って空にする</text><text x="530" y="90">receiverTwcc.ts:218</text></g>
  <path class="removed" d="M100 56V28H355V56" marker-end="url(#a2)"/>
  <text x="120" y="20">毎回すべてのキーを列挙</text>
  <path class="added" d="M190 78H270" marker-end="url(#a2)"/>
  <text x="160" y="120">新しい番号だけ +1</text>
  <path class="same" d="M440 78H520" marker-end="url(#a2)"/>
  <path class="added" d="M605 100V136H355V100" marker-end="url(#a2)"/>
  <text x="420" y="152">件数を 0 に戻す</text>
  <line class="same" x1="10" y1="174" x2="34" y2="174"/><text x="40" y="178">変わらない</text>
  <line class="removed" x1="140" y1="174" x2="164" y2="174"/><text x="170" y="178">消えた経路</text>
  <line class="added" x1="270" y1="174" x2="294" y2="174"/><text x="300" y="178">足した経路</text>
</svg>

① まだ登録されていない番号のときだけ 1 を足します。同じ番号が重複して届いても増えません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:199](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:199)

② カウンタが 10 を超えたら feedback を送ります。変更前はここで `Object.keys(...).length` を計算していました。[packages/webrtc/src/media/receiver/receiverTwcc.ts:202](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:202)

③ 登録を空にするのと同時にカウンタも 0 に戻します。100 ms ごとの定期送信も同じ箇所を通るので、ずれません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:218](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:218)

**確認方法**: 重複、番号の折り返し、途中の定期送信をまとめて確かめます。[packages/webrtc/tests/media/receiverTwcc.test.ts:34](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:34)

**差分の読み順**: [receiverTwcc.ts:126](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:126) → [receiverTwcc.ts:199](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:199) → [receiverTwcc.ts:218](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:218)

## 3章 TWCC の到着時刻の誤差をためない（#997）

**結論: delta を「直前の到着時刻」からではなく「送信側が復元している時刻」から測り、最も近い tick に丸めます。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 700 205" role="img" aria-label="delta の測り方の変更前と変更後">
  <defs><marker id="a3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:254" tabindex="0"><rect x="10" y="70" width="170" height="44" rx="6"/><text x="20" y="88">① 到着時刻</text><text x="20" y="104">receiverTwcc.ts:254</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:255" tabindex="0"><rect x="265" y="70" width="170" height="44" rx="6"/><text x="275" y="88">② delta に丸める</text><text x="275" y="104">receiverTwcc.ts:255</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:258" tabindex="0"><rect x="520" y="70" width="170" height="44" rx="6"/><text x="530" y="88">③ 復元時刻</text><text x="530" y="104">receiverTwcc.ts:258</text></g>
  <path class="removed" d="M95 70V38H350V70" marker-end="url(#a3)"/>
  <text x="110" y="30">直前の到着との差を切り捨て</text>
  <path class="added" d="M180 92H265" marker-end="url(#a3)"/>
  <path class="added" d="M435 92H520" marker-end="url(#a3)"/>
  <path class="added" d="M605 114V150H350V114" marker-end="url(#a3)"/>
  <text x="365" y="168">次の delta はここから測る</text>
  <line class="same" x1="10" y1="194" x2="34" y2="194"/><text x="40" y="198">変わらない</text>
  <line class="removed" x1="140" y1="194" x2="164" y2="194"/><text x="170" y="198">消えた経路</text>
  <line class="added" x1="270" y1="194" x2="294" y2="194"/><text x="300" y="198">足した経路</text>
</svg>

送信側は delta を足し合わせて到着時刻を復元します。変更前は delta を 1 つずつ切り捨てていたため、捨てた端数が後のパケットにも残り、復元した時刻が遅れていきました。

① 到着時刻を、feedback の基準時刻（64 ms 単位）からの経過 µs に直します。[packages/webrtc/src/media/receiver/receiverTwcc.ts:254](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:254)

② 送信側が復元している時刻との差を delta にします。差は tick 単位の四捨五入で求めます。16 bit に収まらない差なら、ここで feedback を区切ります（5章）。[packages/webrtc/src/media/receiver/receiverTwcc.ts:255](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:255)

③ 丸めた後の delta を足し、送信側と同じ復元時刻を持ちます。今回の丸め誤差は次の delta で打ち消されます。[packages/webrtc/src/media/receiver/receiverTwcc.ts:258](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:258)

249 µs 間隔で 5 個届いた場合の実測値（µs）です。

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 700 140" role="img" aria-label="到着時刻と、送信側が復元する時刻の比較">
  <line class="same" x1="170" y1="28" x2="170" y2="130" stroke-opacity=".4"/><text x="160" y="18">0</text>
  <line class="same" x1="290" y1="28" x2="290" y2="130" stroke-opacity=".4"/><text x="280" y="18">250</text>
  <line class="same" x1="410" y1="28" x2="410" y2="130" stroke-opacity=".4"/><text x="400" y="18">500</text>
  <line class="same" x1="530" y1="28" x2="530" y2="130" stroke-opacity=".4"/><text x="520" y="18">750</text>
  <line class="same" x1="650" y1="28" x2="650" y2="130" stroke-opacity=".4"/><text x="640" y="18">1000</text>
  <text x="10" y="48">実際の到着</text>
  <circle class="dotreal" cx="170" cy="44" r="5"/>
  <circle class="dotreal" cx="289.52" cy="44" r="5"/>
  <circle class="dotreal" cx="409.04" cy="44" r="5"/>
  <circle class="dotreal" cx="528.56" cy="44" r="5"/>
  <circle class="dotreal" cx="648.08" cy="44" r="5"/>
  <text x="10" y="84">変更前の復元</text>
  <circle class="dotold" cx="170" cy="80" r="5"/>
  <text x="184" y="84">5 個とも 0 µs</text>
  <text x="10" y="120">変更後の復元</text>
  <circle class="dotnew" cx="170" cy="116" r="5"/>
  <circle class="dotnew" cx="290" cy="116" r="5"/>
  <circle class="dotnew" cx="410" cy="116" r="5"/>
  <circle class="dotnew" cx="530" cy="116" r="5"/>
  <circle class="dotnew" cx="650" cy="116" r="5"/>
</svg>

**確認方法**

- 250 µs 未満の間隔や逆順の到着でも、全パケットの誤差が 125 µs 以内: [packages/webrtc/tests/media/receiverTwcc.test.ts:207](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:207)
- 乱数の到着で、送った feedback を読み戻して受信時刻を照合する PBT: [packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:267](review-diff:packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:267)
- その入力（250 µs 未満から 8.19 秒超の間隔、欠番、並べ替え、重複）: [packages/webrtc/tests/pbt/receiver/generator.ts:110](review-diff:packages/webrtc/tests/pbt/receiver/generator.ts:110)
- 利用者向けの説明: [packages/webrtc/README.md:559](review-diff:packages/webrtc/README.md:651)

**差分の読み順**: [receiverTwcc.ts:19](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:19) → [receiverTwcc.ts:249](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:249) → [receiverTwcc.ts:254](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:254) → [receiverTwcc.test.ts:207](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:207)

**あわせて直した 2 件**

どちらも develop にあった問題です。

- **約 8.19 秒を超える間隔**: int16 の delta に収まらないため打ち切っていました（丸めと組み合わさると後続の delta もずれます）。そこで feedback を区切り、次の feedback を新しい基準時刻で始めます。[packages/webrtc/src/media/receiver/receiverTwcc.ts:257](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:257)
- **16 bit の番号の重なり**: 送信前に番号が一周すると、後のパケットが前のパケットを上書きしていました。一周分を含めた拡張番号で保持します。[packages/webrtc/src/media/receiver/receiverTwcc.ts:199](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:199)

20 秒止まった例で、停止後のパケットの時刻は次のように伝わります（最初のパケットからの ms）。

| 実際の到着 | develop | 修正後 |
| --- | --- | --- |
| 20,000 | 8,191.75 | 20,000 |
| 20,005 | 8,196.75 | 20,005 |
| 20,010 | 8,201.75 | 20,010 |

確認方法は、20 秒の停止が [packages/webrtc/tests/media/receiverTwcc.test.ts:233](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:233)、番号の重なりが [packages/webrtc/tests/media/receiverTwcc.test.ts:261](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:261) です。テスト用の `wireTwccFeedback` も同じ丸めに変えました。[packages/webrtc/tests/media/twccTestUtils.ts:71](review-diff:packages/webrtc/tests/media/twccTestUtils.ts:71)

## 4章 SRTP の鍵が入れ替わったら、新しい位置から始める

**結論: 鍵が変わった後は、前の番号と比べる状態をすべて捨て、新しい受信器と同じように次のパケットから始めます。累積の統計は引き継ぎます。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 270" role="img" aria-label="鍵の入れ替わり後の処理の変更前と変更後">
  <defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1277" tabindex="0"><rect x="10" y="70" width="190" height="44" rx="6"/><text x="20" y="88">① 受信の入口</text><text x="20" y="104">rtpReceiver.ts:1277</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:295" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="270" y="38">② followSrtpRekey</text><text x="270" y="54">rtpReceiver.ts:295</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:108" tabindex="0"><rect x="510" y="0" width="200" height="44" rx="6"/><text x="520" y="18">③ stream.restart</text><text x="520" y="34">statistics.ts:108</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:295" tabindex="0"><rect x="510" y="70" width="200" height="44" rx="6"/><text x="520" y="88">④ NACK・RED・LSR</text><text x="520" y="104">rtpReceiver.ts:295</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:177" tabindex="0"><rect x="260" y="120" width="200" height="44" rx="6"/><text x="270" y="138">⑤ ReceiverTWCC</text><text x="270" y="154">receiverTwcc.ts:177</text></g>
  <g class="box"><rect x="260" y="185" width="200" height="44" rx="6"/><text x="270" y="203">古い番号の状態</text><text x="270" y="219">そのまま比較</text></g>
  <path class="added" d="M200 82L260 46" marker-end="url(#m1)"/>
  <path class="added" d="M200 96L260 136" marker-end="url(#m1)"/>
  <path class="added" d="M460 36L510 24" marker-end="url(#m1)"/>
  <path class="added" d="M460 48L510 86" marker-end="url(#m1)"/>
  <path class="removed" d="M105 114V207H260" marker-end="url(#m1)"/>
  <line class="same" x1="10" y1="258" x2="34" y2="258"/><text x="40" y="262">変わらない</text>
  <line class="removed" x1="140" y1="258" x2="164" y2="258"/><text x="170" y="262">消えた経路</text>
  <line class="added" x1="270" y1="258" x2="294" y2="258"/><text x="300" y="262">足した経路</text>
</svg>

① SSRC、RID、repaired RID のどの入口も、最初に鍵を確かめます。未交渉の payload type のように捨てるパケットや生で渡すパケットが先頭でも、鍵の変更に気づきます。[packages/webrtc/src/media/rtpReceiver.ts:1272](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1277)

② `srtp` セッションの差し替わりを鍵の入れ替わりとして扱います。RR の組み立て、RTCP の受信、NACK の周期、SSRC の学習でも先に呼ぶので、新しい相手の最初のパケットより前に古い NACK や LSR を送ることはありません。[packages/webrtc/src/media/rtpReceiver.ts:295](review-diff:packages/webrtc/src/media/rtpReceiver.ts:295)

③ 統計は次のパケットを新しい位置にします。跳んだ番号は損失に、跳んだ timestamp は jitter に数えません。損失率の区間も始め直します。[packages/webrtc/src/media/receiver/statistics.ts:108](review-diff:packages/webrtc/src/media/receiver/statistics.ts:108)

④ NACK の状態、RED の重複判定、`filterProbePaddingOnReceiveRtp` の番号、LSR / DLSR の元、学習した SSRC の MID の前後判定を消します。[packages/webrtc/src/media/rtpReceiver.ts:295](review-diff:packages/webrtc/src/media/rtpReceiver.ts:295)

⑤ TWCC は報告待ちのパケットを捨てます。送ると新しい鍵で保護され、相手が古い番号を自分の送信履歴に対応させてしまうためです。定期送信の前にも鍵を確かめます。[packages/webrtc/src/media/receiver/receiverTwcc.ts:177](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:177)

番号 20000〜20099 を受信した後、相手が 5000 から再開した例です。

| 機能 | 変更前 | 修正後 |
| --- | --- | --- |
| RR の `highestSequence` | 20099 のまま止まる | 一周分を足した 70536 から進み、後退しない |
| RR の累積損失 | 0 | 0（跳んだ番号は送られていない） |
| jitter | 更新が止まる | 跳んだ timestamp を除いて更新を続ける |
| 再開後の欠落の NACK | 送られない | 送られる |
| 報告待ちの TWCC | 新しい相手に送られる | 捨てる |
| TWCC feedback（番号が後ろへ戻った場合） | 追いつくまで送られない | すぐに送られる |

先の番号から再開した場合、変更前は間の番号をすべて損失と報告していました。

**確認方法**

- 実際の DTLS 再起動: [packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:69](review-diff:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:69)
- TWCC が今の相手から届いた分だけを受信済みにすることの PBT: [packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:87](review-diff:packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:87)
- 受信器が新しく作った受信器と同じ動きをすることの PBT: [packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:272](review-diff:packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:272)
- 未交渉の payload type が先頭の場合: `packages/webrtc/tests/media/unknownPayloadRtp.test.ts` の「SRTP の鍵が変わった後」

**差分の読み順**: [packages/webrtc/src/media/rtpReceiver.ts:1272](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1277) → [packages/webrtc/src/media/rtpReceiver.ts:295](review-diff:packages/webrtc/src/media/rtpReceiver.ts:295) → [packages/webrtc/src/media/receiver/statistics.ts:108](review-diff:packages/webrtc/src/media/receiver/statistics.ts:108) → [packages/webrtc/src/media/receiver/receiverTwcc.ts:177](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:177)

## 5章 同じ鍵のままの跳び、追い越し、RTX

**結論: 32,768 以上先への跳びは新しい位置として扱い、追い越された 1 個目は期待数に入れ、RTX では NACK の基点を作りません。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 290" role="img" aria-label="番号の位置の判定の変更前と変更後">
  <defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:42" tabindex="0"><rect x="10" y="30" width="180" height="44" rx="6"/><text x="20" y="48">① add</text><text x="20" y="64">statistics.ts:42</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:136" tabindex="0"><rect x="260" y="30" width="190" height="44" rx="6"/><text x="270" y="48">② jumpedAhead</text><text x="270" y="64">statistics.ts:136</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:119" tabindex="0"><rect x="510" y="30" width="200" height="44" rx="6"/><text x="520" y="48">③ moveTo</text><text x="520" y="64">statistics.ts:119</text></g>
  <g class="box"><rect x="260" y="110" width="190" height="44" rx="6"/><text x="270" y="128">遅着とみなす</text><text x="270" y="144">位置が動かない</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:92" tabindex="0"><rect x="510" y="110" width="200" height="44" rx="6"/><text x="520" y="128">④ 追い越された 1 個目</text><text x="520" y="144">statistics.ts:92</text></g>
  <g class="box"><rect x="10" y="190" width="180" height="44" rx="6"/><text x="20" y="208">媒体 / RTX</text><text x="20" y="224">別の replay window</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/nack.ts:225" tabindex="0"><rect x="260" y="190" width="190" height="44" rx="6"/><text x="270" y="208">⑤ addPacket</text><text x="270" y="224">nack.ts:225</text></g>
  <path class="same" d="M190 52H260" marker-end="url(#m2)"/>
  <path class="added" d="M450 52H510" marker-end="url(#m2)"/>
  <path class="removed" d="M100 74V132H260" marker-end="url(#m2)"/>
  <path class="added" d="M355 74V92H610V110" marker-end="url(#m2)"/>
  <path class="same" d="M190 212H260" marker-end="url(#m2)"/>
  <text x="462" y="46">跳び</text>
  <text x="465" y="88">跳びでない遅着</text>
  <line class="same" x1="10" y1="278" x2="34" y2="278"/><text x="40" y="282">変わらない</text>
  <line class="removed" x1="140" y1="278" x2="164" y2="278"/><text x="170" y="282">消えた経路</text>
  <line class="added" x1="270" y1="278" x2="294" y2="278"/><text x="300" y="282">足した経路</text>
</svg>

① 鍵の入れ替わり後か、② が跳びと判定したパケットを、新しい位置にします。[packages/webrtc/src/media/receiver/statistics.ts:42](review-diff:packages/webrtc/src/media/receiver/statistics.ts:42)

② 16 bit の比較では後ろに見えても、最大番号から 1,024（SRTP の replay window）以上離れていれば、先へ跳んだと判定します。それより古いパケットは SRTP が先に捨てるためです。[packages/webrtc/src/media/receiver/statistics.ts:136](review-diff:packages/webrtc/src/media/receiver/statistics.ts:136)

③ 期待数を 1 だけ増やして位置を移します。跳んだ番号は損失に数えず、拡張した最大番号は後退しません。[packages/webrtc/src/media/receiver/statistics.ts:119](review-diff:packages/webrtc/src/media/receiver/statistics.ts:119)

④ ストリームや再開の 1 個目が次のパケットに追い越された場合、期待数を届いた最小の番号から数えます。101、100、103、104 の順では、変更前は損失 0、修正後は 5 個中 1 個の損失です。[packages/webrtc/src/media/receiver/statistics.ts:92](review-diff:packages/webrtc/src/media/receiver/statistics.ts:92)

⑤ NACK は、媒体の SSRC で受信した最大番号だけで跳びを判定します。RTX が先に届いても基点にせず、1,024 以上先の番号は受信済みとして覚えるだけにします。変更前は、媒体より先の RTX が間の番号をすべて NACK させたり、遅れた媒体を跳びと誤らせたりしました。[packages/webrtc/src/media/receiver/nack.ts:213](review-diff:packages/webrtc/src/media/receiver/nack.ts:225)

| 同じ鍵での番号の動き | SRTP | RR |
| --- | --- | --- |
| 20009 → 15000（後ろへ戻る） | すべて捨てる | 変わらない |
| 100 → 32867（32,767 先） | 通す | 間の 32,766 個を損失に数える |
| 100 → 32868（ちょうど 32,768 先、周の前半から） | 通す | 32868 が新しい位置。損失 0 |
| 1099 → 40000（32,768 を超えて先、最初の 1 周） | 通す | 40000 が新しい位置。損失 0 |
| 32,768 を超えて先（2 周目以降） | すべて捨てる | 変わらない |

**同じ鍵のまま後ろの番号へ戻る相手は、修正後も受信できません。** SRTP の replay 保護が、最大番号より 1,024〜32,768 個後ろのパケットを捨てるためです。番号が追いついて 1,024 以内に入ると受信に戻りますが、その範囲でまだ届いていない番号は、届くまで損失に見えることがあります。32,768 を超えて戻る番号は、次の周への前進と同じ扱いです。

**確認方法**

- 跳びと、後ろへ戻って捨てられる場合（実際の `SrtpSession`）: [packages/webrtc/tests/media/statistics.test.ts:231](review-diff:packages/webrtc/tests/media/statistics.test.ts:231)、[packages/webrtc/tests/media/statistics.test.ts:324](review-diff:packages/webrtc/tests/media/statistics.test.ts:342)
- NACK が届いていない番号だけをすべて求めることの PBT: [packages/webrtc/tests/pbt/nackPosition/nackPositionProperty.test.ts:59](review-diff:packages/webrtc/tests/pbt/nackPosition/nackPositionProperty.test.ts:63)
- 遅れた媒体を跳びと誤らない固定の例: [packages/webrtc/tests/media/nack.test.ts:113](review-diff:packages/webrtc/tests/media/nack.test.ts:130)
- どこで RR を送っても損失が実際の数と一致することの PBT: `receiverReportProperty.test.ts` の `a restart neither adds loss to any report nor hides a real one`

**差分の読み順**: [packages/webrtc/src/media/receiver/statistics.ts:42](review-diff:packages/webrtc/src/media/receiver/statistics.ts:42) → [packages/webrtc/src/media/receiver/statistics.ts:136](review-diff:packages/webrtc/src/media/receiver/statistics.ts:136) → [packages/webrtc/src/media/receiver/statistics.ts:119](review-diff:packages/webrtc/src/media/receiver/statistics.ts:119) → [packages/webrtc/src/media/receiver/statistics.ts:92](review-diff:packages/webrtc/src/media/receiver/statistics.ts:92) → [packages/webrtc/src/media/receiver/nack.ts:213](review-diff:packages/webrtc/src/media/receiver/nack.ts:225)

## 6章 RR と SR の欄に収まる値を送る

**結論: 長時間の受信、大量の損失、多数の SSRC でも、報告の作成と解析が失敗しないようにしました。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 230" role="img" aria-label="Receiver Report の組み立てと送信の変更前と変更後">
  <defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:173" tabindex="0"><rect x="10" y="40" width="200" height="44" rx="6"/><text x="20" y="58">① takeReception…</text><text x="20" y="74">statistics.ts:173</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1040" tabindex="0"><rect x="260" y="40" width="200" height="44" rx="6"/><text x="270" y="58">② buildReceiver…</text><text x="270" y="74">rtpReceiver.ts:1040</text></g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/rtcp/rr.ts:126" tabindex="0"><rect x="510" y="40" width="200" height="44" rx="6"/><text x="520" y="58">③ RtcpReceiverInfo</text><text x="520" y="74">rr.ts:126</text></g>
  <g class="box"><rect x="260" y="130" width="200" height="44" rx="6"/><text x="270" y="148">1 つの RR</text><text x="270" y="164">全ブロックを詰める</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1026" tabindex="0"><rect x="510" y="130" width="200" height="44" rx="6"/><text x="520" y="148">④ runRtcp</text><text x="520" y="164">rtpReceiver.ts:1026</text></g>
  <path class="same" d="M210 62H260" marker-end="url(#m3)"/>
  <path class="added" d="M460 62H510" marker-end="url(#m3)"/>
  <path class="removed" d="M330 84V130" marker-end="url(#m3)"/>
  <path class="added" d="M610 84V130" marker-end="url(#m3)"/>
  <text x="470" y="34">31 個ずつ</text>
  <text x="530" y="196">1 datagram ずつ送る</text>
  <line class="same" x1="10" y1="218" x2="34" y2="218"/><text x="40" y="222">変わらない</text>
  <line class="removed" x1="140" y1="218" x2="164" y2="218"/><text x="170" y="222">消えた経路</text>
  <line class="added" x1="270" y1="218" x2="294" y2="218"/><text x="300" y="222">足した経路</text>
</svg>

① `highestSequence` の上位 16 bit に周回数を入れます（RFC 3550 §6.4.1）。累積損失は 8,388,607 で止め、損失率はシフトではなく乗算で計算します。`getStats()` の `packetsLost` には上限を付けません。[packages/webrtc/src/media/receiver/statistics.ts:173](review-diff:packages/webrtc/src/media/receiver/statistics.ts:173)

② 32 本以上の SSRC では 5 bit の件数欄があふれるので、31 ブロックごとの RR に分けます。[packages/webrtc/src/media/rtpReceiver.ts:1035](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1040)

③ 累積損失を符号付き 24 bit として読み書きします。変更前は −1 を 16,777,215 と読んでいました。[packages/rtp/src/rtcp/rr.ts:126](review-diff:packages/rtp/src/rtcp/rr.ts:126)

④ 分けた RR は 1 つずつ別の datagram で送ります。[packages/webrtc/src/media/rtpReceiver.ts:1021](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1026)

**後続修正: 分割して送る途中で鍵が変わったら、残りを送りません。** 残りの RR は古い鍵の時点で組み立てたもので、古い Sender Report の時刻を含みうるためです。次の周期の RR がすべての SSRC を報告します。打ち切るのは、同じ DTLS transport の `srtp` が差し替わった場合だけです。[packages/webrtc/src/media/rtpReceiver.ts:1025](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1025)

送信側にも同じ種類の修正が 2 件あります。SR の octet count は 32 bit で一周させます（`bytesSent` は制限しません）。[packages/webrtc/src/media/sender/senderStats.ts:196](review-diff:packages/webrtc/src/media/sender/senderStats.ts:196)
後続修正では `packetCount` も全量を保持し、SR に書くときだけ一周させます。変更前は `getStats()` の `packetsSent` が 2^32 個で 0 に戻っていました。[packages/webrtc/src/media/sender/senderStats.ts:195](review-diff:packages/webrtc/src/media/sender/senderStats.ts:195)
GCC の `updatePacketsLost` の損失率は、2^23 個の損失であふれない乗算にしました。[packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:507](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:507)

**確認方法**

- 分割中の鍵の入れ替わり: [packages/webrtc/tests/media/rtpReceiver.test.ts:142](review-diff:packages/webrtc/tests/media/rtpReceiver.test.ts:142)
- SR と stats の 2^32 前後の件数を BigInt の計算と照合する PBT: [packages/webrtc/tests/pbt/senderReport/senderReportProperty.test.ts:46](review-diff:packages/webrtc/tests/pbt/senderReport/senderReportProperty.test.ts:46)
- 70 本の SSRC を 31・31・8 個に分ける: [packages/webrtc/tests/media/rtpReceiver.test.ts:109](review-diff:packages/webrtc/tests/media/rtpReceiver.test.ts:109)
- 損失が上限を超えても RR が送られる: [packages/webrtc/tests/media/rtpReceiver.test.ts:76](review-diff:packages/webrtc/tests/media/rtpReceiver.test.ts:76)
- 番号の周回: [packages/webrtc/tests/media/statistics.test.ts:178](review-diff:packages/webrtc/tests/media/statistics.test.ts:178)
- 報告ブロックの往復の PBT: [packages/rtp/tests/pbt/receptionReport/receptionReportProperty.test.ts:35](review-diff:packages/rtp/tests/pbt/receptionReport/receptionReportProperty.test.ts:35)
- 実際の SRTP を通して参照モデルと比べる PBT: [packages/webrtc/tests/pbt/receiverReport/receiverReportProperty.test.ts:278](review-diff:packages/webrtc/tests/pbt/receiverReport/receiverReportProperty.test.ts:278)

**差分の読み順**: [packages/webrtc/src/media/receiver/statistics.ts:173](review-diff:packages/webrtc/src/media/receiver/statistics.ts:173) → [packages/webrtc/src/media/rtpReceiver.ts:1035](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1040) → [packages/rtp/src/rtcp/rr.ts:126](review-diff:packages/rtp/src/rtcp/rr.ts:126) → [packages/webrtc/src/media/rtpReceiver.ts:1021](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1026)

## 7章 経過時間を単調時計で測る

**結論: jitter、DLSR、ペーサー、probe、帯域推定が、システム時刻の補正で動かなくなりました。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 220" role="img" aria-label="時刻の取得元の変更前と変更後">
  <defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box"><rect x="10" y="20" width="190" height="44" rx="6"/><text x="20" y="38">Date.now()</text><text x="20" y="54">補正で前後に動く</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/utils.ts:73" tabindex="0"><rect x="10" y="100" width="190" height="44" rx="6"/><text x="20" y="118">① milliTime</text><text x="20" y="134">utils.ts:73</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1253" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="270" y="38">② SR の受信時刻</text><text x="270" y="54">rtpReceiver.ts:1253</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1048" tabindex="0"><rect x="510" y="20" width="200" height="44" rx="6"/><text x="520" y="38">③ DLSR</text><text x="520" y="54">rtpReceiver.ts:1048</text></g>
  <g class="box"><rect x="260" y="100" width="200" height="44" rx="6"/><text x="270" y="118">ペーサー・probe</text><text x="270" y="134">帯域推定</text></g>
  <path class="removed" d="M200 32H260" marker-end="url(#m4)"/>
  <path class="removed" d="M180 64L260 112" marker-end="url(#m4)"/>
  <path class="added" d="M200 122H260" marker-end="url(#m4)"/>
  <path class="same" d="M460 42H510" marker-end="url(#m4)"/>
  <line class="same" x1="10" y1="208" x2="34" y2="208"/><text x="40" y="212">変わらない</text>
  <line class="removed" x1="140" y1="208" x2="164" y2="208"/><text x="170" y="212">消えた経路</text>
  <line class="added" x1="270" y1="208" x2="294" y2="208"/><text x="300" y="212">足した経路</text>
</svg>

① `performance` の時計から作った epoch ミリ秒を返します。値の形は同じで、システム時刻の補正には追従しません。[packages/webrtc/src/utils.ts:73](review-diff:packages/webrtc/src/utils.ts:73)

② Sender Report の受信時刻を単調時計で記録します。公開フィールド `receiveLastSRTimestamp` もこの時計の epoch 秒です。[packages/webrtc/src/media/rtpReceiver.ts:1248](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1253)

③ DLSR は同じ時計の差で計算します。[packages/webrtc/src/media/rtpReceiver.ts:1043](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1048)

**確認方法**: jitter が時刻の補正に影響されないことは [packages/webrtc/tests/media/statistics.test.ts:460](review-diff:packages/webrtc/tests/media/statistics.test.ts:478)、DLSR は `receiverReportProperty.test.ts` の `DLSR is the time since the last Sender Report` で確かめます。

**差分の読み順**: [packages/webrtc/src/utils.ts:73](review-diff:packages/webrtc/src/utils.ts:73) → [packages/webrtc/src/media/rtpReceiver.ts:1248](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1253) → [packages/webrtc/src/media/rtpReceiver.ts:1043](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1048)

## 8章 RTP ヘッダーの構築と SRTP 受信（#992 / #995）

**結論: 実装は develop のものを使います。このブランチの差分は、その動作を固定するテストだけです。**

- **#992**: `new RtpHeader()` は、引数がなければ項目の確認を省いて戻ります。[packages/rtp/src/rtp/rtp.ts:143](review-file:packages/rtp/src/rtp/rtp.ts:143)
- **#995**: `decryptPacket` は、認証時に解析したヘッダーを使い回します。ヘッダー拡張は複製するので、返したパケットが受信データ全体をメモリに残すことはありません。[packages/rtp/src/srtp/srtp.ts:53](review-file:packages/rtp/src/srtp/srtp.ts:53)
- **呼び出し元**: `decryptRtp` は、認証に失敗したパケットを破棄します。[packages/webrtc/src/transport/dtls-srtp.ts:152](review-file:packages/webrtc/src/transport/dtls-srtp.ts:152)

**確認方法**

- 引数なしの `RtpHeader` が既定値を持つ: [packages/rtp/tests/rtp/packetSansIo.test.ts:28](review-diff:packages/rtp/tests/rtp/packetSansIo.test.ts:28)
- 受信バッファを上書きしても内容が変わらず、パディングが除かれ、再送が破棄される（2 つの暗号方式）: [packages/webrtc/tests/transport/dtls.test.ts:41](review-diff:packages/webrtc/tests/transport/dtls.test.ts:41)

## 9章 最初の 1 周の長い跳びで、次の一周から受信が止まらないようにする（後続修正）

**結論: `commitPacketIndex` は、現在の基準より新しいパケットなら、半周を超えて先でも基準を進めます。**

<style>
.fig text{font:12px var(--review-mono);fill:currentColor}
.fig .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.fig .chg rect{stroke:var(--review-success);stroke-width:2}
.fig .same{stroke:var(--review-muted);fill:none}
.fig .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.fig .added{stroke:var(--review-success);stroke-width:2;fill:none}
.fig .dotold{fill:var(--review-danger)}
.fig .dotnew{fill:var(--review-success)}
.fig .dotreal{fill:var(--review-muted)}
.fig [data-review-link]{cursor:pointer}
.fig [data-review-link]:hover rect,.fig [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="fig" viewBox="0 0 720 230" role="img" aria-label="0 から 100 を受信した後に 40000 が届いた場合の番号推定の変更前と変更後">
  <defs><marker id="m9" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-file:packages/rtp/src/srtp/context/context.ts:216" tabindex="0"><rect x="10" y="50" width="200" height="44" rx="6"/><text x="20" y="68">① estimateRollover…</text><text x="20" y="84">context.ts:216</text></g>
  <g class="box"><rect x="260" y="50" width="200" height="44" rx="6"/><text x="270" y="68">② 認証と replay 判定</text><text x="270" y="84">変更なし</text></g>
  <g class="box chg" data-review-link="review-diff:packages/rtp/src/srtp/context/context.ts:252" tabindex="0"><rect x="510" y="50" width="200" height="44" rx="6"/><text x="520" y="68">③ commitPacketIndex</text><text x="520" y="84">context.ts:252</text></g>
  <g class="box"><rect x="260" y="140" width="200" height="44" rx="6"/><text x="270" y="158">基準 (0, 100) のまま</text><text x="270" y="174">次の周を拒否</text></g>
  <g class="box chg"><rect x="510" y="140" width="200" height="44" rx="6"/><text x="520" y="158">④ 基準 (0, 40000)</text><text x="520" y="174">次の周は ROC=1</text></g>
  <path class="same" d="M210 72H260" marker-end="url(#m9)"/>
  <path class="same" d="M460 72H510" marker-end="url(#m9)"/>
  <path class="removed" d="M560 94V120H360V140" marker-end="url(#m9)"/>
  <path class="added" d="M650 94V140" marker-end="url(#m9)"/>
  <path class="same" d="M610 184V200H110V94" marker-end="url(#m9)"/>
  <text x="130" y="216">次のパケットの推定は、この基準を使う</text>
  <line class="same" x1="10" y1="20" x2="34" y2="20"/><text x="40" y="24">変わらない</text>
  <line class="removed" x1="140" y1="20" x2="164" y2="20"/><text x="170" y="24">消えた経路</text>
  <line class="added" x1="270" y1="20" x2="294" y2="20"/><text x="300" y="24">足した経路</text>
</svg>

① 基準は、受理した最大の番号（ROC、s_l）です。ROC は番号が一周した回数です。基準 (0, 100) から見て 40000 は半周を超えて先なので、推定は「1 つ前の周」になります。ROC 0 より前の周はないため、0 に丸められます。この推定は変えていません。[packages/rtp/src/srtp/context/context.ts:216](review-file:packages/rtp/src/srtp/context/context.ts:216)

② 受信側の認証は ROC を含むので、通ったパケットは最初の 1 周のものだと確かめられます。認証と replay window は変えていません。

③ 条件を「差が 1〜32,768」から「差が正」に変えました。半周を超えて新しくなるのは、ROC を 0 に丸めたパケットだけです。変更前はこのパケットを受理しても基準を進めませんでした。[packages/rtp/src/srtp/context/context.ts:252](review-diff:packages/rtp/src/srtp/context/context.ts:252)

④ 基準が 40000 になるので、番号が一周して 0 が来ると ROC 1 と推定します。変更前は ROC 0 と推定し直し、そこから先をすべて拒否していました。

送信側も同じ関数を使います。変更前は、自分の番号がこのように跳んだ送信側が一周後も ROC 0 のままで、番号が重なったところで同じ SRTP の index（IV）を 2 回使っていました。libsrtp と同じ ROC 1 になります。チケットによると、libsrtp 2.7.0 と pion/srtp 3.0.4 もソース上で同じ規則です（この文書の作成では確認していません）。

**挙動が変わる送り方（意図して残しています）**

送信側に離れた番号を 1 つだけ渡し、その後は元の番号を続ける場合（0, 65535, 1, … や 1000, 40000, 1001, …）、以降のパケットは次の周として保護されます。番号を順に送る送信側では起きません。

| 送信側 | 受信側 | 離れた番号が届いた | 離れた番号が失われた |
| --- | --- | --- | --- |
| 修正後 | 修正後 | 受信できる | **拒否される** |
| 修正後 | 修正前の werift | **拒否される** | **拒否される** |
| 修正前 | どちらでも | 拒否される | 受信できる |

こうした送信側だけを特別扱いすると、65,535 の index を同じ周で 2 回使います。そのパケットが届いた受信側（libsrtp を含む）はストリームを拒否するため、特別扱いはしていません。

**確認方法**

- 32,768・32,769 以上の跳びと、その後の折り返し: [packages/rtp/tests/srtp/context/context.test.ts:217](review-diff:packages/rtp/tests/srtp/context/context.test.ts:217)
- 2 周目以降は、半周を超えて先のパケットを遅着とみなす: [packages/rtp/tests/srtp/context/context.test.ts:240](review-diff:packages/rtp/tests/srtp/context/context.test.ts:240)
- 本当に送った index と照合する PBT（受信側と送信側、跳び・折り返し・遅着・重複・改ざん）: [packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:105](review-diff:packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:105)
- 任意の順の送信で、修正前の規則と比べる PBT: [packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:183](review-diff:packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:183)
- 上の表の固定例: [packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:249](review-diff:packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:249)
- 実際の `SrtpSession` から RR まで: [packages/webrtc/tests/media/statistics.test.ts:323](review-diff:packages/webrtc/tests/media/statistics.test.ts:323)
- 旧実装を固定した比較用コードは、この 1 規則だけを更新: [packages/rtp/tests/pbt/srtp/oracle.ts:806](review-diff:packages/rtp/tests/pbt/srtp/oracle.ts:806)

**差分の読み順**: [packages/rtp/src/srtp/context/context.ts:216](review-file:packages/rtp/src/srtp/context/context.ts:216) → [packages/rtp/src/srtp/context/context.ts:252](review-diff:packages/rtp/src/srtp/context/context.ts:252) → [packages/rtp/tests/srtp/context/context.test.ts:217](review-diff:packages/rtp/tests/srtp/context/context.test.ts:217) → [packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:105](review-diff:packages/rtp/tests/pbt/srtpRollover/rolloverProperty.test.ts:105) → [changelog.md](review-diff:changelog.md)

**同じ後続修正に含まれる、動作を変えない変更**

- `SentInfo` などの TSDoc は、時刻を「wall clock」ではなく `milliTime()` の単調時計と明記します。[packages/webrtc/src/media/sender/bandwidthEstimator.ts:36](review-diff:packages/webrtc/src/media/sender/bandwidthEstimator.ts:36)
- NACK が覚える RTX 復元番号の件数を、leak の PBT で上限つきの指標として監視します。[packages/webrtc/tests/media/nack.test.ts:71](review-diff:packages/webrtc/tests/media/nack.test.ts:71)

## 具体例の通し追跡

8 kHz の音声を 20 ms ごとに受信し、2 個目で timestamp が一周する例です。2 個目は 10 ms 早く届きます。

1. **復号（8章）**: `decryptRtp` がパケットを復号し、`RTCRtpReceiver` に渡します。
2. **jitter（1章）**: 到着間隔は 80 tick、timestamp の間隔は一周を考慮すると 160 tick なので、差は 80 tick です。

| 受信 | timestamp | 到着 | 変更前: 蓄積値 / jitter / RR | 変更後: 蓄積値 / jitter / RR |
| --- | --- | --- | --- | --- |
| 1 個目 | 2^32 − 160 | 0 ms | 0 / 0 / 成功 | 0 / 0 / 成功 |
| 2 個目 | 0 | 10 ms | 4294967216 / **−5** / **失敗** | 80 / 5 / 成功 |
| 3 個目 | 160 | 30 ms | 4294967221 / **−5** / **失敗** | 75 / 4 / 成功 |

3. **件数（2章）**: TWCC が有効なら、番号を登録してカウンタを増やします。11 件目か 100 ms ごとの定期送信で feedback を作ります。
4. **到着時刻（3章）**: 各パケットの到着時刻を、誤差 125 µs 以内の delta にして送ります。

5. **RR（6章）**: 値は欄の範囲に収まり、周回数を含む番号と一緒に送られます。鍵の入れ替わり（4章）と番号の跳び（5章）はこの例では起きません。時刻は単調時計（7章）で測ります。

変更前は、3 個目が正しい間隔で届いても RR は失敗したままです。後の揺らぎで値が正に戻るまで続きます。

**後続修正（9章）の例**: 0〜100 を受信し、101〜39,999 を失って、40000 から先を失わずに受信します。

| 届くパケット（ROC、番号） | 変更前の基準 / 結果 | 変更後の基準 / 結果 |
| --- | --- | --- |
| (0, 100) | (0, 100) / 受理 | (0, 100) / 受理 |
| (0, 40000) | (0, 100) のまま / 受理 | (0, 40000) / 受理 |
| (0, 65535) | (0, 100) のまま / 受理 | (0, 65535) / 受理 |
| (1, 0) | ROC 0 と推定 / **拒否** | (1, 0) / 受理 |

受理されたパケットは `StreamStatistics` に届きます。40000 への跳びは損失に数えず（5章）、一周後の RR の `highestSequence` は 65,536 以上になります（6章）。

## 判断理由

- **差の全体を 32 bit に収める**: timestamp の間隔だけを収めると、約 6.6 時間（90 kHz）を超える無送信で jitter が負になります。
- **蓄積値を上限で打ち切らない**: RFC 3550 の計算式どおりの値を保つため、除算に変えるだけにしました。
- **再開で跳んだ番号は損失に数えない**: RFC 3550 A.1 は統計を初期化し、libwebrtc は跳びを損失から除きます。ここでは、それまでの損失と最大番号を保ったまま、跳びだけを除きます。両者と違い、2 個目を待たずに 1 個目で確定します。SRTP の replay 保護が 1,024 以上遅れたパケットを先に捨てるので、統計に届いて「大きく後ろ」に見えるパケットは、先へ跳んだものしかないためです。
- **長い間隔では feedback を分ける**: 打ち切ると誤った時刻が伝わります。分ける方法は libwebrtc と同じです。
- **損失数の上限は RR だけに付ける**: `getStats()` の `packetsLost` には 24 bit の制限がないためです。
- **送信側の復元時刻を基準にする**: 直前の到着からの差を四捨五入するだけでは、誤差が同じ向きに続いたときに積み上がります。

## レビュアーが確認すべき点・リスク

**後続修正（9章）**

- **上の表の送り方をする送信側では、受信できる条件が逆になります。** 修正前の werift の受信側とは、離れた番号の後の続きが通じません。
- **2 周目以降の 32,768 を超える前進は、これまでどおり拒否します。** 16 bit の番号では遅着と区別できないためです（RFC 3711 Appendix A）。
- **鍵が同じまま 1,024〜32,768 戻るストリームは、これまでどおり replay 保護で捨てます。**
- **未再現の制限**: 受信側が別の transport へ移り（`setDtlsTransport`）、同時に相手が同じ SSRC と別の番号に入れ替わると、鍵の変更に気づきません。間の番号が損失になり、NACK で求める可能性があります。develop も同じ場合に番号を継続します。
- `LOST_SIZE` を export し、`restoredCountOf()` を追加しています（leak の PBT とテスト用）。[packages/webrtc/src/media/receiver/nack.ts:131](review-diff:packages/webrtc/src/media/receiver/nack.ts:131)

**#1012 の内容（1〜8章）**

**動作の変化**

- **送信側の帯域推定に渡る値が変わります**（3章）。feedback を送る契機は同じです。1 回分の中で約 8.19 秒を超えて空いたときだけ、feedback が 2 つ以上に分かれます。
- **RR の `highestSequence` は 65,535 を超えるようになります**（6章）。RFC 3550 の定義どおりの値です。werift の送信側はこの欄を使っていません。
- **受信 SSRC が 32 本以上だと、1 回の報告が複数の datagram になります**（6章）。31 本以下では変わりません。
- **公開している `milliTime()` は、システム時刻の補正に追従しなくなります**（7章）。公開フィールド `RTCRtpReceiver.receiveLastSRTimestamp` も同じ時計の epoch 秒になりました。独自の推定器で `sendingAtMs` を `Date.now()` と比べている場合は、`milliTime()` に替える必要があります。
- **番号は続いたまま timestamp だけが大きく跳ぶと、jitter は大きな正の値になります**（1章）。負にはならず、その後 1/16 ずつ減衰します。
- **`jitter_q4` は 32 bit を超えることがあります**。この値を直接読むコードがあれば影響を受けます。

**ほかの制限**

- **32,767 個以上続く本当の欠落（32,768 以上の前進）は、損失に数えません**（5章）。再開と区別できないためです。最大番号が追いつくのは、SRTP の番号が最初の 1 周にある間だけです。それ以降の大きな前進は SRTP（RFC 3711 の番号推定）が捨てるので、統計には届きません。develop でも同じです。
- **最初の 1 周で 32,768 を超えて先へ跳ぶと、次の一周で受信が止まる問題は、後続修正で直しました**（9章）。
- **鍵が同じまま 32,767 以下だけ先の番号へ跳ぶ再開は、これまでどおり損失に数えます**。本当の欠落と区別できないためです。
- **鍵が同じまま 64,513 以上先へ跳ぶと、遅れたパケットに見えます**。番号が追いつくまで RR の最大番号は動きません。
- **鍵が変わった前後の間の番号は、損失に数えません**。100 の後に鍵が変わり、106 から届いた場合の 101〜105 です。相手が番号を続けていても、送られなかった番号と区別できないためです。同じ理由で、NACK も求めず、TWCC も報告しません。意図した挙動です。
- **番号を続ける相手でも、鍵が変わると新しい受信器と同じ状態から始めます**。再起動した相手と区別できないためです。直前の RED の冗長ブロックが二重に届いたり、`filterProbePaddingOnReceiveRtp` の出力番号が、それまでに除いたパディングの分だけ飛んだりすることがあります。
- **同じ鍵のまま 32,768 を超えて前へ跳ぶと、`filterProbePaddingOnReceiveRtp` の番号と MID の前後判定は、番号が追いつくまで古い位置を基準にします**。develop と同じです。
- **鍵が変わっても、FID で置き換えた媒体 SSRC の RID（`retiredSsrcsByRid`）は残します**。再起動した相手は新しい SSRC を使い、していない相手にはまだ必要なためです。
- **ほぼ一周（49,000 個以上）前の番号の RTX は、先の番号と区別できません**。一周後に、その番号の欠落を NACK しないことがあります。実際にそこまで古い RTX が届くことは、まずありません。
- **DTLS の準備時間、SPED、SCTP の `maxPacketLifeTime` は `Date.now()` のままです**。RTP / RTCP とは別の処理なので、このチケットでは変えていません。
- **`extensionInfo` に直接書き込んだ分は、11 件の判定に数えられません**。定期送信では報告されます。通常の受信は `handleTWCC` を通るので影響しません。

## 検証結果

以下はチケットの記録です。この文書の作成ではテストを実行していません。

### 後続修正のレビュー対応後（Node 24.18）

| 対象 | 結果 |
| --- | --- |
| `type`、`sans-io:check`、`test:sans-io`、`sans-io:scriptc`、`native:check` | 成功 |
| `packages/rtp` のテストと `test:browser` | 2235 件成功、`test:browser` も成功 |
| `packages/webrtc` の全テスト（3 分割） | 8562 件成功、217 件スキップ、1 件失敗（`wptJsTest.test.ts`。WPT サブモジュールが未取得のため） |
| develop との相互接続（`test:interop-develop`） | 161 件成功 |
| `native:smoke`（C、Rust、Kotlin/JVM） | 成功 |
| `pbt:deep`（srtp、srtpRollover は各 2000 シード。receiverReport、senderReport、receiverRekey、nackPosition、receiver、simulcastRtx は各 300 シード。leak は 24 シード） | 失敗 0 |
| 対応前のソースで実行 | `senderReport` と分割 RR のテストが失敗（不具合を検出できる） |

ドキュメントは `npm run doc` で再生成し、2 回目の実行で変化がないことを確認しています。`doc:check` はコミットと比較するため、コミット後に成功する条件です。コミット後に実行した記録はありません。

**未実行**: ブラウザ E2E、`npm run wpt`、Swift の smoke。

### #1012 の時点（1〜8章）

**最後のソース変更後**（`rtpReceiver.ts` の受信の入口での鍵の確認、`nack.ts` の空の `Set` の確保の省略。Node 24.24）

| 対象 | 結果 |
| --- | --- |
| `type`、`sans-io:check`、`test:sans-io`、`sans-io:scriptc`、`doc:check`、`test:sim`、`build`、import-test の `test:types` | 成功 |
| `packages/webrtc` の全テスト（`--retry=0`、3 分割） | 8485 件成功、218 件スキップ、1 件失敗（`wptJsTest.test.ts`。`third_party/wpt` が未取得のため） |
| `pbt:deep`（receiverRekey、receiverReport、nackPosition、receiver、receiverJitter、twcc、simulcastRtx は各 1000 シード） | 失敗 0 |
| develop との相互接続（`test:interop-develop`） | 161 件成功 |
| Chrome の E2E（`npm run e2e`） | 94 件と DTLS 43 件が成功、失敗 0 |
| 修正前のソースで新しいテストを実行 | 固定のテストと receiverRekey の PBT が失敗（不具合を検出できる） |
| 今回の変更箇所と半周の境界を 1 か所ずつ 6 通りに壊して実行 | どれもテストが失敗 |

**その前の版で確認したもの**（その後のソース変更は `statistics.ts`、`receiverTwcc.ts`、`nack.ts`、`rtpReceiver.ts` だけ）

| 対象 | 結果 |
| --- | --- |
| `native:check` | 成功 |
| `packages/rtp` のテストと `test:browser` | 2067 件成功、`test:browser` も成功（`packages/rtp` はその後変わっていない） |
| `pbt:deep`（bwe、sender、retransmissionHistory は各 1000 シード、receptionReport は 2000 シード） | 失敗 0 |
| 固定版の WPT（`npm run wpt`）と、WPT を取得した状態の `wptJsTest.test.ts` | 成功 |

上の結果はチケットの記録です。その後に develop を 2 回取り込んでいます（`3a9c6c7c2`、`a72d613ff`）。このチケットで変えたファイルのうち取り込みで変わったのは `changelog.md` だけですが、取り込み後に検証をやり直した記録はなく、この文書の作成でもテストは実行していません。

以下は、追加要件に対応する前のレビュー記録です。

**対応前の承認レビュー**（HEAD `b6a28ccd0`、比較対象は develop `b37da4f70`、テストは `--retry=0`）

| 対象 | 結果 |
| --- | --- |
| `type`、`sans-io:check`、`doc:check`、変更した TypeScript の biome | 成功 |
| `packages/webrtc` の全テスト | 7964 件成功、218 件スキップ、1 件失敗 |
| `pbt:deep`（twcc、bwe、sender、receiver、receiverJitter、simulcastRtx、retransmissionHistory） | 6600 件、失敗 0 |
| PBT の追加シード（receiver 9000〜9149、receiverJitter 20000〜21499） | 失敗 0 |
| `test:sim`（2 件）、rtp の `packetSansIo`（9 件） | 成功 |
| 追加・変更したテストを develop のソースで実行 | 222 件中 127 件失敗（不具合を検出できる） |

失敗した 1 件は `wptJsTest.test.ts` です。`third_party/wpt` サブモジュールが未初期化で、読み込むファイルがないためです。

同じレビューは、develop と HEAD に同じ乱数入力を与えて出力も比べています。

| 比較 | 結果 |
| --- | --- |
| jitter、通常の入力 30 万パケット | 値が完全に一致 |
| jitter、timestamp が跳ぶ入力 | develop は 92,447 回負になり、HEAD は常に 0〜2^31 |
| TWCC feedback 60,377 件（重複、逆順、大きな跳び、途中送信） | 送信回数、範囲、受信有無が一致。develop の時刻の遅れは最大 2.25 ms |

件数リセットの削除、重複の加算、四捨五入の削除、32 bit 化の削除、読み出しを `>> 4` に戻す変更は、それぞれテストの失敗になることも確かめています。

`packages/rtp` の全テスト（2006 件）は `3458a7b2b` で成功しており、上の 2067 件は追加要件の対応後の結果です。

**#1012 の時点で未実行**: Firefox の E2E と `native:smoke`。
