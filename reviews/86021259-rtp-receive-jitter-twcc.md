---
ide:
  viewer: review-document
  version: 1
  title: "RTP 受信の改善と jitter 折り返し修正（#992〜#995）"
  dock: right
  baseCommit: "dd3bf63d0fd1473639dcd493d950e6ac2db3b177"
  lineBase:
    ".": "8646d8d02d28da4f3f68117b39b03b9e1f34c3b8"
---
# RTP 受信の改善と jitter 折り返し修正（#992〜#995）

## 概要

受信 jitter が負になって Receiver Report を送れなくなる不具合を直し（#994）、TWCC の未報告パケット数をキー列挙せずに数えるようにしました（#993）。#992 と #995 は親チケット（`1567fd23`）が同等の変更を別の実装で取り込んでいたため、親の実装に揃えています。親ブランチと比べた `packages/*/src` の差分は `statistics.ts` と `receiverTwcc.ts` の 2 ファイルだけです。

| # | 内容 | このチケットのソース差分（対 親ブランチ） | 利用者から見た変化 |
| --- | --- | --- | --- |
| ① | #994 jitter の折り返しと大きな差 | あり | jitter が負にならず、RR が送れる |
| ② | #993 TWCC の計数 | あり | 挙動は同じで、受信ごとの列挙がなくなる |
| ③ | #992 / #995 RTP ヘッダーと SRTP 受信 | なし（親の実装を採用） | このチケット単独の変化なし |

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
  <g class="box"><rect x="10" y="50" width="170" height="44" rx="6"/><text x="20" y="68">③ decryptRtp</text><text x="20" y="84">SRTP 受信（親と同じ）</text></g>
  <g class="box"><rect x="230" y="50" width="150" height="44" rx="6"/><text x="240" y="68">RTCRtpReceiver</text><text x="240" y="84">受信パケット処理</text></g>
  <g class="box chg"><rect x="440" y="10" width="190" height="44" rx="6"/><text x="450" y="28">① StreamStatistics</text><text x="450" y="44">RR / getStats の jitter</text></g>
  <g class="box chg"><rect x="440" y="90" width="190" height="44" rx="6"/><text x="450" y="108">② ReceiverTWCC</text><text x="450" y="124">TWCC feedback</text></g>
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

① 到着間隔と RTP timestamp 間隔の差を、先に通常の数値として求めます（RFC 3550 A.8 の順序）。[packages/webrtc/src/media/receiver/statistics.ts:60](review-diff:packages/webrtc/src/media/receiver/statistics.ts:60)

② その差を `| 0` で符号付き 32 bit に丸めてから絶対値を取ります。timestamp の差だけを先に丸めると、2^31 tick を超える無送信（90 kHz で約 6.6 時間）が巻き戻りと解釈されます。[packages/webrtc/src/media/receiver/statistics.ts:64](review-diff:packages/webrtc/src/media/receiver/statistics.ts:64)

③ `|diff|` は 2^31 になり得るので、蓄積値は int32 の範囲を超えます。減衰の計算を `Math.floor(… / 16)` にしました。[packages/webrtc/src/media/receiver/statistics.ts:66](review-diff:packages/webrtc/src/media/receiver/statistics.ts:66)

④ getter も同じ理由で除算にしています。値は 0〜2^31 で、RR の uint32 に収まります。[packages/webrtc/src/media/receiver/statistics.ts:88](review-diff:packages/webrtc/src/media/receiver/statistics.ts:88)

**確認方法**

- 折り返し直後の早着と遅着: [packages/webrtc/tests/media/statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71)
- 6〜27 時間の無送信: [packages/webrtc/tests/media/statistics.test.ts:98](review-diff:packages/webrtc/tests/media/statistics.test.ts:98)
- 差がちょうど 2^31 付近: [packages/webrtc/tests/media/statistics.test.ts:144](review-diff:packages/webrtc/tests/media/statistics.test.ts:144)
- BigInt の参照モデルと照合する PBT: [packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:105](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:105)
- 利用者向けの記載: [changelog.md:94](review-diff:changelog.md:94)

