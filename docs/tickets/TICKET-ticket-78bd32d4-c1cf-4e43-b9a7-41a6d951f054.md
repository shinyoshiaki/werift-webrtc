# [DTLS 1.3] 断片の再構成の堅牢化と、hybrid ClientHello の相互運用性

親: X25519MLKEM768 チケット（#572、ticket 3249f87e）。Pion DTLS メンテナの記事「How hard could implementing DTLS 1.3 possibly be?」（https://joturk.net/posts/dtls 、2026-11-06）の論点をもとに werift を監査した結果のうち、記事の 4・5 番に当たる 2 件を扱う。

> **調査基準リビジョン**: `731be56bd`（このチケットブランチの HEAD。コードは監査時の `e4b122fdb` と同じ）。以下の行番号はこのリビジョンの値。
> **現在の状態（2026-12-11）**: 実装と 3 つのパートは完了。2026-12-11 に追加要件「SPED なしでも RTCPeerConnection のオプションで CH1 を 2 share にできる」（2B）を受け、`PeerConfig.dtls.hybridKeyShares` を追加した（7.16）。`reviewStatus` は approved だが、承認より後の `d077d832a`（7.14）、`672bae822`（7.15）と 7.16 の `src` の変更は確認レビューを受けていない。残作業・残課題とサブタスクは「8. 残作業・残課題」にまとめた。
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
   - **結果（7.1 / 7.6）**: 6 か所は `^1.65.2` に更新した。mediasoup interop は submodule 側にコミット `2813127`（ブランチ `ticket/78bd32d4-c1cf-4e43-b9a7-41a6d951f054`、固定の `1.65.2`、lock の差分は `playwright` / `playwright-core` と、playwright 1.65 が外した optional dependency `fsevents` の項目だけ）を作り、検証した。固定の版にしたのは、fixture の依存がすべて固定の版で宣言されているため。submodule の push はコンテナのエージェントには権限がなく（ssh がなく、`ticket push` は親リポジトリのチケットブランチ専用）、未 push のコミットを gitlink に指定すると CI の `git submodule update --init` やほかの worktree・develop へのマージで submodule を取得できなくなる。そのため、親リポジトリの gitlink の更新は push の後に回した。その後、利用者が push 権限を与えたので、submodule のブランチを push し、gitlink を `2813127` に更新した（7.6、7.7）。
2. `npm run install:browsers`（ルート）と `cd e2e && npx playwright install firefox` で新しいブラウザを入れる。ハーネスごとのキャッシュ（`*/browsers-path.js`、`ensure-browser.js`）が新しい revision を入れることを確認する。
3. **最初に、werift の変更なし（パート 0 だけ）で全ブラウザ系スイートを回し**、ブラウザの更新だけで起きる差分を洗い出す。
   - Chrome: `npm run e2e`、DTLS スイート（`cd e2e && npm run dtls:prod` 相当）、SPED スイート（`npm run sped:ci`。`e2e/tests/dtls/chromiumLaunch.ts` の `--force-fieldtrials=WebRTC-IceHandshakeDtls/Enabled/` が Chromium 159 でも効くこと）。
   - Firefox: `cd e2e && npm run firefox:record`（現在の記録 `e2e/firefox-runs/20261129T072821Z-057e72960.json` は 68 passed / 0 failed / 9 skipped）。`firefoxUnsupported` / `firefoxKnownIssue` の skip 理由が Firefox 159 でも成り立つかを見直す（例: renomination、late trickle、H.264 の有無）。新たに通るようになったものは skip を外し、新たに落ちるものは原因を調べる。
   - その他: `npm run examples:e2e`、`npm run test:browser --workspace packages/rtp`、`packages/ice-server` の `chrome-e2e`、`examples/turn-loopback` の `chrome-e2e`、mediasoup interop の `npm run test:browser`（実施: 7.6。werift の変更を含む `9665ce9f6` に対して実行）。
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

## 2B. 追加要件: SPED なしでも CH1 を 2 share にするオプション（2026-12-11 追加）

### 2B.1 要件

SPED が有効でなくても、`RTCPeerConnection` のオプションで `"hybrid-preferred"` の CH1 を 2 share（X25519MLKEM768 + X25519）にできるようにする。

### 2B.2 背景

パート 2 で、`"hybrid-preferred"` の werift client の CH1 は既定で X25519 の share だけにした（断片化 CH1 を拒否する server 対策）。2 share にするのは `sped: true` で相手が SPED を広告したときだけで、`werift-dtls` には `Options.keyShareGroups` があるが、`werift` の `PeerConfig` からは指定できなかった。hybrid を優先する相手（werift、Chromium、Pion）と SPED なしで接続するアプリは、HelloRetryRequest の 1 往復を省けなかった。

### 2B.3 仕様（確定）

- `PeerConfig.dtls.hybridKeyShares?: "auto" | "hybrid-and-x25519"`（型 `DtlsHybridKeyShares`、値の一覧 `DtlsHybridKeySharesModes` を公開）。
  - `"auto"`（既定、省略と同じ）: 従来どおり。X25519 の share だけで、`sped: true` かつ相手が SPED を広告したときだけ 2 share。
  - `"hybrid-and-x25519"`: SPED の有無にかかわらず、werift が DTLS client のときの CH1 を X25519MLKEM768 + X25519 にする（`werift-dtls` の `keyShareGroups: [X25519MLKEM768, x25519_29]`）。
- `keyExchange: "hybrid-preferred"` のときだけ有効。それ以外の `keyExchange`（`classic`、`hybrid-required`、未指定）と `"hybrid-and-x25519"` の組み合わせは、コンストラクタと `setConfiguration()` が例外を投げる（黙って無視しない）。`"auto"` はどの `keyExchange` でも受け付ける。不正な値は TypeError。
- DTLS transport の作成後は変更できない（`keyExchange` と同じ）。
- werift が DTLS server のときは使わない（server は自分の CH1 を送らない）。
- 代償: CH1 が約 1.5 KB で 2 datagram に断片化されるので、断片化 CH1 を拒否する server（wolfSSL の既定など）とは接続できない。`protocolVersions` に DTLS 1.2 を含めると、DTLS 1.2 の cookie server には dual-stack の CH が MTU を超える 1 datagram で届く。いずれも README と JSDoc に書く。

### 2B.4 完了条件（5 の「追加要件」にもチェックを置く）

- `"hybrid-and-x25519"` で、SPED なしの werift 同士が CH1 だけ（HRR なし、CH1 は 2 断片）で X25519MLKEM768 になる。`"auto"` は従来どおり HRR を経る。
- classic の server と組み合わせても、CH1 の 2 つ目の share（X25519）で HRR なしに接続する。
- 設定の検証（不正な値、`hybrid-preferred` 以外との組み合わせ、DTLS transport 作成後の変更）がテストで固定されている。
- Chromium（DTLS スイート）で werift が DTLS client / server の両方向に X25519MLKEM768 になる。
- 鍵共有の決定関数（SPED / direct）の property test に `hybridKeyShares` が加わる。
- README（webrtc）、JSDoc、changelog、生成 doc を更新し、`test:types` と docs の再生成が通る。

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
   - `reassemble` は reassembler への委譲だけにする。`host.ts:112-113` の `evictExpiredFragments` / `reassemble` の型と `connection.ts:110-111` の割り当ても合わせる。reassembler のインスタンスは `Dtls13ConnectionBase` のフィールドに持つ（module state 禁止）。close / teardown / version fallback で `clear()` する。ICE restart（rxGeneration の切り替え）では保持する。理由: DTLS association は ICE restart をまたいで続き、peer は ACK 済みの断片を再送しないので、clear するとそのメッセージを完成できずハンドシェイクが止まる（`tests/e2e/self13_rx_generation.test.ts`「e2e/self13 ICE restart（RX 世代の切り替え）は受信途中のハンドシェイク断片を保持し、残りの断片で完了する」。テスト内で restart 直後に clear すると完了せずタイムアウトすることも確かめた）。既存の `fragmentBuffer` / `fragmentBufferBytes` を参照しているテスト（`fragment_ttl.test.ts` など）は reassembler の `size` / `bufferedBytes` で書き直す。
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
- [x] 7 か所の `playwright` が 1.65.2（またはこのチケットの実装時点の最新）になり、各 lock の差分が `playwright` / `playwright-core` に限られている。vitest は 5.0.5 のまま。親リポジトリの 6 か所は `^1.65.2` に更新済み（7.1）。mediasoup interop は submodule 側のコミット `2813127` で 1.65.2 に更新・検証済み（lock の差分は `playwright` / `playwright-core` と、playwright が外した `fsevents` だけ）。submodule のブランチは push 済みで、親の gitlink は `2813127` に更新済み（7.7）。
- [x] 新しいブラウザで各ブラウザ系スイートを実行し、結果（新たな失敗・skip の見直し）をチケットに記録している。落ちたものは直すか、理由を付けて別チケットに切り出している。Chrome（通常 / DTLS / SPED）、Firefox、examples、rtp browser、ice-server chrome-e2e、turn-loopback chrome-e2e の 6 系統は、werift の変更を入れる前に実行した（7.1）。mediasoup interop は、werift の変更を含む `9665ce9f6` に対して 1.65.2 / Chromium 159 で実行し、type / small 7 / interop 27 / browser 10 がすべて pass した（7.6）。mediasoup interop は werift の変更前の状態では実行していない。
- [x] Firefox 159 の記録（`npm run firefox:record`）を `e2e/firefox-runs/` にコミットしている。
- [x] ブラウザの版を書いている現行のドキュメント・コメント（2A.2 の 5）が新しい版に更新されている。

### パート 1（再構成）
- [x] 1.3 の再構成が受信済み範囲で管理され、完全な重複は上限に数えられない。不一致・上限超過はそのメッセージの破棄だけで、接続は切れない。
- [x] 完全なメッセージが届くと部分エントリが消える。処理済みメッセージの断片はバッファに入らず再 ACK の判断だけを行う（未関連付け server の新しい CH1 は例外として再構成される）。キーに epoch が含まれる。
- [x] anti-amplification の送信元ごとの受信バイト数の扱いが変わらず、送信元の数に独立した上限がある。
- [x] 同じ断片の大量の重複（> 64）、異なる境界での再送、ロス、順序入れ替えが混ざっても、classic と hybrid のハンドシェイクが完了するユニットテストと E2E（`self13_*`）がある。旧実装（`731be56bd`）で失敗することを一時 worktree で確認し、チケット（7.2）に記録している（PR は未作成。作成時に転記する）。
- [x] 上限を超える悪意ある入力で、接続が切れず、バッファが上限内に収まることをテストで確認している。
- [x] hybrid の CH / SH と大きい証明書チェーンで、上限（64 範囲 / 8 メッセージ / 64 KiB / 128 KiB）に収まることをテストで固定している。
- [x] `tests/pbt/hybridHandshake`（必要なら `handshake`）に重複のバーストが加わり、coverage check に入り、`npm run pbt:deep --workspace packages/dtls` が通る（develop で既に失敗する seed は `--baseline` で切り分ける）。

