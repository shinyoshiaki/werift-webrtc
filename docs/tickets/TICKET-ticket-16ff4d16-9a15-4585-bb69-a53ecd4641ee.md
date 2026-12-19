# 更なる werift:sans-io 対応を進める

## 1. 目的と背景

親チケット 1e39f8ec で `docs/design/sans-io-followup-plan.md`（以下「後続プラン」）の波 0〜3 が完了し、`// werift:sans-io` のマーカー付きファイルは 109 件から 187 件に増えた（PR #967、レビュー中）。本件では、後続プランの次の段階である**波 4（暗号の扱い）の STUN / TURN 部分**（以下「波 4a」）を実施する。

波 4 の判断事項として、後続プラン 6 章に「HMAC / hash を静的検査で許すか、provider で注入するか」が残っている。本件の調査で、scriptc 0.6.0 の `--lib` は HMAC・hash・`timingSafeEqual` を通すことを確かめた（3.2）。これを踏まえ、HMAC・hash・`timingSafeEqual` を乱数と同じく `--lib` での判定に任せる規則に変え（2026-12-19 にユーザーが承認、3.1）、STUN / TURN と DTLS 1.3 の鍵導出・cookie をマーカー付きにする。

### 1.1 起点（調査時点の事実）

- 調査したリビジョンは `544f70e71`（本チケットのブランチ）。親チケットのブランチ（`origin/ticket/1e39f8ec-…`、PR #967 は OPEN）の上にある。develop（`origin/develop` = `c6ecd7f13`）はマージベース `5be0de4bb` から 5 コミット先にあるが、`examples/` の lockfile の更新だけで、`packages/*/src` と `tools/sans-io` には差がない。
- `node tools/sans-io/check.mjs --list` の結果は 187 件で、違反はない。パッケージ別の内訳は common 10、dtls 54、ice 12、ice-server 4、rtp 67、sctp 3、webrtc 37。
- `packages/*/src` は 462 件ある。未マーカーは、テスト専用の `pbt` を除くと 269 件。
- このホストの Node.js は v24.18.0。scriptc 0.6.0 は npx のキャッシュにある（`SCRIPTC_VERSION = "0.6.0"`）。

### 1.2 未マーカー 269 件の内訳（本件の調査、`544f70e71`）

使い捨てのスクリプト（後続プラン 3.3 の方法、`/tmp` に置いた）で、未マーカーのファイルを「自身の違反」と「到達する違反の根」で分けた。

| 区分 | 件数 | 内容 |
| --- | --- | --- |
| 静的検査の閉包が閉じている（scriptc だけが障害） | 21 | 後続プランの波 5・対象外の残り（`objectSummary`、`extra/processor/{interface,dtxCallback,jitterBufferCallback,ntpTimeCallback}`、`srtp/session`、`rtp/transport`、`sctp/chunk`、ice `{exceptions,candidateError}`、`stun/rawAttributeValue`（ice / ice-server）、webrtc の `routing/*`・`negotiation/*`・`media/{stats,receiver/statistics}`・`overconstrainedError`・`polyfill/selectSettings`） |
| 暗号の import だけが根になっているもの | 28 | ice-server `stun/message.ts`（`createHmac`, `randomBytes`, `timingSafeEqual`）と `turn/auth.ts`（`createHash`）。これに ice / ice-server の 10 件が依存する。ほかは dtls の `cipher/**`（`createCipheriv`、ECDH、署名、PRF）と `handshake/extensions/cookie.ts`、rtp の `srtp/cipher/**` と `webm/container.ts` |
| それ以外 | 220 | `common/src/{event,log,network,promise,transport}.ts`（約 175 件が到達する）、timer、`async`、socket を持つもの（後続プランの X）など |

HMAC・hash・`timingSafeEqual` の named import を許すと仮定して同じ集計をやり直すと、**17 件**の閉包が新たに閉じる。

- ice-server: `stun/message.ts`、`turn/auth.ts`、`protocol.ts`、`turn/frame.ts`、`turn/protocol.ts`
- ice: `stun/message.ts`、`turn/credentialMessage.ts`、`turn/frame.ts`、`sped/draft00/{index,mtu,session}.ts`
- dtls: `cipher/tls13/hkdf.ts`、`cipher/tls13/keySchedule.ts`、`engine/v1_3/transcript.ts`、`handshake/extensions/cookie.ts`、`alert.ts`、`record/builder.ts`

`ice-server/src/protocol.ts`（`StunServerProtocol`）と `turn/protocol.ts`（`TurnServerProtocol`）は、ice-server の `AGENTS.md` Do 1 で Sans-I/O の状態機械と位置付けられている。それでもマーカーがないのは、この暗号の import だけが原因である。

