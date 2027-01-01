# [DTLS 1.2] ステートレスな外部Cookie検証を安全に利用できる拡張APIを追加する（#937）

## 1. 目的と背景

関連PR: #937 (`feat/dtls12-verify-hello-verify-cookie`, OPEN)

単一のUDPリスナーで多数のDTLSクライアントを多重化する場合、送信元アドレスの検証（return-routability）が終わるまではクライアントごとの `DtlsServer` / association を作らず、リスナーで HelloVerifyRequest (HVR) をステートレスに処理したい（RFC 6347 §4.2.1）。

現状（このブランチの HEAD a8e05b650 / develop）:

- DTLS 1.2 サーバーは、association 内部の `this.dtls.cookieSecret`（`packages/dtls/src/context/dtls.ts:58`、インスタンスごとの `randomBytes(16)`）で `mintDtls12HelloVerifyCookie` が生成した Cookie しか受理しない（`packages/dtls/src/server.ts` の `client_hello_1` 分岐 → `verifyDtls12HelloVerifyCookie`）。
- そのため外部リスナーが検証済みの CH2 を新しい `DtlsServer` に渡しても、Cookie が不一致となって再チャレンジ（re-HVR）される。現状これを回避するにはモジュール関数をモンキーパッチするしかなく、ルート `AGENTS.md` の「Don't monkey-patch」に反する。
- `addressValidation: "none"` が効くのは DTLS 1.3 エンジンだけで、DTLS 1.2 の検証を無効化する手段はない。これを流用して検証を外すことは**本タスクの目的ではない**。

したがって、DTLS 1.2 サーバーに「外部で生成・検証した Cookie を安全に受け入れる」ための型付きの注入点を追加する。これはアドレス検証の拡張であり、証明書認証や fingerprint 検証を省略するものではない。

### #937 の実装と問題点

#937 は `Options.verifyHelloVerifyCookie?: (cookie, { peerKey, clientHello }) => boolean` を追加し、`server.ts` で `verifyDtls12HelloVerifyCookie` の呼び出しを置き換えるだけ（+11/−6 行）。問題点は次のとおり。

| # | 問題 | 該当コード |
| --- | --- | --- |
| P1 | 検証だけを差し替え、空 Cookie / 拒否 Cookie への HVR は内部の `cookieSecret` で生成する（`flight2(...)`）。外部検証器は内部 Cookie を受理しないため、再チャレンジが無限に続く | `server.ts` の `clientHello.cookie.length === 0` 分岐と `!cookieOk` 分岐の `flight2` |
| P2 | commit 後の CH2 再送でも検証器を呼ぶ（検証 → 重複判定の順）。単回使用や短い有効期限の検証器では 2 回目が `false` になり、キャッシュ済み Flight4 の再送が止まる | `server.ts` の `cookieOk` 計算が `clientHelloCommitted` 判定より前 |
| P3 | 例外が `handleHandshakes` から漏れる。truthy な非 boolean 値（誤って渡した `async` 関数の Promise 等）が成功扱いになる | `cookieOk` を真偽値として評価 |
| P4 | 内部の `clientHello.serialize()` の Buffer をそのまま渡している。検証器の参照・変更がハンドシェイク処理に影響しうる | `clientHello: chBody` |
| P5 | テストは `handleHandshakes` を直接呼び、Flight4 到達しか確認していない。実際の外部 HVR でのハンドシェイク完了、アプリケーションデータ、例外時の動作、再送は未検証 | `tests/e2e/self12_external_cookie_verifier.test.ts` |
| P6 | `doc/`（`doc/interfaces/Options.md`）の再生成をしていない | — |

## 2. 実装すべき機能・変更内容

### 2.1 公開 API（`packages/dtls/src/socket.ts` の `Options`）

**推奨: 最小構成（検証専用の外部モード）**。`verifyHelloVerifyCookie` を指定すること自体を「外部検証モード」の明示的な選択とする。

```ts
/** DTLS 1.2 サーバー: 外部リスナーが HelloVerifyRequest を担当するモード */
verifyHelloVerifyCookie?: (
  cookie: Buffer,
  context: Dtls12HelloVerifyCookieContext,
) => boolean;

export interface Dtls12HelloVerifyCookieContext {
  /** 既存 cookiePeerKey(replyTo) と同じ値: "ip:port"、または ICE では "authenticated-single-peer" */
  peerKey: string;
  /** 再構成済み ClientHello body（handshake header を除く、受信したバイト列のコピー） */
  clientHello: Buffer;
  /** 送信元（取れない場合は undefined）。peerKey と同じ由来 */
  remoteAddress?: readonly [string, number];
}
```

