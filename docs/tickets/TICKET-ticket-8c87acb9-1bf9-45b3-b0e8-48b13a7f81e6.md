# [P1] SEC-05 SDP の `a=rtcp-fb:*` と `a=rtpmap` の組み合わせで、offer 1 通がプロセスを終了させる

## 元の description

監査基準: 3a9f6928b（v0.29.2 相当）。出典: 親チケット（e19181ba-aa1d-43af-af29-88591236f447）の `docs/security/audit-2026-12.md` §5、SEC-05。行番号は調査時点のもの。

- **攻撃者と条件**: P（シグナリングの相手）。`setRemoteDescription()` 1 回。ICE も DTLS も要らない。
- **影響**: `a=rtpmap` N 行と `a=rtcp-fb:* x` N 行で、解析中に N² 個のオブジェクトを同期的に作る。N=12,000（400 KiB）でヒープ上限（この環境で 4.3 GB）に達して abort する（exit 134、捕捉できない）。ヒープの小さいコンテナでは、実測の「1000² で約 50 MB」から 100〜150 KiB 程度で足りる見込み（未実行）。
- **原因**: `packages/webrtc/src/sdp.ts:358-369`。rtcp-fb の行ごとに全 codec を走査し、`*` に一致する codec すべてへ新しいオブジェクトを push する。SDP のサイズ、codec 数、feedback 数に上限がない。
- **再現**:

  ```
  N=1000  sdp= 32 KiB  time=  83 ms  heap +45 MB
  N=2000  sdp= 66 KiB  time= 313 ms  heap +249 MB
  N=9000  (298 KiB): 12.6 秒、heapUsed 3826 MB
  N=12000 (400 KiB): FATAL ERROR ... JavaScript heap out of memory   exit=134
  ```
- **修正の方向**: 解析時に SDP のバイト数、m-line あたりの codec 数、codec あたりの feedback 数に上限を設ける。payload type の重複を拒否し、feedback の重複を除く。

元の完了条件:

- 原因を修正し、攻撃の回帰テストと正常な通信の確認を追加する。
- 関連パッケージの指示に従って検証し、必要な互換性・相互接続を確認する。

- 調査基準: `ticket/8c87acb9-...` @ `f24d723e2`（`3a9f6928b` + チケットファイルのみ。`packages/*/src` は v0.29.2 と同じ）
- 監査一覧 `docs/security/audit-2026-12.md` はこのブランチにはない（親チケットのブランチ、コミット `8c1e3c23b` にある）。

## 1. 目的と背景

- werift をサーバー（SFU、録画、bot、ゲートウェイ）で使うと、任意のクライアントが送る SDP を `setRemoteDescription()` に渡す。今は、悪意ある通信相手が offer を 1 通送るだけで、同期処理の中でヒープを使い切らせ、V8 の abort でプロセスを終了させられる。`try/catch` でも `unhandledRejection` ハンドラでも止められず、同じプロセスの他の接続もすべて切れる。
- 親チケットの優先順は「3. SEC-05 / SEC-06（SDP の上限と二次的な処理）」。SEC-06（m-line の多い SDP でイベントループが止まる）は別チケットにする。ただし SDP 全体のバイト数の上限は両方に効くので、このチケットで入れる上限の置き場所を SEC-06 でも使えるようにしておく（4 章）。

## 2. 原因の詳細（コード調査結果）

`SessionDescription.parse()`（`packages/webrtc/src/sdp.ts:73-373`）は m-line ごとに 2 回走査する。

1. 1 回目（`sdp.ts:247-262`）: `a=rtpmap` 1 行ごとに `RTCRtpCodecParameters` を `currentMedia.rtp.codecs` へ push する。次の検査がない。
   - payload type の重複（同じ PT の rtpmap が何行あっても全部 push される）
   - PT の範囲（`Number.parseInt` の結果が `NaN`、負数、128 以上でも通る）
   - m 行の fmt リストに PT があるか
2. 2 回目（`sdp.ts:351-370`）:
   - `a=rtcp-fb:<pt|*> <type> [param]` 1 行ごとに `codecs.forEach` で全 codec を走査し、一致した codec ごとに `new RTCRtcpFeedback` を push する。`*` は全 codec に一致するので、rtpmap N 行 × `rtcp-fb:*` M 行で N×M 個。同じ (type, param) の重複も除かない。
   - `a=fmtp` は `findCodec(Number(formatId))!` で、未知の PT では `undefined.parameters` への代入で `TypeError` を投げる。今は `setRemoteDescription()` の reject になるだけ（プロセスは落ちない）が、rtpmap を無視する規則を足すと、無視した PT の fmtp で同じ `TypeError` が出る。一緒に直す。
3. 解析結果は下流でも codec 数の二乗で処理される。
   - `negotiateRemoteCodecs`（`src/transceiverManager.ts:61-77`）: remote codec ごとに `remoteMedia.rtp.codecs.find(...)` を呼ぶ。
   - `sdpManager.ts:587`、`:1253` なども remote codec × local codec の走査。
   - `MediaDescription.toString()`（`sdp.ts:596-607`）は codec × feedback をそのまま書き出す。解析した description を `toJSON()` で再出力すると、N×M 行の文字列ができる。

   PT を 0〜127 で重複なしに制限すれば m-line あたりの codec は 128 個以下になり、これらの下流処理も上限付きになる。

