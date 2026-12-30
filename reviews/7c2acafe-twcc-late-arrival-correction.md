---
ide:
  viewer: review-document
  version: 1
  title: "TWCC: 遅着 packet の未受信報告を訂正する (#1001)"
  dock: right
  baseCommit: "8afecb6aa615361edbe3bf6b955df8eb27eb2d94"
  lineBase:
    ".": "278290aaa0b671a023e9be703f8efc89f0fe93b2"
    "changelog.md": "working@278290aaa0b671a023e9be703f8efc89f0fe93b2"
    "packages/webrtc/README.md": "working@278290aaa0b671a023e9be703f8efc89f0fe93b2"
    "packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts": "working@278290aaa0b671a023e9be703f8efc89f0fe93b2"
---
# TWCC: 遅れて届いた packet の「未受信」報告を訂正する (#1001)

## 概要

受信側の TWCC feedback で「未受信」と報告した packet が後から届いた場合に、「受信」として **1 回だけ** 報告し直すようにしました。これまでは遅着を捨てていたため、2 つの feedback にまたがる並べ替えが、送信側の帯域推定には損失に見えていました。訂正の対象は直近 256 個の報告済み transport sequence number で、次の通常の報告位置は変わりません。

この差分は n0rt0nthec4t さんの #1001 を、#1012 の受信側 TWCC 変更が入った現在の `develop` に合わせたものです。

## 全体マップ

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 430" role="img" aria-label="遅着 packet の処理の変更前後">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="200" y="10" width="220" height="44" rx="6"/><text x="212" y="28">① handleTWCC</text><text x="212" y="44">到着を記録</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239" tabindex="0"><rect x="200" y="90" width="220" height="44" rx="6"/><text x="212" y="108">② sendTWCC の選別</text><text x="212" y="124">receiverTwcc.ts:239</text></g>
<g class="box"><rect x="470" y="90" width="150" height="44" rx="6"/><text x="482" y="108">破棄</text><text x="482" y="124">重複・対象外</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:251" tabindex="0"><rect x="200" y="180" width="220" height="44" rx="6"/><text x="212" y="198">③ 区間の分割</text><text x="212" y="214">receiverTwcc.ts:251</text></g>
<g class="box"><rect x="200" y="260" width="220" height="44" rx="6"/><text x="212" y="278">④ sendFeedbackWindow</text><text x="212" y="294">RTCP を送信</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:299" tabindex="0"><rect x="10" y="260" width="150" height="44" rx="6"/><text x="22" y="278">⑤ rememberMissing</text><text x="22" y="294">:299</text></g>
<g class="box"><rect x="200" y="340" width="220" height="44" rx="6"/><text x="212" y="358">⑥ 送信側の履歴照合</text><text x="212" y="374">訂正に印を付ける</text></g>
<path class="same" d="M310 54V90" marker-end="url(#arrow)"/>
<path class="removed" d="M420 104H470" marker-end="url(#arrow)"/>
<path class="same" d="M420 122H470" marker-end="url(#arrow)"/>
<path class="same" d="M310 134V180" marker-end="url(#arrow)"/>
<path class="added" d="M270 134V180" marker-end="url(#arrow)"/>
<text x="120" y="160">訂正対象の遅着</text>
<path class="same" d="M310 224V260" marker-end="url(#arrow)"/>
<path class="added" d="M200 282H160" marker-end="url(#arrow)"/>
<path class="added" d="M85 260V112H200" marker-end="url(#arrow)"/>
<text x="10" y="84">未受信の番号を参照</text>
<path class="same" d="M310 304V340" marker-end="url(#arrow)"/>
<g transform="translate(10 405)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="120" y1="10" x2="144" y2="10"/><text x="150" y="14">消えた経路</text><line class="added" x1="240" y1="10" x2="264" y2="10"/><text x="270" y="14">足した経路</text></g>
</svg>

赤の点線は「cursor より後ろの番号はすべて破棄する」という以前の経路です。

## 主要変更

### 1. 遅着の訂正（`receiverTwcc.ts`）

**結論:** 未受信と報告した番号を `reportedMissing` に覚え、その番号の遅着だけを通します。