## 2. 本件の範囲

### 2.1 必達（マーカーを付ける、17 件）

| パッケージ | ファイル | 必要な変更 |
| --- | --- | --- |
| ice-server | `src/stun/message.ts` | 規則の変更（3.1）。`Message.setAttribute` の override の戻り値を直す（3.3） |
| ice-server | `src/turn/auth.ts` | 規則の変更だけ |
| ice-server | `src/protocol.ts` | なし（依存が閉じれば通る） |
| ice-server | `src/turn/frame.ts` | なし |
| ice-server | `src/turn/protocol.ts` | `echoed.equals(offered)` の置き換えと、`getPassword` の直接呼び出しの置き換え（3.3） |
| ice-server | `src/stun/rawAttributeValue.ts` | 引数 `Message`（`import type`）を構造的な型にする（3.3） |
| ice | `src/stun/message.ts`、`src/turn/frame.ts` | なし（ice-server の re-export） |
| ice | `src/stun/rawAttributeValue.ts` | なし（ice-server の re-export） |
| ice | `src/turn/credentialMessage.ts` | なし。「`Message` は `--lib` でビルドできないので `credential.ts` から分けた」という JSDoc を実態に合わせて直す |
| ice | `src/sped/draft00/{index,mtu,session}.ts` | なし（`session.ts` は `rawAttributeValue.ts` を実行時に import するため、それと一緒にマーカーを付ける） |
| dtls | `src/cipher/tls13/hkdf.ts`、`src/handshake/extensions/cookie.ts` | 規則の変更だけ |
| dtls | `src/cipher/tls13/keySchedule.ts`、`src/engine/v1_3/transcript.ts` | なし（`hkdf.ts` に依存する） |

想定するマーカー数は 187 件から 204 件（ice-server 4 → 10、ice 12 → 19、dtls 54 → 58）。

### 2.2 判定して記録する（マーカーは付けない見込み）

| ファイル | 調査時の診断 | 行き先 |
| --- | --- | --- |
| dtls `src/alert.ts`、`src/record/builder.ts` | 静的検査の閉包は閉じる。static-only coverage で SC2009（引数 `dtls: DtlsContext` の `options.transport.onError.onerror` が `(e: any) => void`）。`alert.ts:71-72`、`record/builder.ts:35` | 波 5（`record/receive.ts` と同じ `DtlsContext` の根） |
| ice `src/exceptions.ts`、`src/candidateError.ts` | SC2009（`Message` を `import type` した field、`exceptions.ts:5`）と SC1090（`TransactionError` を継承するクラス、`:9`、`:37`、`:46`）。`Message` の問題は本件で解消する見込みだが、継承の問題は残る | 波 5。本件で `Message` を直した後に coverage を取り直し、残った診断を記録する |

### 2.3 対象外

- 波 4b: SRTP（`rtp/src/srtp/{cipher/**,context/**,session.ts,srtp.ts,srtcp.ts}`）、dtls の `cipher/**` のうち cipher・ECDH・署名・PRF を使うもの、`context/certificate.ts`、`webm/container.ts`。理由は、`createCipheriv` / `createDecipheriv` が 0.6.0 の `--lib` でも SC4005 になることと（後続プラン 3.4）、署名と鍵交換はまだ測っていないこと。後続プランの 4 章で波 4b として残す。
- 波 5 の構造の変更（2.2 と、1.2 の表の最初の区分の 21 件）。ただし `stun/rawAttributeValue.ts` の 2 件は SPED のために本件で扱う。
- `ice/src/candidate.ts`。`createHash` / `randomUUID` のほかに、common の full barrel（`event` / `log` / `network` / `promise` / `transport`）に依存するため、本件の規則の変更では閉じない。
- scriptc の版の更新（0.6.0 のまま）と、scriptc を CI で実行すること。

## 3. 技術的な進め方

### 3.1 規則の変更: HMAC・hash・`timingSafeEqual` を `--lib` での判定に任せる

**決定した方針**（2026-12-19 にユーザーが承認）: 乱数と同じ扱いにする。具体的には、`crypto` / `node:crypto` からの named import のうち、`createHash`、`createHmac`、`timingSafeEqual` は静的検査では禁止せず、マーカーを付けてよいかは facade 経由の `--lib` で決める。cipher（`createCipheriv` / `createDecipheriv`）、署名・検証（`sign`、`createSign`、`createVerify`）、鍵（`createPrivateKey`、`createPublicKey`、`generateKeyPair*`、`createECDH`、`diffieHellman`）、`X509Certificate`、`hkdfSync`、`pbkdf2*` などは、引き続き禁止する。namespace import、default import、re-export も禁止のままにする。