呼び出し経路: `RTCPeerConnection.setRemoteDescription()`（`src/peerConnection.ts:1953`）→ `sdpManager.parseSdp()`（`src/sdpManager.ts:362-376`）→ `SessionDescription.parse()`。`setLocalDescription()`（`peerConnection.ts:1441`）と `sdpManager.ts:1316` も同じ `parseSdp` を通る。解析で投げた例外は、`enqueueDescriptionOperation` の中なので `setRemoteDescription()` の reject になる。

## 3. 実装する内容

### 3.1 解析時の上限と正規化（`packages/webrtc/src/sdp.ts`）

| 対象 | 規則 | 違反時 |
| --- | --- | --- |
| SDP 全体のバイト数 | 上限を設ける（4 章で値を決める） | 解析前に例外（`setRemoteDescription()` は reject） |
| `a=rtpmap` の PT | 0〜127 の整数だけ受け付ける（RFC 3551 / RFC 3550 の 7 bit） | その行を拒否（例外）または無視。どちらにするかは 4 章 |
| `a=rtpmap` の PT の重複 | 同じ m-line で 2 行目以降 | 例外（修正の方向どおり拒否）。同じ内容の重複を許すかは 4 章 |
| m-line あたりの codec 数 | 上の 2 つで 128 個以下になる。明示の上限は不要 | — |
| `a=rtcp-fb` | 同じ codec に同じ (type, parameter) を 2 回 push しない | 重複を黙って捨てる |
| codec あたりの feedback 数 | 上限を設ける（例: 32。実ブラウザは 5〜6 個） | 超えた分を捨てる、または例外（4 章） |
| `a=fmtp` / `a=rtcp-fb` の未知の PT | codec が見つからなければ無視する | `TypeError` を出さない |

- `rtcp-fb` の重複検査を `rtcpFeedback.some(...)` にすると、それ自体が feedback 数に対して二乗になる。上限を先に効かせるか、m-line 単位で `Set<string>`（`${pt} ${type} ${param}`）を使う。ローカル変数にとどめ、モジュールスコープに状態を置かない（ルート `AGENTS.md` の Don't）。
- 1 回目の走査で PT → codec の `Map` を作り、`findCodec` と rtcp-fb の個別 PT 指定を `Map` で引く。`*` だけが全 codec を走査する（codec は 128 個以下、feedback は上限付き）。
- 上限の値は `sdp.ts` に `as const` の定数としてまとめて置き、TSDoc に理由（実ブラウザの SDP の大きさ、攻撃時の最悪のオブジェクト数）を書く。書き換え可能な module 変数にはしない（`tests/moduleState.test.ts` の検査対象）。

### 3.2 エラーの形

- `setRemoteDescription()` の他の不正 SDP と同じ種類のエラーで reject する。既存の `throw new Error("m line not found")` などと揃えるか、`createWebRtcDomException("OperationError", ...)`（`peerConnection.ts` の "Invalid remote description" と同じ）に揃えるかを決める。W3C の仕様では SDP の解析失敗は `RTCError`（`sdp-syntax-error`）で、WPT の期待値も確認する。
- エラーメッセージに上限の名前と値を入れ、正当な大きい SDP で引っかかった利用者が原因を判断できるようにする。

### 3.3 回帰テスト（`packages/webrtc/tests`）

Arrange / Act / Assert で書き、Act / Assert に日本語のコメントを付ける（ルート `AGENTS.md` Do 6）。攻撃用 SDP の生成は共有の Arrange ユーティリティ（既存の `tests/sdpUtils.ts` に追加、または SDP 上限用のユーティリティファイルを 1 つ作る）に置く。

1. **解析単体**（`tests/sdp.test.ts` に `describe` を追加）
   - rtpmap N 行（PT 重複あり）× `rtcp-fb:*` N 行（監査の PoC と同じ形、N=12,000）を `SessionDescription.parse()` に渡すと、ヒープが大きく増えずに（例: +50 MB 未満）短時間で例外になる、または上限内に正規化される。
   - PT が重複しない最大の形（PT 0〜127 の 128 codec × 異なる feedback を上限以上）で、各 codec の feedback 数が上限以下、合計オブジェクト数が上限付き。
   - 同じ `a=rtcp-fb` を 2 回書くと 1 個になる。`a=rtcp-fb:*` と `a=rtcp-fb:96 nack` の重複も 1 個になる。
   - PT 128、`-1`、`abc` の rtpmap を受け付けない。
   - 未知の PT の `a=fmtp` / `a=rtcp-fb` で `TypeError` にならない。
   - バイト数の上限を超える SDP を解析前に拒否する。
2. **`RTCPeerConnection` 経由**
   - 攻撃 offer で `setRemoteDescription()` が reject し、`signalingState` が `stable` のまま、その後に正常な offer / answer で接続できる。プロセスの `uncaughtException` / `unhandledRejection` が起きない。
   - ヒープの小さいプロセス（`node --max-old-space-size=256` の子プロセス）で攻撃 offer を渡してもプロセスが終了しないことを確かめるテストを 1 つ置く（PoC の「100〜150 KiB で足りる見込み」を回帰として固定する）。CI で重すぎる場合は時間を測って判断する。
3. **正常な通信の確認**
   - Chrome / Firefox の実際の offer（既存のテスト用 SDP、`tests/issue/356.fixture.ts` など）が、上限と正規化を入れた後も解析結果（codec、feedback、fmtp）を変えずに通る。
   - `a=rtcp-fb:*` を使う SDP（Firefox は使わないが、他実装と RFC 4585 の書式）で、全 codec に 1 個ずつ feedback が付く。
   - 既存の negotiation テスト（`tests/negotiation/`）と property テスト（`tests/pbt/`）がそのまま通る。

