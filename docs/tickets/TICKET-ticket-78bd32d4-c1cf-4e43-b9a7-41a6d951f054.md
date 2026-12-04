# [DTLS 1.3] 断片の再構成の堅牢化と、hybrid ClientHello の相互運用性

親: X25519MLKEM768 チケット（#572、ticket 3249f87e）。Pion DTLS メンテナの記事「How hard could implementing DTLS 1.3 possibly be?」（https://joturk.net/posts/dtls 、2026-11-06）の論点をもとに werift を監査した結果のうち、記事の 4・5 番に当たる 2 件を扱う。

> **調査基準リビジョン**: `731be56bd`（このチケットブランチの HEAD。コードは監査時の `e4b122fdb` と同じ）。以下の行番号はこのリビジョンの値。
> 3 つのパートで構成する。**パート 0（Playwright の最新化）を最初に単独のコミットで入れ**、ブラウザの更新による差分を werift の変更と切り分ける。続けてパート 1（再構成）、パート 2（hybrid ClientHello）の順に入れる。パート 1 を先に入れると、パート 2 で CH2 が断片化される経路（HRR 後の hybrid CH）の土台が安定する。

---

## 1. 目的と背景

### 目的
1. **DTLS 1.3 の再構成**: 正当な相手が送った重複断片・再送で接続が切れないようにする。上限は DoS 耐性のために残すが、超えたときは「そのメッセージを捨てる」にとどめ、接続を fatal alert で切らない（DTLS 1.2 の `HandshakeReassembler` と同じ方針）。
2. **hybrid ClientHello の相互運用性**: `"hybrid-preferred"` の werift client が、断片化された最初の ClientHello（CH1）を受け付けないサーバ（wolfSSL のデフォルト、組み込み機器に多い）とも接続できるようにする。あわせて、dual-stack（`[1.3, 1.2]`）+ hybrid の cookie ClientHello を MTU 内に収める。
3. **Playwright の最新化**: ブラウザ E2E を、現行の stable に近いブラウザ（Firefox 159 / Chromium 159）で実行する。Playwright 1.64.1 の Firefox 157 は、hybrid の share を送る古い既定のままで、現行の Firefox（158 以降）と動作が違う（3.4 の 1）。

### 背景
- 記事の 4 番（断片の再構成）: OpenSSL 系の実装（OvenMediaEngine）は 256 B の小さい断片を使う。ロスと再送が重なると同じ断片が何度も届く。
- 記事の 5 番（hybrid CH の大きさ）: Pion は素の X25519 の share を先に置き、サーバが PQ を望むときだけ HelloRetryRequest（HRR）で ML-KEM を求めてもらう方式にした（pion/dtls PR #1289 / #1292）。理由は wolfSSL がデフォルトで断片化された CH1 を拒否するため。early data を使うクライアントだけは ML-KEM を先にする（werift は 0-RTT を送らないので該当しない）。
- Firefox も 158（2026-10）で、WebRTC の ClientHello に ML-KEM の share を載せるのをやめた（bug 2047968。大きい ClientHello が TURN relay だけの経路でハンドシェイクを止めたため）。hybrid は supported_groups に載せるだけになっている（`packages/dtls/tests/e2e/boringssl/README.md` の Firefox 節）。

---

## 2A. パート 0: Playwright の最新化（ユーザー依頼で追加）

### 2A.1 現状（2026-12-04 に確認）

| 項目 | 値 |
| --- | --- |
| 使用中 | `playwright` 1.64.1（lock の解決値。範囲は `^1.64.1`）→ Chromium 156.0.8078.4（revision 1248）、Firefox 157.0（1555） |
| 最新 | `playwright` **1.65.2**（npm の `latest`）→ **Chromium 159.0.8154.6（1255）、Firefox 159.0（1572）**、WebKit 27.2 |
| `@vitest/browser-playwright` | 5.0.5（`vitest` 5.0.5 に固定）。peerDependencies は `playwright: "*"` なので、Playwright だけを上げられる。vitest（最新 5.1.2）は**このチケットでは上げない** |

`playwright` を宣言している場所（それぞれ lock を持つ。`doc/_media/...` は生成物なので `npm run doc` で再生成する）:

| 場所 | 宣言 | lock | 実行経路 |
| --- | --- | --- | --- |
| ルート `package.json:66` | `^1.64.1` | `package-lock.json`（workspaces: `packages/*`, `examples/*`, `import-test`） | `npm run install:browsers`（`scripts/install-playwright-browsers.js`） |
| `e2e/package.json:50` | `^1.64.1` | `e2e/package-lock.json` | `npm run e2e`（Chrome）、DTLS / SPED スイート、`firefox-e2e` job |
| `examples/e2e/package.json:19` | `^1.64.1` | ルートの lock（workspace） | `npm run examples:e2e` |
| `packages/ice-server/chrome-e2e/package.json:18` | `^1.64.1` | 自前の lock | `packages/ice-server` の `npm test` |
| `examples/turn-loopback/chrome-e2e/package.json:16` | `^1.64.1` | 自前の lock | `examples/turn-loopback` の `chrome-e2e` |
| `packages/rtp/browser-e2e/package.json:14` | `^1.64.1` | 自前の lock | CI「RTP browser smoke test」（`npm run test:browser --workspace packages/rtp`） |
| `integration/werift-mediasoup-interop/package.json:27` | `1.55.1`（固定） | 自前の lock | CI の mediasoup interop job（`npm run install:browsers && npm run test:browser`、Chromium だけ） |

CI（`.github/workflows/nodejs.yml`）: `build` job が `npm run install:browsers` で Chromium を入れる。`firefox-e2e` job は `e2e` の Playwright で `npx playwright install --with-deps firefox` を実行し、`PLAYWRIGHT_BROWSERS_PATH` を `e2e/node_modules/.cache/ms-playwright` にしている。どちらもブラウザの revision を Playwright の版から決めるので、**workflow の変更は要らない**（revision を直書きしている箇所はない）。

### 2A.2 実装内容

