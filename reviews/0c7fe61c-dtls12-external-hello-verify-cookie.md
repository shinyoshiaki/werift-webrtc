---
ide:
  viewer: review-document
  version: 1
  title: "外部リスナーが発行した Cookie で DTLS 1.2 サーバーが接続できるようにした（#937）"
  dock: right
  baseCommit: "255120458704800ccbd80682929daf93e8fd24d5"
  lineBase:
    ".": "50799b9ca8a96ce9afe62846575af5abc9461077"
---
# 外部リスナーが発行した Cookie で DTLS 1.2 サーバーが接続できるようにした（#937）

## 概要

`DtlsServer` に `verifyHelloVerifyCookie` を指定すると、HelloVerifyRequest（HVR、送信元を確かめる往復）をアプリ側の外部リスナーに任せられます。これまではサーバー内部の秘密鍵で作った Cookie しか受理できず、外部で検証済みの ClientHello にも HVR を返し直していました。追加はオプトインで、指定しないときの動作は変えていません。

対象は develop（`a0573c733`）から最終承認された `50799b9ca` までの差分です。

## 全体マップ

変更の中心は `server.ts` の ClientHello の分岐です。箱の「章」は本文の章番号です。

<style>
.flow text{font:11px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 740 320" width="100%" role="img" aria-label="外部リスナー、DtlsServer、検証器のつながり">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">DtlsClient</text><text x="18" y="55">CH1 / CH2 を送る</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/tests/e2e/externalHvrListener.ts:323" tabindex="0"><rect x="270" y="20" width="200" height="44" rx="6"/><text x="278" y="38">外部リスナー（章1）</text><text x="278" y="55">externalHvrListener.ts:323</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1082" tabindex="0"><rect x="530" y="20" width="200" height="44" rx="6"/><text x="538" y="38">DtlsServer の分岐</text><text x="538" y="55">server.ts:1082</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:969" tabindex="0"><rect x="10" y="150" width="170" height="44" rx="6"/><text x="18" y="168">章1 受理前の検証</text><text x="18" y="185">server.ts:969</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:925" tabindex="0"><rect x="195" y="150" width="170" height="44" rx="6"/><text x="203" y="168">章2 commit 後</text><text x="203" y="185">server.ts:925</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1108" tabindex="0"><rect x="380" y="150" width="170" height="44" rx="6"/><text x="388" y="168">章3 偽装入力の破棄</text><text x="388" y="185">server.ts:1108</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:505" tabindex="0"><rect x="565" y="150" width="165" height="44" rx="6"/><text x="573" y="168">章4 再起動</text><text x="573" y="185">server.ts:505</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/socket.ts:2746" tabindex="0"><rect x="10" y="240" width="220" height="44" rx="6"/><text x="18" y="258">検証器（アプリが実装）</text><text x="18" y="275">socket.ts:2746</text></g>
<path class="same" d="M210 42H270" marker-end="url(#m0)"/>
<path class="added" d="M470 42H530" marker-end="url(#m0)"/><text x="474" y="34">CH2</text>
<path class="added" d="M630 64V110H95V150" marker-end="url(#m0)"/>
<path class="added" d="M630 110H280V150" marker-end="url(#m0)"/>
<path class="added" d="M630 110H465V150" marker-end="url(#m0)"/>
<path class="added" d="M648 64V150" marker-end="url(#m0)"/>
<path class="added" d="M95 194V240" marker-end="url(#m0)"/><text x="101" y="222">Cookie と ClientHello</text>
<g transform="translate(10 295)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路</text></g>
</svg>

公開 API は次の 3 つが増えました。

- オプション `verifyHelloVerifyCookie`: [packages/dtls/src/socket.ts:2746](review-diff:packages/dtls/src/socket.ts:2746)
- 検証器に渡す型 `Dtls12HelloVerifyCookieContext`（`peerKey` / `clientHello` / `remoteAddress`）: [packages/dtls/src/socket.ts:2779](review-diff:packages/dtls/src/socket.ts:2779)
- 正規化ヘルパー `normalizeDtls12ClientHelloForCookie`（Cookie を空に、random を 0 にする）: [packages/dtls/src/handshake/extensions/cookie.ts:179](review-diff:packages/dtls/src/handshake/extensions/cookie.ts:179)、export は [packages/dtls/src/index.ts:13](review-diff:packages/dtls/src/index.ts:13)

構成の誤りはコンストラクタで throw します。対象は、関数でない値と、DTLS 1.2 を含まない `protocolVersions` です（[packages/dtls/src/socket.ts:2871](review-diff:packages/dtls/src/socket.ts:2871)）。外部リスナーは werift の機能ではなく、テスト内の実装例（[packages/dtls/tests/e2e/externalHvrListener.ts:323](review-diff:packages/dtls/tests/e2e/externalHvrListener.ts:323)）です。

## 章1 受理前: 検証器が true を返した ClientHello だけを commit する

内部 Cookie の検証と HVR の返送を、検証器の呼び出しと破棄に置き換えました。

<style>
.f1 text{font:11px var(--review-mono);fill:currentColor}
.f1 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f1 .same{stroke:var(--review-muted);fill:none}
.f1 .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.f1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f1 [data-review-link]{cursor:pointer}
.f1 [data-review-link]:hover rect,.f1 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f1" viewBox="0 0 740 360" width="100%" role="img" aria-label="受理前の ClientHello 処理の変更前後">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="250" y="10" width="240" height="44" rx="6"/><text x="258" y="28">CH2（外部の Cookie 付き）</text><text x="258" y="45">未受理のサーバー</text></g>
<g class="box"><rect x="10" y="110" width="220" height="44" rx="6"/><text x="18" y="128">内部 Cookie の照合</text><text x="18" y="145">不一致になる</text></g>
<g class="box"><rect x="10" y="220" width="220" height="44" rx="6"/><text x="18" y="238">HVR を返し直す</text><text x="18" y="255">flight2</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:969" tabindex="0"><rect x="300" y="110" width="240" height="44" rx="6"/><text x="308" y="128">① 外部モードの入口</text><text x="308" y="145">server.ts:969</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:849" tabindex="0"><rect x="300" y="200" width="240" height="44" rx="6"/><text x="308" y="218">② 検証器の呼び出し</text><text x="308" y="235">server.ts:849</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:782" tabindex="0"><rect x="300" y="290" width="240" height="44" rx="6"/><text x="308" y="308">③ commit → Flight4</text><text x="308" y="325">server.ts:782</text></g>
<g class="box"><rect x="600" y="200" width="130" height="44" rx="6"/><text x="608" y="218">④ 破棄</text><text x="608" y="235">応答しない</text></g>
<path class="removed" d="M250 32H120V110" marker-end="url(#m1)"/>
<path class="removed" d="M120 154V220" marker-end="url(#m1)"/><text x="126" y="190">不一致</text>
<path class="added" d="M400 54V110" marker-end="url(#m1)"/><text x="406" y="86">オプションあり</text>
<path class="added" d="M420 154V200" marker-end="url(#m1)"/><text x="426" y="181">Cookie あり</text>
<path class="added" d="M540 132H665V200" marker-end="url(#m1)"/><text x="570" y="126">Cookie なし</text>
<path class="added" d="M540 222H600" marker-end="url(#m1)"/><text x="544" y="214">true 以外</text>
<path class="added" d="M420 244V290" marker-end="url(#m1)"/><text x="426" y="272">true</text>
<g transform="translate(10 335)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">消えた経路</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路</text></g>
</svg>

① [packages/dtls/src/server.ts:969](review-diff:packages/dtls/src/server.ts:969) は、Cookie のない ClientHello を破棄します。内部の `cookieSecret` は、Cookie の生成にも照合にも使いません。

② [packages/dtls/src/server.ts:849](review-diff:packages/dtls/src/server.ts:849) は、Cookie と受信した ClientHello のコピーを検証器に渡します。受理するのは同期で返った `true` だけです。例外、Promise、`1` のような truthy な値は拒否します。

③ 検証器の呼び出し後に、サーバーの終了、RX 世代の切り替え、別の ClientHello の commit がないことを再確認します。その後 `await` を挟まずに [packages/dtls/src/server.ts:782](review-diff:packages/dtls/src/server.ts:782) で commit し、送信元を固定して Flight4（ServerHello から ServerHelloDone まで）を送ります。この関数は内部 Cookie の経路からも呼びます（[packages/dtls/src/server.ts:1275](review-diff:packages/dtls/src/server.ts:1275)）。

④ 破棄した場合は、HVR も Alert も返さず、サーバーを close もしません。

**`true` だけでは commit されません。** 暗号スイート、曲線、署名方式、SRTP プロファイルのどれかが合わないと交渉に失敗します。`datagram-address` では何も送らずに待ち続けるので、再送で検証器がもう一度呼ばれます。`unpinned` と `authenticated-single-peer` では `handshake_failure` で終了します。

確認方法:

- 実 UDP の接続と双方向通信: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:192](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:192)
- `true` 以外の戻り値: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:517](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:517)
- 交渉失敗: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:852](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:852)

