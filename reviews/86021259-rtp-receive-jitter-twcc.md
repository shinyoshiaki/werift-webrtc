---
ide:
  viewer: review-document
  version: 1
  title: "RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）"
  dock: right
  baseCommit: "dd3bf63d0fd1473639dcd493d950e6ac2db3b177"
  lineBase:
    ".": "b427734a79302d8b360b91bca972823dc62332c5"
---
# RTP 受信の改善と jitter 折り返し修正（#992〜#995、#997）

## 概要

受信 jitter が負になって Receiver Report を送れなくなる不具合を直し（#994）、TWCC feedback の受信時刻に丸め誤差が累積しないようにし（#997）、TWCC の未報告パケット数をキー列挙せずに数えるようにしました（#993）。#992 と #995 は同等の実装が develop に入っているため、このチケットに残る差分はテストだけです。develop と比べたソースの変更は `statistics.ts` と `receiverTwcc.ts` の 2 ファイルで、公開 API の追加はありません。

| 章 | 内容 | ソース差分（対 develop） | 利用者から見た変化 |
| --- | --- | --- | --- |
| ① | #994 jitter の折り返しと大きな差 | あり | jitter が負にならず、RR が送れる |
| ② | #993 TWCC の計数 | あり | 挙動は同じで、受信ごとの列挙がなくなる |
| ③ | #997 TWCC の受信時刻の丸め | あり | feedback の delta が変わり、復元時刻の誤差が累積しない |
| ④ | #992 / #995 RTP ヘッダーと SRTP 受信 | なし（テストのみ） | このチケット単独の変化なし |

#997 はチケット本文に記載がありませんが、ブランチに含まれています。

## 全体マップ

<style>
.map text,.flow text{font:12px var(--review-mono);fill:currentColor}
.map .box rect,.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same,.flow .same{stroke:var(--review-muted);fill:none}
.map .chg rect{stroke:var(--review-success);stroke-width:2}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 640 150" role="img" aria-label="受信経路と変更箇所">
  <defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box"><rect x="10" y="50" width="170" height="44" rx="6"/><text x="20" y="68">④ decryptRtp</text><text x="20" y="84">SRTP 受信</text></g>
  <g class="box"><rect x="230" y="50" width="150" height="44" rx="6"/><text x="240" y="68">RTCRtpReceiver</text><text x="240" y="84">受信パケット処理</text></g>
  <g class="box chg"><rect x="440" y="10" width="190" height="44" rx="6"/><text x="450" y="28">① StreamStatistics</text><text x="450" y="44">RR / getStats の jitter</text></g>
  <g class="box chg"><rect x="440" y="90" width="190" height="44" rx="6"/><text x="450" y="108">②③ ReceiverTWCC</text><text x="450" y="124">TWCC feedback</text></g>
  <line class="same" x1="180" y1="72" x2="230" y2="72" marker-end="url(#m0)"/>
  <path class="same" d="M380 62L440 34" marker-end="url(#m0)"/>
  <path class="same" d="M380 82L440 110" marker-end="url(#m0)"/>
</svg>

## ① jitter を 32 bit で正しく扱う（#994）

**結論: transit 差を 32 bit に丸め、蓄積値は符号付きシフトを使わずに割ります。**

