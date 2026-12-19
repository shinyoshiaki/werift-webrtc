---
ide:
  viewer: review-document
  version: 1
  title: "header extension ID を設定どおりに保ち、同じ URI には 1 つの ID だけを使う"
  dock: right
  baseCommit: "a31ec7b280023a06ecc04ae99e9ecc33b2b7559b"
---
# header extension ID を設定どおりに保ち、同じ URI には 1 つの ID だけを使う

## 概要

werift 経由の Google Meet 参加が `EndCause = 16` で切れた件のうち、werift 本体の不具合は **RTP header extension ID の振り直し**だけでした。
以前は、構成のたびに audio と video の extension を 1, 2, 3, … と通し番号で振り直していました。そのため、明示した `id` が捨てられ、同じ URI でも m-line ごとに別の ID になっていました。
修正後は、明示した ID を保持し、ID のない extension には URI ごとに 1 つの ID を割り当てます（Chrome と同じ規則）。使えない明示 ID は `TypeError` で拒否します。

下流 PR #1472 のほかの 3 項目は werift の不具合ではないため、挙動は変えずに回帰テストで固定しました。

- RTX の設定漏れ: 下流の設定の問題
- ページが書き換えた offer: 下流固有
- `enumerateDevices`: 下流固有

<div>
<style>
.a6ab-tri { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; font-family:var(--review-font); font-size:12px; color:var(--review-fg); }
.a6ab-tri > div { border:1px solid var(--review-border); border-radius:6px; padding:8px; background:var(--review-surface); }
.a6ab-tri b { display:block; margin-bottom:4px; }
.a6ab-tri .fix { border-left:4px solid var(--review-danger); }
.a6ab-tri .pin { border-left:4px solid var(--review-muted); }
.a6ab-tri small { color:var(--review-muted); }
</style>
<div class="a6ab-tri">
<div class="pin"><b>1. RTX on video</b>下流の設定の問題<br><small>werift は RTX を設定すれば FID・apt・再送を正しく扱う → テストで固定</small></div>
<div class="fix"><b>2. extension ID 再採番</b>werift の不具合<br><small>peerConfig.ts を修正 → 修正前に 10 件失敗するテストを追加</small></div>
<div class="pin"><b>3. 書き換えた offer</b>下流固有<br><small>extension / simulcast を足した offer は拒否（変更なし）→ テストで固定</small></div>
<div class="pin"><b>4. enumerateDevices</b>下流固有<br><small>交渉・RTP に関与しない → 対象外</small></div>
</div>
</div>

赤枠の項目だけがコード変更の対象です。判定の根拠は、チケットの記録 [docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:159](review-file:docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:159) にまとめてあります。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/media/acceptance.test.ts:40](review-file:packages/webrtc/tests/media/acceptance.test.ts:40) の 4 件で、チケットの目的（追加要件 2.6 を含む）が利用者から見える形で達成されたことを確かめます。

| テスト | 確かめること |
| --- | --- |
| 2.2章 仕様 1・2・6 | werift 同士の offer が 1 URI = 1 ID と明示 ID 13 を保つ。`setConfiguration` の後に足した m-line も同じ ID を使い、受信側は mid / transport-cc を URI どおりに読める |
| 2.2.1章 決定 1・2.6章 仕様 A | 別 URI に同じ ID、ID 256・4096 を `TypeError` で拒否し、範囲外のメッセージが 1〜255 と one-byte / two-byte の範囲を示し、offer の extmap は変わらない |
| 2.6章 仕様 C | ID 15 / 200 を明示した video は全パケット two-byte、ID 14 以下の audio は one-byte で届き、受信側は URI どおりに読む |
| 1章・2.4章 | Meet 形状 offer への answer が extmap ID と RTX 97→96 / 99→98 を保ち、RTX 97 のパケットが元の SSRC / PT / seq の再送として届く |

- 実行コマンドは `cd packages/webrtc && npx vitest run tests/media/acceptance.test.ts` で、約 1 秒です。10 回連続で通過しました。
- 実装を 1 か所ずつ壊して、6 か所すべてで受け入れテストが落ちることを確かめました。壊した箇所は、旧規則の通し番号、範囲検査、URI 衝突検査、以前の ID の引き継ぎ、answer の remote ID 採用、RTX SSRC の対応登録です。記録は [docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md](review-file:docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md) の 7 章にあります。
- 修正前のリビジョン（c25fac7ef）では、ID の 2 件が落ちます。RTX / answer の件は修正前から通ります（回帰の固定）。

## 同じ構成で ID がどう変わったか

例として、audio に audio-level / abs-send-time / transport-cc、video に abs-send-time / transport-cc / mid を、どれも `id` なしで設定した場合を追います。