1. 上の 7 か所の `playwright` を `^1.65.2` にする（mediasoup interop も固定の `1.65.2` にそろえる。固定にしている理由が AGENTS.md / README にあれば従い、なければ他と同じ範囲指定にする）。各 lock を更新する（AGENTS.md Do 10 の `npm install --prefer-offline --no-audit --no-fund --no-update-notifier`）。lock の差分は `playwright` / `playwright-core` に限る。
2. `npm run install:browsers`（ルート）と `cd e2e && npx playwright install firefox` で新しいブラウザを入れる。ハーネスごとのキャッシュ（`*/browsers-path.js`、`ensure-browser.js`）が新しい revision を入れることを確認する。
3. **最初に、werift の変更なし（パート 0 だけ）で全ブラウザ系スイートを回し**、ブラウザの更新だけで起きる差分を洗い出す。
   - Chrome: `npm run e2e`、DTLS スイート（`cd e2e && npm run dtls:prod` 相当）、SPED スイート（`npm run sped:ci`。`e2e/tests/dtls/chromiumLaunch.ts` の `--force-fieldtrials=WebRTC-IceHandshakeDtls/Enabled/` が Chromium 159 でも効くこと）。
   - Firefox: `cd e2e && npm run firefox:record`（現在の記録 `e2e/firefox-runs/20261129T072821Z-057e72960.json` は 68 passed / 0 failed / 9 skipped）。`firefoxUnsupported` / `firefoxKnownIssue` の skip 理由が Firefox 159 でも成り立つかを見直す（例: renomination、late trickle、H.264 の有無）。新たに通るようになったものは skip を外し、新たに落ちるものは原因を調べる。
   - その他: `npm run examples:e2e`、`npm run test:browser --workspace packages/rtp`、`packages/ice-server` の `chrome-e2e`、`examples/turn-loopback` の `chrome-e2e`、mediasoup interop の `npm run test:browser`。
4. ブラウザの更新で落ちたテストは、werift の不具合なら直し（AGENTS.md「Fix root causes」）、ブラウザ側の仕様変更なら期待値と理由のコメントを更新する。範囲が大きくなる不具合は別チケットに切り出し、このチケットにはその判断と記録を残す（skip で黙らせない）。
5. ブラウザの版を書いている現行のドキュメント・コメントを更新する（履歴である changelog の過去の節、過去のチケット、`reviews/` は書き換えない）。
   - `docs/security/post-quantum.md:11, :250` / `post-quantum.ja.md:8, :202`（確認環境と相互運用の表）
   - `packages/dtls/README.md:127`、`packages/dtls/tests/e2e/boringssl/README.md`（Browser E2E の節。「Playwright Chromium 156」「Playwright Firefox 157」）
   - `e2e/tests/dtls/fixture.ts:160`（「Chromium 156」）、`e2e/tests/datachannel/hybridKeyExchange.test.ts` の冒頭コメント
   - `packages/webrtc/tests/webidlConversion.test.ts:164` などテストのコメントにある版は、内容が 159 でも正しいかを確かめてから直す（確かめていないものは版を残す）。

### 2A.3 hybrid の E2E との関係

- Firefox 159 は、既定で hybrid の share を送らない（Firefox 158 以降の既定 `media.webrtc.send_mlkem_keyshare = false`。実装時に Firefox 159 で `about:config` 相当の値を確かめる）。したがって **3.4 の 1 で計画していた `vitest.firefox.config.mts` への pref の追加は不要**になる。Playwright を上げれば、werift が DTLS server の方向で「Firefox が X25519 の share だけを送り、werift が HRR で hybrid を求める」経路が既定のまま試験される。
- 3.4 の 1 で決めた Firefox の期待値は、pref の値にかかわらず変わらない。werift client が X25519 の share だけを送ると、NSS は hybrid を優先していても share のある X25519 を使う（Firefox 157 の既定で実測済み）。werift server は自分の優先順位で hybrid を選ぶ（share があればそのまま、なければ HRR）。
- **パート 0 だけを入れた時点**（werift client はまだ 2 share）で、`e2e/tests/datachannel/hybridKeyExchange.test.ts` の「`hybrid-preferred`、werift が DTLS client」は Firefox 159 で x25519 になり失敗する見込み（3.4 の表の「Firefox 158 の既定を再現 / 現行」と同じ条件）。パート 0 のコミットで、この 1 件の Firefox の期待値を x25519 に変える（理由: Firefox 158 以降はサーバとしても X25519 を優先する）。パート 2 の後も同じ期待値なので、二度手間にはならない。

---

## 2. パート 1: DTLS 1.3 で、正当な相手が送った重複断片が接続を切る（重要）

### 2.1 現状（コードで確認済み）

| 箇所 | 内容 |
| --- | --- |
| `packages/dtls/src/engine/v1_3/types.ts:33-38` | `MAX_HS_MESSAGE_BYTES = 64 KiB`、`MAX_FRAGMENT_BUFFER_MESSAGES = 8`、`MAX_FRAGMENT_BUFFER_BYTES = 128 KiB`、`MAX_FRAGMENTS_PER_MESSAGE = 64`、`FRAGMENT_TTL_MS = 30_000` |
| `engine/v1_3/connection-base.ts:245-261` | `fragmentBuffer: Map<string, { parts, total, createdAt, coveredBytes, rxBytesByPeer }>` と `fragmentBufferBytes`。`rxBytesByPeer` は断片化された CH への返答の anti-amplification 予算に使う。現状は「parts 数 ≤ 64」で間接的に上限がかかっている |
| `engine/v1_3/record-rx.ts:974-1080` `reassemble` | 次の問題がある |
| 〃 :997 | 完全な 1 メッセージ（offset 0・全長）の高速経路は、同じメッセージの部分エントリを**削除しない** |
| 〃 :1003 | キーは `${msg_type}:${message_seq}:${length}` で、**epoch を含まない**（1.2 の `reassembler.ts:120` は `${epoch}:...` を含む） |
| 〃 :1006-1011 | 未完了メッセージが 8 個、または合計 128 KiB を超えると **throw** |
| 〃 :1023-1025 | `entry.parts.length >= 64` で **throw**。**完全に同じ断片も parts に push される**（:1043）ので、重複が上限に数えられる |
| 〃 :1028-1041 | 重なり部分のデータ不一致で **throw** |
| 〃 :1053-1064 | 毎回 `Uint8Array(total)` を作って全 parts を走査する（O(parts × bytes)。重複が多いと無駄が大きい） |
| `record-rx.ts:858` → :922 | 再構成（:858）が、処理済みメッセージの重複判定（`enqueueHandshake` の `seq < nextReceiveSeq`、:922）より**前**に走る。処理済みメッセージの断片がバッファに入り、TTL（30 秒）まで残る。完了したメッセージの遅れた断片もエントリを作り直す |
| `record-rx.ts:286-293` | 上の throw は、暗号化レコード（`rec.kind === "ciphertext"`）では `failAuthenticatedHandshake` に進み、**fatal alert で切断**される。epoch 0 の平文では :295-321 の正規表現に一致しないので、ログを出して破棄される（DoS 面では現状でも切断しない） |
| `record-rx.ts:938-943` | 順序が入れ替わった完全メッセージが 32 個を超えると throw（`handshake inbox overflow`）。正当なフライトでは届かない値なので本チケットでは変えないが、ACK や再送の扱いを変えるときに巻き込まないこと |