## 4. 決めること・制約

- **上限の値**: 実 SDP より十分大きく、攻撃時の最悪のメモリが小さい値にする。目安:
  - SDP 全体: 既存のテスト用 SDP と、大きい SFU の offer（数百 transceiver）の実測から決める。libwebrtc は SDP 全体の大きさを制限していないため、小さすぎる値は相互接続を壊す。SEC-06 の m-line 数の上限と合わせて決めるのがよい。
  - codec あたりの feedback: 32 程度。Chrome は 1 codec に 5〜6 個。
- **拒否するか無視するか**: 修正の方向は「PT の重複は拒否、feedback の重複は除く」。libwebrtc は m 行の fmt リストにない rtpmap を無視し、PT の範囲外を拒否し、同じ feedback の重複を除く（`FeedbackParams::Add`）と理解しているが、実装時に libwebrtc の `webrtc_sdp.cc` で確かめて、挙動を揃える。互換性に効くので、PR に根拠を書く。
- **公開 API**: 上限を `PeerConfig` のオプションにするかどうか。まずは固定の定数にし、オプション化は要望が出てから。オプションにするなら `npm run doc` / `npm run doc:check` と README の更新が要る（ルート `AGENTS.md` Do 4、Validation）。
- **ローカルの description**: `setLocalDescription()` も同じ `parseSdp` を通る。werift 自身が作る SDP は上限内に収まることをテストで確かめる。アプリが SDP を加工して渡す（munging）場合も同じ上限がかかることを changelog に書く。
- **negotiation の規則**: このチケットは解析の段階だけを変え、`NegotiationTransaction` の段階やルーティングは変えない。拒否は既存の「解析・検証で失敗したら旧 transaction のまま」（`peerConnection.ts:1997-2004` のコメント）に従う。`packages/webrtc/AGENTS.md` Do 6 により、テストは他の実装の SDP を `tests/negotiation/cases` に作らない。攻撃 SDP のテストは `tests/sdp.test.ts` と、RTCPeerConnection 経由のテスト用の新しいファイル（例: `tests/security/sdpLimits.test.ts`）に置く。
- **モジュール状態・monkey-patch の禁止**: 上限の定数は `as const`、状態はローカル変数に置く。
- **SEC-06 との分担**: m-line 数の上限、`uniqueTransports` の二乗、MID の `Map` 化は SEC-06 で扱う。このチケットでは扱わない。
- **changelog**: セキュリティ修正として `changelog.md` に書く。バージョンはパッチ（ルート `AGENTS.md` Do 13）。

## 5. 検証

`packages/webrtc` の変更なので、狭いものから順に実行する。

1. `cd packages/webrtc && npm run type && npm test`
2. negotiation に関わる解析の変更なので `npm run pbt:deep`（`--baseline <develop の一時 worktree>` 付き。`packages/webrtc/AGENTS.md` Do 7）
3. `tools/negotiation-diff` で develop との差が 0（Do 8。`asymmetric*` の構成も）
4. `npm run wpt`（SDP の解析失敗時のエラーの種類を変える場合は特に。`wpt/baseline.json` を下回らない）
5. 相互接続: `npm run e2e`（Chrome の SDP）、Firefox は CI の `firefox-e2e` ジョブまたは `cd e2e && npm run firefox:record`
6. 公開 API を変えた場合のみ `npm run doc:check`
7. 修正前後で監査の PoC（N=1,000 / 2,000 / 12,000）を再実行し、時間とヒープの増分をチケットに記録する

## 6. 完了条件

- [x] `a=rtpmap` × `a=rtcp-fb:*` の組み合わせで、解析中に作るオブジェクト数が SDP の大きさに対して線形以下で、上限がある。
- [x] PT の重複・範囲外の rtpmap の扱い、feedback の重複除去と数の上限、SDP 全体のバイト数の上限が実装され、上限の値と理由が TSDoc にある。
- [x] 未知の PT の `a=fmtp` / `a=rtcp-fb` で `TypeError` にならない。
- [x] 監査の PoC と同じ形の offer（N=12,000）で、`setRemoteDescription()` が reject するか上限内で成功し、ヒープの小さいプロセスでも終了しないことが回帰テストにある。
- [x] 攻撃 offer の後に、同じ `RTCPeerConnection` で正常な offer / answer と通信ができることがテストにある。
- [x] Chrome / Firefox の実 SDP の解析結果が変わらないことがテストにあり、e2e（Chrome / Firefox）が通る。
- [x] 5 章の検証が通り、結果（PoC の前後比較を含む）がこのチケットに記録されている。
- [x] `changelog.md` に記載がある（公開 API を変えた場合はドキュメントも更新）。

## 7. 実装と検証の記録（2026-12-02）

### 実装

