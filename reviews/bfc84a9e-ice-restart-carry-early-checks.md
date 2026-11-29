---
ide:
  viewer: review-document
  version: 1
  title: "werift 起点の ICE restart と Firefox: answer 前の check の引き継ぎ"
  dock: right
  baseCommit: 24f4345e882353beff3b04cc93c9d11c45459107
---
# werift 起点の ICE restart で Firefox への送信が止まる不具合の修正

## 1. 概要

werift が ICE restart の offer を出すと、Firefox は answer を返す前に新しい ufrag 宛てに connectivity check を送ります。返ってくる answer には候補がなく、成功した check の再送もありません。修正前の werift は、answer の適用（restart の commit）でこの check から学んだ内容を捨てていました。そのため新しい generation の pair ができず、Firefox へ RTP も DataChannel も送れませんでした。

修正後は、answer の前に staged generation が受けた check を保存し、commit 後の `connect()` で初回接続の early check と同じ経路で再生します。変更は `packages/ice` の内部に閉じています。`Connection` の公開 API、`iceBase.ts`、SDP の出力は変えていません。

レビューの指摘に沿って、次の点も直しました。

- 再指名の値は、経路ごとに最大のものを保存します（2.2 節）。
- 再生の途中で restart が起きたら、古い `connect()` は次の generation の状態に触れずに抜けます（2.3 節）。
- pranswer で check を始めた generation も check を引き継ぎます（3.4 節）。
- 同じ資格情報で stage し直した generation は、受けていた check を取り戻します（2.4 節）。
- **restart に限らない変更:** 受けた check は、受けた socket と同じ transport の remote candidate とだけ pair を組みます（2.5 節）。
- **restart に限らない変更:** ICE の debug ログに password を出さなくなりました（3.6 節）。

比較範囲は、ベースの `develop`（`55639dc5d`、v0.29.1、マージ済み）から HEAD までです。最終承認は `c1fcacf53`（8 回目の指摘への対応後、再レビュー 1 回目）でした。HEAD はその後にこの文書だけを更新したもので、コードは `c1fcacf53` と同じです。

**マージ前に確認してください。**

- **Firefox との直結 harness による全ポリシー・互換モードの確認は、現行コードでしていません**（5 節の 2、6 節）。
- **Firefox / Chrome の E2E は現行コードで全件成功しましたが、候補のない answer の条件を E2E が再現しているかは確かめていません。**この条件は受け入れテストが担います。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/ice/tests/ice/restart-acceptance.test.ts:1](review-file:packages/ice/tests/ice/restart-acceptance.test.ts:1) の 4 件が、チケットの目的を利用者から見える振る舞いで確かめます。実ソケットの ICE agent 同士で動き、実行は `cd packages/ice && npx vitest run tests/ice/restart-acceptance.test.ts`（約 0.3 秒）です。

| テスト | 確かめること |
| --- | --- |
| 9章 | 相手が answer より先に check を送り、以後再送せず、answer に候補がない（Firefox の動き）。この場合も新しい generation で両端が nominate され、データが双方向に届く |
| 10.10 節 | pranswer で始めた restart でも、候補のない final answer で、provisional と同じ経路に再接続する |
| 10.11 節 | 未適用の offer を捨てて同じ generation を stage し直しても、届いていた check で再接続する |
| 9.1 節 | TCP socket に届いた check は、同じアドレスの UDP 候補と組まない |

- 10 回続けて実行し、すべて成功しました。
- 仕組みを 1 か所ずつ壊した 5 通り（引き継がない、pranswer の generation を外す、stage し直しで戻さない、transport を比べない、記録しない）は、すべていずれかの件で落ちます。
- 修正前の develop（`55639dc5d`）では 4 件とも落ちます（9章は `ICE negotiation failed`）。詳細はチケット 11 章です。
- Chrome / Firefox の E2E も `057e72960` で全件成功しました（Firefox 68 件、skip 9 件はすべてブラウザー非対応の理由付き。チケット 10.14 節）。

## 2. 修正前と修正後の流れ

### 2.1 restart 全体（develop と HEAD の比較）