- **② 選別:** cursor（`nextReportTsn`）より後ろの packet は、`reportedMissing.delete(ext)` が成功した場合だけ残します。削除と判定が同じ操作なので、訂正は 1 番号につき 1 回です。[packages/webrtc/src/media/receiver/receiverTwcc.ts:239](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239)
- **③ 分割:** 訂正は番号が連続する区間ごとに 1 つの feedback にします。間の番号まで含めると、受信済みと報告した packet が未受信に戻るためです。受信時刻の差が int16 delta に収まらない場合（約 8.19 秒超）の分割は、#1012 の仕組みをそのまま使います。[packages/webrtc/src/media/receiver/receiverTwcc.ts:251](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:251)
- **cursor の維持:** 訂正を送ったあとは `continue` し、cursor も欠番の記録も更新しません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:289](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:289)
- **⑤ 記録:** 通常の feedback を送るたびに、直近 256 番号より古い欠番を捨て、今回の欠番を追加します。[packages/webrtc/src/media/receiver/receiverTwcc.ts:299](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:299)

### 2. 欠番の記録を捨てる条件

**結論:** 番号の意味が変わる場面では、記録も消します。

- SRTP の鍵が入れ替わった場合。消さないと、旧鍵で欠けた番号を新しい相手に訂正として送る可能性があります。[packages/webrtc/src/media/receiver/receiverTwcc.ts:196](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:196)
- `nextReportTsn` を外から代入した場合。[packages/webrtc/src/media/receiver/receiverTwcc.ts:157](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:157)

### 3. 送信側は遅着を「経路の悪化」と扱わない

**結論:** 訂正の到着が遅いのは並べ替えのためなので、レート・probe・遅延の測定から外します。

- **訂正の識別:** `TwccFeedbackAdapter` が、報告済みの番号より後ろの packet に `late`、訂正に `correction` を付けます。未受信の報告が失われた場合は、`fbPktCount` の欠落と、次の feedback が番号を飛ばしたことから、直前の feedback が訂正だったと判定します。`fbPktCount` の欠落がなければ訂正とはみなさないので、境界の損失を報告しない受信側（werift 0.26.0 以前など）の feedback は通常のものとして扱います。そのような受信側と分かった後は、feedback が失われても番号の飛びを訂正とみなしません。
- **`lightweight`:** 順番どおりに報告された packet だけを計測します。訂正を加えると、計測済みの区間へ送信時間だけが伸び、`availableBitrate` が実レートの約 0.3 倍まで下がることがありました。報告が欠けた packet は、送信側が記録した大きさと送信時刻を使い、報告された分の受信割合で数えます。欠落の後は、報告されたバースト（間隔が 5ms を超えるまでの送信。映像の 1 フレームなど）の終わりから別のバーストの終わりまでか、途切れない送信の 100ms ごとの単位だけを数え、100ms 以上になってから公開します。フレームの終わりの報告が欠けたら、次のフレームと合わせて 1 単位にします。途切れない送信は、直前 500ms にバーストの開始があれば、長いフレームの一部かもしれないため 200ms 分たまるまで待ちます。報告が 2 割に満たなければ公開しません。500ms を超える送信の停止は数えません。3 秒で公開できなければ計測をやり直して輻輳の判定に数え（欠落がなければ従来どおり 1 秒）、その計測に新しい欠落がなかったときだけ、全 packet を数える通常の計測に戻ります。以前の差分は、時間切れの後に通常の計測へ戻り、大きなフレームの途中までを数えて、実レートの 0.5 倍未満を公開し続けることがありました。
- **GCC:** 訂正は損失と受信済みレートにだけ使い、probe・遅延検出・RTT には使いません。以前は、開始直後の probe packet が 1 個遅れるだけで推奨ビットレートが 1/4〜1/2 になることがありました。訂正かどうか未確定の feedback は、次の feedback まで probe・遅延検出・RTT を保留します。保留した分から分かった underuse からの回復は、遅延の推定を更新する feedback まで残します。受信時刻のない（自分の packet が全損失の）feedback では、probe の結果を使わずに次へ残します。
- **`fbPktCount` の数え直し:** 報告が続いたまま番号だけが戻った場合は、受信側の数え直しとみなし、欠落や順序外として扱いません。

### 4. テストと文書

