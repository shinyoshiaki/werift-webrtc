---
ide:
  viewer: review-document
  version: 1
  title: "werift 起点の ICE restart と Firefox: answer 前の check の引き継ぎ"
  dock: right
  baseCommit: c1fcacf530379165ce0c070605303c2178a121bc
---
# werift 起点の ICE restart で Firefox への送信が止まる不具合の修正

## 1. 概要

answer の適用前に新しい ufrag 宛てに届いた connectivity check を、restart の commit 後に再生するようにしました。修正前はこの check から学んだ内容が commit で消えていました。Firefox の restart answer には候補がなく、成功した check も再送されないため、werift は新しい generation の pair を作れず、Firefox へ RTP も DataChannel も送れませんでした。

変更は ICE 層の内部に閉じています。`Connection` の公開 API と `iceBase.ts` は変えておらず、SDP の出力も変わらない想定です。比較範囲はベースの `develop`（`f6a886755`、マージ済み）から HEAD の `c1fcacf53` までです。

レビューは `c1fcacf53` で最終承認されました（再レビュー 1 回目）。前回版（`8452f17e4`）の後に、8 回目のレビュー指摘への対応が入っています（3.7 節）。それより前の版との差は次のとおりです。

- 入ってくる check の照合を transport 単位にしました。TCP socket に届いた check が同じアドレスの UDP 候補と pair になる問題を直しています（3.7 節）。
- debug ログから ICE password をすべて外しました（3.7 節）。
- `develop` の v0.29.1 リリースを取り込みました。この変更の項目は `## Unreleased` に残っており、`## v0.29.1` の節には入っていません（5 節の 1）。

前々回版（`757e68c5c`）からの差は次のとおりです。

- 同じ ufrag / password で stage し直すと、受信済みの check が消えていました。`setAside` に残して戻すようにしました（3.6 節）。
- `learnPeerReflexive` が transport を見ずに既存候補と照合していました。UDP と TCP が同じアドレスで混ざる場合に別候補として扱います（3.6 節）。
- debug ログから ICE password を外しました（3.6 節）。

- carried check や early check の再生中に restart が起きると、古い `connect()` が次の generation の early check を消していました（2.3 節）。
- pranswer で check を始めた generation の受信済み check が、commit で引き継がれていませんでした。候補のない final answer と、check を再送しない相手の組み合わせで、checklist が空のまま失敗します。今は引き継ぎます。置換 pranswer では、置き換えられた資格情報の check を捨てます（3.5 節）。

**マージ前に確認してください。** **現行コードでは Firefox の実機確認をしていません**（6 節）。changelog の項目は `## Unreleased` にあります（5 節の 1、チケット 10.8 節・10.13 節）。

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
<rect x="372" y="154" width="340" height="78" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="171" fill="var(--review-fg)" font-size="12" text-anchor="middle">restart() → provisionalChecklist.end()</text><text x="542" y="187" fill="var(--review-fg)" font-size="12" text-anchor="middle">checkList / earlyChecks は空</text><text x="542" y="203" fill="var(--review-fg)" font-size="12" text-anchor="middle">end() の前に endedStagedChecks へ退避</text><text x="542" y="219" fill="var(--review-fg)" font-size="12" text-anchor="middle"></text>
<rect x="372" y="242" width="340" height="46" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="259" fill="var(--review-fg)" font-size="12" text-anchor="middle">commitLocalCredentials(ufrag)</text><text x="542" y="275" fill="var(--review-fg)" font-size="12" text-anchor="middle">ufrag 一致なら carriedChecks へ移す</text>
<rect x="372" y="298" width="340" height="62" rx="6" fill="var(--review-surface)" stroke="var(--review-success)" stroke-width="1.5"/><text x="542" y="315" fill="var(--review-fg)" font-size="12" text-anchor="middle">connect()</text><text x="542" y="331" fill="var(--review-fg)" font-size="12" text-anchor="middle">answer の remote ufrag を照合して再生</text><text x="542" y="347" fill="var(--review-fg)" font-size="12" text-anchor="middle">checkIncoming() → prflx pair を作る</text>
<line x1="372" y1="386" x2="100" y2="386" stroke="var(--review-success)" stroke-width="1.5" /><path d="M100 386 l8 -4 v8 z" fill="var(--review-success)"/><text x="236" y="380" fill="var(--review-success)" font-size="12" text-anchor="middle">④ triggered check（USE-CANDIDATE）</text><text x="542" y="391" fill="var(--review-success)" font-size="12" text-anchor="middle">nominated → RTP / DataChannel 再開</text>
<text x="365" y="414" fill="var(--review-muted)" font-size="11" text-anchor="middle">緑 = 修正で変わった箇所 ／ 灰 = 変更なし</text>
</svg></div>