<svg class="flow" viewBox="0 0 660 200" role="img" aria-label="jitter 計算の Before / After">
  <defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:60" tabindex="0"><rect x="10" y="70" width="150" height="44" rx="6"/><text x="20" y="88">① transitDelta</text><text x="20" y="104">statistics.ts:60</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:64" tabindex="0"><rect x="200" y="20" width="130" height="44" rx="6"/><text x="210" y="38">② | 0</text><text x="210" y="54">statistics.ts:64</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:66" tabindex="0"><rect x="360" y="70" width="140" height="44" rx="6"/><text x="370" y="88">③ jitter_q4</text><text x="370" y="104">statistics.ts:66</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/statistics.ts:88" tabindex="0"><rect x="530" y="70" width="120" height="44" rx="6"/><text x="540" y="88">④ jitter</text><text x="540" y="104">statistics.ts:88</text></g>
  <path class="removed" d="M160 108H360" marker-end="url(#m1)"/>
  <text x="180" y="130">丸めず abs（折り返しで約 2^32）</text>
  <path class="added" d="M110 70L200 42" marker-end="url(#m1)"/>
  <path class="added" d="M330 42L390 70" marker-end="url(#m1)"/>
  <path class="removed" d="M500 108H530" marker-end="url(#m1)"/>
  <path class="added" d="M500 80H530" marker-end="url(#m1)"/>
  <text x="400" y="150">&gt;&gt; 4 → floor(/16)</text>
  <line class="same" x1="10" y1="180" x2="34" y2="180"/><text x="40" y="184">変わらない</text>
  <line class="removed" x1="140" y1="180" x2="164" y2="180"/><text x="170" y="184">消えた経路</text>
  <line class="added" x1="270" y1="180" x2="294" y2="180"/><text x="300" y="184">足した経路</text>
</svg>

① 到着間隔と RTP timestamp 間隔の差を、先に通常の数値として求めます（RFC 3550 A.8）。[packages/webrtc/src/media/receiver/statistics.ts:60](review-diff:packages/webrtc/src/media/receiver/statistics.ts:60)

② その差を `| 0` で符号付き 32 bit に丸めてから絶対値を取ります。timestamp の差だけを先に丸めると、2^31 tick を超える無送信（90 kHz で約 6.6 時間）が巻き戻りと解釈されます。[packages/webrtc/src/media/receiver/statistics.ts:64](review-diff:packages/webrtc/src/media/receiver/statistics.ts:64)

③ `|diff|` は 2^31 になり得るので、蓄積値は int32 の範囲を超えます。減衰の計算を `Math.floor(… / 16)` にしました。[packages/webrtc/src/media/receiver/statistics.ts:66](review-diff:packages/webrtc/src/media/receiver/statistics.ts:66)

④ getter も同じ理由で除算にしています。値は 0〜2^31 で、RR の uint32 に収まります。[packages/webrtc/src/media/receiver/statistics.ts:88](review-diff:packages/webrtc/src/media/receiver/statistics.ts:88)

**確認方法**

- 折り返し直後の早着と遅着: [packages/webrtc/tests/media/statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71)
- 6〜27 時間の無送信: [packages/webrtc/tests/media/statistics.test.ts:98](review-diff:packages/webrtc/tests/media/statistics.test.ts:98)
- 差がちょうど 2^31 を超える付近: [packages/webrtc/tests/media/statistics.test.ts:144](review-diff:packages/webrtc/tests/media/statistics.test.ts:144)
- BigInt の参照モデルと照合する PBT: [packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:107](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:107)
- 利用者向けの記載: [changelog.md:94](review-diff:changelog.md:94)

**差分の読み順**: [statistics.ts:58](review-diff:packages/webrtc/src/media/receiver/statistics.ts:58) → [statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71) → [参照モデル:30](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:30) → [suites.ts:427](review-diff:packages/webrtc/tests/pbt/suites.ts:427)

## ② TWCC の未報告数をカウンタで持つ（#993）

**結論: 受信ごとの `Object.keys(...).length` を `pendingCount` に置き換えました。報告のしきい値（11 件目）は同じです。**