### パート 2（hybrid ClientHello）
- [x] 3.4 の 3（SPED + group HRR）の結果をチケット（7.3）に記録し（PR は未作成。作成時に転記する）、それに沿って設計を確定している（3.4 の 1・2 は確認済み）。
- [x] `"hybrid-preferred"` の CH1 が X25519 の share だけで 1 datagram（デフォルト MTU）に収まり、`keyShareGroups` で 2 share に戻せる。classic と `"hybrid-required"` の CH1 は変わらない。
- [x] 断片化された CH1 を拒否するサーバを模したテストで、hybrid-preferred の werift client が接続できる（classic サーバ: X25519、hybrid 優先サーバ: HRR 経由で X25519MLKEM768）。変更前は失敗することを確認している。
- [x] werift 同士（HRR 経由）、BoringSSL（ハーネスの両方向。werift client × bssl server の HRR を `hrr=1` で固定）、Chromium（両 DTLS ロール）で X25519MLKEM768 が交渉される。
- [x] Firefox E2E（パート 0 の Firefox 159、既定の pref）で、werift が DTLS server の方向は両モードとも X25519MLKEM768（HRR 経由）、werift が DTLS client の方向は `"hybrid-preferred"` が x25519、`"hybrid-required"` が X25519MLKEM768 になる。`e2e/firefox-runs/` の記録がある。
- [x] dual + hybrid の cookie ClientHello が既定の MTU（1200）内の 1 datagram（実測 185 B）に収まることをテストで固定している。それより小さい mtu では、DTLS 1.2 の規則で断片化せず mtu を超える 1 datagram のまま送る（7.5）。epoch-0 の record 番号を再利用しない。
- [x] SPED + hybrid-preferred の挙動（group HRR を運ぶ、または明示的な扱い）がテストで固定されている。その後、相手が SPED を広告するときは 2 share の CH1 で HRR を省くよう変えた（7.3）。
- [x] README（dtls / webrtc / BoringSSL）、ガイド（日英）、JSDoc、changelog、生成 doc を更新し、`npm run doc:check` と `npm run test:types --workspace import-test` が通る。

### 共通の検証
- [x] `cd packages/dtls && npm run type && npm test`
- [x] `npm run type` / `npm run test:small`（webrtc の期待値と公開 API が変わるため）。`test:small` はパート 2 を含む作業ツリーで実行した（7.4）。以降の変更の後は `npm run type` と、関係するパッケージのテストだけを実行した（7.3 / 7.5）
- [x] `npm run test:boringssl:docker`（または `test:boringssl`）。`f03d8f2e1` の時点で 15 passed。7.14 でロス・重複・小さい MTU の 8 件、7.15 で偽の HelloVerifyRequest との競合の 1 件を追加し、7.15 の変更の後に 24 passed
- [x] `npm run e2e`（全件。パート 0 でブラウザが変わるため）、DTLS / SPED スイート、`cd e2e && npm run firefox:record`。`npm run e2e` と DTLS スイートは `f03d8f2e1` の時点で実行した。SPED スイートは SPED の変更の後に 12 passed（7.3）。Firefox は `b4d2291a3` で記録した（7.5）。7.14 で Chromium 159 の DTLS 41 / SPED 12 が通過、通常の Chrome は 79/81（`ice/nomination` の 2 件は develop でも失敗。サブタスク `a7ea77e3`）。7.15 の `record-rx.ts` の変更の後は、ブラウザ E2E を再実行していない（8 の残作業）
- [x] `npm run examples:e2e`、`npm run test:browser --workspace packages/rtp`、`packages/ice-server` と `examples/turn-loopback` の `chrome-e2e`、mediasoup interop の `npm run test:browser`（7.6 のとおり 1.65.2 で全件 pass。44 件）
- [x] `npm run format`

### 追加要件（2B、`PeerConfig.dtls.hybridKeyShares`）
- [x] `"hybrid-and-x25519"` で SPED なしの CH1 が 2 share（2 断片）になり、hybrid を優先する werift と HRR なしで X25519MLKEM768、classic の server と HRR なしで X25519 になる。`"auto"` は従来どおり（7.16）。
- [x] 不正な値、`hybrid-preferred` 以外との組み合わせ、DTLS transport 作成後の変更がテストで固定されている（7.16）。
- [x] Chromium 159 の DTLS スイートに `hybridKeyShares: "hybrid-and-x25519"` の case を追加し、両方向で X25519MLKEM768（43 passed、7.16）。
- [x] `tests/pbt/spedKeyShare` に `hybridKeyShares` と direct の経路を加え、`pbt:deep --suite spedKeyShare --seeds 500` が通る（7.16）。
- [x] webrtc README、JSDoc、changelog、生成 doc を更新し、`test:types` が通る。docs の再生成は 2 回で同じ差分（`doc:check` は未コミットの `doc/` があると失敗するため、コミット後に実行する。8 の残作業）。

---

## 6. 未確定事項（実装時に決めて記録する）

1. ~~NSS が DTLS server のときのグループ選択~~ → **解消**（3.4 の 1）。NSS は share のあるグループを使うので、Firefox が DTLS server の方向は X25519。(a) を採用し、Firefox E2E の期待値を変え、公開オプションは増やさない。
2. ~~SPED 上での group HRR の可否~~ → **解消**（7.3）。SPED は HRR と CH2 を運ぶ。変更不要で、テストで固定した。
3. wolfSSL が HRR 後の断片化された CH2 を受け付けるか → **一部解消**（7.8）。`WOLFSSL_DTLS_CH_FRAG` 有効のステートレスな wolfSSL は CH2 の先頭断片だけで cookie を検証する（wolfSSL #11697）ので、cookie を `key_share` より前に置き、既定の mtu で `supported_versions` と cookie が先頭断片に入るようにした（模擬テストで固定）。wolfSSL の実機と、`WOLFSSL_DTLS_CH_FRAG` なしの wolfSSL が断片化 CH2 を受け付けるかは未確認。
4. ~~断片ヘッダの構造不正の扱い~~ → **解消**: 認証済みレコードでは致命的エラーのまま、epoch 0 では破棄（7.2）。
5. ~~`keyShareGroups` を server 側で指定されたとき~~ → **解消**: 検証はするが使わない（JSDoc に明記。7.3）。
6. ~~Playwright 1.65.2 で落ちるテスト~~ → **解消**: Firefox の hybrid 1 件だけ（予想どおり、期待値を変更）。skip 理由はすべて有効（7.1）。
7. ~~dual-stack client の cookie 付き ClientHello の `message_seq`~~ → **確定**（7.14 / 7.15）: ICE（`authenticated-single-peer`）では RFC 6347 §4.2.2 どおり 1、素の UDP では 0。素の UDP で 1 にすると、偽の HelloVerifyRequest との競合で BoringSSL の DTLS 1.3 server が `EXCESS_HANDSHAKE_DATA` で切断するため。素の UDP で 1 を求める DTLS 1.2 server と接続できない点はサブタスク `c9408170` で扱う。
8. SPED で werift が DTLS client のとき、ときどき `warpSpedState` が `fallback` になる（接続は完了。develop でも起きる）→ **未解消**、サブタスク `bd3c91ed` で扱う（7.14）。

---

## 7. 実施結果（2026-12-04）

コミット: `7e961f68b`（パート 0）→ `cb62bcbd4`（パート 1）→ `f03d8f2e1`（パート 2）→ 記録・README の追記コミット。

### 7.1 パート 0（Playwright 1.65.2）
- 6 か所（ルート、`e2e`、`examples/e2e`、`packages/ice-server/chrome-e2e`、`examples/turn-loopback/chrome-e2e`、`packages/rtp/browser-e2e`）の `playwright` を `^1.65.2` にした。lock の差分は `playwright` / `playwright-core` だけ。vitest は 5.0.5 のまま。
- **mediasoup interop（`integration/werift-mediasoup-interop`）**: git submodule（別リポジトリ `werift-mediasoup-interop`）で、更新には submodule 側のコミットと push が必要。実施時点では submodule の push 権限がないため見送った。その後、7.6 で submodule 側のコミット（`2813127`）と検証を行った。push と親の gitlink の更新は、利用者が push 権限を与えた後に行った（7.7）。
  - `test:browser` の起動フラグ（Node.js 26 で削除された `--experimental-transform-types`）の更新は、Node 26 対応という別作業とする（CI の mediasoup-interop job もコンテナも Node 24 で、このチケットの検証には影響しない）。
- 使ったブラウザ: Playwright Chromium 159.0.8154.6（DTLS / SPED スイート、examples など）、Chrome スイートは `ensure-google-chrome.sh` の Google Chrome 158、Playwright Firefox 159.0（firefox-1572）。
- **werift の変更なし（`596c50526` + Playwright の更新だけ、一時 worktree）の結果**:

  | スイート | 結果 |
  | --- | --- |
  | `npm run e2e`（Chrome 81 件 + DTLS 41 件） | 全件 pass |
  | `npm run sped:ci` | 8 passed |
  | `cd e2e && npm run firefox:record` | 71 passed / **1 failed** / 9 skipped。失敗は予想どおり `hybridKeyExchange`「hybrid-preferred: browser offerer → werift answerer (werift DTLS client)」の `expected 'x25519' to be 'X25519MLKEM768'`（Firefox 158 以降の既定。2A.3） |
  | `npm run test:browser --workspace packages/rtp` | 3 passed |
  | `packages/ice-server` の `chrome-e2e` | 4 passed |
  | `examples/turn-loopback` の `chrome-e2e` | 3 passed |
  | `npm run examples:e2e` | 70 passed（7 files） |

  上の 1 件はパート 0 のコミットで Firefox の期待値を `x25519` に変えた（`expectedTlsGroup`、理由はファイル冒頭のコメント）。
- **Firefox の skip の見直し**: `itSkipOnFirefox` を一時的に外し、`isFirefox` の分岐（late trickle / lower-priority nomination）も通常側にして Firefox 159 で実行した。H.264（`codecRtp` の h264 3 件）、encoded streams（`red` 2 件）、TURNS の IP リテラル（`turnRelay` tls）、renomination（`failover` / `nomination`）、late trickle、lower-priority nomination のすべてが引き続き失敗した。skip 理由はすべて Firefox 159 でも成り立つので、そのままにした。
- **`media.webrtc.send_mlkem_keyshare` の既定値**: Playwright の Firefox では `about:config` を開けない（ナビゲーションが終わらない）ので、動作で確かめた。Firefox 159 を相手に werift が DTLS server の方向で、werift の DEBUG ログに `server recv handshake 1 seq 1`（HRR 後の CH2）が両モードとも出た。Firefox 159 は既定で X25519 の share だけを送る（= `send_mlkem_keyshare` false）。`vitest.firefox.config.mts` に pref は足していない。
- ドキュメントの版: `docs/security/post-quantum(.ja).md`、`packages/dtls/README.md`、`packages/webrtc/README.md`、BoringSSL README の Browser E2E 節を Chromium 159 / Firefox 159 に更新した。テストのコメントにある版（`webidlConversion.test.ts:164` の Chromium 156、`sdp.test.ts:62` / negotiation の Firefox 157、`chromiumLaunch.ts:8` の Chromium 156 での field trial 削除、`e2e/tests/dtls/fixture.ts:160` の SPED のトークン）は 159 で確かめていないので残した（2A.2 の 5 の規則）。

