# [ICE] UDP connectivity check の RTO と再送期限を見直し、遅延・NAT hole punching 時の早期失敗を防ぐ

> 調査基準: worktree HEAD `170854560`（develop `30408803d` + チケット作成コミット）、2026-12-13 静的調査。
> 元チケットの確認リビジョンは `8a742f990a7b642fa4218a3eb294331388da2aa8`。行番号は調査時点の HEAD のもの。

> **2026-12-24 の追加要件（本書末尾）で、UDP check は固定間隔の送信に変わった。** 以下の本文と 2026-12-22 までの追加要件にある RTO（500 ms からの倍々、上限 2 s、5 送信）、`connectivityCheckRto`、`maxResponseTimeout`、`stopRetransmissions`、Karn の方法、replay cache の固定 TTL の記述は、変更前の設計の記録である。失敗判定の 7.5 s と、指名の 3 トランザクション（22.5 s）は変わらない。

---

## 1. 目的と背景

### 1.1 発端

下流の Ekko Studio [#4003](https://github.com/EKKOLearnAI/ekko-studio/pull/4003) / [#4009](https://github.com/EKKOLearnAI/ekko-studio/pull/4009) で次の事象が報告された。

- answer が相手に届く前に始まった UDP connectivity check が約 1.55 秒で失敗する。
- そのため NAT hole punching のタイミングが合わない。
- 回避策として、end-of-candidates を削除し、内部の `checkStart` を再実行している。

この回避策は内部 API に依存しているので、werift 側で根本的に直す。

### 1.2 現状のコード（静的確認）

| 箇所 | 内容 |
| --- | --- |
| `packages/ice-server/src/stun/const.ts:16-17` | `RETRY_MAX = 6`, `RETRY_RTO = 50`（ms）。`packages/ice/src/stun/const.ts` はこれを `export *` で再輸出し、ice / ice-server で共用している |
| `packages/ice/src/stun/transaction.ts:144-147` | `triesMax = 1 + retransmissions`、`timeoutDelay = responseTimeout ?? RETRY_RTO` |
| `packages/ice/src/stun/transaction.ts:317-335` (`retry`) | 1 回送るたびに `timeoutDelay` 待ち、待ち時間を `*= 2`。待ち時間の上限（RFC 8489 の Rm 相当）はない |
| `packages/ice/src/ice.ts:3449-3471` (`checkRequestOptions`) | UDP は `{ retransmissions: 4 }` で `responseTimeout` を指定しない。TCP は `{ retransmissions: 0, responseTimeout: TCP_CHECK_RESPONSE_TIMEOUT_MS (3000) }` |
| `packages/ice/src/provisional.ts:454`, `:601` | provisional（pranswer ICE restart）の checklist も `tcp ? 0 : 4` を**別に**ハードコードしている。`responseTimeout` は指定していない |

このため UDP の check は、初回を含めて 5 回送信し、50 + 100 + 200 + 400 + 800 = **1550 ms** でタイムアウトする。送信時刻は t = 0 / 50 / 150 / 350 / 750 ms で、**送信はすべて最初の 750 ms に集中**している。

`checkRequestOptions` を使う経路は次の 3 つ。

- `checkStart`（通常 check、triggered check、487 / 401 の retry）: `ice.ts:3215`
- regular nomination の指名 check: `ice.ts:3346`
- `sendNomination`（selection 置換 / renomination）: `ice.ts:3673`

### 1.3 RFC との差

- **RFC 8445 §14.3**: connectivity check の RTO は設定可能であるべきで（SHOULD）、既定値は `RTO = MAX(500ms, Ta * N * (Num-Waiting + Num-In-Progress))`。<https://www.rfc-editor.org/rfc/rfc8445.html#section-14.3>
  - werift の初回 RTO 50 ms は、下限 500 ms の 1/10。
  - 実装前に §14.3 本文で `N` の定義を確認すること。werift の `Connection` は 1 つの checklist を持つ。
- **Ta（ペーシング）と RTO は別物**。
  - RFC 8445 §14.2 の Ta 既定は 50 ms。
  - werift のペーシングは 20 ms。`ice.ts:2108` の scheduling ループにある `timers.setTimeout(20)` と、`failover.ts:83` の `PACING_MS = 20` がそれ。
  - 元チケットの「Ta の既定 50ms」は RFC の既定値のことで、werift の実値は 20 ms。
- RFC 8489 の既定（Rc = 7、Rm = 16、RTO 500 ms）にそのまま従うと、1 つのトランザクションが約 39.5 秒続き、pair の失敗判定としては長すぎる。上限（cap）と総期限を別に決める必要がある。

### 1.4 最新 develop で失敗が残るか（仮説、未再現）

最新 develop は `failureGraceSeconds()`（= `incomingCheckTimeout`、既定 30 秒、`ice.ts:2242`）と `checkListFailedForGood()`（`ice.ts:3752`）を持つ。

- すべての pair が FAILED になっても、`connect()` は開始から 30 秒まで相手からの遅れた check を待つ。
- 相手の check が届けば、FAILED の pair でも §7.2.1.4 の triggered check（`ice.ts:3876-3886`）で復帰できる。

そのため、**片側だけが早く始めた場合**は develop で復帰できる可能性が高い。先に始めた側の check は相手の NAT に落とされるが、後から始めた側の check は先行側の NAT の穴を通り、triggered check になる。

それでも 1.55 秒の短さが問題になりうる場面は次の 3 つ。

1. **双方の pair が全滅したデッドロック**: 両側とも全 pair が FAILED になると、どちらも新しい check を送らない。triggered check の起点がなくなり、grace（30 秒）の満了で `failed` になる。
   - 起こりうる条件: 双方の初期損失バースト、双方の NAT 開通タイミングのずれ、trickle の遅れで片側の pair が後から作られる場合など。
2. **高 RTT・初期パケットロス**: 送信が最初の 750 ms に固まっているので、約 0.8 秒の損失バーストや、RTT が 1.55 秒に近い経路では成功可能な pair でも落ちる。
3. **`incomingCheckTimeout` を短く（0 など）設定した利用者**: 1.55 秒が、そのまま接続失敗までの時間になる。

Ekko Studio が使っている werift のバージョンは未確認。grace 導入前の版での事象かもしれないので、**最初に develop 上で再現テストを書き、どの条件が実際に失敗するかを確定させる**（§3.1）。

---

## 2. 実装すべき変更

### 2.1 再現テストを先に書く（必須）

NAT のアドレス依存フィルタを模すテストユーティリティを追加する。「自分がまだ送信していない宛先からの受信を落とす」もの。

- 既存の `dropIncomingChecks` / `arrangeLateCheckingPeer`（`tests/utils.ts:5373` 以降）は、片側の受信を `release()` まで落とすだけ。これを拡張するか、`filterUntilSent` のような共有ユーティリティを足す。
- このユーティリティを使い、§4.1 のシナリオで develop の挙動（成功 / 失敗、所要時間、`retransmissionsSent`）を記録する。

### 2.2 UDP connectivity check の再送ポリシーを 1 か所にまとめる

`checkRequestOptions`（`ice.ts`）と `provisional.ts` の 2 か所にある `tcp ? 0 : 4` を、1 つの純関数ポリシーにまとめる。provisional からは host interface 経由で呼ぶ。

- 例: `connectivityCheckTransactionOptions({ transport, pairRtt, load, config })` が `{ retransmissions, responseTimeout, maxResponseTimeout }` を返す。
- 入力は次のとおり。
  - トランスポート（udp / tcp）
  - pair の RTT（`pair.rtt`。過去に成功した pair への triggered check や nomination では既知）
  - checklist の負荷（Waiting + In-Progress の数）
  - 設定値
- TCP は現状維持: `retransmissions: 0`、`TCP_CHECK_RESPONSE_TIMEOUT_MS = 3000`。

### 2.3 Transaction に RTO 上限を追加する

`TransactionRequestOptions`（`src/types/model.ts`）に、倍々で伸びる待ち時間の上限（RFC 8489 の Rm に相当）を表す任意フィールドを追加する。

- 例: `maxResponseTimeout`。
- `transaction.ts` の `retry` を `timeoutDelay = min(timeoutDelay * 2, max)` にする。
- 未指定なら現状と同じ挙動にする（後方互換）。gathering、TURN、consent など既存の呼び出し元には影響させない。

### 2.4 既定値（推奨案。§4.1 の計測で確定する）

| 項目 | 現状 | 推奨案 |
| --- | --- | --- |
| 初回 RTO | 50 ms | `max(500 ms, Ta × (Waiting + In-Progress))`。Ta は werift の実ペーシング 20 ms。RTT 既知の pair は RTT ベースにする余地あり（例: 下限付きの `2 × RTT`）。RTT ベースの下限は計測で決める |
| RTO 上限 | なし（倍々） | 2000 ms 程度 |
| 再送回数 | 4（計 5 送信） | 4（計 5 送信）を維持 |
| 1 トランザクションの寿命 | 1550 ms | 約 7.5 s（500 + 1000 + 2000 + 2000 + 2000） |
| 送信時刻 | 0 / 0.05 / 0.15 / 0.35 / 0.75 s | 0 / 0.5 / 1.5 / 3.5 / 5.5 s |

この案を推す理由:

- 送信を約 5.5 秒に分散させるので、answer の遅延や NAT 開通待ちを吸収できる。
- 総期限は libwebrtc の接続書き込み失敗判定（約 5 秒・5 回）と同程度に収まる。数値は実装時に libwebrtc のソースで確認する。
- pair あたりのパケットレートは現状より下がるので、帯域負荷は増えない。

### 2.5 設定できるようにするか

RFC は「RTO は設定可能であるべき」としている。次の方針で決める。

- **既定値を変えることを最優先**とする。Ekko の回避策を不要にするのは既定値の変更。
- 公開 API に足す場合:
  - `IceOptions` に任意項目（例: `connectivityCheckRto?: { initialMs?: number; maxMs?: number; retransmissions?: number }`）を追加する。
  - `packages/webrtc` の `RTCConfiguration` → `secureTransportManager.ts:237-262` の `RTCIceGatherer` への受け渡しも追加する。
  - JSDoc、README、`changelog.md` を更新し、`npm run doc` / `npm run doc:check` で docs を揃える。
- 公開しない場合も、テストで短い値を注入する口が必要。`@internal` のオプションとし、AGENTS.md に従い module scope の書き換え可能な状態は使わない。

### 2.6 寿命に依存している値を揃える

- `ice.ts:114` の `stunTransactionLifetimeMs()` は、SPED の Binding Response replay cache の保持期間（`ice.ts:1922`）を決めている。
  - 現在は `RETRY_RTO * (2 ** (1 + RETRY_MAX) - 1)` = 6350 ms。
  - 新しい check の寿命（約 7.5 s）がこれを超えると、cache が切れた後に届いた再送がもう一度処理される。
  - **connectivity check ポリシーから寿命を求める**形に直すこと。
- `RETRY_RTO` / `RETRY_MAX` そのものは**変えない**。gathering の STUN server 問い合わせ（`iceBase.ts:927`、`utils.ts:22`）、TURN、ice-server が共用しているため。

### 2.7 ライフサイクルと旧タイマー

寿命が約 5 倍に延びるので、次の経路で旧トランザクションが確実に止まることを確認し、テストで固定する。

- **close**: `remoteChecks.signal` の abort → `Transaction.cancel()` / `clearWait()`。
- **ICE restart**: `remoteChecks` を張り替えたうえで `isStaleConnectivityCheck` と `stopIfStale` が効くこと。
- **provisional generation の終了 / 置換**: `generation.checks.signal`。
- **checklist の完了時の cancel**: `check.handle?.resolve?.()` → `checkCancelled`（`ice.ts:3432` 付近）。
- **487 / 401 の retry**: `retryCheck` は `onCancel` に連動する。

### 2.8 変えないもの

- **consent**（`consent.ts`。`retransmissions: 0`、RTT ベースの期限、`CONSENT_TIMEOUT` 30 s）。#867 / #880。
- **failover の backup check**（`ice.ts:4334-4345`。`retransmissions: 0`、`BACKUP_UNKNOWN_RTT_RESPONSE_TIMEOUT` / `consentResponseTimeoutMs`）。
- **gathering**（`stunGatherTimeout`）と **TURN の allocation / refresh**。
- **`incomingCheckTimeout`**（grace）の意味と既定値（30 s）。
- **TCP の check**（再送なし、3 s）。

### 2.9 ドキュメントと changelog

- `changelog.md`: 既定の再送スケジュールが変わったこと、到達不能な pair の失敗判定が約 1.55 s から約 7.5 s に延びること、`incomingCheckTimeout: 0` の利用者への影響を書く。
- 回避策（end-of-candidates の削除、`checkStart` の直接呼び出し）が不要になることを、該当する README か changelog に書く。
- リリース番号はルートの AGENTS.md の方針に従い、patch を想定する。

---

## 3. 技術的な実装アプローチ（調査結果）

### 3.1 進め方

1. **再現（develop、変更なし）**: §2.1 のユーティリティで、§4.1 の各シナリオを develop 上で実行し、失敗する条件を確定させる。比較は `git worktree add --detach <tmp> develop` で行う（AGENTS.md の Do 7）。
2. **Transaction**: `maxResponseTimeout` を追加し、単体テストで送信時刻列を検証する。`tests/sped/transaction-bytes.test.ts` と同じ層。
3. **ポリシー関数**: 純関数として実装し、table テストまたは PBT で次を検証する。
   - 送信時刻の単調性
   - 総寿命の上限
   - TCP は常に 1 送信
   - 負荷に応じて初回 RTO が単調に増える
4. **呼び出し元を置き換える**: `checkRequestOptions` と `provisional.ts` の 2 か所を置き換え、`stunTransactionLifetimeMs` もポリシーから求める。
5. **設定口**: 公開するなら IceOptions → webrtc への受け渡し → docs。公開しないなら `@internal` のテストシームだけ。
6. **既存テストの調整**: 1.55 s を前提に「全 pair FAILED」を待つテスト（`check-list-before-candidates-end.test.ts`、`checkListGrace` PBT、`arrangeLateCheckingPeer` を使うテストなど）は、短い RTO を注入するか待ち時間を見直す。テストを緩めて失敗を隠さないこと。

### 3.2 負荷の考慮

- `Ta × (Waiting + In-Progress)` は、checkStart の時点で checklist（`this.checkList`）の状態から数える。provisional の checklist は provisional 側の数で数える。
- pair が多い環境では初回 RTO が 500 ms を超えて伸びる。たとえば multi-NIC × IPv4/IPv6 × TCP で 40 pair なら 800 ms。上限 2000 ms との関係（初回 RTO が上限を超える場合の扱い）を決めておく。

### 3.3 影響範囲の見積もり

- **接続全体の失敗時間**: 通常の check で全 pair が FAILED になった場合は、grace（既定 30 s、`connect()` 開始から数える）を待つので、既定設定ではほとんど変わらない。指名の失敗は grace を待たないため、この見積もりの対象外（追加要件 §2 を参照）。
  - grace を過ぎてから追加された pair（trickle）や `incomingCheckTimeout` を小さくした構成では、最大で約 6 s 延びる。
- **regular nomination**: `nominationDelayMs` は「静かになってから」の時間で、`PREFERRED_PAIR_WAIT_MS = 3000` は待ちの上限。高優先度の死んだ pair が In-Progress のまま長く残るので、指名の遅れ方を確認する。
  - 確認結果: 応答のない指名は同じ pair に最大 3 トランザクション繰り返すので、失敗判定は約 4.65 s から約 22.5 s に延びる。仕様として受け入れる（追加要件 §2）。
- **semi-aggressive の selection 置換**: 選択後も高優先度 pair の check が続く。寿命が延びると、置換の判定や failover の backup 判定（`failover.refresh()`）が届くまでの時間が延びる。
- **stats**: `RTCIceCandidatePairStats.retransmissionsSent`（`pair.retransmissionsSent`）の値の分布が変わる。数え方そのものは変えない。
- **relay pair**: 相手向けの STUN over TURN は `retransmissions` / `responseTimeout` に従う（`turn/protocol.ts:195`）。そのため relay の UDP pair にも新しいスケジュールが適用される。TURN が TCP/TLS 接続の場合の二重再送が許容範囲かを確認する。

### 3.4 参考実装（実装時に一次ソースで数値を確認すること）

- **libwebrtc**: pair（Connection）ごとに独立した ping を送る。未書き込み状態が約 5 s 続き、約 5 回失敗すると失敗扱いになる（`CONNECTION_WRITE_CONNECT_TIMEOUT` / `CONNECTION_WRITE_CONNECT_FAILURES`）。
- **pion/ice**: `maxBindingRequests` と `checkInterval` で pair の失敗を判定する。

---

## 4. 制約・注意点

### 4.1 回帰テストのシナリオ

各シナリオで「成功可能な UDP 経路で pair が過早に失敗しない」ことと「失敗する経路は有限時間で終わる」ことを確認する。

| # | シナリオ | 期待 |
| --- | --- | --- |
| S1 | answer の遅延 D ∈ {0.5, 1.6, 3, 5} s。answerer が先に check を始め、offerer 側の NAT フィルタは offerer が送るまで閉じている | 相手の check が届いた時点で triggered check を送り、次の再送を待たず数 RTT で接続する（2026-12-22 の追加要件で変更）。寿命を超えても grace 内で接続する |
| S2 | 双方の NAT フィルタと、双方の開始時刻のずれ（両側とも全 pair が FAILED になる develop での再現条件を §2.1 で特定する） | 新しい既定では成功する。develop では失敗することを記録する |
| S3 | 高 RTT（1.0 / 1.5 / 2.5 s）の UDP 経路 | 寿命内の RTT で成功する |
| S4 | 初期損失バースト（0.8 / 2 / 4 s）と、seed つきのランダム損失 | 寿命内のバーストで成功する。PBT は `packages/pbt` の `seededRandom` / `propertySeeds` を使う |
| S5 | 双方が end-of-candidates 済みで、すべての経路が到達不能 | 寿命（約 7.5 s）+ grace の範囲内で、有限時間で `failed` になる |
| S6 | 全 pair が FAILED になった後に、認証済みの triggered check が遅れて届く | 復帰する（`checkListGrace` の既存 PBT を維持する） |
| S7 | 再送待ちの途中で close / ICE restart / provisional の置換 / checklist の完了が起きる | 旧トランザクションのタイマーと送信が止まり、新世代へ誤って適用されない |
| S8 | TCP pair / relay pair / consent / failover backup | 退行がない。TCP は 1 送信 3 s、consent と backup の期限は変わらない |

### 4.2 ルールと互換性

- AGENTS.md に従い、module scope の可変状態は使わない。設定は `Connection` の options とインスタンスに持たせる。
- monkey-patch はしない。テストシームは options で注入する。
- テストは Arrange / Act / Assert で書き、各ステップに日本語のコメントを付ける。共有 Arrange は `tests/utils.ts` に置く。
- 新しいテストは実時間に依存して遅くならないようにする。RTO を短く注入するか fake timers を使う。ただし既定値のスケジュールそのものを検証するテストは、少なくとも 1 本実時間で書く。
- 公開 API を変える場合は、`npm run doc:check` と `npm run test:types --workspace import-test` を通す。
- `RETRY_RTO` / `RETRY_MAX` を変えると、ice-server と gathering に波及するので変えない。
- このホストで HEAD でも落ちる既知のテストがある（tcp の active-only の件数、setConfiguration 系、modern_sdp）。結果を比べるときは develop の worktree をベースラインにする。

### 4.3 対象外（別件）

- #945（gathering の completed 誤通知）
- #878 / #946（非ブロッキング gathering）
- #867 / #880（consent）

---

## 5. 完了条件

- [ ] §2.1 の NAT フィルタを模すユーティリティと再現テストがあり、develop で失敗する条件（または失敗しないこと）が記録されている。
- [ ] UDP connectivity check の初回 RTO が RFC 8445 §14.3 の下限（500 ms）と負荷の項を満たす。RTO 上限と総寿命が決まっていて、`ice.ts` と `provisional.ts` が同じポリシー関数を使っている。
- [ ] `TransactionRequestOptions` の RTO 上限は任意で、未指定の既存呼び出し元（gathering、TURN、consent、failover）の挙動は変わらない。
- [ ] SPED の replay cache の保持期間が、新しい check の寿命以上である。
- [ ] TCP check（再送なし、3 s）、consent、failover backup、`incomingCheckTimeout` の挙動が変わっていない（既存テストが通る）。
- [ ] §4.1 の S1〜S8 が自動テスト（PBT を含む）で固定され、`packages/ice/tests/pbt/suites.ts` に登録されている。
- [ ] close / ICE restart / provisional の置換 / checklist の完了の後に、旧トランザクションの送信とタイマーが残らないことをテストで確認している。
- [ ] end-of-candidates の削除や `checkStart` の直接呼び出しをせずに、Ekko の遅延 answer のシナリオ（S1 / S2）が接続する。
- [ ] 設定できるようにした場合は、IceOptions → webrtc `RTCConfiguration` への受け渡し、JSDoc / README、`npm run doc` が更新され、`npm run doc:check` と `npm run test:types --workspace import-test` が通る。
- [ ] `changelog.md` に既定スケジュールの変更と、失敗判定時間のトレードオフが書かれている。
- [ ] 追加要件（2026-12-22、本書末尾）の完了条件を満たす。
- [x] 検証: `cd packages/ice && npm test` と `npm run type`、`npm run pbt:deep --workspace packages/ice`、`npm run test:small`。webrtc 側も変更した場合は `npm run e2e` で Chrome / Firefox の interop に退行がないこと。

---

# 追加要件（2026-12-22）: 再送待ちの積み重なりを仕様として明記し、テストで固定する

レビュー（2026-12-20）で、1 トランザクションの寿命を 1.55 s から 7.5 s に延ばした影響が、それを繰り返す上位処理（指名の再試行など）で積み重なり、その時間がどこにも書かれていないと指摘された。

## 1. 方針

- 通常の check と指名は**同じ再送ポリシーを使い続ける**。指名専用の短い期限は設けない。
  - 過去に成功した pair でも、次の応答が早く届くとは限らない。
  - 応答が失われても、相手はその経路を選択済みの可能性がある。別の pair に移ると両端の選択が食い違うので、同じ pair に再試行する。
- 代わりに、延びた待ち時間を仕様として文書に書き、テストで固定する。
- 再送の既定値、指名の回数（`NOMINATION_ATTEMPTS = 3`）、grace、consent、backup probe の期限は変えない（この追加要件の範囲。相手の check を受けたときの動作は、次の追加要件で変更する）。

## 2. 待ち時間の仕様

低負荷・低 RTT で既定設定のときの値。負荷、RTT、`connectivityCheckRto` によって変わる。

| 処理 | 待ち時間の構成 | develop | 変更後 | grace（既定 30 s）との関係 |
| --- | --- | ---: | ---: | --- |
| 通常の check（到達不能な 1 pair） | 1 トランザクション | 1.55 s | 7.5 s | 全 pair が失敗しても、`connect()` 開始から 30 s までは相手の check を待つ。`incomingCheckTimeout: 0` なら待たない |
| regular nomination の応答が全損 | 3 トランザクション | 4.65 s（実測 4,673 ms） | 22.5 s（実測 22,535 ms） | 待たずに `connect()` が reject する |
| 最初の指名トランザクションだけ全損 | 1 トランザクション後に再指名 | 1.55 s（実測 1,554 ms） | 7.5 s（実測 7,511 ms） | 再指名で接続する |
| 受理済み provisional 経路の再 check が失敗 | 1 トランザクション。相手の check が届き続ける間は triggered check の分だけ延び、最大 2 倍 | 1.55 s（実測 1,618 ms） | 7.5 s（実測 7,570 ms）。相手の check が届く場合は最大 15 s（その 2 の変更後の実測 12.5 s） | 待たずに `connect()` が reject する |
| 役割変更後の選択の確認（`confirmSelection`） | 最大 3 トランザクション | 4.65 s | 22.5 s | バックグラウンド処理で、`connect()` の成否に影響しない |
| 復旧した代替経路の再発見 | 1 トランザクション + 再試行間隔（最長 16 s） | 17.55 s | 23.5 s | backup probe 自体の期限は変わらない |

- 実測は 2026-12-20 のレビューによる develop（merge-base `5112324e2`）と `1dcae22f7` の比較。実測のない値は計算値。
- 22.5 s は最初の指名から数える。それ以前の check と `nominationDelayMs` は含まない。
- 詳細は `docs/design/connectivity-check-rto.md` の「From one UDP transaction to connection failure」。

## 3. テストの要件

- `tests/ice/nomination.test.ts`: 実ソケットと既定設定で、上の表の指名 2 件と provisional 1 件の経過時間を検証する。全損のケースでは、指名が 3 トランザクションちょうどであることも確認する。
- `tests/pbt/nominationTimeout/`: RTO の設定を seed で変えても、指名の応答が全損したときに 3 トランザクション・有限時間で失敗することを検証する。`suites.ts` に登録する（2026-12-22 その 3 で仮想時計に変更。既定 50 seed、deep 2,000 seed）。
- 実行環境に左右されていた既存テストは、検証を緩めずに直す。
  - `checkListGrace`（S6）: 複数 NIC の環境では、通知したアドレスと実際の送信元が異なり、別の pair ができていた。通信をループバックに固定し、**元の pair が復帰したこと**を検証に加える。
  - S4 の develop 基準: 最後の送信と損失終了の差が 5 ms しかないので、仮想時計で検証する。
  - S2 の develop 基準と変更後: 両方を同じ比率（0.5 倍）に広げ、条件を揃えたまま比較する。
  - 既定 STUN のエラー通知: 外部の応答と 1 ms のタイマーを競わせず、名前解決の失敗で再現する。

## 4. ドキュメントの要件

- 設計文書、`changelog.md`、ice と webrtc の README、`IceOptions.nomination` と `PeerConfig.iceNomination` の JSDoc、生成ドキュメントに、指名失敗までの約 22.5 s とその条件を書く。
- 「failover は変わらない」とは書かず、「backup probe の期限は変わらないが、代替経路の再発見は約 6 s 遅れうる」と区別する。

## 5. 過去の指摘の整理

| 指摘 | 状況 |
| --- | --- |
| NAT 環境での再現と develop との比較記録がない | 解消済み（設計文書の実測表、S1〜S5 のテスト） |
| 負荷項が人工的な上限で切られる | 解消済み（pair 数の上限を廃止し、タイマーの安全上限だけを残した） |
| 再送回数の極端な値で寿命計算が終わらない | 解消済み（整数 0〜8 に制限） |
| replay cache の期限が受信側の設定に依存する | 解消済み（設定に依存しない固定値） |
| 指名と代替経路の再発見に延びが積み重なることが未記載 | この追加要件で対応 |
| replay cache の TTL が約 224 日と長い | 対象外。保持は LRU 32 件で制限される。短くすると相手側の再送設定との整合を崩しうる |
| `connectivityCheck.ts` の内部定数まで公開 export されている | 対象外（別件で整理する） |
| `iceConnectivityCheckRto` にオブジェクト以外を渡しても拒否しない | 対象外（軽微） |

## 6. 完了条件

- [x] §2 の待ち時間が、処理ごとに区別して設計文書、changelog、README、JSDoc に書かれている。
- [x] 指名の応答が全損したとき、既定設定で約 22.5 s、3 トランザクションで失敗することを、実ソケットのテストで固定している。
- [x] 設定を変えても 3 トランザクション・有限時間で失敗することを `nominationTimeout` PBT で固定し、`suites.ts` に登録している。
- [x] S2 の develop との比較と、S6 の元の pair への復帰が、テストで維持されている。
- [x] 本番の再送設定、指名回数、grace、consent、backup probe の挙動を変えていない。
- [ ] 確認レビューで承認されている（`reviewStatus=approved`）。

## 7. 検証記録

2026-12-20、一時リビジョン `22723fdb7`。その後のコミット `08b66cb41` との差は、Firefox の実行記録の追加だけ。

| 検証 | 結果 |
| --- | --- |
| ice の `npm test` | 3,565 件成功、13 件スキップ |
| ice の `pbt:deep` | 失敗 0 件（`nominationTimeout` 32 seed、`checkListGrace` 300 seed を含む） |
| `npm run type`、`npm run test:small`、`npm run doc:check`、`npm run test:types --workspace import-test` | 成功 |
| Chrome E2E | 90 件 + DTLS 43 件成功 |
| Firefox E2E | 81 件成功、9 件スキップ（`e2e/firefox-runs/20261220T070329Z-22723fdb7.json`） |

2026-12-22 に `PeerConfig` の JSDoc と生成ドキュメントだけを追加で変更した。変更後に `npm run type` と、ice の関連テスト 7 ファイル（150 件、`--retry=0`）が成功した。

---

# 追加要件（2026-12-22 その 2）: 相手の check を受けたら In-Progress の pair をすぐに check する

レビューで、再送間隔を延ばした副作用が 3 つ見つかった。先に始めた側の pair が In-Progress の間は、相手の check が届いても次の再送まで何も送らないことが原因である。

- 遅延 answer + NAT で、接続完了が develop より最大約 1.9 s 遅い。
- 相手が最後の送信（5.5 s）から失敗判定（7.5 s）までに始めると、controlling 側だけが失敗する。
- 再送の待ち時間が `pair.rtt` に記録される。

## 1. 仕様

- **triggered check**（RFC 8445 §7.3.1.4）: In-Progress の UDP pair で相手の認証済み check を受けたら、進行中のトランザクションの再送を止め、新しいトランザクションをすぐに始める。通常と provisional の checklist で同じ実装（`src/pairCheck.ts`）を使う。
  - 止めたトランザクションへの応答も、元の期限まで受け付ける。RTT が RTO より長い経路で、双方がやり直し続けるのを防ぐ。
  - 同じ要求の再送ではなく新しいトランザクションにする。応答がどの送信に対するものかが分かり、RTT を正しく測れる。
  - 送信間隔は 20 ms から倍々に空ける。最初のトランザクションの寿命を過ぎたら、新しく始めない。相手の check だけが届いて応答が来ない pair は、寿命の 2 倍（既定 15 s）以内に失敗する。
  - TCP は対象外（1 送信・3 s のまま）。
- **RTT**: 再送したトランザクションからは RTT を記録しない（Karn の方法）。
- **failover と指名の競合**: 選択中の経路が切れたとき、進行中の指名の pair が書き込み不能で、別の backup が書き込み可能なら、指名を中断して切り替える。
- 再送の既定値、寿命、指名の回数、grace、consent と backup probe の期限は変えない。

## 2. 実測（`RTCPeerConnection` 2 つ、offerer 側に NAT フィルタ）

offerer が answer を適用してから DataChannel が開くまでの時間（3 回の中央値）。

| answer の適用時刻 | develop `b9c4b6271` | 修正前 `8745f086d` | 修正後 |
| ---: | ---: | ---: | ---: |
| 100 ms | 68 ms | 412 ms | 39 ms |
| 250 ms | 112 ms | 261 ms | 28 ms |
| 600 ms | 158 ms | 915 ms | 29 ms |
| 1,000 ms | 2,510 ms | 515 ms | 29 ms |
| 1,600 ms | 29 ms | 1,929 ms | 28 ms |
| 2,000 ms | 38 ms | 1,527 ms | 29 ms |
| 3,000 ms | 29 ms | 528 ms | 31 ms |
| 3,600 ms | 28 ms | 1,910 ms | 31 ms |
| 6,000 ms | 33 ms | 2,515 ms | 32 ms |
| 7,000 ms | 28 ms | 2,511 ms | 28 ms |

## 3. 完了条件

- [x] 相手の開始時刻が寿命内のどこでも、両側が 6 × 片道遅延 + 20 ms 以内に pair を選択する（`tests/ice/triggered-check.test.ts`、既定値のまま仮想時計で検証）。
- [x] 開始のずれ、NAT、ロール、RTT、RTO、指名方式、通常 / provisional、直後の損失を seed で引く PBT（`tests/pbt/triggeredCheck/`）で、接続までの時間、両側の結果の一致、RTT の上限を検証し、`suites.ts` に登録している。
- [x] close / ICE restart / pranswer の置換の後に、やり直した check、止めた check、待機中のトリガーが残らない。
- [x] 応答のない指名の途中で選択中の経路が切れる条件を、`failover.test.ts` と `failoverMatrix` PBT に加えている。
- [x] `holePunching` PBT（実ソケット・実時間）は、パッケージの retry 設定に従う。
- [x] 設計文書、`changelog.md`、README に、変更後の S1 の所要時間と新しい動作を書いている。
- [ ] 確認レビューで承認されている（`reviewStatus=approved`）。

## 4. 検証記録（2026-12-22）

作業ツリーは `8745f086d` + この追加要件の変更。

| 検証 | 結果 |
| --- | --- |
| ice の `pbt:deep`（全 16 スイート） | 失敗 0 件（`triggeredCheck` と `failoverMatrix` は各 2,000 seed） |
| `npm run type`、`sans-io:check`、`test:sans-io` | 成功 |
| webrtc / dtls / common / ice-server / rtp / sctp / pbt の `npm test` | 成功。webrtc は 6,646 件成功（初回に失敗したソースコメントのテスト参照 1 件は、修正後に再実行して成功） |
| ice の `npm test` | 3,835 件成功、15 件スキップ |
| `test:types --workspace import-test`、ドキュメント再生成の差分 | `test:types` は成功。ドキュメントは最終ソースから再生成済み |
| Chrome E2E | 通常スイート 90 件成功。DTLS スイートはキューのジョブが途中で cancelled になり未完了（2 回とも） |
| Firefox E2E | ジョブが途中で cancelled になり未完了（2 回とも）。中断までは 18〜19 件成功、失敗 0 件 |

---

# 追加要件（2026-12-22 その 3）: ice の `npm test` を確定させ、見つかった 2 件を直す

レビューの指摘は「ice の `npm test` の結果が得られていない」こと。実行したところ、実際に失敗する問題が 2 件見つかった。

## 1. TURN を使う ICE restart で無限ループになる（製品の不具合）

- **症状**: `tests/ice/turn-restart.test.ts` のワーカーがメモリを使い切って落ちる。高負荷時の再現は、修正前のこの branch で 16 回中 11 回、develop で 16 回中 0 回。
- **原因**: restart の直後に、相手の `USE-CANDIDATE` 付き check が旧 TURN allocation へ届いて `earlyChecks` に残る。再収集で旧 allocation が閉じた後、`connect()` がそのソケットで check を始める。check は「中断」として即座に終わり、`checkCancelled` が待たずにやり直し続ける。
- **develop との関係**: ループ自体は develop にもある（追加した 4 テストは develop でも失敗する）。triggered check で飛行中の `USE-CANDIDATE` が増え、踏みやすくなった。
- **仕様**:
  - `connect()` は、今の世代が使っていないソケットの early check を再生しない。今の相手世代からのものなら、アドレスだけを学ぶ（`carriedChecks` と同じ規則）。
  - check のソケットだけが閉じた場合は「中断」ではなく失敗にする。ICE-lite 向けの指名も同じ。

## 2. `nominationTimeout` PBT が負荷で失敗する（テストの不具合）

- 実ソケット・実時間で RTO 30〜50 ms、再送 0 回の設定を引いていた。応答が遅れると指名の前に check が失敗し、30 秒の grace に入って打ち切られる。既定の seed（2、4）も該当する。
- 仮想時計に移し、RTO の範囲、RTT、ロールを広げた。既定値の実ソケットでの確認は `tests/ice/nomination.test.ts` に残る。

## 3. 完了条件

- [x] 旧 allocation に届いた指名付き check（前の世代 / 今の世代）があっても、restart 後に新しい allocation で接続する。
- [x] ソケットが閉じた check と ICE-lite 向けの指名が、1 回で失敗して終わる。
- [x] 上の 4 テストは修正前のコードで失敗する。`turn-restart.test.ts` は高負荷で 24 回連続成功。
- [x] `nominationTimeout` は 2,000 seed で失敗 0 件。指名回数を変える変異と、`connect()` を終わらせない変異を検出する。
- [ ] 確認レビューで承認されている（`reviewStatus=approved`）。

## 4. 検証記録（2026-12-22）

作業ツリーは `42309ec52` + この追加要件の変更。特記のないものは `ticket queue-command` で実行し、終了コード 0。

| 検証 | 結果 |
| --- | --- |
| ice の `npm test` | 2 回とも 3,886 件成功、15 件スキップ、失敗 0 件 |
| ice の `pbt:deep`（全 16 スイート） | 失敗 0 件。`ipAddress` の 4 シャードが初回だけ終了コード 1 になり、単独の再実行では成功した。原因は未特定で、単独スイートの再実行 1 回目でも 1 シャードで起き、その後の 5 回では起きていない |
| webrtc の `npm test` | 6,647 件成功 |
| common / dtls / sctp / rtp / ice-server / pbt の `npm test`、`npm run type`、`sans-io:check`、`test:sans-io` | 成功 |
| `npm run doc` | 生成ドキュメントに差分なし |
| `test:types --workspace import-test` | 成功 |
| Chrome E2E | 90 件 + DTLS 43 件成功 |
| Firefox E2E | 81 件成功、9 件スキップ（`e2e/firefox-runs/20261222T051154Z-42309ec52-dirty.json`）。初回は並行実行した vitest とのキャッシュ削除の競合で起動できず、単独で再実行した |

---

# 追加要件（2026-12-24）: UDP の connectivity check を固定間隔の送信にする

libwebrtc や pion と同じように、UDP の check を固定間隔で送る。倍々の再送では、損失の直後に次の送信まで最大 2 s 空き、最後の 2 s は何も送らなかった。

## 1. 仕様

| 項目 | 変更前（この branch） | 変更後 |
| --- | --- | --- |
| 1 pair の送信 | 0 / 0.5 / 1.5 / 3.5 / 5.5 s の 5 回 | 200 ms ごと（7.5 s で 38 回） |
| 間隔の下限 | 500 ms、20 ms × 確認中の pair 数 | 200 ms、20 ms × 確認中の pair 数（送信のたびに数え直す） |
| 失敗判定 | 7.5 s（pair 数や RTT で延びる） | 7.5 s（pair 数や RTT で変わらない） |
| 2 回目以降の送信 | 同じトランザクションの再送 | 毎回新しいトランザクション。先に送った要求への応答も期限まで受け付ける |
| RTT | 再送すると記録しない | 常に正確に測れる |
| 設定 | `connectivityCheckRto`（`initialMs` / `maxMs` / `retransmissions`） | `connectivityCheckTiming`（`intervalMs` / `timeoutMs`、各 60 s まで）。`PeerConfig` は `iceConnectivityCheckTiming` |

- 200 ms は pion/ice の既定と同じ。libwebrtc は channel 全体で 48 ms に 1 回。
- **RFC 8445 §14.3 の「RTO は 500 ms 以上」には意図して従わない。** ネットワークを守るための「checklist 全体の送信頻度の上限」は、pair 数に応じて間隔を延ばすことで守る。
- 指名（USE-CANDIDATE の別送、ICE-lite 向けを含む）は 1 トランザクションのまま、同じ要求を 200 ms ごとに送り直す。3 トランザクションで諦める規則は変えない。
- 相手の check を受けたときの即時送信（triggered check）は残す。間隔は 20 ms から倍々で、200 ms が上限。応答が来ない pair は 15 s 以内に失敗する。
- SPED の replay cache の保持は 90 s（設定できる最長の期限 60 s + 余裕 30 s）。約 224 日だった TTL は不要になった。
- 内部向けの定数と関数の公開をやめ、公開するのは `ConnectivityCheckTimingOptions` 型だけにした。
- TCP の check、consent、backup probe、gathering、TURN は変えない。
- 置き換えたオプションはどれも未リリースなので、互換性の問題はない。

## 2. 効果（既定値、仮想時計、変更前は `5df18d470`）

| 条件 | 変更前 | 変更後 |
| --- | ---: | ---: |
| 初期損失 1.6 s、RTT 20 ms: 損失が終わってから接続まで | 1,920 ms | 20 ms |
| 初期損失 5.6 s / 7 s | 失敗 | 20 ms |
| ランダム損失 30%、RTT 100 ms: 接続までの p90 / p99 | 2,150 ms / 20 s 以内に接続せず | 650 / 1,790 ms |
| ランダム損失 50%、同上: p50 / p90 | 1,700 ms / 20 s 以内に接続せず | 600 / 1,800 ms |

- 代償は、応答しない pair への送信が 5 回から 38 回に増えること（1 pair あたり毎秒 5 個の小さな datagram）。
- 遅延 answer + NAT（S1、実ソケット）は、answer の適用から 29〜51 ms で DataChannel が開く。S2 は 1.01〜1.03 s で接続する（develop は失敗）。
- 全表は `docs/design/connectivity-check-timing.md`（`connectivity-check-rto.md` から改名）。

## 3. 完了条件

- [x] 通常と provisional の checklist が同じ固定間隔で送り、既定値の送信時刻と失敗時刻をテストで固定している（`tests/ice/connectivity-check-timing.test.ts`）。
- [x] 間隔、期限、pair 数、RTT、損失、中断を seed で引き、送信時刻・結果・RTT をモデルと比べる PBT（`tests/pbt/checkTiming/`）を `suites.ts` に登録している。`checkRto` と `checkRtoCancellation` を置き換えた。
- [x] 間隔より長い RTT でも、最初の要求への応答で接続する。
- [x] 送り直しの check は、その時点の選択に合わせて USE-CANDIDATE を付け外しする（`selection` PBT）。
- [x] close / ICE restart / pranswer の置換 / checklist の完了の後に、送信もタイマーも残らない。
- [x] pair 数の項の削除、期限の延長の削除、USE-CANDIDATE の固定など 5 種類の変異を、テストが検出する。
- [x] 設計文書、`changelog.md`、ice と webrtc の README、JSDoc、生成ドキュメントを更新している。
- [ ] 確認レビューで承認されている（`reviewStatus=approved`）。

develop の送信スケジュールそのもの（50 ms からの倍々）は設定で再現できなくなった。S2 と S4（0.8 s）の「develop では失敗する」ことを確かめるテストは削除し、実測の記録を設計文書に残した。S1、S3、S4（2 / 4 s）は、期限を develop の 1.55 s にした対照テストに置き換えた。

## 4. 検証記録（2026-12-24）

作業ツリーは `5df18d470` + この追加要件の変更。

| 検証 | 結果 |
| --- | --- |
| ice の `npm test` 相当（`vitest run ./tests`） | 最終コードで連続 2 回実行し、どちらも 4,079 件成功、15 件スキップ、失敗 0 件 |
| ice の `pbt:deep`（全 15 スイート） | `checkTiming` 以外は失敗 0 件。`checkTiming` は 5,000 seed 中 3 件失敗し、原因は応答と次の送信が同じミリ秒に重なる場合を扱わないテスト側のモデルだった。修正後、32,000 seed で失敗 0 件 |
| webrtc の `npm test` | 7,432 件成功、218 件スキップ |
| `npm run type`、`sans-io:check`、`test:sans-io`、`test:types --workspace import-test` | 成功 |
| Chrome E2E | 94 件 + DTLS 43 件成功 |
| Firefox E2E | 85 件成功、9 件スキップ（`e2e/firefox-runs/20261224T045604Z-5df18d470-dirty.json`） |

実施していない検証: `sans-io:scriptc`（マーカー付きのファイルは変更していないため対象外）、`npm run wpt`、`examples:e2e`、`doc:check`（未コミットの差分があると失敗するため。代わりに `npm run doc` を 2 回実行し、出力が一致することを確認した）。変更していない common / dtls / sctp / rtp / ice-server のテストも実行していない。

### 検証中に見つけた既存テストの不安定さ

`tests/ice/restart-early-checks.test.ts` の「after the commit the controlled agent selects the path the peer renominated last」が、全体実行で 1 回失敗した。同じ高負荷をかけると、変更前の `5df18d470` でも 72 回中 19 回、変更後は 72 回中 13 回失敗したため、この変更が原因ではない。相手の check が別のソケットにも届いてペアが 3 個になる場合があるのに、テストが「ちょうど 2 個」を待っていた。選択結果は正しかった。両方の経路に成功したペアができるまで待つ条件に直し、同じ負荷で 96 回中失敗 0 回になった。
