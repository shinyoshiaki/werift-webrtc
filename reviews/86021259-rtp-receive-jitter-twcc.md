---
ide:
  viewer: review-document
  version: 1
  title: "RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）"
  dock: right
  baseCommit: "b37da4f700cdf621914b9f702703e626c9fcbc66"
  lineBase:
    ".": "a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/src/media/receiver/nack.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/src/media/receiver/statistics.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/src/media/rtpReceiver.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/tests/media/nack.test.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/tests/media/rtpReceiver.test.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/tests/media/statistics.test.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
    "packages/webrtc/tests/pbt/receiverReport/receiverReportProperty.test.ts": "working@a47e475b3e1f887c0ed2555ebfa962b47018e85d"
---
# RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）

## 概要

RTP を受信する側の不具合を直し、処理を 1 件軽くしました。レビューで見つかった既存の問題も、追加要件として直しています（5章）。

- **Receiver Report が送れなくなる不具合を修正**（1章、#994）: 長時間の受信などで jitter（到着間隔の揺らぎ）が負になり、報告の作成が `RangeError` で失敗していました。
- **TWCC feedback の到着時刻がずれる不具合を修正**（3章、#997）: 細かい間隔で届くと、相手に伝わる到着時刻の誤差がパケットごとに積み上がっていました。
- **TWCC の件数確認を軽量化**（2章、#993）: 受信のたびに全件を列挙していたのを、カウンタに変えました。動作は同じです。

develop に対するソースの変更は `statistics.ts`、`receiverTwcc.ts`、`rtpReceiver.ts`（RR の作成）の 3 ファイルです。公開 API の追加はありません。#992 と #995 は、同じ目的の別実装が先に develop に入ったため、このブランチではテストだけが差分として残ります（4章）。

**用語**

- **RTP timestamp**: 送信側の時計の値です。32 bit なので、90 kHz では約 13.3 時間で一周して 0 に戻ります。
- **RR（Receiver Report）**: 受信側が欠落や jitter を送信側へ返す RTCP の報告です。jitter の欄は符号なし 32 bit で、負の値は書けません。
- **TWCC feedback**: 各パケットの到着時刻を送信側へ返す報告です。送信側はこれを帯域の推定に使います。時刻は 250 µs 単位（1 tick）の差分（delta）の列で送ります。

## 全体マップ

緑の枠が、このチケットでソースが変わる箇所です。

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
<svg class="fig" viewBox="0 0 700 160" role="img" aria-label="RTP 受信の経路と、各章が扱う箇所">
  <defs><marker id="a0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box"><rect x="10" y="58" width="150" height="44" rx="6"/><text x="20" y="76">4章 decryptRtp</text><text x="20" y="92">SRTP を復号</text></g>
  <g class="box"><rect x="220" y="58" width="160" height="44" rx="6"/><text x="230" y="76">RTCRtpReceiver</text><text x="230" y="92">受信パケットを処理</text></g>
  <g class="box chg"><rect x="450" y="10" width="240" height="44" rx="6"/><text x="460" y="28">1章 StreamStatistics</text><text x="460" y="44">jitter → RR / getStats</text></g>
  <g class="box chg"><rect x="450" y="106" width="240" height="44" rx="6"/><text x="460" y="124">2・3章 ReceiverTWCC</text><text x="460" y="140">到着時刻 → TWCC feedback</text></g>
  <path class="same" d="M160 80H220" marker-end="url(#a0)"/>
  <path class="same" d="M380 70L450 36" marker-end="url(#a0)"/>
  <path class="same" d="M380 90L450 124" marker-end="url(#a0)"/>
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

④ 読み出すときも除算します。結果は 0〜2^31 で、RR の欄に必ず収まります。[packages/webrtc/src/media/receiver/statistics.ts:156](review-diff:packages/webrtc/src/media/receiver/statistics.ts:157)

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

**差分の読み順**: [statistics.ts:79](review-diff:packages/webrtc/src/media/receiver/statistics.ts:79) → [statistics.ts:156](review-diff:packages/webrtc/src/media/receiver/statistics.ts:157) → [statistics.test.ts:78](review-diff:packages/webrtc/tests/media/statistics.test.ts:78) → [PBT の参照モデル:27](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:27) → [suites.ts:435](review-diff:packages/webrtc/tests/pbt/suites.ts:435)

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
- 利用者向けの説明: [packages/webrtc/README.md:559](review-diff:packages/webrtc/README.md:559)

