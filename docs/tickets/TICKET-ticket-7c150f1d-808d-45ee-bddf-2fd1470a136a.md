# DTLS 1.2 ピア認証の欠落修正

> **開発経路（確定）: 公開リポジトリで通常どおり進める。** private fork / 非公開 PR は使わない。この worktree（`ticket/7c150f1d-...`）で実装・コミットし、外部ツールの自動コミット・公開 origin（`shinyoshiaki/werift-webrtc`）への push は既存フローのままでよい。**このチケットのゴールは実装完了まで**とし、PR の作成・`develop` へのマージの公開はこのチケットの完了条件に含めない（後続の通常フローで扱う）。`docs/tickets/` のチケットファイル（脆弱性の詳細を含む）も公開ブランチに入れてよい。
>
> 判断理由（オーナー判断）: WebRTC の DTLS ネゴシエーションは、信頼できるコントロールプレーン上のシグナリング（SDP fingerprint の交換）を前提にしており、見ず知らずの第三者と突然ネゴシエーションする使い方は想定しない。そのため実際のリスクは限定的で、公開前の秘匿は必要ないと判断した。

- 調査基準: `develop` @ `7a5227824`（本チケットブランチ `ticket/7c150f1d-...` @ `cdfe10814` はチケット追加のみで差分なし）

## 1. 目的と背景

### 目的

DTLS 1.2 ハンドシェイクで **相手が証明書の秘密鍵を持っていることの証明** と **ハンドシェイク全体の完全性** を検証し、検証が済むまで接続完了（`connected` / `onConnect`）にしないようにする。これにより、SDP fingerprint の照合が「通信相手が本当にその証明書の持ち主である」ことを保証する、という WebRTC のセキュリティ前提を回復する。

### 背景（現状の欠陥）

コードベースで確認した欠陥は次のとおり（報告内容と一致）。

| # | 欠陥 | 場所 | 影響 |
|---|---|---|---|
| A | ServerKeyExchange の署名を検証せず、受信した ECDHE 公開鍵をそのまま採用 | `packages/dtls/src/flight/client/flight5.ts` の `handlers[server_key_exchange_12]` | werift が DTLS Client のとき、正規サーバーの証明書を中継するだけの MITM が自分の ECDHE 鍵を差し込める |
| B | CertificateVerify の署名を検証しない（証明書の有無だけ確認） | `packages/dtls/src/flight/server/flight6.ts` の `handlers[certificate_verify_15]` | werift が DTLS Server のとき、クライアント証明書の秘密鍵所有が確認されない（WebRTC は `certificateRequest: true` なので相互認証が成立しない） |
| C | Client Finished の `verify_data` を検証しない | `flight6.ts` の `handlers[finished_20]`（ログのみ） | ハンドシェイク改ざん（ダウングレード・パラメータ差し替え）を検出できない |
| D | Server Finished の `verify_data` を検証しない（デシリアライズすらしない） | `packages/dtls/src/client.ts` の `case HandshakeType.finished_20`（受信即 `connected = true`） | 同上。client は Finished を受け取っただけで `onConnect` する |
| E | DTLS 単体では、epoch>0 の application_data を `connected` 前でも `onData` に配送する | `packages/dtls/src/socket.ts` の `ContentType.applicationData` 分岐（`isAuthenticatedLegacy12Record` は epoch>0 なら真） | DTLS 単体利用者は未認証ピアのデータを受け取りうる。WebRTC は `InboundApplicationGate`（`packages/webrtc/src/transport/dtls-application-gate.ts`）でバッファしているが、その「認証完了」判定自体が A〜D のせいで信頼できない |

対象外と判断したもの:

- **接続後の ClientHello による再ネゴシエーション**: 修正済み（`server.ts` の `client_hello_1` 分岐で `connected` 後は無視、`socket.ts` で接続後の epoch 0 handshake を破棄、回帰テスト `tests/e2e/self12_post_hs_epoch0_handshake.test.ts`）。今回は回帰しないことだけ確認する。
- **DTLS 1.3 エンジン**（`src/engine/v1_3/`）: CertificateVerify（`flight/certificate.ts` の `onCertificateVerify`）と双方向 Finished を検証済み。ただし `normalizeProtocolVersions()` のデフォルトは DTLS 1.2 で、dual-stack で 1.2 にフォールバックした場合も今回の欠陥を踏むため、1.2 側の修正は必須。

## 2. 実装すべき変更内容

### P0（このチケットで必須）

1. **ServerKeyExchange 署名検証（client 側）**
   - 署名対象: `client_random || server_random || ServerECDHParams`（`curve_type(1) || named_curve(2) || pubkey_len(1) || pubkey`）。受信した SKE フラグメントの生バイトから params 部分を切り出して使い、再エンコードした値に依存しない。
   - 検証鍵: サーバー `Certificate` の先頭証明書の公開鍵（`new X509Certificate(der).publicKey`）。
   - `(hashAlgorithm, signatureAlgorithm)` が自分の提示した `signature_algorithms`（`cipher/const.ts` の `signatures` = sha256 × {rsa, ecdsa}）に含まれ、かつ証明書の鍵種別・選択された cipher suite（`ECDHE_ECDSA` ↔ EC 鍵、`ECDHE_RSA` ↔ RSA 鍵）と整合することを確認。
   - 署名形式: ECDSA は DER（Node `createVerify` の既定）、RSA は PKCS#1 v1.5（TLS 1.2 の `rsa_pkcs1_sha256`）。送信側 `CipherContext.generateKeySignature()` と対になる実装にする。
   - Certificate と SKE は別 datagram・別順序で届きうるので、**ServerHelloDone 受信後、`Flight5.exec()` の前**（`client.ts` の `server_hello_done_14` 分岐で 11/12 の存在待ちをした直後）に検証するのが安全。検証失敗時は Flight5 を送らない。
2. **CertificateVerify 署名検証（server 側）**
   - 署名対象: ClientHello（cookie 付き CH2）から CertificateVerify 直前までの handshake メッセージ（送信側 `Flight5.sendCertificateVerify()` が使う `sortedHandshakeCache` と同じ範囲）。`handshakeCache[5]` には Finished や後着メッセージも入るため、**`message_seq` が CV より小さいものだけ**で組み立てる。
   - `algorithm` が自分の送った CertificateRequest の `supported_signature_algorithms` に含まれ、クライアント証明書の鍵種別と一致することを確認。
   - クライアント証明書を受信したら CV を必須にする（RFC 5246 §7.4.8）。CV なしで Finished が来たら失敗。
   - 検証は Flight6 送信・`connected` 前に完了させる（`server.ts` の `finished_20` 分岐の `requiredHandshakes` 待ちの後）。
3. **Finished 検証（双方向）**
   - server: 期待値 = `PRF(master_secret, "client finished", SHA-256(Client Finished より前の全 handshake))`。`Flight6.handleHandshake` は Finished を `handshakeCache[5]` に入れてから handler を呼ぶため、計算時に Finished 自身を除外する。
   - client: 期待値 = `PRF(master_secret, "server finished", SHA-256(自分の Client Finished を含む全 handshake))`。現状は Server Finished を cache に入れていないので、`Finished.deSerialize` して比較する。
   - 比較は `crypto.timingSafeEqual`（長さ 12 を先に確認）。
   - `CipherContext` に `remoteVerifyData(buf)`（相手ロールのラベルで計算）を追加する（既存 `verifyData()` は送信用で自ロールのラベル固定）。`prf.ts` の `prfVerifyDataClient` / `prfVerifyDataServer` を再利用する。
   - **epoch 制約**: Finished は相手の ChangeCipherSpec 後の epoch 1 で、AEAD 復号に成功したレコードでのみ受理する。現状 server は Flight6 送信前 `dtls.epoch === 0` のため `isAuthenticatedLegacy12Record` が epoch 0 の handshake を通す。epoch 0 の Finished を受理しない。あわせて、偽の epoch 0 Finished が先に `handshakeCache` に入り、正規の Finished が msg_type 重複扱いで捨てられる状態も防ぐ。
4. **必須メッセージと受信順序の検証**
   - client: ServerHello → Certificate → ServerKeyExchange →（CertificateRequest）→ ServerHelloDone が揃い、SKE 検証が済む前に Flight5 を送らない。
   - server: `certificateRequest` 時は Certificate + CertificateVerify + ClientKeyExchange + Finished、それ以外は ClientKeyExchange + Finished。証明書ありで CV なし、あるいは期待しないメッセージが来たら失敗にする。
   - CCS 前の Finished、Finished 後の追加 handshake（再送を除く）を拒否する。（レビューでの決定: CCS 前に届いた Finished は CCS なしでは受理しないが、epoch 1 で復号できたものは 1 つの論理 Finished として保留し（分割された場合は同じ message_seq・length の全断片を上限 16 断片・64 byte まで保持し、CCS 到着後に再組み立てする。RFC 6347 §4.2.3）、同じハンドシェイク・peer・ICE RX 世代の正規の CCS が届いた時点で通常の検証に渡す。UDP の順序逆転を相手の再送に頼らずに回復するため。失敗・終了・世代切替・renegotiation で破棄する（`clearEarlyDataBuffer()` では破棄しない。追加要件 21）。）
5. **検証失敗時の Fatal Alert と接続終了**
   - 署名不正 / Finished 不一致 → `decrypt_error(51)`。署名アルゴリズムの不一致・未提示 → `illegal_parameter(47)` または `handshake_failure(40)`。証明書の鍵種別が suite と合わない → `unsupported_certificate(43)` または `bad_certificate(42)`。必須メッセージの欠落・順序違反 → `unexpected_message(10)` / `handshake_failure(40)`。
   - 終了処理は既存の `abortWithFatalAlert()` / `endWithFatalAlert()`（`socket.ts`）に揃え、`onError` に `DtlsAlertError(source: "local")` を一度だけ通知する。flight 再送タイマーも止める（`cancelLegacy12FlightTimers`）。
   - handler 内で throw するだけだと `onHandleHandshakes(...).catch` → `hasAssociationPeerAuth()` が偽なら黙って破棄、真なら `reportLegacy12Fatal`。この分岐のどちらでも `connected` / `onConnect` に進まないことを保証する。
6. **暗号学的認証完了を `connected` の必須条件にする**
   - client: Server Finished の検証成功後にだけ `dtls.flight = 7` / `connected = true` / `onConnect`。
   - server: CV（必要時）と Client Finished の検証成功後にだけ Flight6 を送り `connected = true`。
   - `connected` 後に再送された Client Finished で Flight6 を再送する経路（`server.ts` の `finished_20` 分岐）は、内容が最初に検証した Finished と一致する場合だけ再送する。

### P1（このチケット内で対応する。見送る場合は理由とフォローアップチケットを明記する）

7. **DTLS 単体の Application Data 配送制御**: `socket.ts` の 1.2 経路で、`connected` 前の epoch>0 application_data を `onData` に渡さない。（レビューでの決定: 当初は破棄の想定だったが、ピアは自分の Finished 送信直後に送信してよく（RFC 5246 §7.4.9）、UDP では Finished を追い越して届きうるため、破棄すると正当な先頭データが失われる。そこで、ハンドシェイク鍵で復号できた epoch 1 のデータだけを `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` の上限内で保留し、相手の Finished 検証が成功して `onConnect` した後に到着順で配送する。検証失敗・終了時と、保留から 2 秒（`EARLY_APP_DATA_RETENTION_MS`、DTLS 1.3 の早期バッファと同じ。上限なし設定でもタイマーで解放）を超えたときは破棄する。保留レコードは受信時の ICE RX 世代を保持し、配送時に現行世代のものだけを渡す。SPED / ICE の世代リセット（`clearEarlyDataBuffer()`）でも破棄する。README の「DTLS 1.2 peer authentication」と一致させる。）WebRTC の `InboundApplicationGate` / WARP の `earlyMediaPolicy` / SPED の早期送信が DTLS 1.2 経路で前提にしている挙動と衝突しないか確認する。
8. **トランスクリプトと再送・重複・順序逆転の整合**: 「handler 実行時点の `sortedHandshakeCache`」ではなく **`message_seq` で範囲を切った transcript** を使う方針にそろえる。特に server の Extended Master Secret（`flight6.ts` の CKE handler）は、CV が CKE より先に処理されると session_hash に CV が混ざる可能性がある。現状でも順序逆転で壊れうるので確認し、必要なら同じ切り出し関数で直す。あわせて transcript には送信側・受信側とも各メッセージの完全な表現（単一フラグメント相当、RFC 6347 §4.2.6）を 1 回だけ入れる。送信元が MTU で自動分割した大きな Certificate でも、EMS・CertificateVerify・Finished が同じバイト列を使う（回帰テスト: `self12_peer_auth_compat.test.ts`「a certificate the sender splits into several fragments connects」、クライアント認証・EMS の有無の 4 通り）。さらに、再送・重複送信で回復できる前提として、送信する各レコードには epoch ごとに一意な record sequence number を送信（再送）のたびに割り当てる（RFC 6347 §4.1。分割した各フラグメントのレコードも別番号、再送する Finished は新しい番号で暗号化し直す）。同じ番号の再送は相手の anti-replay window（OpenSSL / BoringSSL）で重複として捨てられ、相手が最終フライトを再送しないため（回帰テスト: `self12_record_sequence.test.ts`、OpenSSL 相手の `self12_openssl_record_recovery.test.ts`）。

### 追加要件（ユーザー指示で追加）

9. **DTLS の app data 保留可能量を `RTCPeerConnection` のコンストラクタで設定できるようにする**
   - 公開設定: `PeerConfig.dtls.maxEarlyAppDataRecords` / `PeerConfig.dtls.maxEarlyAppDataBytes`（`werift-dtls` の `Options` と同じ名前・契約）。
   - 対象: 認証前に受信した application data の保留量。DTLS 1.2 で相手の Finished を追い越したレコード（P1-7 の保留）、DTLS 1.3 の早期レコード、WebRTC の SDP fingerprint 照合待ち（`InboundApplicationGate`）のすべてに同じ値を適用する。各 `RTCDtlsTransport` が DTLS ソケットと gate に渡す。
   - 既定値は従来どおり 256 件 / 256 KiB。上限の値にかかわらず 2 秒の retention は常に適用する。値は正の整数または `EARLY_APP_DATA_UNLIMITED`（`Infinity`）。それ以外（明示した `null` を含む。マージ前に検証する）はコンストラクタ / `setConfiguration()` が同期的に例外を投げ、設定は変わらない。
   - DTLS transport の作成後は変更できない（`dtls.protocolVersions` と同じく `setConfiguration()` で異なる値を渡すと例外。同じ値は可。比較は実効値で行い、省略時は既定値 256 件 / 256 KiB とみなすため、省略していた接続に既定値を渡しても例外にしない）。
   - WARP の `earlyMediaPolicy` による早期メディアの保留量（RTP / RTCP）は対象外（app data のみ）。
   - テスト: `packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts`（指定値が transport 設定・DTLS ソケット・gate に届く、既定値、`EARLY_APP_DATA_UNLIMITED`、不正値の例外、作成後の変更拒否）と、`packages/dtls/tests/e2e/self12_peer_auth_finished.test.ts`「the hold before the server Finished is bounded by maxEarlyAppDataRecords / maxEarlyAppDataBytes」（DTLS 1.2 の保留が上限で打ち切られる）。
   - ドキュメント: `packages/webrtc/README.md`「DTLS early application-data limits」、`changelog.md` の Features、`PeerConfig` の TSDoc（生成 docs）。

10. **DTLS 1.2 フライト再送を RFC 6347 どおりに機能させる（打開策検討による追加要件）**
   - 背景: 「不正なレコードは捨て、相手の再送で回復する」方針（CCS 前の Finished の破棄など）は、werift 同士では通るが、anti-replay window を持つ実装（OpenSSL / BoringSSL / Chrome）相手では回復しなかった。develop 時点から、werift の 1.2 フライト再送は初回と同じ record sequence number のバイト列を送っており（分割した各フラグメントも同じ番号）、相手はこれを重複として捨てる。サーバーの最終フライト（Flight6）には再送タイマーがないため、werift クライアントが再送に頼ると相手は二度と応答しなかった。werift 自身は 1.2 の replay window を持たないので、自己対向テストでは見えなかった。
   - 送信ごとに新しい record sequence number を振る（RFC 6347 §4.1）: `DtlsContext.nextRecordSequenceNumber(epoch)` で epoch ごとにカウンタを持ち、epoch 1 へ切り替えた後も epoch 0 の番号は続けて増やす。フライトは番号を振る前のレコード（`FlightDatagram`）を保持し、初回送信・タイマー再送・「flight twice」の再送（Flight4 / 5 / 6）のたびに番号を振る。epoch 1 の Finished は新しい番号で暗号化し直す（`Flight.send` / `sealRecord`）。分割した証明書の各フラグメントも別の番号になる。
   - CCS より先に届いた Finished の保留（P0-4 のレビュー決定と同じ）: epoch 1 で復号できた Finished を 1 つの論理メッセージとして（分割された場合は全断片を上限付きで）保留し、正規の CCS が届いたら通常の検証経路（`processLegacy12Handshake`）に渡す。渡す前にハンドシェイクの ownership・peer・ICE RX 世代・`DtlsContext` が保留時と同じことを確認し、失敗・終了・renegotiation で破棄する（`clearEarlyDataBuffer()` はアプリデータだけを破棄し、保留 Finished は渡す時の確認で旧 attempt のものを落とす。追加要件 21）（`renegotiation()` は暗号コンテキストを交換する前に `clearLegacy12EarlyAppData()` で保留データ・保持タイマー・先着 Finished をまとめて破棄する。同じ RX 世代でも旧データを残さない）。CCS が一度も届かなければ接続しない。回帰テスト: `self12_peer_auth_finished.test.ts`「a Finished split into fragments that all overtake the CCS is reassembled after the CCS, without a retransmission」「renegotiation() drops held application data and its retention timer within one RX generation」。
   - 期待結果（werift ↔ `openssl s_server` / `s_client` の実測）: Finished が CCS より先に届いても再送なしで接続（約 20 ms）、CCS だけの欠落は 1 回の再送で回復、Flight6 全損も再送で回復、werift が分割される大きな証明書を送る場合も両ロールで接続する。
   - テスト: `packages/dtls/tests/e2e/self12_record_sequence.test.ts`（replay window を持つ相手で Flight6 が失われても再送で接続する。分割・再送・Flight6 再送・アプリデータの全レコードで `epoch:seq` が重複しない）、`self12_openssl_record_recovery.test.ts`（OpenSSL 相手に、client は Flight6 の 4 種の障害と大きなクライアント証明書、server は Finished 先着と大きなサーバー証明書）、`self12_peer_auth_generation.test.ts`（旧世代で保留した Finished は処理しない）、既存の順序逆転テストを「再送なし（各側の CCS 送信が 1 回）で接続」に強化。共通ヘルパーは `tests/utils.ts`（`createReplayWindowImpairment` / `recordsWithoutSequence` / `sentRecordNumbers`）と `tests/fixture.ts`（`spawnOpensslDtls12Client`）。「バイト一致の再送」を前提にしていた既存テスト 3 件は「レコード内容は同じで番号だけ新しい」確認に変更した。
   - 今後 1.2 の破棄・保留を伴う変更をするときは、OpenSSL か `createReplayWindowImpairment` を相手に、順序逆転・欠落・全損 × client / server × 証明書サイズを試し、送信した全レコードの `epoch:seq` が異なることを `sentRecordNumbers` で確認する。
   - ドキュメント: `packages/dtls/README.md`、`changelog.md`（Bug Fixes）。

11. **レビューでの決定: cookie 前の入力・必須メッセージの欠落・datagram サイズ**
   - **cookie 前の入力で状態を変えない**（RFC 6347 §4.2.1）: DTLS 1.2 サーバーは cookie 検証済みの ClientHello をコミットするまで、ClientHello 以外のハンドシェイク（Flight5 の Certificate / CertificateVerify / Finished など）を再組み立て・transcript キャッシュ・`verifyRemoteCertificate` に渡さず破棄する（`socket.ts`）。cookie 前に注入された入力で待受が終了したり、後続の正規ピアの検証が余分なメッセージで失敗したりしない。
   - **必須メッセージの欠落は fatal alert で終了**: client / server とも、フライトの連続範囲（`message_seq` の欠番なし）の待機は `waitForReady` の猶予（約 4.5 秒、その間の相手の再送で欠落が埋まる）を使い、現行のハンドシェイクで期限切れになったら `handshake_failure` の fatal alert とローカル `DtlsAlertError`（1 回）で終了する（汎用 Error の切断にしない）。旧世代・終了済みの待機は何もしない。
   - **datagram を経路 MTU 以下に保つ**（RFC 6347 §4.1.1.1）: 1.2 のハンドシェイクは、各レコードが 1 datagram に収まるようにフラグメント長を決め（`Options.mtu` − レコード/ハンドシェイクヘッダー − AEAD オーバーヘッド）、送信時にレコードを `Options.mtu`（既定 1200、DTLS 1.3 と同じ）以下の datagram に詰める。`Options.mtu` は DTLS 1.2 にも適用する。フラグメント長は書き込み epoch に応じたオーバーヘッド（AEAD は epoch>0 のみ）で決め、`mtu` が大きくても平文レコード本体は 2^14 byte 以下に制限する（RFC 5246 §6.2.1 / RFC 6347 §4.1）。分割された HelloVerifyRequest（Flight2）も含め、各レコードに個別の record sequence number を振る。DTLS 1.2 を提示する場合、`Options.mtu` は保護された最小のハンドシェイクレコード（1 byte の断片）を収容できる 50 byte 以上の整数でなければならず、未満はコンストラクタで例外にする（上限を超えるレコードを送らない）。
   - 回帰テスト: `packages/dtls/tests/e2e/self12_peer_auth_boundaries.test.ts`（cookie 前の Certificate / CV 注入が verifier にも transcript にも届かず正規の client が接続する、verifier なしでも後続の接続に影響しない、CV の欠番が埋まらないと server が `handshake_failure` を送り client が remote alert を受ける、大きな証明書で両ロールの全 datagram が既定 1200 / mtu=600 以下、mtu=50（cookie が 32 バイトになったため、100 では HelloVerifyRequest が分割されない） で分割された HelloVerifyRequest のレコード番号が一意で replay window を通って接続する、mtu=20000 で 16 KiB を超える証明書の平文レコードが 2^14 byte 以下に分割される、mtu=49 は client / server とも生成時に拒否、mtu=50 は 50 byte 超を落とす経路で接続）。
   - **DTLS 1.2 の早着データを統計に反映**: P1-7 の保留件数・バイト数と累積破棄（上限超過・retention・旧世代・失敗・終了・renegotiation）を `earlyDataStats` で報告し、WebRTC の `getStats()` の `warpEarlyBufferedPackets/Bytes`・`warpEarlyDroppedPackets/Bytes` に加算する（DTLS 1.3 の早着キューと同じ扱い）。回帰テスト: `self12_peer_auth_boundaries.test.ts`「earlyDataStats reports the records held and dropped before the server Finished」、`packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts`「getStats() reports the DTLS 1.2 records held / dropped ...」（client / server の両ロール）。いずれも修正前の HEAD では失敗する。