- 再現（監査時の一時スクリプト）: 接続済みの 1.3 の組で、正しく暗号化した同じ断片を 70 回送ると、サーバが「fragment buffer: too many fragments for one message」で `HandshakeFailure` を送って切断した。
- 現実に起こる条件: 小さい断片（256 B）× ロス × 数回の再送。例: Certificate が 15 断片で 5 回再送されると 64 を超える。hybrid（CH 約 1.5 KB、SH 約 1.2 KB）や ML-DSA の証明書で断片数はさらに増える。処理済みの断片が残る問題は、上限 8 メッセージを再送フライトで埋めて「too many incomplete messages」による切断も起こしうる。
- DTLS 1.2 側（`src/record/message/reassembler.ts`、`socket.ts:146` で使用）はすでに堅牢化済み（changelog の「DTLS handshake fragments are reassembled only once every byte was received」）: 受信済みバイト範囲（`ranges`）をマージし、重複は数えず、不一致・上限超過はそのメッセージを破棄して黙って捨てる。上限は 16 メッセージ / 256 KiB / 256 範囲 / 60 秒（最終更新から）。

### 2.2 実装方針

**推奨: `HandshakeReassembler` を 1.2 / 1.3 で共通化する。** 範囲のマージ、重なりの一致検査、上限の扱いを 1 か所にまとめ、1.3 固有の要件は options で切り替える。1.3 の `fragmentBuffer` の Map と `reassemble` の自前実装は削除する。

1. **共通化する部分**（`src/record/message/reassembler.ts`）
   - 受信済み範囲 `[start, end)` を記録し、隣接・重複する範囲をマージする（既存の `mergeRange`）。完全な重複は範囲を増やさない。上限は「断片数」ではなく「範囲数」（`maxRangesPerMessage`）で数える。
   - 重なり部分の不一致、範囲数の超過は、そのメッセージを破棄して `undefined` を返す（例外にしない）。
   - 完全な 1 メッセージが届いたら、同じキーの部分エントリを削除する（1.2 では実装済み、:136-139）。
   - キーは `${epoch}:${msg_type}:${message_seq}:${length}`。
   - 被覆判定は範囲が 1 つで `[0, length)` かどうかで行い、毎回の全走査（O(parts × bytes)）をやめる。
2. **1.3 のために options に足すもの**
   - **満杯時の方針**: 1.2 は最古のエントリを追い出す（`evictOldest`）。1.3 は新しいエントリを拒否する（現在の動作）。認証前の server（epoch 0、送信元未検証）で偽装した送信元が正当な CH の部分エントリを追い出せないよう、**1.3 では「新規を拒否して黙って捨てる」を維持する**（例: `onFull: "evict-oldest" | "refuse-new"`）。`self13_server_preauth_dos.test.ts` の前提を変えないこと。
   - **TTL の起点**: 1.3 は作成時刻（`createdAt`）から 30 秒、1.2 は最終更新から 60 秒。1.3 は作成時刻のままにする（断片を少しずつ送り続けてエントリを延命させる攻撃を防ぐ）。`fragment_ttl.test.ts` はエントリの時刻を直接書き換えているので、`now` の注入（既存の `HandshakeReassemblerOptions.now`）で書き直す。
   - **送信元ごとの受信バイト数**（anti-amplification 用）: 現在の `rxBytesByPeer` / `currentMessagePriorRxBytes` / `currentDatagramFragmentRxBytes`（`connection-base.ts:352-358`、`record-rx.ts:1044-1048, 1067-1072`）の意味を変えずに移す。重複断片も実際に受信したバイトなので、予算には数えてよい（RFC 9147 §5.2 の「受信したバイト数」）。ただし **parts 数による間接的な上限がなくなるので、送信元の数に独立した上限**（例: 64）を設け、超えた送信元は記録しない。`add()` の戻り値（完成したメッセージ）に「この送信元が以前の datagram で送ったバイト数」を添える形（または engine 側から引ける getter）にし、1.2 の呼び出し元（`socket.ts`）は影響を受けないようにする。
   - 上限値は 1.3 の既存値（8 / 128 KiB / 64 / 64 KiB / 30 秒）を options で渡す。共通化しても 1.2 の値（16 / 256 KiB / 256 / 60 秒）は変えない。
3. **engine 側の変更**（`engine/v1_3/record-rx.ts`。`this: Dtls13Host` の関数のままにし、継承を足さない）
   - `reassemble` は reassembler への委譲だけにする。`host.ts:112-113` の `evictExpiredFragments` / `reassemble` の型と `connection.ts:110-111` の割り当ても合わせる。reassembler のインスタンスは `Dtls13ConnectionBase` のフィールドに持つ（module state 禁止）。close / restart（ICE restart の世代切り替え）で `clear()` する。既存の `fragmentBuffer` / `fragmentBufferBytes` を参照しているテスト（`fragment_ttl.test.ts` など）は reassembler の `size` / `bufferedBytes` で書き直す。
   - **処理済みメッセージの断片はバッファに入れない**: `processHandshakeRecord`（:850-862）で、`hs.message_seq < this.nextReceiveSeq` の断片は再構成せず、`enqueueHandshake` の重複時と同じ再 ACK の判断だけを行う。**例外**: 未関連付けの server が `wait_client_hello` で受ける新しい CH1（`enqueueHandshake` :905-920 の rewind 条件）は、別の送信元からの新しい試行なので再構成に回す。
   - 再 ACK は 1 datagram につき 1 回にまとめる（同じ datagram に重複断片が多数入っていても ACK を量産しない）。
   - 例外として残すもの: 断片ヘッダの構造不正（`fragment_length` と本体長の不一致、`offset + length > total`、`length > MAX_HS_MESSAGE_BYTES`）。これらは相手が壊れている証拠なので、認証済みのレコードでは現状どおり致命的エラーにする。epoch 0 では現状どおり破棄する。**判断が必要なら 1.2 と同じく「破棄」にそろえてもよい**が、その場合も理由をコメントに書く。
4. **上限の妥当性の確認**（テストで数値を固定する）
   - hybrid CH（約 1.5 KB）・SH（約 1.2 KB）を MTU 60〜1200 で分割し、ロス・順序入れ替え・重複・異なる境界での再送を混ぜても、範囲数が `maxRangesPerMessage = 64` を超えないこと（範囲はマージされるので、順序どおりに届けば 1 個）。
   - サーバのフライト（EncryptedExtensions / CertificateRequest / Certificate / CertificateVerify / Finished の 5 メッセージ）と、前のフライトの再送が混ざっても 8 メッセージに収まること。
   - 大きい証明書チェーン（例: 16 KB 程度。ML-DSA-65 の 3 段チェーンを想定）が 64 KiB / 128 KiB に収まること（`self13_large_cert.test.ts` を拡張する）。

