# [DTLS] 接続後の epoch-0 ClientHello（相手側の DTLS 張り直し）を安全に受け入れる

> 元タイトル: ワイヤの再ネゴシエーションはサポートされていません（werift-dtls）：ハンドシェイク完了後の ClientHello は無視されます（以前は `renegotiation()` を呼び出していました）。

調査時点のリビジョン: `c90f16109`（`ticket/6646baee-…`、develop の v0.29.0 直後）

---

## 1. 目的と背景

### 1.1 何が起きているか

v0.29.0 の Breaking change で、DTLS 1.2 サーバーはハンドシェイク完了後に届いた ClientHello を無視するようになった（`changelog.md:12`）。

- `packages/dtls/src/server.ts:278-289`: `connected || associationTornDown` のとき `client_hello_1` を log だけ出して `return`
- `packages/dtls/src/socket.ts:722-740`: 接続後の epoch-0 handshake record（`isAuthenticatedLegacy12Record()` が false、または `recordEpoch < dtls.remoteEpoch`）は `handleHandshakes` に渡る前に破棄
- `packages/dtls/README.md:90` / `:155` に「wire renegotiation は非サポート」と明記

この結果、**相手が同じトランスポート（同じ 5-tuple / ICE ペア）のまま DTLS を最初から張り直すと、werift は応答しなくなる**。相手のハンドシェイクはタイムアウトし、メディアと DataChannel は止まる。

### 1.2 経緯（git / GitHub から判明）

| 時期 | コミット / PR | 内容 |
| --- | --- | --- |
| 2022-10-24 | `4642916ef`（Koushik Dutta / Scrypted、PR #250「add support for stop/remove tracks」に含まれる） | `DtlsServer` の `client_hello_1` 処理に `if (this.connected) this.renegotiation();` を追加。`DtlsSocket.renegotiation()`（cipher / dtls / srtp コンテキストの作り直し）を新設。`RTCDtlsTransport` が `onConnect.subscribe` で SRTP セッションを作り直すよう変更（`updateSrtpSession()`）。 |
| 2022-10-24 | PR #250 のコメント（shinyoshiaki） | 「In the test case "addTrack -> remove first -> addTrack", **Chrome is restarting DTLS** when replacing the removed mLine in the second addTrack, and werift can't handle it」→ この対応が入った直接の理由。当時は transceiver がすべて inactive になると BUNDLE が外れ、m-line の再利用時に Chrome が DTLS を最初からやり直していた。 |
| 2026-08-12 | `b646b2484`「fix(dtls): drop post-handshake epoch-0 1.2 handshake (no renegotiation)」 | 接続後の epoch-0 handshake を破棄し、サーバーも接続後の ClientHello を無視するよう変更。理由: **認証されていない平文 ClientHello 1 つで `renegotiation()` が走り、鍵が消える**（コミットメッセージ: "so wire ClientHello cannot force renegotiation() and wipe keys"）。回帰テスト `packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts` を追加。 |
| 2026-08-22 | `52658c757`（Epic 1: DTLS 1.3, #674） | 上記を取り込んで v0.29.0 の Breaking change として changelog に記載。 |

つまり「まれにこういう挙動をする相手がいた」の相手は **2022 年当時の Chrome（m-line 再利用で DTLS を張り直すケース）** で、Scrypted の利用（多数の a/v transceiver の追加・削除を繰り返す）で見つかった。

### 1.3 旧実装のセキュリティ上の問題

旧実装（`if (connected) renegotiation()`）は**再導入してはいけない**。

- **ブラインド DoS**: 接続済みの 5-tuple に送信元を偽装した平文の epoch-0 ClientHello を 1 つ送るだけで、`renegotiation()` が鍵・SRTP・状態を即座に捨て、正規の通信が止まる。cookie の往復もハンドシェイクの完了も要らない。
- RFC 6347 §4.2.8（"Establishing New Associations with Existing Parameters"）に**反する**。この節は次を求めている。
  - 既存の association がある 4-tuple で epoch=0 の ClientHello を受けたら、新しいハンドシェイクを進めてよい（SHOULD）。
  - ただし、相手が到達可能性を示す（cookie 交換を終える、または検証できる Finished まで含むハンドシェイクを終える）までは、**既存の association を壊してはならない（MUST NOT）**。
  - 正しい Finished を受けたら、epoch が重なる 2 つの association を混同しないよう、古い方を捨てなければならない（MUST）。
  - この到達可能性の要件があるので、off-path / blind の攻撃者は偽の ClientHello で association を壊せない。
- 本当の意味での TLS renegotiation（暗号化された epoch ≥ 1 の ClientHello と RFC 5746 の `renegotiation_info` による結び付け）とは別物である。今回の対象は「相手が古い association を黙って捨て、同じパラメータで新しい association を始める（peer restart）」ケース。WebRTC スタック（BoringSSL / NSS）は本来の renegotiation を使わない。

