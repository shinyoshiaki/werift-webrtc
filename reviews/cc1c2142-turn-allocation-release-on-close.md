---
ide:
  viewer: review-document
  version: 1
  title: "TURN Allocation を close() で削除する（Issue #978）"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "d9eb97e464ebd3af6dbfdd0e8599515fd66991bd"
---
# TURN Allocation を close() で削除する（Issue #978）

## 概要

`close()` は socket を閉じる前に `Refresh(LIFETIME=0)` を送り、サーバー上の TURN Allocation を削除するようになりました。以前はサーバーに Allocation が残り、同じローカルポート（固定の `icePortRange`）からの再接続が 437 (Allocation Mismatch) や無応答になって TCP fallback に落ちていました。代わりに `close()` は TURN サーバーとの 1 往復分長くなり、応答がなければ最大 500 ms 待ちます。

基準の差分はベース `09e274a6d` から `d9eb97e46` までです。

## 全体マップ

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;stroke-width:2;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 230" role="img" aria-label="変更したコンポーネントのつながり">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2489" tabindex="0"><rect x="10" y="20" width="190" height="48" rx="6"/><text x="20" y="40">2章 Connection.close</text><text x="20" y="58">ice.ts:2489</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:1173" tabindex="0"><rect x="10" y="130" width="190" height="48" rx="6"/><text x="20" y="150">3章 ICE restart</text><text x="20" y="168">ice.ts:1173</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:1200" tabindex="0"><rect x="250" y="75" width="190" height="48" rx="6"/><text x="260" y="95">1章 TurnProtocol.close</text><text x="260" y="113">protocol.ts:1200</text></g>
<g class="box"><rect x="490" y="75" width="140" height="48" rx="6"/><text x="500" y="95">TURN サーバー</text><text x="500" y="113">Allocation</text></g>
<path class="same" d="M200 44H230V88H250" marker-end="url(#m0)"/>
<path class="added" d="M200 154H230V110H250" marker-end="url(#m0)"/>
<path class="added" d="M440 99H490" marker-end="url(#m0)"/>
<g transform="translate(10 205)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路・変えた経路</text></g>
</svg>

## 1章 TurnProtocol.close() が Allocation を削除する

結論: `close()` は通常の処理をすぐ止め、削除の request だけを通してから socket を閉じます。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;stroke-width:2;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 300" role="img" aria-label="TurnProtocol.close の Before / After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:1200" tabindex="0"><rect x="10" y="20" width="200" height="48" rx="6"/><text x="20" y="40">① shutdown</text><text x="20" y="58">protocol.ts:1200</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:1225" tabindex="0"><rect x="10" y="110" width="200" height="48" rx="6"/><text x="20" y="130">② releaseAllocation</text><text x="20" y="148">protocol.ts:1225</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:417" tabindex="0"><rect x="280" y="110" width="200" height="48" rx="6"/><text x="290" y="130">③ assertUsable</text><text x="290" y="148">protocol.ts:417</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/turn/protocol.ts:1217" tabindex="0"><rect x="10" y="210" width="200" height="48" rx="6"/><text x="20" y="230">④ transport.close</text><text x="20" y="248">protocol.ts:1217</text></g>
<path class="removed" d="M210 44H250V234H210" marker-end="url(#m1)"/>
<path class="added" d="M110 68V110" marker-end="url(#m1)"/>
<text x="120" y="92">Allocation が残り得る</text>
<path class="added" d="M210 134H280" marker-end="url(#m1)"/>
<text x="218" y="102">削除だけ通す</text>
<path class="added" d="M110 158V210" marker-end="url(#m1)"/>
<text x="120" y="188">応答・失敗・500 ms</text>
<text x="256" y="220">直接閉じる（削除）</text>
<g transform="translate(10 275)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">消えた経路</text><line class="added" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">足した経路</text></g>
</svg>

**① shutdown。** `close()` は最初の Promise を保存し、2 回目以降の呼び出しも同じ完了を待ちます（[packages/ice/src/turn/protocol.ts:1195](review-diff:packages/ice/src/turn/protocol.ts:1195)）。`closed` を立て、実行中の transaction を cancel し、refresh loop を止めるところまでは同期的です。削除するのは、サーバーに Allocation が残り得て、期限内で、transport が開いているときだけです（[packages/ice/src/turn/protocol.ts:1200](review-diff:packages/ice/src/turn/protocol.ts:1200)）。