<div style="font-family:var(--review-font);border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px;margin-bottom:12px">
<strong>Before: 受けた check が commit で消える</strong>
<svg viewBox="0 0 730 420" width="100%" role="img" aria-label="修正前の restart の流れ" style="font-family:var(--review-mono)">
<text x="100" y="16" fill="var(--review-fg)" font-size="12" text-anchor="middle">Firefox (controlled)</text><text x="542" y="16" fill="var(--review-fg)" font-size="12" text-anchor="middle">werift Connection (controlling)</text>
<g stroke="var(--review-border)"><line x1="100" y1="26" x2="100" y2="412"/><line x1="372" y1="26" x2="372" y2="412"/></g>
<line x1="100" y1="48" x2="372" y2="48" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 48 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="42" fill="var(--review-muted)" font-size="12" text-anchor="middle">① restart offer（新 ufrag）</text>
<rect x="372" y="34" width="340" height="28" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5"/><text x="542" y="51" fill="var(--review-fg)" font-size="12" text-anchor="middle">stageLocalCredentials()</text>
<line x1="100" y1="94" x2="372" y2="94" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 94 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="88" fill="var(--review-muted)" font-size="12" text-anchor="middle">② check（新 ufrag 宛て）</text>
<line x1="372" y1="118" x2="100" y2="118" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M100 118 l8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="112" fill="var(--review-muted)" font-size="12" text-anchor="middle">Binding success（再送はもう来ない）</text>
<rect x="372" y="78" width="340" height="62" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5"/><text x="542" y="95" fill="var(--review-fg)" font-size="12" text-anchor="middle">provisionalChecklist.checkIncoming()</text><text x="542" y="111" fill="var(--review-fg)" font-size="12" text-anchor="middle">prflx と pair を provisional に記録</text><text x="542" y="127" fill="var(--review-fg)" font-size="12" text-anchor="middle">（check 自体は保存しない）</text>
<line x1="100" y1="170" x2="372" y2="170" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 170 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="164" fill="var(--review-muted)" font-size="12" text-anchor="middle">③ answer（候補なし）</text>
<rect x="372" y="154" width="340" height="78" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="1.5"/><text x="542" y="171" fill="var(--review-fg)" font-size="12" text-anchor="middle">restart() → provisionalChecklist.end()</text><text x="542" y="187" fill="var(--review-fg)" font-size="12" text-anchor="middle">checkList / earlyChecks は空</text><text x="542" y="203" fill="var(--review-fg)" font-size="12" text-anchor="middle">prflx・pair・受けた指名をすべて破棄</text><text x="542" y="219" fill="var(--review-fg)" font-size="12" text-anchor="middle">（引き継ぎ先がない）</text>
<rect x="372" y="242" width="340" height="46" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5"/><text x="542" y="259" fill="var(--review-fg)" font-size="12" text-anchor="middle">commitLocalCredentials(ufrag)</text><text x="542" y="275" fill="var(--review-fg)" font-size="12" text-anchor="middle">資格情報だけを live にする</text>
<rect x="372" y="298" width="340" height="62" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)" stroke-width="1.5"/><text x="542" y="315" fill="var(--review-fg)" font-size="12" text-anchor="middle">connect()</text><text x="542" y="331" fill="var(--review-fg)" font-size="12" text-anchor="middle">remote 候補なし → checkList が空</text><text x="542" y="347" fill="var(--review-fg)" font-size="12" text-anchor="middle">ICE negotiation failed</text>
<line x1="372" y1="386" x2="100" y2="386" stroke="var(--review-danger)" stroke-width="1.5" stroke-dasharray="6 5"/><path d="M100 386 l8 -4 v8 z" fill="var(--review-danger)"/><text x="236" y="380" fill="var(--review-danger)" font-size="12" text-anchor="middle">④ werift からの送信なし</text><text x="542" y="391" fill="var(--review-danger)" font-size="12" text-anchor="middle">nominated なし → 送れない</text>
<text x="365" y="414" fill="var(--review-muted)" font-size="11" text-anchor="middle">赤 = 問題の箇所 ／ 灰 = 正常な処理</text>
</svg></div>
<div style="font-family:var(--review-font);border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px;margin-bottom:12px">
<strong>After: 受けた check を commit 後の checklist で再生する</strong>
<svg viewBox="0 0 730 420" width="100%" role="img" aria-label="修正後の restart の流れ" style="font-family:var(--review-mono)">
<text x="100" y="16" fill="var(--review-fg)" font-size="12" text-anchor="middle">Firefox (controlled)</text><text x="542" y="16" fill="var(--review-fg)" font-size="12" text-anchor="middle">werift Connection (controlling)</text>
<g stroke="var(--review-border)"><line x1="100" y1="26" x2="100" y2="412"/><line x1="372" y1="26" x2="372" y2="412"/></g>
<line x1="100" y1="48" x2="372" y2="48" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 48 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="42" fill="var(--review-muted)" font-size="12" text-anchor="middle">① restart offer（新 ufrag）</text>
<rect x="372" y="34" width="340" height="28" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)" stroke-width="1.5"/><text x="542" y="51" fill="var(--review-fg)" font-size="12" text-anchor="middle">stageLocalCredentials()</text>
<line x1="100" y1="94" x2="372" y2="94" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 94 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="88" fill="var(--review-muted)" font-size="12" text-anchor="middle">② check（新 ufrag 宛て）</text>
<line x1="372" y1="118" x2="100" y2="118" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M100 118 l8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="112" fill="var(--review-muted)" font-size="12" text-anchor="middle">Binding success（再送はもう来ない）</text>
<rect x="372" y="78" width="340" height="62" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="95" fill="var(--review-fg)" font-size="12" text-anchor="middle">provisionalChecklist.checkIncoming()</text><text x="542" y="111" fill="var(--review-fg)" font-size="12" text-anchor="middle">prflx と pair を provisional に記録</text><text x="542" y="127" fill="var(--review-fg)" font-size="12" text-anchor="middle">＋ receivedChecks に check を保存</text>
<line x1="100" y1="170" x2="372" y2="170" stroke="var(--review-muted)" stroke-width="1.5" /><path d="M372 170 l-8 -4 v8 z" fill="var(--review-muted)"/><text x="236" y="164" fill="var(--review-muted)" font-size="12" text-anchor="middle">③ answer（候補なし）</text>
<rect x="372" y="154" width="340" height="78" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="171" fill="var(--review-fg)" font-size="12" text-anchor="middle">restart() → provisionalChecklist.reset()</text><text x="542" y="187" fill="var(--review-fg)" font-size="12" text-anchor="middle">checkList / earlyChecks は空</text><text x="542" y="203" fill="var(--review-fg)" font-size="12" text-anchor="middle">reset() の前に endedStagedChecks へ退避</text><text x="542" y="219" fill="var(--review-fg)" font-size="12" text-anchor="middle"></text>
<rect x="372" y="242" width="340" height="46" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="259" fill="var(--review-fg)" font-size="12" text-anchor="middle">commitLocalCredentials(ufrag)</text><text x="542" y="275" fill="var(--review-fg)" font-size="12" text-anchor="middle">ufrag 一致なら carriedChecks へ移す</text>
<rect x="372" y="298" width="340" height="62" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="315" fill="var(--review-fg)" font-size="12" text-anchor="middle">connect()</text><text x="542" y="331" fill="var(--review-fg)" font-size="12" text-anchor="middle">answer の remote ufrag を照合して再生</text><text x="542" y="347" fill="var(--review-fg)" font-size="12" text-anchor="middle">checkIncoming() → prflx pair を作る</text>
<line x1="372" y1="386" x2="100" y2="386" stroke="var(--review-success)" stroke-width="1.5" /><path d="M100 386 l8 -4 v8 z" fill="var(--review-success)"/><text x="236" y="380" fill="var(--review-success)" font-size="12" text-anchor="middle">④ triggered check（USE-CANDIDATE）</text><text x="542" y="391" fill="var(--review-success)" font-size="12" text-anchor="middle">nominated → RTP / DataChannel 再開</text>
<text x="365" y="414" fill="var(--review-muted)" font-size="11" text-anchor="middle">緑 = 修正で変わった箇所 ／ 灰 = 変更なし</text>
</svg></div>