図の要点は次のとおりです。

- 分かれ目は `restart()` です。修正前は `provisionalChecklist.end()` が、staged generation の受けた内容をすべて捨てていました。
- 修正後は check そのもの（`[Message, Address, Protocol]`）を残し、`connect()` で通常の `checkIncoming()` に渡します。prflx 候補の学習と triggered check は既存の経路が担います。
- werift 側で commit を起こすのは [packages/webrtc/src/transport/ice.ts:621](review-file:packages/webrtc/src/transport/ice.ts:621) の `restart()` と、直後の `commitLocalCredentials()` です。このファイルは変更していません。

チケット 10.1 節の調査では、ログ出力で処理が遅れ、Firefox の check が commit の後に届いた回は成功しました。トリクルでも、Firefox が新しい候補を送るため修正前から成功しています。

### 2.2 再指名の保持（レビューで見つかった、このブランチ内の不具合）

develop にあった不具合ではありません。この変更の途中版（`6c6a8b687`）の保存規則にあった問題です。controlling peer が answer の前に A=1、B=2、A=3 の順で再指名すると、A=3 が捨てられました。controlled 側の werift は `remoteNomination` が最大の経路を選ぶため、peer が選んだ A ではなく B を選ぶおそれがありました。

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

同じ入力に対する `rememberStagedCheck` の保存値の比較です。赤が問題の箇所、緑が修正後の結果です。

変更は [packages/ice/src/provisional.ts:709](review-diff:packages/ice/src/provisional.ts:commit:6e6d2d4ae:709) の比較です。保存済みの値が新しい値より大きいときだけ、新しい check を捨てます。値が同じなら新しい check に置き換えます。通常の check の値は 0、`USE-CANDIDATE` だけの check の値は 1 です（[packages/ice/src/internal/checkMessages.ts:44](review-file:packages/ice/src/internal/checkMessages.ts:44)）。

commit の直後は、triggered check が先に成功した B が一時的に選ばれることがあります。その後 A の check が成功すると、通常の renomination の規則で A に移ります。テストは両経路の check の完了を待ってから判定します。

### 2.3 再生中の restart（最終レビュー前の指摘）

carried check の再生ループは、SPED を使わなくても `await maybeSendSpedFallback()` で処理を譲ります。この間に `restart()` か `restartRemote()` が走っても、古い `connect()` はそのまま進んでいました。early check の再生ループにも同じ穴がありました。チケット 10.7 節は、後者を develop の SPED 対応で入ったものと記録しています。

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

同じ割り込みに対する比較です。赤が問題の経路、緑が修正後の経路です。

追加したのは、2 つのループの各 `await` の直後にある `ended.aborted` の確認です。carried check 側は [packages/ice/src/ice.ts:1964](review-diff:packages/ice/src/ice.ts:commit:d6f6d3049:1964)、early check 側は [packages/ice/src/ice.ts:1979](review-diff:packages/ice/src/ice.ts:commit:d6f6d3049:1979) です。`ended` は `connect()` の開始時の generation の abort signal で、後続の待機と同じく [packages/ice/src/ice.ts:1920](review-file:packages/ice/src/ice.ts:1920) で取得します。relay の分岐には `await` がないため、確認を足していません。

## 3. 主要変更

### 3.1 check の記録（`provisional.ts`）