差分の読み順: [packages/dtls/src/server.ts:1182](review-diff:packages/dtls/src/server.ts:1182) → [packages/dtls/src/server.ts:969](review-diff:packages/dtls/src/server.ts:969) → [packages/dtls/src/server.ts:849](review-diff:packages/dtls/src/server.ts:849) → [packages/dtls/src/server.ts:782](review-diff:packages/dtls/src/server.ts:782)

## 章2 commit 後: 同じ ClientHello の再送だけに Flight4 を返す

commit 後は検証器を呼びません。パースとバージョン選択より前に、送信元と受信バイト列の一致だけで判定します。

<style>
.f2 text{font:11px var(--review-mono);fill:currentColor}
.f2 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f2 .same{stroke:var(--review-muted);fill:none}
.f2 .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.f2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f2 [data-review-link]{cursor:pointer}
.f2 [data-review-link]:hover rect,.f2 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f2" viewBox="0 0 740 330" width="100%" role="img" aria-label="commit 後の ClientHello 処理の変更前後">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="260" y="10" width="220" height="44" rx="6"/><text x="268" y="28">commit 後の ClientHello</text><text x="268" y="45">再送または偽装</text></g>
<g class="box"><rect x="10" y="100" width="200" height="44" rx="6"/><text x="18" y="118">パースとバージョン選択</text><text x="18" y="135">内部 Cookie の照合</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:925" tabindex="0"><rect x="360" y="100" width="240" height="44" rx="6"/><text x="368" y="118">① 同一性の判定</text><text x="368" y="135">server.ts:925</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/context/dtls.ts:72" tabindex="0"><rect x="10" y="190" width="240" height="44" rx="6"/><text x="18" y="208">② commit した値</text><text x="18" y="225">context/dtls.ts:72</text></g>
<g class="box"><rect x="280" y="210" width="200" height="44" rx="6"/><text x="288" y="228">③ Flight4 を再送</text><text x="288" y="245">鍵は作り直さない</text></g>
<g class="box"><rect x="540" y="210" width="190" height="44" rx="6"/><text x="548" y="228">④ 破棄</text><text x="548" y="245">応答しない</text></g>
<path class="removed" d="M260 32H110V100" marker-end="url(#m2)"/><text x="116" y="76">外部モードでは通らない</text>
<path class="added" d="M430 54V100" marker-end="url(#m2)"/><text x="436" y="82">オプションあり</text>
<path class="added" d="M250 212H265V122H360" marker-end="url(#m2)"/><text x="271" y="116">比較元</text>
<path class="added" d="M420 144V210" marker-end="url(#m2)"/><text x="426" y="182">完全一致</text>
<path class="added" d="M560 144V210" marker-end="url(#m2)"/><text x="566" y="182">それ以外</text>
<g transform="translate(10 300)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">消えた経路</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路</text></g>
</svg>