採用した理由（provider で注入する案は採らない）:

- HMAC と hash は純粋な計算で、I/O・時刻・状態を持たない。0.6.0 の `--lib` で通ることを実測した（3.2）。
- provider で注入する案では、`Message` の公開メソッド（`addMessageIntegrity(key)`、`addIntegrity(key, mode)`、`parseMessage(data, integrityKey)`）が内部で HMAC を使っている。既定の provider は `node:crypto` を import するのでマーカー付きのファイルに置けない。そのため、`Message` をマーカー付きにするには、公開シグネチャを変えるか、`Message` を分割する必要がある。どちらも公開 API への影響が大きく、`StunServerProtocol` / `TurnServerProtocol` もそのままではマーカー付きにならない。
- module 状態での provider の差し替えは、ルート `AGENTS.md` の Don't で禁止されている。

変更する箇所:

- `tools/sans-io/check.mjs`
  - `RANDOM_CRYPTO_EXPORTS` を残したまま、HMAC と hash の export の集合を足す。または、意味が分かる名前の集合（例: `LIB_JUDGED_CRYPTO_EXPORTS`）にまとめる。この export を参照しているのは `check.mjs` の中だけである（調査済み）。
  - `isRandomOnlyCryptoImport` と、その判定を使う箇所を直す。
  - 違反のメッセージ（`only the randomness exports of "crypto" are allowed`）と、ファイル先頭・85〜88 行目のコメント（「Cipher, HMAC and hash APIs stay forbidden」）を直す。
- `tools/sans-io/check.test.mjs:429-458` の「rejects runtime imports of node:crypto…」。`createHmac` / `createHash` を含む named import は違反にならなくなる。期待値を直し、許可する例と拒否する例（`createCipheriv`、許可名と禁止名を混ぜた import、namespace import、re-export）を分けて書く。property test（`check.property.test.mjs`）は crypto を生成していない（調査済み）。必要があれば、許可名の集合と禁止名を混ぜた import を生成するケースを足す。
- ルート `AGENTS.md` Do 14 の 2 項目（時刻・乱数を `--lib` で判定すること、`sans-io:check` が拒否するもの）。「cipher, HMAC and hash from `node:crypto` included」を「cipher, signatures and key APIs from `node:crypto` included」のように直し、HMAC と hash を `--lib` での判定の側に移す。
- 後続プランの 1 章の表（時刻・乱数の行、それ以外の I/O の行）と 6 章の「HMAC / hash の扱い」を、決定済みとして書き直す。

### 3.2 scriptc 0.6.0 での実測（本件の調査、一時 worktree `git worktree add --detach /tmp/sansio-probe 544f70e71`、調査後に削除済み）

`tools/sans-io/scriptc/` の tsconfig を写した probe の facade を `scriptc build --lib --profile` でビルドした。

| probe | 結果 |
| --- | --- |
| `createHmac("sha1" / "sha256")`、変数のアルゴリズム（`"sha1" \| "sha256"`）、`.digest().subarray()` | `--lib` OK |
| `createHash("md5" / "sha256")` | `--lib` OK |
| `timingSafeEqual` | `--lib` OK |
| `Map` の `for...of .values()`、`[...map]`、`forEach`、`randomUUID`、`toString("hex" / "latin1")` | `--lib` OK |
| ice-server: `parseMessage(data, key)` → `new Message(...)` → `addIntegrity(key, "both").addFingerprint().bytes`、`makeLongTermKey(SHA256, …)` | `--lib` OK（`setAttribute` の修正後） |
| ice-server: `StunServerProtocol.handleDatagram` | `--lib` OK |
| ice-server: `TurnServerProtocol` のコンストラクタと `handleTimer` | `--lib` OK |
| ice-server: `TurnServerProtocol.handleClientDatagram` | 修正前は **SC4005**（位置なし）。`getPassword` を optional の field にして `this.getPassword?.(…)` で呼ぶと OK |
| ice: `SpedSession`（`receiveCapabilityAdvertisement`、`decorate`）、`spedDtlsMtuForIceCredentials`、`credentialChallengeOf`、`decodeChannelData` | `--lib` OK |
| dtls: `HandshakeTranscript`（`add`、`hash`）→ `Dtls13KeySchedule.deriveHandshakeSecrets` | `--lib` OK |
| dtls: `mintCookie` / `verifyCookie`、`mintAddressCookie` / `verifyAddressCookie`、`mintDtls12HelloVerifyCookie` / `verifyDtls12HelloVerifyCookie` | `--lib` OK |

