---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.3 断片再構成の堅牢化と hybrid ClientHello"
  dock: right
  baseCommit: 7b142c36bc69c2ef71c79238ae8dfe3b27bdc248
---
# DTLS 1.3: 断片再構成の堅牢化と hybrid ClientHello の相互運用性

## 1. 概要

DTLS 1.3 エンジンの断片再構成を、DTLS 1.2 で堅牢化済みの `HandshakeReassembler` に一本化しました。正当な相手が同じ断片を何度再送しても、接続が fatal alert で切れなくなります。

あわせて、`"hybrid-preferred"` の werift client は最初の ClientHello（CH1）に X25519 の key_share だけを載せるようにしました。CH1 は 1 datagram（約 250 B）に収まり、断片化された CH1 を拒否するサーバ（wolfSSL の既定など）とも接続できます。サーバが hybrid を望むときは HelloRetryRequest（HRR）で要求します。

Playwright は 1.65.2（Chromium 159 / Firefox 159）に更新しました。ブラウザ更新による差分を切り分けるため、最初に独立したコミットで入れています。

## 2. 修正前の問題と修正後の仕組み

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before: 重複断片で切断</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="Before flow">
<rect x="10" y="10" width="280" height="36" rx="6" fill="#eee" stroke="#888"/><text x="20" y="33" font-size="12">暗号化レコード（同じ断片の再送）</text>
<path d="M150 46v20" stroke="#888" marker-end="url(#a)"/>
<rect x="10" y="66" width="280" height="36" rx="6" fill="#eee" stroke="#888"/><text x="20" y="89" font-size="12">reassemble: parts.push（重複も数える）</text>
<path d="M150 102v20" stroke="#888"/>
<rect x="10" y="122" width="280" height="36" rx="6" fill="#fadbd8" stroke="#c0392b"/><text x="20" y="145" font-size="12">parts.length &gt;= 64 → throw</text>
<path d="M150 158v20" stroke="#c0392b"/>
<rect x="10" y="178" width="280" height="50" rx="6" fill="#fadbd8" stroke="#c0392b"/><text x="20" y="198" font-size="12">failAuthenticatedHandshake</text><text x="20" y="215" font-size="12">→ fatal alert で切断</text>
</svg></div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After: 範囲をマージして捨てるだけ</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="After flow">
<rect x="10" y="10" width="280" height="36" rx="6" fill="#eee" stroke="#888"/><text x="20" y="33" font-size="12">暗号化レコード（同じ断片の再送）</text>
<path d="M150 46v20" stroke="#888"/>
<rect x="10" y="66" width="280" height="36" rx="6" fill="#d5f5e3" stroke="#1e8449"/><text x="20" y="89" font-size="12">HandshakeReassembler.addFrom</text>
<path d="M150 102v20" stroke="#888"/>
<rect x="10" y="122" width="280" height="36" rx="6" fill="#d5f5e3" stroke="#1e8449"/><text x="20" y="145" font-size="12">受信済み範囲 ranges をマージ（重複は数えない）</text>
<path d="M150 158v20" stroke="#1e8449"/>
<rect x="10" y="178" width="280" height="50" rx="6" fill="#d5f5e3" stroke="#1e8449"/><text x="20" y="198" font-size="12">上限超過・不一致は「その断片だけ」破棄</text><text x="20" y="215" font-size="12">レコードは ACK しない → 相手が再送</text>
</svg></div>
</div>