図の要点は次のとおりです。

- 分かれ目は `restart()` です。修正前は provisional の終了処理が、staged generation の受けた内容をすべて捨てていました。
- 修正後は check そのもの（`[Message, Address, Protocol]`）を `reset()` の前に退避し、`connect()` で通常の `checkIncoming()` に渡します。prflx 候補の学習と triggered check は既存の経路が担います。
- commit を起こすのは [packages/webrtc/src/transport/ice.ts:621](review-file:packages/webrtc/src/transport/ice.ts:621) の `commitLocalRestartIfStaged()` です。このファイルは変更していません。

チケット 10.1 節の調査では、ログ出力で処理が遅れ、Firefox の check が commit の後に届いた回は成功しました。トリクルでも、Firefox が新しい候補を送るため修正前から成功しています。

### 2.2 再指名の保持（2 回目の指摘。このブランチの途中版の不具合）

途中版（`6c6a8b687`）の保存規則では、controlling peer が answer の前に A=1、B=2、A=3 の順で再指名すると A=3 が捨てられました。controlled 側の werift は `remoteNomination` が最大の経路を選ぶため、peer が選んだ A ではなく B を選ぶおそれがありました。

<div style="font-family:var(--review-font);display:flex;flex-wrap:wrap;gap:12px">
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px">
<strong>Before（6c6a8b687）: 指名済みなら後続を捨てる</strong>
<table style="width:100%;border-collapse:collapse;font-family:var(--review-mono);font-size:12px">
<tr><th align="left">到着</th><th align="left">保存値 A</th><th align="left">保存値 B</th></tr>
<tr><td>A=1</td><td>1</td><td>-</td></tr>
<tr><td>B=2</td><td>1</td><td>2</td></tr>
<tr><td>A=3</td><td style="color:var(--review-danger)"><b>1（3 を破棄）</b></td><td>2</td></tr>
<tr><td>commit 後の選択</td><td></td><td style="color:var(--review-danger)"><b>B（peer と不一致）</b></td></tr>
</table></div>
<div style="flex:1;min-width:280px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px">
<strong>After（HEAD）: 経路ごとに最大値を残す</strong>
<table style="width:100%;border-collapse:collapse;font-family:var(--review-mono);font-size:12px">
<tr><th align="left">到着</th><th align="left">保存値 A</th><th align="left">保存値 B</th></tr>
<tr><td>A=1</td><td>1</td><td>-</td></tr>
<tr><td>B=2</td><td>1</td><td>2</td></tr>
<tr><td>A=3</td><td style="color:var(--review-success)"><b>3（置換）</b></td><td>2</td></tr>
<tr><td>両経路の check 完了後</td><td style="color:var(--review-success)"><b>A を選択</b></td><td></td></tr>
</table></div></div>

同じ入力に対する `rememberStagedCheck` の保存値の比較です。

- 保存済みの値が新しい値より大きいときだけ、新しい check を捨てます。値が同じなら新しい check に置き換えます（[packages/ice/src/provisional.ts:756](review-file:packages/ice/src/provisional.ts:756)）。
- 通常の check の値は 0、`USE-CANDIDATE` だけの check の値は 1 です（[packages/ice/src/internal/checkMessages.ts:44](review-file:packages/ice/src/internal/checkMessages.ts:44)）。
- commit の直後は、triggered check が先に成功した B が一時的に選ばれることがあります。その後 A の check が成功すると、通常の renomination の規則で A に移ります。

### 2.3 再生中の restart（3 回目の指摘）

carried check の再生ループは、SPED を使わなくても `await maybeSendSpedFallback()` で処理を譲ります。この間に `restart()` か `restartRemote()` が走っても、古い `connect()` はそのまま進んでいました。early check の再生ループにも同じ穴がありました。チケット 10.7 節は、こちらを develop の SPED 対応で入ったものと記録しています。