① [packages/dtls/src/server.ts:925](review-diff:packages/dtls/src/server.ts:925) は、`peerKey` と ClientHello のバイト列（Cookie を含む）を比べます。検証器の実行中に届いた ClientHello も、ここで破棄します。

② 比較元は commit のときに保存します（[packages/dtls/src/context/dtls.ts:72](review-diff:packages/dtls/src/context/dtls.ts:72)）。

③ 一致すればキャッシュ済みの Flight4 を再送します。serverRandom と ECDHE の鍵は変わりません。単回使用や短い期限の検証器でも、再送は妨げられません。

④ 別の Cookie、別の送信元、別の内容、パースできない内容、DTLS 1.3 を提示する内容は、すべて破棄します。

確認方法: 再送は [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:360](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:360)、別の ClientHello の破棄は [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:613](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:613) と [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:935](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:935) です。

差分の読み順: [packages/dtls/src/server.ts:1082](review-diff:packages/dtls/src/server.ts:1082) → [packages/dtls/src/server.ts:925](review-diff:packages/dtls/src/server.ts:925) → [packages/dtls/src/context/dtls.ts:72](review-diff:packages/dtls/src/context/dtls.ts:72)

## 章3 受理前の偽装入力で、待ち受け中のサーバーを終わらせない

外部モードでは送信元を何も証明していないので、異常な入力はすべての `peerIdentityMode` で黙って捨てます。