### 2.3 テスト

共通の Arrange は既存の `tests/utils.ts`（または hybrid 系は `tests/hybrid13.ts`）にまとめる。AAA 形式で、Act / Assert に日本語コメントを付ける。

- **ユニット**（`tests/record/message/reassembler.test.ts` の拡張と、新規の `tests/handshake/tls13/fragment_reassembly.test.ts`）
  - 同じ断片を 1,000 回入れても範囲は 1 つで、残りの断片で完成する。
  - 異なる境界での再送（例: 0-100, 50-150, 100-200）で完成する。
  - 重なりの不一致 → そのメッセージだけ破棄され、例外は出ない。その後の正しい再送で完成する。
  - 範囲数・メッセージ数・バイト数の上限超過 → 破棄 / 新規拒否され、`bufferedBytes` が上限内に収まる。
  - 完全なメッセージが届くと、同じメッセージの部分エントリが消える。
  - epoch が違う同じ `(type, seq, length)` の断片が混ざらない。
  - 送信元ごとの受信バイト数（anti-amplification 用）が、共通化の前後で同じ値になる。送信元の数が上限を超えても記録が増えない。
- **engine（1.3 の接続を使う）**
  - 接続済みの 1.3 の組で、正しく暗号化した同じ断片を 70 回以上送っても切断されない（監査時の再現スクリプトをテストにする）。**旧実装（`731be56bd`）では失敗すること**を一時 worktree（`git worktree add --detach <tmp> 731be56bd`）で確認し、結果を PR に書く。
  - 処理済みメッセージの断片を送ると、バッファに入らず再 ACK される。未関連付け server の新しい CH1 の断片は従来どおり再構成される。
  - 上限を超える悪意ある入力（範囲を細かく空けた断片の大量送信、未完了メッセージの大量送信）で、接続は切れず、`bufferedBytes` が上限内に収まる。
- **E2E**（新規 `tests/e2e/self13_fragment_duplicates.test.ts`。`self13_loss.test.ts` / `self13_hybrid.test.ts` の impair パターンを流用する）
  - 小さい MTU（例: 256）で、同じ datagram を N 回（N > 64）複製する経路、ロス + 再送、順序の逆転、異なる境界での再分割を混ぜて、classic と hybrid の両方でハンドシェイクが完了し、データが往復する。
- **property test**: `tests/pbt/hybridHandshake/generator.ts` の経路モデル（`loss` / `duplicate` / `reorderMs` / 再分割）に「同じ datagram の大量複製（バースト）」を加える（例: `duplicateBurst: random.chance(p) ? random.int(65, 200) : 0`）。classic（`tests/pbt/handshake`）にも同じ観点を入れるか検討する。`packages/pbt/README.md` の規約（seed 変数、タイトルに再現用の環境変数、coverage check に「バーストあり」を追加）に従い、`npm run pbt:deep --workspace packages/dtls` を通す。

---

## 3. パート 2: hybrid-preferred の ClientHello が常に断片化される（重要、hybrid 有効時のみ）

### 3.1 現状（コードで確認済み）

| 箇所 | 内容 |
| --- | --- |
| `src/cipher/tls13/keyExchange.ts:169-185` `initialKeyShareGroups` | 先頭が hybrid なら「hybrid + 最初の classic」の 2 share、hybrid だけのリスト（required）なら 1 share、それ以外は先頭だけ |
| `engine/v1_3/connection-base.ts:489` | engine の初期値は `initialKeyShareGroups(this.groups)` |
| `engine/v1_3/flight/client/flight1.ts:31-42, 73-78` | CH1 は `initialKeyShareGroups` の share を作る。HRR 後の CH2 は selected_group の share 1 つだけ（新しい鍵） |
| `engine/v1_3/flight/client/flight4.ts:150` | HRR の selected_group が CH1 で share を送ったグループなら拒否する（RFC 8446 §4.1.4）。CH1 が X25519 だけなら hybrid への HRR は受け付ける |
| `client.ts:885-950` `sendDualNegotiationClientHello` | dual-stack の CH も `initialKeyShareGroups(named)` で share を作る。HelloVerifyRequest 後の cookie 付き CH（`legacyCookie`）も同じ関数で作り直す |
| `record/builder.ts:42-48, 86` | DTLS 1.2 の規則では ClientHello / HelloVerifyRequest を分割しない（OpenSSL `DTLSv1_listen` のため）。そのため dual + hybrid の cookie CH は **約 1409 B の 1 datagram** になり MTU を超える |
| `packages/webrtc/src/transport/dtls-types.ts:33-48` `dtlsKeyExchangeNamedGroups` | `"hybrid-preferred"` → `[X25519MLKEM768, X25519, P-256]`、`"hybrid-required"` → `[X25519MLKEM768]` |

- CH の本体は 1.3 だけで 1335 B、dual で 1352 B。デフォルト MTU 1200 では常に 2 datagram になる。
- 最初の dual CH は 1.3 engine が分割して送る。OpenSSL `DTLSv1_listen` の 1.2 サーバには届かない可能性が高い（コードからの推論。未実機確認）。
- サーバ側（werift が受ける側）は、1.2 のみ・1.3 のみ・dual のいずれでも、cookie 交換前の断片化された CH1 を受け付ける（監査で確認済み）。werift server は自分の優先順位でグループを選び、優先するグループの share がなければ HRR する。

### 3.2 相手側のグループ選択（調査結果）

| 相手（DTLS server） | 選び方 | werift client が「X25519 の share だけ + supported_groups は hybrid が先頭」を送った場合 |
| --- | --- | --- |
| werift | server の `groups` の優先順位。share がなければ HRR | server が hybrid を優先 → HRR → CH2（hybrid、約 1.5 KB で断片化）→ X25519MLKEM768 |
| BoringSSL（= Chromium、pin `a204be27…`） | `ssl/extensions.cc` `tls1_get_shared_group`: デフォルトは **client の supported_groups の順**（`SSL_OP_CIPHER_SERVER_PREFERENCE` 時だけ server の順）で 1 つ選び、そのグループの share がなければ HRR（`ssl/tls13_server.cc:670-691`）。share の有無で選び直さない | **HRR → X25519MLKEM768（実測済み、3.4 の 2）** |
| NSS（= Firefox） | **share を送ってきたグループがあれば、それを使って HRR を避ける**（実測。3.4 の 1）。Firefox 158 以降の既定（`media.webrtc.send_mlkem_keyshare = false`）では、サーバとしても X25519 を hybrid より優先する | **X25519**（Firefox 157、158 以降の既定のどちらでも。実測済み）。**現在の 2 share でも、Firefox 158 以降の既定では X25519 になる**（実測済み） |
| wolfSSL（デフォルト） | 断片化された CH1 を受け付けない（`WOLFSSL_DTLS_CH_FRAG` 未定義時） | CH1 が 1 datagram に収まるので接続できる。サーバが hybrid を HRR で求めた場合、断片化された CH2 を受け付けるかは**要確認**（受け付けなければ、それはサーバ側の設定の問題として記録する） |

