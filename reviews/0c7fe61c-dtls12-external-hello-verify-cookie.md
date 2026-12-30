---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが発行した Cookie で DTLS 1.2 サーバーが接続できるようにした（#937）"
  dock: right
  baseCommit: "255120458704800ccbd80682929daf93e8fd24d5"
  lineBase:
    ".": "bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/README.md": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/src/server.ts": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/src/socket.ts": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/tests/e2e/externalHvrListener.ts": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/tests/e2e/readme_examples.test.ts": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
    "packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts": "working@bcbb3a6cbbf7ef0795acb8fe539616dfc7498fde"
---
# 外部リスナーが発行した Cookie で DTLS 1.2 サーバーが接続できるようにした（#937）

## 概要

`DtlsServer` に `verifyHelloVerifyCookie` を指定すると、HelloVerifyRequest（HVR、送信元を確かめる往復）をアプリ側の外部リスナーに任せられます。これまでは、サーバー内部の秘密鍵で作った Cookie しか受理できず、外部で検証済みの ClientHello にも HVR を返し直していました。オプションを指定しないときの動作は変えていません。

この解説は、3 回目の確認レビューの指摘に対応した後の作業ツリー（HEAD `bcbb3a6cb` に未コミットの修正を加えた状態、2026-12-30）を対象にしています。

