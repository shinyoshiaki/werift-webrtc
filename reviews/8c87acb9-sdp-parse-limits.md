---
ide:
  viewer: review-document
  version: 1
  title: "SEC-05 SDP パース上限と payload type 割り当て"
  dock: right
  baseCommit: ddea4870fbbb79d61c998dad6fe18499ed0e6b16
---
# SEC-05: SDP パーサの上限と payload type 割り当て

## 概要

`a=rtpmap` を同じ payload type で N 本、`a=rtcp-fb:*` を N 本並べた約 400 KiB の offer が、`SessionDescription.parse()` で N² 個のオブジェクトを作り、プロセスを heap 不足（exit 134、catch 不可）で落としていました。パーサに上限 `SDP_PARSE_LIMITS` を設けて、この入力を数十 ms・約 11 MB で処理するか、`OperationError` で拒否するようにしました。

再レビューでの指摘は、上限が werift 自身の offer を拒否する退行でした。PT を省略した codec が 33 個以上あると、`96 + i` が 128 以上になり、新しい PT 検査に引っかかります。そこで `assignDynamicPayloadTypes` を直し、割り当てた PT が常に 0–127 に収まるようにしました。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/security/acceptance.test.ts](review-file:packages/webrtc/tests/security/acceptance.test.ts) の 1 ファイルで、チケットの目的（offer 1 通でプロセスが落ちない、拒否した後も同じ接続で通信できる、ブラウザの offer は変わらず通る）を確認できます。

| テスト | 確認すること |
| --- | --- |
| 1章: ヒープ 256 MB のプロセスに攻撃 offer (N=12,000) を渡しても… | 子プロセスが正常終了する。同じ rtpmap の重複だけの offer は受け付け、残り 3 通（内容の違う重複、feedback 総数の超過、fingerprint の増幅）は `OperationError` |
| 6章: 攻撃 offer を reject した同じ RTCPeerConnection で… | 攻撃 offer 3 通が reject され、状態は `stable` のまま。その後の offer / answer で DataChannel のメッセージが届く。捕捉されない例外もない |
| 6章: Chrome / Firefox の実際の offer は… | ブラウザの offer を受け、audio と video の codec を選んだ answer を返せる |

- 実行: `cd packages/webrtc && npx vitest run tests/security/acceptance.test.ts`（約 1.5 秒）。10 回続けて実行し、すべて通りました。
- 修正前のソース（develop `d8080cfd3`）では、1 件目は子プロセスが異常終了して落ち、2 件目は vitest の worker 自体が `JavaScript heap out of memory`（SIGABRT）で落ちます。
- 実装を 1 か所ずつ壊して、どれも落ちることを確かめました（チケット 8 章の表）。対象は、rtpmap の重複を 1 codec にまとめる処理、description 全体の rtcp-fb 上限、fingerprint 上限、encoding name の衝突の拒否です。締めすぎ（rtcp-mux で 35〜63 も拒否する、parameter 付きの rtcp-fb を拒否する）はブラウザの件が落とします。

## 修正前後の流れ

<div style="display:flex;gap:16px;flex-wrap:wrap">
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="Before">
  <text x="10" y="18" font-size="13" font-weight="bold" fill="currentColor">Before</text>
  <rect x="10" y="30" width="340" height="40" rx="6" fill="none" stroke="currentColor"/>
  <text x="20" y="55" font-size="12" fill="currentColor">N × a=rtpmap:96 … と N × a=rtcp-fb:*</text>
  <rect x="10" y="90" width="340" height="40" rx="6" fill="none" stroke="currentColor"/>
  <text x="20" y="115" font-size="12" fill="currentColor">SessionDescription.parse()</text>
  <rect x="10" y="150" width="340" height="40" rx="6" fill="#fde2e2" stroke="#c0392b"/>
  <text x="20" y="175" font-size="12" fill="#c0392b">rtcp-fb ごとに全 codec へ push → N² 個</text>
  <rect x="10" y="205" width="340" height="36" rx="6" fill="#fde2e2" stroke="#c0392b"/>
  <text x="20" y="228" font-size="12" fill="#c0392b">heap 枯渇でプロセス終了 (exit 134)</text>
  <path d="M180 70v20M180 130v20M180 190v15" stroke="currentColor"/>
