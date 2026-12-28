---
ide:
  viewer: review-document
  version: 1
  title: "RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）"
  dock: right
  baseCommit: "b37da4f700cdf621914b9f702703e626c9fcbc66"
  lineBase:
    ".": "b6a28ccd0cbfe88b17e266aa7d35c3a784cc81c9"
---
# RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）

## 概要

RTP を受信する側の不具合を 2 件直し、処理を 1 件軽くしました。

- **Receiver Report が送れなくなる不具合を修正**（1章、#994）: 長時間の受信などで jitter（到着間隔の揺らぎ）が負になり、報告の作成が `RangeError` で失敗していました。
- **TWCC feedback の到着時刻がずれる不具合を修正**（3章、#997）: 細かい間隔で届くと、相手に伝わる到着時刻の誤差がパケットごとに積み上がっていました。
- **TWCC の件数確認を軽量化**（2章、#993）: 受信のたびに全件を列挙していたのを、カウンタに変えました。動作は同じです。

develop に対するソースの変更は `statistics.ts` と `receiverTwcc.ts` の 2 ファイルだけです。公開 API の追加はありません。#992 と #995 は、同じ目的の別実装が先に develop に入ったため、このブランチではテストだけが差分として残ります（4章）。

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
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:60" tabindex="0"><rect x="10" y="80" width="160" height="44" rx="6"/><text x="20" y="98">① 間隔の差</text><text x="20" y="114">statistics.ts:60</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:64" tabindex="0"><rect x="220" y="20" width="150" height="44" rx="6"/><text x="230" y="38">② 32 bit 化</text><text x="230" y="54">statistics.ts:64</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:66" tabindex="0"><rect x="420" y="80" width="150" height="44" rx="6"/><text x="430" y="98">③ 蓄積</text><text x="430" y="114">statistics.ts:66</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:88" tabindex="0"><rect x="420" y="150" width="150" height="44" rx="6"/><text x="430" y="168">④ 読み出し</text><text x="430" y="184">statistics.ts:88</text></g>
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

① 「到着間隔」と「timestamp の間隔」の差を求めます。両者は同じ単位（tick）なので、揺らぎがなければ 0 です。[packages/webrtc/src/media/receiver/statistics.ts:60](review-diff:packages/webrtc/src/media/receiver/statistics.ts:60)

② その差を `| 0` で符号付き 32 bit に収めます。timestamp が一周した分の 2^32 がここで消えます。[packages/webrtc/src/media/receiver/statistics.ts:64](review-diff:packages/webrtc/src/media/receiver/statistics.ts:64)

③ 差の絶対値を蓄積値 `jitter_q4`（jitter の 16 倍）に加え、1/16 ずつ減衰させます。蓄積値は最大で約 2^35 になるので、`>> 4` ではなく除算を使います。[packages/webrtc/src/media/receiver/statistics.ts:66](review-diff:packages/webrtc/src/media/receiver/statistics.ts:66)

④ 読み出すときも除算します。結果は 0〜2^31 で、RR の欄に必ず収まります。[packages/webrtc/src/media/receiver/statistics.ts:88](review-diff:packages/webrtc/src/media/receiver/statistics.ts:88)

変更前後のコードに同じ入力を与えた実測値です。

| 入力 | 変更前の jitter | 変更後の jitter |
| --- | --- | --- |
| 一周した直後のパケットが 10 ms 早く届く（8 kHz） | **−5、RR は `RangeError`** | 5 |
| 一周した直後のパケットが 10 ms 遅く届く（8 kHz） | 5 | 5 |
| 送信側の時計が止まったまま 2^31 + 1 tick 経過し、timestamp が一周（90 kHz） | **−134217728、RR は `RangeError`** | 134217728 |
| 8 時間の無送信の後、10 ms 早く再開（90 kHz） | 56 | 56 |

最後の行は、変更前から正しかった動作を保っていることの確認です。timestamp の間隔だけを先に 32 bit へ収める方法では、この入力で負になるため採用していません。

**確認方法**

- 一周した直後の早着と遅着: [packages/webrtc/tests/media/statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71)
- 6〜27 時間の無送信: [packages/webrtc/tests/media/statistics.test.ts:98](review-diff:packages/webrtc/tests/media/statistics.test.ts:98)
- 差がちょうど 2^31: [packages/webrtc/tests/media/statistics.test.ts:144](review-diff:packages/webrtc/tests/media/statistics.test.ts:144)
- 桁あふれのない BigInt の計算と毎回照合する PBT（ランダム入力のテスト）: [packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:58](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:58)

