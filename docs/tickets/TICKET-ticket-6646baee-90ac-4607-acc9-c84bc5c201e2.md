# [DTLS] 接続後の epoch-0 ClientHello（相手側の DTLS 張り直し）を安全に受け入れる

> 元タイトル: ワイヤの再ネゴシエーションはサポートされていません（werift-dtls）：ハンドシェイク完了後の ClientHello は無視されます（以前は `renegotiation()` を呼び出していました）。

- 調査の基準: `develop` = `7556adc12`（v0.29.2、2026-12-01）。行番号はすべて develop のもの。
- このチケットのブランチ（`ticket/6646baee-…`）は `681651f59`（v0.29.0 直後）から分岐しており、develop より 192 コミット遅れている。そのため **実装の前に develop を取り込むこと**。特に #910（DTLS 1.2 ピア認証）で `server.ts` / `socket.ts` / `flight6.ts` が大きく変わっている。

---

## 1. 目的と背景

### 1.1 何が起きているか

ハンドシェイク完了後に届いた epoch-0 の ClientHello は、2 段階で捨てられる。

1. `packages/dtls/src/socket.ts:820-836`: 接続後の epoch-0 handshake record を `handleHandshakes` に渡す前に破棄する。条件は「`isAuthenticatedLegacy12Record()`（`:665-677`）が false」または「`recordEpoch < dtls.remoteEpoch`」。ログは `DTLS 1.2: drop unauthenticated handshake record`。
2. `packages/dtls/src/server.ts:292-305`: 多重防御として、`connected || associationTornDown` のとき `client_hello_1` を無視する。ログは `ignore ClientHello after connected (no wire renegotiation)`。

この挙動は次の場所に明記されている。

- `changelog.md:89`（v0.29.0 Breaking changes）"Wire renegotiation is not supported"
- `changelog.md:254`（v0.28.0）"an epoch-0 Certificate or ClientHello injected on the path can no longer … reset the session (`renegotiation()`)"
- `packages/dtls/README.md:90`、`:155`

この結果、**相手が同じトランスポート（同じ 5-tuple / ICE ペア）のまま DTLS を最初から張り直すと、werift は応答しなくなる**。相手のハンドシェイクはタイムアウトし、メディアと DataChannel は止まる。

### 1.2 経緯（git / GitHub から判明）

| 時期 | コミット / PR | 内容 |
| --- | --- | --- |
| 2022-10-24 | `4642916ef`（Koushik Dutta / Scrypted、PR #250「add support for stop/remove tracks」に含まれる） | `DtlsServer` の `client_hello_1` 処理に `if (this.connected) this.renegotiation();` を追加した。`DtlsSocket.renegotiation()`（cipher / dtls / srtp コンテキストの作り直し）を新設した。`RTCDtlsTransport` は `onConnect.subscribe` で SRTP セッションを作り直すように変更した（`updateSrtpSession()`）。 |
| 2022-10-24 | PR #250 のコメント（shinyoshiaki） | 「In the test case "addTrack -> remove first -> addTrack", **Chrome is restarting DTLS** when replacing the removed mLine in the second addTrack, and werift can't handle it」。これがこの対応を入れた直接の理由。当時は transceiver がすべて inactive になると BUNDLE が外れ、m-line を再利用するときに Chrome が DTLS を最初からやり直していた。 |
| 〜v0.27.0 | — | 接続後の epoch-0 ClientHello は `renegotiation()` まで届いていた（旧来の互換が効いていた最後のリリース）。 |
| 2026-11-11 | `03d78bb20`（#811、**v0.28.0** 2026-11-19 に収録） | 接続後に `epoch < remoteEpoch` の handshake record を破棄するようにした（"drop a stale-epoch handshake record after the handshake"）。`server.ts` の `renegotiation()` 呼び出しは残っていたが、epoch-0 ClientHello はそこまで届かなくなった。**実質的に張り直しを受け付けなくなったのは v0.28.0 から。** |
| 2026-08-12（作成）/ 2026-11-27（リリース） | `b646b2484`「fix(dtls): drop post-handshake epoch-0 1.2 handshake (no renegotiation)」。Epic 1 の `52658c757`（DTLS 1.3、#674）にまとめて取り込まれ、**v0.29.0** で出た（`b646b2484` 自体は v0.29.0 の祖先ではない） | サーバーの `renegotiation()` 呼び出しを削除し、接続後の ClientHello を明示的に無視するようにした。理由は、**認証されていない平文 ClientHello 1 つで `renegotiation()` が走り、鍵が消える**こと（"so wire ClientHello cannot force renegotiation() and wipe keys"）。回帰テスト `packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts` を追加した。changelog の Breaking change に記載された。 |
| 2026-11-29 | v0.29.1（#898） | DTLS 1.2 の HelloVerifyRequest cookie を 32 バイトにした（`version(1) ‖ issuedAt(4) ‖ HMAC-SHA256[0:27]`、60 秒有効、`changelog.md:51`）。 |
| 2026-12-01 | v0.29.2（#910 DTLS 1.2 ピア認証） | サーバーはクライアントの CertificateVerify（`certificateRequest: true` のとき）と Finished を検証し、検証してから `connected` / `onConnect` にするようになった（`changelog.md:14`）。`renegotiation()` の後に始めたハンドシェイクも、正しく接続するように直った（`changelog.md:19`、`self12_peer_auth_renegotiation.test.ts`）。これで「後継のハンドシェイクが完了した = 相手が鍵を持つことを証明した」と言えるようになり、本チケットの前提がそろった。 |