### 7.2 パート 1（再構成）
- `HandshakeReassembler` に DTLS 1.3 用の options を足して共通化した: `onFull: "refuse-new"`、`lifetimeFrom: "create"`、`maxSourcesPerMessage`（64）、`addFrom(fragment, epoch, { key, wireBytes })`（送信元ごとのワイヤバイト数を返す。1.2 の `add()` は不変）、`evictExpired()`。1.3 の値は `DTLS13_REASSEMBLER_OPTIONS`（8 件 / 128 KiB / 64 範囲 / 64 KiB / 30 秒 / 64 送信元）。1.2 の値と動作（evict-oldest、最終更新から 60 秒）は変えていない。
- engine: `fragmentBuffer` と自前の `reassemble` を削除し、`Dtls13ConnectionBase.reassembler` に委譲した（teardown / hard dispose / version fallback で `clear()`）。処理済みメッセージの断片は再構成せず、再 ACK を datagram の終わりに 1 回だけ送る（丸ごと届いた重複メッセージも同じ経路）。未関連付け server の `wait_client_hello` での新しい CH は例外として再構成する。落とした断片のレコードは ACK しない（RFC 9147 §7）。
- 未確定事項 4（断片ヘッダの構造不正）: **認証済みレコードでは致命的エラーのまま**にした（`length > 64 KiB`、本体長の不一致、範囲外）。相手が壊れている証拠であり、正当な再送では起きない。epoch 0 では従来どおり破棄。理由は `record-rx.ts` の `reassemble` の JSDoc に書いた。
- テスト: `tests/record/message/reassembler.test.ts`（1,000 回の重複、境界の異なる再送、不一致の破棄と再送での完成、refuse-new、上限、create 起点の TTL、送信元ごとのバイト数と送信元数の上限、`evictExpired()`）、新規 `tests/handshake/tls13/fragment_reassembly.test.ts`（接続済みの組に同じ暗号化断片を 70 回、処理済み断片の 1 datagram 1 回の再 ACK、未関連付け server の CH1、悪意ある入力 2 種、hybrid CH / SH を MTU 60〜1200 でロス・逆順・重複・再分割）、新規 `tests/e2e/self13_fragment_duplicates.test.ts`（classic / hybrid、mtu 256、先頭断片 70 回の余分な複製、15% ロス、片方向の逆順、高水位 ≤ 8 件 / 128 KiB）、`self13_large_cert.test.ts` に 16 KB 証明書（mtu 256、全 datagram 複製）、`fragment_ttl.test.ts` を reassembler の `size` / `bufferedBytes` で書き直し。PBT `hybridHandshake` に `duplicateBurst`（65〜200 回、coverage に `duplicate burst`）。classic の `tests/pbt/handshake` は DTLS 1.2 専用で 1.2 の再構成は既に堅牢なので、足していない（1.3 の classic は E2E と `classicServer` バリアントで見る）。
- **旧実装（`731be56bd`、一時 worktree）での失敗を確認**:
  - 「a connected pair survives the same encrypted fragment retransmitted 70 times」: server が `fragment buffer: too many fragments for one message` → fatal alert 40（HandshakeFailure）で切断し、タイムアウト。
  - `self13_fragment_duplicates` の classic / hybrid: どちらもハンドシェイクが止まり 30 秒でタイムアウト。
  - 16 KB 証明書（mtu 256、複製）: タイムアウト（Certificate が 64 断片を超える）。
  - いずれも新実装では pass。
- **レビュー指摘への対応（2026-12-04）**:
  - 破棄した断片の回収: 1.3 では不一致・範囲数超過の断片を**その断片だけ**捨て、受信済み（相手が ACK 済みとみなす）バイトを持つ部分エントリは残す（`onInvalidFragment: "drop-fragment"`。1.2 は従来どおりメッセージごと破棄）。断片を捨てた暗号化レコードは ACK せず、`AntiReplayWindow.unmarkReceived` でレコード番号を replay window から外すので、同じ番号・同じ内容の再送が再び処理される。
  - ACK の判定: 1 レコード内の全断片が「バッファに入った / 完成した / 処理済みの再送」のときだけ ACK 対象にする。1 つでも捨てたら ACK しない（再送で全体を処理し直す。入っていた断片は重複としてまとまる）。
  - 構造検証の順序: 断片ヘッダの検証（長さ上限・本体長・範囲）を処理済み判定より前に行う。認証済みレコードで処理済み message_seq の範囲外断片は致命的エラー。
  - 回帰テスト（実際の暗号化レコード、`fragment_reassembly.test.ts`）: 満杯で捨てたレコードを同じ番号で再送して回収、2 断片中 1 つを捨てたレコードを ACK しない・再送で両方回収、処理済み seq の範囲外断片が致命的。reassembler の単体テストで drop-fragment が受信済みバイトを保つこと。4 件とも修正前のコミット `208165331` で失敗し、修正後に pass することを一時 worktree で確認した。
- **2 回目のレビュー指摘への対応（2026-12-04）**:
  - `keyShareGroups` の順序: `assertDtls13KeyShareGroups` が `namedGroups` の順序を保つ部分列（間が空いてもよい）であることも検査し、逆順なら constructor で throw する（RFC 8446 §4.2.8: key_share は supported_groups と同じ順序）。JSDoc（`Options.keyShareGroups`、`initialKeyShareGroups`）と changelog を合わせた。テスト: 逆順 2 件の拒否、非連続・連続・単独の部分列の受理（`keyExchange.test.ts`）、DtlsClient / DtlsServer の constructor が逆順で throw（`self13_hybrid.test.ts`）。
  - 残余リスクのうち「長さ 0 の部分断片を含む record が未 ACK になる」を直した: 長さ 0 の断片は捨てたものとして数えず、レコードを ACK 対象にする（`fragment_reassembly.test.ts`「a record with an empty fragment of a partial message is ACKed」）。
  - 追加した 5 件のテストは修正前のコミット `54f7df18c` で失敗し、修正後に pass することを一時 worktree で確認した。
  - 残りの残余リスク（拒否した暗号化レコードが 64 件の replay window の外に出た後の同番号再送、送信元 65 以上の先行受信量が予算に入らないこと、epoch 0 の枠の先取りと 30 秒失効）は変えていない。前の 2 つは下の「別件」と同じ根（再送でレコード番号を振り直さない）か、DoS 対策の上限による意図した制限、最後は認証前の DoS 耐性のための既存の方針（refuse-new / 作成時刻起点の TTL）。
- **ガイドの位置づけの変更（ユーザー依頼、2026-12-05）**: `docs/security/post-quantum(.ja).md` をユーザー向けの移行ガイドとして書き直し、内部の詳細と不要な内容を削った。削ったもの: 確認環境の版、ClientHello の大きさ・datagram 数・HelloRetryRequest・wolfSSL / NSS の内部動作（3.7 で書くとしていた ClientHello の大きさ・断片化の説明はこの依頼で取りやめ、`packages/dtls/README.md` と BoringSSL README に残す）、テストファイルや BoringSSL README への参照、証明書生成コストの実測値、攻撃条件 A〜E の表とシグナリングの詳しい分析（結論だけを短く残した）、Firefox 146〜157 の経緯、AES-256 の予定。残したもの: 要点、移行の理由、守られるもの・守られないもの、推奨設定と厳格なポリシー、動作要件、チェックリスト、ブラウザの対応状況（利用者に見える結果だけ）、今後の予定、関連資料。changelog の説明と `doc/_media` の生成物を合わせた。
- **別件として見つけた問題（→ 7.10 で修正済み）**: DTLS 1.3 の再送は同じレコードを同じレコード番号のまま送り直す（`flight-tx.ts` の retransmit。MTU 縮小時だけ番号を振り直す）。1 フライトが 64 レコードを超えると、受信側の 64 レコードの replay window より古くなったレコードは「too old」で捨てられるので、フライトの前半で失われたレコード（や 64 以上逆順に届いたレコード）は二度と受け取れず、ハンドシェイクが止まる。16 KB 証明書を mtu 256 で 10% ロスにすると再現する。`self13_large_cert` の 16 KB テストは、このためロスと逆順を入れていない（テストのコメントに理由を書いた）。

### 7.3 パート 2（hybrid ClientHello）
- **3.4 の 3（SPED + group HRR）→ 解消: (ii) 運べる（変更不要）**。`hybrid-preferred` 同士の SPED 接続で、L1（ICE Binding）の ClientHello が message_seq 0 → 1（HRR 後の CH2）と運ばれ、`warpSpedState: "active"`・X25519MLKEM768 で接続した。`dtlsHybridKeyExchange.test.ts` の SPED テストで `clientHelloSequences()` が `[0, 1]` であることを固定した。`sped.test.ts` の設定エラーは cookie HRR（`dtls.helloRetryRequest`）の話で、group HRR は対象外。
- **SPED 時の key_share（ユーザー指摘、2026-12-05）**: X25519 だけの CH1 だと、hybrid を優先する server（werift、Chromium）との SPED 接続で group HRR が必ず起き、ICE Binding 上の往復が 1 回増える。SPED では CH1 が ICE Binding に入り、SPED を実装する相手（werift、Chromium の BoringSSL）は断片化された CH1 を受け付けるので、X25519 だけにした理由（断片化 CH1 を拒否する server）が当てはまらない。そこで `RTCDtlsTransport` の SPED 経路（`startWithSped`）で、DTLS client が `"hybrid-preferred"` かつ相手の remote description が `a=ice-options` で SPED（`sped` / `googspedv1` / `goog-sped-v1`）を広告しているときだけ、`keyShareGroups: [X25519MLKEM768, X25519]`（従来の 2 share）を渡す（`dtlsSpedKeyShareGroups`、`dtls-types.ts`）。広告がないときは X25519 だけのまま: SPED の相手でなければ同じ CH1 のバイト列で direct DTLS に fallback するため、断片化 CH1 を拒否する server への配慮が必要。
  - 測定（werift 同士、受信 datagram に片道遅延を入れた一時テスト、10 回 / 5 回）: DTLS の connected までの時間は、RTT 100 ms で 2 share 約 229 ms / HRR あり約 260 ms（+31 ms）、RTT 200 ms で約 432 ms / 約 514 ms（+82 ms）。ICE の検査と重なるので 1 RTT 丸ごとではないが、RTT に比例して増える。ループバック（遅延なし）では差はなかった（約 24 ms）。
  - テスト: `dtlsHybridKeyExchange.test.ts` の SPED テストを「SPED を広告する相手には CH1 だけ（`clientHelloSequences()` が `[0]`）で X25519MLKEM768」に変え（変更前の `8f28eddd2` では `[0, 1]` で失敗することを一時 worktree で確認）、offer から `sped` の ice-option だけを除いた場合に HRR → CH2（`[0, 1]`）で X25519MLKEM768 になるテストを足した。Chromium の SPED E2E（`e2e/tests/sped`）に `"hybrid-preferred"` の case を足し（DataChannel / media、両方向）、Chromium offerer（werift が DTLS client で 2 share の CH1）でも SPED のまま X25519MLKEM768 になることを確かめた。
  - relay / TURN の経路（ユーザー質問、2026-12-05）: remote description が SPED を広告していても、ICE が relay の pair を選ぶと DTLS は同じ CH1 で direct に送られる（SPED は relay を運ばない）ので、2 share の断片化 CH1 が TURN 経由で送られる（このチケット以前と同じ挙動）。**問題ないと判断した**。
    - Firefox bug 2047968 の事例は、UDP を遮断した社内網で TURN over TCP/TLS:443 の relay 同士の経路。報告された CH の datagram は 1452 B（+148 B）で、Mozilla の担当者は「TURN server が UDP で送り出すときに IP 断片化される」ことを疑い、ML-KEM の share を送らないことで対処した（根本原因は bug 上で確定していない）。
    - werift は handshake の datagram を 1200 B 以下に断片化して送る。TURN の ChannelData（+4 B）や Send indication（+約 40 B）、IP / UDP ヘッダを足しても 1500 B の MTU に収まるので、「1 datagram が大きすぎて IP 断片化される」という Firefox の原因は当てはまらない。2 share の CH1 は datagram が 1 つから 2 つに増えるだけで、ロス時の再送は通常の断片と同じ。
    - 断片化 CH1 を拒否する server の懸念も当てはまらない: この経路になるのは相手が SPED を広告しているとき（werift、Chromium、Pion）だけ。werift と Chromium が断片化 CH1 を受け付けることは確認済み。Pion（pion/dtls v4 の SPED server）も、2 share の断片化 CH1 を HRR なしで受け付けることを 7.14 の相互接続試験で確認した。
    - テスト: `dtlsHybridKeyExchange.test.ts`「SPED peers on a relay-only path (TURN over %s) send the two-share first ClientHello directly through TURN in datagrams of at most 1200 bytes and negotiate X25519MLKEM768」。ローカルの `NodeTurnServer` に relay 候補だけでつなぎ、client ↔ TURN server を UDP（`turn:`）/ TCP（`turn:…?transport=tcp`）/ TLS（`turns:…?transport=tcp`）の 3 通りで確かめる。TURN へ DTLS を運んだ transport のクラスが指定どおり（`UdpTransport` / `TcpTransport` / `TlsTransport`）で、TURN 経由の CH は message_seq 0 だけ（HRR なし）の複数断片、DTLS datagram は 1200 B 以下、両側とも relay の pair で X25519MLKEM768。
    - **TURN over TCP/TLS の動作確認（ユーザー依頼、2026-12-05）**: 上の 3 件を 5 回ずつ（`--retry=0`）実行し、15/15 通った。問題は見つからず、修正は不要だった。Firefox bug 2047968 と同じ「UDP 遮断網 + TURN over TCP/TLS:443」の構成のうち、client ↔ TURN を TCP / TLS にする部分を再現している。再現していない点: 実際の UDP 遮断（ループバックなので host / srflx を `iceTransportPolicy: "relay"` で外しただけ）、TURN server の relay 側の経路 MTU（ループバックでは IP 断片化が起きない。werift は 1 datagram 1200 B 以下なので、1500 B の経路なら断片化しない）、外部の TURN 実装（coturn など）、ブラウザとの組み合わせ。