<style>
.f3 text{font:11px var(--review-mono);fill:currentColor}
.f3 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f3 .same{stroke:var(--review-muted);fill:none}
.f3 .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.f3 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f3 [data-review-link]{cursor:pointer}
.f3 [data-review-link]:hover rect,.f3 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f3" viewBox="0 0 740 320" width="100%" role="img" aria-label="受理前の異常な入力の扱いの変更前後">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1108" tabindex="0"><rect x="10" y="10" width="220" height="44" rx="6"/><text x="18" y="28">① パースできない CH</text><text x="18" y="45">server.ts:1108</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:1149" tabindex="0"><rect x="260" y="10" width="220" height="44" rx="6"/><text x="268" y="28">② 共通バージョンなし</text><text x="268" y="45">server.ts:1149</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/socket.ts:1198" tabindex="0"><rect x="510" y="10" width="220" height="44" rx="6"/><text x="518" y="28">③ 平文の Alert</text><text x="518" y="45">socket.ts:1198</text></g>
<g class="box"><rect x="100" y="180" width="220" height="44" rx="6"/><text x="108" y="198">例外・Alert・終了</text><text x="108" y="215">条件により致命的</text></g>
<g class="box"><rect x="420" y="180" width="220" height="44" rx="6"/><text x="428" y="198">ログに残して破棄</text><text x="428" y="215">正規の CH を待ち続ける</text></g>
<path class="removed" d="M80 54V180H100" marker-end="url(#m3)"/>
<path class="removed" d="M300 54V130H210V180" marker-end="url(#m3)"/>
<path class="removed" d="M560 54V110H260V180" marker-end="url(#m3)"/>
<path class="added" d="M160 54V90H450V180" marker-end="url(#m3)"/>
<path class="added" d="M430 54V180" marker-end="url(#m3)"/>
<path class="added" d="M620 54V180" marker-end="url(#m3)"/>
<g transform="translate(10 285)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">外部モードで消えた経路</text><line class="added" x1="200" y1="10" x2="224" y2="10"/><text x="230" y="14">足した経路</text></g>
</svg>

① [packages/dtls/src/server.ts:1108](review-diff:packages/dtls/src/server.ts:1108): オプションがなければ従来どおり例外を投げ、あれば破棄します。

② [packages/dtls/src/server.ts:1149](review-diff:packages/dtls/src/server.ts:1149): 従来は `protocol_version` の Alert を返し、認証済みの経路では致命的エラーにします。外部モードでは何もしません。

③ [packages/dtls/src/socket.ts:1198](review-diff:packages/dtls/src/socket.ts:1198): commit 前の平文 Alert を破棄します。判定は [packages/dtls/src/socket.ts:1237](review-diff:packages/dtls/src/socket.ts:1237) です。

確認方法: [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:800](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:800)

差分の読み順: [packages/dtls/src/server.ts:1108](review-diff:packages/dtls/src/server.ts:1108) → [packages/dtls/src/server.ts:1149](review-diff:packages/dtls/src/server.ts:1149) → [packages/dtls/src/socket.ts:1198](review-diff:packages/dtls/src/socket.ts:1198) → [packages/dtls/src/socket.ts:1237](review-diff:packages/dtls/src/socket.ts:1237)

## 章4 接続後の再起動でも内部 HVR を送らない

`acceptPeerRestart` を使う場合も同じ方針にしました。チケットに記載のない追加対応です。