- `packages/webrtc/src/sdp.ts`: `SDP_PARSE_LIMITS`（`as const`、公開。TSDoc に値と理由）を追加し、`SessionDescription.parse()` で適用。
  - `maxSdpBytes` = 4 MiB（UTF-8）。解析前に検査。Chrome の全 codec 入り video m-line が約 4 KiB なので数百 transceiver の SFU offer が入る。
  - `a=rtpmap` の PT は 10 進の 0〜127 だけ。範囲外・非数値（`128` / `-1` / `abc` / `96x`）は拒否。
  - 同じ m-line の同 PT の `a=rtpmap`: 内容が同一なら 2 行目以降を無視、内容が違えば拒否。m-line あたり codec は 128 個以下。
  - `a=rtcp-fb`: codec ごとに (type, parameter) の重複を除く（`*` と個別 PT の重複も）。m-line ローカルの `Set` で O(1) 判定。`maxRtcpFeedbackPerCodec` = 32 を超えた分は捨てる。
  - `maxRtcpFeedbackPerDescription` = 262,144: m-line を並べて `*` を繰り返す形（4 MiB で約 1000 m-line × 4096）を拒否。
  - PT → codec を `Map` で引く。rtpmap のない PT の `a=fmtp` / `a=rtcp-fb` は無視（`TypeError` を出さない）。
  - 違反は `OperationError` の `DOMException`（`peerConnection.ts` の "Invalid remote description" と同じ種類）。メッセージに上限名と値を入れる。`setRemoteDescription()` は `parseSdp` の段階で reject し、transaction は変わらない（negotiation の段階・ルーティングは無変更）。
  - fmt リストにない rtpmap の無視（libwebrtc の挙動）は、上限には不要で相互接続を変えうるので入れていない。libwebrtc `webrtc_sdp.cc` との突き合わせはオフラインのため未実施（PR で確認が要る）。
- テスト: `tests/sdp.test.ts`（`SDP_PARSE_LIMITS` の describe）、`tests/security/sdpLimits.test.ts`（RTCPeerConnection 経由、256 MB ヒープの子プロセス `sdpLimitsChild.ts`）、共有 Arrange `tests/security/sdpLimitsUtils.ts`（攻撃 SDP、Chrome / Firefox offer、SDP 文字列からの期待値オラクル）。
- `changelog.md`（Unreleased、パッチ v0.29.3）、`doc/`（`npm run doc` で再生成）。

### PoC の前後比較（`SessionDescription.parse()` 単体、同 PT の rtpmap N 行 × `rtcp-fb:*` N 行）

| N | 修正前 | 修正後 |
| --- | --- | --- |
| 1,000（40 KiB） | 88 ms、heap +59.8 MB、feedback 100 万個 | 3 ms、+3.1 MB、codec 1 / feedback 32 |
| 2,000（81 KiB） | 354 ms、+281 MB、feedback 400 万個 | 4 ms、+6.1 MB |
| 12,000（493 KiB） | 4 GB ヒープで 120 秒以内に終わらず（GC 停滞）。`--max-old-space-size=256` で exit 134 | 19 ms、+17.9 MB |
| 最悪形（4 MiB、1063 m-line × 128 codec × `rtcp-fb:*` 32 行） | — | 87 ms、+31.5 MB で `maxRtcpFeedbackPerDescription` により reject（256 MB ヒープ） |

Chrome / Firefox / RingCentral（`tests/issue/356.fixture.ts`）の offer は、修正前後で `media[].rtp` の JSON と再出力文字列が完全に一致した。

### 検証結果

- `npm run type`: 成功。`npm run doc`: 成功（差分は `SDP_PARSE_LIMITS` と `SessionDescription.parse` の TSDoc だけ）。
- `npm test`（packages/webrtc）: 3575 passed、3 failed。失敗は `tests/integrate/dtls13.test.ts`（HRR）と `tests/integrate/sped.test.ts` の 2 件のタイムアウトで、修正前の worktree でも同じ 3 件が同じように失敗する（このホスト固有）。
- `npm run pbt:deep -- --baseline <develop 7556adc12>`: `1 confirmed, 2 pre-existing, 2 flaky`。confirmed の scenario seed 232 は baseline で 3 回中 1 回同じ assertion で失敗。単独で 6 回再実行すると develop は 3/6 失敗、この branch は 6/6 成功。タイミング依存の既存の失敗で、この変更とは関係ない。pre-existing は leak heap seed 2 / 4。
- `tools/negotiation-diff`: 既定構成 seed 0〜109（200 seed 中。1 時間あたり約 110 seed で打ち切り）で develop と出力がバイト単位で一致、regressions 0。`asymmetricPt` / `asymmetricH264` / `asymmetricOpus` / `asymmetricFeedback` 各 8 seed、`--mutate 0.3` 8 seed でもすべて差 0。
- `npm run wpt`: exit 0、`wpt/baseline.json` に対する REGRESSION 0。
- `npm run e2e`（Chrome）: 75 passed、2 failed（`tests/ice/nomination.test.ts` の「relay から host へ移る」2 件）。develop（7556adc12）でも同じ 2 件が同じように失敗する（このホスト固有）。`run-ci` が失敗したため、続く `run-dtls-ci` は実行されていない。
- Firefox（`cd e2e && npm run firefox:record`）: 68 passed、0 failed、9 skipped。記録は `e2e/firefox-runs/20261202T111156Z-e91a1fb2d-dirty.json`。
- 公開 API: `SDP_PARSE_LIMITS` を追加したので `npm run doc` で `doc/` を再生成した。

### レビュー指摘への対応（2026-12-02、1 回目の非承認）

