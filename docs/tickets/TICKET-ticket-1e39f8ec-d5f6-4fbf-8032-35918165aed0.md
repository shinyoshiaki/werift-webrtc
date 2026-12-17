# 更なる werift:sans-io 対応を進める計画を立てて実施する

## 1. 目的と背景

`// werift:sans-io` マーカー付きのモジュールを、費用対効果の高い順に増やす。`docs/design/sans-io-followup-plan.md`（以下「後続プラン」）の A〜E は第 2 段階前の調査に基づいている。そのため現状の棚卸しからやり直し、後続プランを新しい分類で書き直したうえで、その最初の波（波 1）を本件で実施する。既存の TypeScript 利用者が同じ API とパケット形式を使い続けられることを前提とする。

### 1.1 現状の棚卸し（調査時点: `4174e358d`、develop `5be0de4bb`）

- マーカー付きは 7 パッケージ計 109 件で、静的違反は 0 件。`packages/*/src` の 456 件のうち未マーカーは 347 件。テスト専用の `pbt` 6 件を除いた製品コードは 341 件。
- 未マーカー 341 件を、静的検査の関数（`tools/sans-io/check.mjs` の export）で「全件をマーカー付きと仮定した閉包の不動点」に分類した。さらに静的検査を通る全件に、固定版 scriptc 0.4.11 の `coverage --tier static-only` を実行した。

| 区分 | 件数 | 内容 |
| --- | --- | --- |
| S: 静的検査は閉じている（scriptc だけが障害） | 66 | 後続プランは「32 件」としていた。develop で DTLS 1.3 のメッセージや webrtc の routing / sender などが増えている |
| └ S0: static-only coverage の error が 0 | 27 | dtls 16（`cipher/dtls12Suites`、`engine/v1_3/{epoch0-record-sequence,handshake-flights}`、`handshake/extensions/{ids,signatureAlgorithms,supportedVersions,unique}`、`handshake/message/tls13/{ack,certificate,certificateRequest,certificateVerify}`、`handshake/validation`、`objectSummary`、`peer`、`record/v1_3/header`、`retransmission`）、ice 4（`gatheringError`、`sped/draft00/{codec,constants,types}`）、rtp 2（`extra/processor/interface`、`srtp/session`）、webrtc 5（`api/compatibilityOptions`、`media/sender/writtenTimeline`、`polyfill/{targets,trackStop}`、`webidl`） |
| └ S1: `rtp/rtp.ts` の 3 箇所だけが障害 | 13 + 本体 | `rtp.ts` の `Object.assign`（112 行目、SC2020）、`any[]`（131 行目、SC2009）、`RtpHeader` の object spread（370 行目、SC1090）。同じ診断だけで止まっているのは `rtp/{padding,rtx,continuity,sendHeaderExtensions}`、`srtp/packet`、`codec/{base,g711,g722,h265,mp4a,opus,vp8}`、webrtc の `media/sender/retransmissionHistory`（`RtpPacket` を持つ record） |
| └ S2: ファイル内の 1 箇所の局所修正 | 4 | dtls `handshake/message/tls13/{encryptedExtensions,keyUpdate,newSessionTicket}`（`msgType = … as any` の any 型 field、SC1090）、webrtc `media/trackConstraints`（index signature を持つ object の spread、SC1090） |
| └ S3: `rtp.ts` に加えて自前の障害がある、または構造の変更が必要 | 21 | codec `h264` / `vp9` / `telephoneEvent`（static の `this`、override のシグネチャ、`any[]`）、`rtp/util.ts`（`RtpMediaClock` を含む union）、`extra/processor/dtxCallback`（mixin）、`transport.ts`（`Partial`）、`srtp/cipher/index`、`sctp/chunk`（class 階層）、`ice/{exceptions,candidateError}`、`stun/rawAttributeValue`（ice / ice-server。`Message` 型）、webrtc の `routing/{pendingRoutes,routeTable,unknownSsrc}`、`negotiation/{offerMunging,transceiverPairing}`（`RTCRtpReceiver` や SDP のクラス型）、`media/{stats,receiver/statistics}`（`performance.timeOrigin`、`Map` 継承）、`overconstrainedError` / `polyfill/selectSettings`（`extends DOMException`） |
| L: `debug` だけが原因で full barrel に依存 | 約 15 | `rtp/rtcp/{rtcp,psfb/index,rtpfb/index,rtpfb/twcc}`、`rtp/red/packet`、`codec/av1`、dtls `record/{receive,message/reassembler}` と、それらに連鎖する `codec/index`、`rtpfb/twccReceiveTiming`、`red/encoder`。specifier だけの取りこぼし（`extra/container/webm/util.ts` が `imports/common.js` を指す）と、純粋な関数 1 つのための依存（`ice/internal/selectAddresses.ts` → `network.ts` の `normalizeFamilyNodeV18`）も含む |
| R: `rtp/src/index.ts`（`import "buffer"`）経由 | 13 | 依存元が rtp の公開 barrel だけのもの（`extra/processor/{jitterBuffer,mute,ntpTime}` とその Callback、`rtp/red/handler`、webrtc の `rtpExtension`、`cumulativeResult`、`twccFeedbackAdapter`、`transport/dtls-srtp` など）。rtp の Sans-I/O barrel で解消できる |
| C: 暗号の実行時 import | 多数 | 影響が大きい根は `ice-server/stun/message.ts`（ice / ice-server の 8 件が依存）、`rtp/srtp/context/context.ts`（4 件）、dtls の `cipher/**` |
| N: `node:net` の `isIP*` | 約 6 | `ice-server/stun/ip.ts`（`attributes.ts` 2 件が依存）、webrtc `sdp.ts`、`transport/iceCandidateAttribute.ts`、ice `candidate.ts` など |
| X: 本質的に I/O | 残り | socket / timer / `async` / `Promise` / `Event` / fs / stream を本体に持つもの（ICE・DTLS のフライト、SCTP・PeerConnection 本体、recorder など）。マーカーの対象にするには状態機械への作り替えが必要 |