**差分の読み順**: [statistics.ts:60](review-diff:packages/webrtc/src/media/receiver/statistics.ts:60) → [statistics.ts:88](review-diff:packages/webrtc/src/media/receiver/statistics.ts:88) → [statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71) → [PBT の参照モデル:27](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:27) → [suites.ts:429](review-diff:packages/webrtc/tests/pbt/suites.ts:429)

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
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165" tabindex="0"><rect x="10" y="56" width="180" height="44" rx="6"/><text x="20" y="74">① 受信を登録</text><text x="20" y="90">receiverTwcc.ts:165</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:168" tabindex="0"><rect x="270" y="56" width="170" height="44" rx="6"/><text x="280" y="74">② 11 件に達した？</text><text x="280" y="90">receiverTwcc.ts:168</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183" tabindex="0"><rect x="520" y="56" width="170" height="44" rx="6"/><text x="530" y="74">③ 送って空にする</text><text x="530" y="90">receiverTwcc.ts:183</text></g>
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

① まだ登録されていない番号のときだけ 1 を足します。同じ番号が重複して届いても増えません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:165](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165)

② カウンタが 10 を超えたら feedback を送ります。変更前はここで `Object.keys(...).length` を計算していました。[packages/webrtc/src/media/receiver/receiverTwcc.ts:168](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:168)

③ 登録を空にするのと同時にカウンタも 0 に戻します。100 ms ごとの定期送信も同じ箇所を通るので、ずれません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:183](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183)

**確認方法**: 重複、番号の折り返し、途中の定期送信をまとめて確かめます。[packages/webrtc/tests/media/receiverTwcc.test.ts:32](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:32)

**差分の読み順**: [receiverTwcc.ts:113](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:113) → [receiverTwcc.ts:165](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165) → [receiverTwcc.ts:183](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183)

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
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271" tabindex="0"><rect x="10" y="70" width="170" height="44" rx="6"/><text x="20" y="88">① 到着時刻</text><text x="20" y="104">receiverTwcc.ts:271</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:273" tabindex="0"><rect x="265" y="70" width="170" height="44" rx="6"/><text x="275" y="88">② delta に丸める</text><text x="275" y="104">receiverTwcc.ts:273</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:276" tabindex="0"><rect x="520" y="70" width="170" height="44" rx="6"/><text x="530" y="88">③ 復元時刻</text><text x="530" y="104">receiverTwcc.ts:276</text></g>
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

① 到着時刻を、feedback の基準時刻（64 ms 単位）からの経過 µs に直します。[packages/webrtc/src/media/receiver/receiverTwcc.ts:271](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271)

② 送信側が復元している時刻との差を delta にします。`parseDelta` は切り捨てるので、先に半 tick（125 µs）を足して四捨五入にします。[packages/webrtc/src/media/receiver/receiverTwcc.ts:273](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:273)

③ 丸めた後の delta を足し、送信側と同じ復元時刻を持ちます。今回の丸め誤差は次の delta で打ち消されます。[packages/webrtc/src/media/receiver/receiverTwcc.ts:276](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:276)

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

- 250 µs 未満の間隔や逆順の到着でも、全パケットの誤差が 125 µs 以内: [packages/webrtc/tests/media/receiverTwcc.test.ts:247](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:247)
- 乱数の到着で、送った feedback を読み戻して受信時刻を照合する PBT: [packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:260](review-diff:packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:260)
- その入力（250 µs 未満から 8.19 秒超の間隔、欠番、並べ替え、重複）: [packages/webrtc/tests/pbt/receiver/generator.ts:105](review-diff:packages/webrtc/tests/pbt/receiver/generator.ts:105)
- 利用者向けの説明: [packages/webrtc/README.md:559](review-diff:packages/webrtc/README.md:559)

**差分の読み順**: [receiverTwcc.ts:18](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:18) → [receiverTwcc.ts:257](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:257) → [receiverTwcc.ts:271](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271) → [receiverTwcc.test.ts:247](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:247)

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

## 判断理由

- **差の全体を 32 bit に収める**: timestamp の間隔だけを収めると、約 6.6 時間（90 kHz）を超える無送信で jitter が負になります。
- **蓄積値を上限で打ち切らない**: RFC 3550 の計算式どおりの値を保つため、除算に変えるだけにしました。
- **送信側の復元時刻を基準にする**: 直前の到着からの差を四捨五入するだけでは、誤差が同じ向きに続いたときに積み上がります。

## レビュアーが確認すべき点・リスク

**動作の変化**

