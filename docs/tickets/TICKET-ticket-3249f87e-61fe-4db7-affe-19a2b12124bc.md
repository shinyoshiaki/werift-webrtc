# [DTLS 1.3] X25519MLKEM768によるハイブリッド耐量子鍵交換を実装する（#572）

Refs #572, #876。既存のWebRTC仕様への違反を直すものではなく、互換性を保ったままopt-inで機能を拡張する。

> **調査基準リビジョン**: `origin/develop` = `099c81408`（2026-12-01 時点）。
> このチケットブランチは `f5917590b` から分岐しているため、PR #910（DTLS 1.2 peer authentication, ticket 7c150f1d）などの develop の変更を含んでいない。
> **実装の前に develop を取り込むこと。** 以下の行番号はすべて develop 側の値。

---

## 1. 目的と背景

### 背景
- 元Issue #572 は耐量子暗号（PQC）への対応を求めている。
- PR #876 で DTLS 1.3 は opt-in 実装済み（`protocolVersions: ["1.3"]`）。ただし同PRで耐量子鍵交換は対象外と明記されている。
- develop の鍵交換は従来方式だけである。
  - `packages/dtls/src/cipher/const.ts`: `NamedCurveAlgorithm = { x25519_29, secp256r1_23 }`
  - DTLS 1.3 のデフォルトグループは X25519 → P-256（`engine/v1_3/connection-base.ts:442-445`）。
  - develop の `const.ts` に追加された `MAX_PEER_RSA_KEY_BITS` や `cipher/signature12.ts`（PR #910）は、署名・認証側の変更であり、鍵交換には関係しない。
- IETF はハイブリッド鍵交換グループ X25519MLKEM768（codepoint `0x11EC` = 4588）を定めている（ticket 記載の RFC 10024。元の draft は `draft-ietf-tls-ecdhe-mlkem`）。Chrome / Firefox / Cloudflare などの TLS 1.3 では事実上の標準になっている。

### 目的
- DTLS 1.3 の鍵確立を「X25519 + ML-KEM-768」のハイブリッドにし、harvest-now-decrypt-later（今通信を保存し、将来の量子計算機で復号する攻撃）への耐性を上げる。
- 鍵交換だけを耐量子化する。**証明書署名・CertificateVerify・DTLS fingerprint 認証は従来の RSA / ECDSA のまま**で、能動的な量子攻撃者に対する認証の耐量子性は提供しない。この点をドキュメントに明記する。
- DTLS 1.2・SRTP protection profile・デフォルト挙動（DTLS 1.2 のみ、1.3 は opt-in）は一切変えない。

---

## 2. 仕様要点（実装の正）

| 項目 | 値 |
| --- | --- |
| NamedGroup | `X25519MLKEM768` = `0x11EC` |
| Client key_share (`key_exchange`) | ML-KEM-768 encapsulation key (1184 B) ‖ X25519 public (32 B) = **1216 B** |
| Server key_share (`key_exchange`) | ML-KEM-768 ciphertext (1088 B) ‖ X25519 public (32 B) = **1120 B** |
| 共有秘密（TLS 1.3 key schedule への IKM） | ML-KEM shared secret (32 B) ‖ X25519 shared secret (32 B) = **64 B** |
| 並び順 | **X25519MLKEM768 だけ ML-KEM が先**。`SecP256r1MLKEM768` (0x11EB) などは ECDHE が先なので、実装時に取り違えないこと |

検証要件:
- client / server それぞれの `key_exchange` 長が上表と一致しないものは `illegal_parameter` で拒否する。
- server は client の encapsulation key に FIPS 203 §7.2 の modulus check をかけ、失敗したら `illegal_parameter` で拒否する。Node の `createPublicKey(raw-public)` は不正な鍵を `Invalid key data` で拒否する（後述の実測を参照）。
- X25519 部分にも、既存と同じ all-zero / low-order の拒否を適用する（`cipher/prf.ts` の `prfPreMasterSecret`）。
- ML-KEM の decapsulation は implicit rejection なので、不正な ciphertext でも例外にならず、別の 32 B が返る。その結果 Finished 検証で `decrypt_error` / 失敗になることをテストで確認する（長さ不正は事前に拒否する）。
- 1 回の handshake の中で、ML-KEM の鍵ペアは 1 回しか使わない（HRR 後も含めて再利用しない）。

---

## 3. 調査結果（コードベース）