図: 同じ「重複断片を含む再送」が、修正前は上限 64 に数えられて切断に至り、修正後は範囲のマージで吸収されます。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before: CH1 が 2 datagram</b>
<svg viewBox="0 0 300 150" width="100%" role="img" aria-label="Before ClientHello">
<rect x="10" y="10" width="135" height="40" rx="6" fill="#fadbd8" stroke="#c0392b"/><text x="18" y="35" font-size="11">CH1 断片 1/2</text>
<rect x="155" y="10" width="135" height="40" rx="6" fill="#fadbd8" stroke="#c0392b"/><text x="163" y="35" font-size="11">CH1 断片 2/2</text>
<text x="10" y="75" font-size="12">key_share: X25519MLKEM768 + X25519（約 1.5 KB）</text>
<text x="10" y="100" font-size="12" fill="#c0392b">断片化 CH1 を拒否するサーバとは接続不可</text>
</svg></div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After: CH1 は 1 datagram</b>
<svg viewBox="0 0 300 150" width="100%" role="img" aria-label="After ClientHello">
<rect x="10" y="10" width="135" height="40" rx="6" fill="#d5f5e3" stroke="#1e8449"/><text x="18" y="35" font-size="11">CH1（約 250 B）</text>
<text x="10" y="75" font-size="12">supported_groups: hybrid 先頭 / share: X25519 のみ</text>
<text x="10" y="100" font-size="12" fill="#1e8449">hybrid 非対応 → HRR なし / hybrid 優先 → HRR で CH2</text>
</svg></div>
</div>

図: クライアントが送る key_share を減らし、CH1 を MTU 内に収めます。hybrid を望むサーバだけが HRR で 1 往復を足します。

## 3. 主要変更

### 3.1 再構成の共通化

- `HandshakeReassembler` に 1.3 向けの options を追加しました: [packages/dtls/src/record/message/reassembler.ts:126](review-file:packages/dtls/src/record/message/reassembler.ts:126)。`onFull: "refuse-new"` / `lifetimeFrom: "create"` / `onInvalidFragment: "drop-fragment"` と、送信元ごとの受信バイト数を記録する `addFrom` です。変更の核は [packages/dtls/src/record/message/reassembler.ts:215](review-diff:packages/dtls/src/record/message/reassembler.ts:215) です。
- 1.3 側の上限定義は [packages/dtls/src/engine/v1_3/types.ts:64](review-diff:packages/dtls/src/engine/v1_3/types.ts:64) の `DTLS13_REASSEMBLER_OPTIONS` に集約しました。以前の `MAX_FRAGMENTS_PER_MESSAGE`（parts 数）は、重複を数えない `MAX_FRAGMENT_RANGES_PER_MESSAGE` に置き換えています。
- 独自の `fragmentBuffer` Map と自前の `reassemble` は削除し、[packages/dtls/src/engine/v1_3/connection-base.ts:253](review-diff:packages/dtls/src/engine/v1_3/connection-base.ts:253) の `reassembler` を使います。呼び出しは [packages/dtls/src/engine/v1_3/record-rx.ts:1074](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:1074) です。

### 3.2 破棄した断片の回収（レビュー指摘への対応）

- 不一致・範囲数超過の断片は、その断片だけを捨てます。すでに受信済みで相手が ACK 済みとみなすバイトは残します（`dropInvalid`、[packages/dtls/src/record/message/reassembler.ts:370](review-diff:packages/dtls/src/record/message/reassembler.ts:370)）。
- 1 レコード内に捨てた断片があれば、そのレコードを ACK しません。anti-replay の受信済み記録も消し、同じレコード番号での再送が再処理されるようにしました。[packages/dtls/src/engine/v1_3/record-rx.ts:249](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:249) と [packages/dtls/src/record/antiReplayWindow.ts:88](review-diff:packages/dtls/src/record/antiReplayWindow.ts:88) です。
- 長さ 0 の断片（未処理メッセージの一部）は「捨てた断片」として数えません。バッファするものがないので、そのまま受理して同じレコードの ACK を妨げないようにしました（2 回目の指摘への対応）: [packages/dtls/src/engine/v1_3/record-rx.ts:906](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:906)。
- 断片ヘッダの構造検証（長さ上限・本体長・範囲）は、処理済みメッセージの判定より前に行います（`assertFragmentHeader`）。認証済みレコードの矛盾したヘッダは従来どおり fatal です。