- **送信側の帯域推定に渡る値が変わります**（3章）。変わるのは delta の値だけで、feedback を送る契機や報告する範囲は同じです。
- **timestamp が大きく跳ぶと、jitter は大きな正の値になります**（1章）。負にはならず、その後 1/16 ずつ減衰します。
- **`jitter_q4` は 32 bit を超えることがあります**。この値を直接読むコードがあれば影響を受けます。

**8.19 秒を超える停止の後の delta**（3章）

1 つの delta で表せるのは約 8.19 秒までです。送信待ちの 1 回分の中でそれより長く受信が空くと、打ち切った残りが後続の delta に持ち越されます。最終レビューが挙げた 20 秒の停止の例では、停止後の delta は次のとおりです。

| 版 | 停止後の delta（ms） |
| --- | --- |
| develop | 8191.8, 0, 0 |
| HEAD | 8191.8, 8191.8, 3624.5 |

最終レビューは、この feedback を werift の GCC と lightweight 推定に渡して比べています（800 / 2000 kbps、停止 0〜34 秒）。再開後 20 秒間の推定ビットレートの差は最大 2 kbps で、実害は確認されませんでした。Chrome 送信でも、12 秒の停止を 1 回試して推定帯域の低下はありませんでした（1161 → 1179 kbps）。今回の承認レビューは、合成リンクで develop と HEAD を比べています（1〜60 Mbps、9 秒と 12 秒の停止を含む各 6 条件）。平均推定値の差は GCC で最大約 0.3%、lightweight で最大約 0.4% でした。werift と Chrome 以外の送信側では確認していません。

**テストの弱い点**

- TWCC の送信側の PBT が使うテスト用の `wireTwccFeedback` は、変更前と同じ計算のままです。[packages/webrtc/tests/media/twccTestUtils.ts:60](review-file:packages/webrtc/tests/media/twccTestUtils.ts:60)

**ほかの制限**

- **`extensionInfo` に直接書き込んだ分は、11 件の判定に数えられません**。定期送信では報告されます。通常の受信は `handleTWCC` を通るので影響しません。

**今回変えていない既存の問題**（develop にもあります）

- **累積損失が 2^24−1 を超えると、RR は今も直列化できません**。上限で打ち切っていないためです。最終レビューでは、番号が毎回 32767 跳ぶ入力の 514 個目で `RangeError` を再現しています。通常の通信ではまず起きませんが、「RR が送れない」という症状は 1章の不具合と同じです。[packages/webrtc/src/media/rtpReceiver.ts:987](review-file:packages/webrtc/src/media/rtpReceiver.ts:987)
- RR の `highestSequence` は、sequence number が一周した回数を含みません。[packages/webrtc/src/media/rtpReceiver.ts:988](review-file:packages/webrtc/src/media/rtpReceiver.ts:988)
- 送信待ちの記録は 16 bit の番号で保存します。送信待ちの 11 件以内に約 32,768 番の跳びが 2 回あると番号が重なり、1 件が報告されません。深い探索のシード 697 で見つかり、既定の 300 シードでは出ません。

## 検証結果

この文書の更新ではテストを実行していません。以下はレビューの記録の転記です。

**今回の承認レビュー**（HEAD `b6a28ccd0`、比較対象は develop `b37da4f70`、テストは `--retry=0`）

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

**今回は実行せず、以前の記録があるもの**

この後のコミットにソースの変更はありません。

| 対象 | 実行した HEAD | 結果 |
| --- | --- | --- |
| Chrome 159 の E2E | `3458a7b2b` | 94 件と DTLS 43 件が成功 |
| `packages/rtp` の全テスト | `3458a7b2b` | 2006 件成功 |
| develop との相互接続（`test:interop-develop`） | `b427734a7` | 161 件成功 |

**未確認**: WPT、Firefox の E2E、`sans-io:scriptc`、`native:smoke` の結果は確認していません。

## 別チケットに回せる改善

承認レビューが挙げたもので、このマージには必須ではありません。

1. **RR 全体の PBT を足す**: 今の receiverJitter の PBT は jitter 以外を 0 に固定しているため、累積損失の桁あふれと `highestSequence` の一周回数の漏れを検出できません。
2. **TWCC の送信待ちを拡張番号で管理する**: 16 bit の番号が重なって報告が欠ける問題を防げます。
3. **`wireTwccFeedback` を実装と同じ丸めにする**: delta の計算を共有すれば、送信側のテストが実際の受信側の値を使います。
4. **int16 に収まらない間隔では feedback を分ける**: 長い停止の後も、後続の間隔を正しく伝えられます。
