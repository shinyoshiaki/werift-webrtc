# [DTLS 1.3] 断片の再構成の堅牢化と、hybrid ClientHello の相互運用性

親: X25519MLKEM768 チケット（#572）。Pion DTLS メンテナの記事「How hard could implementing DTLS 1.3 possibly be?」（https://joturk.net/posts/dtls 、2026-11-06）の論点をもとに werift（HEAD `e4b122fdb`）を監査した結果のうち、記事の 4・5 番に当たる 2 件を扱う。

## 1. DTLS 1.3 で、正当な相手が送った重複断片が接続を切る（重要）

### 現状
- 断片の境界が再送ごとに異なる場合の再構成そのものは、DTLS 1.2（`record/message/reassembler.ts`）でも 1.3（`engine/v1_3/record-rx.ts` の `reassemble`）でも正しく動く。
- 1.3 の `reassemble` には次の問題がある。
  - **完全に重複した断片も `entry.parts` に積まれ**、`MAX_FRAGMENTS_PER_MESSAGE = 64`（`engine/v1_3/types.ts:37`）に数えられる（`record-rx.ts:1023` の上限チェック、:1043 の push）。
  - 上限超過の例外は、暗号化されたレコードでは `processDatagramRecords` の catch から `failAuthenticatedHandshake`（`record-rx.ts:301`）に進み、**fatal alert で切断される**。
  - 「未完了メッセージが多すぎる」（`MAX_FRAGMENT_BUFFER_MESSAGES = 8`、:1006）と「重なり部分のデータ不一致」も同じく致命的なエラーになる。
  - 完全な 1 メッセージが届く高速経路（:997）は、同じメッセージの部分的なエントリを削除しない。
  - 処理済みメッセージ（seq < `nextReceiveSeq`）の断片も、重複チェック（:922）より前に再構成へ回るので（:858）、バッファに溜まる。エントリは 30 秒（`FRAGMENT_TTL_MS`）経たないと消えない。
  - バッファのキーに epoch が含まれない（:1003）。1.2 の再構成処理は含んでいる。
- 再現（一時スクリプト）: 接続済みの 1.3 の組で、正しく暗号化した同一断片を 70 回送ると、サーバが「fragment buffer: too many fragments for one message」で `HandshakeFailure` を送って切断した。
- 現実に起こる条件: 小さい断片を使う相手（記事では OpenSSL 系の OvenMediaEngine が 256 バイト断片）、パケットロス、数回の再送が重なる場合。例: Certificate が 15 断片で 5 回再送されると 64 を超える。hybrid（ClientHello 約 1.5 KB、ServerHello 約 1.2 KB）や ML-DSA の証明書では断片数がさらに増える。
- 既存テスト: `tests/handshake/tls13/security_bounds.test.ts`「security bounds: fragment reassembly」（`assemble` 単体）、`fragment_ttl.test.ts`、`e2e/self13_large_cert.test.ts`。重複断片のテストはない。

### 対応
- 1.2 の `HandshakeReassembler` と同じ方針にそろえる（共通化してもよい）。
  - 受信済みのバイト範囲を記録し、重複は範囲にマージして上限に数えない。
  - 上限超過・不一致のときは、例外で接続を切らず、そのメッセージを破棄して黙って捨てる（DoS 耐性は上限で保つ）。
  - 完全なメッセージが届いたら部分エントリを削除する。
  - 処理済み seq の断片はバッファに入れない（再 ACK の判断だけ行う）。
  - キーに epoch を含める。
- 上限（64 / 8 / 64 KiB / 128 KiB）の妥当性を、hybrid と大きい証明書チェーンで確認する。

### 完了条件
- 同じ断片の大量の重複、異なる境界での再送、ロス、順序入れ替えが混ざっても、ハンドシェイクが完了する E2E（`self13_*`）とユニットテストがある。旧実装では失敗することを確認する。
- 上限を超える悪意ある入力では、接続を切らずにそのメッセージだけが捨てられ、メモリが上限内に収まることをテストで確認する。
- `tests/pbt/`（断片化 × ロス / 順序入れ替え / 重複）に重複断片を加え、`pbt:deep` を通す。