### 3.1 現状の鍵交換経路（DTLS 1.3）
| 箇所 | 現状 | 必要な変更 |
| --- | --- | --- |
| `src/handshake/extensions/keyShare.ts:16` `expectedKeyExchangeLength` | X25519=32, P-256=65 のみ。未知のグループは長さを検査しない | `0x11EC` を追加する。client は 1216、server は 1120 と**方向ごとに長さが異なる**ので、`fromClientData`（:76）/ `fromServerData`（:104）側から方向を渡す |
| `src/cipher/namedCurve.ts` `generateKeyPair` / `src/cipher/prf.ts:35` `prfPreMasterSecret` | 両者が対称な ECDH（鍵ペア + 相手の公開鍵 → 共有秘密）を前提にしている | KEM は非対称（server は鍵ペアを作らず encapsulate する）ため、1.3 用に別の抽象が必要。§4.2 参照 |
| `engine/v1_3/connection-base.ts:121-123,442-452` | `localKeyPair` / `selectedGroup` を ECDH の鍵ペアとして保持し、constructor で `groups[0]` から生成する | 「client の鍵交換状態（秘密鍵）」と「server の応答」に分ける。hybrid では constructor で生成しない（1.2 経路や server 側で無駄な ML-KEM keygen を避ける） |
| `engine/v1_3/flight/client/flight1.ts:36,73,106` | CH の key_share は単一エントリ（`initialKeyShareGroups = [selectedGroup]`） | hybrid と X25519 の 2 share 送出に対応する（§4.3） |
| `engine/v1_3/flight/client/flight4.ts:142-240` | HRR の selected_group 検証と、SH の `server_share.group === selectedGroup` 検証のあと ECDH | 複数 share を送ったなら、SH の group は送った share のどれかと一致すればよい。一致した group の状態で decapsulate + ECDH する |
| `engine/v1_3/flight/server/flight4.ts:175-396` | supported_groups ∩ server groups から、**client の share 順で最初に一致したもの**を選ぶ。その後 `generateKeyPair(selectedGroup)` | 選択規則を **server の優先順位** で決める（ダウングレード耐性。§4.3）。hybrid では encapsulate で server share と共有秘密を同時に作る |
| `engine/v1_3/flight/server/flight4.ts:452-490` `sendServerFlight` | SH 送出時に `prfPreMasterSecret` を呼ぶ | 事前に計算済みの共有秘密を使う |
| `engine/v1_3/flight/server/flight2.ts` / `handshake/extensions/cookie.ts` | HRR の selected_group を cookie に埋め込み、CH2 の key_share を単一エントリとして検証する | group 値が 0x11EC になるだけで、構造は流用できる。CH2 で 1216 B の share が 1 エントリだけ来ることをテストする |
| `engine/v1_3/connection.ts:426-450` `primeFromSentClientHello` | dual-stack（1.2/1.3 同時 offer）の client が、送信済み CH と ECDH の鍵ペア（Buffer）を 1.3 engine に引き継ぐ | ML-KEM の秘密鍵（KeyObject、または `raw-seed` 64 B）も引き継げるよう `DualResumeClientHello` を拡張する |
| `client.ts:800-960`（dual CH 生成） | `named[0]` で `generateKeyPair` し、単一の key_share と `keyPair.{publicKey,privateKey}`（Buffer）を作って 1.3 engine に渡す。デフォルトのリストは :894 付近 | hybrid のときは 2 share の生成と ML-KEM 秘密鍵の受け渡しに対応する。1.2 にフォールバックしたら秘密鍵を破棄する |
| `client.ts:178-269` `shareEpoch0RecordSequence`（develop で追加） | dual-stack client が epoch-0 の record 番号を 1.2 と 1.3 engine で共有し、番号を戻せないようにしている（`Epoch0RecordSequence.use`） | hybrid CH は断片が増えて epoch-0 record を多く消費する。1.2 へのフォールバックや HRR 再送でも番号が単調増加することを確認する（§3.3） |
| `engine/v1_3/record-rx.ts:308` | `illegal_parameter|...|key_share` のエラー文言で alert を分類している | 新しいエラー文言（ML-KEM 長さ不正・modulus check 失敗）が `illegal_parameter` に分類されることを確認する |
| `src/socket.ts:2285-2288` `namedGroups?: readonly NamedCurveAlgorithms[]` | DTLS 1.3 のグループ優先順位を指定する公開オプション。`client.ts:205,1241` と `server.ts:99` から engine の `groups` に渡る | 型を広げる（§4.1） |

### 3.2 DTLS 1.2 への漏れに注意
- `NamedCurveAlgorithmList = Object.values(NamedCurveAlgorithm)` を DTLS 1.2 の `supported_elliptic_curves` 送出（`socket.ts:1657`）と server の曲線選択（`flight/server/commitClientHello.ts:65,133`）で使っている。
- **`NamedCurveAlgorithm` に 0x11EC を足すと、DTLS 1.2 の ClientHello が hybrid を広告してしまう。** 1.3 専用の定数（例: `NamedGroup13` / `HybridNamedGroup`）に分けるか、1.2 側を明示的なリストに固定する。DTLS 1.2 の回帰テストで wire bytes が変わらないことを確認する。