<div>
<style>
.a6ab-ba { display:grid; grid-template-columns:1fr 1fr; gap:12px; font-family:var(--review-font); color:var(--review-fg); }
.a6ab-ba .card { border:1px solid var(--review-border); border-radius:8px; padding:10px; background:var(--review-surface); }
.a6ab-ba .before { border-top:4px solid var(--review-danger); }
.a6ab-ba .after { border-top:4px solid var(--review-success); }
.a6ab-ba h4 { margin:0 0 6px; font-size:13px; }
.a6ab-ba svg text { font-family:var(--review-mono); fill:var(--review-fg); }
.a6ab-ba svg .lbl { font-family:var(--review-font); fill:var(--review-muted); }
.a6ab-legend { font-family:var(--review-font); font-size:12px; color:var(--review-muted); margin-top:6px; }
.a6ab-legend span { display:inline-block; width:10px; height:10px; border-radius:2px; margin:0 4px 0 10px; vertical-align:middle; }
</style>
<div class="a6ab-ba">
<div class="card before">
<h4>修正前: mergePeerConfiguration 末尾の forEach((v, i) =&gt; v.id = 1 + i)</h4>
<svg viewBox="0 0 300 210" width="100%" role="img" aria-label="修正前の採番">
<text class="lbl" x="4" y="14" font-size="11">input (id なし) → 通し番号</text>
<g font-size="11">
<rect x="4" y="22" width="292" height="78" rx="6" fill="none" stroke="var(--review-border)"/>
<text x="12" y="40">m=audio</text>
<text x="12" y="58">audio-level   = 1</text>
<text x="12" y="74">abs-send-time = 2</text>
<text x="12" y="90">transport-cc  = 3</text>
<rect x="4" y="108" width="292" height="78" rx="6" fill="none" stroke="var(--review-danger)" stroke-width="2"/>
<text x="12" y="126">m=video</text>
<text x="12" y="144" fill="var(--review-danger)">abs-send-time = 4  ← audio と別 ID</text>
<text x="12" y="160" fill="var(--review-danger)">transport-cc  = 5  ← audio と別 ID</text>
<text x="12" y="176">mid           = 6</text>
</g>
<text class="lbl" x="4" y="204" font-size="11">明示 id も上書き / 渡したオブジェクトも書き換え</text>
</svg>
</div>
<div class="card after">
<h4>修正後: assignHeaderExtensionIds（deepMerge の前）</h4>
<svg viewBox="0 0 300 210" width="100%" role="img" aria-label="修正後の採番">
<text class="lbl" x="4" y="14" font-size="11">input (id なし) → URI ごとに 1 つの ID</text>
<g font-size="11">
<rect x="4" y="22" width="292" height="78" rx="6" fill="none" stroke="var(--review-border)"/>
<text x="12" y="40">m=audio</text>
<text x="12" y="58">audio-level   = 1</text>
<text x="12" y="74">abs-send-time = 2</text>
<text x="12" y="90">transport-cc  = 3</text>
<rect x="4" y="108" width="292" height="78" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/>
<text x="12" y="126">m=video</text>
<text x="12" y="144" fill="var(--review-success)">abs-send-time = 2  ← audio と同じ</text>
<text x="12" y="160" fill="var(--review-success)">transport-cc  = 3  ← audio と同じ</text>
<text x="12" y="176">mid           = 4  ← 最小の空き ID</text>
</g>
<text class="lbl" x="4" y="204" font-size="11">明示 id は保持 / 複製に採番 / 再構成でも不変</text>
</svg>
</div>
</div>
<div class="a6ab-legend"><span style="background:var(--review-danger)"></span>修正前に BUNDLE 内で同じ URI が 2 つの ID を持った箇所<span style="background:var(--review-success)"></span>修正で変わった箇所</div>
</div>

同じ入力に対して、audio の 1〜3 は変わりません。結果が分かれるのは video の m-line です。

修正前の番号（audio 1〜3 / video 4〜6）は、修正前の HEAD（c25fac7ef）の一時 worktree で実際に出力して確認した値です。Chrome は BUNDLE 内で 1 つの URI に 1 つの ID を使います。修正前の werift は、video 側に「audio と番号のずれた ID」を出していました。

Meet の問題はこのずれから起きました。下流 PR の報告によると、Meet は各 m-line で空いている ID（たとえば video の 2〜3）に独自の extension を足します。修正前の video では 2〜3 が空いていたので、そこに Meet の extension が入りました。ところが audio では、同じ 2〜3 を abs-send-time と transport-cc が使っています。結果として、BUNDLE 内で 1 つの ID が 2 つの URI を指し、Google が `INTERNAL` を返しました。

werift の受信側も、ID → URI の対応表 `extIdUriMap` をすべての m-line で共有しています（[packages/webrtc/src/media/router.ts:619](review-file:packages/webrtc/src/media/router.ts:619)）。そのため、同じ衝突は werift 自身の受信パースでも問題になります。

## 主要変更

### 1. 採番を `assignHeaderExtensionIds` に置き換えた（変更の核）

旧実装の無条件の再採番ループは削除しました。[packages/webrtc/src/api/peerConfig.ts:1702](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:83e1b67d6:1702) の差分で、`assignDynamicPayloadTypes(config)` の直後にあったループが消えたことを確認できます。

代わりに、`deepMerge` の前で新しい関数を呼びます（[packages/webrtc/src/api/peerConfig.ts:1652](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:83e1b67d6:1652)）。`mergePeerConfiguration` はコンストラクタと `setConfiguration` の両方から呼ばれるので、どちらの経路でも同じ規則で採番・検証されます。また、`deepMerge` より前で例外を投げるので、拒否したときに config は変わりません。

[packages/webrtc/src/api/peerConfig.ts:1172](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:83e1b67d6:1172) の `assignHeaderExtensionIds` は、次の順で処理します。