1. **自分で作る SDP が自分の parser に拒否される退行**（PT を明示しない codec が 33 個以上で `a=rtpmap:128` 以上を書いていた）
   - `api/peerConfig.ts` の `assignDynamicPayloadTypes` を書き直した。`96 + i`（audio RED は 63）を優先し、127 を超えるか使用済みなら 96〜127 → 35〜63 の空きを使う。使用済みの判定は「同じ kind の明示 PT」と「自動で割り当てた全 PT」。空きがなければ構成時に `RangeError`（最大 61 個）。
   - 明示 PT が 0〜127 の整数でなければ `RangeError`、同じ kind の別 codec に同じ明示 PT があれば `TypeError`（parser が rtpmap を 1 つしか持てないため）。
   - RTX の `apt` は直前の codec、audio RED の冗長化先は直後の codec に実際に割り当てた PT を指す（従来は `96 + i ∓ 1` 固定）。RED が 2 つでも PT は重複しない。
   - 既定構成と、明示 PT と衝突しない 32 個以下の構成は従来と同じ PT（テストで `96..127` を確認）。
   - `media/codecCompatibility.ts` の `keepNegotiatedPayloadTypes` の `pick()` は 0〜127 以外を空きとみなさない。
   - `PeerConfig.codecs` の TSDoc に規則を記載。
2. **session の fingerprint × m-line の増幅**（約 240 KiB で 500 MB 超を保持）
   - `SDP_PARSE_LIMITS.maxFingerprints` = 16（session 直下、m-line ごとそれぞれ）。超えたら `OperationError`。8000 × 8000 の形は 3 ms・+2 MB で拒否（修正前: 20.9 秒・+504 MB）。
   - 256 MB ヒープの子プロセスのテスト（`sdpLimitsChild.ts`）にこの形を追加。
3. **`a=ssrc` の二乗**: m-line ローカルの `Map` で SSRC を引くようにした。15 万 SSRC（3.2 MiB）は 10.6 秒 → 0.3 秒。
4. **主張の範囲**: changelog と `SDP_PARSE_LIMITS` の TSDoc を、実際に上限を入れた範囲に合わせた。m-line 数と BUNDLE の資格情報探索（4 章で SEC-06 に回したもの）は対象外であることを明記した（4 MiB の素の m-line 並びは 256 MB ヒープでも終了しないが 6.4 秒・+275 MB、BUNDLE 4000 m-line は 107 KiB で 71 秒。どちらも SEC-06）。`maxSdpBytes` の TSDoc の「bounding what one description can make the parser allocate」を削除した。

検証（このラウンド）:
- `npm run type`: 成功。`npm run doc`: 成功（差分は `doc/variables/SDP_PARSE_LIMITS.md` だけ）。
- `npm test`（packages/webrtc）: 3584 passed、3 failed（前回と同じ dtls13 HRR 1 件・sped 2 件のタイムアウト。このホスト固有）。
- 追加テスト: `tests/security/sdpLimits.test.ts`（41 codec の offer / answer の往復、RED 2 つ、61 / 62 個、明示 PT の範囲と重複、明示 PT との衝突回避、fingerprint の reject）、`tests/sdp.test.ts`（fingerprint の上限の境界、増幅形、ssrc の集約と 10 万 SSRC）。
- `tools/negotiation-diff`（develop 7556adc12 との比較）: `default` / `asymmetricPt` / `asymmetricH264` / `asymmetricOpus` / `asymmetricFeedback` 各 8 seed、`--mutate 0.3` 16 seed で regressions 0、差 0。
- 未実施: `pbt:deep`、`wpt`、Chrome / Firefox E2E の再実行（前回の結果のみ。今回の変更は既定構成の SDP を変えないことを negotiation-diff で確認）。

### レビュー指摘への対応（2026-12-02、2 回目の非承認）

- **rtcp-fb の重複判定が大文字小文字を区別していた**: `sdp.ts` の重複キーを ASCII で小文字にして比較するようにした（libwebrtc の `FeedbackParam::operator==` と同じ。最初の表記を残す）。`nack` / `NACK` / `Nack`、`nack pli` / `nack PLI` / `NACK Pli` が 1 個ずつになり、後続の別 feedback が上限 32 まで入ることを `tests/sdp.test.ts` に追加。解析結果のオラクル（`sdpLimitsUtils.ts` の `expectedCodecsFromSdpText`）も同じ規則にした。changelog と `SDP_PARSE_LIMITS` の TSDoc に記載し、`npm run doc` で再生成した。
- 検証: `npm run type` 成功。`vitest run tests/sdp.test.ts tests/security tests/issue/356.test.ts` 61 passed、`tests/negotiation tests/issue tests/sdpManager` 491 passed。

#### libwebrtc との照合（チケット 4 章）

出典: `media/base/codec.cc`（webrtc.googlesource.com の main を全文確認）と `pc/webrtc_sdp.cc`（chromium.googlesource.com/external/webrtc の main。一部しか原文で読めていない）。

| 項目 | libwebrtc | werift（この変更後） | 確認 |
| --- | --- | --- | --- |
| PT の範囲 | `GetPayloadTypeFromString` は `IsValidRtpPayloadType`（0〜127）が偽なら解析失敗。`Codec::ValidateCodecFormat` も `id < 0 \|\| id > 127` を不正とする | 0〜127 以外の rtpmap は拒否 | 原文で確認（rtpmap がこの関数を通るかは未確認） |
| rtcp-fb の重複 | `FeedbackParams::Add` は `Has(param)` なら追加しない。`operator==` は id / param を `EqualsIgnoreCase` で比較。`*` は `UpdateFromWildcardCodecs` で全 codec に同じ `Add` を通す | 同じ規則（大文字小文字を区別しない）。加えて codec あたり 32 個の上限 | 原文で確認 |
| fmt リストにない PT の rtpmap | 警告を出して無視 | 無視しない（従来どおり codec にする） | 要約のみ（未確認） |
| 同じ PT の rtpmap の重複 | `AddOrReplaceCodec` は既存 codec を上書き（後勝ち） | 内容が同じなら無視、違えば拒否（チケットの修正方向どおり） | 上書き関数は原文で確認。rtpmap がこの経路を通るかは未確認 |
| `a=fingerprint` | media レベルは `identity_fingerprint` 1 個に代入（後勝ち）。個数の検査なし | 各レベル 16 個まで保持、超えたら拒否 | media レベルは原文で確認。session レベルで重複を拒否するかは未確認 |