</svg>
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="After">
  <text x="10" y="18" font-size="13" font-weight="bold" fill="currentColor">After</text>
  <rect x="10" y="30" width="340" height="40" rx="6" fill="none" stroke="currentColor"/>
  <text x="20" y="55" font-size="12" fill="currentColor">N × a=rtpmap:96 … と N × a=rtcp-fb:*</text>
  <rect x="10" y="90" width="340" height="40" rx="6" fill="none" stroke="currentColor"/>
  <text x="20" y="115" font-size="12" fill="currentColor">SessionDescription.parse()</text>
  <rect x="10" y="150" width="340" height="40" rx="6" fill="#e1f5e5" stroke="#2e8b57"/>
  <text x="20" y="175" font-size="12" fill="#2e8b57">PT ごとに rtpmap 1 本 / rtcp-fb は重複除去・上限</text>
  <rect x="10" y="205" width="340" height="36" rx="6" fill="#e1f5e5" stroke="#2e8b57"/>
  <text x="20" y="228" font-size="12" fill="#2e8b57">不一致の rtpmap は OperationError で拒否</text>
  <path d="M180 70v20M180 130v20M180 190v15" stroke="currentColor"/>
</svg>
</div>

図は、同じ入力を同じ段で比べたものです。赤が問題の箇所で、緑が修正で変わった箇所です。

## 主要変更

### 1. `SDP_PARSE_LIMITS` と `parse()`

[packages/webrtc/src/sdp.ts](review-diff:packages/webrtc/src/sdp.ts) で上限を定義しています。RFC にも libwebrtc にもない、werift 独自の数値上限は次の 3 つです。

| 上限 | 値 | 内容 | RFC / libwebrtc |
| --- | --- | --- | --- |
| `maxSdpBytes` | 4 MiB | 解析前に UTF-8 バイト数で拒否します。 | どちらも上限なし |
| `maxRtcpFeedbackPerDescription` | 262,144 | 超えたら拒否します。 | どちらも上限なし（異なる feedback はすべて保持） |
| `maxFingerprints` | 16 | session と各 m-line ごとに数え、超えたら拒否します。 | RFC 8122 §5.1 は複数可で上限なし。libwebrtc は 1 個だけ保持（session で 2 個目は解析エラー、m-line では後勝ち） |

codec あたりの `maxRtcpFeedbackPerCodec`（32 個を超えた分を捨てる）は削除しました。libwebrtc は異なる feedback を捨てないためです。メモリは description 全体の上限で抑えます。

`parse()` の codec の規則は、libwebrtc（main `309ae8b4`、`api/webrtc_sdp.cc` と `pc/sdp_offer_answer.cc`）と RFC に合わせました。

- PT は 0〜127 の整数だけを受け付けます（RFC 8866 §6.6）。RTP の `m=` 行の fmt リスト、`a=rtpmap`、`a=fmtp`、`a=rtcp-fb`（`*` 以外）のどれかが外れると拒否します（libwebrtc の `GetPayloadTypeFromString`）。
- `a=rtcp-mux` があり port が 0 でない m-line で、PT 64〜95 の codec は拒否します（RFC 5761 §4 の MUST NOT、libwebrtc の `ValidatePayloadTypes`）。
- fmt リストにない PT の `a=rtpmap` は無視します（libwebrtc の `ParseRtpmapAttribute`）。
- 同じ PT の `a=rtpmap` の 2 本目は、encoding name が違う（大文字小文字は区別しない）か、video で clock rate が違えば拒否します。それ以外は後の行で codec を更新します（libwebrtc と同じ）。1 つの m-line の codec は最大 128 個です。
- rtpmap のない PT への `a=fmtp` と `a=rtcp-fb` は拒否します（libwebrtc の "Failed to parse codecs correctly"）。fmt リストにある静的 audio PT（0〜18）だけは無視します。libwebrtc はこの codec を静的な表から作りますが、werift はその codec を持たないためです。
- `a=rtcp-fb` は codec ごとに (type, parameter) の重複を除きます。比較は大文字小文字を区別せず、`*` と `<pt>` が同じものを指す場合も 1 個にします（`FeedbackParams::Add`）。parameter は type より後ろの全部を保持し、type のない行は拒否します。2 回目以降の同じ `a=rtcp-fb:*` は、codec を走査せずに捨てます。
- `a=ssrc` は map で引くようにし、行ごとの線形探索をやめました。