1. 入力を複製します（[packages/webrtc/src/api/peerConfig.ts:1222](review-file:packages/webrtc/src/api/peerConfig.ts:1222)）。利用者が渡したオブジェクトと、transceiver が参照している既存の config オブジェクトはどちらも書き換えません。
2. 明示 ID を検証します。1〜255 の整数でない ID（[packages/webrtc/src/api/peerConfig.ts:1239](review-file:packages/webrtc/src/api/peerConfig.ts:1239)）と、異なる URI が使う同じ ID（[packages/webrtc/src/api/peerConfig.ts:1247](review-file:packages/webrtc/src/api/peerConfig.ts:1247)）は `TypeError` になります。当初の上限は 14（one-byte header でしか送れなかったため）でしたが、追加要件で two-byte header の送信を実装し、RFC 8285 の 1〜255 に広げました（下の 5 節）。
3. ID のない extension に ID を割り当てます。優先順位は次のとおりです（[packages/webrtc/src/api/peerConfig.ts:1290](review-file:packages/webrtc/src/api/peerConfig.ts:1290)）。
   1. 同じ URI の明示 ID（同じ kind を先に見る）
   2. この接続が以前その URI に割り当てた ID（同じ kind を先に見る。[packages/webrtc/src/api/peerConfig.ts:1284](review-file:packages/webrtc/src/api/peerConfig.ts:1284)）。以前の ID は、今回の入力から外れた URI の分も含めて先に予約します（[:1255](review-file:packages/webrtc/src/api/peerConfig.ts:1255)）。
   3. ほかの URI が使っていない・予約していない最小の ID（audio → video の順）

| 構成 | 修正前 | 修正後 |
| --- | --- | --- |
| audio: abs-send-time `id: 7`、video: abs-send-time（id なし） | audio 1 / video 2 | **audio 7 / video 7** |
| audio と video の別 URI に同じ `id: 5` | 振り直されて黙って通る | **`TypeError`**（2 つの URI・kind・ID をメッセージに含める） |
| `id: 0` / `256` / `4096` / `1.5` | 振り直されて黙って通る | **`TypeError`**（15〜255 は two-byte header で送るため受け入れる。5 節） |
| 同じ URI に audio 2 / video 9 を明示 | 振り直される | **audio 2 / video 9**（RFC は禁じていないので受け入れる） |
| 接続後に `setConfiguration(getConfiguration())` や、ID なしの同じ URI を逆順で渡す | ループが毎回走る | **ID は変わらない** |

採番規則は `PeerConfig.headerExtensions` の TSDoc に書きました（[packages/webrtc/src/api/peerConfig.ts:90](review-diff:packages/webrtc/src/api/peerConfig.ts:commit:83e1b67d6:90)）。生成ドキュメントは [doc/interfaces/PeerConfig.md](review-diff:doc/interfaces/PeerConfig.md:commit:83e1b67d6) で再生成しています。

### 2. changelog

Breaking changes に短い項目と移行方法を置きました（[changelog.md:7](review-diff:changelog.md:commit:83e1b67d6:7)）。詳細は Bug Fixes にあります（[changelog.md:15](review-diff:changelog.md:commit:83e1b67d6:15)）。

### 3. werift 同士・合成 SDP の回帰テスト（`packages/webrtc/tests/issue/`）

- [packages/webrtc/tests/issue/googleMeetInterop.fixture.ts:52](review-file:packages/webrtc/tests/issue/googleMeetInterop.fixture.ts:52) は、Meet / Chrome の形を合成した offer です（実際のキャプチャではありません）。ID の番号は Chrome 実機の offer（audio-level 1、abs-send-time 2、transport-cc 3、mid 4、video-orientation 13、toffset 14）と同じにし、VP8 96 + RTX 97 と VP9 98 + RTX 99、`ssrc-group:FID` を含めています。
- [packages/webrtc/tests/issue/googleMeetInterop.helpers.ts:119](review-file:packages/webrtc/tests/issue/googleMeetInterop.helpers.ts:119) は共有の Arrange です。合成 offer に answer して RTP を注入する処理、audio + video の接続（[:159](review-file:packages/webrtc/tests/issue/googleMeetInterop.helpers.ts:159)）、経路上の損失を作る RTX 接続（[:228](review-file:packages/webrtc/tests/issue/googleMeetInterop.helpers.ts:228)）をまとめています。
- [packages/webrtc/tests/issue/googleMeetInterop.test.ts:39](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:39) が本体で、項目ごとに次を固定しています。
  - ID 採番（[:39](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:39)〜）: 明示 ID の保持、URI ごとの一意性、拒否、オブジェクト不変、接続後の冪等性、旧番号の移行方法
  - Meet 形状の offer（[:603](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:603)）: answer が offer の ID と RTX の apt を引き継ぐこと。注入した RTP の extension が URI どおりに解釈されること。RTX 97 / 99 が apt で元の SSRC / seq / PT に戻ること
  - RTX（[:713](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:713)）: 明示した PT 97/99 が残ること。FID group と `a=ssrc` 行が揃うこと。NACK された VP8 が RTX の PT / SSRC で再送されること
  - 書き換えた offer（[:755](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:755)）: extmap や simulcast を足した offer が `InvalidModificationError` になること

### 4. Chrome との E2E（`e2e/`）

- [e2e/tests/mediachannel/headerExtension.test.ts:87](review-file:e2e/tests/mediachannel/headerExtension.test.ts:87) では、werift offer → Chrome answer を 2 つの構成（同じ URI を共通 ID にする `shared`、kind ごとに別 ID にする `perKind`）で確かめます。Chrome offer → werift answer は [:161](review-file:e2e/tests/mediachannel/headerExtension.test.ts:161) です。どちらも、extmap ID と RTX の apt が相手の値のまま交渉されることと、映像が再生されることを確認します。
- サーバー側のハンドラは [e2e/server/handler/mediachannel/headerExtension.ts:56](review-file:e2e/server/handler/mediachannel/headerExtension.ts:56) です。ここに werift の構成と、交渉後に werift が採用した extension を返す処理があります。登録箇所は [e2e/server/main.ts:199](review-diff:e2e/server/main.ts:commit:83e1b67d6:199) です。