<div style="font-family:var(--review-font);display:flex;flex-wrap:wrap;gap:12px">
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px">
<strong>Before（21f075dbc）</strong>
<svg viewBox="0 0 340 300" width="100%" role="img" aria-label="修正前: 古い connect が次の generation の状態を書き換える" style="font-family:var(--review-mono)">
<g fill="var(--review-surface)" stroke="var(--review-muted)"><rect x="10" y="8" width="320" height="38" rx="6"/><rect x="10" y="70" width="320" height="38" rx="6"/></g>
<g fill="var(--review-surface)" stroke="var(--review-danger)"><rect x="10" y="132" width="320" height="38" rx="6"/><rect x="10" y="194" width="320" height="38" rx="6"/><rect x="10" y="256" width="320" height="38" rx="6"/></g>
<g stroke="var(--review-muted)" stroke-width="1.5"><path d="M170 46v24M170 108v24M170 170v24M170 232v24"/></g>
<g fill="var(--review-fg)" font-size="12" text-anchor="middle"><text x="170" y="31">旧 connect(): await で処理を譲る</text><text x="170" y="93">restart() / restartRemote()</text><text x="170" y="155">旧 connect() が再生を続行</text><text x="170" y="217">次世代の earlyChecks = []</text><text x="170" y="279">次世代の earlyChecksDone = true</text></g>
</svg></div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px">
<strong>After（HEAD）</strong>
<svg viewBox="0 0 340 300" width="100%" role="img" aria-label="修正後: 古い connect は abort を確認して抜ける" style="font-family:var(--review-mono)">
<g fill="var(--review-surface)" stroke="var(--review-muted)"><rect x="10" y="8" width="320" height="38" rx="6"/><rect x="10" y="70" width="320" height="38" rx="6"/></g>
<g fill="var(--review-surface)" stroke="var(--review-success)"><rect x="10" y="132" width="320" height="38" rx="6"/><rect x="10" y="194" width="320" height="38" rx="6"/><rect x="10" y="256" width="320" height="38" rx="6"/></g>
<g stroke="var(--review-muted)" stroke-width="1.5"><path d="M170 46v24M170 108v24M170 170v24M170 232v24"/></g>
<g fill="var(--review-fg)" font-size="12" text-anchor="middle"><text x="170" y="31">旧 connect(): await で処理を譲る</text><text x="170" y="93">restart() / restartRemote()</text><text x="170" y="155">ended.aborted → IceRestartedError</text><text x="170" y="217">次世代の earlyChecks が残る</text><text x="170" y="279">次世代の connect() が再生して接続</text></g>
</svg></div></div>

2 つのループの各 `await` の直後に、`ended.aborted` の確認を足しました。carried check 側は [packages/ice/src/ice.ts:1968](review-file:packages/ice/src/ice.ts:1968)、early check 側は [packages/ice/src/ice.ts:1983](review-file:packages/ice/src/ice.ts:1983) です。`ended` は、`connect()` を始めた時点の generation の abort signal です。

### 2.4 stage し直しでの check の復元（6 回目の指摘）

offer A を適用した後に `restartIce()` + `createOffer()` で B を stage し、その後 answer A が届くと、webrtc 層の `discardUnappliedLocalRestart` が A を stage し直します。

<div style="font-family:var(--review-font);display:flex;flex-wrap:wrap;gap:12px">
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px">
<strong>Before（757e68c5c）: 置き換えた generation の check を捨てる</strong>
<svg viewBox="0 0 340 300" width="100%" role="img" aria-label="修正前: stage し直した A は check を持たない" style="font-family:var(--review-mono)">
<g fill="var(--review-surface)" stroke="var(--review-muted)"><rect x="10" y="8" width="320" height="38" rx="6"/><rect x="10" y="70" width="320" height="38" rx="6"/></g>
<g fill="var(--review-surface)" stroke="var(--review-danger)"><rect x="10" y="132" width="320" height="38" rx="6"/><rect x="10" y="194" width="320" height="38" rx="6"/><rect x="10" y="256" width="320" height="38" rx="6"/></g>
<g stroke="var(--review-muted)" stroke-width="1.5"><path d="M170 46v24M170 108v24M170 170v24M170 232v24"/></g>
<g fill="var(--review-fg)" font-size="12" text-anchor="middle"><text x="170" y="31">offer A を適用、A 宛ての check を受ける</text><text x="170" y="93">createOffer() で B を stage</text><text x="170" y="155">A の receivedChecks は end() で消える</text><text x="170" y="217">answer A → A を stage し直す（空）</text><text x="170" y="279">commit A: 再生する check がない</text></g>
</svg></div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px">
<strong>After（HEAD）: setAside に残して取り戻す</strong>
<svg viewBox="0 0 340 300" width="100%" role="img" aria-label="修正後: 同じ資格情報の stage で check が戻る" style="font-family:var(--review-mono)">
<g fill="var(--review-surface)" stroke="var(--review-muted)"><rect x="10" y="8" width="320" height="38" rx="6"/><rect x="10" y="70" width="320" height="38" rx="6"/></g>
<g fill="var(--review-surface)" stroke="var(--review-success)"><rect x="10" y="132" width="320" height="38" rx="6"/><rect x="10" y="194" width="320" height="38" rx="6"/><rect x="10" y="256" width="320" height="38" rx="6"/></g>
<g stroke="var(--review-muted)" stroke-width="1.5"><path d="M170 46v24M170 108v24M170 170v24M170 232v24"/></g>
<g fill="var(--review-fg)" font-size="12" text-anchor="middle"><text x="170" y="31">offer A を適用、A 宛ての check を受ける</text><text x="170" y="93">createOffer() で B を stage</text><text x="170" y="155">endKeepingChecks(): A を setAside へ</text><text x="170" y="217">answer A → ufrag と password 一致で復元</text><text x="170" y="279">commit A: 復元した check を再生して接続</text></g>
</svg></div></div>


- 置き換えや `discardStagedLocalCredentials` で外れた generation の check は、`setAside` に残します（[packages/ice/src/provisional.ts:130](review-file:packages/ice/src/provisional.ts:130)）。最大 2 generation、それぞれ 32 件までです。
- `stage()` は、ufrag と password の両方が一致したときだけ check を取り戻します。ほかの資格情報では空から始まります。
- 退避は `endKeepingChecks()`（[packages/ice/src/provisional.ts:158](review-file:packages/ice/src/provisional.ts:158)）が行います。`reset()`（[packages/ice/src/provisional.ts:176](review-file:packages/ice/src/provisional.ts:176)）は `setAside` も捨てます。
- `restart()`、`restartRemote()`、`close()` は `reset()` を、`discardStagedLocalCredentials` は `endKeepingChecks()` を呼びます（[packages/ice/src/ice.ts:949](review-file:packages/ice/src/ice.ts:949)）。