<svg class="flow" viewBox="0 0 640 190" role="img" aria-label="TWCC 計数の Before / After">
  <defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165" tabindex="0"><rect x="10" y="60" width="180" height="44" rx="6"/><text x="20" y="78">① handleTWCC</text><text x="20" y="94">receiverTwcc.ts:165</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:168" tabindex="0"><rect x="260" y="60" width="160" height="44" rx="6"/><text x="270" y="78">② 件数 &gt; 10</text><text x="270" y="94">receiverTwcc.ts:168</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183" tabindex="0"><rect x="480" y="60" width="150" height="44" rx="6"/><text x="490" y="78">③ sendTWCC</text><text x="490" y="94">receiverTwcc.ts:183</text></g>
  <path class="removed" d="M100 60V30H340V60" marker-end="url(#m2)"/>
  <text x="140" y="22">Object.keys で全件列挙</text>
  <path class="added" d="M190 82H260" marker-end="url(#m2)"/>
  <text x="195" y="124">新しい番号だけ +1</text>
  <line class="same" x1="420" y1="82" x2="480" y2="82" marker-end="url(#m2)"/>
  <path class="added" d="M555 104V140H340V104" marker-end="url(#m2)"/>
  <text x="400" y="156">0 に戻す</text>
  <line class="same" x1="10" y1="175" x2="34" y2="175"/><text x="40" y="179">変わらない</text>
  <line class="removed" x1="140" y1="175" x2="164" y2="175"/><text x="170" y="179">消えた経路</text>
  <line class="added" x1="270" y1="175" x2="294" y2="175"/><text x="300" y="179">足した経路</text>
</svg>

① `extensionInfo[tsn]` が未登録のときだけ数えるので、重複受信では増えません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:165](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165)

② 判定はカウンタを見るだけです。[packages/webrtc/src/media/receiver/receiverTwcc.ts:168](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:168)

③ `extensionInfo` を空にする箇所でカウンタも 0 に戻します。100 ms 周期の送信もこの経路を通ります。[packages/webrtc/src/media/receiver/receiverTwcc.ts:183](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183)

**確認方法**: 重複、番号の折り返し、途中の周期送信をまとめて確かめます。[packages/webrtc/tests/media/receiverTwcc.test.ts:32](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:32)

**差分の読み順**: [receiverTwcc.ts:113](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:113) → [receiverTwcc.ts:165](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:165) → [receiverTwcc.ts:183](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:183)

## ③ TWCC の受信時刻を復元時刻から測る（#997）

**結論: 各 delta を「直前の実受信時刻」ではなく「相手がそれまでの delta から復元する時刻」との差にし、最も近い tick に丸めます。**

<svg class="flow" viewBox="0 0 660 210" role="img" aria-label="TWCC delta 計算の Before / After">
  <defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271" tabindex="0"><rect x="10" y="70" width="160" height="44" rx="6"/><text x="20" y="88">① arrivalUs</text><text x="20" y="104">receiverTwcc.ts:271</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:273" tabindex="0"><rect x="250" y="70" width="170" height="44" rx="6"/><text x="260" y="88">② RecvDelta</text><text x="260" y="104">receiverTwcc.ts:273</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:276" tabindex="0"><rect x="490" y="70" width="160" height="44" rx="6"/><text x="500" y="88">③ reconstructedUs</text><text x="500" y="104">receiverTwcc.ts:276</text></g>
  <path class="removed" d="M90 70V34H335V70" marker-end="url(#m3)"/>
  <text x="110" y="26">直前の実時刻との差を切り捨て</text>
  <path class="added" d="M170 92H250" marker-end="url(#m3)"/>
  <line class="same" x1="420" y1="92" x2="490" y2="92" marker-end="url(#m3)"/>
  <path class="added" d="M570 114V150H335V114" marker-end="url(#m3)"/>
  <text x="340" y="170">次の delta の基準（+125 µs で丸め）</text>
  <line class="same" x1="10" y1="195" x2="34" y2="195"/><text x="40" y="199">変わらない</text>
  <line class="removed" x1="140" y1="195" x2="164" y2="195"/><text x="170" y="199">消えた経路</text>
  <line class="added" x1="270" y1="195" x2="294" y2="195"/><text x="300" y="199">足した経路</text>
</svg>

① 受信時刻を、64 ms 単位の `referenceTime` からの経過 µs にします。[packages/webrtc/src/media/receiver/receiverTwcc.ts:271](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271)