- [packages/ice/src/provisional.ts:578](review-diff:packages/ice/src/provisional.ts:commit:0767eeacb:578): 応答対象の check を `receivedChecks` に記録します。記録位置は `allows()` と remote ufrag の判定より後です。除外されるソケットの check や、既知の remote ufrag と異なる check は残りません。
- [packages/ice/src/provisional.ts:688](review-diff:packages/ice/src/provisional.ts:commit:0767eeacb:688): `rememberStagedCheck` は上限を 32 件（`MAX_CARRIED_CHECKS`）にします。pranswer がない時点では相手の ufrag が分からないため、次の規則で正しい check が押し出されるのを防ぎます。
  - 送信元 ufrag、アドレス、ソケットが同じ check は、新しいもので置き換えます。
  - ただし、保存済みの check の指名の値が新しい check より大きい場合は置き換えません（2.2 節。この条件は `6e6d2d4ae` で変えたため、上のリンクが開く初版の差分とは異なります）。
  - 満杯なら、最も多くの件数を持つ送信元 ufrag の最古の 1 件を捨てます。

### 3.2 引き継ぎの受け渡し（`ice.ts`）

check は `receivedChecks` → `endedStagedChecks` → `carriedChecks` の順に移ります。

- [packages/ice/src/ice.ts:770](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:770): `restart()` は `end()` の前に記録を退避します。pranswer で checks を始めた（`started`）generation も対象です（5 回目のレビュー指摘で対象外をやめました。チケット 10.10 節）。置換 pranswer では、置き換えられた資格情報で届いた check を `setRemoteParams` が捨てます。同じ資格情報で stage し直した generation は、`setAside` に残した check を取り戻します（6 回目のレビュー指摘、チケット 10.11 節）。
- [packages/ice/src/ice.ts:983](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:983): `commitLocalCredentials()` は、退避した ufrag が commit する ufrag と一致し、`earlyChecksDone` が false のときだけ `carriedChecks` に移します。
- [packages/ice/src/ice.ts:1946](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:1946): `connect()` は通常の `earlyChecks` より先に再生します。送信元が answer の remote ufrag と一致しない check は捨てます。
- 再生した check には、early check と同じく `settleSpedUnconfirmed` と `maybeSendSpedFallback` を適用します（[packages/ice/src/ice.ts:1961](review-diff:packages/ice/src/ice.ts:commit:6e6d2d4ae:1961)）。restart は SPED runtime を reset するため、新しい generation でも SPED が動きます。session が fallback になっていれば、再生で学んだ経路へ handshake の flight を直送します。
- 再生中に generation が終わると、`connect()` は `IceRestartedError` などの `connectError()` で抜けます（2.3 節）。
- 破棄する経路は、置き換えの offer（[packages/ice/src/ice.ts:942](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:942)）、`restartRemote()`（[packages/ice/src/ice.ts:914](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:914)）、`close()`（[packages/ice/src/ice.ts:2308](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:2308)）です。次の `restart()` も `carriedChecks` を空にします。rollback は staged generation を先に捨てるため、退避する対象がありません。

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

### 3.5 pranswer で始めた generation の引き継ぎ（5 回目の指摘）

pranswer で check を始めた（`started`）generation は、これまで引き継ぎの対象外でした。`nominationHint` は既存の pair を優先するだけで pair を作らないため、final answer に候補がなく、相手が成功済みの check を再送しないと、live の checklist が空のままになっていました。

- [packages/ice/src/ice.ts:773](review-diff:packages/ice/src/ice.ts:773): `restart()` は `started` かどうかに関わらず、staged generation の check を退避します。nomination は従来どおり `nominationHint` が決めます。controlling 側は provisional で選んだ経路を nominate し、controlled 側は引き継いだ USE-CANDIDATE の経路を選びます。
- [packages/ice/src/provisional.ts:189](review-diff:packages/ice/src/provisional.ts:189): `setRemoteParams` は、最初の pranswer では保存済みの check のうちその remote ufrag から届いたものだけを残します。置換 pranswer（ufrag かパスワードが変わる）では、保存済みの check をすべて捨てます。
- テストは [packages/ice/tests/ice/restart-early-checks.test.ts:306](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:306)（controlling 側が候補なしの final answer で provisional と同じ 5-tuple を選ぶ）、[packages/ice/tests/ice/restart-early-checks.test.ts:344](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:344)（controlled 側が a の nominate した経路を選ぶ）、[packages/ice/tests/ice/restart-early-checks.test.ts:377](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:377)（置換 pranswer の資格情報の分離）の 3 件です。共通の準備は [packages/ice/tests/utils.ts:4816](review-file:packages/ice/tests/utils.ts:4816) の `createPranswerCheckedBeforeFinalAnswer` などです。`nomination.test.ts` の「空の checklist で待つ」テストは、`forgetStagedChecks` で引き継ぐ check がない状態にそろえました。
- 注意: チケット 5 章の「pranswer の経路は今の挙動を変えない」は、引き継ぐ check についてだけ変わります。