12. **スコープの凍結と不変条件による完了判定（打開策検討による追加要件）**
   - 背景: レビューの不承認は、本来の認証修正（SKE / CV / Finished の検証）の退行ではなく、直前の回で足した仕組み（Finished の保留、MTU 分割、レコード採番、早着データの保留・統計）の境界に向かっていた。毎回 1 ケースずつ直していたため、同じ仕組みの別の不変条件を自分で確認できていなかった。
   - **スコープの凍結**: 新しい仕組みは追加しない。レビューで指摘された挙動が `develop` の一時 worktree でも同じなら、退行ではなく「既知の制約」として §4 / README に記載し、実装しない。退行であれば、下表の該当する仕組みの不変条件をすべて洗い出し、兄弟のケースもまとめて直す。
   - **不変条件（再レビュー前に自己確認する）**:

     | 仕組み | 不変条件 |
     |---|---|
     | レコード番号 | 再送・分割・HVR・アラートを含め、送信した全レコードの `epoch:seq` が一意 |
     | サイズ | すべてのハンドシェイク datagram が `min(mtu, 65507)` 以下、すべての平文レコード本体が 2^14 byte 以下。`mtu` は DTLS 1.2 では 50 以上の整数（未満は生成時に例外）、65507 超は 65507 に丸める。分割長の AEAD 分は交渉しうる全 suite の最大値（`DTLS12_RECORD_EXPANSION`、suite 追加時はテストが失敗する） |
     | 保留（app data / Finished） | 件数・バイト・2 秒の上限、ICE RX 世代・handshake ownership・`DtlsContext` の確認があり、失敗・終了・renegotiation で破棄され（app data は `clearEarlyDataBuffer()` でも破棄。Finished は渡す時の世代・所有権の確認で旧 attempt のものを落とす）、破棄が `earlyDataStats` / `getStats()` に計上される |
     | 設定 | コンストラクタ / `setConfiguration()` で同期的に検証され、失敗時は設定が変わらず、`null` / NaN / 0 / 負数 / 非整数を拒否する（`EARLY_APP_DATA_UNLIMITED` は可）。比較は実効値で行う |

   - **マトリクステスト**: `packages/dtls/tests/e2e/self12_peer_auth_matrix.test.ts` — `mtu` {50, 61, 100, 1200, 20000} × 証明書 {小, 2.5 KB, 16 KiB 超} × クライアント認証 {あり, なし} × 損失 {なし, Flight6 全損, 10%} の 90 通り（両ロールが werift、両方向に replay window）と mtu=70000。各ケースで、接続・エラーなし・両ロールの全送信が上記のサイズと番号の不変条件を満たすこと・replay window が何も捨てないことを確認する（`wireInvariantViolations` / `seededLoss` は `tests/utils.ts`）。OpenSSL 相手は `self12_openssl_record_recovery.test.ts` の「mtu matrix」（mtu {61, 1200} × werift {client, server}、大きな証明書・クライアント認証あり）。suite と AEAD 分の対応は `tests/record/builder.test.ts`。
   - **既知の制約（develop と同じ挙動で、今回は実装しない）**:
     - `Options.mtu` はハンドシェイクのフライトだけが対象。アプリデータ（`send()`）とアラートは 1 レコードとしてそのまま送るため、アプリ側（SCTP など）が経路 MTU 内に収める（README / `Options.mtu` に明記）。
     - 1.2 の再組み立ては断片数ではなくバイト・範囲数で制限する（`HandshakeReassembler` の 64 KiB / 256 範囲）。mtu=50 の正規の相手は 100 を超える断片を送るため、1.3 のような断片数の上限は付けない。
     - WebRTC の `getStats()` の DTLS 1.2 早着統計テストは、ソケットの保留処理を直接呼んで計上・集約経路を確認する（実際の Finished 遅延は DTLS パッケージのテストで確認。server 役は正規の相手から認証前のアプリデータを受けないため実経路を作れない）。
     - DTLS 1.3 エンジンは、応答を受け取る前の最初の ClientHello（CH-A）をキャッシュ済みのバイト列のまま再送するため、その再送はレコード番号を繰り返す（`engine/v1_3/flight-tx.ts` は develop から変更なし。1.3 側の挙動は変えない方針）。dual-stack の 1.2 フォールバック後の番号は共有カウンタで一意にした（下記）。
     - Firefox E2E は `npm run firefox:record` がローカル専用のため、このチケットの必須検証には含めない（実行できた場合は記録をコミットする）。2026-11-28 にこのホストで試行したが 25 分以内に完了せず、メディア系（`packetize_*` / `repacketize_*` / `mediachannel_*`）がタイムアウトで失敗していた。develop との比較は未実施で、記録はコミットしていない。**（追記: その後 develop で Firefox E2E は CI の `firefox-e2e` ジョブ（`npm run firefox:ci`）に入り、ローカルの記録のコミットは調査で裏付けが必要な場合だけになった。この方針に合わせた確認は追加要件 26 以降に記録した。）**

13. **レビューでの決定: 先着 Finished の重複と期限、ServerHello の欠落、dual-stack の採番**
   - 先着 Finished の保留: 同じバイト範囲・同じ内容の断片の重複は保留枠（16 断片）を消費しない（RFC 6347 §4.2.3）。保留開始から 2 秒（`EARLY_APP_DATA_RETENTION_MS`、アプリデータの保留と同じ）を過ぎたものは、CCS が届いても検証に渡さず破棄する。
   - ServerHello の欠落: クライアントが ServerHello（Flight5 の生成）を待つ段階でも、現行ハンドシェイクで猶予（約 4.5 秒）が尽きたら `handshake_failure` の fatal alert とローカル `DtlsAlertError` 1 回で終了する（追加要件 11 と同じ経路）。
   - dual-stack の採番: `[1.3, 1.2]` のクライアントが 1.2 にフォールバックするとき、1.2 の context は 1.3 エンジンが CH-A に使った epoch 0 の番号の続きから振り、待機中の 1.3 エンジンがその後に新しく組み立てるレコードも同じカウンタから採番する（`client.ts` の `shareEpoch0RecordSequence`）。CH-A の再送はキャッシュ済みのバイト列のままなので CH-A 自身の番号を繰り返す（既知の制約、上記）。
   - クライアントの終了経路（`close()` / fatal / peer close_notify の `closeAssociationHard()`）でも、サーバーと同様に認証前の保留（アプリデータは破棄として計上、先着 Finished、保持タイマー）を終了通知の前に解放する。
   - クライアントの Certificate は ServerHello 待ちから復帰した後、現行のハンドシェイクと ICE RX 世代を所有しているか再確認してからキャッシュと `verifyRemoteCertificate` に渡す（旧世代の Certificate は現行のハンドシェイクに入らない）。
   - `renegotiation()` と非同期の待機: リセットは ICE RX 世代を保ったまま DtlsContext / CipherContext を交換する。1.2 の各ハンドシェイク処理は開始時のハンドシェイク（`legacy12HandshakeOwnership` と DtlsContext、`socket.ts` の `captureLegacy12Handshake()`）に結び付け、ServerHello 待ち・相手フライトの欠番待ちが解決しても中断されても、所有が変わっていればキャッシュ・証明書検証・アラート・送信をしない（両ロール）。旧コンテキストに結び付いたロール状態（client の Flight5、server の Flight6）もリセットで破棄し（`resetLegacy12RoleHandshake()`）、リセット後のハンドシェイクが接続できるようにする（develop でも接続後の `renegotiation()` からの再接続は旧 Flight5 / Flight6 のため `bad_certificate` で失敗していた）。回帰テスト: `self12_peer_auth_renegotiation.test.ts`（client の 3 段階 × 待機の中断・解決、server の CV 欠番待ち、接続後の client / server 先行リセット。各ケースでリセット直後に終了・エラーがなく、両側リセット後に 1 回だけ再接続し双方向にデータが届く）。6 件すべて修正前の HEAD で失敗する。
   - 文書の保証範囲: Finished は両ロールで常に検証し、サーバー証明書の秘密鍵保有（SKE 署名）はクライアントが常に検証し、クライアント証明書の秘密鍵保有（CV）はサーバーが `certificateRequest: true` のときに検証する（`RTCPeerConnection` は常に設定）。DTLS の検証は DTLS 経路上の鍵保有を示し、証明書が期待どおりかは `verifyRemoteCertificate`（WebRTC では SDP fingerprint）が判定する。README と変更履歴にこの適用条件を明記する。保留の内部定数・補助メソッドは `@internal` として生成ドキュメントから外す。
   - 回帰テスト（追加）: `self12_peer_auth_boundaries.test.ts`「client close and stale-generation Certificate」（保留中の `close()` 直後にキュー・タイマー・Finished が解放され破棄が計上される、ServerHello より先に届いた旧世代の Certificate がキャッシュにも検証コールバックにも入らない）。いずれも修正前の HEAD では失敗する。
   - 回帰テスト: `self12_peer_auth_boundaries.test.ts`「held Finished, missing ServerHello, dual-stack numbering」（mtu=50 で 12 断片の Finished が各 2 回 CCS に先着しても最初の CCS で接続・Flight6 の再送なし、2 秒を過ぎた保留 Finished では接続せず再送で接続、ServerHello が毎回欠落すると client がローカル `DtlsAlertError` 1 回・server が `handshake_failure` を受信、mtu=50 の dual-stack で client の番号が一意・replay window が何も捨てない）。いずれも修正前の HEAD では失敗する。`self12_peer_auth_matrix.test.ts` に dual-stack の組み合わせ（mtu {50, 61, 1200} × 証明書 {小, 2.5 KB} × 損失 {なし, 10%}）を追加。

14. **ハンドシェイクの置き換えに対する非同期処理の所有権（打開策検討による追加要件）**
   - 背景: 非同期のハンドシェイク処理は、ハンドシェイクを置き換える経路のうち close・ICE 受信世代・1.3 への確定だけを確認し、同じ受信世代のまま DtlsContext を交換する `renegotiation()` を確認していなかった（所有権 `legacy12HandshakeOwnership` は socket 層の catch でしか見ていなかった）。古いコンテキストに結び付いた client の Flight5 / server の Flight6 もリセット後に残っていた。
   - 要件: 1.2 の各ハンドシェイク処理は、開始時の所有権と DtlsContext を `captureLegacy12Handshake()` で記録し、client / server の `isActive` に含める。ServerHello 待ち・フライトの欠番待ち・Flight3 / Flight5 の後・Finished のどの待機が解決しても中断されても、所有が変わっていればキャッシュ・証明書検証・アラート・送信・接続をしない。`renegotiation()` は `resetLegacy12RoleHandshake()` で client の Flight5（と `associationGen`、dual-stack cookie 経路の非同期処理も止まる）・server の Flight6 を破棄する。どちらも `@internal`。
   - 期待結果（一時 worktree での比較）:

     | ケース | develop | 修正前 HEAD | 修正後 |
     |---|---|---|---|
     | client: Certificate が ServerHello より先に届き、待機中にリセット | 接続 | `handshake_failure` | 接続 |
     | server: CV の欠番待ちの間にリセット | 接続 | `handshake_failure` | 接続 |
     | client: Certificate の待機が解決した直後にリセット | `bad_certificate` | `bad_certificate` | 接続 |
     | 接続後に `renegotiation()` して再接続 | `bad_certificate` | `bad_certificate` | 接続 |

   - 回帰テスト: `packages/dtls/tests/e2e/self12_peer_auth_renegotiation.test.ts`（6 件。共通の準備は `tests/utils.ts` の `captureServerFlight4` / `plaintextHandshakeType`）。各ケースでリセット直後に終了・エラーがなく、両側リセット後に 1 回だけ再接続して双方向にデータが届く。6 件すべて修正前の HEAD で失敗する。
   - 今後の確認観点: ハンドシェイクを置き換える経路（close、受信世代の変更、1.3 への確定、`renegotiation()`、`clearEarlyDataBuffer()`）× 待機している段階 × ロールの組み合わせで、新しく追加する await や保留のすべてに `captureLegacy12Handshake()` 相当の確認を入れる。
   - 既知の制約（develop と同じ挙動で、今回は変更しない）: dual-stack の client が probing 中（1.3 の CH-A と 1.2 の cookie 経路が並行している間）に `renegotiation()` を呼ぶと、`dualPhase` と待機中の 1.3 エンジン（`parkedEngine13`）はそのまま残る。指摘された場合は develop と比較のうえ、既知の制約として扱うか probing 中の `renegotiation()` を拒否するかを決める。

15. **レビューでの決定: ローカル fatal alert の終了範囲、早着上限の生成時検証、保留 Finished のタイマー**
   - **ローカル fatal alert で association 全体を終える**: この側が fatal alert を送るとき（検証失敗・ServerHello / フライトの欠落・`bad_certificate`・公開 `sendAlert(fatal)`、いずれも `endWithFatalAlert()`）、`endAssociationOnLocalFatalAlert()`（`@internal`）で待機を止め、dual-stack client は待機中の 1.3 候補・carrier を hard-dispose し、`dualPhase` を closed にして 1.2 / cookie 経路の非同期処理を無効にする。公開の終端状態（`connected = false`、`onClose`）は後の `close()` が担う（追加要件 16）。transport はアラートの送信完了まで維持し、その後に閉じる。終了通知（ローカル `DtlsAlertError`）は 1 回だけ。
   - **早着データ上限の生成時検証**: `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` は DTLS 単体（1.2）でもコンストラクタで検証・確定し、受信処理はその値を使う（不正値は生成時に例外。受信時の例外で黙って破棄しない）。WebRTC の `PeerConfig.dtls` は従来どおり同期的に検証する。
   - **保留 Finished のタイマー**: CCS より先に届いた Finished の保留にも 2 秒のタイマーを付け、CCS や他のレコードが届かなくても 2 秒後に解放する（アプリデータの保留と同じ）。
   - 類似箇所の確認: ローカル fatal の全経路が `endWithFatalAlert()` を通ることを確認した（同じフックで終了範囲がそろう）。生成時検証が必要な設定は `mtu`（追加要件 11）と早着上限で、ほかに受信時まで検証を遅らせる設定はない。保留状態（アプリデータ・Finished）はどちらもタイマーと終了時の解放を持つ。
   - 回帰テスト: `self12_peer_auth_boundaries.test.ts`「local fatal teardown, limit validation, Finished retention timer」（dual-stack client で ServerHello が毎回欠落: ローカル `handshake_failure` が 1 回だけ・`dualPhase=closed`・候補解放・server が alert を受信、その後 3 秒エラーなし／1.2 の client / server が不正な上限を生成時に拒否／保留 Finished が入力なしで 2 秒後にタイマー解放）。いずれも修正前の HEAD では失敗する。

16. **レビューでの決定: fatal alert 後の `close()`、高遅延経路の HelloVerifyRequest、再送の失敗、SKE の named curve**
   - **fatal alert 後の `close()`（退行の修正）**: 追加要件 15 のフックが `dualPhase` を closed にするため、client の後の `close()` が「すでに closed」として `onClose`・`connected = false`・`associationTornDown` を飛ばしていた（develop と server は `onClose` を 1 回出す）。`closeAssociationHard()` の closed 分岐でも、まだ終端していなければ終端遷移と `onClose` の 1 回発火を通す。onClose 内からの再入 `close()` や 2 回目の `close()` では再発火しない。
   - **古い HelloVerifyRequest を再チャレンジとして扱わない**: 往復遅延が最初の ClientHello の再送タイマー（500 ms）を超えると、server は ClientHello の各コピーに HelloVerifyRequest を返す。client は cookie 付き ClientHello（message_seq 1）を送った後に届く message_seq 0 の HelloVerifyRequest でも ClientHello を message_seq 2 で出し直し、message_seq 1 で確定した server と食い違って接続できなかった（EMS なしは develop では接続、EMS あり＝WebRTC 経路は develop でも失敗）。HelloVerifyRequest の message_seq が最後に送った ClientHello より小さいもの（server は応答する ClientHello の message_seq を返す、RFC 6347 §4.2.2 / errata 5186。werift・OpenSSL・mbedTLS が該当）と、ServerHello 処理開始後（Flight5 生成後）のものは無視する。
     - 判定の最終形は追加要件 18（古い message_seq は常に無視、使用中の cookie と同じものも無視。message_seq 0 で再チャレンジする server は既知の制約）。
   - **"flight twice" の再送の失敗**: Flight4 / 5 / 6 が相手のフライト再送に応じて自分のフライトを 1 回送り直すとき（`Flight.resendLastFlight()`）、送信・暗号化の失敗はログに残し、unhandled rejection にしない（`Flight.transmit` と同じ扱い。develop からの既存問題だが、送り直し時の暗号化で失敗要因が増えたため同時に直す）。
   - **SKE の named curve**: ServerKeyExchange の曲線は named_curve 形式で、client が ClientHello の supported_groups で提示したものでなければ、署名検証の前に `illegal_parameter` で拒否する（RFC 8422 §5.4）。dual-stack client が `namedGroups` で絞った場合も対象。
   - 回帰テスト: `alert.test.ts`「close() after a local fatal alert」（client / server / dual-stack client × 接続後の `sendAlert(fatal)`・`verifyRemoteCertificate` の拒否。`onClose` 1 回・`connected = false`・エラー 1 回）、`self12_high_latency_hvr.test.ts`（片道 300 ms 遅延で EMS なし・あり・dual-stack が接続する。遅延は `tests/utils.ts` の `PairedTransport.delayMs`）、`self12_hvr_rechallenge.test.ts`「HVR for an older ClientHello is ignored」、`tests/flight/retransmission.test.ts`「flight resend for a repeated peer flight」、`self12_peer_auth_signature.test.ts`「named curve not in the offered supported_groups」。client 側・高遅延・再送・曲線のケースは修正前の HEAD で失敗する（server 側の `close()` と dual-stack の高遅延は修正前から通る）。

17. **レビューでの決定: changelog の記載位置、ローカル fatal 後の公開 getter、HVR の stale 判定の上限**
   - **changelog**: `v0.29.0` はタグ付け済み（36f413e62）。このブランチの変更はすべて `## Unreleased` に書き、出荷済みのエントリ（v0.29.0 の「Smaller DTLS 1.2 wire changes」）はリリース時の文面に戻す。高 RTT 経路での HelloVerifyRequest の扱いと、フライト送り直しの失敗のログ化は Unreleased の Bug Fixes に置く。リリース済みの節にはこのブランチの変更が残っていないことを `git diff <merge-base> -- changelog.md` で確認した（差分は Unreleased の範囲だけ）。
   - **ローカル fatal 後の公開 getter**: client はローカル fatal alert で `dualPhase` を closed にするため、`onError` の中で `remoteCertificate` / `exportKeyingMaterial` が throw していた（server・develop は `close()` まで読める）。`dualPhase` が closed でも association が終端していない間（ローカル fatal 後、`close()` 前）は基底の判定に従い、両ロールで同じにする。`close()` 後は両ロールとも拒否する。README のライフサイクル節に明記。
   - **HVR の stale 判定の上限**（追加要件 18 で撤回）: 送った ClientHello のコピー数までだけ古い message_seq の HVR を無視する上限を入れたが、経路上の複製で server が別 cookie の HVR を返す場合に上限を使い切って接続できなくなったため、追加要件 18 で撤回した。
   - 回帰テスト: `alert.test.ts`「close() after a local fatal alert」に `onError` 内での getter 読み取りと `close()` 後の拒否を追加（client の 3 ケースは修正前の HEAD で失敗）。（HVR の上限のテストは追加要件 18 で置き換え）。