### 3.3 設計判断（確定）

**決定: `"hybrid-preferred"` の CH1 は X25519 の share だけを送り、supported_groups には hybrid を先頭で載せる（Pion / Firefox 158 と同じ形）。** サーバが hybrid を優先するなら HRR で hybrid に上げる。Firefox が DTLS server の方向は、Firefox の選択（X25519）を期待値にする（3.4 の 1 の (a)）。

- 理由: (1) CH1 が 1 datagram（約 200 B、実装時に実測）に収まり、断片化された CH1 を拒否するサーバ・TURN relay だけの経路・SPED の制約を避けられる。(2) dual + hybrid の cookie CH も同じ規則で作るので、自動的に MTU に収まる。(3) Chromium（BoringSSL）と werift のサーバは HRR で hybrid を選ぶので、X25519MLKEM768 は引き続き交渉される（Chromium は実測済み）。代償は hybrid を選ぶ相手との間の 1 往復の追加。
- `"hybrid-required"`（`[X25519MLKEM768]`）は今までどおり hybrid の share 1 つ（X25519 の share を送ると意味がないため）。CH1 は断片化されるので、README に「断片化された CH1 を拒否するサーバとは接続できない」と書く。
- **切り替えの option**（`werift-dtls`）: CH1 で share を送るグループを明示できる `Options.keyShareGroups?: readonly Dtls13NamedGroups[]` を追加する（BoringSSL の `SSL_set1_client_key_shares` と同じ考え方）。
  - 検証: `namedGroups`（未指定時はデフォルト）の部分集合であること、重複がないこと、空でないこと。違反は constructor で throw する。hybrid を含めるならランタイム検出（既存の `isX25519MLKEM768Supported()`）も通ること。
  - 未指定時の既定: `namedGroups` の先頭が hybrid で classic が続くときは「最初の classic だけ」、hybrid だけのリストなら「hybrid だけ」、それ以外は「先頭だけ」（既存の classic の動作は変えない）。
  - `[X25519MLKEM768, X25519]` を指定すれば、現在の 2 share の動作に戻せる。
  - 状態は engine / client のフィールドに持つ（module state 禁止）。`initialKeyShareGroups(groups, keyShareGroups?)` の 1 か所で決め、engine（`connection-base.ts:489`）と dual CH（`client.ts:896`）の両方から使う。
- **`werift`（webrtc）**: `PeerConfig.dtls.keyExchange` のモードも、CH1 の share を選ぶ公開オプションも増やさない（`"hybrid-preferred"` の CH1 が X25519 の share だけになる、という意味の変更にとどめる）。理由は 3.4 の 1 を参照。

### 3.4 確認結果と残りの判断ゲート

#### 実測の条件（2026-12-04）
- 一時 worktree（`git worktree add --detach /tmp/... 2a317b69a`）で、`cipher/tls13/keyExchange.ts` の `initialKeyShareGroups` を 1 行だけ書き換えた（hybrid 先頭 + classic のとき `[first, classic]` → `[classic]`）。これを「プローブ」と呼ぶ。作業中の worktree には触れていない。一時 worktree は削除済み。
- Firefox: `cd e2e && npm run firefox:record -- tests/datachannel/hybridKeyExchange.test.ts`（Playwright Firefox 157.0、Node v24.18.0）。Firefox 158 以降の既定は、`vitest.firefox.config.mts` の `firefoxUserPrefs` に `"media.webrtc.send_mlkem_keyshare": false` を足して再現した。
- Chromium: `vitest.dtls.config.mts` で `e2e/tests/dtls/hybridKeyExchange.test.ts`（`DTLS_CHROME_BIN` に Chrome for Testing 151.0.7922.34。PQC 用の起動フラグなし）。
- 判定は werift の `getStats()` の `warpTlsGroup`。

| 相手 | werift client の CH1 | werift が DTLS client の方向 | werift が DTLS server の方向 |
| --- | --- | --- | --- |
| Firefox 157（既定） | 現行（hybrid + X25519 の 2 share） | X25519MLKEM768（4/4 pass、ベースライン） | X25519MLKEM768 |
| Firefox 157（既定） | プローブ（X25519 だけ） | **x25519**（`hybrid-preferred` の 1 件だけ fail: `expected 'x25519' to be 'X25519MLKEM768'`） | X25519MLKEM768 |
| Firefox 158 の既定を再現 | 現行（2 share） | **x25519**（同じ 1 件が fail） | X25519MLKEM768（werift が HRR で hybrid を求める） |
| Firefox 158 の既定を再現 | プローブ（X25519 だけ） | **x25519**（同じ 1 件が fail） | X25519MLKEM768 |
| Chromium 151 | プローブ（X25519 だけ） | **X25519MLKEM768**（10/10 pass。share のない hybrid を選ぶので HRR を経ている） | X25519MLKEM768 |

`"hybrid-required"` は、どの組み合わせでも両方向とも X25519MLKEM768 だった（hybrid の share しか送らないため）。

#### 1. NSS（Firefox）が DTLS server のとき → 解消: (a) を採用する
- **結果**: NSS は、client が share を送ってきたグループがあれば HRR せずにそれを使う。X25519 の share だけを送る werift client に対して、Firefox 157 でも X25519 を選ぶ。
- **さらに、Firefox 158 以降の既定では、現在の 2 share の client でも X25519 になる**。Firefox は 158 からサーバとしても X25519 を hybrid より優先する。現在の CI の期待値「Firefox E2E でも X25519MLKEM768」が通っているのは、Playwright の Firefox が 157 だからにすぎない。Playwright が 158 以降に上がれば、このチケットと関係なく失敗する。
- **判断**: (a) を採用する。werift が DTLS client の方向で `"hybrid-preferred"` の Firefox E2E の期待値を、Firefox の選択（`"x25519"`）に変える。
- **(b)（`PeerConfig.dtls` に CH1 の share を選ぶ公開オプションを加える）を採らない理由**: 2 share に戻しても、hybrid になるのは Firefox 146〜157 がサーバのときだけで、現行の Firefox（158 以降）には効かない。効果がほぼないのに公開 API と組み合わせのテストが増える。2 share が必要な `werift-dtls` の利用者は `Options.keyShareGroups` で指定できる。
- **Firefox が DTLS server でも PQ が必要な場合**は `"hybrid-required"` を使う（実測で両方向とも X25519MLKEM768）。ガイドと README に書く。
- 完了条件「Chromium / Firefox の hybrid E2E で引き続き X25519MLKEM768」は、次のように改める。
  - Chromium（両 DTLS ロール）と、Firefox で werift が DTLS server の方向: X25519MLKEM768。
  - Firefox で werift が DTLS client の方向: `"hybrid-preferred"` は x25519（Firefox の選択）、`"hybrid-required"` は X25519MLKEM768。