- 単体テストは、以前の「遅着は再報告しない」を訂正ありの期待値に書き換え、周回、窓の境界、鍵の入れ替え、時刻差による分割を追加しています。[packages/webrtc/tests/media/receiverTwcc.test.ts:57](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:57)
- PBT は、訂正が「未受信と報告済み」「窓の中」の番号だけであることと、各 packet の最終状態が実際の到着と一致することを検査します。[packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:303](review-diff:packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:303)
- 利用者向けの説明: [changelog.md:18](review-diff:changelog.md:18)、[packages/webrtc/README.md:713](review-diff:packages/webrtc/README.md:713)、[packages/webrtc/src/media/sender/estimators/gcc/constants.ts:443](review-diff:packages/webrtc/src/media/sender/estimators/gcc/constants.ts:443)。`doc/` は再生成されたものです。

**差分の読み順:** ② → cursor の維持 → ③ → ⑤ → 破棄条件 → テスト

## 具体例の追跡

101 番が遅れ、最初の feedback の後に 103 番と一緒に処理される場合です。

| 段階 | 変更前 | 変更後 |
|---|---|---|
| 1 回目の送信（100, 102 が到着） | 100 ✓ / 101 ✗ / 102 ✓ | 同じ。`reportedMissing = {101}`、cursor = 103 |
| 101 と 103 が到着 | 101 は破棄 | 101 は訂正対象として残り、記録から削除 |
| 2 回目の送信 | `[103 ✓]` | `[101 ✓]` と `[103 ✓]` の **2 通** |
| 101 がもう一度到着 | 破棄 | 破棄 |
| 送信側から見た 101 | 損失のまま | 後から受信になる |

⑥ の `TwccFeedbackAdapter` は未受信と報告された packet を履歴に残すので、後の「受信」報告と照合できます（[packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:289](review-file:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:289)）。

## 判断理由

- **欠番だけを訂正する方式:** libwebrtc の `RemoteEstimatorProxy` は、並べ替えられた packet の位置から範囲全体を再送します。werift は訂正分だけを別の feedback で送ります。この違いは `GCC_KNOWN_DIFFERENCES` に記載されています。
- **窓を 256 番号に限定:** 記録する量を抑えます。窓より古い遅着は、これまでどおり損失のままです。
- **訂正で cursor を戻さない:** 通常の報告が前回の続きから始まる性質を保ちます。

## レビュアーが確認すべき点・リスク

1. **RTCP の増加:** 並べ替えが多い経路では、訂正の区間ごとに RTCP が 1 通増え、`fbPktCount` も進みます。チケットには、約 117 万件の模擬到着で 1 回の送信の最大が 11 通だったと記載されています（今回は再測定していません）。
2. **feedback 損失時の挙動の変更:** `lightweight` は、feedback が失われた後、完結した単位だけを計測するようになりました。GCC は、feedback が失われた直後の probe と遅延検出を次の feedback まで（通常 100ms 以内）遅らせます。`lightweight` は、失われる feedback が多いほど公開の間隔が延びます。レート変化への追従は中央値で約 0.06〜0.1 秒遅く、最大は短くなりました（下の比較表）。
3. **GCC の損失集計:** 遅着の受信が打ち消せるのは、まだ確定していない観測区間の損失だけです。確定済みの区間は書き換わりません。packet 数は、未受信と受信の両方で数えられます（`GCC_KNOWN_DIFFERENCES` の記載どおりです）。
4. **訂正は再送されない:** 訂正の RTCP 自体が失われた場合、その番号を再び訂正することはありません。
5. **他実装の送信側:** 追加の訂正 feedback が Chrome などに与える影響は確認されていません。
6. **テストの拡張案（任意、レビューの提案）:** cursor から 255〜257 番号前の遅着を、周回と組み合わせて PBT で意図的に生成すると、期限切れの回帰も検出できます。
7. **受信側だけを更新した場合:** 旧 werift の送信側（`lightweight`）は訂正を知らないため、遅着のたびに推定値が一時的に下がります。1% が 150ms 遅れる模擬（20 seed）では、最小が 200 pps で実レートの 0.93 → 0.41 倍、500 pps で 0.89 → 0.22 倍になり、0.5 倍未満の標本はそれぞれ 8.5%、28.7% でした（中央値は 1.0 倍以上のまま）。libwebrtc の受信側でも同じことが起きます。送信側も更新すれば下がりません。changelog と README に記載しました。