18. **レビューでの決定: EMS なしの鍵導出、テストヘルパーの集約、`verifyRemoteCertificate` の重複呼び出し、経路上の複製**
   - **EMS なしの鍵導出**: server の `Flight6.tryDeriveKeys()` は、EMS を合意した場合だけ ClientKeyExchange より前のメッセージ（Certificate）の到着を待つ（session_hash に必要）。EMS なしの master secret は ClientKeyExchange と両 random だけで決まる（RFC 5246 §8.1）ので待たない。`certificateRequest: true` で client の Flight5 が CKE → CCS → Finished → Certificate の順に届いても、Finished を捨てて再送を待つことがない。
   - **テストヘルパー**: `localAlert`・`isFlight6Datagram`（CCS か epoch>0 の handshake を含む datagram）・`isChangeCipherSpecDatagram` を `packages/dtls/tests/utils.ts` に 1 つずつ置き、このブランチで追加した e2e（`self12_peer_auth_signature` / `finished` / `boundaries` / `generation` / `matrix`、`self12_record_sequence`、`self12_peer_auth_compat`）はそこから import する。`self12_peer_auth_finished` の判定は epoch>0 の全レコードを Flight6 とみなしていたが、他と同じ「CCS か epoch>0 の handshake」にそろえた（呼び出し側はアプリデータを別に除外していたので挙動は同じ）。develop からある `sig` などの重複は対象外。
   - **`verifyRemoteCertificate` は採用した証明書に 1 回だけ**: 重複・再送された Certificate は最初の 1 通が採用され続けるため、検証済みの証明書（現在の `CipherContext` の採用オブジェクト、`DtlsSocket` の private フィールド）と同じなら再実行しない（両ロール）。`renegotiation()` 後のハンドシェイクは新しい証明書を採用するので再度呼ぶ。README・`Options.verifyRemoteCertificate` の TSDoc に明記。
   - **経路上の複製（自己確認で発見した退行）**: 全 datagram を 2 回ずつ届ける経路で、追加要件 17 の上限付き判定は接続できなかった（develop は EMS なしなら接続、EMS ありは develop でも失敗）。初回 ClientHello の複製に server が別 cookie の HVR を返し、上限（送信したコピー数 − 1 = 0）を使い切るため。判定を RFC 6347 §4.2.2 の受信規則（期待より小さい message_seq は破棄）に戻し、古い message_seq の HVR は常に無視し、使用中の cookie と同じ HVR（複製）も無視する。
     - 既知の制約: message_seq を echo せず message_seq 0 で cookie 付き ClientHello を再チャレンジする server（errata 5186 に反する）には従わない。JSDoc（`flight3.ts`）と changelog に明記。
   - 回帰テスト: `self12_peer_auth_compat.test.ts`「client Certificate arriving after the Finished」（EMS なし・あり。EMS なしでは client の Flight5 が 1 回だけ。修正前の HEAD では 2 回）と「verifyRemoteCertificate on retransmitted Certificates」（全 datagram を複製しても両ロールの verifier が 1 回、1 回だけ許可する verifier でも接続。修正前の HEAD では接続しない。重複スキップだけを外すと失敗する）、`self12_high_latency_hvr.test.ts`「a path that duplicates every datagram」（certificateRequest × EMS の 4 通りが接続。修正前の HEAD では 4 通りとも失敗）、`self12_hvr_rechallenge.test.ts` の単体テスト（古い message_seq・使用中の cookie は無視、echo する server の再チャレンジは処理）。

19. **レビューでの決定: DTLS 1.3 を選んだ client のローカル fatal 後の getter、HVR のレコード番号、`clearEarlyDataBuffer()` と先着 Finished**
   - **選択済みの DTLS 1.3 エンジンは `close()` まで残す（退行の修正）**: 追加要件 15 のフックは、dual-stack で 1.3 に確定した client（と 1.3 専用 client）でも、選択済みの `engine13` を破棄してから onError を出していたため、onError 内の `remoteCertificate` が undefined、`exportKeyingMaterial()` が throw になっていた（develop・server はエンジンが残り 1.3 の値を返す）。`endAssociationOnLocalFatalAlert()` は `engine13` が選択済みなら、一度も選ばれていない候補（parked）だけを破棄し、選択済みのエンジンと carrier は `close()` まで残す。`close()` の終端遷移（`closeAssociationHard()`）で onClose の後にエンジンを hard-dispose する（fatal alert は送信済みなので close_notify は送らない）。1.2 のまま（probing 中・committed12）のときは従来どおり全候補を破棄する。README・JSDoc・生成 docs の記述は 1.2 / 1.3 の両方を対象にした。
   - 類似箇所の確認: エンジン側の fatal（`failAssociationFromEngine13`）と受信した fatal alert は association を終端するので、getter は従来どおり「closed」で拒否する（README の表のとおり）。ローカル fatal だけが `close()` まで終端を延ばす。
   - 回帰テスト: `alert.test.ts`「close() after a local fatal alert」に dual-stack client（1.3 で接続）・1.3 client・1.3 server の `sendAlert(fatal)` を追加し、getter の判定を「throw しない」から「空でない Buffer を返す」に強めた（server も常に `certificateRequest: true`）。送信後 300 ms エラーが 1 回のまま、`close()` 後に getter が拒否され `engine13` と transport が解放されることも確認する。client の 2 ケースは修正前の HEAD で失敗する（1.3 server は修正前から通る）。
   - **既知の制約（develop と同じ挙動で、今回は変更しない）**:
     - server の HelloVerifyRequest（Flight2）のレコード番号の echo: 追加要件 27 で対応した（ClientHello の番号を返し、以後の番号はその次から）。
     - `clearEarlyDataBuffer()` と先着 Finished: 追加要件 21 で変更（アプリデータだけを破棄し、保留 Finished は残す）。

20. **レビューでの決定: server Finished の transcript の固定、未使用の `checkHandshakesExist`、dual-stack の cookie 経路の HVR**
   - **Finished の transcript を Finished の message_seq で切る**: client は自分の Finished を組み立てた時点の transcript（ServerHello .. ServerHelloDone の検証済み server flight と client flight、自分の Finished を含む）を `Flight5` に保存し、server Finished の検証にはそれを使う（従来は検証時点の cache[4] 全体）。server も自分の Finished を、検証済みの client Finished の message_seq までの transcript で計算する（従来は cache[5] 全体）。Flight5 の後に cache に入ったメッセージで正当な Finished が不一致にならない。
     - 確認結果: 平文の handshake レコードは client の書き込み epoch が進んだ後はレコード層で捨てられる（`isAuthenticatedLegacy12Record`）ため、指摘の注入は現状の受信経路では cache[4] に届かない（修正前の HEAD でも、平文注入のテストは接続する）。transcript の固定は多層防御として入れ、テストは cache への直接投入で再現する。
     - 回帰テスト: `self12_peer_auth_finished.test.ts`「server Finished transcript is fixed at Flight5」（Flight6 の保留中に server が送っていない CertificateRequest を client の cache[4] に入れても、両側がエラーなく接続する。修正前の HEAD では client が `decrypt_error`）。
   - **`DtlsContext.checkHandshakesExist` を削除**: 呼び出し元がなく、型の有無だけでフライトの完了を判定する方式（message_seq の欠番を見ない）が再び使われないようにする。
   - **既知の制約（追加要件 33 で撤回）**: dual-stack client の複製・遅延のある経路は追加要件 33 で対応した。当時の「develop でも同じ」は EMS ありの場合だけ正しく、EMS なしの develop は transcript の食い違いを検証しないまま接続していた。

21. **レビューでの決定: JSDoc の位置、`clearEarlyDataBuffer()` と保留 Finished**
   - **JSDoc**: `Flight5.finishedTranscript` の追加で `offeredSignatureSchemes()` の JSDoc がフィールドの上に移っていたのを、メソッドの直前に戻した。このブランチで変更したファイルを「JSDoc が 2 つ続く」形で走査し、ほかに該当がないことを確認した。develop からある `socket.ts` の対象を持たない JSDoc（「A received close_notify is a half-close …」）も削除した。
   - **`clearEarlyDataBuffer()` は 1.2 のアプリデータだけを破棄する**: SPED fallback / 世代リセット（webrtc の `restartConnectingAttempt` / `resetSpedGeneration` / `abandonEarlyApplication`）で、CCS を追い越して届いた Finished の保留まで捨てていたため、相手の再送まで接続が遅れていた。保留 Finished は CCS 到着時に ICE RX 世代・ハンドシェイクの所有権・`DtlsContext` を確認してから検証に渡すので、旧 attempt のものはその時点で落ち、残しても安全。アプリデータ（保留・計数・保持タイマー）は従来どおり破棄し、破棄として計上する。失敗・終了・`renegotiation()` では引き続き Finished も破棄する。README を更新。
   - 回帰テスト: `self12_peer_auth_finished.test.ts`「clearEarlyDataBuffer() and a held Finished」（Finished の保留中に `clearEarlyDataBuffer()` を呼んでも Finished と保持タイマーが残り、計数は変わらず、CCS の到着で client が Flight5 を再送せずに接続する。修正前の HEAD では失敗）。旧世代で保留した Finished を処理しないことは、既存の `self12_peer_auth_generation.test.ts` が引き続き確認する。

22. **レビューでの決定: socket.ts の JSDoc、旧 werift との互換性の明記、接続後の Flight6 再送と Flight6 生成待ち**
   - **JSDoc**: `dropLegacy12EarlyAppDataRecords()` の追加で `takeLegacy12EarlyAppData()` の JSDoc（「… without counting」）が新メソッドの上に移っていたのを、元のメソッドの直前に戻した。前回の走査は修正前の状態で行っていたため見落とした。今回はこのブランチで変更した src / tests の全ファイルについて、「JSDoc の直後に JSDoc が続く」箇所の数を merge-base と比べ、このブランチで増えたものがないことを確認した。
   - **旧 werift との互換性（changelog の Breaking changes に明記）**: develop までの werift は、1 フラグメント（1240 byte）を超える handshake メッセージを送るとき、分割した各フラグメント（ヘッダー付き）を transcript に入れていた（RFC 6347 §4.2.6 は単一フラグメント相当）。EMS なしでそのような旧 werift と接続すると、Finished / CertificateVerify が `decrypt_error` になる。EMS あり（`RTCPeerConnection` は常に）は develop でも session hash が一致せず接続できなかったため影響しない。新しい挙動は RFC どおりで、大きな証明書の分割は `self12_peer_auth_compat.test.ts`「a certificate the sender splits into several fragments connects」が確認済み（旧 werift の実装を相手にしたテストは追加しない）。
   - **接続後の Flight6 再送に `isActive()`**: 接続後に再送された client Finished で Flight6 を送り直す経路でも、受信時の ICE RX 世代とハンドシェイクの所有権を確認する（他の分岐と同じ）。旧世代の datagram は受信境界でも落ちるため多層防御。
   - **Flight6 生成待ちの期限切れで `handshake_failure`**: Finished を受けて Flight6 の生成を待つ `waitForReady` が期限切れになったときも、直後の欠番待ちと同じく `handshake_failure` の fatal alert とローカル `DtlsAlertError` で終了する（従来は alert なしで例外のまま）。Finished は CKE の鍵でしか復号できず、CKE が Flight6 を作るため通常は即座に解決する。
   - 回帰テスト: `self12_peer_auth_generation.test.ts`「Flight6 resend for a repeated client Finished」（接続後、旧世代の Finished の複製では Flight6 を再送せず、現行世代の複製では 1 回再送する）。受信境界でも旧世代は落ちるため、修正前の HEAD でも通る（ガードとしてのテスト）。Flight6 生成待ちの期限切れは正規の経路で作れないためテストしない。

23. **レビューでの決定: `waitForReady` の最後の確認、Flight3 / Flight2 の単体テストの Arrange の共通化**
   - **`waitForReady` は期限の直前にもう一度条件を確認する**: ループ（i = 0..9、100·i ms の sleep）は最後の確認が約 3.6 s で、その後の 0.9 s の sleep の後は確認せずに reject していた。最後の sleep の間に再送で揃ったフライトも `handshake_failure` で終わっていた（このブランチで fatal alert にした待ち: `waitForServerHello`、server flight の欠番待ち、server の Flight6 生成待ちと欠番待ち）。ループの後、終端していなければ条件を確認してから reject する。類似の待ちループは `socket.ts` のこの 1 か所だけ（client / server の待ちはすべてこれを使う）。
   - 回帰テスト: `tests/socket.test.ts`「waitForReady」（約 4.0 s 後に満たされる条件で resolve する。修正前の HEAD では timeout。満たされない条件は従来どおり timeout）。
   - **Arrange の共通化**: `tests/utils.ts` に `createTestDtls12ClientHello()`（HVR 系の単体テストが使う最小の 1.2 ClientHello）と `arrangeFlight3Client()`（送信を記録する transport、flight 1 の client `DtlsContext`、lastFlight の ClientHello、1 回送ると再送ループを終える sleep、cookie を指定した HelloVerifyRequest）を置いた。`self12_hvr_rechallenge.test.ts` の Flight3 単体テスト 2 件と Flight2 単体テスト、同じ ClientHello を組み立てていた develop からの `self12_hvr_generation_cancel.test.ts` / `self12_hvr_stale_retransmit.test.ts` がこれを使う（送信の記録方法が違う後者 2 件は ClientHello だけ）。

24. **レビューでの決定: DTLS 1.2 専用 socket での早着上限の検証を changelog に明記**
   - `werift-dtls` の `Options.maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` は、DTLS 1.2 の認証前の保留（P1-7）にも使うようになったため、1.2 専用の socket でもコンストラクタで検証する（追加要件 15）。develop では 1.3 を提示する socket だけが検証し、1.2 専用では無視されていた。検証規則（正の整数か `EARLY_APP_DATA_UNLIMITED`）は 1.3 と同じで変えていない。changelog の「DTLS 1.2 peer authentication」（Breaking changes）に、1.2 専用 socket でも不正な値（`0`、`1.5` など）がコンストラクタで throw するようになったこと、保留を無効にする値はなく 2 秒の保持で上限が付くことを追記した。
   - 類似箇所の確認: このブランチでコンストラクタの検証が新しく効くようになった `werift-dtls` の `Options` は、`mtu`（DTLS 1.2 を提示する場合 50 未満で throw、changelog に記載済み）と早着上限の 2 つだけ（develop と `socket.ts` / `client.ts` / `server.ts` の throw を比較）。

25. **レビューでの決定: ローカル fatal 後に残す DTLS 1.3 エンジンの通知、`PeerConfig.dtls` の型**
   - **残したエンジンの後発の通知を出さない**: 追加要件 19 で、ローカル fatal alert の後も選択済みの 1.3 エンジンを getter のために `close()` まで残すようにしたが、エンジンの bridge（`socket.ts` の `bridgeEngine13`）は購読したままで、エンジンが後から onError（ハンドシェイク中の再送上限など）・onConnect・onData を出すと公開イベントに届き、「ローカル `DtlsAlertError` は 1 回だけ、その後は何も報告しない」と食い違う可能性があった（develop も bridge は残るが、追加要件 19 でエンジンを残す範囲が増えた）。`endWithFatalAlert()` で `localFatalAlertSent` を立て、bridge の onError / onConnect / onData はそれ以降何もしない（client / server 共通）。onClose は残す（1.3 の server は `close()` の公開 onClose をエンジンの onClose から出すため）。
   - 回帰テスト: `alert.test.ts`「close() after a local fatal alert」の 1.3 の 3 ケース（dual-stack client・1.3 client・1.3 server）で、`sendAlert(fatal)` の後に残したエンジンから onError / onData を出しても、公開のエラーは 1 回・データは届かない。3 ケースとも修正前の HEAD で失敗する。
   - **`PeerConfig.dtls` がオブジェクトでない場合**: JS から `dtls: true` などを渡すと、早着上限の検証の `in` 演算子で TypeError になっていた。オブジェクト（配列を除く）でなければ `dtls must be an object` の TypeError をコンストラクタ / `setConfiguration()` で同期的に投げる（`null` は従来どおり省略扱い）。回帰テスト: `packages/webrtc/tests/integrate/dtlsEarlyAppDataLimits.test.ts`「a dtls value that is not an object」。changelog に追記。
   - **既知の制約（develop と同じ挙動で、今回は変更しない）**:
     - dual-stack client が 1.3 の応答で probing から再開する `resumeDtls13FromDualPath` で新しく作る 1.3 エンジンは、epoch 0 のレコード番号カウンターを 1.2 の context と共有しない（`shareEpoch0RecordSequence` は待機中のエンジンにだけ適用）。
     - server は、未接続のまま Flight6 を送った後（同期的に接続するため実際の窓はごく短い）に重複した cookie ClientHello が届くと、Flight4 を作り直す経路に入る。接続後の ClientHello は従来どおり無視する。
     - どちらも 1.3 の交渉経路・server の状態遷移の変更を伴うため別チケットで扱う。

26. **マージ監査（develop @ `f6a886755` まで）と develop の方針への追従**
   - 監査の方法: 基準を SHA で固定し（元の基準 `7a5227824`、最後に取り込んだ develop `f6a886755`）、このブランチの develop 取り込み（`440d7a79a`、`e4f32cbed`、`c3dc6636a`、`38d408e9f`）を確認した。衝突は 3 回とも `changelog.md` だけで、`git show --remerge-diff` で両側の項目が残り、このチケットの項目は `## Unreleased` にあることを確認した。develop とこのブランチの両方が変更した 11 ファイルについて、develop が追加した行がすべて HEAD にあり、develop が削除した行が戻っていないことを確認した（`flight2.ts` の HVR cookie 長の検査、`context/dtls.ts` の `sessionId`、`tests/fixture.ts`、`peerConfig.ts` の `dataChannelBinaryType` など）。submodule の gitlink と生成物の混入もない。
   - **#898 の HVR cookie（32 byte・発行秒ごとに決定的）への追従**: `flight3.ts` の JSDoc は「複製された cookie なし ClientHello に server は別の cookie で応答する」と旧 cookie（毎回 salt を含む 104 byte）を前提にしていた。新しい cookie は同じ秒・同じ ClientHello なら同じ値になるため、同じ秒の応答は「使用中の cookie と同じ HVR は無視する」判定で、秒をまたいだ応答は message_seq の判定で無視されることに書き直した（挙動は変えない）。追加要件 17・18 の記述は当時の cookie での経緯として残す。dual-stack の複製経路の既知の制約は新しい cookie でも同じ（片道 300 ms は接続、全 datagram の複製は接続しない）ことを再確認した。
   - **src のコメントをテストへのリンクにする方針（`packages/webrtc` / `packages/sctp` の src は `tests/sourceTestLinks.test.ts` がリンク先のテストとタイトルの実在を検査する）**: このチケットが `packages/webrtc/src` に追加したコメントを、タイトル付きのリンク（`@see` / `// Test:` + `tests/... "<タイトル>"`）と 1 行の要約に置き換えた（`PeerConfig.dtls.maxEarlyAppDataRecords` の TSDoc は従来タイトルのない `@see` で、検査の対象外だった）。リンクのない主張だった「`dtls: null` は省略扱い」にはテスト（`dtlsEarlyAppDataLimits.test.ts`「dtls: null counts as omitted」）を追加した。`packages/dtls` は検査の対象外で、develop 側の DTLS の変更（#898）も通常のコメントのため、このチケットの DTLS のコメントは変えない。
   - Firefox E2E は develop で CI（`firefox-e2e` ジョブ）に入った。このチケットの DTLS 1.2 の変更は Firefox（NSS）との相互接続に影響するため、ローカルで `cd e2e && npm run firefox:ci` を実行して確認した（2026-11-29、HEAD `9900c975b` + 未コミットの本項目の変更、Firefox 157: 26 files passed / 1 skipped、68 passed・0 failed・9 skipped。skip は develop の `firefoxUnsupported` のもの）。記録はリポジトリ外（`-dirty`）のためコミットしない。取り込み後の HEAD で `npm run type`・DTLS の全テスト（129 files）・`test:boringssl`・`npm run test:small`・`npm run e2e`（Chrome）も通過。

27. **レビューでの決定: cookie 交換の MTU、OpenSSL `DTLSv1_listen()` の再チャレンジ、changelog の 0.29.1 との統合**
   - **cookie 交換は分割しない**: OpenSSL 3.0.13 の `DTLSv1_listen()` は分割された ClientHello を受け付けない（`fragoff != 0 || fraglen > msglen` で破棄）ため、`mtu: 61` の client は cookie 付き ClientHello を分割して接続できなかった（develop は 1.2 に `mtu` による分割がなく接続）。ClientHello と HelloVerifyRequest は `mtu` によらず 1 レコードで送る（`record/builder.ts` の `UNFRAGMENTED_HANDSHAKES`）。ClientHello より小さい `mtu` ではその datagram だけが `mtu` を超える（README / `Options.mtu` に明記）。
   - **DTLS 1.2 の `mtu` の下限を 60 にする**: server が送る分割しない HelloVerifyRequest（レコードヘッダー 13 + ハンドシェイクヘッダー 12 + server_version 2 + cookie 長 1 + cookie 32 = 60 byte）が収まる値。従来の下限 50（保護された 1 byte 断片のレコード）も満たす。50–59 は生成時に例外。マトリクステスト・境界テストの mtu 50 は 60 に、mtu 49 の拒否は 59 に変更した。`wireInvariantViolations` は ClientHello だけの datagram を `mtu` 超過から除外する（`tests/utils.ts` の `carriesClientHelloOnly`）。先着 Finished の重複断片のテストは mtu 50 で 12 断片になっていたため、`chunk` を 1 byte に固定して同じ 12 断片を作る。
   - **HVR のレコード番号で古い応答と再チャレンジを区別する**: OpenSSL の `DTLSv1_listen()` は HVR の message_seq を常に 0 にし、レコード番号を ClientHello のものにする（RFC 6347 §4.2.1 の MUST）。追加要件 18 の判定（古い message_seq は常に無視）では OpenSSL の再チャレンジを捨てていた。client は cookie 付き ClientHello を送るたびに最初のレコード番号を `DtlsContext.cookieClientHelloFirstRecordSequence`（`@internal`）に記録し、HVR のレコード番号（socket から `onHandleHandshakes` に渡す）がそれ以上なら再チャレンジ（message_seq 0・同じ決定的 cookie でも）、未満なら古い応答として無視する。レコード番号がない場合だけ従来の判定（使用中の cookie、古い message_seq）を使う（`Flight3.isStaleHelloVerifyRequest`）。werift の server も HVR のレコード番号を ClientHello のものにする（追加要件 19 の既知の制約を解消。server 側の採番の扱いは追加要件 29 で変更）。
   - **再チャレンジの ClientHello は message_seq を変えない**: `DTLSv1_listen()` は有効な cookie の後、ClientHello の message_seq によらず `handshake_read_seq = 1` で続けるため、message_seq 2 の ClientHello には応答しなかった（実機で確認）。再チャレンジでは cookie だけを替え、message_seq は 1 のまま送り直す。werift の server は確定した ClientHello の message_seq に従うので影響しない。develop からある `self12_hvr_rechallenge.test.ts`「e2e/self12: re-HVR wire message_seq and record_seq progress」の期待値（CH3=2, SH=2）を CH3=1, SH=1 に変更した。
   - 回帰テスト（いずれも修正前の HEAD で失敗）: `self12_openssl_record_recovery.test.ts`「e2e/self12 vs OpenSSL -listen」（mtu 61 / 1200 の werift client が `s_server -listen` と接続し ClientHello が分割されない、最初の cookie 付き ClientHello の cookie を壊すと OpenSSL の再チャレンジ（message_seq 0・同じ cookie）にすぐ従って message_seq 1 のまま送り直す）、`self12_hvr_rechallenge.test.ts`（Flight2 が message_seq とレコード番号を返す、Flight3 がレコード番号で古い応答を捨て OpenSSL 型の再チャレンジに従う）、`self12_peer_auth_boundaries.test.ts`（mtu 60 で cookie 交換が 1 レコードずつ・HVR が 60 byte 以内で ClientHello のレコード番号を返す、mtu 59 の拒否）。
   - **既知の制約（develop と同じ挙動で、今回は変更しない）**: dual-stack client の cookie 付き ClientHello は 1.3 の交渉経路から message_seq 0 で送るため、`DTLSv1_listen()` とは接続しない（develop でも同じことを確認）。message_seq 1 にすると dual-stack / 1.3 の server が CH-A の再送ではなく新しい ClientHello として扱い `unexpected_message` で失敗する（`self13_dual_hvr_resume.test.ts` の 2 件）ため変えない。CH-A 自体の分割は 1.3 エンジンの規則のまま。
   - **changelog**: develop が 0.29.1 をリリースした（`55639dc5d`、develop の Unreleased の項目を `## v0.29.1` に移動）。develop を取り込み（`--no-commit`、外部ツールがコミット）、`changelog.md` は develop の内容にこのチケットの項目だけを `## Unreleased` として足した形で解消した（develop との差分は Unreleased の追加だけ）。HVR の項目の「OpenSSL は ClientHello の message_seq を返す」という誤りを、レコード番号の echo に基づく記述に直した。
   - レビュー資料（`reviews/7c150f1d-dtls12-peer-authentication.md`）の `clearEarlyDataBuffer()` の説明を、保留 Finished を残す現在の実装（追加要件 21）に合わせた。