② `parseDelta` は 250 µs 単位に切り捨てるので、半 tick（125 µs）を足して四捨五入にします。[packages/webrtc/src/media/receiver/receiverTwcc.ts:273](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:273)

③ 丸めた後の値を積み上げて次の基準にします。丸め誤差は次の delta で打ち消されます。[packages/webrtc/src/media/receiver/receiverTwcc.ts:276](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:276)

到着が `referenceTime` から 0、249、498、747 µs の場合、相手が復元する時刻は次のようになります。

| 実際の到着 (µs) | 0 | 249 | 498 | 747 |
| --- | --- | --- | --- | --- |
| 変更前の復元 | 0 | 0 | 0 | 0 |
| 変更後の復元 | 0 | 250 | 500 | 750 |

**確認方法**

- 250 µs 未満の間隔と逆順到着で、全パケットの誤差が 125 µs 以内: [packages/webrtc/tests/media/receiverTwcc.test.ts:247](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:247)
- 利用者向けの記載: [changelog.md:95](review-diff:changelog.md:95)、[packages/webrtc/README.md:559](review-diff:packages/webrtc/README.md:559)

**差分の読み順**: [receiverTwcc.ts:18](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:18) → [receiverTwcc.ts:257](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:257) → [receiverTwcc.ts:271](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271) → [receiverTwcc.test.ts:247](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:247)

## ④ RtpHeader の既定構築と SRTP 受信（#992 / #995）

**結論: 実装は develop にあるものを使い、このチケットで残る差分はテストです。**

- `new RtpHeader()` は props がなければ早期 return します。[packages/rtp/src/rtp/rtp.ts:143](review-file:packages/rtp/src/rtp/rtp.ts:143)
- `decryptPacket` は `openRtp` が解析したヘッダーを再利用します。ヘッダー拡張は専用の Buffer に複製するので、返すパケットは受信データグラムを参照しません。[packages/rtp/src/srtp/srtp.ts:53](review-file:packages/rtp/src/srtp/srtp.ts:53)
- `decryptRtp` はこれを呼び、認証失敗だけを破棄します。[packages/webrtc/src/transport/dtls-srtp.ts:152](review-file:packages/webrtc/src/transport/dtls-srtp.ts:152)

**確認方法**

- 既定値の一致: [packages/rtp/tests/rtp/packetSansIo.test.ts:28](review-diff:packages/rtp/tests/rtp/packetSansIo.test.ts:28)
- 所有権、パディング除去、再送の破棄（2 プロファイル）: [packages/webrtc/tests/transport/dtls.test.ts:41](review-diff:packages/webrtc/tests/transport/dtls.test.ts:41)

## 具体例の通し追跡

8 kHz で 20 ms ごとに送り、2 個目で timestamp が一周するストリームです。2 個目は 10 ms 早く届きます。④ で復号されたパケットは、受信処理を経て ① と ②③ に渡ります。

| 受信 | timestamp | 到着時刻 | 変更前の jitter | 変更後の jitter_q4 / jitter |
| --- | --- | --- | --- | --- |
| 1 個目 | 2^32 − 160 | 0 s | 0 | 0 / 0 |
| 2 個目 | 0 | 0.01 s | **負（−5）** | 80 / 5 |
| 3 個目 | 160 | 0.03 s | 蓄積が約 2^32 のまま | 75 / 4 |

変更前の 2 個目では差が 2^32 − 80 になり、`>> 4` で −5 になります。この値は RR の直列化で `RangeError` になります（変更前の値は計算式から求めたものです）。TWCC 側では、② が番号ごとに件数を数えて 11 件目で feedback を送り、③ がその中の delta を計算します。

## 判断理由

- **jitter を丸める位置**: timestamp の差だけを丸めると長い無送信で jitter が負になるため、transit 差全体を丸めています。
- **蓄積値の扱い**: int32 の上限で打ち切らず、除算にして RFC の式のまま保持しています。
- **delta の基準**: delta を個別に四捨五入するだけでは誤差が積み上がり得るため、相手が復元する時刻を基準にしています。
- **SRTP 受信**: 拡張の複製は、保持されたパケットがデータグラム全体をメモリに残さないための develop 側の判断です。