**差分の読み順**: [receiverTwcc.ts:19](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:19) → [receiverTwcc.ts:249](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:249) → [receiverTwcc.ts:254](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:254) → [receiverTwcc.test.ts:207](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:207)

## 4章 RTP ヘッダーの構築と SRTP 受信（#992 / #995）

**結論: 実装は develop のものを使います。このブランチの差分は、その動作を固定するテストだけです。**

- **#992**: `new RtpHeader()` は、引数がなければ項目の確認を省いて戻ります。[packages/rtp/src/rtp/rtp.ts:143](review-file:packages/rtp/src/rtp/rtp.ts:143)
- **#995**: `decryptPacket` は、認証時に解析したヘッダーを使い回します。ヘッダー拡張は複製するので、返したパケットが受信データ全体をメモリに残すことはありません。[packages/rtp/src/srtp/srtp.ts:53](review-file:packages/rtp/src/srtp/srtp.ts:53)
- **呼び出し元**: `decryptRtp` は、認証に失敗したパケットを破棄します。[packages/webrtc/src/transport/dtls-srtp.ts:152](review-file:packages/webrtc/src/transport/dtls-srtp.ts:152)

**確認方法**

- 引数なしの `RtpHeader` が既定値を持つ: [packages/rtp/tests/rtp/packetSansIo.test.ts:28](review-diff:packages/rtp/tests/rtp/packetSansIo.test.ts:28)
- 受信バッファを上書きしても内容が変わらず、パディングが除かれ、再送が破棄される（2 つの暗号方式）: [packages/webrtc/tests/transport/dtls.test.ts:41](review-diff:packages/webrtc/tests/transport/dtls.test.ts:41)

## 具体例の通し追跡

8 kHz の音声を 20 ms ごとに受信し、2 個目で timestamp が一周する例です。2 個目は 10 ms 早く届きます。

1. **復号（4章）**: `decryptRtp` がパケットを復号し、`RTCRtpReceiver` に渡します。
2. **jitter（1章）**: 到着間隔は 80 tick、timestamp の間隔は一周を考慮すると 160 tick なので、差は 80 tick です。

| 受信 | timestamp | 到着 | 変更前: 蓄積値 / jitter / RR | 変更後: 蓄積値 / jitter / RR |
| --- | --- | --- | --- | --- |
| 1 個目 | 2^32 − 160 | 0 ms | 0 / 0 / 成功 | 0 / 0 / 成功 |
| 2 個目 | 0 | 10 ms | 4294967216 / **−5** / **失敗** | 80 / 5 / 成功 |
| 3 個目 | 160 | 30 ms | 4294967221 / **−5** / **失敗** | 75 / 4 / 成功 |

3. **件数（2章）**: TWCC が有効なら、番号を登録してカウンタを増やします。11 件目か 100 ms ごとの定期送信で feedback を作ります。
4. **到着時刻（3章）**: 各パケットの到着時刻を、誤差 125 µs 以内の delta にして送ります。

変更前は、3 個目が正しい間隔で届いても RR は失敗したままです。後の揺らぎで値が正に戻るまで続きます。

## 5章 レビューで見つかった既存の問題（追加要件）

どれも develop にあった問題です。8.19 秒の件だけは、#997 の丸めと組み合わさって後続の delta にも影響が広がっていました。