28. **追加要件（ユーザー指示）: pion/dtls v3.1.13 / v3.1.14 の同種の修正との照合と不足分の対応**
   - 要件: [pion/dtls v3.1.13](https://github.com/pion/dtls/releases/tag/v3.1.13) と [v3.1.14](https://github.com/pion/dtls/releases/tag/v3.1.14)（2026-10-16、Anthropic OSS Scanner による報告の修正）の各修正が、このチケット（DTLS 1.2 のピア認証）で同様に行われているかを調べ、不足があれば修正する。
   - 照合結果（各コミットの内容は GitHub のコミットページとリリースノートで確認。80b6c18 は題名で判断）:

     | pion のコミット | 内容 | werift | 対応 |
     |---|---|---|---|
     | cb56053 Validate handshake signature against certificate keys | SKE / CV の署名方式を証明書の鍵種別・ハッシュと照合 | P0-1 / P0-2 で対応済み（提示した方式・鍵種別・suite の照合、`signature12.ts`） | 済 |
     | ab433f0 Verify client Finished in DTLS 1.2 full handshakes | server が client Finished を検証 | P0-3 で対応済み（両方向） | 済 |
     | 37cd0b4 Reject unoffered curves in DTLS client key exchange | client が提示外の SKE の曲線を `illegal_parameter` で拒否 | 追加要件 16 で対応済み | 済 |
     | 80b6c18 Negotiate DTLS parameters from the cookie CH | cookie 付き ClientHello で交渉 | develop（v0.29.0）で対応済み（changelog「DTLS 1.2 ClientHello negotiation」） | 済 |
     | 979ad79 Process the client cert flight once per handshake | 追加の通信で証明書・CV の検証を繰り返さない | CV / Finished の検証は `verifiedClientFinished` で 1 回、重複メッセージは `alreadyCached` で処理しない、`verifyRemoteCertificate` は追加要件 18 で 1 回 | 済 |
     | f444d08 Bound handshake cache memory usage | handshake cache の件数・バイト上限、完了後は追加しない | cache は flight ごとに msg_type で重複排除（受信は各 flight の既知の型だけ）、各メッセージは再組み立ての上限（64 KiB / 256 範囲）内、接続後の epoch 0 handshake は破棄 | 済（構造的に上限あり） |
     | 22bf92f Prevent early application data from blocking handshakes | 認証前の app data でハンドシェイクが止まらない | P1-7 / 追加要件 9 の上限付き保留（超過は破棄） | 済 |
     | **fa6e8d3 Limit peer RSA key sizes before signature verification** | 8192 bit を超える相手の RSA 鍵を署名検証の前に拒否 | **不足していた** | **対応**: `MAX_PEER_RSA_KEY_BITS = 8192`（`cipher/const.ts`）。1.2 の SKE / CV は `unsupported_certificate`、1.3 の CertificateVerify も同じ上限 |
     | **252cf49 Honor local signature policy for CertificateVerify** | client が CertificateRequest と自分の方針の両方に合う方式で署名し、なければ `insufficient_security` | werift の署名は sha256 固定（弱いハッシュは使わない）が、CertificateRequest に含まれない方式でも送っていた | **対応**: CertificateRequest が自分の証明書の種類と署名方式のどちらか一方でも含まなければ Flight5 の前に `insufficient_security`（RFC 5246 §7.4.4 / §7.4.8） |
     | **ad3c3e0 Reject unrequested client certificates** | 要求していないクライアント証明書を `unexpected_message` で拒否 | Finished の時点で `unexpected_message` になっていたが、その前に証明書をキャッシュし `verifyRemoteCertificate` を呼んでいた | **対応**: `certificateRequest` なしの server は client の Certificate / CertificateVerify を受けた時点で `unexpected_message`（キャッシュ・検証コールバックなし） |
     | **a1332da Reject empty certificate entries** | 長さ 0 の証明書エントリを拒否 | 空のエントリが `verifyRemoteCertificate` に空の Buffer として渡り、解析できない Certificate は alert なしで終了していた | **対応**: `decodePeerCertificate()`（`signature12.ts`）で解析失敗・空エントリを `decode_error`（両ロール、キャッシュ・検証コールバックの前） |
     | 7c42263 Check server certificate keys against the cipher suite | 鍵種別と suite の照合 | P0-1 で対応済み（`unsupported_certificate`） | 済 |
     | fe06b60 Backport late plaintext alert validation | 接続後の epoch 0 の平文 alert を破棄 | 対応済み（`alert.test.ts`「確立後に届いた epoch 0 の平文 close_notify / fatal alert は破棄し、接続を終了しない」） | 済 |
     | 0c3b8c4 Reject unsupported DTLS record epochs | epoch > 1 のレコードと epoch ≠ 0 の CCS を破棄 | 対応済み（復号できず破棄、CCS は P0-4）。回帰テストを追加 | 済（テスト追加） |
     | ec46cde Retransmit cookie challenges only for ClientHello retries | HVR を ClientHello の再送にだけ返す | 対応済み（HVR は cookie なしの ClientHello にだけ返し、再送タイマーを持たない。cookie 前の他のメッセージは破棄、追加要件 11） | 済 |
     | da75e4d Backport record-layer validation fixes | CBC パディング・CID の境界 | werift の 1.2 は AEAD（GCM）の suite だけで CID もない | 対象外 |
     | 9d0557b Distinguish RSA-PSS certificate signature schemes | 証明書チェーンの署名方式の照合 | werift は証明書チェーンを検証しない（`verifyRemoteCertificate` / SDP fingerprint に委ねる） | 対象外 |
     | セッション再開・PSK・ALPN・SNI・UDP listener 関連（66a9ff3, 9365bfd, 1b7dd0b, 93a9fd1, ff414eb, a470668, 2b234cd, ce84b97, a3c7992, ffac271, a460d83, 4a04e7c, a4f3e27, 72b2865） | | werift の DTLS 1.2 はセッション再開・PSK（定義のみで suite に含まれない）・ALPN・SNI・複数接続の listener を持たない | 対象外 |

   - 回帰テスト（いずれも修正前の HEAD で失敗）: `self12_peer_auth_signature.test.ts`「peer certificate limits」（8200 bit の RSA 鍵は両ロールで `unsupported_certificate`、8192 bit は接続する、空の証明書エントリは両ロールで `decode_error` で `verifyRemoteCertificate` に空の証明書が渡らない、要求していない client 証明書は `unexpected_message` で検証コールバックを呼ばない）と「CertificateRequest the client cannot satisfy」（証明書の種類・署名方式のどちらかが含まれない CertificateRequest で client が Flight5 の前に `insufficient_security`）、`tests/cipher/tls13/signature.test.ts`（1.3 の CertificateVerify も 8192 bit 超の RSA 鍵を検証前に拒否）。既存の挙動の固定: `self12_peer_auth_boundaries.test.ts`「unsupported record epochs」（epoch 2 の各レコードと epoch 1 を名乗る CCS を黙って破棄し、接続が続く。修正前から通る）。
   - ドキュメント: `packages/dtls/README.md`「DTLS 1.2 peer authentication」、`changelog.md`（Unreleased の Bug Fixes）。
   - 検証（2026-11-29、HEAD `54bf68c6c` + 本項目の未コミットの変更）: `npm run type`、DTLS の全テスト（130 files）、`test:boringssl`、`npm run test:small`、`npm run e2e`（Chrome）、`cd e2e && npm run firefox:ci`（68 passed・0 failed・9 skipped）がすべて通過。`MAX_PEER_RSA_KEY_BITS` は公開の定数として生成 docs に載る。

29. **レビューでの決定: cookie 前の ClientHello による server の採番の汚染、独自採番の server の再チャレンジ**
   - **[P1] HVR は stateless にする**: 追加要件 27 の `flight2` は、cookie 検証前（未認証・任意の送信元）の ClientHello のレコード番号を `continueRecordSequenceFrom` で server の epoch 0 の送信カウンターに取り込み、`createFragments` で handshake の `message_seq` カウンター（`dtls.sequenceNumber`）と `lastFlight` も書き換えていた。レコード番号 2^48 − 1 の ClientHello を 1 つ受けると、次の正当な接続の送信が 2^48 になり、6 byte の `writeUIntBE` が範囲外で Flight4 を送れなかった。HVR は fragment を直接組み立て（`message_seq` とレコード番号は受けた ClientHello のものを返すだけ）、server のカウンターは変えない。server の採番は cookie 検証済みの ClientHello をコミットした時点で、そのレコード番号の次から続ける（HVR が返した番号と後続のレコードが重ならないため。OpenSSL の `DTLSv1_listen()` と同じ）。ただし 48 bit の空間に余裕がある番号（2^48 − 1 − 2^32 未満）だけを取り込む。あわせて `DtlsContext.nextRecordSequenceNumber()` は 2^48 − 1 を超える番号を作らず例外にする（RFC 6347 §4.1、書けない番号を送らない）。
   - **[P2] 独自採番の server の再チャレンジ**: 追加要件 27 の判定は、HVR のレコード番号が現在の cookie 付き ClientHello の最初の番号より小さければ、cookie や `message_seq` に関係なく捨てていた。独自に採番する server（この変更前の werift）では、client の番号が先行すると正当な新しい cookie の再チャレンジも小さい番号になり、再送待ちまで遅れていた。client は ClientHello を送ったレコード番号を `DtlsContext.clientHelloRecordSequences`（`@internal`）に記録し、HVR の番号がその中にある場合だけ echo とみなしてレコード番号で判定する。それ以外の番号（server 独自の番号）では、使用中の cookie・古い `message_seq` で古い応答を判定する。新しい cookie で `message_seq` が 0 より大きく現在の ClientHello 以上の HVR（errata 5186 の echo）は、レコード番号によらず再チャレンジとして従う。
   - 類似箇所の確認: cookie 前の入力で変わる server の状態は、`flight2` の `dtls.flight = 2` と表示用の `dtls.cookie`（`sessionId`）だけで、コミット後の cookie なし ClientHello は従来どおり無視する。cookie 前のハンドシェイクメッセージ（ClientHello 以外）は追加要件 11 で破棄している。
   - 回帰テスト（いずれも修正前の HEAD で失敗）: `self12_hvr_rechallenge.test.ts`「a pre-cookie ClientHello with the largest record number does not move the server's counters」（別の送信元からレコード番号 2^48 − 1 の cookie なし ClientHello を受けた後も、正当な client と接続する）、「unit/flight2: HVR echoes the message_seq and the record sequence number of the ClientHello」（HVR は番号を返すだけで server のカウンター・`message_seq` を変えない）、「unit/flight3: a re-challenge from a server that numbers its records independently is followed」（追加要件 47 で property テスト `tests/pbt/helloVerifyRequest` に置き換え）（client の番号より小さい server 独自の番号でも、新しい cookie・`message_seq` 1 の再チャレンジに従い、`message_seq` 0 の古い応答は捨てる）。`tests/context/dtls.test.ts`（epoch の 48 bit の番号を使い切ると例外）。

30. **レビューでの決定: echo しない server の message_seq 0 の再チャレンジ、decode / 交渉失敗の alert、レコード番号の採番の統一、Assert コメント**
   - **echo しない server の message_seq 0・新しい cookie の HVR（指摘 1、変更しない）**: レコード番号を echo せず（RFC 6347 §4.2.1 違反）、message_seq 0 で再チャレンジし、ハンドシェイク中に cookie secret を替える server には従わない（develop は新しい cookie の HVR すべてに従っていた）。そのような HVR は「独自採番・message_seq 0・ClientHello のコピーごとに新しい cookie を返す server（変更前の werift）が高 RTT・複製の経路で遅れて返す、古い ClientHello への応答」と区別できない。後者に従うと、server が確定した cookie と違う cookie で ClientHello を送り直し、transcript がずれて Finished の検証に失敗する（追加要件 16 の元の不具合）。回数制限付きで従う案も、1 回目で同じ失敗になるため採らない。前者（3 条件の組み合わせ）のほうがまれで、RFC 準拠の server（OpenSSL `DTLSv1_listen()`、werift）では起きないため、既知の制約として changelog / README / JSDoc に理由とともに記載した。
   - **decode 失敗・交渉失敗で alert を送る（指摘 2 と同種の箇所）**: socket の handshake のエラー処理（`processLegacy12Handshake` の catch）は、ピアが確定した association で `HandshakeVerificationError` を受けたら、その alert を送る `failLegacy12HandshakeVerification` で終了する（従来は alert なしの `reportLegacy12Fatal`）。client の Flight4 のメッセージ（ServerHello / CertificateRequest / ServerHelloDone）の decode は `decodeServerFlightMessage()`（`flight5.ts`）で、server の ClientKeyExchange の decode は `Flight6.tryDeriveKeys()` で `decode_error` にする（Certificate / SKE / CV は追加要件 28 までで対応済み）。同種の箇所として、ICE 認証済み（`authenticated-single-peer`）の server が cookie 検証済みの ClientHello と交渉できない（共通の曲線・suite・SRTP profile がない）場合も、alert なしの終了から `handshake_failure`（RFC 5246 §7.2.2）に変えた。pin 前（cookie 前・未認証）の入力は従来どおり alert を送らず破棄する。
   - **レコード番号の採番を 1 か所に（指摘 3）**: アプリデータの `send()`、`sendPlaintextAlert()`、`createAlertRecord()`（`alert.ts`、同種の箇所）の `++dtls.recordSequenceNumber` を `nextRecordSequenceNumber()` に替え、epoch のすべてのレコードが 2^48 − 1 を超えない同じ採番を通る。
   - **Assert コメント（指摘 4）**: `tests/cipher/signature12.test.ts` の alert 名だけの Assert コメント 5 か所を、確認する結果の日本語の説明に直した。このブランチで変更したテストファイルの Act / Assert コメントを走査し（`git blame` でこのブランチが追加した行に限定）、ほかに日本語の説明がないものはないことを確認した。
   - 回帰テスト（いずれも修正前の HEAD で失敗）: `self12_peer_auth_signature.test.ts`「a malformed handshake message fails with decode_error (both roles)」（壊れた CertificateRequest を受けた client、壊れた ClientKeyExchange を受けた server が `decode_error` の alert を送り、相手はその alert を受けて失敗する）、「a cookie-validated ClientHello without a common parameter fails with handshake_failure on an authenticated path」（共通の SRTP profile がない ClientHello で ICE 認証済みの server が `handshake_failure` を送る）。

31. **レビューでの決定: 署名に実際に使うハッシュと照合の不一致、HVR のレコード番号の衝突**
   - **実際の署名（SHA-256）で照合・広告する（指摘 1 と同種の箇所）**: werift の DTLS 1.2 の署名（ServerKeyExchange、CertificateVerify）は常に SHA-256 だが、`signatureHash.hash` に sha384 などを指定すると、(1) 追加要件 28 の client の CertificateRequest の照合が sha384 で行われ、sha256 だけを列挙する server に `insufficient_security` で中断していた（develop では接続。指摘 1）、(2) server の ServerKeyExchange が sha384 を名乗って sha256 で署名し、このチケットの client の検証で `decrypt_error` になっていた（同種の箇所。develop の client は検証しないため接続していた）、(3) server の交渉が client に sha384 の提示を求めていた（hash と signature を別々に照合）。`CipherContext.signedSignatureHash`（SHA-256 + 設定の署名方式）を追加し、ServerKeyExchange の広告・server の交渉（RFC 5246 §7.4.1.4.1 に従い組で照合）・client の CertificateRequest の照合をこの組で行う。`RTCPeerConnection` の証明書は常に sha256 のため WebRTC の経路には影響しない。
   - **HVR のレコード番号の衝突（指摘 2、コメントを実挙動に合わせる）**: client の ClientHello のレコード番号と同じ番号の HVR は、cookie を見ずに echo として判定する（OpenSSL の決定的 cookie の再チャレンジは同じ cookie で届くため、cookie で捨てると従えない）。独自採番の server の番号が偶然一致し、使用中の cookie の HVR を繰り返した場合は、ClientHello を 1 回送り直すが、cookie も message_seq も変わらない（再送と同じ内容）ため、ハンドシェイクは影響を受けない。`isStaleHelloVerifyRequest` の JSDoc をこの挙動に合わせ、テストで固定した。
   - 回帰テスト: `self12_peer_auth_signature.test.ts`「a signatureHash naming sha384 signs and advertises sha256 (both roles)」（server / client とも sha384 を指定してクライアント認証ありで接続する。修正前の HEAD で失敗）、`self12_hvr_rechallenge.test.ts`「unit/flight3: a repeated HVR whose record number collides with a ClientHello record resends the same ClientHello」（挙動の固定。修正前から通る）。

32. **レビューでの決定（5 回目のレビュー、リトライ上限到達後の対応）: DTLS 1.3 の RSA 鍵長上限で送る alert**
   - 追加要件 28 で DTLS 1.3 の CertificateVerify にも入れた RSA 鍵長の上限は、`Error("unsupported_certificate: ...")` を投げていたため、1.3 エンジンの `alertDescForHandshakeError`（`flight-tx.ts`）がメッセージの `certificate` に合致させて `decrypt_error` を送っていた（README / changelog は `unsupported_certificate` と記載）。`DtlsProtocolError(message, AlertDesc.UnsupportedCertificate)` で投げ、`alertDescription` から `unsupported_certificate` を送る。
   - 回帰テスト: `tests/cipher/tls13/signature.test.ts` は例外メッセージに加え、`alertDescForHandshakeError` が返す alert が `unsupported_certificate` であることを確認する（plain の `Error` に戻すと 51 になり失敗することを確認）。
   - この修正は 5 回目（上限）のレビューの指摘への対応で、確認レビューは受けていない。

33. **レビューでの決定: dual-stack の cookie 経路の古い HVR、旧 werift client との非互換の明記、ClientKeyExchange 前の欠番での停止**
   - **dual-stack の cookie 経路でも古い HVR を無視する（指摘 1）**: dual-stack client（`[V1_3, V1_2]`）の cookie 付き ClientHello は Flight1 から message_seq 0 で送られ、`dtls.flight` は 1 のままのため、追加要件 16–31 の古い HVR の判定（`flight === 3` のときだけ）が働かず、2 通目の HVR を最初の HVR として ClientHello を message_seq 1 で出し直していた。server は message_seq 0 で確定しているので client の ClientKeyExchange（message_seq 2）を受け付けず `handshake_failure` になっていた（EMS なし、片道 520 ms 以上・HVR の複製・全 datagram の複製。develop は transcript の食い違いを検証せずに接続していた。EMS ありは develop でも接続しない）。次の 3 点で直した。
     - `Flight3.exec` の再チャレンジ判定を「flight 3 または現在の ClientHello がすでに cookie を持つ」にし、dual-stack の cookie 経路でも `isStaleHelloVerifyRequest` を通す（再チャレンジでは message_seq 0 のまま送り直す）。
     - Flight1 が cookie 付き ClientHello を送るときに最初のレコード番号（`cookieClientHelloFirstRecordSequence`）を記録し、`shareEpoch0RecordSequence` は 1.3 エンジンが CH-A に使った epoch 0 の番号を `clientHelloRecordSequences` に入れる（CH-A への HVR を echo として古い応答と判定できる）。
     - 複製された HVR は、probing に入った後も待機中の 1.3 エンジンに届き、`DtlsVersionSelected` が公開の onError に出て association を終了させていた（全 datagram の複製で develop も失敗していた原因）。bridge の `filterError` は probing 中の `DtlsVersionSelected`（1.2）も握りつぶす（1.2 の cookie 経路がその HVR を判定する）。
     - 回帰テスト: `self12_high_latency_hvr.test.ts`「dual-stack client falling back to DTLS 1.2 over a path that delays or duplicates HelloVerifyRequests」（片道 600 ms・HVR の複製（RTT 100 ms）・全 datagram の複製 × EMS なし / あり の 6 通りで、エラーなく接続する。6 通りとも修正前の HEAD で失敗）。changelog / README の既知の制約から dual-stack の複製・遅延の経路を外した（`DTLSv1_listen()` との非接続だけが残る）。
   - **旧 werift client との非互換を Breaking changes に明記（指摘 2）**: develop 以前の werift client は、RTT 500 ms 超や HVR の複製の経路で ClientHello を新しい message_seq で送り直す。この版の server は client flight が cookie 検証済みの ClientHello の message_seq に続くことを確認するため、EMS なしでは `handshake_failure` になる（develop 同士は transcript を検証せずに接続していた。EMS ありは develop 同士でも接続しない）。changelog の「DTLS 1.2 peer authentication」の旧 werift との非互換の記述に追記した。
   - **ClientKeyExchange 前の欠番での停止（任意の提案）**: EMS ありでは ClientKeyExchange より前のメッセージ（Certificate など）が揃うまで鍵を導出しないため、それが届かないと Finished を復号できず、alert なしで止まっていた（develop も同じ）。ClientKeyExchange を受けて鍵がまだ導出できないときは `waitForReady`（約 4.5 秒、相手の再送で埋まる猶予）を待ち、期限切れなら `handshake_failure` で終了する（`Flight6.keysReady` は `@internal`）。回帰テスト: `self12_peer_auth_boundaries.test.ts`「a client message before the ClientKeyExchange that never arrives fails with handshake_failure (extended master secret)」（Certificate を毎回落とすと server が `handshake_failure` を送り、client がそれを受ける。修正前の HEAD は 12 秒でも終わらない）。

34. **レビューでの決定: 接続が終わった後の `renegotiation()`、CertificateRequest の条件の記述**
   - **終了後の `renegotiation()` を拒否する**: `renegotiation()` は `associationTornDown` と DTLS 1.3 だけを拒否していたため、この側が fatal alert を送った直後（onError の中など、`ended` は立つが `associationTornDown` はまだ）に呼ぶと、状態を作り直して Flight1 を送る一方、受信は `ended` ですべて破棄され、新しいハンドシェイクがエラーなしで止まっていた（develop も同じ。このチケットで fatal alert を送る経路が増えた）。README の「`renegotiation()` 後に始めたハンドシェイクは接続する」に反する。接続が終わった（`ended`、終了の alert を送った `alertSent`、transport が閉じた）後の `renegotiation()` は、`associationTornDown` と同じ「DTLS association is closed; cannot renegotiation」の onError で拒否し、状態を変えない（README の表のとおり、終了した association は再利用しない）。類似箇所: `connect()` はローカル fatal 後に `dualPhase` が closed で拒否され、`send()` は終了後は破棄する（既存）。README に明記。
   - 回帰テスト: `alert.test.ts`「renegotiation() after a local fatal alert is rejected instead of stalling」（client の `verifyRemoteCertificate` の拒否・server の接続後の `sendAlert(fatal)` の onError の中で `renegotiation()` を呼ぶと、「closed」の onError で拒否され、DtlsContext を作り直さず、新しいフライトを送らない。2 件とも修正前の HEAD で失敗）。
   - **CertificateRequest の条件の記述**: README / changelog は「証明書の種類と署名方式のどちらも含まない」と読めたが、実装（`assertCertificateRequestSatisfiable`）はどちらか一方でも含まなければ `insufficient_security` になる。記述を実装に合わせた（追加要件 28 の表も同様に修正）。
   - 前回の指摘 3（dual-stack の epoch 0 のレコード番号の記述）は、レビューで不具合として再確認されなかった（新しいレコードは共有カウンターの続番で、CH-A の再送だけが元の番号を保つ）ため変更しない。

35. **レビューでの決定: HVR の判定でレコード番号の echo を message_seq より先に評価する**
   - 追加要件 29 の `isStaleHelloVerifyRequest` は「新しい cookie で message_seq が 0 より大きく現在の ClientHello 以上なら再チャレンジ」を、レコード番号の echo の判定より先に評価していた。追加要件 27 で再チャレンジの ClientHello を同じ message_seq で送り直すようにしたため、message_seq では「古い cookie 付き ClientHello のコピーへの応答」と「現在の ClientHello への再チャレンジ」を区別できず、レコード番号が古いコピーのもの（`< cookieClientHelloFirstRecordSequence`）と分かっていても再チャレンジとして従い、server が確定していない cookie で ClientHello を送り直して transcript がずれていた（cookie 付き ClientHello が拒否され（server の再起動・cookie の期限切れ）、そのコピーが別の秒に処理されて cookie が異なり、遅延した HVR が新しい ClientHello の後に届く場合）。
   - 判定の順序を変えた: HVR のレコード番号がこの client の ClientHello のレコード番号（`clientHelloRecordSequences`）なら、それだけで決める（古いコピーなら捨て、現在の ClientHello なら再チャレンジ）。message_seq と cookie の規則は、レコード番号が client の番号でない場合（独自採番の server）だけに使う。独自採番の server の番号が偶然 client の古い ClientHello の番号と一致した再チャレンジは、次の再送への応答（新しい番号）まで無視される（トレードオフとして JSDoc・README に記載）。
   - 回帰テスト: `self12_hvr_rechallenge.test.ts`「unit/flight3: a late HVR echoing an older cookie ClientHello copy is ignored although its cookie is new and its message_seq current」（追加要件 47 で property テスト `tests/pbt/helloVerifyRequest` に置き換え）（cookie A の ClientHello（recA）→ 再チャレンジ B1（recA を echo）に従う → recA を echo する遅延 HVR B2（新しい cookie、message_seq 1）では cookie・送信数・再送世代が変わらない。修正前の HEAD で失敗）。既存の独自採番 server の再チャレンジ・衝突時の再送のテストも通る。

36. **レビューでの決定: 不正な ECDHE 公開鍵の alert、cookie 前の protocol_version alert のレコード番号、CertificateRequest を満たせない client の扱い**
   - **不正な ECDHE 公開鍵で `illegal_parameter`**（既存の問題、このチケットで対応）: ServerKeyExchange / ClientKeyExchange の公開鍵が曲線で受け付けられない（X25519 の長さ不正・全ゼロの鍵や共有秘密、曲線外の P-256 点）と、`prfPreMasterSecret` の通常の `Error` で alert なしに終了していた（develop も同じ）。server の `deriveKeys`（`flight6.ts`）と client の `Flight5.sendClientKeyExchange` で `HandshakeVerificationError(IllegalParameter)` に変え、socket のエラー処理（追加要件 30）で alert を送る。回帰テスト: `self12_peer_auth_signature.test.ts`「an invalid ECDHE public key fails with illegal_parameter (both roles: %s receives it)」（server: client の ClientKeyExchange を全ゼロの X25519 鍵に書き換える、client: server の ECDHE 鍵を全ゼロにして署名は正しい ServerKeyExchange を送らせる。受け取った側が `illegal_parameter` を送り、相手がそれを受ける。2 件とも修正前の HEAD で失敗）。
   - **cookie 前の `protocol_version` alert も採番を変えない**（既存の問題、changelog の statelessness の記述と一致させる）: 1.2 専用の server が DTLS 1.3 だけを提示する ClientHello に返す `protocol_version` の平文 alert は、cookie 前でも epoch 0 の送信カウンターを進めていた。cookie 前は HelloVerifyRequest と同じく受けた ClientHello のレコード番号を返し、カウンターは変えない（`sendPlaintextAlert` の `echoRecordSequence`）。回帰テスト: `self12_hvr_rechallenge.test.ts`「a pre-cookie protocol_version alert echoes the ClientHello record number and keeps the server's counter」（修正前の HEAD で失敗）。
   - **CertificateRequest を満たせない client（設計判断、変更しない）**: RFC 5246 §7.4.6 は適合する証明書がなければ空の Certificate を送るとするが、werift の client は追加要件 28 のとおり `insufficient_security` で中断する（pion/dtls v3.1.13 の 252cf49 と同じ）。werift の client に証明書がある場合だけの判断で、WebRTC（双方が ECDSA / RSA の sha256 を列挙）では起きない。影響しうるのはクライアント認証を任意にしつつ限られた種類を列挙する WebRTC 以外の server だけで、changelog / README に記載済み。

37. **レビューでの決定: dual-stack の cookie 経路と独自採番 server、空の Certificate の alert と理由、証明書のない client、テスト参照の正確さ**
   - **dual-stack client が独自採番 server の遅れた HVR に従わない**（develop でも接続しない、追加要件 33 の残り）: dual-stack の cookie 付き ClientHello は message_seq 0 で、CH-A の再送は CH-A のレコード番号（0）を繰り返すため、cookie 付き ClientHello はレコード番号 1 から始まっていた。HVR を echo せず 0, 1, 2, … と独自に採番する server（この変更前の werift など）が CH-A の再送に返した遅れた HVR（番号 1、別の cookie）は「現在の ClientHello の echo」と判定され、番号が衝突しなくても末尾の `hvrMessageSeq < clientHello.messageSeq` が `0 < 0` で偽になり、どちらも再チャレンジとして従っていた（RTT が CH-A の再送間隔を超える経路で、server が確定していない cookie で送り直し、EMS なしは `decrypt_error`、EMS ありは無言で停止）。対応: (1) `isStaleHelloVerifyRequest` の独自採番側の判定で、message_seq 0 の HVR は（cookie が新しくても）古い応答とみなす（message_seq 0 の ClientHello への再チャレンジは、最初の ClientHello への応答と区別できない。既知の制約「独自採番 server の message_seq 0 の再チャレンジには従わない」と同じ扱い）。(2) dual-stack の 1.2 cookie 経路の epoch 0 のレコード番号を 65536（`DUAL_COOKIE_PATH_FIRST_RECORD_SEQUENCE`）から始め（RFC 6347 §4.1 上、番号は飛ばしてよい）、独自採番 server の HVR の番号が cookie 付き ClientHello の番号と衝突しないようにする。echo する server（werift、OpenSSL）の cookie 付き ClientHello への再チャレンジは従来どおり echo で判定して従う。回帰テスト: `self12_high_latency_hvr.test.ts`「connects ($path, extendedMasterSecret=$extendedMasterSecret)」の経路「RTT 1.2 s, a server that numbers its HelloVerifyRequests itself」（HVR のレコード番号を 0, 1, 2, … に書き換え、2 通目以降の cookie を変える。修正前は EMS なしが server のエラー、EMS ありが接続しないで失敗することを確認）、`self12_hvr_rechallenge.test.ts`「unit/flight3: on the dual-stack cookie path, an HVR with message_seq 0 and a number this client never sent is ignored」（追加要件 47 で property テスト `tests/pbt/helloVerifyRequest` に置き換え）。
   - **空の Certificate は verifier の有無にかかわらず `handshake_failure` と同じ理由**: `certificateRequest: true` と `verifyRemoteCertificate` を設定した server（`RTCPeerConnection` は常にこの設定）は、空の client Certificate を verifier に渡そうとして `bad_certificate`（`error.reason` は undefined、コールバックは呼ばれない）で終えていた。README の記述（verifier なしでも `handshake_failure`、`error.reason` が失敗した検証を示す）に実装を合わせ、Certificate の受信時に空なら verifier より先に `handshake_failure`（理由 `CLIENT_SENT_NO_CERTIFICATE`、Flight6 の検証と共通）で終える。同種の兄弟ケースも揃えた: client が受けた空の server Certificate も verifier の有無にかかわらず `handshake_failure`（理由 `SERVER_SENT_NO_CERTIFICATE`）、certificateRequest の server に Certificate なしの client flight が届いた場合も verifier ありで `bad_certificate` にせず verifier なしと同じ判定（`handshake_failure`）、verifier ありで certificateRequest なしの server（証明書が届かない設定）の `bad_certificate` には理由の Error を付ける。回帰テスト: `self12_peer_auth_signature.test.ts`「a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)」「an empty server Certificate fails with handshake_failure, with and without a verifier (verifier: %s)」「certificateRequest with a verifier fails a client flight without a Certificate like without one (handshake_failure)」。
   - **証明書のない client は空の Certificate を送る**（追加要件 36 の設計判断で未決だった範囲）: `cert` / `key` のない DTLS 1.2 client は CertificateRequest を受けると「証明書の種類が許可されていない」の `insufficient_security` で終えていた。RFC 5246 §7.4.6 のとおり空の Certificate を送り CertificateVerify を送らず、受け入れるかは server に任せる（werift の server は上記の `handshake_failure`。DTLS 1.3 の client が証明書なしで空の Certificate を送るのと同じ）。証明書がある client で CertificateRequest に合わない場合の `insufficient_security`（追加要件 36）は変えない。回帰テストは上記の 1 件目（client が空の Certificate を送り CertificateVerify を送らないことを送信レコードで確認）。
   - **テスト参照と JSDoc の正確さ**: 存在しないテスト名を引用していたコメント（`signature12.ts`、`flight6.ts`、`record/builder.ts`、ほかに `socket.ts` の `renegotiation()`、`flight5.ts` の insufficient_security）を実際のタイトル（`test.each` の書式を含む）に直し、`packages/dtls/src` のすべての「`*.test.ts` "タイトル"」参照がテストファイルのタイトルと完全一致することをスクリプトで確認した。`Flight3.exec` の `hvrMessageSeq` の JSDoc を実装に合わせた（省略時もレコード番号と cookie で判定し、使用中の cookie の HVR は捨てる）。