- 未確定事項 5（`keyShareGroups` を server 側で指定）: **client と同じく constructor で検証し、server では使わない**（JSDoc に明記）。DTLS 1.3 を含まない `protocolVersions` との併用は throw。
- 未確定事項 3（wolfSSL が HRR 後の断片化された CH2 を受け付けるか）: 実機は未確認。BoringSSL README に「未確認」として記録した。模擬テストは CH1 の規則だけを再現している。→ その後、確認レビューの指摘で CH2 の cookie の位置を直し、CH2 の規則の模擬も足した（7.8）。
- `initialKeyShareGroups(groups, keyShareGroups?)` と `assertDtls13KeyShareGroups` を足し、engine（`connection-base.ts`）と dual CH（`client.ts`）の両方から使う。
- テスト: `keyExchange.test.ts`（規則 7 件、検証エラー 5 件）、`self13_hybrid.test.ts`（hybrid-preferred 同士は HRR → X25519MLKEM768、CH1 は 1 datagram、`keyShareGroups` で 2 share・HRR なし、classic server は HRR なし、dtls-cookie と HRR の 1 回化、断片化 CH1 を拒否する server の模擬 4 件、dual-stack の cookie CH が mtu 内の 1 datagram、dual resume の 1 share / 2 share、anti-amplification を 1 share / 2 share で）。断片化 CH1 を前提にしていた既存テスト（cookie で断片化した CH1、最後の断片が小さい CH の予算、CH 断片のロス、anti-amp）は `keyShareGroups: [X25519MLKEM768, X25519]` で同じ条件を保った。
- 「mtu 200, seeded 20% loss」の seed を 7 / 11 → 3 / 5 に変えた。HRR を経るようになって送信列が変わり、7 / 11 の損失パターンが ServerHello の最後の断片を 4 ラウンド連続で落とし、バックオフ（1 + 2 + 4 + 8 秒）が 30 秒を超えた。断片はラウンドをまたいで蓄積されていて（ログで確認）、werift の不具合ではない。理由はテストに書いた。
- **変更前（`731be56bd`）では、断片化 CH1 を拒否する server の模擬に対して classic / hybrid のどちらの server とも接続できない**ことを一時 worktree で確認した（両方 5 秒でタイムアウト）。
- PBT `hybridHandshake`: `bothHybrid` は HRR 経由、新しい `twoShares`（`keyShareGroups` で 2 share、HRR なし）。各 seed で「グループの HRR はバリアントが必要とするときだけ」を確かめる。
- BoringSSL: シナリオ 1 を「HRR → 0x11ec（`hrr=1`）」に変え、1b（`keyShareGroups` の 2 share、HRR なし）を追加した。`npm run test:boringssl:docker` → **15 passed**。
- **ブラウザ E2E（`f03d8f2e1`、Chromium 159 / Chrome 158 / Firefox 159）**:
  - `npm run e2e`: Chrome 81 passed、DTLS スイート 41 passed（`e2e/tests/dtls/hybridKeyExchange.test.ts` は両 DTLS ロールで X25519MLKEM768。werift が client の方向は Chromium の HRR を経る）。
  - `npm run sped:ci`: 8 passed。
  - Firefox: `npm run firefox:record` → **72 passed / 0 failed / 9 skipped**（当時の記録 `20261204T043208Z-f03d8f2e1-dirty.json` は、レビュー #5 の対応後に clean な HEAD `b4d2291a3` で取り直した `e2e/firefox-runs/20261205T123031Z-b4d2291a3.json`（72 passed / 0 failed / 9 skipped）に置き換えて削除した）。hybrid の 4 件は、werift が DTLS server の方向で両モードとも X25519MLKEM768（HRR 経由。ログで CH の message_seq 1 を確認）、werift が DTLS client の方向で `hybrid-preferred` が x25519、`hybrid-required` が X25519MLKEM768。
  - `npm run examples:e2e` 70 passed、`npm run test:browser --workspace packages/rtp` 3 passed、`packages/ice-server` の `chrome-e2e` 4 passed、`examples/turn-loopback` の `chrome-e2e` 3 passed。

### 7.4 共通の検証
| コマンド | 結果 |
| --- | --- |
| `cd packages/dtls && npm run type && npm test`（`cb62bcbd4`） | type OK、151 files / 1717 passed |
| `npm run type` / `npm run test:small`（パート 2 を含む作業ツリー） | ともに exit 0 |
| `npm run doc` → `npm run doc:check`（`f03d8f2e1` の後） | exit 0 |
| `npm run build` → `npm run test:types --workspace import-test` | exit 0 |
| `npm run test:boringssl:docker` | 15 passed |
| `npm run pbt:deep --workspace packages/dtls -- --baseline <596c50526 の worktree>` | 0 confirmed / 0 pre-existing / 1 flaky。flaky は `handshake`（DTLS 1.2）seeds 11-15 の 1 シャードが 16 並列の負荷下で vitest の外のエラーで終了し、単独の再実行で pass。同じシャードを branch と `596c50526` で 15 回ずつ実行して両方 15/15 pass |
| ブラウザ系スイート | 7.1 / 7.3 のとおり全件 pass。mediasoup interop は 7.6 のとおり 1.65.2 で全件 pass（44 件） |
| `npm run format` | 実行。ルートの format が無関係な `e2e/tests/dtls/fixture.ts` と `packages/sctp/src/index.ts` を書き換えたので戻した |

- changelog: v0.29.4 は未リリース（npm は 0.29.3、`v0.29.4` タグなし）なので、v0.29.4 の節の hybrid の記述を書き直し、再構成の修正（Bug Fixes）と Playwright・テストの追加（Testing & tooling）を足した。リリース前に、v0.29.4 がリリース済みになっていないか確認すること。

### 7.5 レビュー #5（非承認）への対応（2026-12-05）
- **同番号 replay の ACK を datagram 単位で 1 回に**: 同じレコード番号で再送された暗号化レコード（replay）の再 ACK を、レコードごとに送らず、datagram の処理後に 1 回だけ送る（`duplicateHandshakeReAckPending` → `flushDuplicateHandshakeReAck`）。ACK は 1 回で、その datagram の全レコードを含む。`fragment_reassembly.test.ts`「a datagram of replayed handshake records with the same record numbers is re-ACKed once, listing every record」。`self13_final_ack_retry.test.ts` の相互認証のケースは、この挙動に頼らずに Finished を含まない ACK を作るよう直した。
- **ガイドの保護条件**: 移行ガイドは「X25519MLKEM768 を交渉した接続が守られる」と書き、`hybrid-preferred` で相手が X25519 を選べば保護されないこと、必須なら `hybrid-required`、確認は `getStats()` の `warpTlsGroup` であることを明記した。group は DTLS server が選ぶ。
- **ICE restart では再構成バッファを保持**: close / teardown / version fallback / hardDispose だけで clear し、rxGeneration の切り替えでは保持する（§2.2 を更新）。peer は ACK 済みの断片を再送しないので、clear するとハンドシェイクが止まる（テストで clear すると完了しないことを確認）。`self13_rx_generation.test.ts` に仕様を固定するテストを足した。
- **PBT の式**: `drawHybridHandshakeScenario` は `i`（`seed - 1` を 50 seed の周期に折りたたんだ値）、`k = floor(i / 5)` で、variant `i mod 5`、address validation `k mod 2`、client mtu `HYBRID_MTUS[(2i + k) mod 5]`、server mtu `HYBRID_MTUS[(2i + 3k + 2) mod 5]`。連続 8 seed で全 variant・両 address validation・全 mtu、連続 25 seed で (variant, client mtu)、(variant, server mtu)、(client mtu, server mtu) の全 25 組が出る（`tests/pbt/hybridHandshake/generator.test.ts`）。乱数の消費順は変えていない。
- そのほか: `self13_hybrid` の「server classic preference over shares」を `keyShareGroups` で実際に 2 share を送るケースにし、既定の 1 share のケースを別に残した。cookie 付き ClientHello は実測 185 B（既定 mtu 1200 でも mtu 60 でも同じ 1 datagram）で、DTLS README を「約 0.2 KB、小さい mtu でも断片化しない」に直した。SPED の記述（webrtc / dtls README、`keyExchange` の JSDoc）を「実際に SPED で進んだとき」に限り、fallback / relay では通常の datagram になること、relay では 2 share の CH1 が TURN 経由で届くことを書いた。
- Firefox 記録: 上の変更をコミットした clean な HEAD `b4d2291a3` で `npm run firefox:record` を実行し、72 passed / 0 failed / 9 skipped（`e2e/firefox-runs/20261205T123031Z-b4d2291a3.json`、`dirty: false`）。古い dirty の記録は削除した。記録ツールが自動で消した無関係の古い記録（`20261116T011924Z-e535dc54d.json`）は依頼外なので戻した。
- 対象外のまま（別のフォローアップ）: 64 レコードの replay window の外での同番号再送（→ 7.10 で再送のレコード番号を振り直して解消）、送信元 64 件の上限、epoch 0 のバッファ枠の 30 秒失効。