### 5. 追加要件: 範囲外 ID のメッセージと two-byte header の送信（チケット 2.6）

- 明示 ID は 1〜255 を受け入れます。範囲外（0・256 以上・4096〜4351・非整数）のメッセージは、ID・URI・kind と「1〜14 は one-byte、15〜255 は two-byte、0 は padding」を示します（[packages/webrtc/src/api/peerConfig.ts:1241](review-file:packages/webrtc/src/api/peerConfig.ts:1241)）。自動採番が 255 を超えると `TypeError` です（[:1304](review-file:packages/webrtc/src/api/peerConfig.ts:1304)）。
- 送信の形は sender 単位で決めます。交渉した ID に 15 以上がある、または MID / RID が 16 octet を超える sender は全パケットを two-byte にします（[packages/rtp/src/rtp/sendHeaderExtensions.ts:141](review-file:packages/rtp/src/rtp/sendHeaderExtensions.ts:141)、[:172](review-file:packages/rtp/src/rtp/sendHeaderExtensions.ts:172)）。適用箇所は `sendRtpInternal` で、メディア・RTX 再送・padding が同じ経路を通ります（[packages/webrtc/src/media/rtpSender.ts:1199](review-file:packages/webrtc/src/media/rtpSender.ts:1199)）。
- 受信は appbits 付きの two-byte（`0x1000`〜`0x100F`）も読みます（[packages/rtp/src/rtp/rtp.ts:30](review-file:packages/rtp/src/rtp/rtp.ts:30)）。`serialize` は形に入らない要素を例外にします（[packages/rtp/src/rtp/rtp.ts:350](review-file:packages/rtp/src/rtp/rtp.ts:350)）。以前は ID 15 を予約値のまま書き、16 以上は `RangeError` になっていました。
- remote の extmap ID が 1〜255 の外なら交渉しません（[packages/webrtc/src/transceiverManager.ts:1359](review-file:packages/webrtc/src/transceiverManager.ts:1359)）。
- テストは次のとおりです。[packages/webrtc/tests/issue/googleMeetInterop.test.ts:463](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:463)（two-byte 送信。送信元が書かない ID 20 の extension を交渉した audio も全パケット two-byte）、[:540](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:540)（自動採番の上限）、[:569](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:569)（remote の 4096）、rtp の `packet.test.ts` / `sendPath.test.ts`、Chrome E2E の `twoByte` variant（[e2e/tests/mediachannel/headerExtension.test.ts:165](review-file:e2e/tests/mediachannel/headerExtension.test.ts:165)）です。E2E では、Chrome が ID 15 / 100 / 200 をそのまま answer し、映像が再生され、two-byte の transport-cc（ID 100）を読んで feedback を返すことを確認します。

### 6. 再レビュー対応: 新しい m-line がセッション内の ID と衝突しない（チケット 6.7）

- **問題**: `setConfiguration` で URI を外すと、その ID が空きと判定されて新しい URI に振られました。既存の m-line は外した URI を古い ID のまま持つので、`addTransceiver` 後の再 offer で 1 つの ID が 2 つの URI を指し、相手の `setRemoteDescription` が `InvalidModificationError` になりました。Chrome 形状の offer（audio-level 1、mid 4）に ID なしの構成で answer した後に m-line を足しても、同じ衝突が起きました（修正前からある問題）。
- **config 側**: 以前の ID は、入力から外れた URI の分も予約します（[packages/webrtc/src/api/peerConfig.ts:1255](review-file:packages/webrtc/src/api/peerConfig.ts:1255)）。以前の ID は kind ごとに引くので、kind ごとに別 ID を明示した URI も ID を外した `setConfiguration` で変わりません（[:1284](review-file:packages/webrtc/src/api/peerConfig.ts:1284)）。
- **m-line 側（根本の対処）**: config の予約は 1 回の `setConfiguration` 分しか覚えていません。そのため、新しい m-line に extension を付けるときに、セッションの ID と突き合わせます（[packages/webrtc/src/transceiverManager.ts:411](review-file:packages/webrtc/src/transceiverManager.ts:411)）。参照するのは、ほかの transceiver と、current / pending の local / remote description の全 m-line です（[packages/webrtc/src/sdpManager.ts:600](review-file:packages/webrtc/src/sdpManager.ts:600)）。description も見るのは、answer の適用時に transceiver が config から外れた URI を落としても、相手はその ID を覚えているからです。
  - 優先順位: 同じ kind の m-line がその URI に使う ID（Chrome と同じ）→ ほかの URI が持っていなければ config の ID（kind ごとの明示 ID を保つ）→ 他方の kind の m-line がその URI に使う ID → セッションで空いている最小の ID。
  - 突き合わせで何も変わらなければ config の配列をそのまま使うので、初回 offer など既存の出力は変わりません。
- **軽微な点**: `headerExtensions` に配列を渡すと `TypeError` になります（以前は両方の kind が消えていました）。`mergePeerConfiguration` の TSDoc を関数の直前に戻し、上限 255 は `HeaderExtensionLimits.twoByteMaxId` から取ります。`RtpHeader.serialize` が新しく例外を投げる条件を changelog の Breaking changes にも書きました。
- **テスト**: [packages/webrtc/tests/issue/googleMeetInterop.test.ts:294](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:294)（外した URI の ID を新しい URI に振らない。2 回目の `setConfiguration` で config が 1 を振っても、新しい m-line では 4 に移る）、[:357](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:357)（answer 後に足した m-line が交渉済みの ID を使う）、[:384](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:384)（kind ごとの ID を保つ）、[:408](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:408)（配列入力の拒否）。config 側の予約と description の参照を 1 つずつ外すと、[:294](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:294) がそれぞれ失敗することを確認しました。