つまり「まれにこういう挙動をする相手がいた」の相手は、**2022 年当時の Chrome（m-line を再利用するときに DTLS を張り直すケース）**である。Scrypted の利用（多数の a/v transceiver の追加と削除を繰り返す）で見つかった。

### 1.3 旧実装のセキュリティ上の問題

旧実装（`if (connected) renegotiation()`）は**そのまま再導入してはいけない**。

- **ブラインド DoS**: 接続済みの 5-tuple に、送信元を偽装した平文の epoch-0 ClientHello を 1 つ送るだけで攻撃が成立する。`renegotiation()` が鍵・SRTP・状態を即座に捨て、正規の通信が止まる。cookie の往復もハンドシェイクの完了も要らない。
- RFC 6347 §4.2.8（"Establishing New Associations with Existing Parameters"）に**反する**。この節は次を求めている。
  - 既存の association がある 4-tuple で epoch=0 の ClientHello を受けたら、新しいハンドシェイクを進めてよい（SHOULD）。
  - ただし、相手が到達可能性を示すまでは、**既存の association を壊してはならない（MUST NOT）**。到達可能性を示すとは、cookie 交換を終えるか、検証できる Finished まで含むハンドシェイクを終えることを指す。
  - 正しい Finished を受けたら、epoch が重なる 2 つの association を混同しないよう、古い方を捨てなければならない（MUST）。
  - この到達可能性の要件があるので、off-path / blind の攻撃者は偽の ClientHello で association を壊せない。
- 本当の意味での TLS renegotiation とは別物である。本来の renegotiation は、暗号化された epoch ≥ 1 の ClientHello と、RFC 5746 の `renegotiation_info` による結び付けで行う。今回の対象は、相手が古い association を黙って捨て、同じパラメータで新しい association を始めるケース（peer restart）である。WebRTC スタック（BoringSSL / NSS）は本来の renegotiation を使わない。

### 1.4 結論（方針）

**RFC 6347 §4.2.8 に沿った「同一トランスポート上の新しい association（peer restart）」として再導入する。**

- 偽装された ClientHello では既存の association が壊れないように門を設ける。
- 新しいハンドシェイクが認証まで終わった時点で、初めて乗り換える。ここでの認証は、v0.29.2 の Finished / CertificateVerify 検証と、WebRTC での fingerprint 一致を指す。

---

## 2. 実装すべき変更

### 2.1 `werift-dtls`（DTLS 1.2 サーバー）

1. **cookie のない、または無効な cookie の epoch-0 ClientHello（接続後）**
   - ステートレスな HelloVerifyRequest で応答するだけにする。既存の association の `dtls` / `cipher` / `srtp` / `connected` / 再送タイマー / `remoteEpoch` / record sequence カウンタは一切変えない。develop の HVR はすでに「有効な cookie の前は自分のカウンタを変えず、ClientHello の record sequence を返す」動作をしている（`changelog.md:23`）ので、それに合わせる。
   - 今の `server.ts:364-400` は、`clientHelloCommitted || flight >= 4` のときに cookie のない ClientHello や無効な cookie の ClientHello を無視する。後継のハンドシェイク用には、別の経路で HVR を返す必要がある。
   - cookie は v0.29.1 の 32 バイト形式（`verifyDtls12HelloVerifyCookie` / `mintDtls12HelloVerifyCookie`、`handshake/extensions/cookie.ts`）を使う。