- 名前は #937 との互換のため `verifyHelloVerifyCookie` を維持する。context 型は `src/index.ts` から `export type` する（`werift` からも再エクスポートされ、`doc/` に載る）。
- 指定した場合、`DtlsServer` は HVR（flight2）を**一切送らない**。内部 `cookieSecret` での Cookie 生成・検証も行わない。
- 実装時の確認事項: 内部の `flight2` を使った再チャレンジもサポートするなら、検証専用 API と内部生成を混在させず、生成・検証を一体で持つ Provider（例: `helloVerifyCookie?: { mint(ctx): Buffer; verify(cookie, ctx): boolean }`）を別オプションとして設ける。そのときは空 Cookie と拒否時の HVR にも同じ Provider を使い、Cookie 長が 32 byte 以下であること（`assertDtls12HelloVerifyCookieLength`、NSS 制約）を Provider の結果にも適用する。本チケットの必須範囲は最小構成で、Provider は任意（採用時は受け入れ条件の「Provider 方式」も満たす）。

### 2.2 サーバー処理（`packages/dtls/src/server.ts` の `client_hello_1` 分岐）

外部モード（`verifyHelloVerifyCookie` 指定時）の DTLS 1.2 経路を次の順で処理する。

1. 既存のガード（`connected` / `associationTornDown` / `isActive()` / version selection）はそのまま。
2. **空 Cookie**: HVR を送らず破棄する（log のみ）。`dtls.flight` / `dtls.cookie` を変えない。
3. **commit 済み（`clientHelloCommitted || flight >= 4`）**: 検証器を呼ばない。commit した CH2 と同一の場合（commit 時に保存した `peerKey` + Cookie + 正規化 body、または body のハッシュが一致）だけ、既存の `Flight4.exec`（`flight === 4` なら `resendLastFlight`）でキャッシュ済み Flight4 を再送する。それ以外は破棄する。これで P2 を解消し、未検証の別 ClientHello も受け入れない。
4. **未 commit**: 検証器を同期で一度呼ぶ（下記 2.3）。厳密に `true` のときだけ、既存どおり `commitClientHelloToAssociation` → `clientHelloCommitted = true` → `dtls.cookie` → `continueRecordSequenceFrom` → `pinSendPeer(replyTo, "set-if-empty")` → Flight4 の順に進む。それ以外は破棄し、HVR を送らず、commit / pin / Flight4 も行わない。
5. 検証 → commit の間に `await` を挟まない（並行する CH の割り込みで、検証した CH と commit する CH がずれないようにする）。
6. 拒否時に `DtlsServer` を close しない。拒否された偽装 CH で、正規の CH2 を待つ未 commit の association を壊せないようにする（pre-auth DoS 対策）。破棄・タイムアウトの管理はアプリケーション側の責務として文書化する。

デフォルト（オプション未指定）の経路は今のコード（内部 HMAC、空 Cookie / 不正 Cookie への re-HVR、commit 後の重複 CH2 での Flight4 再送）から一切変えない。差分は外部モードの分岐に閉じ込める。

### 2.3 検証器の呼び出し（P3 / P4 対策）

- `cookie` と `clientHello` は `Buffer.from(...)` でコピーして渡す。`clientHello` には再シリアライズした `clientHello.serialize()` ではなく、再構成済みの `handshake.fragment`（受信したバイト列）のコピーを渡す。理由は、リスナーが CH1 の wire bytes で生成した束縛と検証側で比べる body を一致させるため。`ClientHello.deSerialize → serialize` が wire bytes と一致するかを実装時に確認し、一致しない場合も wire bytes を基準にする。
- `try { r = verify(...) } catch (e) { log; r = false }` とし、例外を `handleHandshakes` の外へ出さない。
- `r === true` のときだけ受理する。`r` が thenable なら、`r.then(undefined, () => {})` で unhandled rejection を抑え、ログに「同期で boolean を返すこと」を出して拒否する。
- 既存の `verifyRemoteCertificate`（`socket.ts:1639`）と同じく、ログには `err(...)` / `log(...)` を使う。

### 2.4 構成の検証