### 2.5 transport ごとの照合（6 回目・8 回目の指摘。restart 以外にも効く）

<div style="font-family:var(--review-font);display:flex;flex-wrap:wrap;gap:12px">
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:6px;padding:8px">
<strong>Before: host / port だけで候補を探す</strong>
<svg viewBox="0 0 340 210" width="100%" role="img" aria-label="修正前: TCP の check が UDP 候補と組む" style="font-family:var(--review-mono)">
<rect x="10" y="10" width="140" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)"/><text x="80" y="29" fill="var(--review-fg)" font-size="12" text-anchor="middle">TCP socket</text><text x="80" y="45" fill="var(--review-muted)" font-size="11" text-anchor="middle">check from X</text>
<rect x="190" y="10" width="140" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)"/><text x="260" y="29" fill="var(--review-fg)" font-size="12" text-anchor="middle">UDP 候補 X</text><text x="260" y="45" fill="var(--review-muted)" font-size="11" text-anchor="middle">signaling 済み</text>
<path d="M150 32h40" stroke="var(--review-danger)" stroke-width="1.5"/><path d="M190 32 l-8 -4 v8 z" fill="var(--review-danger)"/>
<rect x="10" y="90" width="320" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-danger)"/><text x="170" y="109" fill="var(--review-fg)" font-size="12" text-anchor="middle">pair = TCP socket × UDP 候補</text><text x="170" y="125" fill="var(--review-danger)" font-size="11" text-anchor="middle">transport が食い違う pair</text>
<path d="M170 54v36" stroke="var(--review-muted)" stroke-width="1.5"/>
<text x="170" y="170" fill="var(--review-muted)" font-size="11" text-anchor="middle">ensureIncomingPair: c.host === host &amp;&amp; c.port === port</text>
</svg></div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:6px;padding:8px">
<strong>After: remoteCandidateAt() が transport も比べる</strong>
<svg viewBox="0 0 340 210" width="100%" role="img" aria-label="修正後: TCP の check は TCP の prflx 候補と組む" style="font-family:var(--review-mono)">
<rect x="10" y="10" width="140" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)"/><text x="80" y="29" fill="var(--review-fg)" font-size="12" text-anchor="middle">TCP socket</text><text x="80" y="45" fill="var(--review-muted)" font-size="11" text-anchor="middle">check from X</text>
<rect x="190" y="10" width="140" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-muted)"/><text x="260" y="29" fill="var(--review-fg)" font-size="12" text-anchor="middle">UDP 候補 X</text><text x="260" y="45" fill="var(--review-muted)" font-size="11" text-anchor="middle">そのまま残る</text>
<rect x="10" y="90" width="320" height="44" rx="6" fill="var(--review-surface)" stroke="var(--review-success)"/><text x="170" y="109" fill="var(--review-fg)" font-size="12" text-anchor="middle">新しい TCP prflx 候補 X（tcptype active）</text><text x="170" y="125" fill="var(--review-success)" font-size="11" text-anchor="middle">pair = TCP socket × TCP 候補</text>
<path d="M80 54v36" stroke="var(--review-success)" stroke-width="1.5"/>
<text x="170" y="170" fill="var(--review-muted)" font-size="11" text-anchor="middle">live（ensureIncomingPair）と再生（learnPeerReflexive）で共通</text>
</svg></div></div>


- 修正前の `ensureIncomingPair` は、host と port だけで remote candidate を探していました。そのため、TCP socket に届いた check が、同じアドレスの UDP 候補（signaling 済みのものを含む）と pair になりえました。RFC 8445 §5.1.1 では、transport が違えば別の候補です。
- 新しい `remoteCandidateAt(addr, protocol)`（[packages/ice/src/ice.ts:3753](review-file:packages/ice/src/ice.ts:3753)）は、socket の transport も比べます。live の `ensureIncomingPair`（[packages/ice/src/ice.ts:3633](review-file:packages/ice/src/ice.ts:3633)）と、閉じた relay 用の `learnPeerReflexive`（[packages/ice/src/ice.ts:3771](review-file:packages/ice/src/ice.ts:3771)）の両方がこれを使います。
- 該当する remote candidate がないと、TCP の prflx 候補を作ります。tcptype には `remoteTcpTypeForIncoming` の値が入ります（passive の socket なら active）。

## 3. 主要変更

コミットごとの差分は次のとおりです。

| コミット | 内容 |
| --- | --- |
| `0767eeacb` | 初版（保存・退避・再生・閉じた relay） |
| `6e6d2d4ae` | 再指名の保持、SPED の扱い |
| `d6f6d3049` | 再生中の restart |
| `757e68c5c` | pranswer で始めた generation、置換 pranswer |
| `8452f17e4` | stage し直し、`learnPeerReflexive` の照合、ログ |
| `dea080fe1` | leak probe の計測と上限 |
| `e52f5a1aa` | transport ごとの照合、残りのログ、コメント |

各コミットの差分: [packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:commit:0767eeacb)（初版）、[packages/ice/src/provisional.ts](review-diff:packages/ice/src/provisional.ts:commit:0767eeacb)（初版）、[packages/ice/src/provisional.ts](review-diff:packages/ice/src/provisional.ts:commit:6e6d2d4ae)（再指名）、[packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:commit:d6f6d3049)（再生中の restart）、[packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:commit:757e68c5c)（pranswer）、[packages/ice/src/provisional.ts](review-diff:packages/ice/src/provisional.ts:commit:8452f17e4)（stage し直し）、[packages/webrtc/tests/pbt/leak/leakProbe.ts](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts:commit:dea080fe1)（leak 上限）、[packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts:commit:e52f5a1aa)（transport の照合）。