2. **有効な cookie を持つ ClientHello**
   - 新しいハンドシェイクを**後継（successor）のハンドシェイク**として、既存の association とは別のコンテキストで進める。
   - 古い association は、乗り換えるまで application data / SRTP の送受信を続ける。
3. **後継のハンドシェイクが完了したとき**
   - 完了とは次の条件を満たすこと: v0.29.2 の検証（クライアントの Finished と、`certificateRequest` がある場合の CertificateVerify）が通っている。`verifyRemoteCertificate` も通っている。
   - 後継のコンテキストへ原子的に乗り換え、古い association を捨てる（RFC 6347 §4.2.8 の MUST）。
   - 乗り換えを公開イベントで知らせる（例: `onAssociationRestart` / `onReconnect`、custom `Event` クラスを使う）。`onConnect` を 2 回目に発火して代用するかは、既存の購読者への影響を見て決める。購読者の例は `RTCDtlsTransport` の `onConnect.once`（`packages/webrtc/src/transport/dtls.ts:979`）。
4. **後継のハンドシェイクが失敗またはタイムアウトしたとき**
   - 後継を捨てる。古い association はそのまま残し、`onError` / `onClose` も発火しない。
   - 後継側の fatal alert やエラーで、古い association を終わらせてはならない。v0.29.2 で、後継側が送る alert は増えている（`decrypt_error` / `handshake_failure` / `illegal_parameter` など、`changelog.md:14`、`:27`）。これらの alert は後継の範囲にとどめる。
5. **同時に存在できる後継は 1 つまで**
   - 新しい有効な ClientHello が来たら、今の後継を置き換える。再送か別の試行かは `random` などで区別する。
   - 状態を増やす DoS を避けるため、後継のハンドシェイクのタイムアウトと再送回数に上限を設ける。
6. **変えない部分**
   - `associationTornDown`（close / fatal の後）では、今まで通り無視する。
   - DTLS 1.3（`engine13`）と、dual で 1.3 に決まった association は対象外。現状の破棄を維持する（§4 参照）。
   - クライアント側（werift が DTLS client）でも、接続後の epoch-0 handshake の破棄は現状のまま。
   - 公開メソッドの `renegotiation()`（ローカルからのリセット）の意味は変えない。#910 で直した挙動（`self12_peer_auth_renegotiation.test.ts`）を壊さない。
7. **オプション**
   - 例: `DtlsServer` の `acceptPeerRestart?: boolean`。
   - 既定値は `true` を推奨する。旧来の互換を取り戻すことがこのチケットの目的で、上の門があればセキュリティ上の後退にならない。
   - 無効にすれば v0.28.0〜v0.29.2 の挙動（無視）に戻せるようにする。

### 2.2 `werift`（`packages/webrtc`、`RTCDtlsTransport`）

乗り換えのイベントを受けたら、次を行う。

- **fingerprint の再検証**
  - 新しい `remoteCertificate` を、remote description の `a=fingerprint` と照らし合わせて検証する。使うのは `verifyRemoteCertificateFingerprint()`（`dtls.ts:1084-1093`）。
  - 一致しなければ乗り換えない。DTLS 層で後継を確定する前に検証できるフックを持たせるのが望ましい。後継の `verifyRemoteCertificate` オプションにそのまま渡せば、v0.29.2 の「検証してから connect」の順序に乗る。
  - 乗り換えた後に不一致が分かって transport を `failed` にする設計にはしない。
- **SRTP 鍵の入れ直し**
  - `installSrtpKeys()` は、`srtpAccess.keysInstalled` が立つと 1 回しか動かない（`dtls.ts:1095-1106`、`dtls-srtp.ts:50-80`）。association の世代ごとに鍵を入れ直し、SRTP/SRTCP セッション（ROC、replay window）を作り直す。
  - 2022 年の実装の `onConnect.subscribe(() => updateSrtpSession())` に当たる処理を、今の `srtpAccess` / readiness モデル（`peerAuthenticated` / `earlyServerWriteAllowed` の gate、`dtls-application-gate.ts`）に合わせて作る。