違いの扱い: 同じ PT で内容の違う rtpmap を、werift は拒否し libwebrtc は上書きします（libwebrtc の経路は未確認）。正常な実装はこの形を送らないため、チケットの方針どおり拒否のままにした。fmt リストにない rtpmap を無視する処理は、前回と同じ理由で入れていない。

### 上限と規則を RFC / libwebrtc に合わせる（2026-12-03、ユーザー指示）

出典（原文を取得して確認）:
- libwebrtc: webrtc.googlesource.com の main `309ae8b420be`。`api/webrtc_sdp.cc` に移動していた（`pc/webrtc_sdp.h` は転送用）。ほかに `pc/sdp_offer_answer.cc`、`api/payload_type.h`、`media/base/codec.cc`。
- RFC: 8866 §6.6 / §6.15、5761 §4、8122 §5.1、4585 §4.2、3551 §6。

前回の照合で「未確認」だった項目は、すべて原文で確認した。

| 項目 | RFC | libwebrtc | 変更前の werift | 変更後の werift |
| --- | --- | --- | --- | --- |
| PT の範囲 | 7 bit、0〜127（RFC 8866 §6.6） | `GetPayloadTypeFromString` で、m 行の fmt（RTP のみ）、rtpmap、fmtp、rtcp-fb、packetization の PT が範囲外なら解析失敗 | rtpmap のみ検査 | m 行の fmt（RTP）、rtpmap、fmtp、rtcp-fb を検査して拒否 |
| rtcp-mux と PT 64〜95 | MUST NOT be used（RFC 5761 §4） | `ValidatePayloadTypes` は、拒否されていない m-line で rtcp-mux があれば `PayloadType::IsValid(id, rtcp_mux)` が偽になり INVALID_PARAMETER | 検査なし | 拒否（port 0 と rtcp-mux なしの m-line は対象外） |
| fmt リストにない PT の rtpmap | rtpmap は m 行の format に対応する | `ParseRtpmapAttribute` は警告を出して無視 | codec にする | 無視 |
| 同じ PT の rtpmap の重複 | format ごとに 1 個まで（"Up to one"） | encoding name が違う（`EqualsIgnoreCase`）か、video で clock rate が違えば解析失敗。それ以外は `UpdateCodec` で後勝ち（audio は clock rate と channels も） | 完全一致なら無視、違えば拒否 | libwebrtc と同じ |
| rtpmap のない PT の fmtp / rtcp-fb | fmtp の format は m 行の format でなければならない | 名前のない codec が残り "Failed to parse codecs correctly" で解析失敗。ただし audio の静的 PT（0〜18）は `MaybeCreateStaticPayloadAudioCodecs` が codec を作る | 無視 | 拒否。fmt リストにある audio の静的 PT（0〜18）は無視（werift は静的 codec を作らない） |
| rtcp-fb の重複 | 規定なし | `FeedbackParams::Add` は大文字小文字を区別せず重複を追加しない。`*` は `UpdateFromWildcardCodecs` で全 codec に同じ `Add` を通す | 同じ（前回の対応） | 同じ。繰り返された `*` 行は codec を走査せず捨てる |
| codec あたりの rtcp-fb 数 | 上限なし | 上限なし（異なるものはすべて保持） | 32 個を超えた分を捨てる | `maxRtcpFeedbackPerCodec` を削除。description 全体の上限（262,144、werift 独自）だけ残す |
| rtcp-fb の parameter | `rtcp-fb-val` は空白を含みうる（RFC 4585 §4.2） | 3 列目以降を連結（空白なし）。type がない行（2 列未満）は解析失敗 | 3 列目だけ | 3 列目以降を空白で連結して保持。type がない行は拒否 |
| `a=fingerprint` の数 | 複数可（証明書ごと、ハッシュ関数ごと。RFC 8122 §5.1）、上限なし | session で 2 個目は "Can't have multiple fingerprint attributes at the same level." で解析失敗。m-line では後勝ちで 1 個 | 各レベル 16 個まで | 変更なし（RFC が複数を許すため保持する。16 は werift 独自の上限） |
| SDP 全体の大きさ | 上限なし | 上限なし | 4 MiB | 変更なし（werift 独自） |

設定側（`api/peerConfig.ts`、`media/codecCompatibility.ts`）: werift は常に rtcp-mux を使う（`rtcpMuxPolicy` は `require` のみ）。そのため明示された PT 64〜95 は構成時に `RangeError` にし、再 offer の PT 選択でも空きとして扱わない。自動割り当ては、もともと 96〜127 と 35〜63 しか使わない。

取り入れなかった libwebrtc の検査（SEC-05 の範囲外）:
- ssrc-group の SSRC 数（`kMaxSsrcsPerGroup` = 32）と、group 内の SSRC の重複
- audio の channels の上限（`kMaxNumberOfAudioChannels`）
- fingerprint の値の検証
- BUNDLE 内の PT の衝突（`ValidateBundledPayloadTypes`、field trial で有効にしたときだけ拒否）

