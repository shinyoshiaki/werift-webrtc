# 更なる werift:sans-io 対応を進める計画を立てて実施する

## 1. 目的と背景

`// werift:sans-io` マーカー付きのモジュールを、費用対効果の高い順に増やす。旧後続プランの A〜E は第 2 段階前の調査に基づいていたため、棚卸しからやり直して `docs/design/sans-io-followup-plan.md`（以下「後続プラン」）を波 0〜5 に書き直した（2026-12-18、本チケットの詳細化で実施済み）。本件では、そのうち**波 0〜3**を実施する。波 0 は scriptc を最新の 0.6.0 に更新する作業で、波 1〜3 の判定はすべて 0.6.0 で行う。既存の TypeScript 利用者が同じ API とパケット形式を使い続けられることを前提とする。

### 1.1 現状（後続プラン 3 章。調査時点 `4174e358d`、develop `5be0de4bb`）

- マーカー付きは 109 件（違反 0）。テスト専用の `pbt` を除いた未マーカーの製品コードは 341 件。
- 静的検査は閉じていて scriptc だけが障害のもの（S）は 66 件。旧プランは 32 件としていた。
  - S0: static-only coverage の error が 0（27 件）
  - S1: `rtp/rtp.ts` の 3 箇所だけで止まる（本体 + 13 件）
  - S2: 1 箇所の局所修正で済む（4 件）
  - S3: 自前の障害がある（21 件）
- full barrel の `debug` だけが原因のもの（L）が 13 件、rtp の公開 barrel（`import "buffer"`）経由のもの（R）が 13 件、`node:net` の `isIPv4` / `isIPv6` のもの（N）が 5 件と、その連鎖が 3 件ある。
- 一時 worktree で依存だけを外して実測した結果（後続プラン 3.2）:
  - L: `debug` を外すと 13 件とも静的閉包が閉じる。残る scriptc の診断は `twcc.ts` の `Object.assign`、`psfb/index.ts` / `rtpfb/index.ts` の definite assignment assertion、`av1.ts` の `any[]` と override、`record/receive.ts` の `DtlsContext` 引数。
  - N: `isIPv4` / `isIPv6` を純粋な関数に替えると 6 件の閉包が閉じる。0.4.11 では 4 件が coverage の error 0 で、`attributes.ts` の 2 件は表の関数型 1 箇所が残る。0.6.0 では 6 件とも error 0。
- 上の件数は 0.4.11 で取った。scriptc 0.6.0（2026-12-15 公開、Node.js 24 以上）での実測（後続プラン 3.4、`6b157f3a7` の一時 worktree）:
  - CLI のフラグは互換で、`tools/sans-io/scriptc.mjs` は版の定数を変えるだけで動く。
  - 既存の 109 件と facade 7 個の static-only coverage は error 0。`--lib` は **common と dtls が SC4005**（Node.js の呼び出しに到達）で落ちる。原因は `binaryData.encode(obj, typeOrSchema: TypeOrSchema)` で、`DataType` の値を再帰的な union の値として持つと落ちる。`decode` と同じ generic の型引数（`<S extends TypeOrSchema>`）で受ける形は通る。
  - 時刻・乱数の API はすべて `--lib` で通る。`performance.timeOrigin` も通るようになった（0.4.11 では SC2020）。`createHmac` は通り、`createCipheriv` は引き続き SC4005。
  - 候補 66 件の診断は 63 件が同じで、区分の変わるものはない（`stats.ts` / `statistics.ts` の `timeOrigin` と、`dtxCallback.ts` の computed `extends` の診断が消えた）。

### 1.2 本件の範囲（後続プランの波 0〜3）