### 1.4 結論（方針）

**RFC 6347 §4.2.8 に沿った「同一トランスポート上の新しい association（peer restart）」として再導入する。** 偽装された ClientHello では既存の association が壊れないように門を設け、新しいハンドシェイクが認証まで終わった時点で初めて乗り換える。

---

## 2. 実装すべき変更

### 2.1 `werift-dtls`（DTLS 1.2 サーバー）

1. **cookie のない、または無効な cookie の epoch-0 ClientHello（接続後）**
   - ステートレスな HelloVerifyRequest で応答するだけにする。既存の association の `dtls` / `cipher` / `srtp` / `connected` / 再送タイマー / `remoteEpoch` は一切変えない。
   - 既存の HMAC cookie（ピアの結び付け + ClientHello のパラメータ、60 秒有効、`changelog.md:9`）を使う。後継側の検証で使う鍵と状態は、既存の association の `DtlsContext.cookie` と共有しない。
2. **有効な cookie を持つ ClientHello**
   - 新しいハンドシェイクを**後継（successor）のハンドシェイク**として、既存の association とは別のコンテキストで進める。
   - 古い association は、乗り換えまで application data / SRTP の送受信を続ける。
3. **後継のハンドシェイクが完了したとき**（クライアントの Finished を検証済み、`certificateRequest` がある場合はクライアント証明書も検証済み）
   - 後継のコンテキストへ原子的に乗り換え、古い association を捨てる（RFC 6347 §4.2.8 の MUST）。
   - 乗り換えを公開イベントで知らせる（例: `onAssociationRestart` / `onReconnect`、custom `Event` クラス）。`onConnect` を 2 回目に発火して代用するかどうかは、既存の購読者（`RTCDtlsTransport` の `onConnect.once` など）への影響を見て決める。
4. **後継のハンドシェイクが失敗またはタイムアウトしたとき**
   - 後継を捨てる。古い association はそのまま残し、`onError` / `onClose` も発火しない。
   - 後継側の fatal alert やエラーで、古い association を終わらせてはならない。
5. **同時に存在できる後継は 1 つまで**
   - 新しい有効な ClientHello が来たら、今の後継を置き換える（再送か別の試行かは `random` などで区別する）。
   - 状態を増やす DoS を避けるため、後継のハンドシェイクのタイムアウトと再送回数に上限を設ける。
6. **変えない部分**
   - `associationTornDown`（close / fatal の後）では、今まで通り無視する。
   - DTLS 1.3（`engine13`）と、dual で 1.3 に決まった association は対象外で、現状の破棄を維持する（§4 参照）。
   - クライアント側（werift が DTLS client）でも、接続後の epoch-0 handshake の破棄は現状のまま。
7. **オプション**
   - 例: `DtlsServer` の `acceptPeerRestart?: boolean`。
   - 既定値の推奨は `true`。旧来の互換を取り戻すのがこのチケットの目的で、上の門があればセキュリティ上の後退にならない。
   - 無効にすれば v0.29.0 の挙動（無視）に戻せるようにする。

### 2.2 `werift`（`packages/webrtc`、`RTCDtlsTransport`）

乗り換えのイベントを受けたら、次を行う。

- **fingerprint の再検証**: 新しい `remoteCertificate` を、remote description の `a=fingerprint` に照らして `verifyRemoteCertificateFingerprint()`（`packages/webrtc/src/transport/dtls.ts:1078`）で検証する。一致しなければ乗り換えない（DTLS 層で後継を確定する前に検証するフックを持たせるのが望ましい）。乗り換えた後に不一致が分かって transport を `failed` にする設計にはしない。
- **SRTP 鍵の入れ直し**: `installSrtpKeys()` は `srtpAccess.keysInstalled` で 1 回しか動かない（`dtls.ts:1089-1095`）。association の世代ごとに鍵を入れ直し、SRTP/SRTCP セッション（ROC、replay window）を作り直す。2022 年の実装の `onConnect.subscribe(() => updateSrtpSession())` に当たる処理を、今の `srtpAccess` / readiness モデルに合わせて作る。
- **SCTP / DataChannel**: 相手が DTLS を張り直した場合、SCTP association も相手側で作り直されている可能性が高い。新しい INIT（RFC 9260 §5.2.2 の restart）を受けたときの werift SCTP の挙動を確認し、必要なら対応する（別チケットに切り出してもよい）。
- `getStats()` の remote certificate / `tlsVersion`、`RTCDtlsTransport.getRemoteCertificates()` などが新しい association の値を返すようにする。
- SDP のレベルでは、接続中の fingerprint や role を変える description を、今まで通り `InvalidModificationError` で拒否する（`packages/webrtc/src/negotiation/descriptionValidation.ts:209-268`）。今回の対象は「SDP 上は同じ fingerprint / role のまま、ワイヤだけで張り直された」ケース。