### 3.3 サイズ・断片化
- 実測の目安: 現行の 1.3 ClientHello に 1216+4 B が加わる。hybrid と X25519 の 2 share なら、さらに +36 B で **約 1.5 KB**。デフォルト MTU は `carrier/direct.ts:12` の `DEFAULT_MTU = 1200`。
  → **ClientHello は必ず 2 datagram 以上に断片化される。** 現状 1.3 の CH は通常 1 datagram に収まっているため、断片化された CH1 を受ける経路が十分にテストされていない可能性が高い。
- 確認すべき経路:
  - DTLS 1.3 server の pre-association / 送信元アドレス検証前の CH 再組み立て（`server.ts:249-312` の assembled → `selectVersionFromClientHello`（:185）、`self13_server_preauth_dos.test.ts` の DoS 上限との整合）。
  - epoch-0 の record 番号: develop では `engine/v1_3/epoch0-record-sequence.ts` に集約され、`nextEpoch0RecordSequence`（`flight-tx.ts:971`）経由でしか採番しない（`engine/v1_3/AGENTS.md` Do 5）。断片化した CH / SH の送信と再送でも、独自のカウンタを持たずにこの API を使う。既存の `self12_peer_auth_boundaries.test.ts` の「dual-stack client [1.3, 1.2] with mtu=60 … never reuses an epoch-0 record number」と同じ観点で hybrid 版を追加する。
  - dual server（1.2/1.3 同時待ち受け）の version 選択前の再組み立て。
  - `engine/v1_3/types.ts:35-37`（`MAX_FRAGMENT_BUFFER_MESSAGES = 8` / `MAX_FRAGMENT_BUFFER_BYTES = 128 KiB` / `MAX_FRAGMENTS_PER_MESSAGE = 64`）の上限内に収まること。
  - 断片の一部が失われたときの CH 再送。RFC 9147 の ACK による部分再送を含む。
  - cookie HRR を有効にした場合、CH1（約 1.5 KB × 2 断片）→ HRR（小）→ CH2（約 1.5 KB）となる。
  - anti-amplification: server の応答（SH 1120 B share + 暗号化 flight）は、断片化された CH の合計バイト数に対して 3 倍上限（`anti_amp.test.ts`）を満たすか。
- SH も 1120 B share を含むため、ServerHello 単体で 1200 B MTU に近い（または超える）。`flight-tx.ts:27` `spedNotifySources`（SH を最初の暗号化 datagram に同梱する処理）と、SH 自体の断片化を確認する。

### 3.4 SPED（DTLS-in-STUN, draft-hancke-webrtc-sped-00）
- `packages/ice/src/sped/draft00/constants.ts`: `SPED_OUTER_MTU = 1200`（STUN の外側の上限）。
- SPED は CH / SH を STUN Binding に載せ、断片を L1 として運ぶ（`engine/v1_3/flight-tx.ts:27` `spedNotifySources`、:332 `refragmentPendingFlightIfNeeded`、:349 `publishSpedNotifyFlight`）。hybrid では CH / SH ともに複数断片になる。SPED が複数断片を正しく運べるか、運べない場合は通常の DTLS に明示的にフォールバックするかを決め、テストで固定する。
- 方針案: SPED + hybrid が成立しない場合は黙ってダウングレードせず、(a) SPED を使わず通常の DTLS で hybrid を使う、(b) 設定時にエラーにする、のどちらかを仕様化する。`webrtc/src/api/peerConfig.ts:1087` の SPED 検証（`sped` には DTLS 1.3 が必要、など）と同じ場所で行う。

### 3.5 Node.js ランタイム（実測: Node v24.18.0 / OpenSSL 3.5.7。2026-12-01 時点、develop でも `engines` と CI matrix は変わっていない）
- `crypto.generateKeyPairSync("ml-kem-768")`、`crypto.encapsulate(publicKey)` → `{ sharedKey (32B), ciphertext (1088B) }`、`crypto.decapsulate(privateKey, ct)` → 32B：すべて動作し、共有秘密は一致した。
- `publicKey.export({ format: "raw-public" })` = 1184 B。`createPublicKey({ key, format: "raw-public", asymmetricKeyType: "ml-kem-768" })` で raw から import できる。
- 係数を 0xFFF 超にした不正な encapsulation key は import 時に `Invalid key data` で**拒否された**（modulus check 相当）。
- ciphertext 長が不正（1087 B）だと decapsulate は例外。値だけ不正（1088 B のゴミ）だと implicit rejection で 32 B を返す。
- 秘密鍵は `export({ format: "raw-seed" })` で 64 B の seed になる（dual-stack の引き継ぎに使える）。
- WebCrypto の `subtle.encapsulateBits` / `decapsulateBits` も存在する。ただし既存コードは `node:crypto` の同期 API で統一しているので、そちらを使う。
- **サポート範囲**: リポジトリの `engines` は `node >= 22`、devEngines は `>= 22.18.0`、CI は Node 24.x / 26.x。`crypto.encapsulate` は Node 24.7 系で追加され、OpenSSL 3.5 以上が必要。**Node 22 と、OpenSSL < 3.5 の共有ライブラリでビルドされた Node では使えない。**
- 方針: 独自実装や pure JS の ML-KEM（例: `@noble/post-quantum`）は追加しない。`node:crypto` だけを使い、機能検出関数（例: `isX25519MLKEM768Supported()`）を `packages/dtls` から export する。検出は `typeof encapsulate === "function"` かつ `generateKeyPairSync("ml-kem-768")` が成功すること。結果をモジュールスコープにキャッシュすると AGENTS.md の module state 規約に触れるため、毎回判定するか、process-wide であることをコメントで明示する。