wire 形式は変えていません。公開型 `TwccPacketFeedback` には必須の `late` と `correction` が増えたため、この型の値を自分で作る TypeScript コードは修正が必要です（changelog に記載）。

## develop との比較（`lightweight`）

同じ送信履歴と同じ wire feedback 列を、`develop`（`a0573c733`）とこの差分の推定器に再生した結果です。seed 1〜100 (等間隔は 1〜20)。比は送信中の実レートに対する保持値、時間は割合、追従は 0.7〜1.5 倍に入るまで。

| 条件 | 版 | 最小 | 中央 | 最大 | <0.5 の時間 | >2 の時間 | 公開数 (公開なしの run) | 追従 中央/最大 ms | score>1 の run (最大) |
|---|---|---|---|---|---|---|---|---|---|
| 5 fps × 200、報告 380 を損失 | develop | 5.03 | 5.03 | 5.04 | 0.00% | 100.00% | 30 (0) | - / - | 0 (1) |
| 5 fps × 200、報告 380 を損失 | この差分 | 1.00 | 5.03 | 5.03 | 0.00% | 78.53% | 28 (0) | - / - | 0 (1) |
| 10 fps × 100、報告 400 を損失 | develop | 5.06 | 5.06 | 5.09 | 0.00% | 100.00% | 60 (0) | - / - | 0 (1) |
| 10 fps × 100、報告 400 を損失 | この差分 | 1.00 | 5.06 | 5.06 | 0.00% | 71.92% | 58 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 10% | develop | 0.71 | 2.24 | 2.52 | 0.00% | 82.78% | 3597 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 10% | この差分 | 1.00 | 1.00 | 2.52 | 0.00% | 0.57% | 3113 (0) | - / - | 0 (1) |
| 10 fps × 100、feedback 損失 20% | develop | 0.44 | 3.20 | 5.09 | 0.15% | 79.12% | 3593 (0) | - / - | 0 (1) |
| 10 fps × 100、feedback 損失 20% | この差分 | 1.00 | 1.00 | 5.10 | 0.00% | 0.86% | 2753 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 20% | develop | 0.55 | 1.96 | 2.52 | 0.00% | 45.06% | 3593 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2753 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 20% | develop | 0.37 | 0.80 | 1.01 | 0.36% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 20% | この差分 | 1.00 | 1.00 | 2.26 | 0.00% | 0.12% | 2306 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 20% | develop | 0.43 | 0.79 | 1.02 | 0.15% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2339 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 30% | develop | 0.33 | 1.69 | 2.52 | 0.96% | 16.61% | 3582 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2425 (0) | - / - | 0 (1) |
| 15 fps × 100、feedback 損失 30% | develop | 0.21 | 0.70 | 1.06 | 11.28% | 0.00% | 5339 (0) | - / - | 0 (1) |
| 15 fps × 100、feedback 損失 30% | この差分 | 1.00 | 1.00 | 3.40 | 0.00% | 0.10% | 2139 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 30% | develop | 0.15 | 0.72 | 1.01 | 4.82% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2134 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 30% | develop | 0.28 | 0.69 | 1.00 | 3.61% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2150 (0) | - / - | 0 (1) |
| 映像 (生成) | develop | 0.03 | 1.14 | 20.23 | 26.35% | 19.45% | 32972 (2) | - / - | 0 (1) |
| 映像 (生成) | この差分 | 0.14 | 0.96 | 20.32 | 0.18% | 2.36% | 6908 (2) | - / - | 0 (1) |
| 映像・停止あり (生成) | develop | 0.01 | 8.82 | 19.70 | 22.07% | 22.93% | 35176 (1) | 243 / Infinity | 0 (1) |
| 映像・停止あり (生成) | この差分 | 0.09 | 0.96 | 19.51 | 0.41% | 5.55% | 6891 (1) | 236 / Infinity | 0 (1) |
| 映像・旧受信側 (生成) | develop | 0.04 | 12.12 | 24.14 | 12.68% | 23.43% | 29812 (2) | - / - | 0 (1) |
| 映像・旧受信側 (生成) | この差分 | 0.14 | 0.96 | 19.47 | 0.18% | 2.25% | 6901 (2) | - / - | 0 (1) |
| レート変化 (生成) | develop | 0.06 | 1.21 | 5.17 | 5.54% | 1.38% | 16861 (0) | 202 / 4372 | 0 (1) |
| レート変化 (生成) | この差分 | 0.25 | 1.00 | 3.99 | 1.22% | 1.71% | 7044 (0) | 297 / 721 | 0 (1) |
| 2 秒停止してレート変化 (生成) | develop | 0.05 | 1.10 | 5.17 | 5.71% | 1.44% | 16820 (0) | 226 / 4372 | 0 (1) |
| 2 秒停止してレート変化 (生成) | この差分 | 0.25 | 1.00 | 3.95 | 1.29% | 1.72% | 6880 (0) | 288 / 708 | 0 (1) |
| 等間隔 50 pps、feedback 損失 5% | develop | 0.61 | 1.05 | 1.05 | 0.00% | 0.00% | 944 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 927 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 20% | develop | 0.45 | 1.05 | 1.05 | 0.49% | 0.00% | 782 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 748 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 50% | develop | 0.45 | 0.69 | 1.05 | 7.78% | 0.00% | 449 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 371 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 5% | develop | 0.44 | 1.05 | 1.05 | 0.05% | 0.00% | 3726 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 2482 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 20% | develop | 0.31 | 1.05 | 1.05 | 1.18% | 0.00% | 3045 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 1833 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 50% | develop | 0.13 | 1.05 | 1.05 | 14.82% | 0.00% | 1854 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 1064 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 5% | develop | 0.44 | 1.02 | 1.02 | 0.04% | 0.00% | 5907 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.02 | 0.00% | 0.00% | 3612 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 20% | develop | 0.26 | 0.85 | 1.02 | 1.05% | 0.00% | 5561 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.03 | 0.00% | 0.00% | 3451 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 50% | develop | 0.15 | 0.58 | 1.02 | 25.35% | 0.00% | 4601 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 3073 (0) | - / - | 0 (1) |