- `protocolVersions: [V1_3]` だけでこのオプションを指定した場合は、コンストラクタで throw する（`keyShareGroups` の `assertKeyShareGroupsOption` と同じ方針）。黙って無視すると、外部検証しているつもりで何も効かないため。dual（`[V1_3, V1_2]`）では DTLS 1.2 を選んだ ClientHello だけに適用し、DTLS 1.3 を選んだ ClientHello は従来どおり `addressValidation` が処理する、と文書化する。
- `DtlsClient` では使わない（JSDoc に「DtlsServer only」と書く。throw するかは既存の `keyShareGroups` の扱い「DtlsServer only validates it」に合わせて決める）。
- `addressValidation` / `peerIdentityMode` との組み合わせ: `authenticated-single-peer` では `peerKey` が定数 `"authenticated-single-peer"` になることを明記する。

### 2.5 文書化する契約（JSDoc と `packages/dtls/README.md`）

- **アドレス束縛**: Cookie は `context.peerKey`（または `remoteAddress`）に束縛すること。リスナーが HVR を送った送信元と CH2 の送信元が一致しない Cookie は拒否すること。
- **ClientHello パラメータ束縛**: CH1 と CH2 は Cookie と（実装により）`random` 以外が同一（RFC 6347 §4.2.1）。生成側・検証側で同じ正規化（例: Cookie を空、random を 0 にして再シリアライズ。既存の `clientHelloBodyForDtls12Cookie` と同じ規則）を使うこと。正規化ヘルパーを公開するかは実装時に判断する。公開する場合は `src/index.ts` から最小限だけ export し、association 内部は出さない（package AGENTS.md）。
- **期限・鍵ローテーション**: 検証器は自分で issuedAt と期限を判定する。鍵ローテーション中は旧鍵も一定期間受理することを推奨する。HVR が届いてから CH2 が `DtlsServer` に渡るまでの遅延を許容すること。
- **再送**: 検証器は association ごとに、最初の cookie 付き CH2 で一度だけ呼ばれる。commit 後の同一 CH2 の再送は検証器を呼ばず、キャッシュ済み Flight4 を再送する。したがって単回使用・短期限の検証器でも再送は妨げられない。
- **戻り値**: 同期の `boolean`。`true` 以外（例外、Promise、truthy 値）はすべて拒否。
- **外部モードで DtlsServer がしないこと**: HVR を送らない。拒否時は association を commit せず、close もしない。
- **CH2 の受け渡し**: リスナーは cookie 付き CH2 のデータグラムを、生成した `DtlsServer` の transport の `onData(data, [address, port])` へ渡す。CH2 のレコード番号はそのまま使われ、サーバーの epoch 0 の送信番号はその次から続く。

## 3. 技術調査の要点

| 項目 | 場所 | 要点 |
| --- | --- | --- |
| ClientHello 処理 | `packages/dtls/src/server.ts` `handleHandshakes` → `case HandshakeType.client_hello_1` | 空 Cookie → `flight2`。Cookie あり → `verifyDtls12HelloVerifyCookie`。NG なら commit 後は破棄、commit 前は re-HVR。OK なら commit 後は Flight4 再送、commit 前は commit + pin + Flight4 |
| HVR 生成 | `packages/dtls/src/flight/server/flight2.ts` | `dtls.flight = 2` にし、`mintDtls12HelloVerifyCookie(dtls.cookieSecret, peerKey, chBody)` で生成。message_seq とレコード番号を CH からエコーする |
| Cookie 方式 | `packages/dtls/src/handshake/extensions/cookie.ts` | `version(1)‖issuedAt(4)‖mac(27)`、32 byte、HMAC(label, version, issuedAt, peerKey, 0x00, immutableHash(CH, cookie と random を 0 化))、有効期限 60 s、時計ずれ許容 5 s |
| peerKey | `server.ts` `cookiePeerKey()` | `authenticated-single-peer` なら定数、それ以外は `peerKeyFromAddr(replyTo)` |
| Flight4 の再送 | `flight/server/flight4.ts` `exec` | `flight === 4` なら `resendLastFlight()` だけで、random と ECDHE を再生成しない（既存テスト `self12_ch2_retransmit_flight4`、`self12_dup_flight4_no_key_regen`） |
| 未 commit 時の破棄 | `socket.ts` 約 876 行 | commit 前は ClientHello 以外のハンドシェイクを破棄する。外部モードで拒否してもこの不変条件は保たれる |
| pin / RX | `socket.ts` `matchesPinnedPeer` | DTLS 1.2 の既定は `unpinned`（全送信元を処理）。このため commit 後の重複判定は peerKey の一致も条件にする必要がある |
| 検証器の前例 | `socket.ts` `verifyRemoteCertificate` | `Buffer.from` でコピーを渡し、throw / false を拒否扱いにする。このパターンに合わせる |
| 公開ドキュメント | `doc/interfaces/Options.md`（`werift` の `export * from "./imports/dtls"` 経由） | `npm run doc` で再生成が必要 |
| Transport | `packages/common/src/transport.ts` `interface Transport` | 外部リスナーは `onData` / `send(data, addr)` を実装したリスナー共有の Transport を association ごとに作って渡せる |
| WebRTC | `packages/webrtc/src/transport/dtls.ts:894` | `{...options, certificateRequest: true}` で DtlsServer を作るが、このオプションは渡さないので影響しない |