### 3.3 hybrid ClientHello

- [packages/dtls/src/cipher/tls13/keyExchange.ts:215](review-diff:packages/dtls/src/cipher/tls13/keyExchange.ts:215) の `initialKeyShareGroups` を変更しました。hybrid 先頭で classic が続く場合は、最初の classic の share だけを送ります。hybrid のみ（required）は 1 share、classic のみは従来どおりです。
- 公開オプション `keyShareGroups` を追加しました（[packages/dtls/src/socket.ts:2367](review-file:packages/dtls/src/socket.ts:2367)）。検証は [packages/dtls/src/cipher/tls13/keyExchange.ts:178](review-diff:packages/dtls/src/cipher/tls13/keyExchange.ts:178) の `assertDtls13KeyShareGroups` で行います（空・重複・`namedGroups` 外・未対応ランタイムの hybrid は constructor で throw）。server では検証するだけで使いません。
- **2 回目のレビュー指摘への対応（reviewIteration 2）**: `keyShareGroups` は `namedGroups` の順序を保つ部分列（間が空いてもよい）でなければならないようにしました。RFC 8446 §4.2.8 は key_share を supported_groups と同じ順序にするよう求めており、逆順を送ると相手が `illegal_parameter` で中断してよいためです。逆順は constructor で throw します。JSDoc と changelog も合わせました。
- dual-stack（`[1.3, 1.2]`）の cookie ClientHello も同じ規則を使い、MTU 内の 1 datagram に収めます（[packages/dtls/src/client.ts:897](review-diff:packages/dtls/src/client.ts:897)）。
- `PeerConfig.dtls` の JSDoc を更新しました: [packages/webrtc/src/api/peerConfig.ts](review-diff:packages/webrtc/src/api/peerConfig.ts)。

### 3.4 Playwright 1.65.2 と E2E

- `playwright` を 7 か所のうち 6 か所で `^1.65.2` に更新しました（package.json と各 lock）。mediasoup interop は未更新です（5 節）。
- Firefox 159 は既定で hybrid の share を送らないため、E2E の期待値を更新しました: [e2e/tests/datachannel/hybridKeyExchange.test.ts](review-diff:e2e/tests/datachannel/hybridKeyExchange.test.ts)。werift が client の `hybrid-preferred` は x25519 になります。
- テストは [packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts](review-file:packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts)、[packages/dtls/tests/e2e/self13_fragment_duplicates.test.ts](review-file:packages/dtls/tests/e2e/self13_fragment_duplicates.test.ts)、[packages/dtls/tests/e2e/self13_hybrid.test.ts](review-file:packages/dtls/tests/e2e/self13_hybrid.test.ts) などを追加・更新しています。

## 4. 判断理由

- **再構成の共通化**: 1.2 で実績のある範囲マージ、重なりの一致検査、上限処理を再利用します。1.3 だけ別実装にすると、重複の扱いが再びずれます。
- **満杯時は新規を拒否**（`refuse-new`）: 認証前の server で、偽装した送信元が正当な CH の部分エントリを追い出せないようにします。`self13_server_preauth_dos.test.ts` の前提を変えません。
- **上限超過でも alert を出さない**: DTLS 1.2 と同じ方針です。ただし本文の構造矛盾は、認証済みレコードでは従来どおり fatal にします。
- **Firefox の期待値を x25519 にした理由**: NSS は client が share を送ったグループをそのまま使います（Firefox 157 で実測）。`PeerConfig.dtls` に CH1 の share を選ぶ公開オプションを加えず、`keyShareGroups` は dtls パッケージの低レベルオプションにとどめました。`hybrid-required` を使えば、この方向でも post-quantum にできます。
- **ticket の 2.2 で決めた方針**: チケットの実施結果（7 節）に沿っています。

## 5. レビュアーが確認すべき点・リスク