- **SCTP / DataChannel**
  - 相手が DTLS を張り直した場合、SCTP association も相手側で作り直されている可能性が高い。
  - 新しい INIT（RFC 9260 §5.2.2 の restart）を受けたときの werift SCTP の挙動を確認し、必要なら対応する。別チケットに切り出してもよい。
  - **確認結果（このチケットでは対応せず、別チケットに切り出す）**: `packages/sctp/src/sctp.ts` の INIT 分岐では、確立後に最初の INIT を送った側（`isServer=false`）は新しい INIT を無視する。受動側（`isServer=true`）は INIT_ACK を返すが、送信側の TSN・ストリームのシーケンス番号・DataChannel を作り直さない。どちらも §5.2.2 の restart になっていない。このチケットの範囲は、両者が既存の SCTP association を維持したまま DTLS だけ張り直すケースまでとし、changelog に明記した。別チケットでは、両 SCTP ロールで新しい INIT を受けたときの association と DataChannel の再確立を実装・検証する。
- `getStats()` の remote certificate / `tlsVersion`、`RTCDtlsTransport.getRemoteCertificates()` などが、新しい association の値を返すようにする。
- SDP のレベルでは、接続中の fingerprint や role を変える description を、今まで通り `InvalidModificationError` で拒否する。該当箇所は `packages/webrtc/src/negotiation/descriptionValidation.ts:224`（fingerprint）と `:121` / `:268`（role）。今回の対象は、SDP 上は同じ fingerprint / role のままで、ワイヤだけで張り直されたケースである。

### 2.3 ドキュメント

- `packages/dtls/README.md` を新しい挙動に書き換える。対象は次の 2 か所。新しい挙動とは、RFC 6347 §4.2.8 に従い、cookie を必須とし、完了まで旧 association を維持すること。
  - `:90`「Wire-initiated renegotiation is not supported after connect」
  - `:155`「… is discarded: it changes neither the peer certificate nor the session (no `renegotiation()`)」
- 関連する節（`:114` の DTLS 1.3 の記述、`:181` / `:184` の Finished の保留と `renegotiation()` の記述）と矛盾しないか確認する。
- `changelog.md` の次のリリースの節（develop の最新は v0.29.2）に、Bug Fix / 挙動変更として記載する。
  - 「v0.28.0（#811）以降、相手の DTLS 張り直しを受け付けていなかった」ことと、v0.29.0 の "Wire renegotiation is not supported" との関係も書く。
  - リリース済みの v0.28.0 / v0.29.0 の項目は書き換えない。
- 公開 API（オプションやイベント）を追加したら、`npm run doc` で再生成し、`npm run doc:check` を通す。

---

## 3. 技術的な実装アプローチ（調査結果）

### 3.1 関係するコード（develop `7556adc12`）

| 場所 | 役割 |
| --- | --- |
| `packages/dtls/src/server.ts:292-305` | `handleHandshakes` の `client_hello_1`。接続後の ClientHello を無視する分岐 |
| `packages/dtls/src/server.ts:364-400` 付近 | cookie のない ClientHello への HVR（`flight2`）、cookie の検証、commit 後の遅れて来た ClientHello の無視 |
| `packages/dtls/src/server.ts:242` | `cookiePeerKey()`。ICE 経路（`authenticated-single-peer`）ではアドレスに結び付けない |
| `packages/dtls/src/server.ts:498-700` 付近 | Flight5 の受信、Flight6（`flight6.keysReady`）、`connected = true`（`:684`） |
| `packages/dtls/src/flight/server/flight6.ts` | v0.29.2 で追加された、CertificateVerify / Finished の検証 |
| `packages/dtls/src/socket.ts:518-575` 付近 | `renegotiation()`。`invalidateLegacy12HandshakeOwnership` / `resetLegacy12RoleHandshake` / `abortLegacy12Flight` / `abortAssociationWaits` / `clearLegacy12EarlyAppData` を呼んだ後、`CipherContext` / `DtlsContext` を作り直す。今は wire からの呼び出し元がない |
| `packages/dtls/src/socket.ts:665-677` | `isAuthenticatedLegacy12Record()`。接続後の epoch-0 handshake を false にする |
| `packages/dtls/src/socket.ts:820-836` | 接続後の epoch-0 handshake と `recordEpoch < remoteEpoch` の破棄 |
| `packages/dtls/src/socket.ts:326-345` | ICE RX generation（`setExpectedRxGeneration` / `isCurrentRxGeneration`） |
| `packages/dtls/src/socket.ts:626`、`:749` | `transport.pinnedPeer`（UDP 経路の return-routability pin） |
| `packages/dtls/src/handshake/extensions/cookie.ts:175-290` | DTLS 1.2 HVR cookie（32 バイト） |
| `packages/dtls/src/server.ts` の `startEngine13()` / `injectDatagram` | dual-version で、受信した ClientHello を別エンジンへ再注入する前例 |
| `packages/webrtc/src/transport/dtls.ts:979`、`:1084-1106` | `onConnect.once`、fingerprint の検証、SRTP 鍵の 1 回限りのインストール |
| `packages/webrtc/src/transport/dtls-srtp.ts:50-80` | `keysInstalled` と、読み書き許可の gate |