static-only coverage（`--fail-on blockers`）の結果:

- 修正前の `ice-server/src/stun/message.ts` は、SC1090 が 1 件（`message.ts:370`、unreached、`'AttributeRepository' values where 'Message' is expected`）。依存する ice / ice-server の 9 件も同じ診断で止まる。
- `ice-server/src/turn/protocol.ts` は、加えて SC2020（`turn/protocol.ts:1069`、`Buffer.equals` に lowering がない）。
- 3.3 の修正後は、`stun/message.ts`、`protocol.ts`、`turn/protocol.ts`、`turn/credentialMessage.ts`、`sped/draft00/index.ts`、`sped/draft00/session.ts`、`stun/rawAttributeValue.ts`（ice / ice-server）が error 0 になる。dtls の `hkdf.ts`、`keySchedule.ts`、`transcript.ts`、`cookie.ts` と ice-server の `turn/auth.ts` は修正なしで error 0。

確認できていないこと:

- 17 件をすべて入れた facade での `--lib`。probe はファイルの組ごとに行った。
- `TurnServerProtocol` の `handleTcpChunk` / `handleRelayPacket` / `handleRelayBound` / `handleClientClosed` を呼んだときの `--lib`。
- `ice-server/src/turn/frame.ts` の `splitTurnTcpFrames` / `padTurnFrame` / `encodeChannelData`。

いずれも facade に入れて判定する。

### 3.3 局所修正（挙動を変えない）

1. **`Message.setAttribute`**（`ice-server/src/stun/message.ts:359-371`）: `return super.setAttribute(key, value);` を `super.setAttribute(key, value); return this;` にする。scriptc は `super` の戻り値を `AttributeRepository` として扱い、`Message` の位置に置けない（SC1090）。TypeScript の戻り値の型は、どちらの形でも `this` のまま。
2. **PASSWORD-ALGORITHMS の比較**（`ice-server/src/turn/protocol.ts:1069`）: `if (!echoed.equals(offered))` を `if (Buffer.compare(echoed, offered) !== 0)` にする。`Buffer.compare` の `--lib` は、probe の facade 全体のビルドで通った。単独では測っていないので、通らない場合は長さとバイトのループで比べる。
3. **`getPassword` の呼び出し**（`ice-server/src/turn/protocol.ts:216-219, 241, 1016`）: field を `private readonly getPassword?: (…) => string | undefined` にし、コンストラクタで `options.getPassword` をそのまま代入する。呼び出しは `this.getPassword?.(username, this.realm)` にする。未指定のときに `undefined` を返すのは、現在の既定値 `() => undefined` と同じ。親チケットの後続プラン 3.5 にある「callback の class field を直接呼ぶと `--lib` で SC4005、optional call なら通る」と同じ現象である。同じファイルとほかの 16 件に、callback の field を直接呼ぶ箇所がほかにないかも調べる（`StunServerProtocol` は `this.authenticateRequest?.(…)` で、すでに通っている）。
4. **`getRawAttributeValue`**（`ice-server/src/stun/rawAttributeValue.ts`）: 引数を `message: { readonly rawAttributes: readonly RawAttribute[] }`（`RawAttribute` は `./attributes` から `import type`）にする。`import type` した class を引数の型にすると SC2009 になる（後続プラン 3.5 の既知の書き方）。この関数は package-private で、barrel から export されていない（ice-server の `AGENTS.md` Don't）。
5. **JSDoc とコメント**: `ice/src/turn/credentialMessage.ts` の「`Message` is not buildable with the Sans-I/O scriptc `--lib` build」という記述を直す。ファイルの分割は戻さない。公開 API と import 先を変えないため。

### 3.4 マーカーと facade