既知の差: rtcp-mux のないリモート offer が PT 64〜95 を使う場合、werift の answer は rtcp-mux 付きでその PT を返すので、自分の `setLocalDescription()` が拒否する。ただし、rtcp-mux のない RTP m-line（bundle-only を除く）は、`rtcpMuxPolicy: "require"` の libwebrtc でも `JsepTransportController::ValidateContent` が INVALID_PARAMETER で拒否する。

検証（HEAD 6c9190c64 と未コミットの変更）:
- `npm run type` 成功。`packages/webrtc` の `npm test`: 3604 passed、194 skipped、失敗 0。`tests/moduleState.test.ts` と `tests/monkeyPatch.test.ts` も成功。
- 追加・変更したテスト（`tests/sdp.test.ts`、`tests/security/sdpLimits.test.ts`、共有の Arrange は `sdpLimitsUtils.ts`）: SDP とセキュリティで 75 件。
  - 対象: fmt / fmtp / rtcp-fb の PT 範囲、rtpmap のない PT の拒否、静的 audio PT、fmt にない rtpmap の無視、rtpmap の重複（大文字小文字、後勝ち、video の clock rate）、rtcp-mux での 64〜95（境界の 63 / 96、port 0、rtcp-mux なし）、rtcp-fb の parameter の往復、type のない rtcp-fb、異なる feedback をすべて保持、同じ `*` 行を 4 MiB 繰り返しても 2 秒以内、構成時の PT 64 / 95 の `RangeError`。
- 計測（`--max-old-space-size=256`）:
  - 監査の PoC（N = 12,000）: 25 ms、+11 MB。
  - 4 MiB の最悪形:
    - 1 codec に異なる rtcp-fb 195,685 個: 167 ms、+69 MB。
    - 128 codec に異なる `*`: 101 ms で上限により拒否。
    - 同じ `*` や大文字小文字違いの繰り返し: 約 100 ms。
- `tools/negotiation-diff`（develop 7556adc12 と比較）: `default` / `asymmetricPt` / `asymmetricH264` / `asymmetricOpus` / `asymmetricFeedback` 各 8 seed、`--mutate 0.3` 16 seed。出力はバイト単位で一致し、regressions 0。
- Firefox E2E（`npm run firefox:record`）: 68 passed、失敗 0。記録は `e2e/firefox-runs/20261203T060327Z-6c9190c64-dirty.json`。
- Chrome E2E（`npm run e2e`）: 77 passed と DTLS 31 passed、失敗 0。
- `npm run doc` で `doc/variables/SDP_PARSE_LIMITS.md` を再生成した。`npm run doc:check` は、この再生成ファイルが未コミットのため差分ありと出る（git status で判定する仕組み）。
- 未実施: `pbt:deep`、WPT。

## 8. 受け入れテストと property テスト（2026-12-07）

### 受け入れテスト

`packages/webrtc/tests/security/acceptance.test.ts`。目的（Before → After）は次の 1 文。

> 攻撃 offer 1 通（同じ PT の `a=rtpmap` N 行 × `a=rtcp-fb:*` N 行、N = 12,000）は、修正前は `setRemoteDescription()` の中でヒープを使い切り、プロセスを abort させた（exit 134）。修正後は、上限内で受け付けるか `OperationError` で拒否する。プロセスは生き続け、同じ `RTCPeerConnection` でその後も通信できる。ブラウザの実際の offer は変わらず受け付ける。

| テスト | 章 | 確認すること |
| --- | --- | --- |
| ヒープ 256 MB のプロセスに攻撃 offer (N=12,000) を渡しても、プロセスは終了せず各 offer の結果が返る | 1 | 子プロセスが exit 0。identical は resolved、conflicting / manyMedia / fingerprints は `OperationError` |
| 攻撃 offer を reject した同じ RTCPeerConnection で、そのあと offer / answer して DataChannel で通信できる | 6 | 3 通とも reject され、`signalingState` は `stable`、`remoteDescription` は null のまま。その後に DataChannel のメッセージが届き、捕捉されない例外もない |
| Chrome / Firefox の実際の offer は上限の後も受け付けられ、werift が answer を返せる | 6 | audio と video の両方で codec を選んだ answer を作れる |

- 所要時間は約 1.5 秒。10 回続けて実行し、10 回とも通った。
- 修正前のソース（develop `d8080cfd3`、一時 worktree）では、1 件目は子プロセスの異常終了で落ちる。2 件目は vitest の worker 自体が `FATAL ERROR: ... JavaScript heap out of memory`（SIGABRT）で落ち、元の問題をそのまま再現する。
- 旧 `tests/security/sdpLimits.test.ts` の 2 件（攻撃後の通信、256 MB の子プロセス）と fingerprint の reject の件は、この受け入れテストに統合し、ファイルは削除した。子プロセスの起動は共有の Arrange（`sdpLimitsUtils.ts` の `runAttackOffersInSmallHeapChild`）に置いた。

検出力（`src/sdp.ts` を 1 か所ずつ書き換えて受け入れテストだけを実行し、元に戻した）:

| 壊した箇所 | 1章 (256 MB) | 6章 (通信) | 6章 Chrome | 6章 Firefox |
| --- | --- | --- | --- | --- |
| A1 同じ PT の rtpmap を 1 codec にまとめない（修正前と同じく毎行 push） | 落ちる | 落ちる | 通る | 通る |
| A2 description 全体の rtcp-fb 上限を外す | 落ちる | 落ちる | 通る | 通る |
| A3 fingerprint 数の上限を外す | 落ちる | 通る | 通る | 通る |
| A4 encoding name の違う rtpmap の重複も受け付ける | 落ちる | 落ちる | 通る | 通る |
| A5 A1 + A2（修正前の N² の形） | 落ちる | 落ちる | 通る | 通る |
| A6 rtcp-mux で 35〜63 も拒否する（締めすぎ） | 通る | 通る | 落ちる | 通る |
| A7 parameter 付きの rtcp-fb を拒否する（締めすぎ） | 通る | 通る | 落ちる | 落ちる |