### 2. PT 割り当て（再レビュー指摘への対応）

[packages/webrtc/src/api/peerConfig.ts:613](review-diff:packages/webrtc/src/api/peerConfig.ts:613) の `assignDynamicPayloadTypes` を書き直しました。

- 割り当ては、従来の `96 + i`（audio RED は 63）を優先します。その値が 127 を超える、または使用済みなら、96–127、次に 35–63 の最初の空きを使います。
- RTX の `apt` と audio RED の redundancy は、隣の codec に実際に割り当てた PT を指します。
- 次の設定は新たにエラーにしました。
  - 空きがない場合は `RangeError` です。
  - 明示した PT が 0–63 / 96–127 の整数でない場合も `RangeError` です。werift は常に rtcp-mux を使うので、64–95 は RFC 5761 §4 で使えません。
  - 同じ kind の別 codec が同じ PT を明示した場合は `TypeError` です。

[packages/webrtc/src/media/codecCompatibility.ts:546](review-diff:packages/webrtc/src/media/codecCompatibility.ts:546) の `keepNegotiatedPayloadTypes` も、7 bit を超える PT と 64–95 を空きとして扱わないようにしました。

### 3. 文書・テスト

- [changelog.md](review-diff:changelog.md) に patch release（v0.29.3）として記載し、`doc/` は再生成しました。
- テストの構成は次のとおりです。共通の Arrange は [packages/webrtc/tests/security/sdpLimitsUtils.ts](review-diff:packages/webrtc/tests/security/sdpLimitsUtils.ts) にあります。
  - 受け入れテスト: [packages/webrtc/tests/security/acceptance.test.ts](review-file:packages/webrtc/tests/security/acceptance.test.ts)
  - codec の規則の property テスト: [packages/webrtc/tests/pbt/sdpCodecRules/sdpCodecRulesProperty.test.ts](review-file:packages/webrtc/tests/pbt/sdpCodecRules/sdpCodecRulesProperty.test.ts)。乱択の m-line を、規則のモデル（[generator.ts](review-file:packages/webrtc/tests/pbt/sdpCodecRules/generator.ts)）と比べます。個別の例は固定の行として残しています。
  - PT 割り当ての property テスト: [packages/webrtc/tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts](review-file:packages/webrtc/tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts)
  - 性能と上限の例（PoC、4 MiB、fingerprint、ssrc、ブラウザの SDP）: [packages/webrtc/tests/sdp.test.ts](review-diff:packages/webrtc/tests/sdp.test.ts)
  - DTLS の cookie の key: [packages/dtls/tests/pbt/addressCookiePeerKey/addressCookiePeerKeyProperty.test.ts](review-file:packages/dtls/tests/pbt/addressCookiePeerKey/addressCookiePeerKeyProperty.test.ts)

### 4. CI 指摘への対応（SEC-05 とは別の修正）

最終の 3 コミット（d9e40d728, 492a8cfa, ddea4870）は、CI で見つかった失敗への対応です。SDP の上限そのものは変えていません。