### 3.6 stage し直しでの check の復元と周辺の修正（6 回目の指摘、チケット 10.11 節）

offer A を適用した後に `restartIce()` + `createOffer()` で B を stage し、そのあと answer A が届くと、webrtc 層の `discardUnappliedLocalRestart` が A を stage し直します。修正前は B を stage した時点で A の `receivedChecks` が捨てられ、A の commit で引き継ぐ check がありませんでした。

- [packages/ice/src/provisional.ts:121](review-diff:packages/ice/src/provisional.ts:121): `setAside` に、stage の置き換えや `discardStagedLocalCredentials` で外れた generation の check を最大 2 generation（それぞれ 32 件まで）残します。`stage()` は同じ ufrag と password のときだけ取り戻し、ほかの資格情報は空から始めます。
- [packages/ice/src/provisional.ts:153](review-diff:packages/ice/src/provisional.ts:153): `endKeepingChecks()` が退避、`reset()` が `setAside` も捨てます。`restart()`、`restartRemote()`、`close()`、`discardStaged…` 以外の終了は `reset()` を使い、古い check は残りません（[packages/ice/src/ice.ts:776](review-diff:packages/ice/src/ice.ts:776)）。上限 2 は、webrtc 層が持つ generation が 3 つ（適用済み offer、最新の offer、最新の answer）で、stage されていないものが最大 2 つだからです。
- [packages/ice/src/ice.ts:3771](review-diff:packages/ice/src/ice.ts:3771): `learnPeerReflexive` は host / port に加えて transport も比べます。TCP の候補には `remoteTcpTypeForIncoming` の tcptype を付け、`checkIncoming` と同じ形にします。
- [packages/ice/src/ice.ts:1936](review-diff:packages/ice/src/ice.ts:1936): `earlyChecks` のログは password の代わりに ufrag を出します。`setRemoteParams` のログからも remote password を外しました。
- leak probe の `ice.carriedChecks` に `setAside` を加えました（[packages/webrtc/tests/pbt/leak/leakProbe.ts](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts)）。
- 新しいテスト 2 件は [packages/ice/tests/ice/restart-early-checks.test.ts](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts) にあります。B を stage して捨て、A を stage し直すと check が戻る場合と、閉じた relay 上で UDP と TCP の check が別の prflx 候補になる場合です。共通の準備は [packages/ice/tests/utils.ts](review-diff:packages/ice/tests/utils.ts) の `commitWithCarriedChecks` / `stagedCheckMessage` / `closedRelayProtocol` です。

対応しなかった指摘（チケット 10.11 節）: pranswer の後に remote ufrag が変わる場合（forking など）の check と、再生する check の ICE-CONTROLLING / ICE-CONTROLLED の再検証です。前者は changelog に書いた仕様どおりで Firefox は pranswer を使いません。後者は role が offer 適用時に決まり、記録前に `resolveRoleConflict` を通るためです。どちらもベースからの回帰ではありません。

### 3.7 transport 単位の照合と password のログ（8 回目の指摘、チケット 10.13 節）

TCP socket に届いた check が、同じアドレスの UDP 候補（signaling されたものを含む）と pair になりえました。修正前の `ensureIncomingPair` は host と port だけで remote candidate を探していたためです。RFC 8445 §5.1.1 では transport が違えば別の候補です。