**差分の読み順**: [statistics.ts:58](review-diff:packages/webrtc/src/media/receiver/statistics.ts:58) → [statistics.test.ts:71](review-diff:packages/webrtc/tests/media/statistics.test.ts:71) → [PBT:22](review-diff:packages/webrtc/tests/pbt/receiverJitter/receiverJitterProperty.test.ts:22) → [suites.ts:427](review-diff:packages/webrtc/tests/pbt/suites.ts:427)

## ② TWCC の未報告数をカウンタで持つ（#993）

**結論: 受信ごとの `Object.keys(...).length` を `pendingCount` に置き換えました。報告のしきい値（11 件目）は同じです。**

<svg class="flow" viewBox="0 0 640 190" role="img" aria-label="TWCC 計数の Before / After">
  <defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:164" tabindex="0"><rect x="10" y="60" width="180" height="44" rx="6"/><text x="20" y="78">① handleTWCC</text><text x="20" y="94">receiverTwcc.ts:164</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:167" tabindex="0"><rect x="260" y="60" width="160" height="44" rx="6"/><text x="270" y="78">② 件数 &gt; 10</text><text x="270" y="94">receiverTwcc.ts:167</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:182" tabindex="0"><rect x="480" y="60" width="150" height="44" rx="6"/><text x="490" y="78">③ sendTWCC</text><text x="490" y="94">receiverTwcc.ts:182</text></g>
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

① `extensionInfo[tsn]` が未登録のときだけ数えるので、重複受信では増えません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:164](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:164)

② 判定はカウンタを見るだけです。[packages/webrtc/src/media/receiver/receiverTwcc.ts:167](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:167)

③ `extensionInfo` を空にする箇所でカウンタも 0 に戻します。100 ms 周期の送信もこの経路を通ります。[packages/webrtc/src/media/receiver/receiverTwcc.ts:182](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:182)

**確認方法**: 重複、番号の折り返し、途中の周期送信をまとめて確かめます。[packages/webrtc/tests/media/receiverTwcc.test.ts:32](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:32)

**差分の読み順**: [receiverTwcc.ts:112](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:112) → [receiverTwcc.ts:164](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:164) → [receiverTwcc.ts:182](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:182)

## ③ RtpHeader の既定構築と SRTP 受信（#992 / #995）

**結論: どちらも親ブランチの実装を採用しました。このチケットで追加したのはテストと生成ドキュメントの更新です。**

- `new RtpHeader()` は props がなければ早期 return します。[packages/rtp/src/rtp/rtp.ts:142](review-file:packages/rtp/src/rtp/rtp.ts:142)
- `decryptPacket` は `openRtp` が解析したヘッダーを再利用します。ヘッダー拡張は専用の Buffer に複製するので、返すパケットは受信データグラムを参照しません。[packages/rtp/src/srtp/srtp.ts:53](review-file:packages/rtp/src/srtp/srtp.ts:53)
- `decryptRtp` はこれを呼び、認証失敗だけを破棄します。[packages/webrtc/src/transport/dtls-srtp.ts:152](review-file:packages/webrtc/src/transport/dtls-srtp.ts:152)

**確認方法**

- 既定値の一致: [packages/rtp/tests/rtp/packetSansIo.test.ts:28](review-diff:packages/rtp/tests/rtp/packetSansIo.test.ts:28)
- 所有権、パディング除去、再送の破棄（2 プロファイル）: [packages/webrtc/tests/transport/dtls.test.ts:45](review-diff:packages/webrtc/tests/transport/dtls.test.ts:45)
- 親で更新が漏れていた生成ドキュメント: [doc/classes/SrtpSession.md:103](review-diff:doc/classes/SrtpSession.md:103)