| 問題 | 修正後 |
| --- | --- |
| RR の `highestSequence` に番号の周回数がなく、65,536 パケットごとに 0 付近へ戻る | 上位 16 bit に周回数が入る |
| 累積損失が 24 bit の欄を超えると `RangeError` になり、以後 RR が送られない | 8,388,607 で止める。`getStats()` の値は止めない |
| 2 回の報告の間に 2^23 個以上失うと、損失率の計算が 32 bit からあふれる | シフトをやめて乗算にした |
| システム時刻の補正が jitter に混ざる | 到着時刻に単調時計を使う |
| 送信待ちの間に 16 bit の番号が一周して重なると、TWCC で 1 件が報告されない | 一周分を含めた拡張番号で管理する |
| 送信待ちの 1 回分の中で約 8.19 秒を超えて空くと、delta が打ち切られる | そこで feedback を区切り、新しい基準時刻で次を始める |
| 受信 SSRC が 32 本以上になると、5 bit の件数欄があふれて RR を読めない | 31 個ずつの RR に分け、1 つずつ別の datagram で送る |
| 相手が DTLS を張り直して別の番号から再開すると、統計、NACK、TWCC が古い番号を基準にし続ける | SRTP の鍵が変わった後の最初のパケットを、新しい位置として扱う |
| 鍵が変わった時点で報告待ちだった TWCC を、新しい鍵で送っていた。新しい相手が、古い番号を自分の送信履歴に対応させ、届いていないパケットも受信済みにする | 古い鍵の報告待ちは捨てる。周期送信も、送る前に鍵を確かめる |
| 新しい相手の最初の RTP や SR が届くまで、古い鍵の欠落の NACK と、古い SR の時刻（LSR / DLSR）を送る | NACK の周期、RR の組み立て、RTCP の受信でも、先に鍵を確かめて作り直す |
| 鍵が変わった後も、RED の重複判定、`filterProbePaddingOnReceiveRtp` の番号、学習した SSRC の MID の前後判定が古い番号と比べる。直前と重なる番号から再開した RED 音声は捨てられる | 新しい受信器と同じ状態から始める |
| 媒体より先に RTX が届くと（鍵が変わった直後を含む）、間の番号をすべて NACK する | RTX は NACK の基点にせず、受信済みの番号として覚えるだけにする |
| NACK が、RTX で進んだ位置と媒体の番号を比べる。媒体 1022、1024 と RTX の 1025 の後に、遅れた媒体 1 が届くと跳びと誤り、欠落 1023 を忘れて受信済みの番号まで 150 個求める | 跳びは、媒体の SSRC で受信した最大番号だけで判定する。RTX は欠落の範囲だけを進め、1,024 以上先の番号は受信済みとして覚えるだけにする |
| 鍵が変わった直後の RR が、前の接続の損失率を伝えることがある。直後に学習した SSRC の MID の前後判定も、古い番号と比べる | 損失率の区間を鍵ごとに始め直す（累積損失は続く）。SSRC の学習でも、先に鍵を確かめる |
| 鍵が変わった後の最初のパケットが未交渉の payload type だと、鍵の変更に気づかない。`deliverUnknownPayloadRtp` と `filterProbePaddingOnReceiveRtp` を使うと、前の鍵で除いたパディングの分だけ番号がずれる（パディング 10、鍵の変更、未交渉の 11、12 の順で、アプリに 10 と 12 が届く） | 受信の入口（SSRC、RID、repaired RID）のすべてで、最初に鍵を確かめる |
| 鍵が同じまま 32,768 以上先の番号へ跳ぶと、追いつくまで RR の番号と NACK が止まる | 跳んだ後の 1 個目を、新しい位置として扱う（32,767 までは、これまでどおり損失）。SRTP が 32,768 を超える跳びを通すのは、番号の最初の 1 周だけ |
| ストリームや再開の 1 個目が次のパケットに追い越されると、本当の損失が隠れる（101、100、103、104 で損失 0） | 届いた最小の番号から期待数を数える（この例は 5 個中 1 個の損失） |
| DLSR（最後の SR からの経過時間）が、システム時刻の補正でずれる | SR の受信時刻を単調時計で記録する |
| ペーサー、probe、帯域推定の時計も、システム時刻の補正で動く | 単調時計から作った epoch ミリ秒を使う |
| 負の累積損失（重複が損失より多い）を、−1 なら 16,777,215 と読む | 符号付き 24 bit として読み書きする |
| 4 GiB を超えて送ると SR の octet count が 32 bit を超え、以後 SR が送られない | SR の値だけ 32 bit で一周させる。`bytesSent` は制限しない |
| GCC の `updatePacketsLost` の損失率が、2^23 個の損失であふれる | シフトをやめて乗算にした |