- [packages/ice/src/ice.ts:3753](review-diff:packages/ice/src/ice.ts:3753): 新しい `remoteCandidateAt(addr, protocol)` が、host / port に加えて socket の transport も比べて remote candidate を探します。
- [packages/ice/src/ice.ts:3641](review-diff:packages/ice/src/ice.ts:3641): `ensureIncomingPair` はこれを使います。UDP 候補しか知らないアドレスから TCP socket に check が届くと、新しい TCP の prflx 候補（tcptype は active）と pair になります。
- [packages/ice/src/ice.ts:3780](review-diff:packages/ice/src/ice.ts:3780): `learnPeerReflexive` も同じ関数で照合します。3.6 節で入れた個別の照合を置き換えたものです。
- password のログ: check の "response received" / "failure case"、"Triggered Checks" のログから `localPassword` / `remotePassword` を外しました（[packages/ice/src/ice.ts:3103](review-diff:packages/ice/src/ice.ts:3103)、[packages/ice/src/ice.ts:3697](review-diff:packages/ice/src/ice.ts:3697)）。3.6 節の分と合わせて、`packages/ice/src` のログに password は出ません。
- コメントを `provisionalChecklist.reset()` に合わせ、`setAside` も restart で捨てることを書きました（[packages/ice/src/ice.ts:740](review-diff:packages/ice/src/ice.ts:740)）。
- テスト: [packages/ice/tests/ice/tcp.test.ts:339](review-diff:packages/ice/tests/ice/tcp.test.ts:339) は、相手の UDP 候補を知る agent の TCP socket に同じアドレスから check を送り、UDP 候補ではなく TCP の prflx と pair になることを確かめます。[packages/ice/tests/ice/restart-early-checks.test.ts](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts) では、stage と check の投入を Act に移しました。
- changelog: transport 単位の照合とログの password を、`## Unreleased` に別の項目として足しました（[changelog.md:9](review-file:changelog.md:9) 付近）。

対応しなかった指摘（チケット 10.13 節。どれもベースからの回帰ではありません）:

- pranswer の後に最終 answer の remote ufrag が変わる場合（forking など）。changelog に仕様として書いてあり、Firefox は pranswer を使いません。
- 非 SPED の carried check の MESSAGE-INTEGRITY 検証。現行 generation の check も同じ方針で、別件で追跡されています。
- TURN の再 gather が終わる前に `connect()` が始まる場合。古い relay の protocol は gather の開始時に同期的に外れるので、その relay に届いた check は prflx の学習だけになります。実 TURN サーバーでは確認していません。

### 3.3 閉じた TURN allocation の扱い

commit で TURN allocation が差し替わると、その allocation では応答できません。この場合は [packages/ice/src/ice.ts:3743](review-diff:packages/ice/src/ice.ts:commit:0767eeacb:3743) の `learnPeerReflexive` が相手のアドレスだけを prflx 候補にし、現在のソケットから確認します。旧 pair への指名は引き継ぎません。

チケット 10.2 節には「今も使っているソケットに届いたものだけを再生する」とだけあり、この relay の分岐は書かれていません。`checkIncoming()` で再生しないという意味では一致しますが、アドレスは学習される点に注意してください。

### 3.4 テスト、リーク監視、changelog

- [packages/ice/tests/ice/restart-early-checks.test.ts:12](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:commit:0767eeacb:12): 初版で 7 ケースを追加しました。内容は、主ケース（nominate と双方向のデータ）、置き換えの offer、rollback、別の remote ufrag、別 ufrag の check 64 件による容量超過、指名の保持、閉じた relay です。
- [packages/ice/tests/utils.ts:4547](review-diff:packages/ice/tests/utils.ts:commit:0767eeacb:4547): 共通の Arrange です。`b` は check を終えたあと再送せず指名を待ち、answer は使える候補を持ちません。`incomingCheckTimeout` は 1 秒です。
- [packages/ice/tests/ice/restart-early-checks.test.ts:184](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:commit:6e6d2d4ae:184): 再指名の 3 ケースを追加し、合計 10 ケースになりました。大きい値での置換、小さい値や通常の check で消えないこと、commit 後に A が選ばれることを確かめます。共通の準備は [packages/ice/tests/utils.ts:4689](review-file:packages/ice/tests/utils.ts:4689) の `createRenominatedBeforeAnswer` です。
- [packages/ice/tests/ice/restart-early-checks.test.ts:256](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:commit:d6f6d3049:256): 再生中の `restart` / `restartRemote` の 2 ケースを追加し、合計 12 ケースになりました。古い `connect()` が `IceRestartedError` で終わること、次世代の early check が残ること、その check から接続してデータが流れることを確かめます。共通の準備は [packages/ice/tests/utils.ts:4749](review-file:packages/ice/tests/utils.ts:4749) の `interruptCarriedReplay` と [packages/ice/tests/utils.ts:4785](review-file:packages/ice/tests/utils.ts:4785) の `checkNextGenerationBeforeAnswer` です。
- [packages/ice/tests/sped/restart.test.ts:391](review-diff:packages/ice/tests/sped/restart.test.ts:commit:6e6d2d4ae:391): 再生した check の経路へ fallback の flight を直送するテストを追加しました。テストは fallback への移行を直接起こし、mock の `Protocol` で送信を記録します。実際の DTLS と組み合わせた restart ではありません。
- [packages/webrtc/tests/pbt/leak/leakProbe.ts:491](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts:commit:0767eeacb:491): leak probe に `ice.carriedChecks` を追加しました。`endedStagedChecks` の件数も合算します。
- [changelog.md:7](review-file:changelog.md:7): この変更の項目です。`## Unreleased` → `### 🐛 Bug Fixes` にあります（5 節の 1）。