### 2.3 ドキュメント

- `packages/dtls/README.md:90`、`:155` の「wire renegotiation 非サポート / `renegotiation()` しない」という記述を、新しい挙動（RFC 6347 §4.2.8、cookie 必須、完了まで旧 association を維持）に書き換える。
- `changelog.md` の次のバージョンに Bug Fix / 挙動変更として記載する。v0.29.0 の "Wire renegotiation is not supported" との関係も書く（v0.29.0 はリリース済みなので、その項目は書き換えない）。
- 公開 API（オプションやイベント）を追加したら `npm run doc` で再生成し、`npm run doc:check` を通す。

---

## 3. 技術的な実装アプローチ（調査結果）

### 3.1 関係するコード

| 場所 | 役割 |
| --- | --- |
| `packages/dtls/src/server.ts:238-289` | `handleHandshakes`。接続後の `client_hello_1` を無視している分岐 |
| `packages/dtls/src/socket.ts:445-483` | `renegotiation()`。コンテキストを作り直し、`invalidateLegacy12HandshakeOwnership` / `abortLegacy12Flight` / `abortAssociationWaits` を呼ぶ。今は呼び出し元がない（公開メソッドとして残っている） |
| `packages/dtls/src/socket.ts:582-594` | `isAuthenticatedLegacy12Record()`。接続後の epoch-0 handshake を false にする |
| `packages/dtls/src/socket.ts:722-740` | 接続後の epoch-0 handshake / `recordEpoch < remoteEpoch` の破棄 |
| `packages/dtls/src/flight/server/flight2.ts` ほか | HelloVerifyRequest と HMAC cookie |
| `packages/dtls/src/server.ts` の `startEngine13()` / `injectDatagram` | dual-version で、受信した ClientHello を別エンジンへ再注入する前例 |
| `packages/webrtc/src/transport/dtls.ts:973`、`:1078-1101` | `onConnect.once`、fingerprint 検証、SRTP 鍵の 1 回限りのインストール |
| `packages/webrtc/src/transport/dtls-srtp.ts:50-80` | `keysInstalled` と、読み書き許可の gate |

### 3.2 推奨する設計: 後継 association の分離

- `DtlsSocket` の flight は `this.dtls` / `this.cipher` / `this.srtp` を直接参照している。そのため、既存のインスタンスの中で 2 組のコンテキストを並べて持つのは影響が大きい。
- 推奨案: dual-version の `engine13` 再注入パターンに倣い、**接続後に有効な cookie 付きの ClientHello を受けたら、後継用の内部 `DtlsServer` を作り、データグラムを注入して進める**。後継の `onConnect` が来たら fingerprint 検証フック → 親が後継の `cipher` / `dtls` / `srtp` を取り込む（あるいは後継へ受け渡す）→ 古い association を破棄、の順に進める。
- 後継のインスタンスは親のフィールド（`@internal` / `private`）として持つ。モジュールスコープに状態を置いてはならない（AGENTS.md）。
- `packages/dtls/src/engine/v1_3` には手を入れない（多段継承禁止の対象）。

### 3.3 受信の振り分け（epoch の重なり）

- 後継のハンドシェイク中は、相手からの epoch-0 handshake を後継へ、epoch ≥ 1 の record をまず古い association へ渡す。
- 後継が ChangeCipherSpec を受けた後は、相手の epoch-1 record が古い association のものか新しい association のものか、epoch だけでは区別できない。後継の鍵で先に復号を試し、失敗したら古い鍵で試すなど、AEAD の認証で振り分ける。
- 乗り換えた後は古い鍵を捨てる。RFC 6347 §4.2.8 にある「overlapping epochs の混同を避ける」の要件。
- ICE 経路（`peerIdentityMode: "authenticated-single-peer"`）の cookie はアドレスに結び付かないので、cookie の往復だけでは到達可能性の証明が弱い。WebRTC の経路では**ハンドシェイク完了 + fingerprint 一致**を乗り換えの条件にする。cookie は状態を増やさないための門として扱う。

### 3.4 まず確認すること（実装前）

- **2022 年の Chrome の挙動が今も起きるか**: `e2e/tests/mediachannel/removeTrack.test.ts` の `mediachannel_addtrack_removefirst_addtrack`、`mediachannel_removetrack_addtrack`（特に `_aggressive`。port 0 で BUNDLE から全 m-line が外れうる）を `DEBUG=werift*` 付きで単体実行し、`ignore ClientHello after connected (no wire renegotiation)` または `DTLS 1.2: drop unauthenticated handshake record` が出るかを見る。出れば、そのテストが今回の回帰テストの土台になる。
- 他の相手の例: 証明書を永続化した組み込み機器やゲートウェイがプロセスを再起動し、同じ 5-tuple / ICE 資格情報のまま DTLS を張り直すケース。証明書が変わると fingerprint の不一致で乗り換えないのが正しい挙動になる。
- RFC 9147（DTLS 1.3）に同じ趣旨の節があるかを確認し、1.3 の対応を別チケットにするか判断する。