## 4. 制約・注意点

- **モジュール状態禁止**: 外部リスナー用のテストヘルパーの秘密鍵・状態は関数スコープかオブジェクトに置く。`src` にモジュールレベルの可変状態を追加しない（`packages/webrtc/tests/moduleState.test.ts` は webrtc だけを見るが、規約は全体に適用される）。
- **モンキーパッチ禁止**: `src` は型付きの注入点だけを使う。テストでは `vi.spyOn` と `transport.send` のフックを使う。
- **erasable syntax**: `enum` やパラメータプロパティを使わない。
- **DTLS 1.3 / WebRTC 非変更**: `engine/v1_3`、`addressValidation` の意味、fingerprint 検証、`verifyRemoteCertificate` を変えない。
- **デフォルト動作の維持**: 未指定時の内部 HMAC、re-HVR、記録番号のエコー、Cookie 長 ≤ 32 を変えない。既存の `self12_hvr_*`、`self12_cookie_binding`、`self12_ch2_retransmit_flight4`、pbt `helloVerifyRequest` / `addressCookiePeerKey` で確認する。
- **generation / close**: 検証器の呼び出し後も `isActive()`（RX generation、`associationTornDown`、`engine13`）のチェックを維持する。検証器の中で `server.close()` された場合も commit しないこと（呼び出し後に `isActive()` を再確認する）。
- **dual stack**: 外部リスナーが DTLS 1.3 の CH に DTLS 1.2 の HVR を返すと、1.3 のハンドシェイクが成立しない。リスナー側で `supported_versions` を見て振り分ける必要があることを文書化する（DtlsServer 側の変更は不要）。
- **AGENTS.md の作業規約**: 他リビジョンとの比較は `git worktree add --detach` で行う。テストは AAA 形式で、Act / Assert に日本語コメントを書き、共通の Arrange は 1 つのユーティリティファイルにまとめる。長時間の検証の前にリビジョン・未コミット差分・意図を記録する。
- **リリース**: 新機能（オプトイン）なので patch release 扱い。`changelog.md` の Unreleased / 🚀 Features に追記する。

## 5. テスト計画

共通の Arrange（例: `packages/dtls/tests/e2e/externalHvrListener.ts`）として、実 UDP の外部リスナーを用意する。

- `dgram` ソケット 1 つで受信し、レコードヘッダと handshake ヘッダを解析して CH を取り出す。
- 空 Cookie の CH1 には、リスナー独自の HMAC Cookie（送信元・正規化した CH・issuedAt に束縛）を入れた HVR を返す（message_seq とレコード番号をエコー）。
- 有効な CH2 を受けたら、その送信元用の `Transport`（`send` はリスナーソケットから送信元へ送る）で `DtlsServer({ verifyHelloVerifyCookie })` を生成し、CH2 のデータグラムを `onData` に渡す。以降のデータグラムは送信元ごとにその association へ振り分ける。
- 検証器の実装例（アドレスと ClientHello に束縛し、期限を持つ）をここに置き、テストと README の例で共有する。