- **Firefox E2E の設定**: ~~`vitest.firefox.config.mts` に `"media.webrtc.send_mlkem_keyshare": false` を足す~~ → パート 0（Playwright 1.65.2、Firefox 159）で不要になった（2A.3）。Firefox 159 の既定で、親チケット §8 で範囲外としていた「Firefox 158 以降が X25519 の share だけを送り、werift server が HRR で hybrid を求める」経路が実ブラウザで試験される。

#### 2. BoringSSL（Chromium）が DTLS server のとき → 解消
- Chromium 151 を相手に、プローブの client（X25519 の share だけ）で `e2e/tests/dtls/hybridKeyExchange.test.ts` が 10/10 pass した。werift が DTLS client の方向でも X25519MLKEM768 になる（share のない hybrid が選ばれたので HRR を経ている）。3.2 のソースからの推論と一致する。
- 実装時は、BoringSSL ハーネスの新しいシナリオ（werift client hybrid-preferred × bssl server `--groups X25519MLKEM768:X25519`、`--server-preference` なし → `hrr=1`、0x11EC）で、HRR が起きたことも明示的に固定する（3.6）。

#### 3. SPED + group HRR（未解消。実装の最初に確認する）

現在 `"hybrid-preferred"` 同士の SPED 接続（`packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts` の SPED テスト）は 2 share なので HRR が起きない。変更後は werift 同士で group HRR が必ず起きる。SPED は cookie HRR（`dtls.helloRetryRequest`）との併用を設定エラーにしている（`sped.test.ts:1787-1792`）。**group HRR が SPED の STUN Binding 上で運べるか**を確認し、運べないなら (i) SPED 時は 2 share のまま、(ii) 運べるように直す、のどちらかを決めてテストで固定する（黙って classic に落とさない）。

### 3.5 実装内容

1. `cipher/tls13/keyExchange.ts`: `initialKeyShareGroups` を 3.3 の規則に変え、`keyShareGroups` の検証関数を足す（`validateNamedGroups` の隣）。JSDoc の `@see` を更新する。
2. `socket.ts` の `Options`（`namedGroups` の隣、`:2285` 付近）に `keyShareGroups` を足し、`client.ts` / `server.ts`（server では無視する。指定されたら throw するか無視するかを決めて JSDoc に書く。推奨: client 専用として、server では無視し JSDoc に明記）→ engine に渡す。
3. dual-stack: `client.ts:896` の share 生成を同じ規則にする。`DualResumeClientHello`（`engine/v1_3/connection.ts:426-450` `primeFromSentClientHello`）は share が 1 つでも 2 つでも引き継げることを確認する。1.2 へフォールバックしたら ML-KEM の秘密鍵を持たない（X25519 だけなら元から持たない）。
4. dual + hybrid の cookie CH が MTU 内に収まることをテストで固定する（`record/builder.ts` の「CH は分割しない」規則は変えない）。
5. HRR 後の CH2（hybrid 1 share、約 1.5 KB）は 1.3 engine が分割する。epoch-0 の採番は `nextEpoch0RecordSequence` だけを使う（`engine/v1_3/AGENTS.md` Do 5）。cookie HRR（`addressValidation: "dtls-cookie"`）と group HRR を 1 回の HRR にまとめる既存の動作が変わらないこと、HRR を 2 回求められたら拒否する規則が保たれることを確認する。
6. 観測: `DtlsSocket.negotiatedGroup` は既存。HRR が起きたかをテストで確認できるよう、既存のテスト用ヘルパ（`tests/hybrid13.ts` など）で HRR の有無を見られるようにする（公開 API は増やさない）。

### 3.6 テスト

- **ユニット**（`tests/cipher/tls13/keyExchange.test.ts`）: `initialKeyShareGroups` の規則（hybrid 先頭 + classic → classic だけ / hybrid だけ → hybrid / classic → 先頭 / `keyShareGroups` 指定時はその値）。`keyShareGroups` の検証エラー（部分集合でない、重複、空、未対応ランタイムで hybrid）。
- **断片化された CH1 を拒否するサーバの模擬**（`tests/e2e/self13_hybrid.test.ts` に追加）: テスト用の transport ラッパで、cookie 交換前に server へ届く epoch-0 の ClientHello レコードのうち `fragment_length < length` のもの（断片）を捨てる（wolfSSL のデフォルトを模す。本体のコードには strict モードを入れない）。
  - hybrid-preferred client × 模擬 server（classic）: X25519 で接続する。
  - hybrid-preferred client × 模擬 server（hybrid 優先）: HRR → hybrid で接続する（CH2 は断片化されるが、模擬は CH1 だけを拒否する。wolfSSL の CH2 の扱いは 3.2 のとおり要確認として README に記録する）。
  - **変更前（`731be56bd`）では classic サーバ相手でも接続できない**ことを一時 worktree で確認する。
  - hybrid-required client × 模擬 server: 接続できない（README に書く制約の固定）。