---

## 4. 制約・注意点

- **旧実装（即座に `renegotiation()`）はそのまま戻さない。** 偽の ClientHello で鍵が消える問題（`b646b2484`）を再発させない。
- `self12_post_hs_epoch0_handshake.test.ts` が今守っている不変条件（偽装されたピアの epoch-0 handshake は状態を変えない、dual で 1.2 に決まった後の epoch-0 HS は何もしない）は、「**認証が完了するまで**状態を変えない」という形で維持する。テスト名と期待値は新しい仕様に合わせて直す。
- `associationTornDown` の後の再接続は禁止のまま（README の lifecycle の表、`renegotiation()` 冒頭の不変条件）。
- 後継のハンドシェイクのエラーで、親の `onError` / `onClose` / `RTCDtlsTransport.state` を変えてはならない。
- 状態はインスタンスに持つ。モジュールスコープに `let` や `Map` を置かない（`packages/webrtc/tests/moduleState.test.ts`）。`enum` やパラメータプロパティも使わない（`erasableSyntaxOnly`）。
- WPT 専用の厳格な挙動を入れる場合は `packages/webrtc/tools/wpt-runner/*` のラッパーに閉じ込める。
- DTLS 1.3、DTLS client 側、本来の（暗号化された）renegotiation、SDP で fingerprint / role を変える再交渉は対象外。必要なら別チケットにする。
- 作業ツリーでは checkout / reset / stash をしない。比較には `git worktree add --detach` を使う（AGENTS.md）。

---

## 5. 完了条件

### 5.1 機能

- [ ] 接続後、cookie のない epoch-0 ClientHello には HelloVerifyRequest だけを返し、既存の association（送受信、`remoteCertificate`、`exportKeyingMaterial()`）は変わらない。
- [ ] 有効な cookie 付きの ClientHello から始まった後継のハンドシェイクが完了すると、新しい association に乗り換わり、乗り換えのイベントが 1 回発火する。乗り換えた後、新しい鍵で application data を送受信できる。
- [ ] 後継のハンドシェイクが失敗またはタイムアウトしても（途中で止める、不正な Finished、alert）、古い association はそのまま使え、`onError` / `onClose` は発火しない。
- [ ] 送信元を偽装した ClientHello（別アドレス、または ICE 経路で cookie を持たない）では、状態が変わらない。
- [ ] `associationTornDown` の後、および DTLS 1.3 の association では、今まで通り無視する。
- [ ] オプションで無効にすると、v0.29.0 と同じく無視する。
- [ ] `werift`: 同じ fingerprint のまま相手が DTLS を張り直すと、SRTP 鍵が入れ直され、メディアの送受信が回復する。fingerprint が一致しない場合は乗り換えず、既存の接続を維持する。

### 5.2 テスト（Arrange / Act / Assert、日本語コメント、共通の Arrange はテスト領域ごとに 1 つのユーティリティファイルにまとめる）

- [ ] `packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts` を新しい仕様に合わせて更新し、次のケースを追加する: 正規の peer restart（同じ証明書と別の証明書）、cookie なし、偽装、後継の途中停止、`certificateRequest` あり。
- [ ] `packages/webrtc` の統合テスト: 接続済みの 2 つの `RTCPeerConnection` のうち片方の DTLS を同じトランスポート上で張り直したとき、RTP と DataChannel（SCTP の対応範囲に応じて）が回復すること。
- [ ] §3.4 の Chrome E2E で張り直しが起きる場合、その E2E が通ること（`npm run e2e` は対象のファイルから実行）。

### 5.3 検証コマンド

- [ ] `cd packages/dtls && npm test`、`npm run type`
- [ ] `npm run test:small`（`packages/webrtc` にも変更があるので、パッケージをまたぐ）
- [ ] 公開 API を追加した場合は `npm run doc` → `npm run doc:check`
- [ ] `npm run format`
- [ ] ブラウザとの相互接続に影響するので、`npm run e2e` の該当テスト（`mediachannel_removeTrack` 系）

### 5.4 ドキュメント

- [ ] `packages/dtls/README.md`（`:90`、`:155`）と `changelog.md` を更新する。
- [ ] `packages/dtls/AGENTS.md` / `packages/webrtc/AGENTS.md` の検証手順や不変条件の記述が変わる場合は、同じ変更の中で更新する。