番号 20000〜20099 を受信した後、相手が DTLS を張り直して 5000 から再開した例です。

| 機能 | 変更前 | 修正後 |
| --- | --- | --- |
| RR の `highestSequence` | 20099 のまま止まる | 一周分を足した 70536 から進み、後退しない |
| RR の累積損失 | 0 | 0（跳んだ番号は送られていないので、損失に数えない） |
| jitter | 更新が止まる | 跳んだ timestamp を除いて更新を続ける |
| 再開後の欠落の NACK | 送られない | 送られる |
| 鍵が変わった時点で報告待ちの TWCC | 新しい相手に送られ、別のパケットの受信として扱われる | 捨てる |
| TWCC feedback（TWCC も後ろの番号から再開した場合） | 追いつくまで送られない | すぐに送られる |

先の番号から再開した場合、変更前は間の番号をすべて損失と報告していました。

**同じ鍵のまま後ろの番号へ戻る再開は、修正後も受信できません。** SRTP の replay 保護が、最大番号より 1,024〜32,768 個後ろのパケットを捨てるためです。32,768 を超えて戻る番号は、16 bit では次の周への前進と同じなので、SRTP も通し、間の番号は損失になります。統計にもアプリにも届かず、RR は変わりません。replay 保護は develop から変えていません。相手の番号が追いついて 1,024 以内に入ると受信に戻りますが、その範囲でまだ届いていない番号は、届くまで損失に見えることがあります。

| 同じ鍵での番号の動き | SRTP | RR |
| --- | --- | --- |
| 20009 → 15000（後ろへ戻る） | すべて捨てる | 変わらない |
| 100 → 32867（32,767 先） | 通す | 間の 32,766 個を損失に数える |
| 100 → 32868（ちょうど 32,768 先、周の前半から） | 通す | 32868 が新しい位置。損失 0 |
| 1099 → 40000（32,768 を超えて先、最初の 1 周） | 通す | 40000 が新しい位置。損失 0 |
| 32,768 を超えて先（2 周目以降） | すべて捨てる | 変わらない |

20 秒止まった例では、停止後のパケットの時刻は次のように伝わります（最初のパケットからの ms）。

| 実際の到着 | develop | 修正後 |
| --- | --- | --- |
| 20,000 | 8,191.75 | 20,000 |
| 20,005 | 8,196.75 | 20,005 |
| 20,010 | 8,201.75 | 20,010 |

**ソース**

- RR の損失と番号の欄: [packages/webrtc/src/media/receiver/statistics.ts:172](review-diff:packages/webrtc/src/media/receiver/statistics.ts:173)
- 損失率の計算: [packages/webrtc/src/media/receiver/statistics.ts:151](review-diff:packages/webrtc/src/media/receiver/statistics.ts:152)
- 拡張番号での管理: [packages/webrtc/src/media/receiver/receiverTwcc.ts:199](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:199)
- 新しい位置への移動: [packages/webrtc/src/media/receiver/statistics.ts:119](review-diff:packages/webrtc/src/media/receiver/statistics.ts:119)
- 鍵の入れ替わりの検知: 統計と NACK は [packages/webrtc/src/media/rtpReceiver.ts:294](review-diff:packages/webrtc/src/media/rtpReceiver.ts:295)、TWCC は [packages/webrtc/src/media/receiver/receiverTwcc.ts:177](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:177)
- NACK の位置と RTX の扱い: [packages/webrtc/src/media/receiver/nack.ts:213](review-diff:packages/webrtc/src/media/receiver/nack.ts:213)
- 32,768 以上先へ跳んだかの判定: [packages/webrtc/src/media/receiver/statistics.ts:135](review-diff:packages/webrtc/src/media/receiver/statistics.ts:136)
- 追い越された 1 個目を期待数に入れる処理: [packages/webrtc/src/media/receiver/statistics.ts:92](review-diff:packages/webrtc/src/media/receiver/statistics.ts:92)
- 符号付きの累積損失: [packages/rtp/src/rtcp/rr.ts:126](review-diff:packages/rtp/src/rtcp/rr.ts:126)
- SR の octet count: [packages/webrtc/src/media/sender/senderStats.ts:196](review-diff:packages/webrtc/src/media/sender/senderStats.ts:196)
- 送信側の時計: [packages/webrtc/src/utils.ts:73](review-diff:packages/webrtc/src/utils.ts:73)
- feedback を区切る判定: [packages/webrtc/src/media/receiver/receiverTwcc.ts:257](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:257)
- RR の組み立て: [packages/webrtc/src/media/rtpReceiver.ts:1034](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1035)