### 7. 2 回目の再レビュー対応: 新しい m-line の ID を 1〜255 に限り、性質をプロパティテストで固定する（チケット 6.8）

- 新しい m-line の採番を純粋関数に切り出しました（[packages/webrtc/src/negotiation/headerExtensionIds.ts:39](review-file:packages/webrtc/src/negotiation/headerExtensionIds.ts:39)）。session 側の ID は 1〜255 の整数だけを数えるので、remote の 4096 は引き継がず、予約もしません（[packages/webrtc/src/negotiation/headerExtensionIds.ts:14](review-file:packages/webrtc/src/negotiation/headerExtensionIds.ts:14)）。1〜255 がすべて別の URI に使われていれば、その extension を外します。以前は 256 を割り当てていました。
- 送信形式の判定（`sendStreamNeedsTwoByteForm`）は、交渉した extension と MID / RID が変わったときだけ計算し直します（[packages/webrtc/src/media/rtpSender.ts:1069](review-file:packages/webrtc/src/media/rtpSender.ts:1069)、テスト [packages/webrtc/tests/media/rtpSender.test.ts:1126](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1126)）。
- kind を省いた `setConfiguration` は従来どおりその kind を消します。この挙動と、以前の ID の予約がその 1 回分だけであることを TSDoc と changelog に書きました。
- プロパティテスト:
  - [packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:193](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:193) は構成側です。`setConfiguration` の列に対して、拒否条件、拒否時に何も変わらないこと、ID の範囲と一意性、明示 ID と使用中の ID の保持、新しい URI の ID、往復を検査します。
  - [:221](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:221) は新しい m-line 側です。範囲外 ID や満杯の session に対して、ID が 1〜255 に収まり別 URI と重ならないこと、同じ kind の ID の引き継ぎ、満杯のときだけ外すことを検査します。
  - [packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:98](review-file:packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:98) は送信形式の選択と `serialize` / `deSerialize` の往復です。
  - 今回の 2 つの不具合を戻すと構成側・m-line 側のテストが失敗し、ストリーム単位の判定を外すと rtp 側が失敗することを確認しました。

### 8. 3 回目の再レビュー対応: 混在の説明を挙動どおりにし、判定キャッシュを値で比較する（チケット 6.9）

- changelog と TSDoc（`sendStreamNeedsTwoByteForm`、`selectSendExtensionProfile`、`PeerConfig.headerExtensions`）は「1 つのストリームで形式を混ぜない」と書いていましたが、転送元の要素が one-byte に入らないパケットだけは two-byte になります。この場合を明記しました（[packages/rtp/src/rtp/sendHeaderExtensions.ts:137](review-file:packages/rtp/src/rtp/sendHeaderExtensions.ts:137)）。挙動は変えていません。ストリームを two-byte に固定する案は、切り替わりの 1 回は混ざるので採りませんでした。
- rtp の PBT に「one-byte に入る要素だけを転送するストリームは、1 つの SSRC で形式が混ざらない」を追加しました（[packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:199](review-file:packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:199)）。
- 送信形式の判定キャッシュは、配列の同一性ではなく `id=uri` の文字列で比較します（[packages/webrtc/src/media/rtpSender.ts:1077](review-file:packages/webrtc/src/media/rtpSender.ts:1077)）。配列の要素の ID をその場で変えるケースをテストに足し、変更前のコードでは失敗することを確認しました（[packages/webrtc/tests/media/rtpSender.test.ts:1126](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1126)）。
- 汎用 profile（RFC 3550）の転送パケットに足した要素が失われる件（変更前から）と、停止済み m-line の ID を予約し続ける件は、9 節で対応しました（汎用 profile は要素を足さずそのまま送り、停止済み transceiver は予約しない）。

### 9. 4 回目の再レビュー対応: answer の extmap を offer の部分集合にし、appbits・汎用 profile・停止済み m-line も直す（チケット 6.10）

- **承認を妨げた answer の不整合**: `createAnswer` の codec 再解決ループが、交渉結果が空の transceiver にも構成済み extension を補充していました。pending offer に対応する `remoteMedia` がある m-line は、交渉結果が空でもそのままにするよう修正しました（[packages/webrtc/src/peerConnection.ts:2720](review-file:packages/webrtc/src/peerConnection.ts:2720)）。MID だけを ID 4096 にした offer に answer し、`setCodecPreferences` で codec を再解決しても、answer に offer にない `a=extmap` は出ません。回帰テストは [packages/webrtc/tests/issue/googleMeetInterop.test.ts:626](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:626) です。
- **answer の PBT**: [packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:304](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:304) に、offer の extension 集合・範囲外 ID・answerer の構成・codec preferences の変更を生成し、answer の各 extmap が offer の同じ ID・URI に存在することを検査する性質を追加しました。全件が範囲外で空になる場合も含みます。
- **two-byte appbits**: `selectSendExtensionProfile` は、入力が two-byte の appbits 付き profile（`0x1001`〜`0x100F`）なら、one-byte に収まる要素だけでもその profile と appbits を保ちます（[packages/rtp/src/rtp/sendHeaderExtensions.ts:198](review-file:packages/rtp/src/rtp/sendHeaderExtensions.ts:198)）。`sendPath.test.ts` と rtp の PBT に、appbits を落とさないことと両分岐の到達を追加しました。
- **RFC 3550 汎用 profile の転送（10 節で変更）**: 9 節時点では `RTCRtpSender.sendRtpInternal` が profile をそのまま送っていました。10 節でストリームの RFC 8285 形式へ作り直し、MID / TWCC などを stamp する方式に変えています。
- **停止済み transceiver の予約**: 新しい m-line の ID 突き合わせから停止済み transceiver を除き、その旧 ID を予約しないようにしました（[packages/webrtc/src/transceiverManager.ts:425](review-file:packages/webrtc/src/transceiverManager.ts:425)）。回帰テストは [packages/webrtc/tests/issue/googleMeetInterop.test.ts:437](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:437) です。
- **残る既知の制限（10 節で解消）**: 9 節時点では one-byte ストリームへの収まらない転送要素で形式が混ざることを既知の制限としていました。10 節で `a=extmap-allow-mixed` の交渉結果に応じてストリーム形式を統一するよう修正しています。