<style>
.f4 text{font:11px var(--review-mono);fill:currentColor}
.f4 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f4 .same{stroke:var(--review-muted);fill:none}
.f4 .removed{stroke:var(--review-danger);stroke-width:1.6;stroke-dasharray:6 4;fill:none}
.f4 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f4 [data-review-link]{cursor:pointer}
.f4 [data-review-link]:hover rect,.f4 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f4" viewBox="0 0 740 320" width="100%" role="img" aria-label="再起動の ClientHello 処理の変更前後">
<defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:443" tabindex="0"><rect x="260" y="10" width="220" height="44" rx="6"/><text x="268" y="28">再起動の ClientHello</text><text x="268" y="45">server.ts:443</text></g>
<g class="box"><rect x="10" y="110" width="200" height="44" rx="6"/><text x="18" y="128">内部の HVR と照合</text><text x="18" y="145">restart 用の秘密鍵</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:522" tabindex="0"><rect x="260" y="110" width="220" height="44" rx="6"/><text x="268" y="128">① 保留中の後継を確認</text><text x="268" y="145">server.ts:522</text></g>
<g class="box" data-review-link="review-diff:packages/dtls/src/server.ts:544" tabindex="0"><rect x="260" y="220" width="220" height="44" rx="6"/><text x="268" y="238">② 後継サーバーを開始</text><text x="268" y="255">server.ts:544</text></g>
<g class="box"><rect x="540" y="220" width="190" height="44" rx="6"/><text x="548" y="238">③ 破棄</text><text x="548" y="255">接続は変えない</text></g>
<path class="removed" d="M260 32H110V110" marker-end="url(#m4)"/><text x="116" y="80">外部モードでは通らない</text>
<path class="added" d="M370 54V110" marker-end="url(#m4)"/><text x="376" y="86">オプションあり</text>
<path class="added" d="M370 154V220" marker-end="url(#m4)"/><text x="376" y="192">検証器が true</text>
<path class="added" d="M480 132H635V220" marker-end="url(#m4)"/><text x="490" y="126">Cookie なし・拒否</text>
<g transform="translate(10 290)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">消えた経路</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路</text></g>
</svg>

① [packages/dtls/src/server.ts:522](review-diff:packages/dtls/src/server.ts:522): 同じ clientRandom の後継が保留中なら、検証器を呼ばずに後継へ渡します。

② [packages/dtls/src/server.ts:544](review-diff:packages/dtls/src/server.ts:544): 後継には「受理済みと同じ送信元、Cookie、内容」だけを `true` にする検証器を持たせます。後継の失敗やタイムアウトの後に届いたコピーでは、アプリの検証器が再び呼ばれます。

③ Cookie のない ClientHello は破棄します。そのため外部リスナーは、サーバーがある送信元の Cookie なし ClientHello にも、自分で HVR を返す必要があります。

確認方法: 切り替えは [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:409](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:409)、破棄は [packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:453](review-file:packages/dtls/tests/e2e/self12_external_cookie_verifier.test.ts:453) です。

差分の読み順: [packages/dtls/src/server.ts:443](review-diff:packages/dtls/src/server.ts:443) → [packages/dtls/src/server.ts:505](review-diff:packages/dtls/src/server.ts:505) → [packages/dtls/src/server.ts:522](review-diff:packages/dtls/src/server.ts:522) → [packages/dtls/src/server.ts:544](review-diff:packages/dtls/src/server.ts:544)

## 具体例: 最初の Flight4 が失われた場合

単回使用の検証器を使い、サーバーの Flight4 が 1 回失われる場合を追います。

1. クライアントが Cookie なしの CH1 を送り、リスナーが Cookie A の HVR を返します。
2. クライアントが Cookie A の CH2 を送ります。リスナーは確認してからサーバーを作り、CH2 を渡します。
3. サーバーは章1を通ります。検証器が `true` を返して commit し、Flight4 を送りますが、これが失われます。
4. クライアントが同じ CH2 を再送します。サーバーは章2を通り、検証器を呼ばずに Flight4 を再送して、接続が完了します。

元の #937 の実装は 4 で検証器をもう一度呼んでいました。単回使用の検証器は `false` を返し、サーバーは内部 Cookie の HVR を返すため、接続できませんでした。

## 文書、テスト、周辺の変更

- 使い方と契約: [packages/dtls/README.md:256](review-diff:packages/dtls/README.md:256)
- README の接続例 3 つを実行するテスト: [packages/dtls/tests/e2e/readme_examples.test.ts:140](review-file:packages/dtls/tests/e2e/readme_examples.test.ts:140)。以前の例は `signatureHash` がなく、Cookie の検証に成功しても接続できませんでした。
- property test: [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts:120](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts:120)（接続前）と [packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts:493](review-file:packages/dtls/tests/pbt/externalCookie/externalCookieProperty.test.ts:493)（再起動）
- Sans-I/O ビルドから正規化ヘルパーを呼ぶ追加: [tools/sans-io/scriptc/dtls.entry.mts:573](review-diff:tools/sans-io/scriptc/dtls.entry.mts:573)
- Pion 相互接続テストの競合の修正: [packages/dtls/tests/e2e/pion/interop.test.ts:122](review-diff:packages/dtls/tests/e2e/pion/interop.test.ts:122)
- Pion の Dockerfile の Go を 1.25 に更新: [packages/dtls/tests/e2e/pion/Dockerfile:5](review-diff:packages/dtls/tests/e2e/pion/Dockerfile:5)