### 3.6 相互運用先（実装時に要確認。TLS 1.3 での対応を DTLS 1.3 での対応と同一視しない）
| 実装 | 想定 | 確認事項 |
| --- | --- | --- |
| BoringSSL（既存の P0 interop ハーネス） | `SSL_GROUP_X25519_MLKEM768` (0x11EC) を持つ | 固定 revision `a204be27…`（`packages/dtls/tools/boringssl-dtls13/BORINGSSL_REVISION`。develop でも変更なし）で、**DTLS 1.3 でも** hybrid を negotiate できるか。`tools/boringssl-dtls13/native/dtls13_echo.c:148-179` は X25519 を固定・検証しているので、groups リストと期待グループを引数か環境変数で指定できるようにする |
| Chromium / libwebrtc | TLS では X25519MLKEM768 がデフォルト。WebRTC の DTLS 1.3 と PQC は field trial（例: `WebRTC-EnableDtlsPqc` 系）で段階的に導入中と見られる | 実際の Chrome バージョンと flag 名、デフォルトかどうかを確認する。確認できなければ E2E は「Chrome 側が hybrid を出さない場合は X25519 にフォールバックすること」の回帰に限定する |
| Firefox (NSS) | NSS は DTLS 1.3 と mlkem768x25519 を持つ。WebRTC 向けの pref 有無は要確認 | `e2e` の Firefox job で negotiate されたグループを観測できるか |
| OpenSSL | 3.5 は TLS 1.3 の hybrid に対応。DTLS 1.3 は 3.5 時点で未対応のはず | DTLS 1.3 interop の対象外であることを明記する。DTLS 1.2 の E2E（`client_dual_openssl.test.ts`）に影響しないこと |

---

## 4. 実装内容

### 4.1 公開 API / 設定
- **`packages/dtls`**
  - `X25519MLKEM768 = 0x11EC` を 1.3 専用のグループ定数として追加する（`NamedCurveAlgorithm` には入れない。§3.2）。
  - `namedGroups` の型を `readonly (NamedCurveAlgorithms | Tls13HybridGroups)[]` 相当に広げる。デフォルト（未指定）は従来どおり `[X25519, P-256]` のままにする（**デフォルトは変えない**）。
  - opt-in の例:
    - 優先（フォールバックあり）: `namedGroups: [X25519MLKEM768, X25519, P-256]`
    - 必須（ダウングレード禁止）: `namedGroups: [X25519MLKEM768]` → hybrid 非対応の peer とは `handshake_failure` で失敗する。
  - 未対応ランタイムで 0x11EC を指定したら、`DtlsClient` / `DtlsServer` の構築時に**明示的なエラー**にする。黙って除外しない。除外したい利用者は、機能検出関数を見て自分でリストを組む。
  - 交渉結果を観測できる getter（例: `DtlsSocket.negotiatedGroup` / ログ）を追加する。
- **`packages/webrtc`**
  - `PeerConfig.dtls` に `namedGroups`（あるいは `keyExchange: "classic" | "hybrid-preferred" | "hybrid-required"` のような高水準オプション。どちらにするか API レビューで決める）を追加する。
    - 型は `transport/dtls-types.ts` の `DtlsTransportConfig` に足し、`secureTransportManager.ts:295-300` で DTLS に渡す。
    - develop で追加された `dtls.maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`（`peerConfig.ts:285-300`、検証は :1062-1108、テストは `tests/integrate/dtlsEarlyAppDataLimits.test.ts`）と同じ流儀にそろえる。つまり「constructor と `setConfiguration()` で検証し、不正なら throw する」「DTLS transport ができた後は変更不可」。
  - `dtls.protocolVersions` に `"1.3"` がないのに hybrid を指定した場合は、SPED と同様に constructor / `setConfiguration()` で設定エラーにする（`peerConfig.ts:654` の 1.3 判定と :1087 の SPED 検証のパターンを踏襲）。
  - `getStats()` の transport stats（`transport/dtls-stats.ts:117-118`）で交渉されたグループを確認できるようにする。W3C webrtc-stats に該当フィールド（`tlsGroup` 等）があるか確認する。無ければ werift 独自である旨を doc に書く。