### 7.6 mediasoup interop の Playwright 1.65.2（確認レビューの非承認への対応、2026-12-05）
- **submodule 側のコミット**: `integration/werift-mediasoup-interop` のリポジトリにローカルブランチ `ticket/78bd32d4-c1cf-4e43-b9a7-41a6d951f054` を作り、コミット `28131272274a972b4af9ccf60b06e097387cfa08`（親 `63bc5d5`、"build: update Playwright to 1.65.2 (Chromium 159)"）を入れた。
  - 変更は `package.json` の `"playwright": "1.55.1"` → `"1.65.2"`（fixture の依存はすべて固定の版なので、固定のまま）と `package-lock.json` だけ。
  - lock の差分は `playwright` / `playwright-core` の 2 パッケージと、playwright 1.65 が optional dependency の `fsevents` をやめたことによる `node_modules/playwright/node_modules/fsevents` の項目の削除だけ（playwright 自身の依存の範囲）。
  - 作業は一時 worktree（`git -C integration/werift-mediasoup-interop worktree add --detach`）で行った。`integration/werift-mediasoup-interop` 自体の HEAD は `63bc5d51e710dfd31446f638e6d4c785900e76a1` のままで、親リポジトリの gitlink は変えていない。
- **検証**（その一時 worktree で、CI の mediasoup-interop job と同じ手順）: werift のソースは `WERIFT_REPO_ROOT=/workspace`（HEAD `9665ce9f6`、clean。werift の変更をすべて含む）、ブラウザは `PLAYWRIGHT_BROWSERS_PATH` に入れた Playwright Chromium 159.0.8154.6（revision 1255）、Node は v24.22.3。

  | コマンド | 結果 |
  | --- | --- |
  | `npm run type` | exit 0 |
  | `npm run test:small` | 7/7 pass |
  | `npm run test:interop` | 27/27 pass |
  | `npm run test:browser` | 10/10 pass（B1〜B10。B10 は mediasoup 3.19.2 の legacy worker 経由） |

  - 環境上の注意: このコンテナの python3 には pip がなく、`mediasoup-legacy`（3.19.2）は prebuilt worker がないのでソースからビルドする。通常の `npm install` は postinstall で失敗するため、`npm install --ignore-scripts` の後に `node_modules/mediasoup` で `node npm-scripts.mjs postinstall`（prebuilt を取得）、`node_modules/esbuild` で `node install.js`、`node_modules/mediasoup-legacy` で `PYTHONPATH=<get-pip.py --target で入れた pip> node npm-scripts.mjs postinstall`（worker をビルド）を実行した。CI（ubuntu-latest、pip あり）では通常の `npm ci` で済む。
- **push と gitlink の更新をしなかった理由**: コンテナからは push できない（github.com は ssh に書き換えられているが ssh がない。IDE の push 転送 `ticket push` は親リポジトリのチケットブランチ専用で、利用者が git-policy で許可したときだけ使える）。未 push のコミットを gitlink に指定すると、CI の `git submodule update --init` と、ほかの worktree や develop へのマージで submodule を取得できなくなる。
- **利用者に必要な残り作業**:
  （この 4 項目はすべて 7.7 で実施した）
  1. ホスト側で submodule のブランチを push する: `git -C integration/werift-mediasoup-interop push origin ticket/78bd32d4-c1cf-4e43-b9a7-41a6d951f054`
  2. 親リポジトリで gitlink を更新してコミットする: `git -C integration/werift-mediasoup-interop checkout 28131272274a972b4af9ccf60b06e097387cfa08 && git add integration/werift-mediasoup-interop && git commit -m "build: bump werift-mediasoup-interop to Playwright 1.65.2"`
  3. CI の `mediasoup-interop` job が通ることを確かめる。
  4. submodule 側のブランチを、submodule のリポジトリの develop にマージする。
- changelog: fixture（テスト基盤）の更新で、werift の利用者に見える変更ではないので、記述は足していない。

### 7.7 submodule の push と gitlink の更新（2026-12-06）
利用者が push 権限を与えたので、7.6 の残り作業をホスト側で行った。
1. submodule のブランチ `ticket/78bd32d4-c1cf-4e43-b9a7-41a6d951f054`（`2813127`）を `werift-mediasoup-interop` の origin に push した。
2. 親リポジトリの gitlink を `63bc5d5` → `2813127` に更新し、`c04b02d6f`（"build: bump werift-mediasoup-interop to Playwright 1.65.2"）としてコミットした。
3. 親のチケットブランチを origin に push し、`nodejs.yml` を `workflow_dispatch` で実行した（run `47608614283`、HEAD `c04b02d6f`）。`mediasoup-interop (24.x)` job は success。CI は submodule を `2813127` で取得し（`git submodule update --init`）、Node v24.22.3 で `npm ci` → type → test:small 7/7 → test:interop 27/27 → test:browser 10/10 が pass した。同じ run の `build (24.x)`・`build (26.x)`・`firefox-e2e`・`DTLS 1.3 BoringSSL interop (P0)` もすべて success で、run 全体が success。
4. CI が通った後、submodule の develop を `63bc5d5` → `2813127` に fast-forward した（merge commit なし）。

### 7.8 確認レビューの指摘への対応: CH2 の cookie の位置と README の矛盾（2026-12-06）
- **CH2 の cookie を `key_share` より前に置いた**（`engine/v1_3/flight/client/flight1.ts` `buildClientHelloExtensions`）。
  - 問題: cookie は拡張の最後（`key_share` と `signature_algorithms` の後）にあった。既定の hybrid-preferred client が cookie + hybrid の HRR を受けると、CH2（1,409 B、1,216 B の hybrid share を含む）は既定の mtu で断片化され、先頭断片（本体の先頭 1,175 B）は `key_share` の途中で終わり、cookie はオフセット約 1,300 からだった。`WOLFSSL_DTLS_CH_FRAG` を有効にしたステートレスな wolfSSL は先頭断片だけで cookie を検証できないと CH2 を捨てるので（wolfSSL #11697）、再送しても接続できない。既存の模擬（`createFragmentedClientHello1Filter`）は `message_seq == 0` だけを見ていたので検出できなかった。
  - 修正: cookie を `supported_versions` の直後に置く。RFC 8446 §4.2 で順序の制約があるのは `pre_shared_key`（werift は送らない）だけで、werift server の CH1 / CH2 の比較（`flight2.ts`）は順序に依存しない。実測（既定の mtu）: `supported_versions` がオフセット 44〜51、cookie が 51〜161、`key_share` が 173〜1,399 で、先頭断片 1,175 B に `supported_versions` と cookie の全体が入る。
  - テスト: `tests/hybrid13.ts` に `createStatelessCookieServerFilter`（CH1 の断片を捨て、message_seq ≥ 1 の CH の先頭断片に `supported_versions` と cookie の全体がなければ捨てる）と `clientHelloExtensionsWithin` / `epoch0FirstFragment` を足した。`self13_hybrid.test.ts`「a stateless cookie server that verifies the cookie from the first ClientHello fragment」で、既定の hybrid-preferred client（1.3 のみ / dual-stack）× cookie + hybrid 優先 server が HRR 1 回で X25519MLKEM768 になり、CH2 は断片化され、先頭断片に両方の拡張が入り、本文で cookie が `key_share` より前にあることを確かめる。修正前の `flight1.ts`（HEAD `9ea9dc81f`）では 2 件ともタイムアウトで失敗することを一時 worktree で確かめた。
- **WebRTC README の矛盾を直した**: `packages/webrtc/README.md` の `"hybrid-preferred"` の項は「hybrid と X25519 の両 share を送る」と書いていた。既定は X25519 の share だけで、`sped: true` かつ相手が SPED を広告したときだけ両 share を送る、と同じ節の下段にそろえた。`npm run doc` で `doc/README.md` を再生成した。
- **類似箇所の確認**: README / JSDoc / ガイド / BoringSSL README / changelog で「既定で両 share」と読める記述を検索し、ほかにないことを確かめた（`keyShareGroups: [X25519MLKEM768, X25519]` を明示した場合と SPED の場合の記述は正しい）。dtls README と BoringSSL README の wolfSSL の記述を、cookie の位置と `WOLFSSL_DTLS_CH_FRAG` の規則に合わせて書き直した。changelog の Bug Fixes に 1 項目を足した。
- 検証（未コミットの作業ツリー）: dtls `npm run type` exit 0、`npm test` 152 files / 1759 passed / 13 skipped、`npm run test:boringssl:docker` 15 passed、`pbt:deep --suite hybridHandshake --seeds 50 --jobs 4` 50 passed / 0 failed、webrtc の `dtlsHybridKeyExchange` / `moduleState` / `monkeyPatch` 35 passed、ルートの `npm run type` exit 0、`npm run format` で書き換えなし、`npm run doc` 2 回で同じ差分。ブラウザ E2E（Chrome / Firefox / SPED）は今回は再実行していない。

### 7.9 確認レビューの指摘への対応: webrtc の cookie HRR と SPED の 2 件の timeout（2026-12-06）
- **基準との比較**: 指摘の 3 件（`dtls13.test.ts`「helloRetryRequest: true では cookie 付き HRR の後に接続できる」、`sped.test.ts`「handshake 開始後の ICE restart でも datachannel が開く」「DTLS error は ICE connected のまま SPED を disabled にする」）は、develop（`f498247af`）と CH2 の cookie の位置を変える前の `9ea9dc81f` の一時 worktree でも同じように失敗した。この差分による退行ではなく、ネットワーク・インタフェースが複数あるホストで出る既存の不具合。それぞれ根本原因を直した。
- **cookie HRR（実装の不具合）**: ICE（`peerIdentityMode: "authenticated-single-peer"`）では、DTLS 1.3 の cookie が CH1 の送信元アドレスに結び付けられていた。CH1 と CH2 の間で ICE の nominated pair が変わると（実測: CH1 は 192.168.0.100、CH2 は 172.20.0.1 から）、server は cookie を `illegal_parameter` で拒否し、接続が完了しなかった。DTLS 1.2 の HelloVerifyRequest の cookie（`DtlsServer.cookiePeerKey`）と同じく、`authenticated-single-peer` では cookie をアドレスに結び付けないようにした（`Dtls13ConnectionBase.cookiePeerKey`。cookie の発行（`flight2.ts`）と検証（`flight4.ts`）で使う）。`"datagram-address"` では従来どおり送信元アドレスに結び付ける。
  - テスト: `pre_cookie_and_validation.test.ts`「cookie peer binding when the second ClientHello arrives from another address」。HRR の後に client の送信元を変え、`authenticated-single-peer` では完了し、`datagram-address` では完了しないことを確かめる。修正前の `cookiePeerKey` では前者が失敗することを確かめた。webrtc の `dtls13.test.ts` の該当テストも通るようになった。
- **SPED の 2 件（テストの競合）**: pc2（DTLS client）は `setLocalDescription` の中で最初の check（ClientHello 入りの Binding）を送ることがある。テストは `setLocalDescription` の後に `spyConnectionWire` で送信を差し替えていたので、最初の非空 DATA を取り逃がし、`waitUntil(() => !!hold.message)` が timeout していた（`setLocalDescription` 直後に check が IN_PROGRESS であることを確かめた）。同じファイルのほかのテストが使っている `spyWhenReady`（protocol が追加された時点で差し替える）を、pc2 の `setLocalDescription` の前に呼ぶように変えた。werift の実装は変えていない。
- **前回の指摘（epoch 0 の拒否レコード）の確認**: DTLS 1.3 の replay window は暗号化レコードだけに使われ（`record.ts` の `mayReceive` / `markAsReceived`）、epoch 0 の平文レコードは使わない。そのため、満杯で捨てた epoch 0 の ClientHello レコードは、同じレコード番号で再送されれば再構成に回る。これを `fragment_reassembly.test.ts`「an epoch-0 ClientHello record the full buffer refused is reassembled when it is resent with the same record number」で固定した。
- 検証（未コミットの作業ツリー）: dtls `npm run type` exit 0、`npm test` 152 files / 1762 passed / 13 skipped。webrtc `npm test` 160 files / 3698 passed / 194 skipped（失敗 0）。`sped.test.ts` + `dtls13.test.ts` を `--retry=0` で 3 回、各 68/68 passed。`npm run test:interop-develop`（develop `f498247af`）161 passed。ルートの `npm run type` exit 0、`npm run format` で書き換えなし、`npm run doc` で `doc/` の差分なし。BoringSSL、ブラウザ E2E、pbt:deep は今回は再実行していない。