ICE の行番号付き diff リンクは、コミットを固定しています。`0767eeacb` が初版、`6e6d2d4ae` が再指名と SPED の指摘への対応、`d6f6d3049` が再生中の restart への対応です。行番号は各コミット時点のものです。HEAD の ICE ソースには途中の develop マージも入っているため、固定した行番号は HEAD の行番号と一致しない場合があります。

## 4. 判断理由

- **check を再生する方式（チケットの案 1）**: 初回接続の early check と同じ `checkIncoming()` を通るため、prflx の学習、triggered check、指名の反映を作り直さずに済みます。
- **provisional の prflx 候補を live に移す方式（案 2）は不採用**: answer が届くまで remote ufrag が分からず、live の pair が持つ ufrag 照合の条件と整合させる処理が必要になります。
- **タイマーでの再送や Firefox だけの分岐は不採用**: チケットが対症療法として除外しています。原因は werift が受信内容を捨てることにあります。
- **`started` の generation も引き継ぐ**: 当初は `nominationHint` に任せて除外していました。しかし `nominationHint` は既存の pair を優先するだけで pair を作らないので、候補のない final answer と check を再送しない相手の組み合わせでは接続できませんでした。今は check も引き継ぎ、nomination は引き続き `nominationHint` が決めます（チケット 10.10 節）。
- **stage し直しで check を戻す方式**: 戻す条件は ufrag と password の両方の一致にしました。別の資格情報へ check を移すと、古い generation の check が新しい checklist に入るためです。保持数を 2 generation × 32 件に固定し、leak probe で監視します。
- **webrtc の negotiation case は追加しない**: werift 同士の answer には候補が入るため再現しません。他実装の SDP の形を `tests/negotiation/cases` で作ることも禁止されています（チケット 10.2 節）。

詳しい調査記録は [docs/tickets/TICKET-ticket-bfc84a9e-9ca3-4900-8210-00854f576265.md:107](review-file:docs/tickets/TICKET-ticket-bfc84a9e-9ca3-4900-8210-00854f576265.md:107) 以降にあります。

## 5. レビュアーが確認すべき点とリスク

1. **changelog の節（修正済み）**: この変更の項目は [changelog.md:7](review-file:changelog.md:7) の `## Unreleased` → `### 🐛 Bug Fixes` にあり、changelog には 1 か所だけです。`v0.29.1` の節（[changelog.md:11](review-file:changelog.md:11)）と `v0.29.0` の節（[changelog.md:31](review-file:changelog.md:31)）には入っていません。develop が v0.29.1 をリリースしましたが、項目は Unreleased にあります。`v0.29.0` タグ（`36f413e62`）にも、この項目はありません。

   経緯: `e72cbd57e` で一度 `## Unreleased` に置いたが、develop が v0.29.0 をリリースしたときに同じ見出しを `## v0.29.0` に変えたため、develop のマージで項目が公開済みの節に入っていた。その後、先頭に `## Unreleased` を作り直して項目を移した（チケット 10.8 節）。チケット 10.4 節の「`## Unreleased` へ移した」は v0.28.0 のときの記録で、10.8 節がその後の状態を記録している。