| 波 | 必達（マーカーを付ける） | 判定して記録（通ればマーカー、通らなければ診断と行き先を記録） |
| --- | --- | --- |
| 波 0 | `SCRIPTC_VERSION` を 0.6.0 にし、`common/src/binaryData.ts` の `encode` を直して、既存の 109 件と facade 7 個を 0.6.0 の `npm run sans-io:scriptc` で通す | — |
| 波 1 | S1 の 14 件（`rtp/rtp.ts`、`rtp/{padding,rtx,continuity,sendHeaderExtensions}`、`srtp/packet`、`codec/{base,g711,g722,h265,mp4a,opus,vp8}`、webrtc `media/sender/retransmissionHistory`）、S2 の 4 件（dtls `handshake/message/tls13/{encryptedExtensions,keyUpdate,newSessionTicket}`、webrtc `media/trackConstraints`） | S0 の 27 件（後続プラン 3.1 の一覧。`srtp/session.ts` は除外の見込み） |
| 波 2 | L の 10 件（`rtp/rtcp/{rtcp,psfb/index,rtpfb/index,rtpfb/twcc,rtpfb/twccReceiveTiming}`、`rtp/red/{packet,encoder}`、`extra/container/webm/util`、dtls `record/message/reassembler`、ice `internal/selectAddresses`）と、rtp の Sans-I/O barrel `rtp/src/sansio.ts`（計 11 件） | codec の `h264` / `vp9` / `telephoneEvent` / `av1` と `codec/index`、`rtp/util.ts`、R の 11 件（full barrel の `imports/rtp.ts` 2 件を除く） |
| 波 3 | `common/src/ip.ts`（新規）、`ice-server/stun/{ip,attributes}.ts`、`ice/stun/attributes.ts`、`ice/internal/{resolveHostAddresses,hostPreference}.ts`、webrtc `transport/iceCandidateAttribute.ts` の 7 件。あわせて `sdp.ts` と ice `candidate.ts` の `node:net` の実行時 import をなくす | — |

- 必達はマーカーが付くまで完了扱いにしない。判定の対象は、facade 経由の `--lib` で判定し、通らなかったものは診断の code と位置、行き先の波を後続プランに記録すれば完了とする。
- 想定件数は、必達だけで 109 → 145 件（波 1 18、波 2 11、波 3 7）。判定の対象（44 件）がすべて通れば 189 件で、ほかに追加した `imports/rtpSansIo.ts` の数だけ増える。
- 対象外: 波 4（暗号 provider）・波 5（構造の変更）、dtls `record/receive.ts`（`DtlsContext` 引数のため波 5。本件では `debug` もそのまま残す）、0.6.0 より新しい scriptc への追従、scriptc の CI 追加、HMAC / hash を静的検査で許すかどうかの規則の変更（波 4 で判断）、棚卸し用のツールの追加。

## 2. 実装する変更と順序

1. **基準の記録**: 着手時のリビジョンで `node tools/sans-io/check.mjs --list` を保存する。develop の取り込みで後続プラン 3 章と差がある場合は、3.3 の方法で棚卸しを取り直し、後続プランと 1.2 の表を更新してから進める。
2. **波 0**（後続プラン 4 章の波 0）: 波 1 以降より先に、単独で検証できる単位として済ませる。
   - `tools/sans-io/scriptc.mjs` の `SCRIPTC_VERSION` を `"0.6.0"` にする。
   - `common/src/binaryData.ts` の `encode` を `decode` と同じ `<S extends TypeOrSchema>(obj, typeOrSchema: S)` の形にし、`encodeCommon` / `encodeSchema` を `decodeCommon` / `decodeSchema` と同じ形に揃える（3 章）。
   - `npm run sans-io:scriptc` で、既存の 109 件と facade 7 個が coverage と `--lib` を通ることを確かめる。通らない箇所が残る場合は、同じ方法（export・モジュール・呼び出しの単位で probe）で原因を絞って直す。
   - 版や版ごとの診断を書いている箇所（後続プランの 1 章・2 章の表・3.4、ルート `AGENTS.md` Do 14 のように版を書かずに `SCRIPTC_VERSION` を参照している箇所はそのまま）を 0.6.0 に合わせる。
3. **波 1**（後続プラン 4 章の波 1）:
   - S0: パッケージごとに、マーカー（1 行目、空行を挟んで既存の本文）と、`tools/sans-io/scriptc/<pkg>.entry.mts` / `<pkg>.exports.json` の呼び出しを足し、`npm run sans-io:scriptc` で判定する。
   - S2: tls13 の 3 クラスは `msgType: HandshakeType = HandshakeType.…` で型を付けて `as any` を外す。`stripUnsupportedConstraints` は spread をやめ、既知のキーを明示的にコピーする。
   - S1: `rtp.ts` を直してから（3 章）、連鎖する 13 件を順に判定する。