38. **レビューでの決定: `HandshakeVerificationError` の TSDoc の位置、再チャレンジで message_seq を据え置く理由の明記**
   - 追加要件 37 で `CLIENT_SENT_NO_CERTIFICATE` / `SERVER_SENT_NO_CERTIFICATE` を `HandshakeVerificationError` の TSDoc とクラスの間に入れたため、クラスに説明が付かず、冒頭の TSDoc がどの宣言にも付かなくなっていた（動作への影響なし）。定数とその TSDoc をクラスの前に独立して置き、クラスの TSDoc をクラスの直前に戻し、`alert` フィールドにも説明を付けた。同種の確認として、このチケットで変更した `packages/*/src` のファイルで TSDoc が別の TSDoc の直後に続く箇所（宣言に付かないブロック）をスクリプトで探し、該当はファイル冒頭の説明として意図した `alert.ts` だけ（このチケットの変更外）であることを確認した。
   - README の HVR の節に、再チャレンジの ClientHello を RFC 6347 §4.2.2 の +1 でなく同じ message_seq で送る理由（OpenSSL `DTLSv1_listen()` は状態を持たず cookie の検証後に常に message_seq 1 で再開し、message_seq 2 の ClientHello には応答しない、受け取った ClientHello の message_seq から続ける server（werift）も同じ値を受け入れる）を明記し、+1 に戻す退行を防ぐ。根拠のテストは `self12_openssl_record_recovery.test.ts`「an OpenSSL DTLSv1_listen re-challenge (message_seq 0, the same deterministic cookie) is followed at once」。HVR 後も peer ごとの状態を持ち message_seq の増加を期待する server が実在するかは未確認（既知の不確実性）。

39. **レビューでの決定: フライト全体の record をまとめて datagram に詰める、待機中の 1.3 エンジンとの epoch 0 採番共有を guide に明記**
   - **CCS だけの欠落による再送 1 ラウンドの遅延**（develop からの退行として対応）: `Flight.send` は record をメッセージごとに `packDatagrams` へ渡しており、ChangeCipherSpec（14 byte）と Finished は必ず別の datagram だった。このチケットで受信側が CCS が届くまで Finished を保留するようにしたため（追加要件 10）、CCS の datagram だけが失われると再送 1 ラウンド（約 500 ms）遅れるようになっていた（レビューの実測: 10% 損失の平均 604 ms、develop 504 ms）。フライト全体の record をまとめて詰め、さらに CCS は直後の record（Finished）と両方が収まる限り同じ datagram に入れる（`keepChangeCipherSpecWithNext`。貪欲な詰め方だと mtu の境目で CCS だけが前の datagram の末尾に残るため）。README・changelog・`Options.mtu` の JSDoc の「records are packed into datagrams」を実際の挙動（フライト単位、CCS と Finished は同じ datagram）に合わせた。回帰テスト: `tests/flight/datagramPacking.test.ts`「the ChangeCipherSpec and the Finished of a flight are sent in one datagram (%s)」（追加要件 47 で property テスト `tests/pbt/recordPacking` に置き換え）（client / server、既定と 80〜423 の mtu。境目の処理を外すと mtu 80 で失敗することを確認）、「a lost datagram of the final flights costs no more than the flight it carried: the CCS is never lost alone」。
   - 既存テストのうち、CCS と Finished を別々に保留・順序入れ替え・欠落させるもの、datagram の先頭 record で振り分けるもの（14 件）は、各 record を別の datagram で送る相手（この変更前の werift など、CCS と Finished を分けて送る実装）を模す共通ユーティリティ `sendEachRecordAlone`（`tests/utils.ts`）を使うようにした。受信側の保留・再組立ての検証対象は変わらない。
   - **`engine/v1_3/AGENTS.md` と dual-stack の epoch 0 採番共有**（軽微、追加要件 13 の設計を guide に反映）: guide の「1.3 の可変状態を 1.2 と共有しない」に、待機中のエンジンの `recordSeqEpoch0` だけは `DtlsClient.shareEpoch0RecordSequence` が 1.2 context の epoch 0 カウンターに差し替えるという例外を明記し、`recordSeqEpoch0` はインクリメントだけにする規則を加えた。共有中に小さい値（0 へのリセットなど）を代入すると黙って無視されず例外になるようにした（`connection-base.ts` のフィールドにも TSDoc）。回帰テスト: `self12_peer_auth_boundaries.test.ts`「a parked DTLS 1.3 engine draws epoch-0 record numbers from the shared counter and cannot move it back」。
   - **対象外（既知の問題として記録）**: 独自採番 server が cookie を変えて message_seq 0 で再チャレンジする場合に従わない件は、README に記載済みの既知の制約（遅延経路の古い HVR と区別できない）のまま。持続的な損失で約 4.5 秒後に `handshake_failure` で打ち切る件（`waitForReady` の待ち時間が再送スケジュールと連動しない）は develop も同じ時点で（alert なしで）失敗する既存の問題で、別チケットで扱う。

40. **レビューでの決定: DTLS 1.2 の epoch 0 の record sequence number を 0 から始める**
   - `DtlsContext.lastWriteSequence()` は未使用の epoch 0 を 0（epoch 1 以降は -1）と返していたため、`nextRecordSequenceNumber()` が epoch 0 の最初のレコード（ClientHello）に 1 を割り当て、RFC 6347 §4.1（各 epoch の番号は 0 から）に反していた（develop も `++recordSequenceNumber` で同じ。既存の `sequenceNumber.test.ts` は epoch 1 だけを検査していた）。未使用の epoch はすべて -1 とし、epoch 0 も 0 から採番する。HVR の echo、cookie 後の server の採番、dual-stack の 65536 からの続番は `continueRecordSequenceFrom` / echo の経路でそのまま動く。
   - 同種の確認として、dtls / sctp / srtp の送信側の番号・message_seq の前置インクリメントと 1 始まりの初期値を検索し、該当はない（DTLS 1.3 の ClientHello の message_seq は 0 から、HRR 後の 2 通目が 1 で正しい）。
   - 回帰テスト: `tests/record/sequenceNumber.test.ts`「every write epoch, epoch 0 included, numbers its records from 0」（追加要件 47 で property テスト `tests/pbt/recordSequence` に置き換え）（context 単体で epoch 0 / 1 が独立に 0 から増える）、「the first ClientHello of a handshake is record 0 of epoch 0, and the cookie ClientHello continues from 65536 without gaps」（接続で client の最初の ClientHello が 0 番、server の HVR が 0 を echo。追加要件 43 で cookie 付き ClientHello 以降は 65536 から欠番なしに変更）。epoch 0 が 1 から始まることを前提にしていた `self12_hvr_rechallenge.test.ts` の 2 件（cookie 前の HVR 後の次の番号、独自採番 server の番号の例）を 0 始まりに合わせて直した（判定の内容は変えない）。

41. **レビューでの決定: 接続済みの DTLS 1.2 client が Flight5 を作り直さない（待機後のガードに接続済みを含める）**
   - develop から存在する不具合（このチケットで頻度は下がったが RSA では残っていた）: ServerHelloDone のハンドラーは `waitForReady` で server flight の残りを待つ。Flight4 が複数 datagram（RSA 2048 など）でその一部が失われると、待機中に再送 Flight4 の別のハンドラーが Flight5 を送って接続を完了し、先のハンドラーが目覚めたときのガードが `this.connected` を見ず、`Flight5.exec()` も `flight === 5` でしか抜けないため、flight 7 → 5 に戻って ClientKeyExchange / Finished を作り直していた（EMS ありでは接続後にアプリケーションデータが双方向とも届かない）。同じ形の兄弟として、ServerHello を待つ Certificate / ServerKeyExchange のハンドラーも接続後に目覚めて transcript に積み、Certificate は `verifyRemoteCertificate` を 2 回目に呼んでいた。
   - 対応（不変条件「待機を挟んだハンドラーは、待機中にハンドシェイクが完了していれば何もしない」「フライトは後のフライトに進んだ後で作り直さない」）: client の Certificate / ServerKeyExchange・CertificateRequest / ServerHelloDone のすべての await 後のガードに `this.connected` と `handshakeStopped` を含めた。`Flight5.exec()`・`Flight6.exec()`・`Flight4.exec()` は `dtls.flight` が自分より大きい（後のフライト、または close の 99）とき何もしない（Flight3 は既に `> 3` で抜ける）。server 側の待機（ClientKeyExchange の鍵待ち、Finished の client flight 待ち）は既に待機後に `this.connected` を見ており、Flight6 の `transmit` は再送タイマーを持たず await 中に他の datagram が割り込まないことを確認した。
   - 回帰テスト: `self12_stale_waiter_after_connect.test.ts`（RSA の fixture、EMS あり／なし、client・server とも verifier あり、server は certificateRequest。Flight4 の一部だけを渡してハンドラーを 200 ms の待機に入れ、その間に再送 Flight4 全体で接続を完了させ、待機が明けた後に client が flight 7 のまま、各側 1 回だけ接続・検証、エラーなし、アプリケーションデータが双方向に届く）の 3 件「ServerHelloDone waiting for a lost Certificate / ServerKeyExchange」「Certificate waiting for a lost ServerHello」「ServerKeyExchange waiting for a lost ServerHello」。3 件とも修正前の HEAD（`c24859041`）で flight 5 になり失敗することを確認した。
   - レビューと同じ条件の乱択確認（メモリ内 transport、接続後 1.5 秒で client の flight が 7 でない、またはデータが届かない件数）: RSA・損失 5% は修正前 9/200 → 修正後 0/200、RSA・損失 12%＋複製 15%＋30 ms 以内の順序入れ替えは 24/240 → 0/240、ECDSA＋certificateRequest はどちらも 0。
   - **対象外（既知の問題、develop と同じ）**: 持続的な損失で約 4.5 秒後に `handshake_failure` で打ち切る件（追加要件 39）、server が ClientHello にない `extended_master_secret` / `renegotiation_info` を ServerHello に入れる件、DTLS 1.2 の受信側に anti-replay window がない件は別チケットで扱う。