### 4.2 鍵交換の抽象化（`src/cipher/tls13/` 配下に新設）
ECDH と KEM を統一的に扱う 3 段の関数インターフェースを用意し、v1_3 の flight から `generateKeyPair` / `prfPreMasterSecret` を直接呼ばないようにする。

```ts
// イメージ（名前は実装時に決める）
clientKeyShare(group) -> { group, keyExchange: Buffer, secret: ClientKeyShareSecret }
serverKeyShare(group, clientKeyExchange) -> { keyExchange: Buffer, sharedSecret: Buffer }   // ECDH: 鍵生成+DH / hybrid: encaps+DH
clientSharedSecret(secret, serverKeyExchange) -> Buffer                                       // ECDH: DH / hybrid: decaps+DH
```
- X25519 / P-256 は既存の `generateKeyPair` / `prfPreMasterSecret` をラップするだけにし、wire と挙動を変えない。
- hybrid は `node:crypto` の ML-KEM API と既存の X25519 処理を組み合わせる。連結順は `mlkem ‖ x25519` とする。
- 状態は connection のフィールドに持つ（module scope 禁止）。handshake 完了後や close 時は秘密鍵への参照を捨てる。
- `engine/v1_3/host.ts`（`Dtls13HostMethods`）と `README.md` の配置図を合わせて更新する。継承は追加しない（`engine/v1_3/AGENTS.md`）。epoch-0 の採番は `nextEpoch0RecordSequence` だけを使う（同 Do 5）。

### 4.3 ネゴシエーション
- **client**: `namedGroups` の先頭が hybrid で、後続に従来グループがあるときは、**hybrid + 次点の従来グループ（通常 X25519）の 2 share** を初回 CH に載せ、非対応 server との HRR 往復を避ける（Chrome の TLS と同じ方針）。`initialKeyShareGroups` を複数対応にし、HRR の selected_group がそのどれかと一致したら拒否する既存規則（`client/flight4.ts:153`）を維持する。
  - 2 share にするかは option で切り替えてもよい。初版は「必須モードなら hybrid 1 share、優先モードなら 2 share」を推奨とする。
- **server**: 選択を「client の share 順」から「**server の `groups` 優先順位で、client の supported_groups と共通かつ share があるもの**」に変える。共通部分に hybrid があるのに share がない場合は、hybrid を selected_group にした HRR を返す（server が hybrid を優先するとき）。既存の X25519/P-256 の組み合わせで選ばれるグループが変わらないことを回帰テストで固定する。
- **ダウングレード**: TLS 1.3 では supported_groups / key_share が transcript に含まれるため、経路上で改ざんすれば Finished が不一致になる。ただし必須モードは「X25519 しか持たない peer とは繋がない」という意思表示として提供し、黙って従来方式で接続しないことを保証する。
- HRR / cookie / transcript (`message_hash`) / Finished / alert は既存の 1.3 実装をそのまま使い、0x11EC を通すテストを足す。

### 4.4 ドキュメント
- `packages/dtls/README.md` の「DTLS 1.3 (opt-in)」節: 設定例、必須/優先モード、ランタイム要件（Node ≥ 24.7 かつ OpenSSL ≥ 3.5。Node 22 は非対応）、交渉グループの確認方法、**署名・認証は従来方式のまま**であること、CH が断片化されて大きくなること（MTU / SPED への影響）。
- `packages/webrtc` の `PeerConfig` JSDoc と README、`changelog.md`。
- 公開 API の変更があるので `npm run doc` で再生成し、`npm run doc:check` を通す。
- `packages/dtls/tests/e2e/boringssl/README.md`（hybrid の interop 手順と結果）。

---

## 5. 制約・注意点

- **デフォルト挙動は不変**: DTLS 1.2 がデフォルトで 1.3 は opt-in、1.3 のデフォルトグループも X25519 → P-256 のまま。hybrid は明示的に指定したときだけ有効になる。
- DTLS 1.2 の wire（supported_elliptic_curves など）と SRTP protection profile を変えない（§3.2）。
- 独自の暗号プリミティブは書かない。`node:crypto` 以外の PQC 依存も追加しない。
- AGENTS.md の規約:
  - TypeScript は erasable syntax のみ（`enum` 禁止で `as const` + 同名 union）。
  - module scope に状態を持たない（`moduleState.test.ts`）。
  - v1_3 に多段継承を入れない。
  - テストは AAA 形式とし、Act / Assert に日本語コメントを付ける。