4. **波 3 の `ip.ts`**: 波 2 の `normalizeFamilyNodeV18` の移動先になるので、波 2 より先に足す。
   - `common/src/ip.ts`（マーカー付き）に `isIPv4` / `isIPv6` / `normalizeFamilyNodeV18` を置き、`common/src/sansio.ts` から re-export する。`network.ts` からも re-export して、既存の import 先を保つ。
   - 5 件の `node:net` の import を差し替える。
   - `ice-server/stun/attributes.ts` の `ATTRIBUTES` 表の関数型（167 行目）は 0.6.0 では通るので直さない。`--lib` で落ちた場合だけ揃える。
   - 1.2 の 7 件にマーカーを付け、common / ice / ice-server / webrtc の facade に呼び出しを足す。
5. **波 2**（後続プラン 4 章の波 2）:
   - ログの注入: マーカーを付けるファイルから `debug` を外す（3 章）。
   - 局所修正: `twcc.ts` の `Object.assign`、`psfb/index.ts` / `rtpfb/index.ts` の definite assignment assertion、`av1.ts` の `any[]`。`webm/util.ts` の specifier を `imports/commonSansIo.js` にし、`selectAddresses.ts` は `normalizeFamilyNodeV18` を Sans-I/O barrel から読む。
   - codec の override: `h264` / `vp9` / `telephoneEvent` / `av1` の `packetize` のシグネチャを基底と揃え、static の `this` をクラス名にする。`util.ts` の `RtpMediaClock` は構造的な型（`import type` の interface）で受ける。
   - rtp の Sans-I/O barrel: `rtp/src/sansio.ts` を足す（マーカー付きモジュールの re-export だけ）。webrtc / dtls のうち必要なパッケージに `imports/rtpSansIo.ts` を足し、R のファイルの specifier を書き換えて判定する。`rtp/src/index.ts` と package の `exports` は変えない。
6. **facade**: 呼び出しは C ABI の数値と bytes に包み、`.entry.mts` と `.exports.json` で関数名・引数・戻り値を一致させる。
   - RTP: 入力バイト列からの復元・clone・再直列化、padding だけのパケットの生成、RTX の wrap / unwrap、codec の deSerialize、RTCP の複合パケットの deSerialize / serialize、RED の encode / decode。
   - ICE / ICE server: IP 判定と STUN 属性の pack / unpack。
7. **後続プランへの結果の記録**: 後続プランに「波 0〜3 の実施結果」の節を足す。内容は、マーカーの増減（パッケージ別）、除外したファイルと診断・行き先、新たに分かった scriptc の書き方、公開 API への影響、検証の結果。3 章の件数と行き先を実施後の状態に更新し、4 章の波 0〜3 を「完了」にする。
8. **公開 API**: `binaryData.encode` の型引数、`RtpHeader` / `RtpPacket` の型と振る舞いの差、codec の `packetize` の型、ログの出力経路、werift-common に加わる export を `changelog.md` の Unreleased に書く。Typedoc に差が出た場合は `npm run doc` で再生成する。

## 3. 技術的な進め方

- **`binaryData.encode`（波 0）**: 0.6.0 の `--lib` は、関数を持つ object（`DataType`）を `TypeOrSchema` や `unknown` の型の値として持つと SC4005 になる。generic の型引数で受けると通る（probe で確認済み）。`encode` の公開シグネチャは型引数を足すだけで、既存の呼び出しは型推論で通る。挙動（バイト列）は変えず、`packages/common/tests/binaryData.test.ts` と dtls の既存テストで同じ出力になることを確かめる。
- **判定の順番**: ファイルを 1 件ずつ（または同じ根を持つ組ごとに）マーカーと facade の検査対象に入れ、診断の code・位置・到達区分（reached / unreached / deferred）を記録する。マーカーを付けない状態で検査が通っても、そのファイルの合格とは扱わない。
- **`RtpHeader` のコンストラクタ**: `Object.assign(this, props)` を、マーカー付きの `src/rtcp/header.ts` と同じ `if ("f" in props) this.f = props.f!;` の列にする。省略時は既定値を使い、明示的な `undefined` はそのまま代入する。宣言していないプロパティはコピーされなくなるので、`packages/*/src` と `examples/` の利用箇所を調べる。
- **`RtpHeader.deSerialize`**: CSRC / 拡張の配列を `number[]` と `Extension[]` にする。CSRC は長さを検査した後に、offset 12 から 4 バイトずつ一度だけ読む（現在は 2 回読んでいる）。
- **`RtpPacket.clone()`**: `{ ...this.header }` の spread をやめる。ヘッダーだけを別インスタンスにし、`csrc` / `extensions` の配列と `payload` の参照は共有する、という現在の意味を保つ。`clear()` の `null as any` など、過去の診断にない箇所は実測で判断する。
- **ログの注入**:
  - 第一候補は、ログを出していた関数に optional の callback（型は `import type`）を渡す形にすること。werift 内部の呼び出し側（マーカーなし）は、従来と同じ namespace とメッセージの `debug` を渡し、`DEBUG=werift*` での出力を保つ。
  - scriptc が callback を lower できない場合は、警告を戻り値で返す内部関数に分け、ログは呼び出し側で出す。
  - module 状態での logger の差し替えや、モンキーパッチは使わない（ルート `AGENTS.md` Don't）。