### 10. 5 回目の再レビュー対応: `a=extmap-allow-mixed` の交渉で形式を統一し、汎用 profile を RFC 8285 に変換する（チケット 6.11）

- **形式の混在を解消**: `SessionDescription.parse` が `a=extmap-allow-mixed` の有無を読み分け、answer は offer に属性があるときだけ出力するようにしました（[packages/webrtc/src/sdp.ts:134](review-file:packages/webrtc/src/sdp.ts:134)、[packages/webrtc/src/sdpManager.ts:1049](review-file:packages/webrtc/src/sdpManager.ts:1049)）。交渉結果を transceiver / sender に保持し（[packages/webrtc/src/negotiation/remoteMediaApplication.ts:410](review-file:packages/webrtc/src/negotiation/remoteMediaApplication.ts:410)、[packages/webrtc/src/media/rtpTransceiver.ts:79](review-file:packages/webrtc/src/media/rtpTransceiver.ts:79)、[packages/webrtc/src/media/rtpSender.ts:259](review-file:packages/webrtc/src/media/rtpSender.ts:259)）、未交渉では全パケットを 1 つの形式に固定します（two-byte が必要な交渉結果なら全パケット two-byte、そうでなければ one-byte で、収まらない転送要素は省略）。交渉済みなら、収まらない転送要素を含むパケットだけ two-byte にできます。
- **汎用 RFC 3550 profile**: `RTCRtpSender.sendRtpInternal` は、profile が one-byte / two-byte でない入力もストリームの RFC 8285 形式へ作り直し、MID / TWCC / abs-send-time などを stamp します（[packages/webrtc/src/media/rtpSender.ts:1216](review-file:packages/webrtc/src/media/rtpSender.ts:1216)）。不透明な汎用拡張ブロックは RFC 8285 要素と同居できないため送りません。以前は汎用 profile のまま追加・stamp を飛ばし、要素が失われるか `serialize` で例外になっていました。
- **session の ID 予約を有効な m-line に限定**: `SDPManager.sessionHeaderExtensions` は現在・pending の description のうち、停止しておらず live な transceiver の MID に対応する m-line だけを集めます（[packages/webrtc/src/sdpManager.ts:604](review-file:packages/webrtc/src/sdpManager.ts:604)）。停止・置換済み m-line が古い description に残っていても ID を予約しません。
- **テスト**: `googleMeetInterop.test.ts` に属性なし offer の answer と one-byte 固定（[packages/webrtc/tests/issue/googleMeetInterop.test.ts:860](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:860)）、交渉済みのパケット単位切替、停止・置換済み m-line の ID 再利用（[:980](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:980)）を追加しました。`rtpSender.test.ts` に汎用 profile の変換（one-byte / two-byte、MID・TWCC 付与）、未交渉時の形式固定と要素省略、交渉済み時のパケット単位切替を追加しました（[packages/webrtc/tests/media/rtpSender.test.ts:1128](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1128)、[:1189](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1189)、[:1243](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1243)）。

### 11. develop マージ競合の解消（チケット 6.12）

- develop の answer codec 追加交渉（`NegotiatedCodecs` / `resolveAnswerCodecs` / `sendCodecs`）と本チケットの header extension 交渉を両方残して競合を解消しました（コードと生成ドキュメントに競合マーカーなし）。
- `TransceiverManager.setRemoteRTP` は `NegotiatedCodecs` と `extMapAllowMixed` の両方を受け取り、`setNegotiatedCodecs` と header extension のフィルタを両方適用します。`commitAnswerCodecs` は allow-mixed を反映する `prepareTransceiverSend` と develop の `codecs.length > 0` 条件を両立し、pranswer / provisional の送信準備にも allow-mixed を渡します。
- `peerConnection.ts` は develop の answer codec 再解決と、本チケットの answer extmap 補充防止・`sessionHeaderExtensions` の live m-line 限定を統合しました。`remoteMediaApplication.ts` は `NegotiatedCodecs` と `extMapAllowMixed` を両方渡し、`tests/pbt/suites.ts` は `headerExtensionIds` と develop の新しい PBT suites を両方登録しました。
- `doc/classes/RTCRtpSender.md` を含む生成ドキュメントは `npm run doc` で再生成しました。develop 側の `RTCRtpCodec` 変換が Sans-I/O scriptc の `Partial<RTCRtpCodec>` 読み取り制限に当たったため、`packages/webrtc/src/media/codec.ts` のキャストを `RTCRtpCodec` に整理して `--lib` ビルドも通しました（実行時の値は同じ）。
- マージ後の検証は queue で `npm run type && npm run test:small`、webrtc `pbt:deep` 全 suites と `headerExtensionIds` / `answerCodecs` / `codecHelpers` / `wptDummyMedia` / `wptBrowserConfig`、rtp `pbt:deep` 全 suites、`cd e2e && npm run ci`、`npm run sans-io:scriptc`、`npm run type && cd packages/webrtc && npm test` を実行し、すべて成功しました。PBT は各 `summary: 0 confirmed`（`headerExtensionIds` は 900 件）、webrtc 単体は 211 files / 6655 tests 通過（5 files skipped）。競合マーカーは残っていません。
- offer の有効・無効 extmap と `setCodecPreferences()` の変更を組み合わせ、answer の各 extmap が offer の同じ ID・URI に存在し、全件除外では空のままであることを `headerExtensionIds` PBT で確認しました。