- `engines: node >= 22` は据え置きの想定。Node 22 では hybrid を指定すると構築時エラーになり、既存機能は動く。CI（24.x / 26.x）では hybrid テストを常時実行し、非対応ランタイム向けには機能検出で skip するのではなく「明示エラーになること」を確認するテストを書く。検出関数を差し替えられる test seam は options 経由で渡す。
- 性能: ML-KEM-768 の keygen / encaps / decaps は 1 回あたりサブミリ秒程度の想定だが、server の pre-auth で CH ごとに encapsulate すると DoS の増幅源になりうる。cookie HRR 有効時は検証済みの CH2 でだけ鍵交換すること（既存フローと同じ）を確認する。
- 断片化された CH1 を受ける pre-auth 経路は DoS 上限の影響を受けやすい。上限を緩める場合は根拠をテストで示す。
- 量子耐性があるのは鍵交換だけで、証明書（RSA / ECDSA P-256）と SDP fingerprint による認証は従来のまま。誤解を招く表現（「量子安全な WebRTC」など）を doc で使わない。
- 規格の参照は、実装時に RFC 番号 / IANA 登録 / codepoint（0x11EC）と連結順を一次資料で再確認してから doc に書く。

---

## 6. テスト計画

既存の配置規約に従う（`packages/dtls/tests/...`、共通 Arrange は `tests/utils.ts` / `fixture.ts` 系の 1 ファイルに集約する）。

### 6.1 単体テスト（`tests/cipher/tls13/`, `tests/handshake/`）
- client share 1216 B / server share 1120 B の serialize / parse ラウンドトリップ。
- 長さ不正（±1 B、0 B、client 長の share を server 方向で使う、またその逆）を `illegal_parameter` で拒否する。
- ML-KEM 部分の modulus check 違反、X25519 部分の all-zero をそれぞれ拒否する。
- client / server の共有秘密（64 B）が一致し、連結順が `mlkem ‖ x25519` であること（ML-KEM の共有秘密を個別に取り出して比較する）。
- 不正な ciphertext（長さは正しい）でも例外は出ず、両端の共有秘密が不一致になること。
- 既存グループ（X25519 / P-256）の抽象化前後で出力が一致すること。

### 6.2 werift 同士の E2E（`tests/e2e/self13_hybrid*.test.ts`）
- 双方 hybrid 優先: 0x11EC が交渉され、アプリケーションデータが往復する。
- client hybrid 優先 × server 従来のみ: 2 share の X25519 で HRR なしで成立し、交渉グループが X25519 になる。
- client hybrid 1 share × server 従来のみ: group HRR → X25519 で成立する。
- client hybrid 必須 × server 従来のみ: `handshake_failure` で明示的に失敗する。
- server hybrid 必須 × client 従来のみ: 失敗する。
- client 従来 × server hybrid 優先: X25519 になり、従来と同じ挙動であること。
- server が hybrid を優先し、client が X25519 の share だけ送り supported_groups に hybrid がある場合: hybrid を選ぶ HRR になること。
- cookie HRR（`addressValidation: "dtls-cookie"`）+ hybrid: CH1 / CH2 の断片化を含めて成立し、cookie に selected_group = 0x11EC が入ること。
- HRR を 2 回要求されたら拒否するなど、既存の HRR 規則が hybrid でも有効であること。
- 断片化: MTU 1200 / より小さい MTU で CH / SH が分割され、断片の順序逆転・重複・一部ロスがあっても完了すること（`self13_loss.test.ts` / `fragment.test.ts` のパターンを流用）。
- 再送と ACK による部分再送。
- anti-amplification 上限の遵守（`anti_amp.test.ts` の拡張）。
- dual-stack（1.2/1.3 offer）client × 1.3 server / 1.2 server で hybrid の秘密鍵が正しく引き継がれる（`self13_dual_*` 系）。1.2 に落ちたときに hybrid が 1.2 の wire に現れないこと。
- dual-stack + hybrid で CH が断片化した状態で 1.2 にフォールバックしても、epoch-0 の record 番号を再利用しないこと（`self12_peer_auth_boundaries.test.ts` の mtu=60 ケースの hybrid 版）。
- 非対応ランタイムを模擬（test seam で検出結果を差し替え）し、hybrid を指定したときに構築時エラーになること。
- property test: develop の `packages/dtls` には `tests/pbt/`（handshake / tamper / helloVerifyRequest / recordPacking / recordSequence）と `npm run pbt:deep` がある。ここに key_share パーサ（長さ・グループ・方向の組み合わせ）と、hybrid CH の断片化 × 損失 / 順序入れ替えの property test を `tests/pbt/<name>/` として追加し、`tests/pbt/suites.ts` に登録する。`packages/pbt/README.md` の規約（seed 変数、タイトルに再現用の環境変数、coverage check）に従う。