`changelog.md` と `doc/` も更新しています。

## 判断理由

| 判断 | 理由と、採らなかった案 |
| --- | --- |
| オプションを指定したら、HVR の生成も照合も外部に任せる | 生成と照合をまとめた Provider 方式はチケットで任意のため、最小構成にした |
| commit 後は検証器を呼ばない | 毎回呼ぶと、単回使用や短い期限の検証器が再送を拒否する |
| Cookie だけが違う再送も破棄する | Finished は CH2 の Cookie を含むハッシュを検証するので、Flight4 を再送しても回復しない |
| 拒否してもサーバーを close しない | 偽装した ClientHello 1 個で、正規の接続待ちが終わるのを防ぐ |
| 再シリアライズせず受信バイト列を渡す | リスナーが CH1 から作った束縛と同じ内容を比較するため |

## レビュアーが確認すべき点・リスク

1. **`true` を返した ClientHello で検証器が再び呼ばれる場合があります。** `datagram-address` で交渉に失敗したときです。受理数を数える検証器や単回使用の検証器は、これを前提にする必要があります。
2. **失敗の原因がクライアントに伝わりません。** 拒否した入力には何も返さないためです。接続しないサーバーを破棄するタイムアウトは、アプリが持つ必要があります。
3. **同じ CH1 には同じ Cookie を返す必要があります。** クライアントが別の Cookie に乗り換えると失敗します。例は発行時刻を 10 秒単位に丸めますが、境界をまたぐ再送では起こり得ます。
4. **デュアルスタックでは、送信元の検証前に状態を持ちます。** リスナーは DTLS 1.3 の ClientHello をそのままサーバーへ渡すため、サーバー数の上限が必要です。
5. **例のリスナーの上限は全送信元で共通です。** 接続待ちは既定で 1,000 台です（[packages/dtls/tests/e2e/externalHvrListener.ts:202](review-file:packages/dtls/tests/e2e/externalHvrListener.ts:202)）。偽装した DTLS 1.3 の送信元が枠を使い切ると、新しい接続を受けられません。
6. **例のリスナーは分割された ClientHello を読めません。** 実運用のリスナーには再構成が必要です。
7. **他の実装のクライアントと外部リスナーの接続は確かめていません。** 実接続の確認は werift の `DtlsClient` だけです。
8. **参考（この変更より前からの挙動、未再現）:** 最終レビューは、オプションなしの経路では commit 後もパースとバージョン選択が先に走ると指摘しています。dual-stack では、偽装した DTLS 1.3 の ClientHello が進行中の 1.2 ハンドシェイクを中断させる可能性があります。外部モードにはこの経路がありません。

証明書と fingerprint の検証、DTLS 1.3 のエンジン、WebRTC の呼び出し方は変えていません。

## 検証結果

この解説の作成では、テストを再実行していません。以下は記録の転記です。

最終承認レビュー（`50799b9ca`）で成功したもの:

- dtls の全テスト: 3,156 件成功、24 件スキップ
- 外部 Cookie の property test: 通常の seed と、別の seed 1,200 件
- 変異テスト: 防御 6 か所と README の `signatureHash` を 1 つずつ外すと、対応するテストが失敗
- 全体の `npm run type`、`doc:check`、`test:types`、`sans-io:scriptc`、変更した dtls の TypeScript の biome

実装側の記録（直前の版の解説に記載。最終レビューでは未実行）:

| 実行内容 | 結果 |
| --- | --- |
| `npm run ci` | 15 ステップ中 13 が成功。`doc:check` は未コミットの `doc/` で失敗（上記のとおりコミット後は成功）。sctp は時間に敏感な 1 件が失敗し、再実行で成功。sctp のコードは develop と同じ |
| dtls の `pbt:deep` 全スイート | 失敗 0、flaky 0。チケットが指定する `--baseline` は使っていない |
| `npm run test:pion:docker` | 2 件とも成功 |

最終レビューは、dtls 以外のパッケージのテスト、`native:check`、ブラウザ E2E を未確認としています。Firefox E2E と BoringSSL 相互接続は、実装側も実行していません。また、チケットの CI 状態は `cancelled` で、成功した CI の記録はありません。