static-only coverage の error 0 は `--lib` ビルドの成功を保証しない。第 1 段階では、`srtp/session.ts` が coverage を通っても facade 経由の `--lib` で SC1090（`ContextCls: any`）になった。`objectSummary.ts` は `Object.entries` のためにマーカーなしで分けた経緯がある。S0 の可否は facade 経由の `--lib` smoke で決まる。

### 1.2 再計画の方針

障害の根ごとに波を切り、「1 箇所直すと何件通るか」と「公開 API と挙動へのリスク」で順番を決める。

| 波 | 内容 | 主な対象 | 前提 |
| --- | --- | --- | --- |
| **波 1（本件）** | scriptc だけが障害で、ファイル内の修正で閉じるもの | S0 27 件、S2 4 件、S1（`rtp.ts` と連鎖 13 件） | なし |
| 波 2 | RTP の残りと rtp の Sans-I/O barrel | S3 の codec 3 件と `util.ts`、L（log の注入、specifier の修正、`normalizeFamilyNodeV18` の移動）、その後 `rtp/src/sansio.ts` と各パッケージの `imports/rtpSansIo.ts` を足して R の 13 件 | 波 1 |
| 波 3 | `node:net` の純粋化 | N | なし（波 1 と並行も可） |
| 波 4 | 暗号 provider の注入 | C（STUN の `message.ts` を先に。SRTP・DTLS は需要と scriptc の対応を見て判断する）、`srtp/session.ts` / `cipher/index.ts` | 波 2 |
| 波 5 | 構造の変更 | S3 の残り（webrtc の routing / negotiation を構造的な型か generics で受ける、`sctp/chunk.ts` の階層、ice の例外、`transport.ts`、`stats.ts`） | 個別に判断 |
| 対象外 | X と、分けた理由そのものが非 Sans-I/O のファイル（`overconstrainedError.ts`、`ice/turn/credentialMessage.ts` など） | — | — |

後続プランの A（common barrel）は済んでいて、旧 A の手順 7 は波 2 に入る。旧 B は波 2 の L と、`stats.ts`（波 5）に分かれる。旧 C は波 1・2・5 に、旧 D は波 4、旧 E は波 3 に対応する。

### 1.3 本件の範囲（波 1）

- **S1（必達）**: `rtp/src/rtp/rtp.ts` の 3 つの診断を解消し、連鎖する 13 件（上の表）とあわせてマーカーを付ける。公開クラス `RtpHeader` / `RtpPacket` の中心で、ほかの RTP 系の判定もここで止まっている。
- **S2（必達）**: 上の表の 4 件を局所修正してマーカーを付ける。
- **S0（判定して記録）**: 27 件を facade 経由の `--lib` で判定する。通ったものにマーカーを付け、通らないものは診断と行き先の波を記録して除外する。`srtp/session.ts` は除外になる見込み（波 4）。`polyfill/trackStop.ts` など、facade から意味のある呼び出しができないものも理由を書いて除外する。
- **後続プランの書き直し**: 1.1 の棚卸しと 1.2 の波で `docs/design/sans-io-followup-plan.md` を構成し直し、波 1 の結果を書く。
- 対象外: 波 2 以降、scriptc の版上げ、scriptc の CI 追加、棚卸し用のツールの追加。

想定件数は、S0 が全件通れば 109 → 154 件（S1 14、S2 4、S0 27）。

## 2. 実装する変更と順序