### 7.10 確認レビューの指摘への対応: 送信元ごとの epoch 0 再構成と、再送のレコード番号（2026-12-06）
- **送信元ごとの epoch 0 再構成**: 共通化した `HandshakeReassembler` のキーは送信元を含まず、完全なメッセージが届くと同じキーの部分エントリを消していた。cookie 交換前の UDP server に、別の接続試行から同じ型・message_seq・全長の ClientHello（完全版）が届くと、受信途中の ClientHello の断片が消えていた（比較元は完全版をそのまま渡していたので、共通化で生じた）。`HandshakeFragmentSource.scope` を足し、DTLS 1.3 engine は `"datagram-address"` の epoch 0 で送信元をキーに含める。完全版は同じ送信元の部分エントリだけを置き換え、範囲が重なって中身の違う断片も別の部分メッセージとして持つ。バッファ全体の上限（8 件 / 128 KiB）は共有のまま。ICE（`authenticated-single-peer`）では送信元を含めず、nominated pair が変わっても同じトランスポートの断片をまとめる。
  - テスト: `fragment_reassembly.test.ts`「an unassociated server reassembles same-shaped ClientHellos of two sources apart」（scope なしでは失敗することを確かめた）、「over ICE (authenticated-single-peer) the fragments of one ClientHello from two addresses are reassembled together」、`reassembler.test.ts`「keeps messages of distinct scopes apart」。
- **ACK と replay 検査を独立させ、再送に新しいレコード番号を使う**: 断片を保持できなかった暗号化レコードの番号を replay window から外す処理（`unmarkReceived`。このチケットで足したもの）をやめ、`AntiReplayWindow` をベースと同じに戻した（RFC 9147 §4.5.1）。代わりに送信側は、再送のたびに未 ACK のハンドシェイクデータ（と ServerHello）を新しいレコード番号で保護し直す（`flight-tx.ts` `renumberPendingFlight`、§5.2）。以前の番号も `pendingFlightRecordAliases` に残し、どの番号の ACK でもそのレコードを確認済みにする。これで、7.2 の「別件」（64 レコードを超えるフライトで、replay window の外に出た前半のレコードが同じ番号で再送されて捨てられ続ける）も解消した。
  - テスト: `fragment_reassembly.test.ts`「a retransmitted flight uses new record numbers, and an ACK of the earlier numbers still acknowledges it」（server は KeyUpdate を 1 回だけ処理する）、満杯で捨てたレコードの 2 件（同じ番号の再受信は replay として捨て、新しい番号の再送は受理して ACK する）。`self13_large_cert.test.ts`「a 16 KB certificate over mtu 256 recovers the first records of the server flight lost behind the 64-record replay window」は、再送の番号を振り直さないと 30 秒で timeout することを確かめた。
  - 再送のバイト列が同じであることに頼っていたテスト 2 件を直した: `self13_dual_hvr_resume.test.ts`（CH-A の再送をレコードヘッダを除いた本体で判定）、`self13_rx_generation.test.ts`（各送信回の先頭 3 datagram を位置で選ぶ）。
  - SPED（DTLS-in-STUN）は作られたフライトをそのまま運ぶ（retransmission mode `"external"`）ので、SPED の再送は従来どおり同じレコードを繰り返す。SPED のフライトは小さく、受信側の満杯で断片を捨てる状況は通常起きない。
- **類似箇所**: DTLS 1.2 の再構成（`socket.ts`）のキーも送信元を含まないが、DTLS 1.2 は以前から同じ動作でこのチケットの変更ではないため変えていない。
- `git diff --check` の指摘（チケット末尾の空行）を直した。
- 検証（未コミットの作業ツリー）: dtls `npm run type` exit 0、`npm test` 152 files / 1767 passed / 13 skipped。`npm run pbt:deep -- --seeds 100 --jobs 6`（handshake / tamper / hybridHandshake / helloVerifyRequest / keyShare / recordPacking / recordSequence）すべて 100 passed、0 confirmed。webrtc `npm test` 3698 passed / 194 skipped（失敗 0）。`npm run test:interop-develop`（develop `f498247af`）161 passed。`npm run test:boringssl:docker` 15 passed。Chromium の DTLS スイート（`node run-dtls-ci.js prod`）41 passed、`npm run sped:ci` 12 passed。Firefox E2E と `npm run e2e` 全件は再実行していない。

### 7.11 確認レビューの指摘への対応: 大きな再送 datagram の再 ACK と、移行ガイドのシグナリング認証（2026-12-06）
- **再 ACK が 1 ACK の上限で打ち切られていた**: 7.5 で datagram 単位にまとめた再 ACK（`flushDuplicateHandshakeReAck`）は `sendAck()` を 1 回だけ呼んでいた。1 つの ACK は MTU と `MAX_ACK_RECORD_NUMBERS`（32）までのレコード番号を古い順に載せるので、33 レコード以上の datagram を同じ番号で再送されると、毎回先頭 32 件だけを ACK し、末尾が残っていた（ベースはレコードごとに ACK していたので全件を ACK していた）。キューが空になるまで MTU 内の ACK を続けて送るようにした（`sendQueuedAcks`。ほかの経路の `finishHandshakeRecordAck` と同じ扱い）。
  - テスト: `fragment_reassembly.test.ts`「a replayed datagram of more records than one ACK holds is re-ACKed in several ACKs that list every record, on every retransmission」。処理済みメッセージの断片を載せた 33 レコード（1,155 B）の datagram を同じ番号で 2 回再送し、どちらの回も 33 件すべてが実際に送った ACK に載ることを確かめる。修正前は 32 件で失敗することを確かめた。
  - 類似箇所: `sendAck()` の呼び出しはほかに `finishHandshakeRecordAck`（すでにキューが空になるまで送る）と中間 ACK（レコードごと）だけで、同じ問題はない。
- **移行ガイドのシグナリング認証**: 日英のガイドで、シグナリングの保護を「鍵交換」（hybrid TLS は記録されたシグナリングの解読を防ぐが、サーバを認証しない）と「サーバの認証」（HTTPS 証明書は ECDSA / RSA で耐量子ではなく、長期間使われ公開されているので、オフラインで解読され続け得る。破られる・盗まれると `a=fingerprint` を差し替えられ、DTLS 証明書を接続ごとに作っていても防げない）に分けて書いた。「事実上安全」の結論に「シグナリングサーバの認証が破られない限り」という前提を明記し、チェックリストに「シグナリングサーバの長期間使う HTTPS 証明書の限界を把握する」（短い有効期間と鍵の更新、鍵の保護、アプリでのエンドツーエンド認証、ML-DSA 証明書への移行計画）を追加した。changelog のガイドの説明も合わせた。`npm run doc` で `doc/_media` を再生成した。
- 検証（未コミットの作業ツリー）: dtls `npm run type` exit 0、`npm test` 152 files / 1768 passed / 13 skipped、`pbt:deep --suite handshake,hybridHandshake,tamper --seeds 50 --jobs 6` 0 confirmed。ドキュメントだけの部分はテスト対象外。

### 7.12 追加対応: 部分メッセージの失効・閉塞でハンドシェイクが止まる 2 件（2026-12-07）
作業開始時: HEAD `0c245a703`（develop を取り込んだマージ。指示の基準 `965125990` を含む）、未コミットの変更なし。再現確認は一時 worktree（`git worktree add --detach … 965125990`）で行った。

1. **認証済み epoch の部分メッセージが 30 秒で失効し、ACK 済みの断片が戻らない**
   - 再現: `fragment_ttl.test.ts`「an authenticated partial message whose missing fragment arrives after FRAGMENT_TTL_MS still completes」。mtu 300 の server フライトで 1 datagram（Certificate の途中）を各送信回で落とし続け、client が残りを ACK して server の再送待ちがその分だけになってから、時計を 35 秒進めて通す。`965125990` では 30 秒の timeout で失敗し（ACK 済みの断片が失効して二度と届かない）、修正後は完了する。
   - 修正: `HandshakeFragmentSource.lifetimeMs`（部分メッセージごとの寿命）を足し、DTLS 1.3 engine は epoch ≥ 1 で `AUTHENTICATED_FRAGMENT_TTL_MS`（400 秒）を渡す。起点は作成時刻のまま（延命攻撃への対策を保つ）。値の根拠: werift の再送（RTO 1 秒から倍々、上限 60 秒、`maxRetransmit` 10）は 1+2+4+8+16+32+5×60 = 363 秒続き、その後はハンドシェイク自体が失敗する。これを作るのは認証済みの相手だけで、上限（8 件 / 128 KiB / 64 範囲）は変えない。epoch 0 は従来どおり作成時刻から 30 秒。最終更新から数える案は、RTO の間隔が 60 秒まで伸び、連続ロスでは更新の間隔がさらに空くので採らなかった。
   - テスト: 上の engine テスト、`fragment_ttl.test.ts`「an authenticated partial message outlives FRAGMENT_TTL_MS and expires after AUTHENTICATED_FRAGMENT_TTL_MS」（epoch 0 の既存テストは epoch 0 の 30 秒を確かめるよう直した）、`reassembler.test.ts`「a per-message lifetime keeps a partial message past entryLifetimeMs」。
2. **epoch 0 で、同じ送信元の古い部分 ClientHello が新しい試行を塞ぐ**
   - 事前確認 1（ACK）: cookie 交換前の server（`dtls-cookie` / `none` の両方）に断片化した CH1 の先頭だけを送り、1.5 秒の間 server が何も送らないことを一時テストで確かめた。epoch 0 の ClientHello の断片は ACK されないので、client は CH1 の全断片を再送する。部分メッセージを捨てても作り直しても、ACK 済みのバイトは失われない。
   - 事前確認 2（偽装）: 送信元を偽装した攻撃者は、現在でも 1 datagram で食い違う部分メッセージを植え、30 秒ごとに植え直せば被害者の CH1 を塞ぎ続けられる。作り直す方式では、攻撃者は被害者の断片の間に送り続けなければならず、被害者の全断片の再送は完成する。また、空いた範囲を偽装バイトで埋めて混合を作ることは以前から可能で、変わらない。悪化しないと判断した。
   - 再現: `fragment_reassembly.test.ts`「a new ClientHello from the same source replaces its contradicting partial ClientHello without waiting for it to expire」。同じ送信元が CH1 の先頭だけを送ったあと、別の中身で同じ長さの CH1 を全断片送る。`965125990` では、古い先頭と新しい残りの混合が ClientHello として処理された（server は応答する。client の実際の CH1 と transcript が合わないのでハンドシェイクは完了しないはずだが、これはコードからの推論で、実際の接続では確かめていない）。修正後は新しい CH1 だけが完成し、server が HRR を返す。別の送信元の部分メッセージは残る。
   - 修正: (b) を採用した。`HandshakeFragmentSource.restartOnConflict` を足し、食い違う断片でその送信元の部分メッセージを作り直す（受信済みの範囲・送信元ごとの受信バイト数・作成時刻をリセット）。DTLS 1.3 engine は `"datagram-address"` の epoch 0（送信元ごとに分けているとき）だけで使う。(a) の「メッセージを捨てる」は、新しい試行の最初の断片も失われ、client の再送を待つことになるので採らなかった。認証済み epoch（`drop-fragment` のまま）、ICE（`authenticated-single-peer`。送信元で分けない）、DTLS 1.2 の再構成は変えていない。
   - テスト: 上の再現テスト、「a spoofed contradicting fragment does not stop the source's complete ClientHello resend」（偽装した断片の後でも、全断片の再送で正しい ClientHello が完成する）、`reassembler.test.ts`「restartOnConflict starts a partial message over from a contradicting fragment」。既存の「an unassociated server reassembles same-shaped ClientHellos of two sources apart」も通る。