- マーカーは 1 行目に置き、空行を挟んで既存の本文を続ける。`sped/draft00/index.ts` は barrel なので、re-export（`export … from`）だけであることを確かめる（現状は re-export と `export type` だけ）。
- `packages/dtls/src/engine/v1_3/transcript.ts` には、マーカーを足すだけにする（v1_3 の `AGENTS.md`、継承を増やさない）。
- facade に足す呼び出しは C ABI の数値と bytes で包み、`.entry.mts` と `.exports.json` の関数名・引数・戻り値・symbol の接頭辞（`werift_<pkg>_`）を一致させる。
  - **ice-server**（`tools/sans-io/scriptc/ice-server.{entry.mts,exports.json}`、現在 13 export）:
    - STUN メッセージの往復（入力バイト列 → `parseMessage(data, key)` → 署名（`addIntegrity(key, "both")` と `addFingerprint()`）→ bytes）。
    - 長期の資格情報の鍵（`makeTurnIntegrityKey`、`makeLongTermKey` の MD5 / SHA-256）。
    - `StunServerProtocol.handleDatagram` の最初の送信データ。
    - `TurnServerProtocol` の `handleClientDatagram`、`handleTcpChunk`、`handleRelayPacket`、`handleRelayBound`、`handleClientClosed`、`handleTimer`（`now` は引数で注入）。
    - ChannelData の encode / decode、`splitTurnTcpFrames`。
    - `getRawAttributeValue`。
  - **ice**（現在 14 export）:
    - `SpedSession` の代表的な操作（`decorate`、`receiveAuthenticated`、`applyAckCrcs` など）。
    - `spedDtlsMtuForIceCredentials`。
    - `credentialChallengeOf` / `credentialRetryDecisionOf`。
    - ice 側の `stun/message.ts`、`stun/rawAttributeValue.ts`、`turn/frame.ts` の re-export を経由する呼び出し。facade の網羅の検査は実行時の閉包で判定するので、re-export のファイルも import する。
  - **dtls**（現在 44 export）:
    - `HandshakeTranscript` → `Dtls13KeySchedule`（handshake・application の secret と traffic key）。
    - `hkdfExpandLabel`。
    - cookie の mint / verify（`nowSec` を引数で渡す 3 種）。
- object literal をクラス型の引数に渡すと SC2002 になる（後続プラン 2 章）。facade では、クラスのインスタンスを `parseMessage` などで作って渡す。

### 3.5 判定の順番

1. 着手時に `node tools/sans-io/check.mjs --list` を保存する（基準 187 件）。親チケットが develop に入っているか、develop に `packages/*/src` / `tools/sans-io` の変更があるかを確かめ、差があれば 1.2 の集計を取り直す。
2. 3.1 の規則の変更と、`check.test.mjs` の更新。`npm run sans-io:check` / `npm run test:sans-io` が、既存の 187 件で通ることを確かめる。
3. ice-server（3.3 の 1〜4 → マーカー 6 件 → facade）。
4. ice（マーカー 7 件 → facade）。
5. dtls（マーカー 4 件 → facade）。
6. 2.2 の 4 件の coverage を取り直し、診断を記録する。
7. 各段階で `npm run sans-io:scriptc` を実行する。落ちたファイルは、export・モジュール・呼び出しの単位で probe して原因を絞る。直せないものは、診断の code・位置・到達区分（reached / unreached / deferred）と行き先の波を記録して外す。マーカーを付けずに検査が通っても、合格とは扱わない。

## 4. 制約と注意点

- ルート `AGENTS.md` Do 14・Don't と、ice-server / ice / dtls（`engine/v1_3` を含む）の `AGENTS.md` に従う。
  - 静的検査を緩めるのは 3.1 で決めた範囲（3 つの named export）だけにする。既存のマーカーを消したり、facade の呼び出しを省いたりして回避しない。
  - module 状態とモンキーパッチは使わない（`moduleState.test.ts` / `monkeyPatch.test.ts`）。
- 規則の変更（3.1）はユーザーの承認済み（2026-12-19）。AGENTS.md の規約を変えるので、変更前後の規則と理由（`--lib` の実測、provider 案を採らない理由）を後続プランの実施結果の節に明記する。
- 公開 API:
  - `Message`、`parseMessage`、`StunServerProtocol`、`TurnServerProtocol`、`TurnServerProtocolOptions`、`makeTurnIntegrityKey` / `makeLongTermKey`、DTLS の cookie・鍵導出の関数のシグネチャと挙動は変えない。
  - `getPassword` は private の field の型だけを変える。オプションの型（`getPassword?:`）は変えない。
  - Typedoc に差が出た場合だけ `npm run doc` で再生成し、`changelog.md` の Unreleased に書く。差が出ない見込みだが、`Message.setAttribute` の戻り値の表記は `npm run doc:check` で確かめる。
- STUN の挙動を変えないこと。MESSAGE-INTEGRITY（-SHA256）・FINGERPRINT のバイト列、属性の wire 順序、`fixBytes` / `releaseBytes`、TURN の 401 / 438 と PASSWORD-ALGORITHMS の検証結果を保つ。
- テストは Arrange / Act / Assert で書き、Act / Assert に日本語のコメントを付ける。共通の準備は既存のユーティリティ（ice-server の `tests/messageIntegrityUtils.ts`、`tests/turnCredentialUtils.ts`、`tools/sans-io/testUtil.mjs`）に置く。
- このホストでは、HEAD でも失敗するテストがある（ice の TCP active-only の件数、`setConfiguration` 系、`modern_sdp`）。失敗したら develop の一時 worktree（`git worktree add --detach`）で同じテストを実行して比べる。アクティブな worktree では checkout・reset・stash をしない。
- `npm run sans-io:scriptc` は Node 24 以上で、手動で実行する。長時間の検証の前に、リビジョン・未コミットの差分・目的を共有する。IDE 環境では、重い検証を `ticket queue-command` 経由で実行する。