以下の行番号付きリンクは、HEAD のファイルを開きます。

### 3.1 check の記録（`provisional.ts`）

- [packages/ice/src/provisional.ts:638](review-file:packages/ice/src/provisional.ts:638): 応答する check を `receivedChecks` に記録します。記録するのは、`allows()`、remote ufrag の判定、`resolveRoleConflict` を通った後です。除外されるソケットの check、pranswer の remote ufrag と異なる check、487 で応答した check は残りません。
- [packages/ice/src/provisional.ts:756](review-file:packages/ice/src/provisional.ts:756): `rememberStagedCheck` は 32 件（`MAX_CARRIED_CHECKS`、[packages/ice/src/provisional.ts:731](review-file:packages/ice/src/provisional.ts:731)）までです。次の規則で、正しい check が押し出されるのを防ぎます。
  - 送信元 ufrag、アドレス、ソケットが同じ check は置き換えます。ただし、保存済みの指名の値のほうが大きいときは置き換えません（2.2 節）。
  - 満杯なら、最も多くの件数を持つ送信元 ufrag の、最も古い 1 件を捨てます。

### 3.2 引き継ぎの受け渡し（`ice.ts`）

check は `receivedChecks` → `endedStagedChecks` → `carriedChecks` の順に移ります。

- [packages/ice/src/ice.ts:774](review-file:packages/ice/src/ice.ts:774): `restart()` は、`provisionalChecklist.reset()` の前に staged generation の check を退避します。
- [packages/ice/src/ice.ts:981](review-file:packages/ice/src/ice.ts:981): `commitLocalCredentials()` は、退避した ufrag が commit する ufrag と一致し、`earlyChecksDone` が false のときだけ `carriedChecks` に移します。
- [packages/ice/src/ice.ts:1949](review-file:packages/ice/src/ice.ts:1949): `connect()` は、通常の `earlyChecks` より先にこれを再生します。送信元が answer の remote ufrag と一致しない check は捨てます。再生した check には、early check と同じく `settleSpedUnconfirmed` と `maybeSendSpedFallback` を適用します。
- 何も引き継がない経路は、置き換えの offer、rollback、`restartRemote()`、`close()` です。

```mermaid
flowchart TD
  A["carriedChecks の 1 件"] --> B{"送信元 ufrag が<br/>remoteUsername と一致"}
  B -- いいえ --> X["捨てる"]
  B -- はい --> C{"受信ソケットが<br/>protocols に残る"}
  C -- はい --> D["checkIncoming()<br/>settleSpedUnconfirmed()<br/>maybeSendSpedFallback()"]
  C -- いいえ --> E{"relay の<br/>ソケットだった"}
  E -- はい --> F["learnPeerReflexive()<br/>応答も指名の引き継ぎもしない"]
  E -- いいえ --> X
```

### 3.3 閉じた TURN allocation の扱い

commit で TURN allocation が差し替わると、古い allocation では応答できません。この場合、`learnPeerReflexive`（[packages/ice/src/ice.ts:3771](review-file:packages/ice/src/ice.ts:3771)）は相手のアドレスを prflx 候補として学ぶだけで、確認は現在のソケットから行います。旧 pair への指名（USE-CANDIDATE）は引き継ぎません。この挙動は changelog にも書きました。

確認レビューでは、gather を始めた時点で、古い relay の protocol が `this.protocols` から同期的に外れることも確かめています。そのため、再 gather の完了前に `connect()` が始まっても、古い relay に届いた check に応答することはありません。

### 3.4 pranswer で始めた generation（5 回目の指摘）

- [packages/ice/src/ice.ts:774](review-file:packages/ice/src/ice.ts:774): pranswer で check を始めた（`started`）generation の check も引き継ぎます。nomination は従来どおり `nominationHint` が決めます。controlling 側は provisional で選んだ経路を nominate し、controlled 側は引き継いだ USE-CANDIDATE の経路を選びます。
- [packages/ice/src/provisional.ts:237](review-file:packages/ice/src/provisional.ts:237): `setRemoteParams` は、最初の pranswer では、その remote ufrag から届いた check だけを残します。置換 pranswer（ufrag かパスワードが変わる）では、保存済みの check をすべて捨てます。
- チケット 5 章の「pranswer の経路は今の挙動を変えない」は、引き継ぐ check についてだけ変わります。

### 3.5 リーク監視（7 回目の指摘）

- [packages/webrtc/tests/pbt/leak/leakProbe.ts:503](review-file:packages/webrtc/tests/pbt/leak/leakProbe.ts:503): `ice.carriedChecks` は、この変更で持つ 4 つの状態をすべて合算します。`carriedChecks`、`endedStagedChecks`、stage 中の `generation.receivedChecks`、`setAside` です。
- [packages/webrtc/tests/pbt/leak/leakProbe.ts:1165](review-file:packages/webrtc/tests/pbt/leak/leakProbe.ts:1165): `BOUNDED_METRICS` の上限は、ICE transport ごとに `(2 + MAX_SET_ASIDE_GENERATIONS) × MAX_CARRIED_CHECKS` = 128 件です。内訳は次の 3 つで、それぞれ 32 件までです。
  - stage 中の generation
  - stage し直しを待つ generation（2 個まで）
  - commit 済みで再生を待つもの

### 3.6 ログとコメント（6 回目・8 回目の指摘）

- 次のログから password を外しました。ufrag は残しています。
  - `setRemoteParams`（[packages/ice/src/ice.ts:1057](review-file:packages/ice/src/ice.ts:1057)）
  - `earlyChecks`（[packages/ice/src/ice.ts:1939](review-file:packages/ice/src/ice.ts:1939)）
  - "response received"（[packages/ice/src/ice.ts:3106](review-file:packages/ice/src/ice.ts:3106)）
  - "failure case"（[packages/ice/src/ice.ts:3137](review-file:packages/ice/src/ice.ts:3137)）
  - "Triggered Checks"（[packages/ice/src/ice.ts:3700](review-file:packages/ice/src/ice.ts:3700)）