2. **Firefox の確認は現行コードより前の結果**: チケットの目的は Firefox との相互接続ですが、直結確認の後に `ice.ts` と `provisional.ts` を変えています。18/18 の対象は `0767eeacb` です。チケット 9 章はすべてチェック済みですが、一部は移植前の結果に基づきます（10.4 節）。
3. **再指名の途中経過**: commit 直後に B が一時的に選ばれ、その後 A に移ることがあります。確認はテスト内の ICE agent 同士で、実際の controlling peer との再指名は試していません。
4. **32 件の上限が守る範囲**: 1 つの誤った ufrag からの大量の check は、別の ufrag の check を押し出しにくい作りです。一方、全送信元が 1 件ずつで満杯の場合は、先に登録された送信元の check から落ちます。テストが確かめているのは、1 つの別 ufrag から 64 件届く場合です。
5. **挙動の変化**: answer の前に check を受けた restart では、commit 後の checklist に prflx の pair が加わります。answer に候補がある相手でも同じです。再生時には SPED の fallback flight を直送することもあります。commit 時に `nominated` を捨て、再指名まで送信しない仕様は変えていません。
6. **relay の分岐のテスト**: テストは `carriedChecks` に偽の relay `Protocol` を直接入れています。実際の TURN サーバーで allocation が差し替わる流れは通していません。
7. **再生中の restart のテスト範囲**: 追加した 2 ケースは、carried check の再生中に割り込みます。通常の early check のループに足した確認には、専用のテストを追加していません。差分を読んで確認してください。
8. **別件の DTLS 不具合**: werift が初回の offer を出し、Firefox が DTLS client になる構成では、HelloVerifyRequest に Firefox が `decode_error` を返します。ベース `7ca1d86aa` でも再現すると報告されています（現行の develop での再確認は記録にありません）。この差分は dtls に触れていません。別チケットでの調査が推奨されています。

## 6. 検証結果

対象リビジョンごとに分けます。「この文書の作成時」以外は、レビュー記録、チケット、CI 履歴からの転記で、再実行していません。

### HEAD（`c1fcacf53`）

この文書の作成時には、テストを再実行していません。次はチケット 10.13 節の記録からの転記です。

| 項目 | 結果 |
| --- | --- |
| `packages/ice` の `npm test` | 2,442 件が成功 |
| `packages/webrtc` の `npm test` | 3,476 件が成功 |
| `npm run type` | 成功 |
| `packages/ice` の `npm run pbt:deep` | 全件成功 |
| `npm run format` | 実行済み（関係のない 3 ファイルの変更は戻した） |

未実行: Firefox 実機での相互接続（現行 HEAD、全ポリシー、トリクル）、候補のない answer より先に check が届く経路の Firefox E2E、実 TURN サーバーでの allocation の差し替え、transport 照合の変更後の Chrome E2E、negotiation-diff の seeds 41–80、webrtc の `pbt:deep`（直近の leak 検査は `8452f17e4` で実施。後続は ice の変更のみ）。

### 前回版（`8452f17e4`。参考。HEAD の結果ではない）

次はチケット 10.11 / 10.12 節の記録からの転記です。

| 項目 | 結果 |
| --- | --- |
| `packages/ice` の `npm test` | 2,441 件が成功 |
| `packages/webrtc` の `npm test` | 3,476 件が成功 |
| `npm run type` | 成功 |
| `packages/webrtc` の `pbt:deep --suite leak` | 652/654 件成功。失敗は heap seed 2 / 4 で、develop でも出る統計判定 |

### 前回版（`757e68c5c`。参考。HEAD の結果ではない）

次はチケット 10.10 節の記録からの転記です。

| 項目 | 結果 |
| --- | --- |
| `packages/ice` の `npm test` | 2,438 件が成功 |
| 新しいテストと `nomination.test.ts` を 6 回続けて実行 | 全件成功 |
| `packages/webrtc` の `npm test` | 3,476 件が成功 |
| `npm run type` | 成功 |
| `packages/ice` の `npm run pbt:deep` | 30,800 件すべて成功 |
| 修正前のコード（`started` の除外と `setRemoteParams` を戻したもの）での新しい 3 テスト | 3 件とも失敗 |

未実行: Firefox 直結の全マトリクスとトリクル、実 TURN サーバーでの allocation の差し替え、negotiation-diff の seeds 41–80、webrtc の `pbt:deep`。