1. **基準の記録**: 着手時のリビジョンで `node tools/sans-io/check.mjs --list` を保存する。develop の取り込みで 1.1 と差がある場合は、棚卸しを同じ方法で取り直し、対象の表を更新してから進める。
2. **S0**: パッケージごとに、マーカー（1 行目、空行を挟んで既存の本文）と、`tools/sans-io/scriptc/<pkg>.entry.mts` / `<pkg>.exports.json` の呼び出しを足し、`npm run sans-io:scriptc` で判定する。`--lib` で落ちたファイルはマーカーと facade の呼び出しを外し、診断を記録する。
3. **S2**: tls13 の 3 クラスは、マーカー付きの `server/hello.ts` などと同じく `msgType: HandshakeType = HandshakeType.…` で型を付け、`as any` を外す。`stripUnsupportedConstraints` は index signature を持つ object の spread をやめ、`pickSupported` の結果から既知のキーを明示的にコピーする。どちらもマーカーと facade を足す。
4. **S1**: `rtp.ts` を直す（方法は 3 章）。その後 `padding.ts`、`rtx.ts`、`srtp/packet.ts`、`codec/base.ts` と単純な codec 6 件、`continuity.ts`、`sendHeaderExtensions.ts`、webrtc の `retransmissionHistory.ts` の順に、マーカーと facade を足して判定する。`rtp.ts` の解消後に、各ファイル固有の診断が新たに出た場合は同じ方針で直す。ただし codec の override シグネチャや static の `this` のように S3 の型に当たるものは、そのファイルを波 2 に回して記録する。
5. **facade**: 呼び出しは C ABI の数値と bytes に包む。RTP は、入力バイト列からの復元・clone・再直列化、padding だけのパケットの生成、RTX の wrap / unwrap、codec の deSerialize を呼ぶ。`.entry.mts` と `.exports.json` で、関数名・引数・戻り値を一致させる。
6. **後続プランの書き直し**: 1 章（定義と検査）を残し、第 1・2 段階の詳細は結果の要約（件数、得られた scriptc の知見、公開 API への影響）に縮める。現状の棚卸し（1.1 の区分と件数、再現方法、調査時のリビジョン）、波 1〜5 と対象外（1.2）、波 1 の実施結果（増えた件数、除外したファイルと診断、新たに分かった scriptc の書き方）、見直し条件に構成し直す。ルート `AGENTS.md` Do 14 の参照先（`docs/design/sans-io-followup-plan.md`）は変えない。
7. **公開 API**: `RtpHeader` / `RtpPacket` などの型と振る舞いの差は `changelog.md` の Unreleased に書く。Typedoc に差が出た場合は `npm run doc` で再生成する。

## 3. 技術的な進め方

- **棚卸しの再現方法**: `check.mjs` の `listSourceFiles` / `runtimeModuleReferences` / `classifySpecifier` / `findForbiddenApis` を使う使い捨てのスクリプトで、未マーカーの全件をマーカー付きと仮定する。自身の違反があるファイルと、それに実行時依存するファイルを不動点まで除き、残ったものに `npx --yes scriptc@0.4.11 coverage --tier static-only --fail-on blockers --print diagnostics <file>` を当てる。スクリプトはリポジトリに足さず、手順だけを後続プランに書く。
- **`RtpHeader` のコンストラクタ**: `Object.assign(this, props)` を、マーカー付きの `src/rtcp/header.ts` と同じ `if ("f" in props) this.f = props.f!;` の列にする。省略時は既定値を、明示的な `undefined` はそのまま代入する。宣言していないプロパティはコピーされなくなるので、`packages/*/src` と `examples/` の利用箇所を調べ、changelog に書く。
- **`any[]`**: `deSerialize` の CSRC / 拡張の配列を `number[]` と `Extension[]` にする。CSRC は長さを検査した後に、offset 12 から 4 バイトずつ一度だけ読む（現在は配列の生成時とループで 2 回読んでいる）。
- **`RtpPacket.clone()`**: `{ ...this.header }` の spread をやめる。ヘッダーだけを別インスタンスにし、`csrc` / `extensions` の配列と `payload` の参照は共有する、という現在の複製の意味を保つ。
- **`RtpPacket.clear()` の `null as any` など**: 過去の診断にない箇所は実測で判断する。新しい障害は最小の再現を作り、公開型と実行時の意味を変えずに直す。
- **判定の順番**: ファイルを 1 件ずつ（または同じ根を持つ組ごとに）マーカーと facade の検査対象に入れ、診断の code・位置・到達区分（reached / unreached / deferred）を記録する。マーカーを付けない状態で検査が通っても、そのファイルの合格とは扱わない。

## 4. 制約と注意点