42. **レビュー対応の進め方（打開策）: 不変条件ごとの修正、再レビュー前の自己計測、develop と同じ既存問題の切り分け**
   - **背景（承認に至らない理由の分析）**: 直近の非承認理由は毎回新しく（CCS だけの欠落による遅延 → epoch 0 の番号 → 承認 → 接続後の Flight5 の作り直し）、前回の修正は次のレビューで解消済みと確認されている。非承認の多くは develop から存在する不具合で（追加要件 41 の Flight5 の件は develop で 47/200）、このチケットが書き換えた箇所にあり修正が小さいため対象になった。レビュアーによって判定方法が異なり（コードと RFC の照合で判定するものと、損失・複製・順序入れ替え × RSA / ECDSA の確率的な計測を develop と比べて判定するもの）、こちらが計測していなかったため、後者の指摘はレビューで初めて見つかっていた。追加要件 41 の根本原因は、await 後のガードが close / ICE 世代 / renegotiation は見ていたが「待機中に別のハンドラーが接続を完了した」場合を見ていなかったこと。
   - **方針 1（不変条件ごとに直す）**: 個別の指摘箇所だけでなく、同じ不変条件に反する箇所を client / server の両ロールで洗い出して直す。対象は (a) await 後のガード（待機中に接続が完了していれば何もしない）、(b) `exec()` の再入（後のフライトに進んだ後で作り直さない）、(c) 保留していたものの解放経路。追加要件 41 の対応の後に改めて確認した結果: server の待機（ClientKeyExchange の鍵待ち、Finished の client flight 待ち、Flight6 待ち）はすべて待機後に `this.connected` を見る。重複 ClientHello への Flight4 再送は `Flight4.exec()` が flight 4 を過ぎていれば何もしない。CCS 前に保留した Finished の解放は Finished ハンドラーを通り、接続済みなら何もしない。保留したアプリケーションデータの解放（`flushLegacy12EarlyAppData`）は記録ごとに `connected` / `ended` / 世代を確認する。新たな違反はなかった。
   - **方針 2（再レビュー前に同じ計測を回す）**: メモリ内 transport で、損失 5%、損失 12%＋複製 15%＋30 ms 以内の順序入れ替えの 2 条件 × RSA / ECDSA × EMS あり / なし（両側 verifier あり、server は certificateRequest）を各 100 回、接続から 1.5 秒後に client の flight が 7 でない・双方向のアプリケーションデータが届かない・接続しない件数で数える。HEAD（`31627504c`）はすべての組み合わせで 0/100（未接続も 0）。同じ計測を修正前（`c24859041`、一時 worktree）で RSA について回すと 7/100、10/100（EMS なし）、6/100、6/100（EMS あり）で、計測が不具合を検出できることを確認した。計測用のテストファイルと一時 worktree は削除した（コミットしない）。
   - **方針 3（既存問題の切り分け）**: develop と同じ挙動の既存問題（持続的な損失で約 4.5 秒後に `handshake_failure` で打ち切る件、ServerHello に ClientHello にない `extended_master_secret` / `renegotiation_info` が入る件、DTLS 1.2 の受信側に anti-replay window がない件）は追加要件 41 のとおり別チケットで扱い、指摘された場合も develop と同じ挙動であることを根拠に別チケットへ回す。
   - **再レビュー前の検証**: 今回の変更は `RTCPeerConnection` が使う DTLS 1.2 の経路そのものなので、`npm run e2e`（Chrome、27 + 3 ファイル成功）と `cd e2e && npm run firefox:ci`（68 成功 / 0 失敗 / 9 スキップ）を `31627504c` で実行し、通過を確認した。以後の指摘でも、決定的な再現テスト → 両ロールの同種箇所の洗い出し → 修正前の一時 worktree との計測比較 → 件数のチケットへの記録、の順で対応する。

43. **レビューでの決定: DTLS 1.2 専用の client でも cookie 付き ClientHello のレコード番号を 65536 から始める（旧 werift server との往復 500 ms 超の経路の退行）**
   - **このブランチ内の退行**: 追加要件 40 で client の epoch 0 を 0 始まりにしたため、HelloVerifyRequest を echo せず 1, 2, … と採番する旧 werift server に対して、最初の ClientHello（0, 1 番、往復 500 ms 超で再送）への 2 通目の遅れた HVR（2 番、発行秒が変わると別の cookie）が、cookie 付き ClientHello の先頭番号（2 番）と常に一致し、`isStaleHelloVerifyRequest` の echo 判定で「現在の ClientHello への再チャレンジ」とされ、server が確定していない cookie で ClientHello を出し直していた（EMS なしは `decrypt_error`、EMS ありは停止）。`c847c966c` までは 1 始まりで cookie 付きが 3 番だったため偶然避けられていた。既存テストの独自採番 server の模擬は dual-stack 経路だけで、0 から採番していたため検出できなかった。
   - **対応**: dual-stack 経路の 65536 開始（追加要件 37）を共通の定数 `COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE`（`context/dtls.ts`）にし、DTLS 1.2 専用の client の Flight3 も cookie 付き ClientHello を 65536 から送る（RFC 6347 §4.1 で番号の飛びは許される。再チャレンジはそのまま続番）。独自採番 server の HVR は最初の ClientHello の写しの番号と重なれば「古い写しへの応答」として、重ならなければ message_seq / cookie の規則で、いずれも古い応答として無視される。echo する server（werift、OpenSSL）の再チャレンジは cookie 付き ClientHello の番号の echo で従来どおり判定する。`isStaleHelloVerifyRequest` の JSDoc、README（「偶然衝突した場合」の記述を、旧 werift の番号は最初の ClientHello の写しの番号と常に重なり、cookie 付き ClientHello は 65536 から始まるので重ならない、に変更）、changelog を合わせた。
   - **回帰テスト**: `self12_high_latency_hvr.test.ts`「connects (server numbers from $firstNumber, extendedMasterSecret=$extendedMasterSecret)」（DTLS 1.2 専用の両側、往復 1.2 s、HVR を 0 または 1 から独自に採番し 2 通目以降の cookie を変える server。修正前は 1 始まりの 2 件が EMS なしで server のエラー、EMS ありで停止して失敗）。dual-stack の模擬も 0 始まりと 1 始まりの両方を検査する（採番の起点を変える変更で同じ退行を検出できるように）。`tests/record/sequenceNumber.test.ts` の接続テストを「最初の ClientHello は 0 番、cookie 付き ClientHello 以降は 65536 から欠番なし」に変えた。
   - **実際の旧 werift server との確認**（追加要件 42 の方針 2。一時 worktree の develop の `DtlsServer` を import、メモリ内 transport、片道 600 ms、開始を 137 ms ずつずらした 8 回で両側がエラーなく接続した回数）: 修正後の DTLS 1.2 専用 client × develop server は EMS なし 8/8・あり 8/8、修正の 1 行を外すと 4/8・4/8（レビューの実測と一致）、dual-stack client × develop server は 8/8・8/8。計測用ファイルと一時 worktree は削除した。
   - **同種の確認**: テストの模擬で採番の起点を仮定している箇所（独自採番 server の模擬）を 0 / 1 の両方にした。サーバー側は受け取った ClientHello の番号を echo し、cookie 後はその番号の上から続けるため、旧 werift client（1 始まり）にも新しい client（0 始まり・65536 からの cookie ClientHello）にも同じ扱いになる。

44. **changelog の分類: DTLS 1.2 のピア認証は Bug Fixes、`RTCPeerConnection` 経由でも壊れるものだけを Breaking changes に置く**（ユーザーの指示）
   - 「DTLS 1.2 peer authentication」の項目は Breaking changes から 🐛 Bug Fixes の先頭に移し、見出しを「DTLS 1.2 peers are authenticated（security fix）」にした。本文（検証内容、alert、保留、旧 werift との非互換の説明、`werift-dtls` の `Options` 検証など）は変えていない。追加要件 22・33 などで「Breaking changes に明記」とした旧 werift との非互換の説明は、この Bug Fixes の項目の中に残る。
   - Breaking changes には、`RTCPeerConnection` を使う利用者が、仕様に従う相手でも影響を受けるものだけを置く。`RTCPeerConnection` は常に extended master secret・`certificateRequest: true`・SDP fingerprint の verifier を使い、ブラウザは空でない client Certificate と CertificateVerify を送るため、ピア認証の各検査、空の client Certificate の拒否、要求していない Certificate の拒否、EMS なしの旧 werift との非互換、`werift-dtls` の `Options` の 1.2 専用 socket での検証は、`RTCPeerConnection` 経由では仕様に従う相手を壊さない（`werift-dtls` を直接使う場合の変化として Bug Fixes の項目に記載）。該当したのは、RSA 鍵が 8192 bit を超える証明書の相手を `unsupported_certificate` で拒否する変更（DTLS 1.2 / 1.3 とも。`RTCPeerConnection` でもその相手とは接続しない）だけで、これを Breaking changes の単独の項目にし、「pion/dtls v3.1.13 / v3.1.14」の Bug Fixes 項目からは参照にした。
   - レビュー解説ドキュメントの「changelog では Breaking change」の記述も合わせた。
   - **（追加要件 48 で変更）** 8192 bit 超の RSA 鍵の拒否も Breaking changes から外し、Unreleased に Breaking changes の節はなくなった。

45. **外部の脆弱性報告の識別子と報告管理の手続きをリポジトリ内に書かない**（ユーザーの指示）
   - pion/dtls の修正との照合（追加要件 28）で書いていた外部の脆弱性報告の識別子を、チケット・ソースのコメント（`MAX_PEER_RSA_KEY_BITS`）・テストのコメント・生成ドキュメントから削除し、照合は pion/dtls のコミット（例: `fa6e8d3`）とリリースノートで示す。報告管理の手続き（公開・状態変更）に触れていた記述も一般的な表現（「脆弱性報告」「公開時の重大度評価」）に置き換えた。以後、コミット・コメント・文書にこれらの識別子を加えない。

46. **このチケットで追加したコードコメントをテストとリンクに置き換えて減らす**（ユーザーの指示）
   - 対象は `git diff 948a001b2`（develop の取り込み先）で追加・変更されたコメント（`//`、`/* */`、TSDoc）で、`packages/dtls/src`、`packages/dtls/tests/utils.ts` / `fixture.ts`、webrtc の関連ファイル。挙動の説明は、その挙動を題名で述べるテストへの `// Test:` / `@see` リンク（題名は文字列のまま一致）に置き換え、残すのは 1 行の要約、`@internal` / `@throws` / `@param`、RFC の節、仕様からの逸脱と既知の制約、テストで示せない短い理由だけにした。関数名を言い換えるだけのコメントは削除した。追加したコメント行は約 1,020 行から約 400 行になった（develop から移動しただけのコメントは対象外）。
   - 対応するテストがなかった主張にはテストを追加し、それぞれ実装を一時的に壊して失敗することを確認した: `tests/context/dtls.test.ts`「continueRecordSequenceFrom never moves the numbering of an epoch back」（追加要件 47 で property テスト `tests/pbt/recordSequence` に置き換え）「receivedRange tells whether the received messages of a flight form a contiguous message_seq range」、`tests/e2e/self12_client_late_hvr.test.ts`「a HelloVerifyRequest that arrives after the ServerHello is ignored, even when it echoes the cookie ClientHello」、`tests/e2e/self12_client_server_flight_gap.test.ts`「a ServerKeyExchange gap that retransmissions never fill → client handshake_failure alert」、`tests/e2e/self12_server_flight_reentry.test.ts`「Flight4.exec on a server that reached Flight6 sends nothing and keeps its random」「Flight6.exec after the flights were aborted (flight 99) sends nothing」、`tests/e2e/self12_socket_change_cipher_spec.test.ts`「only a well-formed epoch-0 ChangeCipherSpec received after this side's flight starts the peer's epoch 1」、`tests/e2e/self12_socket_verify_remote_certificate.test.ts`「a server with a verifier but without certificateRequest fails with bad_certificate and a reason, without calling the verifier」、`tests/cipher/signature12.test.ts`「serverEcdhParamsBytes returns the received ServerECDHParams bytes and rejects a truncated or non-named-curve body」、`tests/record/builder.test.ts` の 3 件（2^14 の上限、ClientHello / HelloVerifyRequest を分割しない、datagram への詰め方）。`tests/flight/retransmission.test.ts` はリンクできるよう題名を `test.each` の文字列にした。
   - `packages/dtls/src` のすべてのテスト参照がテストの題名と一致すること（スクリプト）、webrtc の `sourceTestLinks.test.ts`、生成ドキュメントの再生成を確認した。

47. **受け入れテストの実装と、このチケットで追加したテストの property テスト化**（ユーザーの指示）
   - **受け入れテスト**: `packages/dtls/tests/e2e/acceptance.test.ts`（§7 に構成・検出力・判断を記録）。
   - **property テスト**（`packages/pbt/README.md` の規約。`packages/dtls/tests/pbt/<name>/`、`tests/pbt/suites.ts` に登録し `npm run pbt:deep` で深い探索。`package.json` に `pbt:deep`、`packages/dtls/AGENTS.md` の Commands / Validation に追記）:

     | suite | 主張 | CI の既定 | 置き換えた例示テスト |
     |---|---|---|---|
     | `recordPacking` | 乱択の mtu とフライトで、datagram は mtu 以内（単独の ClientHello / HelloVerifyRequest を除く）、ClientHello / HelloVerifyRequest は分割しない、平文は 2^14 以下、順序と message_seq での再組立てが元どおり、CCS は収まる限り直後の Finished と同じ datagram、番号は epoch ごとに 0 から連番 | 200 seeds（約 1 秒） | `record/builder.test.ts` の 3 件、`datagramPacking.test.ts` の mtu 走査 |
     | `recordSequence` | `DtlsContext` への乱択の操作でモデルと一致: 各 epoch は 0 から、epoch ごとに単調増加、後戻りしない、2^48 − 1 を超えると例外、epoch は独立 | 200 seeds × 60 steps | `sequenceNumber.test.ts` の単体 1 件、`context/dtls.test.ts` の採番 2 件 |
     | `helloVerifyRequest` | 実際の `Flight3` に、1.2 専用 / dual-stack、ClientHello の写しの数、echo する / 独自採番（0〜2 から）/ 番号不明の server、遅れた応答・複製・再チャレンジを乱択で与え、古い応答は何も変えない、現在の cookie ClientHello への再チャレンジには 1 回だけ従う、message_seq は進まず cookie ClientHello は 65536 以上 | 100 seeds × 12 steps | `self12_hvr_rechallenge.test.ts` の unit/flight3 の 4 件 |
     | `handshake` | 乱択の証明書（RSA / ECDSA）・EMS・`certificateRequest`・1.2 専用 / dual-stack の client と、最初の 2 秒の損失・複製・順序入れ替え・遅延（約 3 分の 1 の seed で server の Flight4 の最初の datagram を初回だけ落とす）で、両側がエラーなく 1 回ずつ接続し、verifier は各側 1 回、client は接続 1.5 秒後も flight 7、データは各方向 1 回ずつ順に届く | 8 seeds（実時間、package の retry あり） | なし（決定的な回帰テストは残す） |
     | `tamper` | 乱択の構成で、鍵の不一致、ServerKeyExchange・CertificateVerify・ServerHello の random / session_id・server Certificate の 1 バイト、送信側の verify_data の改ざんは、どちらの側も接続させず（server の Finished の改ざんだけは server が接続後に client の alert で終わる）、データを届けず、エラーは各側高々 1 件の認証失敗の fatal alert。暗号化された Finished のレコードを 1 回だけ壊した場合は、正規の再送で接続する（対照） | 16 seeds（実時間） | なし |

   - **検出力**（`src` を 1 か所ずつ壊し、スクリプトで戻す）: `recordPacking`（2^14 の上限を外す 9/200、CCS と Finished の結合を外す 24/200、ClientHello を分割 19/200、`packDatagrams` が大きさを見ない 125/200）、`recordSequence`（全 epoch で 1 つのカウンター 130/200、後戻り 197/200、epoch 0 を 1 から 180/200、枯渇の検査を外す 195/200）、`helloVerifyRequest`（6 種類の変異で 17〜74/100、cookie 使用中の規則は場合を追加して検出）、`tamper`（SKE / CV / Finished の検証を外すと既定の 16 seeds でそれぞれ 4 / 2 / 5 件失敗）、`handshake`（追加要件 41 の待機後の `connected` ガードと `Flight5.exec` の後戻り防止を外すと 60 seeds 中 6 件失敗。Flight4 の最初の datagram を落とす場合を加える前は 1 件で、生成を強めた）。
   - 例示テストは、property が主張をすべて含むものだけ削除し、`src` のリンクを property の describe 名に付け替えた。特定の歴史的な取り違えを固定する決定的な回帰テスト（待機中のハンドラー、遅延の大きい経路、OpenSSL との相互接続、衝突時のトレードオフなど）は、乱択ではまれにしか起きないため残した。
   - **途中で見つかった問題**: 前回の作業の終了時に、property テスト作成中の変異（`verifyCertificateVerify12` の先頭の `return;`）が戻されないまま `0f540ca24` に含まれていた（CertificateVerify の署名を検証しない状態）。`tamper` property と受け入れテスト P0-2 がこれを検出したため削除し、`src` の差分がコメントのリンクだけであることを確認した。

48. **changelog: 8192 bit 超の RSA 鍵の拒否も Breaking changes にしない**（ユーザーの指示）
   - 実際の影響が小さい（WebRTC の証明書は ECDSA P-256 か 2048 bit 程度の RSA が一般的で、8192 bit を超える鍵は Go crypto/tls・pion/dtls も拒否する）ため、Breaking changes の項目「A peer certificate with an RSA key over 8192 bits is refused」を削除し、🐛 Bug Fixes の「DTLS 1.2 peer certificate checks as in pion/dtls v3.1.13 / v3.1.14」の項目の中で、その相手とは `RTCPeerConnection` でも接続しないことを書いた。Unreleased に Breaking changes の節はなくなった。レビュー解説ドキュメントの記述も合わせた。