- **純粋な IP 判定**: `node:net` の `isIPv4` / `isIPv6` と同じ結果を返すこと。IPv6 では zone ID、IPv4 埋め込み、`::` の省略、大文字小文字、IPv4 では先頭の 0 と範囲外の値で一致させる。例示のテストは `packages/common/tests/ip.test.ts` に置く。`node:net` との一致を生成した文字列で確かめる property test は、pbt の仕組みを持たない common ではなく、利用側の ice に置く（`packages/ice/tests/pbt/<name>/`、`packages/pbt` の `seededRandom` / `propertySeeds`、`tests/pbt/suites.ts` に登録）。
- **codec の override**: 基底 `PacketizerBase` / `Packetizer` の `packetize` に optional の 3 番目の引数を足して型を揃えるなど、既存の呼び出しが型エラーにならない形にする。公開型を保ったまま直せないものは、マーカーを付けずに記録する。
- **rtp の Sans-I/O barrel**: 構成員は、その時点でマーカー付きの rtp モジュールだけにする。`--tier static-only` を単独で通らないモジュールを入れると、barrel を使う全員が落ちる（ルート `AGENTS.md` Do 14）。

## 4. 制約と注意点

- ルート `AGENTS.md` Do 14 と、各パッケージの `AGENTS.md`（rtp / dtls / ice / ice-server / webrtc。common にはない）に従う。
  - 実行時 import はマーカー付きの葉か Sans-I/O barrel に限り、型だけの依存は `import type` にする。
  - ログ、`Event`、timer、非同期処理、外部 I/O を持ち込まない。
  - 静的検査を緩めること、既存マーカーを消すこと、facade の呼び出しを省くことで回避しない。
  - `packages/dtls/src/engine/v1_3` ではマーカーの追加だけを行い、継承を増やさない。
- `packages/rtp/src/index.ts` は公開の入口。既存の export、ブラウザー向けの `import "buffer"`、コンストラクタとメソッドの型を保つ。werift-common の既存の export も保つ（`normalizeFamilyNodeV18` の移動後も `network.ts` 経由で読める）。
- 通常の RTP の解析では padding 長の検証を保つ。`src/srtp/packet.ts` の認証前だけは、末尾が暗号文なので従来どおり `validatePadding: false` を許し、認証後に検証する。
- 局所修正は挙動を変えない書き換えにする。変わる場合（`RtpHeader` の未宣言プロパティ、ユーザーが直接呼んだときのログなど）は、影響と互換策を changelog に書く。
- テストは Arrange / Act / Assert で書き、共通の準備はテスト領域ごとの既存ユーティリティ（RTP は `packages/rtp/tests/rtp/rtpTestUtils.ts`）にまとめる。Act と Assert に日本語のコメントを付ける。
- このホストでは HEAD でも失敗するテストがある（ice の TCP active-only の件数、`setConfiguration` 系、`modern_sdp`）。失敗は develop の一時 worktree（`git worktree add --detach`）で同じテストを実行して比べ、本件の起因かどうかを切り分ける。

## 5. 完了条件と確認方法