## 具体例の通し追跡

8 kHz で 20 ms ごとに送り、2 個目で timestamp が一周するストリームです。2 個目は 10 ms 早く届きます。③ で復号されたパケットは、受信処理を経て ① と ② に渡ります。

| 受信 | timestamp | 到着時刻 | 変更前の jitter | 変更後の jitter_q4 / jitter |
| --- | --- | --- | --- | --- |
| 1 個目 | 2^32 − 160 | 0 s | 0 | 0 / 0 |
| 2 個目 | 0 | 0.01 s | **負（−5）** | 80 / 5 |
| 3 個目 | 160 | 0.03 s | 蓄積が約 2^32 のまま | 75 / 4 |

変更前の 2 個目では差が 2^32 − 80 になり、`>> 4` で −5 になります。この値は RR の直列化で `RangeError` になります（変更前の値は計算式から求めたものです）。② は TWCC の番号ごとに件数を 1 増やし、11 件目で feedback を送ります。

## 判断理由

- **丸める位置**: timestamp の差だけを丸める案（#994 の当初の形）は、長い無送信で jitter が負になるため採用していません。
- **蓄積値の扱い**: 値を int32 の上限で打ち切る方法ではなく、除算にして RFC の式のまま保持しています。
- **SRTP 受信**: 復号後のパケットを組み直して拡張を付け替える #995 の実装は、親の `openRtp` 版と競合したため置き換えました。拡張の複製は、保持されたパケットがデータグラム全体をメモリに残さないための親の判断です。

## レビュアーが確認すべき点・リスク

- **チケット説明との食い違い**: チケット本文の「約 53,000 パケットで新旧一致」は、当初の #992 / #995 の実装に対する確認と読めます。現在の SRTP 受信は親の実装なので、PR 本文にそのまま使う場合は書き直しが必要です。
- **大きな timestamp の跳び**: jitter は負にはなりませんが、非常に大きな値を報告し、その後 1/16 ずつ減衰します。
- **`jitter_q4` の範囲**: int32 を超える値を取り得ます。このフィールドを直接読むコードがあれば影響を受けます。
- **`extensionInfo` の直接書き換え**: `pendingCount` は `handleTWCC` 経由の登録だけを数えます。直接代入したエントリは 100 ms 周期の送信には含まれますが、11 件のしきい値には数えられません。
- **公開 API**: 追加した `pendingCount` は private です。
- `docs/design/sans-io-followup-plan.md` の差分はファイル件数の更新です。[docs/design/sans-io-followup-plan.md:71](review-diff:docs/design/sans-io-followup-plan.md:71)

## 検証結果

この文書の作成時に、HEAD `8646d8d02` で実行したものは次のとおりです。

| 対象 | 結果 |
| --- | --- |
| webrtc: `statistics` / `receiverTwcc` / `transport/dtls` / `pbt/receiverJitter` | 4 ファイル 164 件成功 |
| rtp: `packetSansIo` / `decryptPacket` | 2 ファイル 11 件成功 |

レビュー修正チャットの記録にある結果は次のとおりです（最後の修正をコミットする前の状態で実行。今回は再実行していません）。

| 対象 | 結果 |
| --- | --- |
| `type`、`sans-io:check` | 成功 |
| jitter の PBT 深い探索（5000 シード × 200 パケット） | 失敗 0 |
| `packages/rtp` のテスト | 2006 件成功 |
| `packages/webrtc` のテスト | 7938 件成功、218 件スキップ、1 件失敗 |
| 生成ドキュメントとソースの一致 | 一致 |

失敗の 1 件は `wptJsTest.test.ts` で、`third_party/wpt` サブモジュールが未初期化のためファイルがないと記録されています。E2E、WPT、interop は実行していません。`native:check` はそれ以前のコミット `a091bd2a3` で成功と記録されていて、最後の修正後の結果はありません。