- `packages/ice/src` のログに、password はもう出ません。
- `restart()` のコメントを、実際に呼ぶ `provisionalChecklist.reset()` に合わせました（[packages/ice/src/ice.ts:740](review-file:packages/ice/src/ice.ts:740)、[packages/ice/src/ice.ts:766](review-file:packages/ice/src/ice.ts:766)）。

### 3.7 テストと changelog

- [packages/ice/tests/ice/restart-early-checks.test.ts:29](review-file:packages/ice/tests/ice/restart-early-checks.test.ts:29): restart の引き継ぎのテストは 18 件です。
  - 主ケース（候補のない answer で nominate し、双方向にデータが流れる）
  - 置き換えの offer / rollback / 別の remote ufrag は引き継がない
  - 別 ufrag の大量の check に押し出されない
  - 指名の保持と再指名（4 件）
  - 閉じた relay（UDP、および UDP と TCP の混在）
  - 保持数の上限と restart での解放（[packages/ice/tests/ice/restart-early-checks.test.ts:186](review-file:packages/ice/tests/ice/restart-early-checks.test.ts:186)）
  - stage し直しでの復元（[packages/ice/tests/ice/restart-early-checks.test.ts:255](review-file:packages/ice/tests/ice/restart-early-checks.test.ts:255)）
  - 再生中の `restart` / `restartRemote`（[packages/ice/tests/ice/restart-early-checks.test.ts:353](review-file:packages/ice/tests/ice/restart-early-checks.test.ts:353)）
  - pranswer の 3 件（[packages/ice/tests/ice/restart-early-checks.test.ts:400](review-file:packages/ice/tests/ice/restart-early-checks.test.ts:400) 以降）
- 共通の Arrange は `tests/utils.ts` にあります。たとえば [packages/ice/tests/utils.ts:4572](review-file:packages/ice/tests/utils.ts:4572) の `createRestartCheckedBeforeAnswer`、[packages/ice/tests/utils.ts:4875](review-file:packages/ice/tests/utils.ts:4875) の `commitWithCarriedChecks`、[packages/ice/tests/utils.ts:4899](review-file:packages/ice/tests/utils.ts:4899) の `createPranswerCheckedBeforeFinalAnswer` です。
- [packages/ice/tests/ice/tcp.test.ts:339](review-file:packages/ice/tests/ice/tcp.test.ts:339): TCP socket に届いた check が、同じアドレスの UDP 候補と組まないことを確かめます。
- `tests/sped/restart.test.ts`: 再生した check の経路へ、fallback の flight を直送することを確かめます。テストは mock の `Protocol` を使い、実際の DTLS と組み合わせた restart ではありません。
- `nomination.test.ts` の「空の checklist で待つ」テストは、`forgetStagedChecks` で、引き継ぐ check がない状態にそろえました。
- 修正前のコードでは、各回で追加したテストが失敗することを確かめています（チケット 10.6〜10.13 節）。
- changelog: [changelog.md:7](review-file:changelog.md:7) がこの修正の項目です。transport ごとの照合（[changelog.md:8](review-file:changelog.md:8)）とログの password（[changelog.md:9](review-file:changelog.md:9)）は、別の項目にしました。3 つとも `## Unreleased` → `### 🐛 Bug Fixes` にあり、`## v0.29.1`（[changelog.md:11](review-file:changelog.md:11)）と `## v0.29.0` の節には入っていません。

## 4. 判断理由

- **check を再生する方式（チケットの案 1）**: 初回接続の early check と同じ `checkIncoming()` を通るため、prflx の学習、triggered check、指名の反映を作り直さずに済みます。
- **provisional の prflx 候補を live に移す方式（案 2）は不採用**: answer が届くまで remote ufrag が分からず、live の pair が持つ ufrag 照合の条件と整合させる処理が必要になります。
- **タイマーでの再送や Firefox だけの分岐は不採用**: チケットが対症療法として除外しています。原因は、werift が受信した内容を捨てることにあります。
- **`started` の generation も引き継ぐ**: `nominationHint` は既存の pair を優先するだけで、pair を作りません。候補のない final answer と、check を再送しない相手の組み合わせでは、引き継がないと接続できません。
- **stage し直しでは、ufrag と password の両方が一致したときだけ check を戻す**: 別の資格情報へ check を移すと、古い generation の check が新しい checklist に入るためです。保持数は 2 generation × 32 件に固定し、leak probe で監視します。
- **照合を 1 つの関数にまとめる**: live と再生で同じ照合を使い、transport が食い違う pair をどちらの経路でも作らないようにしました。
- **webrtc の negotiation case は追加しない**: werift 同士の answer には候補が入るため再現しません。他の実装の SDP の形を `tests/negotiation/cases` で作ることも禁止されています（チケット 10.2 節）。

詳しい調査記録は、[docs/tickets/TICKET-ticket-bfc84a9e-9ca3-4900-8210-00854f576265.md:107](review-file:docs/tickets/TICKET-ticket-bfc84a9e-9ca3-4900-8210-00854f576265.md:107) 以降にあります。追加要件は 9.1 節にあります。

## 5. レビュアーが確認すべき点とリスク