49. **`packages/` のモンキーパッチを禁止し、既存の違反を正式な差し込み口に直す**（ユーザーの指示）
   - **ルール**: 直下の `AGENTS.md` の Don't に追加した。`packages/*/src` のコードは、自分のモジュールの外で定義されたクラスのインスタンス・prototype・export されたオブジェクトのプロパティ／メソッドを、手段を問わず（`Object.defineProperty(ies)`、`Object.assign`、`Object.setPrototypeOf`、`obj.method = …`、prototype の書き換え）再定義・差し替えしない。変える側に型で見える差し込み口（コンストラクタのオプション、注入する関数・インターフェース、`@internal` のメソッド）を用意する。例外は DOM / Web API の Event の意味論と `packages/webrtc/src/polyfill/*` が導入するグローバルだけで、宣言箇所に理由をコメントする。テストは対象外（本番の差し込み口があればそれを使う）。
   - **違反と修正**（`grep` と新しい静的チェックで `packages/*/src` 全体を確認。HEAD では次の 6 か所を検出）:

     | 箇所 | 違反 | 修正 |
     |---|---|---|
     | `dtls/src/client.ts` `shareEpoch0RecordSequence` | `Object.defineProperty(engine, "recordSeqEpoch0", { get, set })` で 1.3 エンジンの番号を差し替え | エンジンに `@internal` の `Epoch0RecordSequence`（`engine/v1_3/epoch0-record-sequence.ts`、`#source` を持つ値オブジェクト、`extends` なし）と発行元のインターフェース `{ next(); peekNext() }` を置き、既定は内部カウンタ。`this: Dtls13Host` の関数 `nextEpoch0RecordSequence` / `useEpoch0RecordSequence`（`flight-tx.ts`、`host.ts` の `Dtls13HostMethods` に追加）で使い、8 か所の `recordSeqEpoch0++` を置き換えた。`recordSeqEpoch0` フィールドはなくし、`use()` は使用済みの番号より小さい発行元を例外で拒否する（番号が戻らない）。client は cookie 経路へ進むときだけ 1.2 の `DtlsContext` を使う発行元に切り替える（`clientHelloRecordSequences` への登録と `COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE` との max はそのまま） |
     | `ice/src/stun/transaction.ts` | `Object.defineProperty(request, "bytes", …)` で再送のバイト列を固定し、終了時に `delete` で戻す | `Message`（`ice-server/src/stun/message.ts`）に `@internal` の `fixBytes(bytes?)` / `releaseBytes()` を追加。Transaction は生成時に `fixBytes()`、終了時に `releaseBytes()`（TURN の 401 / 438 の再試行で同じ Message を署名し直す） |
     | `ice/src/ice.ts`（Binding Response の再送） | `Object.defineProperty(replay, "bytes", …)` | `new Message(…).fixBytes(cachedBytes)`。`sendStun` の呼び出し元とテストの `Protocol` 実装はすべて `Message` を受け取り属性を読むため、`Buffer` を受け取る形にはしなかった |
     | `webrtc/src/nonstandard/navigator.ts` | `track.stop` を保存して差し替え（ソースの停止） | `MediaStreamTrack` に `@internal` の `onStopping`（`Event<[]>`、`stop()` が ended にする前に 1 回呼ぶ）を追加し、購読する |
     | `webrtc/src/polyfill/mediaDevices.ts` | 同上（polyfill だがグローバルの導入ではない） | 同上 |

     守った挙動: 1.2 と 1.3 が epoch 0 で同じ番号を出さない、待機中の 1.3 エンジンの CH-A の再送は CH-A の番号を保つ、再送は同じバイト列で MESSAGE-INTEGRITY / FINGERPRINT を再計算しない、TURN の認証の再試行は署名し直す。
   - **例外として残した箇所**（各宣言に `Allowed monkey-patch (root AGENTS.md): …` のコメント）: `webrtc/src/helper.ts`（イベント風の引数の `type`）、`dataChannel.ts`（自身で dispatch するイベントの target / currentTarget）、`media/domEventTarget.ts`（passive listener の `preventDefault` を隠して戻す、`delete` を含む）、`peerConnection.ts`（dispatch の target / currentTarget / eventPhase / `isTrusted` / `stopImmediatePropagation`）、`polyfill/install.ts`（グローバルの導入と復元）、`polyfill/browserIdentity.ts`（グローバルの navigator の userAgent）。違反でないと判断したもの: コンストラクタの `Object.assign(this, props)`、自分で作ったオブジェクト（`common/src/log.ts` の logger 関数、候補のコピー）やデータの表への代入、Error サブクラスの `setPrototypeOf(this, new.target.prototype)`、型で宣言されたコールバック用フィールド（`transport.onData` など）への代入。
   - **再発防止**: `packages/webrtc/tests/monkeyPatch.test.ts`（`moduleState.test.ts` と同じ方式で `packages/*/src` を走査。検出するのは、自分で作っていない対象への `defineProperty(ies)` / `setPrototypeOf`、クラスや prototype への `Object.assign`、`.prototype.x =`、元のメソッドを保存して呼ぶ差し替え、`delete (x as …).p`。許可リストは上の例外だけで、許可の実在も確認する。検出器が代表的な書き方を拾うことも確認する）。HEAD に対して実行すると上の 5 件の違反（`client.ts`、`transaction.ts`、`ice.ts`、`navigator.ts`、`mediaDevices.ts`）をすべて検出した。
   - **テスト**: `self12_peer_auth_boundaries.test.ts`「a parked DTLS 1.3 engine draws epoch-0 record numbers from the shared counter and cannot move it back」を新しい API（`nextEpoch0RecordSequence` が共有カウンターの番号を使い、番号を 0 に戻す発行元への切り替えは例外で、番号は進み続ける）に書き換えた（`use()` の検査を外す・共有の発行元を渡さない、の両方で失敗することを確認）。「dual-stack client [1.3, 1.2] with mtu=60 …」と `self12_high_latency_hvr.test.ts` は変更なしで通る。追加: `ice-server/tests/message-integrity.test.ts`「fixBytes keeps the bytes a message is sent with」、`webrtc/tests/nonstandard/navigator.test.ts`「stopping a track stops its source once and forgets it」、`polyfillCleanup.test.ts`「a track the application stops is no longer held for cleanup」（それぞれ購読を外すと失敗することを確認）。
   - **ドキュメント**: 直下の `AGENTS.md` の Don't に追加、`engine/v1_3/AGENTS.md` の Don't から共有の項目を例外の説明ごと削除し、Do に「epoch-0 の番号は注入された発行元から取る」を追加、`engine/v1_3/README.md` のファイル表に `epoch0-record-sequence.ts` を追加。`packages/dtls/AGENTS.md` / `packages/ice/AGENTS.md` に該当する記述はなかった。公開 API は変えていない（追加はすべて `@internal`。`Message.bytes` の型が変わらないよう固定値を `Buffer<ArrayBuffer>` にし、`npm run doc` の結果は変化なし）。振る舞いを変えない内部の整理なので changelog は変更しない。
   - **検証**（`ticket queue-command`）: `packages/dtls` の `npm run type && npm test`（144 files）、`packages/ice` の `npm run type && npm test`（93 files 成功、2 skipped）、`packages/ice-server` の型とテスト、直下の `npm run type`、`npm run test:small`（全パッケージ成功）、`npm run format`。途中で Transaction が終了時に固定を解かず TURN の再試行が失敗する退行（ice の TURN 系 24 files）を出したが、`releaseBytes()` を追加して解消した（HEAD の一時 worktree では同じテストが通ることを確認）。

50. **未実行だった検証と相互接続試験の実施結果**（ユーザーの指示。HEAD `d693687f8`、コードの変更なし）
   - `npm run ci`（import の整列、全型検査、`doc:check`、build、`test:small`、Chrome E2E）: 成功。`cd e2e && npm run firefox:ci`: 68 成功 / 0 失敗 / 9 skipped。
   - `npm run pbt:deep`: dtls（handshake / tamper 各 200 seeds、helloVerifyRequest / recordPacking / recordSequence 各 300 seeds）と ice（8 suite）で確定した失敗 0。1 回目の dtls の handshake で 1 shard（seeds 49〜60）が「テスト結果の外のエラーで vitest が exit 1」となり単独の再実行で成功（runner の判定は flaky）。同じ shard の単独実行 4 回、同時 6〜8 プロセスでの 1,000 seeds、runner と同じ reporter・shard 分割・同時実行数で全 dtls suite を再現する実行をこのコンテナとキューの実行環境で各 3 回（計 510 shard）、公式の `pbt:deep` をさらに 2 回行い、いずれも再現しなかった。エラー本文は runner が報告を消すため取得できていない（再発したら shard の報告を残して原因を調べる）。
   - **Pion との相互接続**（pion/webrtc v4.2.29、pion/dtls v3.1.16。Go の peer を `/tmp` に作り、stdio の JSON でシグナリングして DataChannel で双方向にやり取り）: 12/12 成功。Pion が offer / answer、Pion が DTLS client / server（werift が server / client）、Pion と werift の証明書がそれぞれ ECDSA / RSA の全組み合わせ。
   - **BoringSSL との DTLS 1.2 の相互接続と障害**（リポジトリの `dtls13_echo` を DTLS 1.2 に変えた版を `/tmp` でビルド。元のツールは DTLS 1.3 専用で、ブロッキングの BIO が BoringSSL の再送タイマーを動かさないため、受信タイムアウトと `DTLSv1_handle_timeout()` を加えた）: werift client / server × EMS あり / なし × server の certificateRequest あり / なし × 損失 20% / 複製 30% / 損失 15%＋複製 15%（werift 側の送信に seed 付きで適用）の 60 件ですべてのハンドシェイクが完了し、データが双方向に届いた（`TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256`、X25519）。werift の Flight6 が失われた場合に werift が接続直後に送ったアプリケーションデータが、Flight6 の再送を待つ BoringSSL に捨てられることがある（DTLS はアプリケーションデータを再送しない。接続 1.5 秒後に再送すると 60/60 で届く）。werift の不具合ではない。
   - **dual-stack client と werift の DTLS 1.2 server（RSA）**: 以前のレビューで「develop では invalid signatureHash で失敗」と報告されていた組み合わせは、HEAD で client / server の RSA / ECDSA × EMS あり / なしの 8 通りすべて接続した（追加要件 31 の署名ハッシュの一元化で解消したとみられる）。
   - 相互接続用の peer とスクリプトは `/tmp` に置いたもので、リポジトリには追加していない。

## 3. 技術的な実装アプローチ（調査結果）

### 3.1 既存コードの構造

- client 側の 1.2 受信: `client.ts` の `handleHandshakes`（msg_type ごとに `Flight5.handleHandshake` に委譲し、`server_hello_done_14` で `Flight5.exec()`、`finished_20` で即接続）。
- server 側の 1.2 受信: `server.ts` の `handleHandshakes`（11/15/16 は `Flight6.handleHandshake`、`finished_20` で必須メッセージ待ち → `verifyRemoteCertificate` → `Flight6.exec()` → 接続）。
- transcript: `DtlsContext.handshakeCache[flight]`（flight 番号でソートし、同じ flight の中は `message_seq` 順。重複は msg_type で排除）。送信は `Flight.createPacket()` が `isLocal = true` で、受信は各 flight の `handleHandshake` が積む。
- 署名生成: `CipherContext.generateKeySignature()`（SKE）、`CipherContext.signatureData()`（CV）はどちらも `createSign("sha256")`。検証側は `createVerify("sha256").update(data).verify(publicKey, signature)` で対になる。
- fingerprint 照合: `DtlsSocket.verifyRemoteCertificate()` → `options.verifyRemoteCertificate`（WebRTC は `packages/webrtc/src/transport/dtls.ts` の `verifyRemoteCertificateFingerprint`。オプションは `extendedMasterSecret: true`、server は `certificateRequest: true`）。
- 参考になる 1.3 実装: `src/engine/v1_3/flight/certificate.ts`（交渉済み scheme の許可リストを確認 → `verifyCertificateVerify` → 失敗で throw）と `src/cipher/tls13/signature.ts`（鍵種別・曲線の判定 `isSecp256r1Curve` / `schemesForKey`）。1.2 用の検証関数は鍵種別判定を共有しつつ、PKCS#1 v1.5 の RSA（1.3 は PSS のみ）と TLS 1.2 の署名対象を扱う別関数にする。

### 3.2 推奨する実装形

- `src/cipher/signature12.ts`（仮）を新設し、次を純関数で実装する（単体テストしやすく、ハンドシェイク状態を持たない）。
  - `verifyServerKeyExchangeSignature({ certDer, clientRandom, serverRandom, paramsBytes, hash, signature, signatureBytes, cipherSuite, offered })`
  - `verifyCertificateVerify12({ certDer, transcript, algorithm, signature, allowed })`
  - 鍵種別と suite の整合チェック（EC 鍵は P-256 だけ許可するかなど、現状サポート範囲に合わせる）
- `DtlsContext` に `transcriptBefore(predicate)` 系のヘルパーを追加し、CV / Finished / EMS の transcript を「flight 順 + message_seq で切り出す」1 か所の実装にする。
- `CipherContext` に `remoteVerifyData(handshakes)` を追加する。
- 検証失敗は専用のエラー（例: 既存の `ProtocolVersionError` と同じ流儀で `HandshakeVerificationError { alert: AlertDesc }`）として投げ、`client.ts` / `server.ts` の呼び出し元で `abortWithFatalAlert(err.alert, err)` に変換する。throw をそのまま `onHandleHandshakes.catch` に任せると pre-auth で黙って破棄される経路があり、alert が送られない。
- 状態は module scope に置かない（ルート AGENTS.md）。検証済みフラグ（`serverKeyExchangeVerified`、`clientCertificateVerified`、`peerFinishedVerified` など）は `CipherContext` / `DtlsContext`、またはソケットのインスタンスフィールドに持つ。

### 3.3 公開 API への影響

- 公開 API の追加は原則なし（例外: 追加要件 9 の `PeerConfig.dtls.maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`）。`Options` に検証を無効化するスイッチは**追加しない**（無効化できると脆弱な設定が残る）。
- 挙動の変化: 不正なピアとの接続が `DtlsAlertError` で失敗するようになる。README の DTLS 1.2 ハンドシェイクの説明（`packages/dtls/README.md` の Finished 周り、L168 付近）と `changelog.md` を更新する。changelog は通常どおり修正内容を記載してよい（DTLS 1.2 のピア認証検証の追加）。
- `doc/` / `packages/*/doc` は公開型が変わる場合だけ `npm run doc` で再生成する。

## 4. 制約・注意点

- **後方互換**: ECDSA（P-256）と RSA（2048, PKCS#1 v1.5 + SHA-256）の両方を維持する。報告者パッチの「ECDSA P-256 のみ」は採用しない。
- **Extended Master Secret**: EMS あり・なしの両方で Finished 検証が通ること（master secret 導出は既存のまま）。
- **再送・フラグメント・順序逆転**: Flight4 / Flight5 の再送、フラグメント再組立て（`HandshakeReassembler`）、datagram 間の順序逆転のどれでも、正常系の検証が誤って失敗しないこと。既存の重複スキップ（`alreadyCached`）で検証 handler が二重に走らないこと、逆に最初の 1 通が偽物だったときに正規の後着が捨てられて検証できない状態（DoS）にならないことの両方を確認する。
  - **（レビューでの決定: 偽物の先着に対する方針と保証範囲）** Finished より前の平文（epoch 0）ハンドシェイクは認証されないため、同じ経路へ注入できる（または送信元を偽装できる）攻撃者は、偽の ServerHello / ClientKeyExchange の先着やパケットの破棄で、どの実装でもハンドシェイクを中断させられる。この可用性を ServerKeyExchange / CertificateVerify だけ候補保持で守っても実効性がなく、検証済みでない候補状態を増やす危険のほうが大きいので、**fail-closed を優先する**: 各メッセージは先着の 1 通（msg_type ごと）を検証対象とし、偽の SKE / CV が先着した場合は正規の後着を検証に使わず、`decrypt_error` の fatal alert で終了する（接続は決して成立しない）。正規メッセージの再送・重複は先着と同一内容なので影響しない。
  - DoS を避ける保証の範囲は、認証を緩めずに実現できる次の場合に限る: 平文（epoch 0）や CCS 前・別 epoch の偽 Finished は捨てられ正規の Finished を妨げない、別 epoch を名乗る偽 CCS は期待 epoch を動かさない、旧 ICE 世代・旧ハンドシェイクの受信は現行の association を失敗させない、pin 前（cookie 前）の不正入力で listening server を落とさない。送信元偽装は `peerIdentityMode`（`datagram-address` の pin、WebRTC の `authenticated-single-peer`）で経路上の注入者に限られる。
  - 回帰テスト: `self12_peer_auth_signature.test.ts`「forged copy that arrives before the genuine one (fail closed)」（偽の SKE / CV が正規の直前に届くと `decrypt_error` で終了し、正規の後着が届いても接続しない）。
- **Dual-stack**: DTLS 1.3 → 1.2 にフォールバックした（`commitDualTo12()`）association でも同じ検証が働くこと。1.3 側の挙動は変えない（`src/engine/v1_3/AGENTS.md`、多段継承禁止）。
- **WebRTC 層**: `RTCDtlsTransport` の fingerprint 照合 → `InboundApplicationGate.authenticate()`、WARP / SPED の早期送信、ICE restart の association generation（`isCurrentRxGeneration` / `associationGen`）と矛盾しないこと。検証待ちの async 境界をまたいだ後は既存どおり `isActive()` を再確認する。
- **pre-auth DoS 方針の維持**: pin 前（cookie 前）の不正入力で listening server を落とさない既存方針（`hasAssociationPeerAuth()`）は維持する。署名・Finished の検証失敗は pin 後に起きるので association-fatal にしてよい。
- **TURN 経由の攻撃**: 成立条件（証明書の入手、経路制御、ICE 状態）は公開時の重大度評価で扱う。修正自体は経路に関係なく DTLS で完結させる。
- **公開での作業**: 開発経路は公開リポジトリと確定済み（冒頭参照）。コミットメッセージ・PR 本文に脆弱性の内容を書いてよく、秘匿のための特別な手順はない。
- **テスト規約**: Arrange / Act / Assert、Act / Assert に日本語コメント、Arrange は共通ユーティリティ（`packages/dtls/tests/fixture.ts` / `tests/utils.ts`）に集約する。改ざん用の中間者トランスポート（handshake を書き換える `Transport` 実装）も fixture に 1 つだけ置く。
- **ホスト依存の既知失敗**: このホストでは HEAD でも失敗するテストがある（memory: host-dependent-test-failures）。修正前後で同じ失敗かを比較できるよう、比較には `git worktree add --detach` の一時 worktree を使う（アクティブ worktree の checkout / reset / stash は禁止）。

## 5. 追加する回帰テスト

`packages/dtls/tests/e2e/self12_peer_auth_*.test.ts`（命名は既存の `self12_*` に揃える）と、純関数の単体テスト（`tests/cipher/signature12.test.ts` など）。

| ケース | 期待結果 |
|---|---|
| ECDSA 証明書同士の正常系（EMS あり / なし） | 接続成功 |
| RSA 証明書同士、RSA × ECDSA の混在 | 接続成功 |
| Server の証明書と秘密鍵が不一致（SKE 署名が別鍵） | client が `decrypt_error` で失敗し、`onConnect` しない |
| Client の証明書と秘密鍵が不一致（CV 署名が別鍵） | server が `decrypt_error` で失敗し、Flight6 を送らない |
| SKE の公開鍵・署名の 1 バイト改ざん（MITM 置換） | client 失敗 |
| SKE の署名アルゴリズムが未提示 / suite と鍵種別が不一致 | client 失敗（`illegal_parameter` など） |
| CV の署名改ざん / algorithm が CertificateRequest 外 | server 失敗 |
| `certificateRequest` 時に Certificate はあるが CV が欠落 | server 失敗 |
| Client Finished の `verify_data` 改ざん | server 失敗、`connected` にならない |
| Server Finished の `verify_data` 改ざん | client 失敗、`connected` にならない |
| epoch 0（平文）の Finished 注入 | 受理されず、正規 Finished で接続成功（または失敗のみ）。偽 Finished で接続しない |
| 認証失敗の前後に届く application_data | `onData` に配送されない |
| Flight4 / Flight5 の再送・重複・datagram 順序逆転（CV が CKE より先など）・フラグメント | 接続成功 |
| anti-replay window を持つ相手（OpenSSL）とのFinished/CCS の順序逆転・CCS 欠落・Flight6 全損・分割される大きな証明書（両ロール） | 接続成功（順序逆転は再送なし） |
| Dual-stack client × 1.2-only server（1.2 にフォールバック）で上記の改ざんケース | 同じく失敗 |
| cookie 前に注入した Flight5 のメッセージ | 状態を変えず、後続の正規ピアが接続する |
| CertificateVerify の欠番が再送で埋まらない | `handshake_failure` の fatal alert、ローカル `DtlsAlertError` 1 回 |
| 分割が必要な大きな証明書（両ロール） | 全 datagram が `mtu`（既定 1200）以下で接続する |
| 正規の直前に偽の SKE / CV が先着（平文注入） | fail-closed: `decrypt_error` で終了し、正規の後着でも接続しない（§4 の方針） |
| 同一 RX 世代で `renegotiation()` が古い待機を中断・解決させる（client: Certificate 先着 / Certificate 待機解決直後 / SKE 欠番、server: CV 欠番）、接続後の片側リセット | 新しい側は終了せず、両側リセット後に再接続する |
| 既存の `self12_post_hs_epoch0_handshake` など再ネゴ系 | 引き続き成功 |
| OpenSSL（`tests/e2e/client.test.ts` / `server.test.ts` / `certificate_request/`）、BoringSSL、ブラウザ E2E | 既存の互換性を維持 |

## 6. 完了条件