- **挙動の変更**: `hybrid-preferred` の werift client と hybrid を望むサーバの間に、HRR の 1 往復が増えます。werift 同士と Chromium が対象です。Firefox が server のときは X25519 のままです。
- **公開 API**: `keyShareGroups`（werift-dtls のオプション）が増えました。PeerConfig の JSDoc 変更に合わせて `doc/` を再生成済みです。
- **ACK の厳格化**: 断片を 1 つでも捨てたレコードは ACK しません。相手が再送を続ける間、再処理されます。再送タイマーとの相互作用を見てください。
- **changelog**: v0.29.4 は未リリース扱いで節を書き直しました。マージ前に、v0.29.4 が公開済みになっていないか確認が必要です。
- **keyShareGroups の順序制約**: 既存の呼び出しが逆順の `keyShareGroups` を渡していると、constructor が throw するようになります（このオプションはこのチケットで追加したため未リリースの利用者には影響しませんが、公開前に確認してください）。
- **未実施**: mediasoup interop の `npm run test:browser` は実行していません（チケット 7.1 の記載どおり）。

## 6. 検証結果

チケットの実施結果（7 節）の記載です。このドキュメントの作成時には再実行していません。

| 項目 | 結果 |
| --- | --- |
| `cd packages/dtls && npm run type && npm test`（`cb62bcbd4`） | type OK、151 files / 1717 passed |
| `npm run type` / `npm run test:small` | ともに exit 0 |
| `npm run doc` → `npm run doc:check` | exit 0 |
| `npm run build` → `npm run test:types --workspace import-test` | exit 0 |
| `npm run test:boringssl:docker` | 15 passed |
| `npm run e2e`（Chrome / DTLS） | Chrome 81 passed、DTLS 41 passed |
| `npm run sped:ci` | 8 passed |
| `npm run firefox:record` | 72 passed / 0 failed / 9 skipped（`e2e/firefox-runs/20261204T043208Z-f03d8f2e1-dirty.json`） |
| examples / rtp / ice-server / turn-loopback の各ブラウザ系 | 70 / 3 / 4 / 3 passed |
| `npm run pbt:deep --workspace packages/dtls -- --baseline` | 確定失敗 0。1 シャードが高負荷で flaky、単独再実行と branch・基準の 15 回実行で 15/15 pass |

最終コミット `56c726341` は、破棄断片の回収と ACK の扱いに関する修正とテストです。

### 2 回目のレビュー（reviewIteration 2、headCommit `7b142c36b`）で追加した変更

| 変更 | テスト | 結果（チケット 7.2 の記載） |
| --- | --- | --- |
| `keyShareGroups` の順序検査 | [packages/dtls/tests/cipher/tls13/keyExchange.test.ts](review-file:packages/dtls/tests/cipher/tls13/keyExchange.test.ts)（逆順 2 件の拒否、非連続・連続・単独の部分列の受理）、[packages/dtls/tests/e2e/self13_hybrid.test.ts](review-file:packages/dtls/tests/e2e/self13_hybrid.test.ts)（DtlsClient / DtlsServer の constructor が throw） | 追加 5 件は修正前の `54f7df18c` で失敗し、修正後に pass（一時 worktree で確認） |
| 長さ 0 の部分断片を含むレコードの ACK | [packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts](review-file:packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts)「a record with an empty fragment of a partial message is ACKed」 | 同上 |

この 2 回目の変更後のテスト・型検査・doc の実行結果は、このドキュメントの作成時には再実行していません。チケットファイルに記録された結果を転記しています。

残りの残余リスク（拒否した暗号化レコードが 64 件の replay window の外に出た後の同番号再送、送信元 65 以上の先行受信量が予算に入らないこと、epoch 0 の枠の先取りと 30 秒失効）は変えていません。別件として、DTLS 1.3 の再送がレコード番号を振り直さないため、64 レコードを超えるフライトで前半のレコードを失うと止まる問題が残っています（別チケット候補、チケット 7.2）。