| テスト | 期待結果 |
| --- | --- |
| 実 `DtlsClient` → 外部リスナー → `DtlsServer` | ハンドシェイクが完了し（両側で `onConnect`）、アプリケーションデータが双方向に届く。`DtlsServer` は HVR を送っていない（送信フックで確認） |
| 外部モードで空 Cookie の CH | 送信なし。`clientHelloCommitted` は false。pin なし。Flight4 なし。`dtls.flight` は不変 |
| 検証器が `false` を返す | 同上。検証器の呼び出しは 1 回 |
| 検証器が throw する / `Promise` や `1` / `"true"` を返す | 同上。unhandled rejection / uncaught exception が出ない（vitest の unhandled 検出で確認） |
| 検証器の実装例: 送信元が異なる CH2、パラメータ（cipher suites / extensions）を変えた CH2、期限切れの Cookie | すべて拒否される。正規の CH2 は受理される |
| 検証器が受け取った Buffer を書き換える | commit された CH / Flight4 に影響しない |
| 最初の Flight4 を落として CH2 を再送（単回使用の検証器） | 検証器の呼び出しは 1 回だけ。キャッシュ済み Flight4 が再送され、`serverRandom` / ECDHE は変わらず、ハンドシェイクが完了する |
| commit 後に別の Cookie、別の送信元、別の body の CH2 | 破棄され、検証器も呼ばれない。Flight4 の再送なし、状態は不変 |
| 接続後、`close()` 後、generation 変更（restart）後の CH | 状態が壊れず、例外も出ない |
| `protocolVersions: [V1_3]` + オプション | コンストラクタで throw する |
| オプション未指定 | 既存の re-HVR と再送の挙動（既存テストを維持） |
| (Provider 方式を採用した場合) 拒否後に同じ Provider で再チャレンジ | 2 回目の CH2 で接続が完了する |

pbt: `tests/pbt/helloVerifyRequest` に外部モードの変種（損失・再送・tamper の下でも、受理は検証器が true を返した CH のみ、かつ検証器の呼び出しは association ごとに 1 回）を追加することを検討する。追加した場合は `tests/pbt/suites.ts` にも登録する。

## 6. 変更対象ファイル

- `packages/dtls/src/socket.ts`: `Options.verifyHelloVerifyCookie`、context 型、コンストラクタでの構成チェック
- `packages/dtls/src/server.ts`: 外部モードの分岐、commit した CH2 の識別子の保存、重複判定
- `packages/dtls/src/context/dtls.ts`: commit した CH2 の識別子（`@internal`）を置く場合
- `packages/dtls/src/index.ts`: context 型（と正規化ヘルパーを公開する場合はそれ）の export
- `packages/dtls/src/flight/server/flight2.ts`: Provider 方式を採用する場合だけ
- `packages/dtls/tests/e2e/`: 新規テストと共通ユーティリティ。#937 のテストは置き換え・拡充する
- `packages/dtls/README.md`: 外部 HVR モードの節（契約と使用例）
- `doc/`: `npm run doc` で再生成
- `changelog.md`: Unreleased / Features

## 7. 完了条件

- [ ] 実 UDP の外部リスナーで HVR を生成し、正しい Cookie の CH2 を渡すと、DTLS 1.2 ハンドシェイクとアプリケーションデータ通信が完了する。
- [ ] 外部モードでは、空 Cookie、拒否された Cookie、送信元や ClientHello パラメータが一致しない Cookie、検証器の例外や不正な返り値をどれも受理せず、commit / Flight4 / pin が発生しない。検証器の実装例について、アドレスと ClientHello への束縛をテストで確認している。
- [ ] 外部モードの拒否時に内部 Cookie（HVR）を生成しない（Provider 方式を採用した場合は、同じ Provider の再チャレンジから接続に成功できる）。
- [ ] CH2 の再送でキャッシュ済み Flight4 が再送され、暗号状態を再生成しない。検証器は再送で再び呼ばれない。接続後、close 後、restart 後の不正な入力で状態が壊れない。
- [ ] オプション未指定時のデフォルトの Cookie 検証、HVR 再チャレンジ、DTLS 1.2 / 1.3 の既存テストが退行しない。
- [ ] `packages/dtls` で `npm run type` と `npm test`、`npm run pbt:deep`（HVR 経路の変更のため。`-- --baseline <develop worktree>` を使用）が通る。
- [ ] `npm run doc:check`、`npm run test:types --workspace import-test`（公開型を追加するため）、`npm run format` が通る。最終確認として `npm run type` / `npm run test:small`（CI 相当）が通る。
- [ ] JSDoc、`packages/dtls/README.md`、`doc/`、`changelog.md` に API と契約（束縛、期限、再送、戻り値、外部モードで DtlsServer がしないこと）が書かれ、実装と一致している。

参考: RFC 6347 §4.2.1 (Denial-of-Service Countermeasures)、RFC 9147 §5.1。