**確認方法**

- 実際の SRTP で暗号化・復号したパケットから RR を作り、参照モデル、実際に失った数、到着の揺らぎと比べる PBT（鍵の入れ替え、再開、長い欠落を含む）: [packages/webrtc/tests/pbt/receiverReport/receiverReportProperty.test.ts:277](review-diff:packages/webrtc/tests/pbt/receiverReport/receiverReportProperty.test.ts:278)
- 実際の DTLS 再起動の後に、後ろの番号から再開しても損失と jitter が増えない: [packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:69](review-diff:packages/webrtc/tests/transport/dtlsPeerRestart.test.ts:69)
- 再開、追い越し、欠落のどこで RR を送っても、損失率と累積損失が実際に失った数と一致することの PBT。同じ鍵で後ろへ戻ると SRTP が捨て、RR が変わらないことも確かめる: 同じファイルの `a restart neither adds loss to any report nor hides a real one`
- 同じ鍵のまま先へ跳ぶ場合と、後ろへ戻って SRTP に捨てられる場合（実際の `SrtpSession`）: [packages/webrtc/tests/media/statistics.test.ts:223](review-diff:packages/webrtc/tests/media/statistics.test.ts:231)、[packages/webrtc/tests/media/statistics.test.ts:260](review-diff:packages/webrtc/tests/media/statistics.test.ts:324)
- 鍵が変わった後の TWCC が、今の相手から届いた分だけを受信済みにすることの PBT（送信履歴まで通す）: [packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:76](review-diff:packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:87)
- 鍵が変わった後の受信器が、新しく作った受信器と同じ動きをすることの PBT（RTX、RED、パディング、未交渉の payload type、NACK、LSR / DLSR、損失。SSRC と RID の経路、2 つの opt-in の有無を含む）: [packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:256](review-diff:packages/webrtc/tests/pbt/receiverRekey/receiverRekeyProperty.test.ts:272)
- 鍵が変わった後の最初のパケットが未交渉の payload type でも番号がずれないこと（SSRC と RID の経路）: `packages/webrtc/tests/media/unknownPayloadRtp.test.ts` の「SRTP の鍵が変わった後」
- 前進の幅 32,767、32,768、32,769 の境界: `statistics.test.ts`（実際の `SrtpSession`、1 周目と 2 周目）と `nack.test.ts`
- 媒体と RTX が別々の replay window を通るとき、NACK が届いていない番号だけをすべて求めることの PBT: [packages/webrtc/tests/pbt/nackPosition/nackPositionProperty.test.ts:59](review-diff:packages/webrtc/tests/pbt/nackPosition/nackPositionProperty.test.ts:59)
- 遅れた媒体を跳びと誤らない固定の例: [packages/webrtc/tests/media/nack.test.ts:86](review-diff:packages/webrtc/tests/media/nack.test.ts:113)
- DLSR が時刻の補正に影響されないことの PBT: 同じファイルの `DLSR is the time since the last Sender Report`
- RR と SR の報告ブロックを往復させる PBT: [packages/rtp/tests/pbt/receptionReport/receptionReportProperty.test.ts:35](review-diff:packages/rtp/tests/pbt/receptionReport/receptionReportProperty.test.ts:35)
- 70 本の SSRC を 31・31・8 個の RR に分けて送る: [packages/webrtc/tests/media/rtpReceiver.test.ts:104](review-diff:packages/webrtc/tests/media/rtpReceiver.test.ts:109)
- 実際の送信ループで、損失が上限を超えても RR が送られる: [packages/webrtc/tests/media/rtpReceiver.test.ts:71](review-diff:packages/webrtc/tests/media/rtpReceiver.test.ts:76)
- 番号の周回: [packages/webrtc/tests/media/statistics.test.ts:178](review-diff:packages/webrtc/tests/media/statistics.test.ts:178)
- 時計の補正: [packages/webrtc/tests/media/statistics.test.ts:377](review-diff:packages/webrtc/tests/media/statistics.test.ts:460)
- 20 秒の停止: [packages/webrtc/tests/media/receiverTwcc.test.ts:233](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:233)
- 番号の重なり: [packages/webrtc/tests/media/receiverTwcc.test.ts:261](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:261)

