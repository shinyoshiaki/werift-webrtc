---
ide:
  viewer: review-document
  version: 1
  title: "header extension ID は設定どおりに保たれ、同じ URI は 1 つの ID になる"
  dock: right
  baseCommit: "83e1b67d61c67882cbc83f043dee962dd2d3867f"
---
# header extension ID は設定どおりに保たれ、同じ URI は 1 つの ID になる

Google Meet 参加が失敗した原因のうち、werift 本体の責任だったのは **RTP header extension ID の無条件な振り直し**だけでした。これを直し、RTX・answer の ID 引き継ぎ・変更された offer の拒否は、変更せず回帰テストで固定しました。下流 PR #1472 の 4 項目のうち、RTX の設定漏れ（1）、ページが書き換えた description（3）、`enumerateDevices`（4）は下流側の事情で、werift は変えていません。

## 何が起きていたか

`mergePeerConfiguration` は、コンストラクタと `setConfiguration` のたびに、audio と video の extension を通し番号 1, 2, 3... で振り直していました。たとえば audio に abs-send-time / transport-cc / mid、video に abs-send-time / transport-cc / mid / toffset を置くと、同じ URI が audio では 2、video では 5 になります。利用者が書いた `id` も上書きされ、渡したオブジェクト自体も書き換わっていました。

Meet は各 m-line の空き ID に自前の extension を足します。video の ID が 5 だと、audio 側の別 URI と ID が衝突し、Google が `INTERNAL` を返しました。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:2px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">修正前: mergePeerConfiguration の末尾</b>
<pre style="margin:6px 0;white-space:pre-wrap">forEach((v, i) =&gt; v.id = 1 + i)   // 無条件

audio: audio-level=1  abs-send-time=2  transport-cc=3
video: abs-send-time=<b style="color:#c0392b">4</b>  transport-cc=<b style="color:#c0392b">5</b>  mid=6
        ↑ 同じ URI が m-line ごとに別 ID
明示 id → 上書き / 利用者のオブジェクト → 書き換え
setConfiguration のたびに再採番</pre>
</div>
<div style="border:2px solid #27ae60;border-radius:8px;padding:10px">
<b style="color:#27ae60">修正後: assignHeaderExtensionIds</b>
<pre style="margin:6px 0;white-space:pre-wrap">① 明示 id を検証して保持（1〜14、URI 衝突は TypeError）
② 未指定は 同じ URI の明示 id → 前回の id → 最小の空き id
③ 利用者のオブジェクトは clone して採番

audio: audio-level=1  abs-send-time=2  transport-cc=3
video: abs-send-time=<b style="color:#27ae60">2</b>  transport-cc=<b style="color:#27ae60">3</b>  mid=4
        ↑ 1 URI = 1 ID（BUNDLE 内で一意）</pre>
</div>
</div>

図の注記: 修正前の番号は ticket の検証記録（audio: audio-level, abs-send-time, transport-cc / video: abs-send-time, transport-cc, mid）から取った例です。結果が分かれるのは「同じ URI を 2 つの kind に置いたとき」です。片方の kind にしか extension がない構成は出力が変わりません。

## 主要変更

- [packages/webrtc/src/api/peerConfig.ts:1172](review-file:packages/webrtc/src/api/peerConfig.ts:1172) に `assignHeaderExtensionIds` を追加しました。差分は [packages/webrtc/src/api/peerConfig.ts:1172](review-diff:packages/webrtc/src/api/peerConfig.ts:1172) です。
  - 明示 `id` は 1〜14 の整数のみ受け付けます。werift は one-byte header 形式でしか送らず、15 は RFC 8285 の予約値だからです。
  - 異なる URI が同じ `id` を明示すると、kind をまたぐ場合も含めて `TypeError` にします。例外メッセージには両方の kind と URI を入れます。
  - 同じ URI に kind ごとの別 ID を明示した場合は、利用者の意図として受け入れます。
  - `id` 未指定の extension は、同じ URI の明示 ID、前回の ID、最小の空き ID の順で決めます。
- 呼び出し側は [packages/webrtc/src/api/peerConfig.ts:1652](review-file:packages/webrtc/src/api/peerConfig.ts:1652) です。`deepMerge` の前に検証するので、拒否したときに `config` は変わりません。旧来の無条件の再採番ループは削除しました（[差分](review-diff:packages/webrtc/src/api/peerConfig.ts:1701)）。
- `PeerConfig.headerExtensions` の TSDoc に採番規則を書き、`npm run doc` で [doc/interfaces/PeerConfig.md](review-diff:doc/interfaces/PeerConfig.md) を再生成しました。
- [changelog.md](review-diff:changelog.md) の Breaking changes に短い項目（offer の extmap ID の変化、新しい `TypeError`、移行方法）、Bug Fixes に詳細を書きました。
- 回帰テストは [packages/webrtc/tests/issue/googleMeetInterop.test.ts:39](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:39) に置きました。共有 Arrange は [packages/webrtc/tests/issue/googleMeetInterop.helpers.ts](review-file:packages/webrtc/tests/issue/googleMeetInterop.helpers.ts)、Meet / Chrome 形状の合成 SDP は [packages/webrtc/tests/issue/googleMeetInterop.fixture.ts](review-file:packages/webrtc/tests/issue/googleMeetInterop.fixture.ts) です。
- Chrome 実機の E2E として [e2e/tests/mediachannel/headerExtension.test.ts](review-file:e2e/tests/mediachannel/headerExtension.test.ts) と handler [e2e/server/handler/mediachannel/headerExtension.ts](review-file:e2e/server/handler/mediachannel/headerExtension.ts) を追加しました。