<style>
.flow text{font:11px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 740 430" width="100%" role="img" aria-label="DTLS 1.2 サーバーの ClientHello 処理の変更前後">
<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1082" tabindex="0"><rect x="260" y="10" width="220" height="44" rx="6"/><text x="268" y="28">① client_hello_1</text><text x="268" y="45">server.ts:1082</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1275" tabindex="0"><rect x="10" y="120" width="200" height="44" rx="6"/><text x="18" y="138">② 内部 Cookie（既定）</text><text x="18" y="155">server.ts:1275</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:925" tabindex="0"><rect x="260" y="120" width="220" height="44" rx="6"/><text x="268" y="138">③ 受理済み・検証中の処理</text><text x="268" y="155">server.ts:925</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:969" tabindex="0"><rect x="510" y="120" width="200" height="44" rx="6"/><text x="518" y="138">④ 外部検証</text><text x="518" y="155">server.ts:969</text></g>
<g class="box"><rect x="260" y="240" width="220" height="44" rx="6"/><text x="268" y="258">Flight4 を再送</text><text x="268" y="275">検証器は呼ばない</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:782" tabindex="0"><rect x="510" y="240" width="200" height="44" rx="6"/><text x="518" y="258">⑤ commit → Flight4</text><text x="518" y="275">server.ts:782</text></g>
<g class="box"><rect x="385" y="350" width="220" height="44" rx="6"/><text x="393" y="368">⑥ 破棄</text><text x="393" y="385">HVR も Alert も返さない</text></g>
<path class="removed" d="M260 32H50V120" marker-end="url(#ah)"/>
<text x="60" y="26">develop: 内部検証で不一致</text>
<text x="60" y="48">→ HVR を返し直す</text>
<path class="same" d="M300 54L160 120" marker-end="url(#ah)"/><text x="100" y="92">オプションなし</text>
<path class="added" d="M370 54V120" marker-end="url(#ah)"/><text x="376" y="84">受理済み・検証中</text>
<path class="added" d="M450 54L610 120" marker-end="url(#ah)"/><text x="548" y="82">未受理</text>
<path class="added" d="M330 164V240" marker-end="url(#ah)"/><text x="336" y="204">同一の再送</text>
<path class="added" d="M480 142H496V350" marker-end="url(#ah)"/><text x="420" y="320">それ以外</text>
<path class="added" d="M610 164V240" marker-end="url(#ah)"/><text x="616" y="204">true だけ</text>
<path class="added" d="M710 142H725V372H605" marker-end="url(#ah)"/><text x="612" y="366">それ以外</text>
<g transform="translate(10 405)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">外部モードで消えた経路</text><line class="added" x1="340" y1="10" x2="364" y2="10"/><text x="370" y="14">足した経路</text></g>
</svg>

図の番号は次の章の段落に対応します。

## 主要変更

### 処理の分岐（`server.ts`）

① 入口は [packages/dtls/src/server.ts:1082](review-diff:packages/dtls/src/server.ts:1082) です。オプションがあり、ClientHello を受理済みか検証器の実行中なら ③、未受理なら ④ に進みます。③ の判定は、ClientHello のパースとバージョン選択より前に行います。

② オプションがない場合は、内部 Cookie の従来の経路です。commit（ClientHello を接続に確定する処理）を ⑤ に切り出し、[packages/dtls/src/server.ts:1275](review-diff:packages/dtls/src/server.ts:1275) から呼びます。

③ [packages/dtls/src/server.ts:925](review-diff:packages/dtls/src/server.ts:925) は、送信元（`peerKey`）と受信バイト列（Cookie を含む）が受理したものと一致する場合にだけ、キャッシュ済みの Flight4（ServerHello から ServerHelloDone まで）を再送します。serverRandom と ECDHE の鍵は作り直しません。比較する値の保存先は [packages/dtls/src/context/dtls.ts:72](review-diff:packages/dtls/src/context/dtls.ts:72) です。

④ [packages/dtls/src/server.ts:969](review-diff:packages/dtls/src/server.ts:969) は、Cookie のある ClientHello を検証器に渡します。[packages/dtls/src/server.ts:849](review-diff:packages/dtls/src/server.ts:849) が受理するのは、同期で返った `true` だけです。検証器には Cookie と ClientHello の**コピー**を渡します。検証器を呼んだ後は、サーバーの終了、世代の切り替え、別の ClientHello の commit がないことを確かめてから、`await` を挟まずに ⑤ へ進みます。

⑤ [packages/dtls/src/server.ts:782](review-diff:packages/dtls/src/server.ts:782) で commit し、送信元を固定して Flight4 を送ります。検証器が `true` を返しても、暗号スイート・曲線・署名方式・SRTP プロファイルのどれかが合わなければ commit しません。`datagram-address` では何も送らずに待ち受けを続けるので、同じ ClientHello の再送で検証器がもう一度呼ばれます。`unpinned` と `authenticated-single-peer` では `handshake_failure` で終了します（[packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:852](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:852)）。

⑥ 受理しない ClientHello は黙って破棄します。受理前は、パースできない ClientHello（[packages/dtls/src/server.ts:1104](review-diff:packages/dtls/src/server.ts:1104)）、共通バージョンのない ClientHello（[packages/dtls/src/server.ts:1149](review-diff:packages/dtls/src/server.ts:1149)）、平文の Alert（[packages/dtls/src/socket.ts:1197](review-diff:packages/dtls/src/socket.ts:1197)）も、すべての `peerIdentityMode` で同じ扱いです。

接続後にクライアントが再起動した場合（`acceptPeerRestart`）は、[packages/dtls/src/server.ts:505](review-diff:packages/dtls/src/server.ts:505) が同じ方針で処理します。Cookie のない ClientHello は破棄し、Cookie のあるものは検証器に渡します。受理した後、その再起動のハンドシェイクが進行中の間は、同じ ClientHello で検証器を呼びません。チケットには記載のない追加対応です。

### 公開 API

- オプション: [packages/dtls/src/socket.ts:2746](review-diff:packages/dtls/src/socket.ts:2746)
- 検証器に渡す型 `Dtls12HelloVerifyCookieContext`（`peerKey` / `clientHello` / `remoteAddress`）: [packages/dtls/src/socket.ts:2779](review-diff:packages/dtls/src/socket.ts:2779)
- 構成の検査: [packages/dtls/src/socket.ts:2871](review-diff:packages/dtls/src/socket.ts:2871)。関数でない値と、DTLS 1.3 専用の構成はコンストラクタで throw します
- 正規化ヘルパー `normalizeDtls12ClientHelloForCookie`: [packages/dtls/src/handshake/extensions/cookie.ts:179](review-diff:packages/dtls/src/handshake/extensions/cookie.ts:179)。Cookie を空に、random を 0 にし、残りは受信したバイトのまま返します
- export: [packages/dtls/src/index.ts](review-diff:packages/dtls/src/index.ts)

### テスト、文書、周辺

- 実 UDP の外部リスナーと検証器の実装例: [packages/dtls/tests/e2e/externalHvrListener.ts:242](review-diff:packages/dtls/tests/e2e/externalHvrListener.ts:242)
- 使い方と契約: [packages/dtls/README.md:256](review-diff:packages/dtls/README.md:256)
- README の接続例 3 つをそのまま実行するテスト: [packages/dtls/tests/e2e/readme_examples.test.ts:21](review-file:packages/dtls/tests/e2e/readme_examples.test.ts:21)。外部リスナーの例に `signatureHash` がなく、Cookie の検証に成功しても接続できない誤りがあったため追加しました
- Sans-I/O（I/O を持たないモジュール）のビルドから公開ヘルパーを呼ぶ追加: [tools/sans-io/scriptc/dtls.entry.mts](review-diff:tools/sans-io/scriptc/dtls.entry.mts)
- Pion 相互接続テストは、サーバーの出力が echo より遅れて届く競合を直しました: [packages/dtls/tests/e2e/pion/interop.test.ts](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts)
- Pion の Dockerfile の Go を 1.25 に上げました: [packages/dtls/tests/e2e/pion/Dockerfile](review-diff:packages/dtls/tests/e2e/pion/Dockerfile)

## 具体例：最初の Flight4 が失われた場合

単回使用の検証器を使い、サーバーの Flight4 が 1 回失われる場合を追います。

1. クライアントが Cookie なしの CH1 を送り、リスナーが Cookie A の HVR を返します。
2. クライアントが Cookie A の CH2 を送ります。リスナーは確認してからサーバーを作り、CH2 を渡します。
3. 経路は ① → ④ → ⑤ です。検証器が `true` を返し、Flight4 を送りますが、これが失われます。
4. クライアントが同じ CH2 を再送します。経路は ① → ③ で、検証器を呼ばずに Flight4 を再送し、接続が完了します。

#937 の元の実装は、4 で検証器をもう一度呼んでいました。単回使用の検証器は `false` を返し、サーバーは内部 Cookie の HVR を返すため、接続できませんでした。この状況のテストは [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:360](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:360) です。

## 判断理由

| 判断 | 採らなかった案と理由 |
| --- | --- |
| オプションを指定したら、HVR の生成も検証も外部に任せる | 生成と検証をまとめた Provider 方式は、チケットで任意の扱いです。最小構成を採りました |
| 検証器の呼び出しを、commit した後は繰り返さない | 毎回呼ぶと、単回使用や短い期限の検証器が再送を拒否します |
| Cookie だけが違う再送は破棄する | Flight4 を再送しても回復しません。Finished は CH2 の Cookie を含むハッシュを検証するためです。隔離した複製で試し、再送してもしなくても `DecryptError` になりました（実装時の記録） |
| 拒否してもサーバーを close しない | 偽装した ClientHello 1 個で、正規の接続待ちが終わるのを防ぎます |
| 再シリアライズせず、受信バイト列を渡す | リスナーが CH1 から作った束縛と同じ内容を比較するためです |

## 確認すべき点・リスク

1. **`true` を返した ClientHello で検証器がもう一度呼ばれる場合がある。** `datagram-address` で交渉に失敗したときです。受理数を数える検証器や単回使用の検証器は、これを前提にする必要があります。
2. **外部モードの既定の振る舞い。** 受理しない入力には何も返さないので、失敗の原因はクライアント側から分かりません。接続しないサーバーを破棄するタイムアウトは、アプリが持つ必要があります。
3. **同じ CH1 には同じ Cookie を返す。** 違う Cookie にクライアントが乗り換えると、ハンドシェイクは失敗します。例は発行時刻を 10 秒単位に丸めますが、境界をまたぐ再送では起こり得ます。werift 以外のクライアントでの挙動は未確認です。
4. **デュアルスタック。** リスナーは DTLS 1.3 の ClientHello に HVR を返さず、そのままサーバーへ渡します。この場合は送信元を確かめる前に状態を持つので、サーバー数に上限が必要です。
5. **例のリスナーの制限。** 1 つのデータグラムに収まらない（分割された）ClientHello は読めません。
6. **例のリスナーの上限は全送信元で共通です。** 接続待ちのサーバーを既定で 1,000 台までに制限します（[packages/dtls/tests/e2e/externalHvrListener.ts:323](review-file:packages/dtls/tests/e2e/externalHvrListener.ts:323)）。デュアルスタックでは、偽装した DTLS 1.3 の送信元がこの枠を使い切ると、新しい接続を受けられません。実運用では、1.3 の送信元を別に数えるなどの対策が必要です。

公開 API は追加だけです。証明書と fingerprint の検証、DTLS 1.3 のエンジン、WebRTC の呼び出し方は変えていません。

## 検証結果

3 回目の確認レビューへの修正を加えた、最終のコードで実行しました（2026-12-30）。

| 条件 | 結果 |
| --- | --- |
| `npm run ci` | 15 ステップ中 13 が成功。`doc:check` は未コミットの `doc/` があるため失敗。sctp は `timer3Restart converts rto seconds to milliseconds` の 1 件が失敗し、再実行では全件成功。sctp のコードは develop と同じで、タイマーの残り時間が 5000 ms ちょうどであることを求めるテストが 6 ms の遅れで落ちた |
| `npm run doc:check`（同じ内容をコミットした複製） | 成功 |
| `npm run sans-io:scriptc` | 成功 |
| dtls の `pbt:deep` 全スイート（`--baseline` なし） | 失敗 0、flaky 0（外部 Cookie は 600 件） |
| `npm run test:pion:docker` | 2 件とも成功 |
| README の例から `signatureHash` を外して実行 | 例を実行するテストが失敗（誤りを検出できることの確認） |
| 交渉の失敗を常に致命的にする変更を入れて実行 | 外部 Cookie の e2e と property test が失敗（同上） |

Firefox E2E と BoringSSL 相互接続は実行していません。

### 主なテスト

- 実 UDP のリスナー経由の接続と双方向通信: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:192](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:192)
- `true` 以外の戻り値: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:517](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:517)
- 受理後の別の ClientHello の破棄: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:613](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:613)
- 受理前の偽装入力の破棄: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:800](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:800)
- 受理後と検証器の中からの不正な ClientHello: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:930](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:930)、[packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:978](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:978)
- property test: [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts)。受け入れ前後の偽装・分割・交渉失敗の ClientHello と、接続後の再起動の 2 つの性質を確かめます