## 5. 完了条件と確認方法

- [ ] **規則**: `check.mjs` が `crypto` / `node:crypto` からの `createHash` / `createHmac` / `timingSafeEqual`（と乱数の export）だけの named import を許し、それ以外の crypto の import を従来どおり報告する。`check.test.mjs` に許可と拒否の両方の例がある。ルート `AGENTS.md` Do 14 と後続プランの 1 章・6 章が新しい規則と一致している。
- [ ] **必達 17 件**（2.1）にマーカーが付き、ice-server / ice / dtls の facade から呼ばれている。`node tools/sans-io/check.mjs --list` が 204 件で、基準の 187 件から減ったものがない。
- [ ] **判定の対象 4 件**（2.2）について、診断の code・位置・行き先の波が後続プランに記録されている（通った場合はマーカー付き）。
- [ ] Node.js 24 以上で `npm run sans-io:scriptc` を実行し、次を確かめる。
  - 固定版 0.6.0 で facade の網羅漏れがない。
  - static-only coverage の reached / unreached / deferred のどこにも error がない（204 件と facade 7 個）。
  - 全 7 パッケージの `.lib.a` を生成できる。
- [ ] 挙動のテスト（足りないものを足す）:
  - ice-server: `Message.setAttribute` が同じインスタンスを返し、連鎖したときの wire 順序と `bytes` が変わらない。MESSAGE-INTEGRITY / -SHA256 / FINGERPRINT の既存テスト（`message-integrity.test.ts`、`wire-order.test.ts`）が変更なしで通る。
  - ice-server: `TurnServerProtocol` で `getPassword` を指定しないときに、従来どおり認証で失敗する。PASSWORD-ALGORITHMS の echo が一致しない・欠けている・一致する場合の結果が、置き換えの前後で同じ（`turn-long-term-credential.test.ts` に不足があれば足す）。
  - ice-server / ice: `getRawAttributeValue` が `Message` を受け取ったときと、構造的な object を受け取ったときに同じ値を返す。
  - ice: SPED（`sped/draft00`）と TURN の資格情報（`credentialChallengeOf` など）の既存テストが通る。
  - dtls: cookie と DTLS 1.3 の鍵導出の既存テストが変更なしで通る。
  - `tools/sans-io`: `npm run test:sans-io`。
- [ ] 次の検証が成功する。
  - `npm run format` の後の `npm run sans-io:check`。
  - 変更したパッケージ（ice-server / ice / dtls）の `npm test`。
  - ルートの `npm run type` と `npm run test:small`。
  - `packages/ice` の `npm run test:coturn` / `npm run test:pion-turn`（Docker。STUN の `Message` と TURN の経路に触れるため）。
  - `npm run e2e`（事前に `npm run install:browsers`）。
  - `packages/ice-server` の `npm run chrome-e2e`（`TurnServerProtocol` を変えるため）。
  - Typedoc に差が出た場合は `npm run doc:check` と `npm run test:types --workspace import-test`。
- [ ] 後続プランを更新している。
  - 「波 4a の実施結果」の節がある。内容は、マーカーの増減（パッケージ別、187 → 204 の見込み）、規則の変更の前後と理由、見送ったファイルと診断、新たに分かった scriptc の書き方（`super` の戻り値、`Buffer.equals`、callback の field の直接呼び出し）、検証の結果（Node.js と scriptc 0.6.0 の版を含む）、公開 API に影響がないことの確認結果。
  - 3 章の件数と行き先、4 章の波 4 の状態（4a 完了、4b は SRTP / DTLS cipher で未着手）、6 章の見直し条件が実測と一致している。

## 6. 追加要件: 波 4b に着手する（2026-12-19 追加）

レビューで「波 4b に着手してください」と追加要件を受けた。波 4a（1〜5 章）は完了済みで、ここでは追加分の範囲・判断・結果を書く。詳細は後続プラン（`docs/design/sans-io-followup-plan.md`）の 2〜5 章。

### 6.1 範囲