- 「>2 の時間」が多いのは、欠落のない計測が RTT を含む経過時間で公開を判断する既存の挙動のためです（変えていません）。
- 再現: `WERIFT_DEVELOP_ROOT=<develop の worktree> npx vitest run tests/media/lightweightDevelopComparison.test.ts`（`packages/webrtc`、手順はファイルの先頭）。固定例は `tests/media/senderBWE.test.ts` にもあります。大きなフレーム × 持続的な損失の 9 条件（10〜15 fps × 100〜200 packet × 10〜30%）も固定テストにしました（各 seed 1〜20）。直前の版ではすべて失敗し、この版ではすべて成功します。

## 検証結果

| 実行者 | 内容 | 結果 |
|---|---|---|
| この文書の作成時 | `receiverTwcc.test.ts`、`twccFeedbackAdapter.test.ts` | 28 件成功 |
| 自動レビュー | 上記と `receiver`・`receiverRekey`・`twcc` の PBT | 451 件成功 |
| 推定器の修正後 | `npm run type`、`test:sans-io`、`sans-io:scriptc`、`test:types`、`test:sim` | 成功 |
| 推定器の修正後 | `pbt:deep`（`twcc,bwe,sender,receiver,receiverRekey`） | 8,100 件成功、失敗 0 |
| 推定器の修正後 | `packages/webrtc` の全テスト | 8,936 件成功、1 件失敗（WPT submodule が未取得のため） |
| 推定器の修正後 | `lightweight` の性質テスト 3,000 seed（6 並列） | 値の違反 0。20 件が並列負荷で 5 秒の時間切れになり、該当 9 seed は単独で全件成功 |
| チケット記載 | `npm run type`、`sans-io:check`、`doc:check`、変更ファイルの Biome、`test:sim` | 成功 |
| チケット記載 | `pbt:deep -- --suite twcc,bwe,sender,receiver,receiverRekey` | 5,400 件成功、失敗 0 |
| チケット記載 | `packages/webrtc` の全テスト | 39 件失敗（同じ環境の `develop` と同じ件数。独自の比較はしていません） |

**未実施:** ブラウザ E2E、`test:interop-develop`、`pbt:deep` のほかの media suite。