### 6.3 webrtc / SPED
- `packages/webrtc` で DTLS 1.3 + hybrid の PeerConnection 同士が SRTP（メディア）と DataChannel で接続でき、`getStats()` で交渉グループを確認できる。
- SPED 有効時に、§3.4 で決めた挙動（断片を運ぶ、または明示的に通常 DTLS / 設定エラー）をテストで固定する。
- `protocolVersions` に 1.3 がない状態で hybrid を指定したら設定エラーになる。

### 6.4 相互運用
- BoringSSL ハーネス: `dtls13_echo` に groups 指定を追加し、werift client × bssl server、bssl client × werift server の双方向で 0x11EC が交渉されることを `SSL_get_group_id` とテスト側の getter の両方で確認する（`npm run test:boringssl` / `test:boringssl:docker`）。固定 revision が非対応なら、pin 更新の要否を判断して README に記録する。
- Chromium / Firefox: §3.6 の確認結果に応じて E2E を追加する。ブラウザ側が hybrid を出さない場合は、「hybrid 優先の werift が X25519 にフォールバックして接続する」回帰を `e2e` に入れる。

### 6.5 回帰
- `cd packages/dtls && npm run type && npm test`（DTLS 1.2 / 1.3 の全既存テスト）。
- property test を追加・変更したら `npm run pbt:deep --workspace packages/dtls`（develop で既に失敗する seed は `-- --baseline <develop worktree>` で切り分ける）。
- `npm run type` / `npm run test:small`（cross-package・公開 API の変更があるため）。
- `npm run doc:check`。
- 必要に応じて `npm run e2e` と Firefox job（`cd e2e && npm run firefox:record`）。

---

## 7. 完了条件

- [ ] develop（`099c81408` 以降）を取り込んだ上で実装されている。
- [ ] 0x11EC の key_share を規格どおりに生成・解析できる（client 1216 B / server 1120 B、連結順 `mlkem ‖ x25519`、共有秘密 64 B）。長さ不正・modulus check 違反・X25519 の low-order を `illegal_parameter` で拒否する。
- [ ] 鍵交換の抽象化を入れても、X25519 / P-256 の wire と挙動は変わらない。DTLS 1.2 の ClientHello に hybrid が現れない。
- [ ] `namedGroups`（と webrtc 側の設定）で優先 / 必須の opt-in ができる。デフォルトは不変。必須モードでは従来方式へ黙ってダウングレードせず、明示的に失敗する。
- [ ] 未対応ランタイム（Node 22 / OpenSSL < 3.5）で hybrid を指定すると明示エラーになり、機能検出関数が公開されている。
- [ ] HRR（group / cookie / 両方）、断片化された CH / SH、順序逆転・ロス・再送、anti-amplification、dual-stack（epoch-0 の record 番号を再利用しないことを含む）を含む werift 同士の E2E が通る。key_share パーサと断片化の property test が `tests/pbt/suites.ts` に登録され、`pbt:deep` が通る。
- [ ] webrtc の PeerConnection 同士で DTLS 1.3 + hybrid のまま SRTP と DataChannel が動き、`getStats()` などで交渉グループを確認できる。
- [ ] SPED 使用時の挙動（成立する、または明示的にフォールバック / 設定エラー）が仕様化され、テストされている。
- [ ] BoringSSL ハーネスで双方向に hybrid の interop が通る。または pin が非対応である根拠と対応方針を記録する。Chromium / Firefox の対応状況を調べ、結果を README に記録する。
- [ ] 既存の DTLS 1.2 / 1.3 の回帰テスト、`npm run type`、`npm run test:small`、`npm run doc:check` が通る。
- [ ] README / JSDoc / changelog / 生成 doc に、設定方法・ランタイム要件・交渉グループの確認方法・「署名と認証は従来方式のまま」の注記・MTU / SPED への影響が記載されている。
- [ ] （追加要件）Chromium / Firefox を相手にした E2E を `e2e/` に追加し、実ブラウザとの間で X25519MLKEM768 が交渉されることを確認している（§8）。

---

## 8. 追加要件: Chromium / Firefox を相手にした E2E（レビュー後に追加）

§6.4 では「対応状況を調べ、結果に応じて E2E を追加する」としていたが、ブラウザを相手にした E2E を必須とする。