- ルート `AGENTS.md` Do 14 と、各パッケージの `AGENTS.md`（rtp / dtls / ice / webrtc）に従う。実行時 import はマーカー付きの葉か Sans-I/O barrel に限り、型だけの依存は `import type` にする。ログ、`Event`、timer、非同期処理、外部 I/O を持ち込まない。静的検査を緩めること、既存マーカーを消すこと、facade の呼び出しを省くことで回避しない。`packages/dtls/src/engine/v1_3` ではマーカーの追加だけを行い、継承を増やさない（同ディレクトリの `AGENTS.md`）。
- `packages/rtp/src/index.ts` は公開の入口。既存の export、ブラウザー向けの `import "buffer"`、コンストラクタとメソッドの型を保つ。
- 通常の RTP の解析では padding 長の検証を保つ。`src/srtp/packet.ts` の認証前だけは、末尾が暗号文なので従来どおり `validatePadding: false` を許し、認証後に検証する。
- 局所修正（S2・S1）は挙動を変えない書き換えにする。変わる場合（`RtpHeader` の未宣言プロパティなど）は影響と互換策を changelog に書く。
- テストは Arrange / Act / Assert で書き、共通の準備はテスト領域ごとの既存ユーティリティ（RTP は `packages/rtp/tests/rtp/rtpTestUtils.ts`）にまとめる。Act と Assert に日本語のコメントを付ける。
- このホストでは HEAD でも失敗するテストがある（ice の TCP active-only の件数、`setConfiguration` 系、`modern_sdp`）。失敗は develop の一時 worktree（`git worktree add --detach`）で同じテストを実行して比べ、本件の起因かどうかを切り分ける。

## 5. 完了条件と確認方法

- [ ] **S1・S2 の全 18 件**（`rtp.ts` と連鎖 13 件、S2 4 件）にマーカーが付き、facade から呼ばれている。2 章の手順 4 で波 2 に回したファイルがある場合は、その診断と理由が後続プランに書かれている。ただし `rtp.ts`・`padding.ts`・`rtx.ts`・`srtp/packet.ts`・`codec/base.ts` は回さない。
- [ ] **S0 の 27 件**がすべて、マーカー付き（facade 経由の `--lib` 成功）か、後続プランに除外として記録済み（診断の code と位置、行き先の波）のどちらかになっている。
- [ ] RTP の挙動テスト: `packages/rtp/tests/rtp/{packet,rtx,sendPath}.test.ts` と `tests/srtp/`、codec の既存テストに、足りない境界ケースを足して確認する。
  - 既知のバイト列で、CSRC 0 件・複数・15 件、拡張なし・1 バイト形式・2 バイト形式・未知のプロファイルの値と `payloadOffset` が一致する。切り詰めたヘッダーと拡張を拒否する。
  - padding 長 1・255、padding だけのパケット、長さ 0・残量超過の拒否、SRTP の認証前後での検証の違い。RTX の往復で元のシーケンス番号と payload が戻り、2 バイト未満の RTX payload を拒否する。
  - コンストラクタの既定値と明示指定（明示的な `undefined` を含む）、clone 後のヘッダーの独立性と、配列・`Buffer` の参照の共有。
  - S2 の書き換え前後で、`stripUnsupportedConstraints` の結果（未知キーの除去、`advanced`）と tls13 メッセージの直列化が一致する。
- [ ] `npm run format` の後に `node tools/sans-io/check.mjs --list` を手順 1 の基準と比べ、増えたのが本件の対象だけで、減ったものがないことを確認する。件数は基準 + マーカーを付けた件数（全件通れば 154 件）。
- [ ] `npm run sans-io:check` と `npm run test:sans-io` が成功する。Node.js 24 以上で手動の `npm run sans-io:scriptc` を実行し、固定版 0.4.11 で facade の網羅漏れがなく、static-only coverage の reached / unreached / deferred のどこにも error がなく、全 7 パッケージの `.lib.a` を生成できる。
- [ ] 変更したパッケージ（rtp / dtls / ice / webrtc）の `npm test`（rtp は公開宣言の `type:public` を含む）、ルートの `npm run type`、`npm run test:small`、`npm run e2e`、`npm run wpt`（`trackConstraints` / `webidl` が WPT の対象 API に関わるため）が成功する。E2E の前に `npm run install:browsers` を実行する。公開 API・Typedoc に差が出た場合は `npm run doc:check` と `npm run test:types --workspace import-test`、ブラウザー互換性に影響する場合は rtp の `npm run test:browser` も確認する。
- [ ] `docs/design/sans-io-followup-plan.md` が 2 章の手順 6 の構成になっていて、棚卸しの件数・波・波 1 の結果が実測と一致する。`changelog.md` に公開型と振る舞いの変更が書かれている。
- [ ] 長時間の検証の前に、リビジョン・未コミットの差分・目的を共有する。IDE 環境では重い検証を `ticket queue-command` 経由で実行する。PR に Node.js と scriptc の版、各検証の結果、マーカーの増減、除外したファイルと診断、互換性の確認結果を書く。