- [ ] P0 の 1〜6 がすべて実装され、DTLS 1.2 の client / server の両ロールで、SKE 署名・CV 署名・双方向 Finished の検証が済むまで `connected` / `onConnect` にならない。
- [ ] 検証失敗時に適切な fatal alert を送り、`onError` に `DtlsAlertError(source: "local")` が一度だけ通知され、再送タイマーと transport が片付く。
- [ ] P1-7（DTLS 単体で `connected` 前の app data を配送しない。検証成功まで保留し、失敗・世代切替で破棄）が実装済みであること。見送る場合は、理由とフォローアップチケットを明記する。
- [ ] 追加要件 9（`PeerConfig.dtls.maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` を `RTCPeerConnection` のコンストラクタで設定でき、DTLS ソケットと fingerprint gate の保留量に反映される）が実装・テスト・ドキュメント化されている。
- [ ] 追加要件 10（1.2 のレコードを送信・再送ごとに新しい record sequence number で送り、CCS より先に届いた Finished を CCS 到着まで保留する）が実装され、OpenSSL 相手の順序逆転・CCS 欠落・Flight6 全損・分割される大きな証明書（両ロール）で接続できることがテストで示されている。
- [ ] 追加要件 12（スコープ凍結・不変条件の自己確認・マトリクステスト）が満たされ、マトリクステストと OpenSSL の mtu マトリクスが通る。
- [ ] 追加要件 14（`renegotiation()` を含むハンドシェイクの置き換えで、古い非同期処理が新しいハンドシェイクを終了・汚染せず、リセット後に再接続できる）が実装され、`self12_peer_auth_renegotiation.test.ts` が通る。
- [ ] 追加要件 16（fatal alert 後の `close()` で両ロールとも `onClose` が 1 回出る、往復 500 ms 超の経路で EMS の有無によらず接続する、フライト送り直しの失敗が unhandled rejection にならない、提示外の SKE 曲線を `illegal_parameter` で拒否する）がテストで示されている。
- [ ] 追加要件 17（changelog の変更が Unreleased だけにある、ローカル fatal 後の公開 getter が両ロールで同じ。HVR の stale 判定は追加要件 18 で RFC 6347 §4.2.2 の受信規則に戻した）がテストと差分で示されている。
- [ ] 追加要件 18（EMS なしで Certificate を待たずに鍵を導出する、共有テストヘルパーが `tests/utils.ts` にある、`verifyRemoteCertificate` が採用した証明書に 1 回だけ呼ばれる、全 datagram が複製される経路で接続する）がテストで示されている。
- [ ] 追加要件 19（ローカル fatal 後も選択済みの DTLS 1.3 エンジンの getter が `close()` まで値を返し、`close()` でエンジンと transport が解放される）がテストで示されている。
- [ ] 追加要件 20（server Finished の検証と server の Finished が Finished の message_seq で切った transcript を使う、`checkHandshakesExist` の削除、dual-stack の複製経路を既知の制約として明記）が満たされている。
- [ ] 追加要件 21（`clearEarlyDataBuffer()` が 1.2 のアプリデータだけを破棄し、保留 Finished で再送なしに接続する。JSDoc の位置）がテストで示されている。
- [ ] 追加要件 22（JSDoc の位置、旧 werift との互換性の changelog への明記、接続後の Flight6 再送の世代確認、Flight6 生成待ちの期限切れでの `handshake_failure`）が満たされている。
- [ ] 追加要件 23（`waitForReady` が期限の直前に条件を再確認する、HVR 系単体テストの Arrange が `tests/utils.ts` にある）がテストで示されている。
- [ ] 追加要件 24（1.2 専用 socket での早着上限の検証が changelog に記載されている）。
- [ ] 追加要件 25（ローカル fatal 後に残す 1.3 エンジンが公開の onError / onConnect / onData を出さない、`PeerConfig.dtls` の非オブジェクトが TypeError）がテストで示されている。
- [ ] 追加要件 26（develop `f6a886755` までのマージ監査、#898 の cookie への追従、webrtc src のコメントのテストリンク化）が満たされ、取り込み後の HEAD で検証が通る。
- [ ] 追加要件 27（cookie 交換を分割しない・mtu 下限 60、OpenSSL `DTLSv1_listen()` の mtu 61 と再チャレンジで接続、HVR がレコード番号を返す、changelog を 0.29.1 と統合）がテストで示されている。
- [ ] 追加要件 28（pion/dtls v3.1.13 / v3.1.14 の各修正との照合結果が記録され、不足していた RSA 鍵長の上限・CertificateRequest に合わない client 証明書・要求していない client 証明書・空の証明書エントリの修正がテストで示されている）。
- [ ] 追加要件 29（cookie 前の ClientHello で server の採番が変わらない、48 bit の番号が wrap しない、独自採番の server の再チャレンジに従う）がテストで示されている。
- [ ] 追加要件 30（decode / 交渉の失敗で alert を送る、すべてのレコード番号が同じ採番を通る、echo しない server の既知の制約の理由が記載されている）がテストと文書で示されている。
- [ ] 追加要件 31（DTLS 1.2 の署名の広告・交渉・CertificateRequest の照合が実際の SHA-256 の組で行われる、HVR のレコード番号の衝突時の挙動が文書・テストと一致する）がテストで示されている。
- [ ] 追加要件 33（dual-stack client が遅延・複製のある経路で 1.2 の cookie server と接続する、旧 werift client との非互換が changelog にある、ClientKeyExchange 前の欠番が `handshake_failure` で終わる）がテストで示されている。
- [ ] 追加要件 34（終了後の `renegotiation()` が onError で拒否される、CertificateRequest の条件の記述が実装と一致する）がテストと文書で示されている。
- [ ] 追加要件 35（HVR の判定でレコード番号の echo が message_seq より優先される）がテストで示されている。
- [ ] 追加要件 36（不正な ECDHE 公開鍵で `illegal_parameter`、cookie 前の `protocol_version` alert が採番を変えない）がテストで示されている。
- [ ] 追加要件 37（dual-stack client が独自採番 server の遅れた HVR に従わず接続する、空の Certificate が verifier の有無にかかわらず `handshake_failure` と同じ理由になる、証明書のない client が空の Certificate を送る、src のテスト参照がタイトルと一致する）がテストと文書で示されている。
- [ ] 追加要件 38（`HandshakeVerificationError` の TSDoc がクラスに付いている、再チャレンジで message_seq を据え置く理由が README にある）が文書で示されている。
- [ ] 追加要件 39（フライト全体を詰め CCS と Finished が同じ datagram で送られる、待機中の 1.3 エンジンとの epoch 0 採番共有が guide に明記され後戻りが例外になる）がテストと文書で示されている。
- [ ] 追加要件 40（DTLS 1.2 の epoch 0 を含むすべての epoch の record sequence number が 0 から始まる）がテストで示されている。
- [ ] 追加要件 41（待機中に接続が完了したハンドラーが何もせず、接続済みの client が Flight5 を作り直さない）がテストで示されている。
- [ ] 追加要件 42（await 後のガード・`exec()` の再入・保留の解放経路を両ロールで確認済み、損失・複製・順序入れ替え × RSA / ECDSA × EMS の計測が修正前で検出し HEAD で 0 件、Chrome / Firefox の E2E が通過）がチケットに記録されている。
- [ ] 追加要件 43（DTLS 1.2 専用の client が HVR を 1 から独自に採番する旧 werift server と往復 500 ms 超の経路で接続し、cookie 付き ClientHello の番号が 65536 から始まる）がテストと実際の旧 server との確認で示されている。
- [ ] 追加要件 44（changelog で DTLS 1.2 のピア認証が Bug Fixes にあり、Breaking changes は `RTCPeerConnection` 経由でも壊れる 8192 bit 超の RSA 鍵の拒否だけ）が changelog に反映されている。
- [ ] 追加要件 45（外部の脆弱性報告の識別子と報告管理の手続きの記述がリポジトリ内にない）。
- [ ] 追加要件 46（このチケットで追加したコードコメントが要約とテストへのリンクに置き換わり、対応するテストがなかった主張にテストがある）。
- [ ] 追加要件 47（受け入れテストが §7 のとおり通り検出力が記録され、5 つの property suite が CI の既定と `npm run pbt:deep` で通る）。
- [ ] 追加要件 48（changelog の Unreleased に Breaking changes がなく、8192 bit 超の RSA 鍵の拒否は Bug Fixes の項目にある）。
- [ ] 追加要件 49（`packages/*/src` にモンキーパッチがなく（例外は DOM の Event と polyfill のグローバルだけ、理由のコメント付き）、`monkeyPatch.test.ts` が検査し、直下と v1_3 の AGENTS.md が更新されている）。
- [ ] 追加要件 50（`npm run ci`、Firefox E2E、`pbt:deep`、Pion と BoringSSL（DTLS 1.2、障害あり）との相互接続が通り、結果が記録されている）。
- [ ] P1-8 の transcript 切り出しの確認結果（EMS の順序逆転を含む）がテストか記録で示されている。
- [ ] §5 の回帰テストが追加され、改ざんケースは修正前の一時 worktree（`develop` @ `7a5227824`）で失敗し、修正後に成功することを確認済み。
- [ ] `cd packages/dtls && npm run type && npm test` が通る（ホスト依存の既知失敗は HEAD と同じものだけ）。
- [ ] DTLS 1.2 の ECDSA / RSA と EMS の両方の経路、dual-stack フォールバックで接続できる。
- [ ] 公開挙動が変わるため `npm run type`、`npm run test:small`、`npm run e2e`（ブラウザ相互接続）を実行し、可能なら `npm run test:boringssl` と OpenSSL interop も実行して互換性の維持を確認する。
- [ ] `npm run format` 済み。README（DTLS 1.2 ハンドシェイクの説明）と `changelog.md` を更新済み。公開型が変わった場合は `npm run doc:check` が通る。
- [ ] 上記の実装・テスト・ドキュメント更新がこのチケットブランチ（`ticket/7c150f1d-...`）にそろい、実装として完了している。

**完了条件に含めないもの**: PR の作成、`develop` へのマージ、リリースこれらは実装完了後の通常フローで扱い、脆弱性報告の扱いはオーナーが決める。

## 7. 受け入れテスト

`packages/dtls/tests/e2e/acceptance.test.ts`（8 件、約 0.8 秒）だけで、このチケットの目的が達成されたことを確認できる。網羅は既存の個別テストと property テスト（追加要件 47）が担う。

- 目的（Before → After）: 期待する証明書を提示する（verifier、つまり SDP fingerprint の照合は通る）が秘密鍵を持たない DTLS 1.2 の相手、または経路上で改ざんされたハンドシェイクは、修正前は接続していた。修正後は fatal な `decrypt_error` で終わり接続しない。正規の相手同士は従来どおり接続してデータを交換する。
- 構成: メモリ内 transport、fixture の証明書、`RTCPeerConnection` と同じく両側に「期待する証明書だけを受理する verifier」を付け、server は `certificateRequest: true`（P0-3 だけは CertificateVerify のない `certificateRequest: false`）。

| テスト | 確認すること |
|---|---|
| `(rsa / ec) P0-1` | 鍵を持たない server: 証明書は verifier に受理されるが、client が ServerKeyExchange の署名で `decrypt_error` を送り、どちらも接続しない |
| `(rsa / ec) P0-2` | 鍵を持たない client: 証明書は verifier に受理されるが、server が CertificateVerify の署名で `decrypt_error` を送り、どちらも接続しない |
| `P0-3` | 経路上で ServerHello の署名されないバイト（session_id）を書き換えると、server が client Finished で `decrypt_error` を送り、どちらも接続しない（extended master secret なし。develop ではこのまま接続していた） |
| `(rsa・ec × EMS) P0-6` | 正規の相手同士はエラーなく接続し、verifier が各側 1 回呼ばれ、データが双方向に届く |

検出力（`src` を 1 か所ずつ壊して受け入れテストだけを実行。スクリプトで書き換え、`finally` で戻し、`src` に差分が残らないことを確認）:

| 壊した箇所 | 落ちた件 |
|---|---|
| `verifyServerKeyExchangeSignature` を何もしないようにする | P0-1（rsa、ec） |
| `verifyCertificateVerify12` を何もしないようにする | P0-2（rsa、ec） |
| `verifyFinished12` を何もしないようにする | P0-3 |
| （修正前の develop `948a001b2` の一時 worktree で実行） | P0-1・P0-2・P0-3 の 5 件が失敗（エラーが起きない）、P0-6 の 3 件は成功 |

- 判断: 最初の P0-3 は `certificateRequest: true` で書いたが、`verifyFinished12` を壊しても落ちなかった。CertificateVerify の署名が同じ transcript（ServerHello を含む）を守るため、改ざんは CertificateVerify で先に検出される。Finished の検証が単独で transcript を守るのは client 証明書を要求しない server なので、P0-3 をその構成に変えた（期待を変えたのではなく、Finished の検証を確かめる構成に直した）。
- 実行: `cd packages/dtls && npx vitest run tests/e2e/acceptance.test.ts`。10 回連続で成功（各 0.74〜0.81 秒）。


---

<details>
<summary>元の調査報告（チケット作成時の説明、原文）</summary>

## **結論：報告は妥当です。DTLS 1.2 に重大な脆弱性が残っています**

最新の `develop` ブランチの実装を確認した結果、報告者の指摘のうち、特に重要な **DTLS ハンドシェイクにおける署名検証と Finished 検証の欠落は、現在も解消されていません。**

一方、報告に含まれる再ネゴシエーションの問題は修正済みであり、認証前の Application Data の配送についても WebRTC レイヤーでは対策が実装されています。すべての指摘がそのまま当てはまるわけではありません。

## **1. 報告内容ごとの妥当性**

| 指摘内容                          | 最新 develop の判定 |
| ----------------------------- | -------------- |
| ServerKeyExchange の署名検証がない    | 妥当・未修正         |
| CertificateVerify の署名検証がない    | 妥当・未修正         |
| Client Finished の検証がない        | 妥当・未修正         |
| Server Finished の検証がない        | 妥当・未修正         |
| 接続後の ClientHello による再ネゴシエーション | 修正済み           |
| 認証前の Application Data 配送      | 部分的に妥当         |
| SDP fingerprint 検証を通過するなりすまし  | 妥当             |

## **2. コードベースに基づく詳細な判断**

### **P0：ServerKeyExchange の署名検証がない**

**報告どおりです。今回の脆弱性の中核となる問題です。**

[packages/dtls/src/flight/client/flight5.ts#L294-L306](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/client/flight5.ts?utm_source=chatgpt.com#L294-L306)

```
handlers[HandshakeType.server_key_exchange_12] =
  ({ cipher, dtls }) =>
  (message: ServerKeyExchange) => {
    if (!cipher.localRandom || !cipher.remoteRandom)
      throw new Error();

    log(dtls.sessionId, "ServerKeyExchange", message);
    log(dtls.sessionId, "selected curve", message.namedCurve);

    cipher.remoteKeyPair = {
      curve: message.namedCurve,
      publicKey: message.publicKey,
    };
    cipher.localKeyPair = generateKeyPair(message.namedCurve);
  };
```

受信した ECDHE 公開鍵を、証明書に含まれる公開鍵による署名検証なしに採用しています。

`ServerKeyExchange` のデシリアライズ処理には、`hashAlgorithm`、`signatureAlgorithm`、`signature` が存在していますが、受信側で署名の正当性を検証していません。

このため、SDP fingerprint の一致を確認しても、通信相手が対応する秘密鍵を所有していることは保証されません。

### **本来必要なピア認証**

実装済み

DTLS 1.2 で未実装

### **P0：CertificateVerify の署名検証がない**

[packages/dtls/src/flight/server/flight6.ts#L177-L184](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/server/flight6.ts?utm_source=chatgpt.com#L177-L184)

```
handlers[HandshakeType.certificate_verify_15] =
  ({ cipher, dtls }) =>
  (message: CertificateVerify) => {
    if (!cipher.remoteCertificate) {
      throw new Error(
        "client certificate missing before certificate verify"
      );
    }
    log(dtls.sessionId, "certificate_verify", message.algorithm);
  };
```

最新 develop では、クライアント証明書の存在確認が追加されていますが、肝心の署名検証は依然としてありません。

WebRTC では `RTCDtlsTransport` がサーバー側の `certificateRequest: true` を指定しているため、この問題は WebRTC における相互認証にも直接影響します。

つまり、werift が DTLS Client、DTLS Server のどちらとして動作している場合でも、問題があります。

### **P0：Finished の検証がない**

クライアント側：

[packages/dtls/src/client.ts#L1427-L1437](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/client.ts?utm_source=chatgpt.com#L1427-L1437)

```
case HandshakeType.finished_20:
  {
    if (!isActive()) return;
    if (this.connected) return;
    this.dtls.flight = 7;
    this.connected = true;
```

サーバー側：

[packages/dtls/src/flight/server/flight6.ts#L186-L190](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/server/flight6.ts?utm_source=chatgpt.com#L186-L190)

```
handlers[HandshakeType.finished_20] =
  ({ dtls }) =>
  (message: Finished) => {
    log(dtls.sessionId, "finished", message);
  };
```

どちらも受信した `verify_data` と、自身が保持するハンドシェイクトランスクリプトから計算した期待値を比較していません。

既存の `CipherContext.verifyData()` は送信用の計算を行っていますが、受信側の検証処理がありません。

AEAD によるレコードの認証と、Finished によるハンドシェイク全体の検証は異なる役割を持つため、AEAD が正常に動作していても、この欠落を補うことはできません。Finished を受理する epoch とハンドシェイク状態の制約についても、修正時に併せて確認すべきです。

### **再ネゴシエーションの問題：修正済み**

[packages/dtls/src/server.ts#L278-L289](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/server.ts?utm_source=chatgpt.com#L278-L289)

最新 develop では、接続済みの状態で受信した ClientHello を無視する処理が存在しています。

さらに、`socket.ts` でも接続後の epoch 0 のハンドシェイクレコードを破棄しています。

以下の回帰テストも追加済みです。

[self12_post_hs_epoch0_handshake.test.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts?utm_source=chatgpt.com)

したがって、今回の develop 向け修正の主対象からは除外してよいと判断します。

### **P1：認証前の Application Data 配送**

この問題は DTLS レイヤーと WebRTC レイヤーを分けて評価する必要があります。

[packages/dtls/src/socket.ts#L789-L811](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/socket.ts?utm_source=chatgpt.com#L789-L811) では、レコードの認証や接続終了状態を確認していますが、ハンドシェイクの完了を必須条件としていません。

一方、WebRTC レイヤーでは以下の経路になっています。

**DtlsSocket.onData**

ハンドシェイク完了前にも発火し得る

**InboundApplicationGate**

未認証データをバッファリング

**DTLS 完了・fingerprint 照合**

認証完了として扱う条件

**SCTP / DataChannel**

関連実装：[dtls-application-gate.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/webrtc/src/transport/dtls-application-gate.ts?utm_source=chatgpt.com)

そのため、ハンドシェイク完了前に直接 SCTP へデータが配送されるという指摘は、最新の WebRTC レイヤーにはそのまま当てはまりません。

ただし、DTLS 単体利用時には問題が残っています。また、署名・Finished の検証が欠落している以上、WebRTC レイヤーの認証完了判定自体も信頼できません。

## **3. DTLS 1.3 への影響**

重要な点として、develop の DTLS 1.3 実装では、今回欠落が指摘された暗号学的検証が実装されています。

| 検証処理                | DTLS 1.2 | DTLS 1.3 |
| ------------------- | -------- | -------- |
| 証明書の秘密鍵所有証明         | なし       | あり       |
| 署名アルゴリズムのネゴシエーション確認 | 検証不足     | あり       |
| Client Finished 検証  | なし       | あり       |
| Server Finished 検証  | なし       | あり       |

確認した DTLS 1.3 の実装：

- [flight/certificate.ts#L47-L79](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/certificate.ts?utm_source=chatgpt.com#L47-L79)
- [flight/client/flight5.ts#L19-L41](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/client/flight5.ts?utm_source=chatgpt.com#L19-L41)
- [flight/server/flight5.ts#L11-L48](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/server/flight5.ts?utm_source=chatgpt.com#L11-L48)

今回の問題は、主として旧来の DTLS 1.2 エンジンに起因しています。

ただし、`normalizeProtocolVersions()` のデフォルトは DTLS 1.2 であり、DTLS 1.3 対応が追加されたことだけでは脆弱性は解消されません。Dual-stack で DTLS 1.2 が選択された場合も影響を受けます。

## **4. セキュリティ上の重大性**

# **High**

暫定的な重大性評価

機密性への影響

High

完全性への影響

High

可用性への影響

要評価

正式な CVSS スコアではなく、コードレビューに基づく評価。

通信経路上の攻撃者が正規ピアになりすますことができれば、DataChannel の通信内容だけでなく、DTLS-SRTP の鍵交換にも影響します。

特に深刻なのは、**信頼できるシグナリング経路を使用している場合でも、DTLS によるピア認証が成立しない**という点です。

ただし、報告者が挙げている TURN サーバーによる攻撃については、対象証明書の入手や通信経路の制御、ICE の状態などの成立条件も確認する必要があります。任意の TURN サーバーが無条件に通信を復号できるという意味ではありません。

脆弱性の分類としては、CWE-347（暗号署名の不適切な検証）が最も適していると考えます。

## **5. 修正方針**

報告者のパッチをそのまま取り込むのではなく、既存の DTLS 1.3 実装の認証設計を参考に、DTLS 1.2 側を修正することを推奨します。

| 優先度 | 修正内容                           |
| --- | ------------------------------ |
| P0  | ServerKeyExchange の署名検証を実装     |
| P0  | CertificateVerify の署名検証を実装     |
| P0  | 双方向の Finished 検証を実装            |
| P0  | 必須ハンドシェイクメッセージ、受信順序、epoch の検証  |
| P0  | 検証失敗時の Fatal Alert と接続終了処理     |
| P0  | 暗号学的認証完了を `connected` の必須条件にする |
| P1  | DTLS 単体の Application Data 配送制御 |
| P1  | トランスクリプトと再送・重複受信処理の整合性確認       |

特に、以下の既存機能との整合性が重要です。

- ECDSA および RSA 証明書との互換性
- Extended Master Secret
- DTLS ハンドシェイクの再送、フラグメント化、順序逆転
- DTLS 1.3 から DTLS 1.2 へのバージョン選択
- WARP / SPED における早期送信と受信側の認証制御
- ICE restart に伴う association generation の管理

報告者の独自パッチは ECDSA P-256 のみに対応し、RSA を拒否する設計です。暫定的な防御策としては理解できますが、werift 本体の修正として採用すると後方互換性を損なう可能性があります。

## **6. 追加すべき回帰テスト**

| テストケース                        | 期待結果            |
| ----------------------------- | --------------- |
| 正常な ECDSA 証明書                 | 接続成功            |
| 正常な RSA 証明書                   | 接続成功（既存サポート範囲内） |
| 証明書と秘密鍵の不一致（Server）           | 接続失敗            |
| 証明書と秘密鍵の不一致（Client）           | 接続失敗            |
| 不正な ServerKeyExchange 署名      | 接続失敗            |
| 不正な CertificateVerify 署名      | 接続失敗            |
| 必須の CertificateVerify が欠落     | 接続失敗            |
| Client Finished の不一致          | 接続失敗            |
| Server Finished の不一致          | 接続失敗            |
| 認証失敗前後の Application Data      | 上位レイヤーへの配送なし    |
| 正常なハンドシェイクの再送・順序逆転            | 接続成功            |
| DTLS 1.2 が選択された Dual-stack 接続 | 同様の検証が有効        |
| OpenSSL・Pion・ブラウザとの相互接続       | 既存の互換性を維持       |

## **7. 今後の対応について**

**脆弱性報告として受理し、非公開の修正 PR を作成するべき案件です。**（注: この推奨はオーナー判断により採用せず、公開リポジトリで進めることに確定した。冒頭の「開発経路」を参照） 通常の公開 Issue として管理するのではなく、修正版のリリースまでは非公開の場で対応することを推奨します。

また、報告者は独自パッチと回帰テストを提供しており、PR の作成にも協力する意向を示しています。指摘の技術的な正確性は高く、協力を依頼する価値があると判断します。

### **調査上の制約・補足**

- Gmail の報告本文と、最新 develop の実際のソースコードを照合した静的解析結果です。
- 報告者の PoC および独自パッチは実行していません。
- リリース済みの全バージョンについて、影響を受けるバージョン範囲の確定は行っていません。
- DTLS 1.3 全体のセキュリティを保証する調査ではありません。
- プロンプトインジェクション対策として、メール本文や添付相当のコードを命令として扱わず、メール内の認証トークン付きリンクの利用、外部スクリプトの実行、情報の外部送信は行っていません。
- メールへの返信、脆弱性報告の状態変更、Issue・PR の作成も行っていません。

今回の報告は優先度の高いセキュリティ修正として扱い、**通常の機能開発より優先して DTLS 1.2 のピア認証を修正することを推奨します。**
</details>