## 2. hybrid-preferred の ClientHello が常に断片化され、断片化された CH1 を受け付けないサーバと接続できない（重要、hybrid 有効時のみ）

### 現状
- `keyExchange: "hybrid-preferred"`（`namedGroups: [X25519MLKEM768, X25519, P-256]`）の werift client は、key_share を `[X25519MLKEM768 (1216 B), X25519 (32 B)]` の順で送る（`cipher/tls13/keyExchange.ts:177-185`）。ClientHello の本体は 1.3 のみで 1335 B、dual で 1352 B になり、デフォルトの MTU 1200 では常に 2 datagram に分かれる。
- Pion は、素の X25519 を先に置き（pion/dtls PR #1289 / #1292）、サーバが PQ を望むなら HelloRetryRequest で求めてもらう方式にしている。理由は、wolfSSL が**デフォルトでは断片化された最初の ClientHello を受け付けない**こと（組み込み機器で多い）。early data を使うクライアントだけは ML-KEM を先にする（再試行で early data が捨てられるため）。
- dual（`[1.3, 1.2]`）+ hybrid で DTLS 1.2 の HelloVerifyRequest を受けると、cookie 付き ClientHello は 1.2 の規則（`record/builder.ts:42-48, 86`。OpenSSL `DTLSv1_listen` のため ClientHello は分割しない）で **1409 B の 1 datagram**として MTU を超えて送られる（ガイドと dtls README に注記済み）。最初の CH は 1.3 engine が分割するので、OpenSSL `DTLSv1_listen` の 1.2 サーバには届かない可能性が高い（コードからの推論、未実機確認）。
- サーバ側（werift が受ける側）は、1.2 のみ・1.3 のみ・dual のいずれも、cookie 交換前の断片化された CH1 を受け付ける（監査で確認済み）。

### 対応（案。設計判断が必要）
- hybrid-preferred の初回 ClientHello で、X25519 の share だけを送る（supported_groups には hybrid を先頭で載せる）か、X25519 を先に置く。サーバが hybrid を優先するなら HRR で hybrid を求めてもらう。
  - 比較検討: 1 往復の追加（HRR）と相互運用性。Chrome 149 以降は hybrid と X25519 の 2 share を送るが、BoringSSL サーバは share がある X25519 と hybrid のどちらを選ぶか確認する（werift server は自分の優先順位で HRR する。Firefox 158 以降と同じ形になる）。
  - option で切り替え可能にする案（例: 初回に hybrid share を送るか）も検討する。
- dual + hybrid の cookie ClientHello を MTU 内に収める（初回 CH と同じく X25519 share だけにすれば約 200 B で収まる）。
- ガイド（日英）、dtls / webrtc の README、changelog の「hybrid の ClientHello は複数 datagram に分かれる」「cookie ClientHello は約 1.4 KB」の記述を更新する。

### 完了条件
- 断片化された CH1 を拒否するサーバを模したテスト（または wolfSSL との実機確認）で、hybrid-preferred の werift client が接続できる（X25519、またはサーバが望めば HRR 経由で hybrid）。
- werift 同士、BoringSSL、Chromium / Firefox の hybrid E2E（`e2e/tests/dtls/hybridKeyExchange.test.ts`、`e2e/tests/datachannel/hybridKeyExchange.test.ts`）で、引き続き X25519MLKEM768 が交渉される。
- dual + hybrid の cookie ClientHello が MTU 内に収まることをテストで固定する。

## 制約
- AGENTS.md の規約（module state 禁止、erasable syntax、v1_3 に多段継承を入れない、AAA 形式と日本語コメント、property test の規約、epoch-0 の採番は `nextEpoch0RecordSequence` だけ）に従う。
- 挙動を変えたら、README / changelog / ガイド（`docs/security/post-quantum.md` / `.ja.md`）を更新する。