## 判断理由

- **警告ではなく `TypeError` で拒否する理由**: 修正前は明示 ID が例外なく上書きされていたので、明示 ID に頼って動いている構成はありません。拒否で例外になるのは、意味のない ID を書いていた構成だけです。警告で受け入れると、衝突した片方を黙って振り直すことになり、今回と同じ種類の問題が残ります。同じ関数の既存の検証（`maxMessageSize` など）も例外で拒否しています。
- **同じ URI に kind ごとの別 ID を許す理由**: RFC 8285 / RFC 8843 が禁じているのは、1 つの ID を複数の URI に使うことだけです。Chrome 実機でも、この構成を受け入れて m-line ごとにその ID を返すことを E2E で確認しました。
- **14 を超える自動採番を拒否しなかった理由**: 拒否すると、ID を書いていない利用者のコンストラクタが新たに例外を投げるようになります。当初は別チケット候補としていた「one-byte header で送れない問題」は、追加要件（5 節）で two-byte header の送信を実装して解決しました。
- **two-byte をストリーム単位で選ぶ理由**: パケットごとに最小の形を選ぶと、同じストリームで one-byte と two-byte が混ざります。RFC 8285 は、受信者全員が `a=extmap-allow-mixed` で混在を扱えると分かっている場合以外の混在を禁じています。werift が自分で書く要素は混ぜません。ID 14 以下だけの構成は one-byte のままで、既存の送信バイト列は変わりません。転送要素を含む場合も、10 節で `a=extmap-allow-mixed` の交渉結果を反映し、未交渉ではストリーム全体を一つの形式に固定するようになりました（収まらない転送要素は省略）。交渉済みの場合だけ、収まらない転送要素のパケットを two-byte にできます。
- **compatibility option を追加しなかった理由**: 旧番号は明示 ID で再現できます（移行方法のテスト [packages/webrtc/tests/issue/googleMeetInterop.test.ts:289](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:289)）。そのため、新しい設定項目は増やしていません。
- **項目 3 を変えなかった理由**: werift は Chrome と同じく、狭める書き換え（codec の削除など）は受け入れ、足す書き換えは拒否します（[packages/webrtc/src/negotiation/offerMunging.ts:148](review-file:packages/webrtc/src/negotiation/offerMunging.ts:148)、RID は [:129](review-file:packages/webrtc/src/negotiation/offerMunging.ts:129)）。チケット本文には「W3C どおり全部拒否する」とありますが、これは v0.26.0 より前の記述です。Meet がする追加は、下流が自分の realm で受け入れています。

## レビュアーが確認すべき点・リスク

- **offer の extmap ID が変わる（Breaking）**: 対象は、ID を明示せず、audio と video の両方に同じ URI を置いた構成の offer だけです。answer は相手の ID を使うので変わりません（[packages/webrtc/src/transceiverManager.ts:1359](review-file:packages/webrtc/src/transceiverManager.ts:1359)）。片方の kind にしか extension がない構成も変わりません。次の利用者は影響を受けます。
  - RTP の extension を固定 ID で読むアプリ
  - ID を固定している SFU
  - SDP の文字列を検証するテスト

  影響を受ける場合は、旧 ID を `new RTCRtpHeaderExtensionParameters({ uri, id })` で明示すれば戻せます。
- **新しく `TypeError` になる構成**: 異なる URI に同じ ID を明示した構成と、1〜255 の整数でない ID（0・256 以上・4096〜4351・非整数）を明示した構成、`headerExtensions` に配列を渡した構成です。どちらもコンストラクタと `setConfiguration` で例外になります。
- **`setConfiguration` で `headerExtensions` を渡したときの扱い**: `deepMerge` は `headerExtensions` オブジェクトを丸ごと置き換えます。そのため、audio だけを渡すと video の設定は消えます。これは修正前からの挙動で、今回は変えていません。新しく変わったのは、残った URI の ID が以前の値を引き継ぐ点です。
- **RFC 3550 generic profile の転送（10 節）**: 汎用 profile の不透明な拡張ブロックは RFC 8285 の要素と同居できないため、転送時にストリームの RFC 8285 形式へ作り直され、汎用ブロックは送られません。MID / TWCC / abs-send-time は付与されます。汎用 profile の独自拡張をそのまま相手へ渡す用途には影響します。
- **再交渉時の ID 検査は未変更**: `assertStableHeaderExtensionIds` / `negotiatedHeaderExtensions` はコードを変えていません。下の property テストと negotiation-diff でも差分は出ていません。

## 検証結果