- **実施**: SRTP（`rtp/src/srtp/{cipher/**,context/**,session.ts}`）と、DTLS 1.2 の PRF（`dtls/src/cipher/{prf,utils}.ts`）。
- **残す**: DTLS の署名・鍵交換・証明書・AEAD（`cipher/{ec,namedCurve,signature12}.ts`、`cipher/tls13/{aead,signature}.ts`、`cipher/suites/aead.ts`、`context/{certificate,cipher}.ts`）と rtp の `extra/container/webm/{container,index}.ts`。
  - これらは `CipherContext`（flight から使う I/O 側）を通して provider を渡す必要があり、波 5 の `DtlsContext` の整理と関わる。
  - 後続プラン 5.3 に根と方針を書いた。

### 6.2 判断

- AES は provider で注入する。
  - scriptc 0.6.0 の `--lib` は `createCipheriv` / `createDecipheriv` を SC4005 で拒否するため。
  - `SrtpAesProvider` は `import type` で受け取る interface。`node:crypto` の実装 `nodeSrtpAes` は、マーカーなしの `srtp/cipher/nodeAes.ts` に置く。
  - HMAC-SHA1 は波 4a の規則（`createHmac` を `--lib` で判定）で、マーカー付きのファイルに残す。
- 公開 API:
  - `SrtpSession` / `SrtcpSession` のコンストラクタと `start` の引数は変えない。既定の `nodeSrtpAes` は `start` の中で渡す。
  - `Context` / `SrtpContext` / `SrtcpContext` と cipher のコンストラクタには provider の引数が増える。どれも `werift-rtp` の実行時 export ではない。
- ECDH を使う `prfPreMasterSecret` は、`cipher/prf.ts` からマーカーなしの `cipher/preMasterSecret.ts` に分ける。
- develop の `7ec2895bd` で入った webrtc `media/codec.ts` の `Partial<RTCRtpCodec>` の読み取りが、`sans-io:scriptc` の webrtc の `--lib` を落としていた（SC1090）。
  - マーカー付きのファイルなので、型の書き方だけを直した（挙動は同じ）。
- `--lib` の SC4005 は位置を持たず、facade のほかの export との組み合わせで出た。
  - facade の profile の `exports` の 2 分探索と、メソッドの本体の stub 化で絞った。
  - 絞った結果、2 つを直した。
    - `CipherAesGcm` の IV の関数に `RtpHeader` を渡していた → 数値で渡す。
    - union の cipher のメソッドに `RtpHeader` を渡していた → `instanceof` で絞ってから呼ぶ。
  - マーカーを外して回避したものはない。

### 6.3 完了条件（追加分）

- [x] SRTP の AES を provider で注入し、`srtp/cipher/{provider,base,index,ctr,gcm}.ts`・`srtp/context/{context,srtp,srtcp}.ts`・`srtp/session.ts` をマーカー付きにした。dtls の `cipher/prf.ts`・`cipher/utils.ts` をマーカー付きにした。マーカーは 204 → 215 件で、減ったものはない。
- [x] rtp（34 → 38 export）と dtls（49 → 51 export）の facade から、追加したマーカー付きファイルを呼んでいる。
- [x] Node.js v24.24.0 で `npm run sans-io:scriptc` が成功した。
  - facade の網羅漏れなし。
  - 215 件と facade 7 個の static-only coverage の error 0。
  - 7 パッケージの `.lib.a` を生成。
- [x] SRTP の既存テスト（`packages/rtp/tests/srtp`、74 tests）が、provider（`nodeSrtpAes`）を渡す形への書き換えだけで通った。対象は AES-CM / AES-GCM の RFC ベクタ、ROC、replay、SRTCP。
- [x] 広い検証: `npm run type`、`npm run test:small`、`npm run test:types --workspace import-test`、`npm run e2e`、生成 doc の再生成。結果は 6.4 に書く。
- [x] 後続プランを更新した（7 章の整理後は、2.1・2.2 の件数、3.2 の方式、4 章の書き方、5.3 の残り）。

### 6.4 検証の結果

- 環境と基点:
  - Node.js v24.24.0、scriptc 0.6.0。
  - 基点は `1f3676dd4`（develop の `7ec2895bd` を取り込み済み）と、未コミットの本件の差分。
  - 重い検証は `ticket queue-command` で実行した。
- `npm run sans-io:scriptc` 成功:
  - 215 件のマーカー付きファイル、coverage の blocker 0。
  - `common` / `dtls` / `ice` / `ice-server` / `rtp` / `sctp` / `webrtc` の `.lib.a` を生成。
  - 修正前の最終の実行では、rtp と webrtc の `--lib` が SC4005 / SC1090 で落ちていた（6.2）。
- `npm run format` の後の検査:
  - `npm run sans-io:check` 成功（215 件）。
  - `npm run test:sans-io` 成功（86 tests）。