### 前々回版（`d6f6d3049`。参考。HEAD の結果ではない）

| 実行者 | 項目 | 結果 |
| --- | --- | --- |
| この文書の作成時 | `packages/ice` で `npx vitest run`（`tests/ice/restart-early-checks.test.ts`、`tests/ice/provisional.test.ts`、`tests/sped/restart.test.ts`） | 3 ファイル、35 件がすべて成功 |
| この文書の作成時 | `packages/ice` で `npm run type` | 成功 |
| 最終承認レビュー | `packages/ice` の全テスト | 2,419 件が成功、10 件は skip |

最終承認レビューでは、ICE の型検査は共有キューの順番待ちで実行されていません。上の型検査は、この文書の作成時に実行したものです。

### 3 回目の指摘への対応時（チケット 10.7 節。基準 `21f075dbc` に修正を加えた状態）

- `packages/ice` 2,419 件、`packages/webrtc` 3,428 件が成功し、`npm run type` も成功しました。`npm run format` も実行しています。
- 再生中の restart の 2 ケースは、修正前の `21f075dbc` では `earlyChecksDone` が true になって失敗すると記録されています。この文書の作成時には再現していません。

### 前回版のリビジョン（参考。HEAD の結果ではない）

| 対象 | 項目 | 結果 |
| --- | --- | --- |
| `6e6d2d4ae` | 2 回目の承認レビュー: `packages/ice` の全テスト | 2,415 件が成功、10 件は skip |
| `6e6d2d4ae` | 同上: ICE deep property search | 30,800 件が成功 |
| 10.6 節の作業ツリー | `packages/webrtc` の全テスト、`npm run type` | 3,322 件が成功、型検査も成功 |
| 10.6 節の作業ツリー | negotiation-diff（`b925ad42d` と比較、seeds 11–40、各 12 steps） | regressions / divergences / hangs / transceiver state differences はすべて 0 |

negotiation-diff の seeds 1–10 の 0 件は、さらに前のレビューの結果です。seeds 41–80 は実行していません。

### 追加修正より前のリビジョン（参考。HEAD の結果ではない）

| 対象 | 項目 | 結果 |
| --- | --- | --- |
| `e72cbd57e` | 自動 CI の `npm run ci`（チケットの CI 履歴にある記録はこの 1 件） | 成功 |
| `e72cbd57e` | 1 回目の最終承認レビュー: Chrome / DTLS E2E | 108 件が成功 |
| `e72cbd57e` | 同上: WebRTC deep search | fuzz / model / scenario と leak の構造検査は成功。heap slope の seed 2 / 4 は失敗し、develop でも同じ seed が失敗 |
| `0767eeacb` | 初回レビュー: Firefox 157 の直結確認 | ベースは 2/18、修正後は 18/18 が成功 |
| `0767eeacb` | 同上: Chrome の E2E | restart は `--retry=0` の 5 回で 10/10 が成功。全体は 71 件成功、6 件失敗（失敗した relay 関連はベースでも失敗） |

- Firefox の 18/18 の条件は、3 ポリシー × `legacy` / `compatible` × 3 回で、Firefox が初回の offer を出し（werift が DTLS client）、各側が gathering の完了後に SDP を渡す方式です。トリクルと、werift が初回の offer を出す構成は含みません。
- heap slope の seed 2 / 4 は、初回レビューの単独再実行ではベースと変更後の両方で成功しました。後のレビューやチケット 10.4 節（develop でも失敗）と異なるため、結果が安定しない検査として扱ってください。
- 移植前の別ブランチ（基準 `dc95a5a49`）では、Firefox の直結確認が 36/36、80 seeds の negotiation-diff が差分 0 でした（チケット 10.3 節）。

### HEAD で結果の記録を確認できなかったもの

Firefox の直結確認（全ポリシー・互換モード・トリクル）、実 TURN サーバーでの allocation の差し替え、Chrome の E2E、WebRTC の deep property search、80 seeds 全体の negotiation-diff です。Firefox の一時 harness はチケットが指す場所になく、再実行できなかったと 10.6 節に記録されています。チケットの CI 履歴にある `npm run ci` の記録は、`e72cbd57e` の 1 件だけです。