## レビュアーが確認すべき点・リスク

- **送信側の帯域推定への入力が変わる**: ③ により feedback の delta の値が変わります。報告の契機、区間、開始番号を変える変更ではありません。
- **大きすぎる delta**: int16 の範囲外は従来どおり打ち切ります。変更後は、打ち切った分が次の delta に持ち越されます（コードから読み取った挙動で、専用のテストはありません）。
- **大きな timestamp の跳び**: jitter は負にはなりませんが、非常に大きな値を報告し、その後 1/16 ずつ減衰します。
- **`jitter_q4` の範囲**: int32 を超える値を取り得ます。直接読むコードがあれば影響を受けます。
- **`extensionInfo` の直接書き換え**: `pendingCount` は `handleTWCC` 経由の登録だけを数えます。直接代入したエントリは 100 ms 周期の送信には含まれますが、11 件のしきい値には数えられません。
- **PR 本文の扱い**: チケット本文は現状と合いません。#997 の記載がなく、#992 / #995 の説明は実装が develop に入る前の状態のままです。PR 本文に使う場合は更新が必要です。
- **#997 の丸めを守るテストは 1 件**: 固定の 15 到着を使うテストだけです。PBT のうち `receiverProperty` は受信時刻を検証しません。`twccProperty` が使うテスト用の `wireTwccFeedback` は、変更前と同じ「直前の実時刻との差を切り捨てる」計算です。[packages/webrtc/tests/media/twccTestUtils.ts:60](review-file:packages/webrtc/tests/media/twccTestUtils.ts:60)
- **最終レビューで残った軽微な指摘**: `receiverJitter` が `suites.ts` 冒頭の一覧と `AGENTS.md` の `--suite` 例にないこと、入力生成が `generator.ts` に分かれていないこと、`timestamp wrap` の計数が折り返しでない後退も含むことです。
- **既存の問題（この差分では未変更）**: RR の `highestSequence` は `stream.max_seq` だけで、sequence number の周回数を含みません。[packages/webrtc/src/media/rtpReceiver.ts:988](review-file:packages/webrtc/src/media/rtpReceiver.ts:988)

## 検証結果

最終レビュー（承認）が HEAD `b427734a7`、Node 24.24 で実行した記録です。この文書の更新時には再実行していません。`458978a74` からの変更はこの解説文書だけで、ソースとテストは同じです。

| 対象 | 結果 |
| --- | --- |
| `type`、`sans-io:check`、`doc:check`、`test:sim` | 成功 |
| `packages/webrtc` のテスト（4 回に分割、`--retry=0`） | 7945 件成功、218 件スキップ、1 件失敗 |
| `packages/rtp` の全テスト | 2006 件成功 |
| `pbt:deep`（receiverJitter, twcc, receiver, bwe, sender, simulcastRtx, retransmissionHistory） | 6300 件成功、失敗 0 |
| jitter PBT の追加探索（別の 3000 シード × 200 パケット） | 失敗 0 |
| develop との相互接続（`test:interop-develop`） | 161 件成功 |
| 新しい statistics / receiverTwcc / jitter PBT のテストを develop の 2 ソースで実行 | 125 件中 102 件失敗（回帰を検出できる） |
| TWCC の到着 8 万件（報告 7619 回）を develop と新実装で比較 | 契機・開始番号・件数・カーソルは一致。復元時刻の最大誤差は 2463 µs から 125 µs |

失敗の 1 件は `wptJsTest.test.ts` で、`third_party/wpt` サブモジュールが未初期化でファイルがないためです。

次は確認していません。ブラウザ E2E、WPT、`sans-io:scriptc`、`native:smoke`、CI の結果、実ブラウザを相手にした帯域推定への影響です。