「残り得る」は `allocationExpiresAt` で持ちます。既存の `allocated` は Refresh の一時的な失敗でも `false` になるため、流用していません。この値を消すのは、Refresh への 437（[packages/ice/src/turn/protocol.ts:752](review-diff:packages/ice/src/turn/protocol.ts:752)）、TCP/TLS の切断（[packages/ice/src/turn/protocol.ts:400](review-diff:packages/ice/src/turn/protocol.ts:400)）、削除の開始の 3 か所です。

**② releaseAllocation。** `LIFETIME=0` の Refresh を 1 つ作り、`requestWithRetry` に渡します。認証と 438 (Stale Nonce) の再試行は既存の経路のままです。上限の 500 ms は 438 の再試行も含みます。437 は RFC 8656 §8.3 により成功扱いで、その他の失敗もログに残すだけで reject しません（[packages/ice/src/turn/protocol.ts:1225](review-diff:packages/ice/src/turn/protocol.ts:1225)）。

**③ 削除の request だけを通す。** `closed` の後も通すかどうかは、`Message` の参照が `releaseRequest` と同じかで判定します（[packages/ice/src/turn/protocol.ts:417](review-diff:packages/ice/src/turn/protocol.ts:417)）。送信側も同じ判定で、他の送信は黙って捨てます（[packages/ice/src/turn/protocol.ts:674](review-diff:packages/ice/src/turn/protocol.ts:674)）。

削除の request に限り、UDP の送信エラーを握りつぶさず、すぐ失敗させます（[packages/ice/src/turn/protocol.ts:689](review-diff:packages/ice/src/turn/protocol.ts:689)、[packages/ice/src/turn/protocol.ts:831](review-diff:packages/ice/src/turn/protocol.ts:831)）。TCP の切断も、`transportLost` が `closed` で早期 return しなくなったので、待ちを打ち切ります（[packages/ice/src/turn/protocol.ts:396](review-diff:packages/ice/src/turn/protocol.ts:396)）。

**④ socket を閉じる。** `finally` で閉じるため、削除の結果によらず実行されます（[packages/ice/src/turn/protocol.ts:1217](review-diff:packages/ice/src/turn/protocol.ts:1217)）。socket が開いている間に届いたデータは `deliver` が捨て、`onData` を呼びません（[packages/ice/src/turn/protocol.ts:568](review-diff:packages/ice/src/turn/protocol.ts:568)）。

確認方法: [packages/ice/tests/ice/turn-allocation-release.test.ts:46](review-file:packages/ice/tests/ice/turn-allocation-release.test.ts:46) の `describe` が、UDP / TCP / TLS での削除、同じポートの再利用、438、エラー応答、無応答、切断、同時 `close()`、実行中の request を扱います。

差分の読み順: [close](review-diff:packages/ice/src/turn/protocol.ts:1195) → [shutdown](review-diff:packages/ice/src/turn/protocol.ts:1200) → [releaseAllocation](review-diff:packages/ice/src/turn/protocol.ts:1225) → [assertUsable](review-diff:packages/ice/src/turn/protocol.ts:417) → [send](review-diff:packages/ice/src/turn/protocol.ts:674) → [transportLost](review-diff:packages/ice/src/turn/protocol.ts:396)

## 2章 Connection.close() は並列に閉じ、先行する削除も待つ

結論: 応答しない TURN サーバーが複数あっても、待ちは 500 ms × 台数にはなりません。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;stroke-width:2;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 260" role="img" aria-label="Connection.close の Before / After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2489" tabindex="0"><rect x="10" y="20" width="200" height="48" rx="6"/><text x="20" y="40">① Promise.all</text><text x="20" y="58">ice.ts:2489</text></g>
<g class="box"><rect x="300" y="20" width="200" height="48" rx="6"/><text x="310" y="40">protocol.close()</text><text x="310" y="58">全 protocol</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2495" tabindex="0"><rect x="10" y="120" width="200" height="48" rx="6"/><text x="20" y="140">② releasingTurn 待ち</text><text x="20" y="158">ice.ts:2495</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2518" tabindex="0"><rect x="300" y="120" width="200" height="48" rx="6"/><text x="310" y="140">③ releaseTurn</text><text x="310" y="158">ice.ts:2518</text></g>
<path class="removed" d="M210 30H300" marker-end="url(#m2)"/>
<text x="214" y="18">1 件ずつ await</text>
<path class="added" d="M210 58H300" marker-end="url(#m2)"/>
<text x="220" y="80">並列</text>
<path class="same" d="M110 68V120" marker-end="url(#m2)"/>
<path class="added" d="M300 144H210" marker-end="url(#m2)"/>
<text x="222" y="186">restart の旧 TURN を登録</text>
<g transform="translate(10 230)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