### 3.2 推奨する設計: 後継の association を分離する

- `DtlsSocket` の flight は、`this.dtls` / `this.cipher` / `this.srtp` を直接参照している。
- #910 で、ハンドシェイクごとの状態が増えた。具体的には、ハンドラの所有権（`invalidateLegacy12HandshakeOwnership`）、Flight5 / Flight6 の role state、早着した application data の保留（`maxEarlyAppDataRecords` / `Bytes`、2 秒）、ChangeCipherSpec より先に届いた Finished の保留（2 秒）、`message_seq` で切る transcript。
- そのため、既存のインスタンスの中で 2 組のコンテキストを並べて持つのは、影響がさらに大きくなった。
- 推奨案は、dual-version の `engine13` 再注入パターンに倣うこと。**接続後に有効な cookie 付きの ClientHello を受けたら、後継用の内部 `DtlsServer` を作り、データグラムを注入して進める。** 後継の `onConnect` が来たら、次の順に進める。
  1. fingerprint を検証する（フック）。
  2. 親が後継の `cipher` / `dtls` / `srtp` を取り込む（あるいは後継へ受け渡す）。
  3. 古い association を破棄する。
- 後継が保留した早着の application data は、乗り換えた後に親の `onData` へ渡す。乗り換える前に古い association へ漏らしてはならない。
- 後継のインスタンスは、親のフィールド（`@internal` / `private`）として持つ。モジュールスコープに状態を置いてはならない（AGENTS.md）。
- 後継にも、親と同じ RX generation provider を渡す。ICE restart で世代が変わったら、後継も捨てる。
- `packages/dtls/src/engine/v1_3` には手を入れない（多段継承禁止の対象）。

### 3.3 受信の振り分け（epoch の重なり）

- 後継のハンドシェイク中は、相手からの epoch-0 handshake を後継へ渡す。epoch ≥ 1 の record は、まず古い association へ渡す。
- 後継が ChangeCipherSpec を受けた後は、相手の epoch-1 record が古い association のものか新しい association のものか、epoch だけでは区別できない。後継の鍵で先に復号を試し、失敗したら古い鍵で試すなど、AEAD の認証で振り分ける。
- 乗り換えた後は、古い鍵を捨てる。これは RFC 6347 §4.2.8 にある「overlapping epochs の混同を避ける」の要件である。
- record sequence は、後継の `DtlsContext` がすべての epoch で 0 から数える（`changelog.md:21`）。相手（BoringSSL / NSS）は replay window を持つので、乗り換えた後に古い association の番号を引き継いだり、再利用したりしてはならない。
- 到達可能性の証明について:
  - ICE 経路（`peerIdentityMode: "authenticated-single-peer"`）の cookie はアドレスに結び付かない。このため、cookie の往復だけでは到達可能性の証明が弱い。WebRTC の経路では、**ハンドシェイク完了（v0.29.2 の検証）+ fingerprint 一致**を乗り換えの条件にする。cookie は、状態を増やさないための門として扱う。
  - UDP 経路では、`pinnedPeer` と異なる送信元からの ClientHello は、今まで通り後継を作らない。

### 3.4 まず確認すること（実装前）

- **2022 年の Chrome の挙動が今も起きるか**を確かめる。
  - 対象: `e2e/tests/mediachannel/removeTrack.test.ts` の `mediachannel_addtrack_removefirst_addtrack` と `mediachannel_removetrack_addtrack`。特に `_aggressive` を見る（Issue #705 の `mLineReuse: "aggressive"`。inactive を port 0 で拒否するので、Chromium は同じ m-line を再利用する）。
  - 方法: `DEBUG=werift*` を付けて単体で実行する。`DTLS 1.2: drop unauthenticated handshake record` または `ignore ClientHello after connected (no wire renegotiation)` が出るかを見る。
  - 出れば、そのテストが今回の回帰テストの土台になる。出なければ、今の Chrome はこの経路では張り直さないので、§5 の Chrome E2E は不要と記録する。