| 何を確かめたか | 実行したこと | 期待 | 結果 |
| --- | --- | --- | --- |
| 修正前に失敗し、修正後に通るか | 修正前の HEAD（c25fac7ef）の一時 worktree に新テストだけを置いて実行 | ID 系のテストが失敗する | 16 件中 10 件が失敗。RTX・Meet 形状・書き換え拒否の 6 件は修正前から通る（回帰の固定） |
| 移行方法 | 同じ worktree で、ID なしの構成の offer を出力 | audio 1〜3 / video 4〜6 | 一致。修正後に同じ ID を明示した構成と同じ出力になる |
| 型と単体 | `npm run type`、`npm run test:small`、`cd packages/webrtc && npm test`（197 ファイル） | 成功 | 成功 |
| 生成ドキュメント | `npm run doc` | 差分が TSDoc 分だけ | `doc/interfaces/PeerConfig.md` だけが変わった |
| 交渉の property | `cd packages/webrtc && npm run pbt:deep -- --baseline <develop 9e3a91b34>` | 0 confirmed | `0 confirmed, 0 pre-existing, 0 flaky` |
| develop との交渉差分 | `tools/negotiation-diff`（all 40 seeds、asymmetricPt / asymmetricFeedback 各 15 seeds） | 差分 0 | regressions 0・divergences 0・transceiver state differences 0 |
| Chrome 実機 | `cd e2e && npm run ci`（Chromium） | 新規 E2E を含めて成功 | 32 ファイル全通過、DTLS suite も通過 |
| 受け入れテスト | `tests/media/acceptance.test.ts` を 10 回連続で実行、実装を 6 か所壊して実行、修正前リビジョンで実行 | 通過 / 全箇所で失敗 / ID の 2 件が失敗 | 期待どおり |
| 解説作成時の再確認 | HEAD（42e0e8d4f）で `googleMeetInterop.test.ts` と `sourceTestLinks.test.ts` を実行 | 成功 | 17 件通過 |
| 追加要件 2.6（two-byte 送信と範囲外 ID） | queue で `npm run doc`、rtp `npm test`、webrtc `type` + `npm test`、`npm run type`、`npm run test:small`、`import-test` の `test:types`、rtp `pbt:deep`。Chrome E2E は `headerExtension` と `rtx` の 2 ファイル | 成功 | すべて exit 0。E2E 6 件通過（`twoByte` variant で Chrome が two-byte の transport-cc を読んで feedback を返す） |
| 再レビュー対応（6 節） | queue で `npm run format`・`npm run doc`・`npm run type`・webrtc `npm test`、`@internal` 付与後に `npm run doc`・webrtc `type` / `build`・`import-test` の `test:types`・webrtc `pbt:deep`（baseline なし）。修正を 2 か所外す変異 | 成功 / 変異で新テストが失敗 | すべて exit 0（webrtc 198 ファイル・6009 件通過、`summary: 0 confirmed`）。変異は 2 つとも検出。negotiation-diff・E2E は未実行 |
| 2 回目の再レビュー対応（7 節） | queue で `npm run format`・`npm run doc`・`npm run type`・`npm run test:small`・webrtc `build`・`import-test` の `test:types`・webrtc `pbt:deep`（既定と `headerExtensionIds`）・rtp `pbt:deep`（baseline なし）。変異 4 種 | 成功 / 変異で失敗 | すべて失敗なし（`summary: 0 confirmed` が 3 回）。変異は 4 種とも検出。negotiation-diff・E2E は未実行 |
| 4 回目の再レビュー対応（9 節） | queue で `npm run type`・`npm run test:small`、webrtc / rtp の `pbt:deep`（全 suites）、`cd e2e && npm run ci`、`npm run sans-io:scriptc`。最終調整後の対象テスト（webrtc 580 件・rtp 409 件）。変異 2 種 | 成功 / 変異で失敗 | すべて exit 0（pbt は両方 `summary: 0 confirmed`、E2E 113 秒、scriptc は 187 marked・coverage blockers 0・lib archives 成功）。変異は 2 種とも検出。`doc:check` は worktree に未コミットの生成物があるため差分検出で失敗（`npm run doc` は再生成済み）。Firefox・negotiation-diff・実 Meet は未実行 |
| 5 回目の再レビュー対応（10 節） | queue で `npm run type && npm run test:small`、webrtc / rtp の `pbt:deep`（全 suites）、`cd e2e && npm run ci`、`npm run sans-io:scriptc`。個別の対象テスト（webrtc 585 件・rtp 409 件）。`npm run doc` | 成功 | すべて exit 0（type / test:small 成功、pbt は両方 `summary: 0 confirmed`、E2E 成功、scriptc 187 marked・coverage blockers 0・lib archives 成功）。Firefox・negotiation-diff・実 Meet は未実行 |

上の重いスイート（type 〜 Chrome E2E）は、コミット 83e1b67d6 より前の作業ツリーで実行しました。対象の `peerConfig.ts`・新テスト・E2E ファイルは、実行開始より前に最終形になっていて、その後は変わっていません。

未確認の事項:

- **Firefox E2E**: ローカルでは実行していません。CI の `firefox-e2e` ジョブで確認されます。
- **追加要件 2.6 の範囲**: 全件の `npm run e2e`、webrtc の `pbt:deep`、negotiation-diff は 2.6 の後に再実行していません。Chrome 以外のブラウザが two-byte を読むことも未確認です。
- **`pbt:deep` の範囲**: 実行したのは webrtc だけです。ice / dtls / rtp / sctp は変更していないためです。
- **Meet の実 SDP**: 認証が必要な外部サービスなので、自動テストでは取得できません。extmap に direction が付くかどうかなど、Meet 固有の形は未確認です。テストは Chrome 実機と同じ番号の合成フィクスチャで代用しています。
- **範囲外の 3 件**: `ssltcp` candidate の拒否、通話中のマイク track 終了、既定コーデックへの RTX 追加です。別チケット候補として判断を記録しただけで、チケットは作っていません（4 件目だった「自動 ID が 14 を超える件」は 5 節で解決）。