1. **挙動の変化（restart）**: answer の前に check を受けた restart では、commit 後の checklist に prflx の pair が加わります。answer に候補がある相手でも同じです。再生時には、SPED の fallback flight を直送することもあります。commit 時に `nominated` を捨て、再指名まで送信しない仕様は変えていません。
2. **Firefox の確認の範囲**: 3 ポリシー × 互換モードの直結確認（18/18）は `0767eeacb` が対象で、その後 `ice.ts` と `provisional.ts` を何度も変えています。現行コード（`057e72960`）では、e2e の Firefox スイートが全件成功しています（werift 起点の restart の `ice_restart_node_trigger` を含む。チケット 10.14 節）。ただし、この E2E が「候補のない answer より先に check が届く」条件を再現しているかは確かめていません。この条件は受け入れテストが ICE agent 同士で確かめます。
3. **transport の照合は restart 以外の live 経路にも効く**: TCP 候補を使う接続では、同じアドレスに UDP 候補があると、以前は UDP 候補と組んでいた check が、新しい TCP の prflx 候補と組むようになります。`packages/ice` と `packages/webrtc` のテスト、および `057e72960` での Chrome（77 件）と Firefox（68 件）の E2E は通っています。
4. **再指名の途中経過**: commit 直後に B が一時的に選ばれ、その後 A に移ることがあります。確認したのはテスト内の ICE agent 同士で、実際の controlling peer との再指名は試していません。
5. **32 件の上限が守る範囲**: 1 つの誤った ufrag から大量の check が来ても、別の ufrag の check は押し出されにくい作りです。一方、すべての送信元が 1 件ずつで満杯になった場合は、先に登録された送信元の check から落ちます。
6. **relay と SPED のテストの範囲**: 閉じた relay のテストは、偽の relay `Protocol` を直接入れています。実際の TURN サーバーで allocation が差し替わる流れは通していません。SPED のテストも、mock の `Protocol` によるものです。
7. **early check のループに足した確認**: 再生中の restart のテストは、carried check の再生中に割り込むものです。通常の early check のループに足した確認には、専用のテストがありません。差分を読んで確認してください。
8. **対応しなかった指摘**（どれもベースからの回帰ではありません。チケット 10.11 / 10.13 節）:
   - pranswer の後に、最終 answer の remote ufrag が変わる場合（forking など）。changelog に仕様として書いてあり、Firefox は pranswer を使いません。
   - 非 SPED の carried check の MESSAGE-INTEGRITY 検証。現行 generation の check も同じ方針で、別件で追跡されています。
   - 再生する check の role の再検証。role は offer の適用時に決まり、check は `resolveRoleConflict` を通ってから記録されます。

## 6. 検証結果

### HEAD（`24f4345e8`。コードは `c1fcacf53` と同じ）

この文書の作成時に実行した結果です。

| 項目 | 結果 |
| --- | --- |
| `npm run type`（ルート） | 成功 |
| `packages/ice` の `npm test` | 2,442 件が成功、10 件は skip |
| `packages/webrtc` の `npm test` | 3,476 件が成功、194 件は skip |
| `npm run e2e`（Chrome、`057e72960`） | 77/77 件、DTLS スイート 31/31 件が成功 |
| `cd e2e && npm run firefox:record`（Firefox 157、`057e72960`） | 68 件成功、0 件失敗、9 件 skip（理由付き） |
| 受け入れテスト `restart-acceptance.test.ts` | 4/4 件が成功（10 回連続）。修正前の develop では 4 件とも失敗 |
| 受け入れテスト追加後の `packages/ice` の `npm test` | 2,446 件が成功 |

未実行: Firefox 実機での相互接続（全ポリシー、互換モード、トリクル）、候補のない answer より先に check が届く経路の Firefox E2E、実 TURN サーバーでの allocation の差し替え、webrtc の `pbt:deep`、negotiation-diff の seeds 41–80。

### 途中のリビジョンでの結果（チケットからの転記。HEAD の結果ではない）

| 対象 | 項目 | 結果 |
| --- | --- | --- |
| `c1fcacf53` の作業ツリー（10.13 節） | `packages/ice` の `pbt:deep` | 全件成功 |
| `dea080fe1` の作業ツリー（10.12 節） | `packages/webrtc` の `pbt:deep --suite leak` | 652/654 件が成功。失敗は heap seed 2 / 4 で、develop でも出る統計判定。負荷が高い 1 回目の実行では 3 shard が「vitest exited with code 1」になったが、単独と 2 回目の全体実行では通った |
| `757e68c5c` の作業ツリー（10.10 節） | 新しいテストと `nomination.test.ts` を 6 回続けて実行 | 全件成功 |
| `6e6d2d4ae` の作業ツリー（10.6 節） | negotiation-diff（seeds 11–40、各 12 steps） | regressions / divergences / hangs / transceiver state differences はすべて 0。seeds 1–10 は、それ以前のレビューで 0 |
| `e72cbd57e`（1 回目の最終承認レビュー） | Chrome / DTLS の E2E | 108 件が成功 |
| `0767eeacb`（初回レビュー） | Firefox 157 との直結確認 | ベースは 2/18、修正後は 18/18 が成功 |
| `0767eeacb`（初回レビュー） | Chrome の E2E | restart は `--retry=0` の 5 回で 10/10 が成功。全体は 71 件成功、6 件失敗（relay 関連の 6 件は、ベースでも失敗） |

- Firefox の 18/18 の条件は、3 ポリシー × `legacy` / `compatible` × 3 回です。Firefox が初回の offer を出し（werift が DTLS client）、両側とも gathering の完了後に SDP を渡しました。トリクルと、werift が初回の offer を出す構成は含みません。後者は当時、別の DTLS の不具合で失敗していました。この不具合は develop の「DTLS 1.2 HelloVerifyRequest cookie fits in 32 bytes again」で修正されています（チケット 10.9 節）。
- 移植前の別ブランチ（基準 `dc95a5a49`）では、Firefox の直結確認が 36/36、80 seeds の negotiation-diff が差分 0 でした（チケット 10.3 節）。