**① 並列に閉じる。** 直列の `for` ループを `Promise.all` にしました。各要素は `closeProtocol` が例外を捕まえてログに残すので、1 つの失敗で他が止まらない性質は変わりません（[packages/ice/src/ice.ts:2489](review-diff:packages/ice/src/ice.ts:2489)、[packages/ice/src/ice.ts:2506](review-diff:packages/ice/src/ice.ts:2506)）。

**② 先行する削除を待つ。** ICE restart などで先に始まった削除が残っていれば、resolve する前に待ちます（[packages/ice/src/ice.ts:2495](review-diff:packages/ice/src/ice.ts:2495)）。

**③ 解放中の集合。** `releaseTurn` は `close()` の Promise を `Connection` のインスタンスフィールドに登録し、完了したら外します（[packages/ice/src/ice.ts:2518](review-diff:packages/ice/src/ice.ts:2518)）。世代が替わった後に完了した Allocation もここを通ります（[packages/ice/src/candidateGatherer.ts:1027](review-diff:packages/ice/src/candidateGatherer.ts:1027)）。

確認方法: [restart 直後の close](review-file:packages/ice/tests/ice/turn-allocation-release.test.ts:498) と [無応答サーバー 4 台](review-file:packages/ice/tests/ice/turn-allocation-release.test.ts:529)。

差分の読み順: [releaseTurn](review-diff:packages/ice/src/ice.ts:2518) → [restart からの呼び出し](review-diff:packages/ice/src/ice.ts:1173) → [close](review-diff:packages/ice/src/ice.ts:2489)

## 3章 portRange がある ICE restart は旧 Allocation の解放を待つ

結論: 削除を待つ間は旧 socket がポートを使っているので、新しい TURN/UDP の Allocate はその後に始めます。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;stroke-width:2;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 260" role="img" aria-label="restart 時の relay 収集の Before / After">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:1173" tabindex="0"><rect x="10" y="20" width="200" height="48" rx="6"/><text x="20" y="40">① 旧 TURN を解放</text><text x="20" y="58">ice.ts:1173</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:963" tabindex="0"><rect x="10" y="130" width="200" height="48" rx="6"/><text x="20" y="150">② turnReleased</text><text x="20" y="168">candidateGatherer.ts:963</text></g>
<g class="box"><rect x="380" y="130" width="220" height="48" rx="6"/><text x="390" y="150">③ 新しい Allocate</text><text x="390" y="168">createStunOverTurnClient</text></g>
<path class="same" d="M110 68V130" marker-end="url(#m3)"/>
<path class="removed" d="M210 44H490V130" marker-end="url(#m3)"/>
<text x="240" y="34">すぐ開始（削除）</text>
<path class="added" d="M210 154H380" marker-end="url(#m3)"/>
<text x="222" y="144">解放後に開始</text>
<text x="222" y="200">stale / closing なら開かない</text>
<g transform="translate(10 230)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

**① 旧 TURN を解放する。** restart は旧 relay を待たずに閉じ始めます。変わったのは、その完了を `releaseTurn` で追跡する点です（[packages/ice/src/ice.ts:1173](review-diff:packages/ice/src/ice.ts:1173)）。

**② 待つ条件。** `portRange` があり、transport が UDP のときだけ待ちます。待った後に世代が古いか close 中なら、socket を開かずに戻ります（[packages/ice/src/candidateGatherer.ts:963](review-diff:packages/ice/src/candidateGatherer.ts:963)）。

**③ 新しい Allocate。** 処理自体は変えていません。host 候補の再広告と server-reflexive の収集はこの待ちを通りません。

確認方法: [同じサーバー / 別サーバーへの restart](review-file:packages/ice/tests/ice/turn-allocation-release.test.ts:417) と [無応答の旧サーバーからの restart](review-file:packages/ice/tests/ice/turn-allocation-release.test.ts:457)。

差分の読み順: [ice.ts](review-diff:packages/ice/src/ice.ts:1173) → [candidateGatherer.ts](review-diff:packages/ice/src/candidateGatherer.ts:963)