テスト用の `wireTwccFeedback` も `ReceiverTWCC` と同じ丸めに変えたので、送信側のテストは実際の受信側と同じ値を使います。[packages/webrtc/tests/media/twccTestUtils.ts:71](review-diff:packages/webrtc/tests/media/twccTestUtils.ts:71)

## 判断理由

- **差の全体を 32 bit に収める**: timestamp の間隔だけを収めると、約 6.6 時間（90 kHz）を超える無送信で jitter が負になります。
- **蓄積値を上限で打ち切らない**: RFC 3550 の計算式どおりの値を保つため、除算に変えるだけにしました。
- **再開で跳んだ番号は損失に数えない**: RFC 3550 A.1 は統計を初期化し、libwebrtc は跳びを損失から除きます。ここでは、それまでの損失と最大番号を保ったまま、跳びだけを除きます。両者と違い、2 個目を待たずに 1 個目で確定します。SRTP の replay 保護が 1,024 以上遅れたパケットを先に捨てるので、統計に届いて「大きく後ろ」に見えるパケットは、先へ跳んだものしかないためです。
- **長い間隔では feedback を分ける**: 打ち切ると誤った時刻が伝わります。分ける方法は libwebrtc と同じです。
- **損失数の上限は RR だけに付ける**: `getStats()` の `packetsLost` には 24 bit の制限がないためです。
- **送信側の復元時刻を基準にする**: 直前の到着からの差を四捨五入するだけでは、誤差が同じ向きに続いたときに積み上がります。

## レビュアーが確認すべき点・リスク

**動作の変化**

- **送信側の帯域推定に渡る値が変わります**（3章）。feedback を送る契機は同じです。1 回分の中で約 8.19 秒を超えて空いたときだけ、feedback が 2 つ以上に分かれます（5章）。
- **RR の `highestSequence` は 65,535 を超えるようになります**（5章）。RFC 3550 の定義どおりの値です。werift の送信側はこの欄を使っていません。
- **受信 SSRC が 32 本以上だと、1 回の報告が複数の datagram になります**（5章）。31 本以下では変わりません。
- **公開している `milliTime()` は、システム時刻の補正に追従しなくなります**（5章）。公開フィールド `RTCRtpReceiver.receiveLastSRTimestamp` も同じ時計の epoch 秒になりました。独自の推定器で `sendingAtMs` を `Date.now()` と比べている場合は、`milliTime()` に替える必要があります。
- **番号は続いたまま timestamp だけが大きく跳ぶと、jitter は大きな正の値になります**（1章）。負にはならず、その後 1/16 ずつ減衰します。
- **`jitter_q4` は 32 bit を超えることがあります**。この値を直接読むコードがあれば影響を受けます。

**ほかの制限**

- **32,767 個以上続く本当の欠落（32,768 以上の前進）は、損失に数えません**（5章）。再開と区別できないためです。最大番号が追いつくのは、SRTP の番号が最初の 1 周にある間だけです。それ以降の大きな前進は SRTP（RFC 3711 の番号推定）が捨てるので、統計には届きません。develop でも同じです。
- **鍵が同じまま 32,768 を超えて先へ跳ぶと、番号が次に一周したところで、その SSRC の受信が鍵の変更まで止まります**。SRTP が最初の 1 周のパケットは通すものの、番号推定の基準を進めないためです（`packages/rtp/src/srtp/context/context.ts` の `commitPacketIndex`）。0〜100 を受信し 101〜39,999 を失う例を実際の `SrtpSession` で再現し、65,535 までは届き、65,536 以降はすべて拒否されました。develop と同じです。SRTP の認証と replay 保護に関わるので、別チケットで扱います。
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

**未確認**: Firefox の E2E と `native:smoke` は実行していません。