- 他の相手の例: 証明書を永続化した組み込み機器やゲートウェイがプロセスを再起動し、同じ 5-tuple / ICE 資格情報のまま DTLS を張り直すケース。証明書が変わった場合は、fingerprint が一致しないので乗り換えないのが正しい挙動になる。
- RFC 9147（DTLS 1.3）に同じ趣旨の節があるかを確認し、1.3 の対応を別チケットにするか判断する。

---

## 4. 制約・注意点

- **旧実装（即座に `renegotiation()`）はそのまま戻さない。** 偽の ClientHello で鍵が消える問題（v0.28.0 #811 / v0.29.0 `b646b2484`）を再発させない。
- 今の不変条件は、「**認証が完了するまで**状態を変えない」という形で維持する。
  - 対象は `self12_post_hs_epoch0_handshake.test.ts` が守っている不変条件である（偽装されたピアの epoch-0 handshake は状態を変えない。dual で 1.2 に決まった後の epoch-0 HS は何もしない）。
  - テスト名と期待値は、新しい仕様に合わせて直す。
- #910 の不変条件を崩さない。
  - 後継は v0.29.2 の検証をすべて通る。
  - 後継が保留したデータは、検証の前には `onData` へ渡らない。
  - `verifyRemoteCertificate` は後継のハンドシェイクで 1 回だけ呼ぶ。
  - `self12_peer_auth_*.test.ts` を壊さない。
- `associationTornDown` の後の再接続は禁止のまま（README の lifecycle の表、`renegotiation()` 冒頭の不変条件）。
- 後継のハンドシェイクのエラーで、親の `onError` / `onClose` / `RTCDtlsTransport.state` を変えてはならない。
- 状態はインスタンスに持つ。モジュールスコープに `let` や `Map` を置かない（`packages/webrtc/tests/moduleState.test.ts`）。`enum` やパラメータプロパティも使わない（`erasableSyntaxOnly`）。
- WPT 専用の厳格な挙動を入れる場合は、`packages/webrtc/tools/wpt-runner/*` のラッパーに閉じ込める。
- 対象外のもの: DTLS 1.3、DTLS client 側、本来の（暗号化された）renegotiation、SDP で fingerprint / role を変える再交渉。必要なら別チケットにする。
- 作業ツリーでは checkout / reset / stash をしない。比較には `git worktree add --detach` を使う（AGENTS.md）。

---

## 5. 完了条件

### 5.1 機能

- [ ] 接続後、cookie のない epoch-0 ClientHello には HelloVerifyRequest だけを返す。既存の association（送受信、`remoteCertificate`、`exportKeyingMaterial()`、record sequence）は変わらない。
- [ ] 有効な cookie 付きの ClientHello から始まった後継のハンドシェイクが完了すると、新しい association に乗り換わる。乗り換えのイベントは 1 回だけ発火する。乗り換えた後、新しい鍵で application data を送受信できる。
- [ ] 後継のハンドシェイクが失敗またはタイムアウトしても、古い association はそのまま使え、`onError` / `onClose` は発火しない。失敗の例: 途中で止める、不正な Finished、不正な CertificateVerify、alert。
- [ ] 送信元を偽装した ClientHello（別アドレス、または ICE 経路で cookie を持たないもの）では、状態が変わらない。
- [ ] `associationTornDown` の後、および DTLS 1.3 の association では、今まで通り無視する。
- [ ] オプションで無効にすると、v0.29.2 と同じく無視する。
- [ ] `werift`: 相手が同じ fingerprint のまま DTLS を張り直すと、SRTP 鍵が入れ直され、メディアの送受信が回復する。fingerprint が一致しない場合は乗り換えず、既存の接続を維持する。

### 5.2 テスト（Arrange / Act / Assert、日本語コメント、共通の Arrange はテスト領域ごとに 1 つのユーティリティファイルにまとめる）