- **werift 同士**（既存テストの更新）: `self13_hybrid.test.ts:133`「client hybrid preferred × classic server: X25519 share from the first ClientHello, no HRR」は維持。hybrid-preferred 同士は HRR を経て X25519MLKEM768 になる（現在の「HRR なし」の期待値を変える）。`:731` の `resumed.initialKeyShareGroups` の期待値を `[X25519]` に変える。`keyShareGroups: [X25519MLKEM768, X25519]` で HRR なしに戻せること。
- **dual-stack**: hybrid-preferred + `[1.3, 1.2]` × DTLS 1.2 cookie server で、cookie 付き CH が 1 datagram かつ `mtu` 以下（デフォルト 1200）であることを datagram の大きさで固定する。`self12_openssl_record_recovery.test.ts` の OpenSSL `DTLSv1_listen` ケースに hybrid-preferred の dual client を足せるか確認する（既知の制約「dual client の cookie CH は message_seq 0 で `DTLSv1_listen` と完了しない」は別問題として変えない）。epoch-0 の record 番号を再利用しないこと（既存の mtu=60 ケースの hybrid 版）。
- **anti-amplification**: CH1 が小さくなるので、HRR（cookie 付きを含む）が 3 倍の予算に収まることを確認する（`anti_amp.test.ts` / `self13_hybrid.test.ts` の dtls-cookie ケース）。
- **property test**: `tests/pbt/hybridHandshake` の variant に「hybrid-preferred 同士（HRR 経由）」と「`keyShareGroups` で 2 share」を入れ、coverage check で両方が出ることを確認する。
- **BoringSSL ハーネス**: シナリオ 1（werift client, hybrid preferred）の期待値を「HRR → 0x11EC」に変え、2 share の動作は `keyShareGroups` 指定のシナリオとして残す。シナリオ 4（bssl server `--groups X25519`）は「X25519、HRR なし」のまま。`helpers.ts` / `interop.test.ts` と README の表を更新する。
- **webrtc**: `tests/integrate/dtlsHybridKeyExchange.test.ts`（DataChannel / SRTP / SPED / `getStats()`）が引き続き X25519MLKEM768 になる。SPED は 3.4 の 3 の結論どおりに固定する。
- **ブラウザ E2E**（期待値は 3.4 の 1 で確定）
  - `e2e/tests/dtls/hybridKeyExchange.test.ts`（Chromium、両 DTLS ロール）: 変更なしで X25519MLKEM768（Chromium 151 + プローブで 10/10 pass を確認済み。パート 0 の後は Chromium 159 で確かめる）。
  - `e2e/tests/datachannel/hybridKeyExchange.test.ts`（Chrome / Firefox）: 期待値を `browserName` とロールで分ける。Chrome は両方向で X25519MLKEM768。Firefox は、werift が DTLS server の方向は X25519MLKEM768（werift の HRR）、werift が DTLS client の方向は `"hybrid-preferred"` が `"x25519"`、`"hybrid-required"` が X25519MLKEM768。期待値の分岐は fixture の 1 か所にまとめ、理由（NSS は share のあるグループを使う。Firefox 158 以降はサーバとしても X25519 を優先する）をコメントに書く。ファイル冒頭のコメント（「Firefox 146–157 also sends its share」など）も更新する。
  - Firefox 159（パート 0）の既定で、werift が DTLS server の方向は「Firefox が X25519 の share だけを送り、werift が HRR で hybrid を求める」経路になる。pref は足さない（2A.3）。
  - Firefox は `cd e2e && npm run firefox:record` で記録を残し、`e2e/firefox-runs/` の記録をコミットする。

### 3.7 ドキュメント

次の記述を新しい動作に合わせて書き直す。
- `packages/dtls/README.md:125-126`（「ClientHello は約 1.5 KB で 2 datagram」「dual の cookie ClientHello は約 1.4 KB で MTU を超える。`[V1_3]` を使え」）→ CH1 は X25519 の share だけで 1 datagram、hybrid は HRR で選ばれる、`keyShareGroups` で 2 share に戻せる、hybrid-required は CH1 が断片化される。
- `packages/webrtc/README.md:71`（hybrid の CH / SH が複数断片、SPED が運ぶ）。
- `docs/security/post-quantum.md` / `post-quantum.ja.md`（hybrid の ClientHello の大きさ・断片化、相互運用の説明）。
- `changelog.md` の Unreleased（現在 v0.29.4 の節に入っている hybrid の記述 :13 の「the client sends hybrid and X25519 key shares, so a classic server completes with X25519 without a HelloRetryRequest」を含む。v0.29.4 がリリース済みかを確認し、リリース済みなら新しい節に「動作の変更」として書く）。
- `packages/dtls/tests/e2e/boringssl/README.md`（シナリオ表、Firefox / Chromium の節の「A werift client that prefers it sends both shares, and Firefox picks the group」、Browser E2E の節の「Firefox 157 … negotiate X25519MLKEM768 … in both DTLS roles」「the HelloRetryRequest path of Firefox 158+ … not against a browser」）。3.4 の実測結果（NSS は share のあるグループを使う、Firefox 158 以降はサーバとしても X25519 を優先する）を記録する。
- `packages/dtls/README.md:127` と `docs/security/post-quantum.md:250`（日本語版の同じ表も）の「Firefox 157 negotiate it with werift as DTLS client and server」→ Firefox が DTLS server のときは `"hybrid-preferred"` では X25519 になり、PQ が必要なら `"hybrid-required"` を使う、と書く。
- `PeerConfig.dtls.keyExchange` の JSDoc（`packages/webrtc/src/api/peerConfig.ts:305-342`）と `Options.namedGroups` / `keyShareGroups` の JSDoc。
- 公開 API（`keyShareGroups`）が増えるので `npm run doc` で再生成し、`npm run doc:check` を通す。`npm run test:types --workspace import-test` も通す。

---

## 4. 制約・注意点

- AGENTS.md の規約:
  - module scope に状態を持たない（reassembler・share 選択の状態は connection / client のフィールド）。`moduleState.test.ts` を通す。
  - erasable syntax のみ（`enum` 禁止、parameter properties 禁止）。
  - `engine/v1_3` に多段継承を入れない。flight / record の処理は `this: Dtls13Host` の関数のまま。
  - epoch-0 の採番は `nextEpoch0RecordSequence` / `useEpoch0RecordSequence` だけ。
  - monkey-patch 禁止。テストの「断片化 CH1 を拒否するサーバ」は transport ラッパ（テスト側）で作り、`src` に strict モードを入れない。
  - テストは AAA 形式、Act / Assert に日本語コメント、共通の Arrange は 1 ファイルに集約する。
  - property test は `packages/pbt/README.md` の規約に従い、`tests/pbt/suites.ts` に登録する。
  - 旧リビジョンとの比較は一時 worktree で行い、作業中の worktree を checkout / reset / stash しない。