- **Chromium（DTLS スイート、`e2e/tests/dtls/hybridKeyExchange.test.ts`）**: Playwright Chromium（`vitest.dtls.config.mts`、PQC 用の起動フラグなし）を相手に、次を werift が DTLS client（Chromium が offer）と DTLS server（werift が offer）の両方で確認する。共通の Arrange は `e2e/tests/dtls/fixture.ts` の `BROWSER_HYBRID_DTLS_CASES` に置く。
  - `keyExchange: "hybrid-preferred"` + `[1.3]` / `[1.3, 1.2]`、`"hybrid-required"` + `[1.3]`: DataChannel が往復し、werift の `getStats()` の `warpTlsGroup` が `"X25519MLKEM768"`、DTLS 1.3 になる。
  - `"hybrid-required"`: SRTP メディアが双方向に流れる（両 DTLS ロール）。
  - `"classic"`（デフォルト）: Chromium が hybrid を提示しても `"x25519"` のまま（デフォルト不変の回帰）。
- **Chrome / Firefox 共通（`e2e/tests/datachannel/hybridKeyExchange.test.ts`）**: 通常の Chrome スイートと CI の `firefox-e2e` job の両方で動く。`"hybrid-preferred"` / `"hybrid-required"` + `[1.3]` で、両 DTLS ロールの DataChannel と `warpTlsGroup = "X25519MLKEM768"` を確認する。Firefox で skip しない。
- e2e サーバ（`e2e/server/fixture.ts` の `peerConfigWithDtls`、`server/handler/dtls/{datachannel,media}.ts`）は `keyExchange` を受け取り、`diagnostics.ts` は `warpTlsGroup` を `tlsGroup` として返す。
- ブラウザの `getStats()` は鍵交換グループを報告しないため、判定は werift 側の `warpTlsGroup` で行う。
- 結果は `packages/dtls/tests/e2e/boringssl/README.md`（Browser E2E）、`packages/dtls/README.md` / `packages/webrtc/README.md`、`changelog.md` に記録する。
- 範囲外: Firefox 158 以降（X25519 の share だけを送る）を相手にした HelloRetryRequest 経路は、Playwright の Firefox が 157 のため実ブラウザでは確認しない（BoringSSL のシナリオ 7 で確認済み）。

---

## 9. 追加要件: 証明書の既定を接続ごとにし、PQC 移行ガイドを作る（レビュー後に追加）

PQC 移行の議論で、認証（ECDSA の証明書）の現実的な攻撃経路は「正規の利用者として接続し、プロセスで共有された証明書を入手してオフラインで解読する」ことだと判断した。そのため次を行う。

- [ ] `PeerConfig.certificateScope` の既定値を `"process"` から `"standard"`（`RTCPeerConnection` ごとに証明書を生成）に変える。`"process"` は明示指定すれば引き続き使える。JSDoc、`packages/webrtc/README.md` の互換オプション表、`docs/browser-api-compatibility.md`、`docs/polyfill/guide.md`、`changelog.md`（Behavior changes）、生成 doc を更新する。既定値のテスト（`tests/integrate/certificate.test.ts`、`compatibilityOptions.test.ts`）を新しい既定に合わせ、`"process"` を明示したときの共有もテストする。
  - 根拠（実測、Node.js 24.22）: 証明書の生成は 1 枚 0.18 ms。1,000 本を同時に作るとイベントループが合計約 60 ms 止まる。SFU の大量同時接続でも実害のある負荷にならない。
- [ ] 脅威モデルと PQC 移行のガイドを、独立した 1 つの文書として英語版 `docs/security/post-quantum.md` と日本語版 `docs/security/post-quantum.ja.md` に作る。内容は次のとおり。
  - hybrid 鍵交換が守るもの（記録された通信）と守らないもの（認証）
  - 認証が破られたときの具体的な脅威と成立条件
  - 耐量子で認証されたシグナリングだけでは脅威が消えない理由（チャネルバインディングと E2EE はユーザーの判断でガイドから削除。2026-12-03 時点の注記として、公開 Web でシグナリングの認証を耐量子にするのは困難であることを記載）
  - 攻撃者が証明書を入手する方法は「普通の利用者として接続する」ケースだけを簡潔に書く
  - 推奨設定と厳格なポリシー（`"hybrid-required"` + `[1.3]`）の設定例
  - アプリ・運用側のチェックリスト
  - ブラウザの対応状況と今後の予定
- [ ] ルートの `README.md` の目立つ位置（冒頭の案内と Documentation 節）から両方の版にリンクする。
- [ ] リリースのバージョンを v0.29.4（パッチ版）に確定する。`changelog.md` の Unreleased を `## v0.29.4` にし、冒頭にリリースの要約とパッチ版にした理由（hybrid は opt-in、証明書の既定変更は接続間で同じ fingerprint を前提にするアプリだけに影響し `certificateScope: "process"` で戻せる）を書く。`packages/webrtc/package.json` と `package-lock.json` を 0.29.4 にする。ガイドと README の「このリリース」はすべて v0.29.4 と書く。