- [ ] `packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts` を新しい仕様に合わせて更新し、次のケースを追加する: 正規の peer restart（同じ証明書と別の証明書）、cookie なし、偽装、後継の途中停止、`certificateRequest` あり、後継中の ICE RX generation の変化。共通の準備は `packages/dtls/tests/utils.ts` の `createDtlsPair` / `observeDtlsPair` / `createHandshakeTamper` を使う。
- [ ] `self12_peer_auth_*.test.ts`（特に `_renegotiation` / `_finished` / `_generation`）が変更なしで通ること。
- [ ] `packages/webrtc` の統合テスト: 接続済みの 2 つの `RTCPeerConnection` のうち片方の DTLS を、同じトランスポート上で張り直す。RTP と DataChannel が回復すること（DataChannel は SCTP の対応範囲に応じて）。
- [ ] §3.4 の Chrome E2E で張り直しが起きる場合、その E2E が通ること（`npm run e2e` は対象のファイルから実行する）。

### 5.3 検証コマンド

- [ ] `cd packages/dtls && npm test`、`npm run type`
- [ ] `npm run test:small`（`packages/webrtc` にも変更があり、パッケージをまたぐため）
- [ ] `packages/dtls/tests/pbt`（`handshake` / `helloVerifyRequest` / `tamper` など）に性質を追加または変更した場合は、`npm run pbt:deep --workspace packages/dtls`
- [ ] 公開 API を追加した場合は、`npm run doc` → `npm run doc:check`
- [ ] `npm run format`
- [ ] ブラウザとの相互接続に影響するので、`npm run e2e` の該当テスト（`mediachannel_removeTrack` 系）

### 5.4 ドキュメント

- [ ] `packages/dtls/README.md`（`:90`、`:155`）と `changelog.md`（次のリリースの節）を更新する。
- [ ] `packages/dtls/AGENTS.md` / `packages/webrtc/AGENTS.md` の検証手順や不変条件の記述が変わる場合は、同じ変更の中で更新する。

---

## 6. 受け入れテスト

`packages/webrtc/tests/transport/dtlsPeerRestart.acceptance.test.ts`（3 件、約 2 秒）。共通の準備は `packages/webrtc/tests/transport/dtlsPeerRestartUtils.ts` にまとめ、`dtlsPeerRestart.test.ts` も同じものを使う。実際の `RTCPeerConnection` 2 つを loopback の ICE でつなぎ、張り直しは同じ ICE ペア上の本物の `DtlsClient` のハンドシェイクで行う。

目的（Before → After）:

- 5.1章: 相手が同じ fingerprint のまま DTLS 1.2 を張り直すと、修正前はサーバーが無視して相手がタイムアウトしていた。修正後は新しい鍵に乗り換わり、RTP と DataChannel の双方向メッセージが届き続ける。
- 1.3章・4章: 経路上の誰でも送れる cookie なしの ClientHello では、接続中の鍵・SRTP セッション・状態が変わらず、メディアとデータが流れ続ける（v0.27 以前のように鍵が消えない）。
- 2.2章: `a=fingerprint` と一致しない証明書での張り直しには乗り換えず、サーバー側の鍵と状態は変わらない。

検出力（実装を 1 か所ずつ壊して対象ファイルを実行し、元に戻した。`src` に差分が残らないことを確認済み）:

| 壊した箇所 | 落ちた件 |
| --- | --- |
| `acceptsPeerRestart()` を常に false（v0.28.0〜v0.29.4 の挙動） | 5.1章、2.2章（張り直しに応答せずタイムアウト） |
| `completePeerRestart` で `adoptLegacy12Association` を呼ばない | 5.1章 |
| `RTCDtlsTransport` の `onPeerRestart` 購読（SRTP の入れ直し）を外す | 5.1章（張り直し後に RTP が届かない） |
| 接続後の ClientHello で即 `renegotiation()`（v0.27 以前の挙動） | 1.3章・4章、2.2章 |
| 後継の `verifyRemoteCertificate` を外す | 2.2章 |

修正前のリビジョン（develop `9d8214913`、v0.29.4）を一時 worktree で実行した結果: 5.1章と 2.2章が落ちた（張り直しに応答しないためタイムアウト）。1.3章・4章は通った。v0.28.0 以降は接続後の ClientHello を捨てていたためで、この件は v0.27 以前の挙動への後退を検出する役割を持つ（上の表の 4 行目）。

10 回続けて実行し、すべて通った。期待（各章の文）は実装と食い違わず、Assert は変えていない。