- ドキュメント: `DTLS13_REASSEMBLER_OPTIONS`・`FRAGMENT_TTL_MS`・`AUTHENTICATED_FRAGMENT_TTL_MS`・`HandshakeFragmentSource` と `reassemble` の JSDoc、changelog の v0.29.4 Bug Fixes。公開 API は変わらない（`npm run doc` で生成物の差分なし）ので、`doc:check` / `test:types` は実行していない。
- 検証（`ticket queue-command` で順に実行）: dtls `npm run type` exit 0、`npm test` 152 files / 1774 passed / 13 skipped（retry なし）。`pbt:deep --suite handshake,hybridHandshake,tamper --seeds 50` 各 50 passed、0 confirmed。webrtc の `dtlsHybridKeyExchange` / `dtls13` / `sped` / `moduleState` / `monkeyPatch` 103 passed。`npm run test:boringssl:docker` 15 passed。ルートの `npm run type` exit 0。`npm run format` で書き換えなし。ブラウザ E2E、webrtc `npm test` 全件、`test:interop-develop` は実行していない。

### 7.13 受け入れテストとテストの PBT 化（2026-12-07）
**受け入れテスト**: `packages/dtls/tests/handshake/tls13/acceptance.test.ts`（6 件、約 0.4 秒）。目的を利用者から見える振る舞いの 3 文にした。
- 2章（重複）: 断片を範囲の上限（64）を超えて 70 回ずつ重複させる経路でも、classic / hybrid-preferred のハンドシェイクが完了し、データが往復する。
- 2章（切断しない）: 接続中に、未完成メッセージの断片がバッファの上限（8 件）を超えて繰り返し届いても、fatal alert で切れず、データが往復する。
- 3章: hybrid-preferred の client が、断片化された CH1 を拒否する server（classic → X25519、hybrid 優先 → HRR 経由で X25519MLKEM768）と、CH2 の先頭断片で cookie を検証するステートレスな server（X25519MLKEM768）に接続する。

10 回続けて実行して 10 回とも通過した。実装を 1 か所ずつ壊して実行した結果（スクリプトで書き換え、`finally` で復元。`src` に差分が残らないことを確認）:

| 壊した箇所 | 落ちたテスト |
| --- | --- |
| B1: 重複断片も範囲の上限に数える（旧実装の断片数の上限） | 2章（重複）classic / hybrid-preferred |
| B2: 認証済みレコードで捨てた断片を fatal にする（旧実装の throw） | 2章（切断しない） |
| B3: hybrid-preferred の CH1 を 2 share に戻す | 3章の 3 件 |
| B4: CH2 の cookie を key_share の後に戻す | 3章（ステートレスな cookie server） |
| B5: server が share のない hybrid を HRR で求めない | 3章（hybrid 優先の 2 件）、2章（重複）hybrid-preferred |
| B1 + B2（旧実装相当） | 2章の 3 件 |

修正前の `731be56bd`（一時 worktree。テストと共通ユーティリティだけを持ち込んだ）では 6 件すべてが失敗した。受け入れテストで実装の問題は見つからず、実装は変えていない。

作業中、`tests/e2e/acceptance.test.ts`（別チケット 7c150f1d の受け入れテスト）を誤って上書きしたが、元の内容に戻し（差分なし）、このチケットの受け入れテストは `tests/handshake/tls13/` に置いた。

**PBT 化**: このチケットで追加したテストのうち、入力の組み合わせで表せるものを property テストにした（`packages/pbt` の規約、各 `tests/pbt/suites.ts` に登録）。各 property は、該当する実装を壊すと落ちることを確かめた。
| property | 置き換えた例示テスト | 壊して確かめた箇所（失敗した件数。seed とカバレッジ検査の合計） |
| --- | --- | --- |
| `dtls/tests/pbt/reassembler`（モデルとの一致: scope ごとの再構成、重複・切り直し、分割なしのメッセージ、作成時刻からの寿命、メッセージごとの寿命、食い違う新しい試行での作り直し、`size` / `bufferedBytes`） | `reassembler.test.ts` の 6 件（分割なしのメッセージが部分コピーを消す、別の境界での再送、scope、create lifetime、メッセージごとの寿命、restartOnConflict） | scope を無視 181/201、lifetimeMs を無視 125/201、作り直しなし 39/201、範囲をマージしない 32/201 |
| `dtls/tests/pbt/keyShareGroups`（`assertDtls13KeyShareGroups` の受理条件と最初の違反、`initialKeyShareGroups` の規則） | `keyExchange.test.ts` の 4 表（initialKeyShareGroups、rejects、順序違反、部分列の受理） | 順序の検査を外す 174/201、2 share に戻す 199/201 |
| `dtls/tests/pbt/reAck`（同じ番号で再送された datagram の再 ACK: 全番号を載せ、ACK の数は ⌈件数 / 上限⌉） | `fragment_reassembly.test.ts` の 2 件（3 件・33 件の再 ACK） | 1 回だけ sendAck 26/51、レコードごとに ACK 51/51 |
| `webrtc/tests/pbt/spedKeyShare`（`dtlsSpedKeyShareGroups`: hybrid-preferred で SPED のトークンがあるときだけ 2 share） | `tests/transport/dtlsSpedKeyShareGroups.test.ts`（削除） | goog-sped-v1 を外す 85/201、モードを問わない 201/201 |

置き換えたテスト名を参照していた `src` のリンクは property のファイルに付け替えた。PBT 化しなかったもの: 実時間・実ソケットのシナリオで、条件の組み合わせが少ないもの（cookie のアドレス結び付け、ICE restart での保持、TTL の engine テスト、再送の番号付け替え、送信元ごとの epoch 0 再構成の engine テスト、hybrid の e2e）。これらの組み合わせは既存の `hybridHandshake` / `handshake` property が実ハンドシェイクで探索している。
- 検証（`ticket queue-command`）: dtls `npm run type` exit 0、`npm test` 156 files / 2213 passed / 13 skipped（retry なし）。`pbt:deep --suite reassembler,keyShareGroups,reAck,hybridHandshake --seeds 300` 各 300 passed、0 confirmed。webrtc `npm run type` exit 0、`spedKeyShare` / `suites.test.ts` / `dtlsHybridKeyExchange` / `moduleState` / `monkeyPatch` 248 passed、`pbt:deep --suite spedKeyShare --seeds 1000` 1000 passed。ルートの `npm run type` exit 0、`npm run format` と `lint:imports` で指摘なし。`npm run doc` で `doc/interfaces/Options.md` を再生成した。

### 7.14 Pion と Chromium（BoringSSL）との相互接続試験（2026-12-07）

作業開始時: HEAD `4c1d72856`、未コミットの変更なし。

**Pion（pion/webrtc#3362 + pion/dtls v4。DTLS 1.3 と X25519MLKEM768 を既定で持ち、hybrid を優先する）**

- ハーネス（`tools/pion-webrtc-sped`）に環境変数 `PION_SPED` / `PION_DTLS_MAX_VERSION` / `PION_CURVES` を追加し、`sped-pion-webrtc.test.ts` に 24 件の組み合わせを足した: werift `keyExchange`（classic / hybrid-preferred / hybrid-required）× SPED あり / なし × werift が DTLS client / server、X25519 のみの Pion（hybrid-preferred は X25519 に、hybrid-required は接続しない）、DTLS 1.2 のみの Pion × werift `[1.3, 1.2]`。
- **発見した不具合（修正済み）**: DTLS 1.2 のみの Pion に、werift `[1.3, 1.2]` の dual-stack client が接続できなかった（develop でも同じ）。dual-stack の cookie 経路（`resendDualClientHelloWithCookie`）が cookie 付き ClientHello を `message_seq` 0 で送っていたため。RFC 6347 §4.2.2 では 1 で、pion/dtls は 1 以外を受け付けずに HelloVerifyRequest を返し直す。werift はその HVR を古いものとして無視し続け、止まっていた。
  - 修正: 経路が認証済み（ICE、`authenticated-single-peer`）のときは `message_seq` 1 で送る。素の UDP（`datagram-address`）では 0 のまま。偽の HelloVerifyRequest の後に、本物の DTLS 1.3 server が CH-A に答えている場合、1 だと server が次のメッセージと取り違えて `unexpected_message` で切断するため（既存の `self13_dual_hvr_resume.test.ts` 2 件が 1 では失敗した）。この使い分けは、ICE では HVR を相手からのものとして CH-A の再送を止める、既存の方針と同じ。
  - 回帰テスト: `tests/e2e/self12_dual_cookie_message_seq.test.ts`（ICE では 1 で、1 以外を捨てる server とも接続する／素の UDP では 0）。1 件目は修正前の HEAD で失敗する。
  - 残る制約: 素の UDP の dual-stack client は、RFC 6347 どおり `message_seq` 1 を求める DTLS 1.2 server（pion/dtls を単体で使う場合など）とは今も接続できない。
- Pion の SPED server が、werift の 2 share の断片化 CH1 を HRR なしで受け付け、X25519MLKEM768 になることを確認した（7.3 の未確認事項を解消）。
- 既存の不安定さ（修正していない）: SPED で werift が DTLS client のとき、15 回に 1〜2 回 `warpSpedState` が `"fallback"` になる（接続は完了する）。develop でも 12 回中 1 回起き、classic と hybrid で頻度は同程度なので、このチケットの変更によるものではない。fallback を始める関数は呼ばれておらず、SPED の状態判定（`peerSupport` や経路の選択）の問題とみられる。新しい組み合わせの試験は、SPED の case で `active` か `fallback` であることだけを確かめる。既存の 4 件（`active` を求める）は変えていない。
- 結果: 28 件 × 5 回、全件通過。

**Chromium（BoringSSL）**

- BoringSSL の相互接続試験に、ロス・重複・小さい MTU の 8 件を追加した（werift の送信の 1/3 を落とす、BoringSSL の送信の 1/3 を落とす、BoringSSL の送信をすべて重複させる、werift の mtu 300 で送信の 1/3 を落とす。それぞれ werift が client / server の 2 方向）。
- ハーネス `dtls13_echo` は BoringSSL の DTLS タイマーを動かしておらず、ロスがあると BoringSSL 側が再送しないため止まっていた（試験の不備）。非ブロッキングのソケットと `DTLSv1_get_timeout` / `DTLSv1_handle_timeout` で、Chromium と同じようにタイマーを動かすようにした。werift の client はアプリデータを echo が返るまで送り直す（DTLS はアプリデータを再送しないため）。
- 結果: Docker で 23 件 × 3 回、全件通過。werift 側の不具合は見つからなかった。
- 実際の Chromium 159: DTLS スイート 41 件、SPED スイート 12 件が通過した。通常の Chrome スイートは 81 件中 2 件が失敗した（`ice/nomination` の「relay から host へ移る（werift が offer）」）。develop と、今回の作業前の HEAD でも同じ 2 件が失敗する。Chrome は werift の relay を prflx として記録し、その address を空で返す（port も werift の relay 候補と一致しない）。試験が relay のときだけ成り立つアドレスとポートの一致を確かめているためで、DTLS とは無関係の ICE の E2E の期待値の問題。このチケットでは直していない。