- DTLS 1.3 の address-validation cookie が結び付ける peer key を、[packages/dtls/src/peer.ts:28](review-diff:packages/dtls/src/peer.ts:28) の `resolveAddressCookiePeerKey` に切り出しました。ICE 経由の `authenticated-single-peer` では、UDP の 5-tuple が変わっても同じ key を使います。直接の UDP（`datagram-address`）では、従来どおり送信元に結び付けます。呼び出しは [packages/dtls/src/engine/v1_3/flight/server/flight2.ts:68](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight2.ts:68) と [packages/dtls/src/engine/v1_3/flight/server/flight4.ts:269](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:269) です。単体テストは [packages/dtls/tests/peerIdentity.test.ts:30](review-diff:packages/dtls/tests/peerIdentity.test.ts:30) にあります。
- テストの安定化です。[packages/ice/tests/utils.ts](review-diff:packages/ice/tests/utils.ts) の実ソケットを使う 3 つのセットアップで、複数 NIC のホストでも候補と送信元アドレスが一致するよう loopback に固定しました。[e2e/tests/ice/nomination.test.ts:162](review-diff:e2e/tests/ice/nomination.test.ts:162) は、relay 候補が直接見えるときだけ tuple を照合します。[packages/webrtc/tests/integrate/sped.test.ts](review-diff:packages/webrtc/tests/integrate/sped.test.ts) は、answer を作る前に wire spy を仕掛け、終了時に止めます。
- `docs/` と `e2e/firefox-runs/` の記録ファイルも更新されています。

## 判断理由

- **拒否と無視の使い分け**: libwebrtc に合わせました。拒否するのは、範囲外の PT、encoding name が衝突する rtpmap、rtpmap のない PT への fmtp / rtcp-fb、rtcp-mux での 64–95、fingerprint の過多です。無視または統合するのは、fmt リストにない rtpmap、同じ名前の rtpmap（後勝ち）、重複した rtcp-fb です。ブラウザの offer は変わらず通ります。
- **libwebrtc と違えた点**: 次の 3 点は werift 独自の上限です。
  - SDP 全体のバイト数
  - description 全体の rtcp-fb 数
  - fingerprint を複数保持すること（RFC 8122 §5.1 で許されるため）。ただし 16 個までです。
- **PT を 128 以上にしない**: SDP の PT は 7 bit です（RFC 3550 / 3551）。パーサ側の検査を緩める案は採りませんでした。緩めると 1 つの m-line の codec 数に上限がなくなり、攻撃面が残るためです。
- **64–95 を避ける**: rtcp-mux では RTCP の packet type と衝突します（RFC 5761 §4）。
- **m-line 数と BUNDLE 探索**: SEC-06 として別チケットで扱い、この変更には含めません。

## レビュアーが確認すべき点・リスク

- **互換性**: 既定の codec と、32 個以下の PT 省略設定は、従来と同じ PT になります。ただし RTX の `apt` と RED の redundancy は、隣の codec に明示された PT があればそれを指すようになりました。
- **新しい設定エラー**: 上の `RangeError` / `TypeError` は、これまで通っていた不正設定を弾きます。ただし PT 省略 codec が 33 個以上の設定は、これまでも自分の offer を拒否していたため、実質は救済です。
- **munged SDP**: `setLocalDescription()` にも同じ上限がかかります。アプリが SDP を書き換えている場合は影響し得ます。
- **公開 API**: `SDP_PARSE_LIMITS` を新規に export しています。
- **DTLS cookie の変更**: SEC-05 の範囲外です。`authenticated-single-peer` の cookie がアドレスに結び付かなくなるため、DTLS の担当者にも確認してもらってください。
- **本変更で残るもの**: m-line を大量に並べた SDP が、4 MiB 以内でイベントループを塞ぐ問題は残ります（SEC-06）。

## 検証結果

受け入れテストと property テストを追加したあと（2026-12-07）に実行したものです。

- `packages/webrtc` の全テスト: 4898 passed、失敗 0。dtls の対象テスト: 210 passed。
- `npm run pbt:deep`（1000 seed）: `sdpCodecRules`、`payloadTypeAssignment`、dtls の `addressCookiePeerKey` のすべてで失敗 0。
- property テストの検出力: 実装を 11 通り壊し、すべて CI の既定 seed で落ちることを確かめました（チケット 8 章）。
- 前回までの結果: negotiation-diff は develop と出力が一致しました。Firefox E2E 68 passed、Chrome E2E 77 + 31 passed。今回はテストだけの変更なので、再実行していません。
- 実行していないもの: WPT。