## テストが固定していること

| 領域 | 内容 | 位置 |
| --- | --- | --- |
| header extension ID | 明示 ID の保持、同じ URI の同一 ID、衝突・範囲外の `TypeError` と config 不変、利用者オブジェクト不変、`setConfiguration` 後の ID 不変、旧規則 ID を明示した場合の出力 | [:39](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:39) |
| Meet 形状 offer | answer が offer の extmap ID と RTX `apt` を引き継ぎ、受信側が extension を URI どおり解釈する | [:322](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:322) |
| RTX | 明示 PT 97/99・`apt`、`a=ssrc-group:FID`、NACK に応じた RTX 再送と元の SSRC / seq への復元 | [:432](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:432) |
| 変更された offer の拒否 | extension / simulcast を足した offer の `setLocalDescription` が `InvalidModificationError` になる | [:474](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:474) |

## 判断理由

- **衝突・範囲外の明示 ID は警告でなく `TypeError`。** 修正前は明示 ID が必ず上書きされていたので、明示 ID に依存して動く既存構成はありません。警告で受け入れると、衝突した片方を任意の規則で捨てることになり、今回と同種の「指定が黙って無視される」問題が残ります。`peerConfig.ts` には警告の出力先もなく、同じ関数の他の検証も例外で拒否しています。
- **互換 option は追加しない。** 旧番号を保ちたい利用者は、ID を明示すれば再現できます（テストで確認済み）。
- **munging の拒否は変更しない。** werift は codec の削除など「狭める」変更を受け入れ、「足す」変更を拒否します（`offerMunging.ts`）。Meet が行う extension / simulcast の追加は拒否されます。ticket 本文の「全拒否」という古い記述は実装と異なるため、実装側を正としました。
- **既定コーデックへの RTX 追加はしない。** 既存利用者の SDP が変わるためです。

## レビュアーが確認すべき点・リスク

1. **Breaking change の範囲。** 影響するのは「ID を明示せず、同じ URI を audio と video の両方に置いた構成の offer」の extmap ID だけです。answer は offer の ID を使うので変わりません。RTP を固定 ID で読むアプリや、SDP 文字列を検証するテストは影響を受けます。
2. **新しい `TypeError`。** 異なる URI に同じ ID、または 0・15 以上・非整数の ID を書いていた構成は、コンストラクタと `setConfiguration` で例外になります。
3. **14 を超える自動採番は従来どおり。** 15 以上の ID を振るため one-byte header では送れません。拒否すると ID を明示していない利用者が新たに例外を受けるので変えていません。別チケット候補です。
4. **範囲外として記録した事項。** `ssltcp` candidate の拒否、通話中のマイク track 終了、既定コーデックへの RTX 追加は、本チケットでは扱いません。ticket に記録済みです。
5. **extmap direction。** Chrome の SDP には付かず、werift は読み捨てても ID の解釈に影響しません。Meet の実 SDP は取得できず未確認です。

## 検証結果

ticket の実施記録（6.5）によるもので、この文書の作成時には再実行していません。

- 修正前の HEAD（c25fac7ef）の一時 worktree で新テスト 16 件中 10 件が失敗し、修正後は全件通過しました。RTX・Meet 形状 answer・munging 拒否の 6 件は修正前から通る回帰固定です。
- `npm run type`、`npm run test:small`、`cd packages/webrtc && npm test`、`npm run doc`: 成功。
- `npm run pbt:deep`（webrtc のみ、develop 9e3a91b34 との baseline 比較）: 0 confirmed, 0 pre-existing, 0 flaky。
- `tools/negotiation-diff`（develop と比較。`--configs all` 40 seeds、`asymmetricPt` / `asymmetricFeedback` 各 15 seeds）: regressions 0、divergences 0。この構成は headerExtensions を指定しないため、採番変更の影響がないことと整合します。
- `cd e2e && npm run ci`（Chromium）: 全通過。Chrome は werift の extmap ID をそのまま返し、Chrome offer への werift answer は Chrome の ID を使います。
- 未実施: Firefox E2E（CI の `firefox-e2e` ジョブで確認）、Google Meet 実環境での参加。