**検証**: ルートの `npm run type`、dtls `npm run type` / `npm test`（2215 passed）、webrtc `npm run type` / `npm test`（4453 passed）、`pbt:deep`（helloVerifyRequest / handshake / hybridHandshake 各 100 seed、失敗 0）、`npm run format`（書き換えなし）。

### 7.15 cookie ClientHello の `message_seq` の再検討と、古い werift との相互接続（2026-12-08）

作業開始時: HEAD `d077d832a`（7.14 の変更を含む）、未コミットの変更なし。

- **背景**: 7.14 では、素の UDP の cookie ClientHello を `message_seq` 0 のままにした。0 を前提にしていた既存の競合テスト（偽の HelloVerifyRequest の後に本物の DTLS 1.3 server が CH-A に答える）が、1 だと werift の DTLS 1.3 server の `unexpected_message` で失敗したため。これは過去の実装（#674、`52658c757`）で 0 とテストが同時に入ったもので、RFC 6347 §4.2.2 には反する。
- **server 側の修正（残す）**: werift の DTLS 1.3 engine は、hello の段階（server は `wait_client_hello`、client は `wait_server_hello`）を過ぎた後に届く、新しい `message_seq` の平文（epoch 0）の hello を、alert を出さずに捨てる（再送は従来どおり再 ACK）。認証されていない平文で、進行中のハンドシェイクを切れないようにするため。回帰テスト `fragment_reassembly.test.ts` "a new epoch-0 ClientHello after the server flight is dropped without an alert and the handshake completes"（修正前は `unexpected_message: handshake type 1 in phase wait_client_finished` で失敗）。
- **client 側は 7.14 のまま（ICE では 1、素の UDP では 0）**: いったん常に 1 にして BoringSSL で確かめた。偽の HelloVerifyRequest が BoringSSL の ServerHello より先に届く競合で、BoringSSL の DTLS 1.3 server は epoch 0 の `message_seq` 1 を受けて `EXCESS_HANDSHAKE_DATA` で切断した。0 なら CH-A の再送として扱い、DTLS 1.3 で接続する。素の UDP で常に 1 にすると、偽の HelloVerifyRequest 1 つで BoringSSL 系の server との接続を切れるので、0 に戻した。ICE では経路が認証済みで偽の HelloVerifyRequest がなく、1 の相手（Pion、古い werift）とつながる必要がある。BoringSSL の試験 "werift dual-stack client [1.3, 1.2] × BoringSSL DTLS 1.3 server: a forged HelloVerifyRequest that arrives before the ServerHello does not stop DTLS 1.3" で固定した（BoringSSL ハーネスに `inboundFirst` / `holdInboundMs` を追加）。
- **残る制約**: 素の UDP の dual-stack client は、`message_seq` 1 を求める DTLS 1.2 server（pion/dtls を単体で使う場合など）とは接続できない。両立させるには、0 で送って同じ server から HelloVerifyRequest が返り直したら 1 で送り直す方式が考えられるが、HelloVerifyRequest の新旧の判定（`flight3.ts` の `isStaleHelloVerifyRequest`）の変更が要るので、今回は行っていない。
- **古い werift との相互接続**: npm の werift 0.19.9 / 0.22.9 / 0.24.4 / 0.25.2 / 0.29.3 と、このブランチの `RTCPeerConnection` を同じプロセスの実 ICE / UDP でつないだ（一時スクリプト）。このブランチが DTLS client / server × 既定 / `[1.3, 1.2]` / `[1.3, 1.2]` + `helloRetryRequest` の 30 件がすべて接続し、DataChannel でメッセージが届いた。古い werift の server は ICE 上でも HelloVerifyRequest を送るので、このブランチの `[1.3, 1.2]` client は cookie ClientHello を `message_seq` 1 で送り、すべての版が受け付けた。古い側も `[1.3, 1.2]` にした 0.25.2 / 0.29.3 の 12 件も接続した（0.29.3 とは DTLS 1.3、0.25.2 とは DTLS 1.2）。`npm run test:interop-develop`（develop との 161 件）も通過した。
- **検証**: dtls `npm run type` / `npm test`（2216 passed）、ルートの `npm run type`、`pbt:deep`（helloVerifyRequest / handshake / hybridHandshake / tamper 各 100 seed、失敗 0）、BoringSSL（Docker、24 passed）、Pion（28 passed）、webrtc の hybrid / dtls13 / moduleState / monkeyPatch（48 passed）、`npm run format`（書き換えなし）。

### 7.16 追加要件: `PeerConfig.dtls.hybridKeyShares`（2026-12-11）

作業開始時: HEAD `3ddda99bf`（develop の取り込みを含む）、未コミットの変更なし。

- **実装**: `PeerConfig.dtls.hybridKeyShares`（`"auto"` / `"hybrid-and-x25519"`、型 `DtlsHybridKeyShares` と `DtlsHybridKeySharesModes` を公開）。`dtls-types.ts` に direct DTLS の判定 `dtlsDirectKeyShareGroups` を追加し、SPED の判定 `dtlsSpedKeyShareGroups` も `hybridKeyShares` を受け取る（`"hybrid-and-x25519"` なら SPED の広告がなくても 2 share）。`RTCDtlsTransport` は direct（`startSerial`）でも SPED でも、DTLS client の `keyShareGroups` にその結果を渡す。検証は `peerConfig.ts`（不正な値は TypeError、`hybrid-preferred` 以外との組み合わせと DTLS transport 作成後の変更は Error）。
- **テスト**（`tests/integrate/dtlsHybridKeyExchange.test.ts`）:
  - "hybridKeyShares %s without SPED: …": `"auto"` は CH1（1 datagram）→ HRR → CH2（message_seq `[0, 1]`）、`"hybrid-and-x25519"` は 2 断片の CH1 だけ（`[0]`）で、どちらも X25519MLKEM768。
  - "hybridKeyShares hybrid-and-x25519 × a classic DTLS server …": 2 断片の CH1 の 2 つ目の share で X25519、HRR なし。
  - 設定: 不正な値（4 件）、`classic` / `hybrid-required` / 未指定との組み合わせ、作成後の変更。
  - 変更前の HEAD（一時 worktree）では、11 件中 10 件が失敗し、`"auto"` の 1 件だけが通ることを確認した。
  - `tests/pbt/spedKeyShare`: 4 モード × `hybridKeyShares` の 3 値 × SPED の広告で、SPED と direct の両方の判定をモデルと照合する。
  - Chromium E2E（`e2e/tests/dtls/fixture.ts`）: case "hybrid-preferred DTLS 1.3, hybridKeyShares hybrid-and-x25519" を追加（e2e server の `peerConfigWithDtls` に `hybridKeyShares` を通した）。
- **ドキュメント**: `PeerConfig.dtls.hybridKeyShares` と `keyExchange` の JSDoc、webrtc README（説明と例）、changelog（hybrid の項に追記）、`npm run doc` で `doc/` を再生成。
- **検証**: ルートの `npm run type`、webrtc の `npm test`（5278 passed / 1 failed。失敗は `sourceTestLinks` で、二重引用符を含むテスト名へのリンクを解釈できなかったため。テスト名から二重引用符を外し、`sourceTestLinks.test.ts` と `dtlsHybridKeyExchange.test.ts` を再実行して 41 passed。全件の再実行はしていない）、`pbt:deep --suite spedKeyShare --seeds 500`（失敗 0）、`npm run build --workspace packages/webrtc` と `test:types`（0 errors）、Chromium 159 の DTLS スイート（43 passed）、`npm run doc` を 2 回（同じ差分）。`npm run format` が develop から来た `examples/AGENTS.md`（と生成コピー）の表を整形したが、今回の変更と関係ないので戻した。

---

## 8. 残作業・残課題（2026-12-11 時点）

### 8.1 このチケットの残作業

1. **確認レビューの再実行**: 承認より後の `src` の変更（`d077d832a`: `client.ts` の cookie ClientHello の `message_seq`、`672bae822`: `record-rx.ts` の平文の hello の破棄、7.16: `PeerConfig.dtls.hybridKeyShares`）がレビューを受けていない。
2. **PR の作成**: 未作成。5 の「PR は未作成。作成時に転記する」とした記録（7.2 / 7.3）を転記する。
3. **最終コードでの再検証**: 7.15 の `record-rx.ts` の変更の後に実行していないもの。
   - Chromium E2E（通常 / DTLS / SPED）、Firefox E2E（最後の記録は `b4d2291a3`）、examples
   - webrtc の `npm test` 全件（7.15 の後は関連 4 ファイル 48 件のみ）
   - `npm run doc:check`、`npm run test:types --workspace import-test`、`npm run pbt:deep`（全スイート。7.15 の後は 4 スイート各 100 seed のみ）
   - develop 取り込み（`230ee3d01`、`3ddda99bf`）の後の検証（7.16 では webrtc の `npm test` と Chromium の DTLS スイートだけを実行）
   - 7.16 の後: Chromium の通常 / SPED スイート、Firefox、`doc:check`（コミット後）
4. **リリース前の changelog の見直し**: v0.29.4 は未リリース（`v0.29.4` タグなし）。このチケットで v0.29.4 の節に何度も追記したので、リリース前に全体を見直す。

### 8.2 サブタスク（作成済み）

| サブタスク | 内容 | 経緯 |
| --- | --- | --- |
| `bd3c91ed-f391-4f3b-a98d-3da1718c8276` | SPED で werift が DTLS client のとき、ときどき SPED が使われず `fallback` になる（Pion SPED interop）。既存の Pion の 4 件（`active` を求める）がときどき失敗する | 7.14。develop でも 12 回中 1 回、classic と hybrid で頻度は同程度 |
| `a7ea77e3-d40c-4d3a-9abe-8897bd0d755f` | Chrome E2E `ice/nomination` の relay→host 試験 2 件（werift が offer）が、Chrome が prflx 候補の address を空で返すために失敗する | 7.14。develop と作業前の HEAD でも失敗。DTLS とは無関係 |
| `c9408170-2154-4420-aba0-12419c87d900` | 素の UDP の dual-stack client を、cookie 付き ClientHello に `message_seq` 1 を求める DTLS 1.2 server（pion/dtls 単体など）と接続できるようにする | 7.15。案: 0 で送り、HelloVerifyRequest が返り直したら 1 で送り直す。`isStaleHelloVerifyRequest` の変更が必要 |

### 8.3 未確認のまま残る事項

- wolfSSL の実機で、HRR 後の断片化された CH2 を受け付けるか（6 の 3。`WOLFSSL_DTLS_CH_FRAG` の規則は模擬テストで固定）。
- 外部の TURN 実装（coturn など）、UDP を遮断した網、MTU の小さい経路（ローカルの TURN over UDP / TCP / TLS では確認済み。7.3）。

### 8.4 意図して残した制約（別のフォローアップ候補）

- SPED（DTLS-in-STUN）の再送はレコード番号を振り直さない（通常の DTLS 1.3 の再送は 7.10 で振り直す）。SPED の flight は小さいので影響は小さい。
- 1 つのメッセージの送信元は 64 件まで（anti-amplification の集計の DoS 上限）。
- 認証前（epoch 0）の部分メッセージは、バッファの枠を最大 30 秒占める（既存の DoS 耐性の方針）。