- **デフォルトは不変**: DTLS 1.2 がデフォルト、1.3 は opt-in、1.3 のデフォルトグループは X25519 → P-256。classic の CH1（X25519 の share 1 つ）の wire は変えない。
- DTLS 1.2 の再構成の上限値と動作（evict-oldest、60 秒）を、共通化で変えない。1.2 の既存テスト（`tests/record/message/reassembler.test.ts`、`tests/server.test.ts`「drops invalid and inconsistent handshake fragments without an alert」）が通ること。
- 認証前の server の DoS 耐性（新規エントリを拒否、cookie 前は fail しない、anti-amplification 3 倍）を弱めない。
- 上限超過で「黙って捨てる」ようにすると、壊れた相手とのハンドシェイクは切断ではなくタイムアウトで失敗する。ログ（`debug`）には理由を残す。
- 「hybrid-required」は CH1 が必ず断片化される。断片化 CH1 を拒否するサーバと接続できないことは仕様として README に書く（required の意味を変えない）。
- 動作の変更（hybrid-preferred が HRR を経るようになる。Firefox が DTLS server のときは X25519 になる）は changelog に書く。Firefox が DTLS server のときに X25519 になるのは、現在の 2 share でも Firefox 158 以降の既定で同じなので、退行ではないことも書く。リリースのバージョンは AGENTS.md の Do 13 に従い、パッチ版を基本とする。

---

## 5. 完了条件

### パート 0（Playwright）
- [ ] 7 か所の `playwright` が 1.65.2（またはこのチケットの実装時点の最新）になり、各 lock の差分が `playwright` / `playwright-core` に限られている。vitest は 5.0.5 のまま。
- [ ] werift の変更を入れる前の時点で、Chrome（通常 / DTLS / SPED）、Firefox、examples、rtp browser、ice-server chrome-e2e、turn-loopback chrome-e2e、mediasoup interop の各ブラウザ系スイートを新しいブラウザで実行し、結果（新たな失敗・skip の見直し）をチケットに記録している。落ちたものは直すか、理由を付けて別チケットに切り出している。
- [ ] Firefox 159 の記録（`npm run firefox:record`）を `e2e/firefox-runs/` にコミットしている。
- [ ] ブラウザの版を書いている現行のドキュメント・コメント（2A.2 の 5）が新しい版に更新されている。

### パート 1（再構成）
- [ ] 1.3 の再構成が受信済み範囲で管理され、完全な重複は上限に数えられない。不一致・上限超過はそのメッセージの破棄だけで、接続は切れない。
- [ ] 完全なメッセージが届くと部分エントリが消える。処理済みメッセージの断片はバッファに入らず再 ACK の判断だけを行う（未関連付け server の新しい CH1 は例外として再構成される）。キーに epoch が含まれる。
- [ ] anti-amplification の送信元ごとの受信バイト数の扱いが変わらず、送信元の数に独立した上限がある。
- [ ] 同じ断片の大量の重複（> 64）、異なる境界での再送、ロス、順序入れ替えが混ざっても、classic と hybrid のハンドシェイクが完了するユニットテストと E2E（`self13_*`）がある。旧実装（`731be56bd`）で失敗することを一時 worktree で確認し、PR に記録している。
- [ ] 上限を超える悪意ある入力で、接続が切れず、バッファが上限内に収まることをテストで確認している。
- [ ] hybrid の CH / SH と大きい証明書チェーンで、上限（64 範囲 / 8 メッセージ / 64 KiB / 128 KiB）に収まることをテストで固定している。
- [ ] `tests/pbt/hybridHandshake`（必要なら `handshake`）に重複のバーストが加わり、coverage check に入り、`npm run pbt:deep --workspace packages/dtls` が通る（develop で既に失敗する seed は `--baseline` で切り分ける）。

### パート 2（hybrid ClientHello）
- [ ] 3.4 の 3（SPED + group HRR）の結果を PR とチケットに記録し、それに沿って設計を確定している（3.4 の 1・2 は確認済み）。
- [ ] `"hybrid-preferred"` の CH1 が X25519 の share だけで 1 datagram（デフォルト MTU）に収まり、`keyShareGroups` で 2 share に戻せる。classic と `"hybrid-required"` の CH1 は変わらない。
- [ ] 断片化された CH1 を拒否するサーバを模したテストで、hybrid-preferred の werift client が接続できる（classic サーバ: X25519、hybrid 優先サーバ: HRR 経由で X25519MLKEM768）。変更前は失敗することを確認している。
- [ ] werift 同士（HRR 経由）、BoringSSL（ハーネスの両方向。werift client × bssl server の HRR を `hrr=1` で固定）、Chromium（両 DTLS ロール）で X25519MLKEM768 が交渉される。
- [ ] Firefox E2E（パート 0 の Firefox 159、既定の pref）で、werift が DTLS server の方向は両モードとも X25519MLKEM768（HRR 経由）、werift が DTLS client の方向は `"hybrid-preferred"` が x25519、`"hybrid-required"` が X25519MLKEM768 になる。`e2e/firefox-runs/` の記録がある。
- [ ] dual + hybrid の cookie ClientHello が MTU 内の 1 datagram に収まることをテストで固定している。epoch-0 の record 番号を再利用しない。
- [ ] SPED + hybrid-preferred の挙動（group HRR を運ぶ、または明示的な扱い）がテストで固定されている。
- [ ] README（dtls / webrtc / BoringSSL）、ガイド（日英）、JSDoc、changelog、生成 doc を更新し、`npm run doc:check` と `npm run test:types --workspace import-test` が通る。

### 共通の検証
- [ ] `cd packages/dtls && npm run type && npm test`
- [ ] `npm run type` / `npm run test:small`（webrtc の期待値と公開 API が変わるため）
- [ ] `npm run test:boringssl:docker`（または `test:boringssl`）
- [ ] `npm run e2e`（全件。パート 0 でブラウザが変わるため）、DTLS / SPED スイート、`cd e2e && npm run firefox:record`
- [ ] `npm run examples:e2e`、`npm run test:browser --workspace packages/rtp`、`packages/ice-server` と `examples/turn-loopback` の `chrome-e2e`、mediasoup interop の `npm run test:browser`
- [ ] `npm run format`

---

## 6. 未確定事項（実装時に決めて記録する）

1. ~~NSS が DTLS server のときのグループ選択~~ → **解消**（3.4 の 1）。NSS は share のあるグループを使うので、Firefox が DTLS server の方向は X25519。(a) を採用し、Firefox E2E の期待値を変え、公開オプションは増やさない。
2. SPED 上での group HRR の可否と、運べない場合の扱い（3.4 の 3）。
3. wolfSSL が、サーバとして HRR で hybrid を求めたときに断片化された CH2 を受け付けるか（実機確認は任意。結果は BoringSSL README と同じ場所に記録する）。
4. 断片ヘッダの構造不正を、認証済みレコードで fatal のままにするか、1.2 と同じく破棄にそろえるか（2.2 の 3）。
5. `keyShareGroups` を server 側で指定されたときの扱い（推奨: 無視して JSDoc に明記）。
6. Playwright 1.65.2（Chromium 159 / Firefox 159）で落ちるテストの有無と、その扱い（2A.2 の 3・4。パート 0 の最初に確認する）。