- `npm run type`:
  - 1 回目は dtls の `tests/cipher/prf.test.ts` が `prfPreMasterSecret` を `cipher/prf` から import していて失敗した（分割で直し漏れ）。
  - import 先を `cipher/preMasterSecret` に直した後は成功。
- `npm run test:small`:
  - 1 回目は上の import 漏れで dtls の 8 tests が失敗した。
  - 修正後の再実行で成功。各パッケージの結果:

    | パッケージ | 結果 |
    | --- | --- |
    | common | 97 tests |
    | dtls | 2749 passed / 22 skipped |
    | ice | 3451 passed / 15 skipped |
    | ice-server | 93 tests と chrome-e2e 4 tests |
    | pbt | 210 tests |
    | rtp | 817 tests（`type:public` を含む） |
    | sctp | 685 tests |
    | werift | 6167 passed / 218 skipped |

- `npm run test:types --workspace import-test` 成功（`packages/webrtc` の build の後）。
- `npm run e2e` 成功（31 files / 88 tests と 4 files / 43 tests）。
- `npm run doc`:
  - 生成 doc の差は 4 ファイル（`doc/classes/{SrtpSession,SrtcpSession}.md`、`packages/rtp/doc/classes/{SrtpSession,SrtcpSession}.md`）。
    - `start` の「Inherited from `Session.start`」が消えた。
    - `SrtpSession.encrypt` の戻り値の型が `Buffer<ArrayBuffer>` になった。
  - 再生成を 2 回行い、差分のハッシュが一致した。
  - 差分はコミットしていないので、`doc:check` そのものは実行していない（未コミットの doc 差分があると失敗するため）。
  - `changelog.md` の Unreleased の Breaking changes に書いた。
- 未実施:
  - `npm run ci`。
  - `pbt:deep`（property テストの変更なし）。
  - `examples:e2e`。

## 7. 追加要件: 後続プランの整理とカバレッジの計画（2026-12-19 追加）

レビューで次の 2 点を受けた。

- 後続プラン（`docs/design/sans-io-followup-plan.md`）から、冗長な記述と検討途中の経過を除き、必要な情報を残したまま簡潔にまとめ直す。
- scriptc のライブラリモード（`--lib`）のカバレッジを上げるために、今後行うことを計画として書く。

### 7.1 整理の方針

- **残した情報**:
  - 規約と検査
  - 段階ごとの結果
  - 決めたこと（HMAC・hash の規則、暗号の provider 注入、ログの callback）
  - scriptc 0.6.0 で通る書き方
  - 残りのファイルとその診断
  - 見直し条件
- **書き方の統一**: 段階ごとに分かれていた scriptc の書き方を、型・クラス・呼び出し・Node.js の API の表にまとめ、重複を除いた。位置のない SC4005 の絞り込み方を手順として残した。
- **除いた情報**:
  - 波 0〜4a の作業手順
  - 着手時の見込みと probe の経過
  - 検証のコマンドとテスト件数
  - 旧 A〜E との対応表
  - 検証の記録は、各チケットと git 履歴にある。

### 7.2 計画の根拠（`920d19fd1` での棚卸し）

後続プラン 2.3 の方法で、未マーカーの製品コード 246 件を分けた。

| 区分 | 件数 |
| --- | --- |
| A: scriptc だけが障害 | 20 |
| B: full barrel から `Event` / `debug` / `isIPv4` を取るだけ | 10 と full barrel 6 件 |
| C: ほかの未マーカーのファイルを経由する | 65 |
| D: 自身に違反がある（`async` / `Promise` が 96 件） | 145 |

区分 A と B の未記録のファイルには、static-only coverage の診断を取り直して後続プラン 5 章に書いた。

これを元に、後続プラン 6 章に計画を書いた。

- 検査の基盤:
  - T1: `sans-io:scriptc` を CI で実行する。
  - T2: 棚卸しのスクリプトを置く。
  - T3: SC4005 の 2 分探索を自動化する。
  - T4: facade の網羅を export 単位にする。
- マーカーを増やす順番:
  1. 局所修正
  2. 構造の変更
  3. `Event` と hub の分離
  4. 暗号
  5. I/O 本体の状態機械化

### 7.3 完了条件（追加分）

- [x] 後続プランから作業経過と検証記録を除き、7.1 の情報を残してまとめ直した。
- [x] 後続プラン 6 章に、カバレッジを上げる計画（根拠、順番、見込み、公開 API への影響）がある。
- [x] チケットの後続プランへの参照（6 章）を、新しい章番号に合わせた。
- [x] 次のチケットで行うこと（T1・T2・計画 1 の作業、完了条件、検証）を、後続プラン 6.3 に書いた（2026-12-19 追加の依頼）。