- [ ] **波 0**: `SCRIPTC_VERSION` が `"0.6.0"` で、既存の 109 件（基準の一覧）が 0.6.0 の `npm run sans-io:scriptc` を通る。`binaryData` の encode / decode の既存テストと dtls の `npm test` が、変更前と同じ結果になる。
- [ ] **必達 36 件**（1.2 の表）にマーカーが付き、facade から呼ばれている。`rtp/src/sansio.ts` が rtp のマーカー付きモジュールだけを re-export している。
- [ ] **判定の対象 44 件**（S0 27 件、波 2 の codec 5 件・`util.ts`・R 11 件）がすべて、マーカー付き（facade 経由の `--lib` 成功）か、後続プランに除外として記録済み（診断の code と位置、行き先の波）のどちらかになっている。
- [ ] `packages/*/src` に `node:net` / `net` からの `isIPv4` / `isIPv6` の実行時 import が残っていない。
- [ ] 挙動テスト（足りない境界ケースを足す）:
  - RTP: 既知のバイト列で、CSRC 0 件・複数・15 件、拡張なし・1 バイト形式・2 バイト形式・未知のプロファイルの値と `payloadOffset` が一致する。切り詰めたヘッダーと拡張を拒否する。
  - padding 長 1・255、padding だけのパケット、長さ 0・残量超過の拒否、SRTP の認証前後での検証の違い。RTX の往復で元のシーケンス番号と payload が戻り、2 バイト未満の RTX payload を拒否する。
  - `RtpHeader` のコンストラクタの既定値と明示指定（明示的な `undefined` を含む）、clone 後のヘッダーの独立性と、配列・`Buffer` の参照の共有。
  - RTCP: 複合パケット（SR / RR / SDES / PSFB / RTPFB / TWCC）の往復と、未知の type / FMT、壊れた TWCC での従来どおりの振る舞い（例外の有無と戻り値）。werift 内部の経路でログの callback が呼ばれる。
  - codec: 既存の codec テストが変更なしで通り、`packetize` の既存の呼び出しが型チェックを通る。
  - IP 判定: `node:net` との一致の property test と、境界の例示（zone ID、IPv4 埋め込み、`::`、先頭 0、範囲外）。STUN 属性の pack / unpack の既存テスト。
  - S2: 書き換えの前後で、`stripUnsupportedConstraints` の結果（未知キーの除去、`advanced`）と tls13 メッセージの直列化が一致する。
- [ ] `npm run format` の後に `node tools/sans-io/check.mjs --list` を手順 1 の基準と比べ、増えたのが本件の対象だけで、減ったものがないことを確認する。
- [ ] `npm run sans-io:check` と `npm run test:sans-io` が成功する。Node.js 24 以上で手動の `npm run sans-io:scriptc` を実行し、次を確認する。
  - 固定版 0.6.0 で facade の網羅漏れがない。
  - static-only coverage の reached / unreached / deferred のどこにも error がない。
  - 全 7 パッケージの `.lib.a` を生成できる。
- [ ] 次の検証が成功する。
  - 変更したパッケージ（common / rtp / dtls / ice / ice-server / webrtc）の `npm test`（rtp は公開宣言の `type:public` を含む）と、ice の `npm run pbt:deep --workspace packages/ice`（IP 判定の property test を足すため）。
  - ルートの `npm run type`、`npm run test:small`、`npm run e2e`、`npm run wpt`（`trackConstraints` / `webidl` / SDP の候補アドレスが WPT の対象 API に関わるため）。E2E の前に `npm run install:browsers` を実行する。
  - ICE の TURN 経路に触れるため、`packages/ice` の `npm run test:pion-turn` / `npm run test:coturn`（Docker）。
  - 公開 API・Typedoc に差が出た場合は `npm run doc:check` と `npm run test:types --workspace import-test`。ブラウザー互換性に影響する場合は rtp の `npm run test:browser`。
- [ ] 後続プランに波 0〜3 の実施結果の節があり、3 章の件数と行き先、4 章の状態が実測と一致する。`changelog.md` に公開型と振る舞いの変更が書かれている。
- [ ] 長時間の検証の前に、リビジョン・未コミットの差分・目的を共有する。IDE 環境では重い検証を `ticket queue-command` 経由で実行する。PR に Node.js と scriptc の版（0.4.11 → 0.6.0 の差を含む）、各検証の結果、マーカーの増減、除外したファイルと診断、互換性の確認結果を書く。