## 具体例の通し追跡

入力は「relay-only、TURN/UDP、ポート範囲の幅 1 で ICE restart し、同じサーバーを使う」です。

1. restart 後の収集で、旧 `TurnProtocol` が `releaseTurn` に渡ります（3章 ①、2章 ③）。
2. 旧 protocol の `close()` が `closed` を立て、`Refresh(LIFETIME=0)` を送ります（1章 ①②③）。
3. 新しい relay の収集は `turnReleased()` で止まります（3章 ②）。
4. サーバーが成功を返すと旧 socket が閉じ、ポートが空きます（1章 ④）。
5. 同じポートから新しい Allocate が始まり、UDP の relay 候補が得られます（3章 ③）。

変更前は手順 2 の Refresh がなく、同じサーバーでは UDP が失敗して TCP fallback になっていました（チケット 1 章の実測）。

## 判断理由

- **上限は 500 ms。** 下流パッチの 1000 ms より短くし、サーバーに届かないときの `close()` の遅れを抑えています。RTO 50 ms なら 4 回送信できます。
- **下流パッチは採用していない。** 削除の完了まで `closed` を立てないので、その間に新しい transaction を始められ、2 回目の `close()` が削除を打ち切るためです。
- **`AbortSignal.timeout()` は使わない。** 早く終わっても timer を取り消せないためです。
- **待つのは relay の収集だけ。** 既存候補を同期的に再広告する `gatherCandidates()` の契約を保つためです。
- **公開オプションは足していない。** 上限は内部定数です。

## レビュアーが確認すべき点とリスク

- **`close()` が遅くなる。** `RTCPeerConnection.close()` だけでなく、`transport.stop()` を await する SDP 処理も最大 500 ms 延び得ます。
- **coturn では直後の再利用がまだ失敗し得る。** coturn 4.19.2 は成功を返した後も約 1 秒、同じ 5-tuple を 437 で拒否します。その間は従来どおり TCP fallback です。相互運用テストは再試行の猶予を置いています（[packages/ice/tests/ice/coturn.integration.test.ts:53](review-file:packages/ice/tests/ice/coturn.integration.test.ts:53)）。Issue の目的がサーバー実装に左右される点は、受け入れるか確認してください。
- **削除は best effort。** request や応答が失われた場合と、Allocate の応答を処理する前に `close()` した場合は、Allocation が残り得ます。
- **期限の判定は壁時計（`Date.now()`）。** 時計が大きく進むと、削除を省く可能性があります（コードからの推定で、未検証）。
- **期限切れで削除を省く分岐の直接テストは、新規テストファイルにありません。**
- **テスト helper の意味が変わった。** `createLocalTurnServer` の `authenticatedUsernames` は削除の Refresh を含まず、それは `deletionUsernames` に入ります（[packages/ice/tests/utils.ts:710](review-diff:packages/ice/tests/utils.ts:710)）。
- **既存テストの期待値を変えた。** Try Alternate は Allocate の送信先と削除の送信先を分けて検証し（[packages/ice/tests/ice/turn-try-alternate.test.ts:225](review-diff:packages/ice/tests/ice/turn-try-alternate.test.ts:225)）、restart は旧 credential が削除にだけ使われることを確認します（[packages/ice/tests/ice/turn-restart.test.ts:105](review-diff:packages/ice/tests/ice/turn-restart.test.ts:105)）。
- **公開 API とデータ形式の変更はありません。** 挙動の変更は [changelog.md:52](review-diff:changelog.md:52) と [packages/ice/README.md:52](review-diff:packages/ice/README.md:52) に書かれています。

## 検証結果

この文書の作成時に `d9eb97e46` で実行したもの:

| 対象 | 結果 |
| --- | --- |
| `packages/ice/tests/ice/turn-allocation-release.test.ts` | 24 件成功 |
| `packages/webrtc/tests/integrate/turnPortReuse.test.ts` | 1 件成功 |

最終承認のレビューが報告したもの（この文書の作成時には再実行していません）:

- ICE の型検査とテスト、全体の型検査と `test:small`、coturn と Pion の相互運用、`doc:check`、format が成功。
- T2 と T10（同一サーバー）は、develop の一時 worktree で修正前の失敗を確認。

未確認: Cloudflare TURN での約 6.4 秒の遅延が解消するか（認証情報がないため）。チケットの CI は、この文書の作成開始時点で queued でした。