SDP 全体のバイト数の上限（4 MiB）を外しても、受け入れテストは落ちない。攻撃 offer はどれも 4 MiB 以内で、他の上限で止まるため。この上限の境界は `tests/sdp.test.ts`「バイト数の上限を超える SDP を解析前に拒否し、上限ちょうどは受け付ける」で確かめている。

### property テストへの置き換え

このタスクで追加した例ベースのテストを、次の property テストに置き換えた。各例の入力と期待値は、同じタイトルの固定の行（`test.each`）として残した。

| property | 乱択するもの | 照合先 |
| --- | --- | --- |
| `packages/webrtc/tests/pbt/sdpCodecRules`（`WERIFT_SDP_CODEC_RULES`、既定 300 seed × 24 行） | m-line の kind、fmt リスト（範囲外の PT を含む）、rtcp-mux、port 0、rtpmap / fmtp / rtcp-fb の行（PT の範囲外、重複、大文字小文字、`*`、空白を含む parameter、type のない行）。半分の seed は規則に従う行だけにし、その 3 割には違反行を 1 行入れる | 規則のモデル（`generator.ts` の `codecRulesModel`）。拒否する場合は最初に破った規則のメッセージ、受け付ける場合は codec と feedback を照合する。あわせて PT の重複がないこと、feedback の大文字小文字を除いた重複がないこと、書き戻して再解析しても同じになることを確かめる。別の property で、自分の offer に違反行を足すと `setLocalDescription()` が reject し、状態が変わらないことを確かめる |
| `packages/webrtc/tests/pbt/payloadTypeAssignment`（`WERIFT_PAYLOAD_TYPE_ASSIGNMENT`、既定 150 seed） | audio / video の codec 構成（0〜80 個、明示 PT の範囲内外、同じ codec の重複） | 割り当てのモデル（`assignmentModel`）で例外の型とメッセージ、PT、RTX / RED の参照を照合する。30 codec 以下なら werift 同士で offer / answer を最後まで進める。再 offer（`keepNegotiatedPayloadTypes`）は、前から順に「使える PT が空いていればそのまま、なければ 96〜127、次に 35〜63 の空き」になる |
| `packages/dtls/tests/pbt/addressCookiePeerKey`（`WERIFT_DTLS_ADDRESS_COOKIE_KEY`、既定 200 seed） | identity mode、送信元（未知を含む）、association の key | ICE では 5-tuple によらず 1 つの key、それ以外は送信元、送信元が不明なら association の key |

- 例のまま残したもの（`tests/sdp.test.ts`）: 監査の PoC と性能（N = 12,000、4 MiB の `*` の繰り返し、128 codec × 100 feedback）、description 全体の上限、バイト数の境界、Chrome / Firefox の解析結果、fingerprint の上限と増幅形、ssrc の集約。どれも時間やヒープの計測、または実際の SDP が対象で、乱択では表しにくいため。
- 各 suite は `tests/pbt/suites.ts` に登録した（webrtc は既定外の SDP suite、dtls は suite を 1 つ追加）。
- `npm run pbt:deep --seeds 1000` の結果:
  - `sdpCodecRules`: 1953 件が通り、失敗 0。
  - `payloadTypeAssignment`: 2000 件が通り、失敗 0。
  - `addressCookiePeerKey`: 1000 件が通り、失敗 0。
  - 途中で見つかった失敗は 2 件で、どちらもテスト側の誤り。ローカルの property で選んだ「違反行」が、実際には自分の offer にある PT を指していた（offer の PT を見て選ぶように直した）。もう 1 件は、再 offer の期待値が「後ろの codec の明示 PT を前の codec が先に使う」順序を考えていなかった。実装の挙動は TSDoc（「この m-line ですでに使われていれば移る」）どおり。
- property の検出力（実装を 1 か所ずつ壊し、CI の既定 seed で 2 つの property ファイルを実行）:

| 壊した箇所 | 結果 |
| --- | --- |
| P1 rtcp-fb の重複判定で大文字小文字を区別する | 96 件落ちる |
| P2 静的 PT の例外を video にも適用する | 2 件落ちる |
| P3 静的 PT の上限を 19 にする | 1 件落ちる |
| P4 fmt リストにない rtpmap も codec にする | 16 件落ちる |
| P5 rtpmap の重複で後の行を反映しない | 107 件落ちる |
| P6 port 0 でも 64〜95 を拒否する | 3 件落ちる |
| P7 rtcp-fb の parameter を 3 列目だけにする | 82 件落ちる |
| P8 明示 PT の 64〜95 を許す | 14 件落ちる |
| P9 audio RED の既定 PT を 62 にする | 49 件落ちる |
| P10 空き PT の範囲の順を入れ替える | 25 件落ちる |
| P11 再 offer で 64〜95 を避けない | 82 件落ちる |

- 検証: `packages/webrtc` の全テストは 4898 件が通り、失敗 0。`tests/sourceTestLinks.test.ts`（src のテストへのリンク）も通る。dtls の対象テストは 210 件が通った。
