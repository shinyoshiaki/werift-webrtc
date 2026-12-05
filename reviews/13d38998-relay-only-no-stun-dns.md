---
ide:
  viewer: review-document
  version: 1
  title: "relay-only 収集で STUN ホストを名前解決しない（#902）"
  dock: right
  baseCommit: cb9e75567bde5e1161229b1bd4dae8b319517e3f
---
# relay-only 収集で STUN ホストを名前解決しない（#902）

## 1. 概要

`iceTransportPolicy: "relay"`（`IceOptions.forceTurn`）で候補を収集するとき、STUN サーバーには何も送らないのに、既定ルート探索のために STUN のホスト名（既定の `stun.l.google.com` を含む）を DNS 解決していました。今回の変更で、relay-only の世代では TURN サーバーだけを探索対象にします。これで STUN ホスト名が DNS に漏れず、解決できない STUN ホストで待たされることもなくなります。

## 2. 修正前後の流れ

<div style="display:flex;gap:16px;flex-wrap:wrap">
<svg width="330" height="190" viewBox="0 0 330 190" xmlns="http://www.w3.org/2000/svg" style="border:1px solid #888;border-radius:6px">
<text x="10" y="20" font-size="13" font-weight="bold" fill="#c0392b">Before（relay-only）</text>
<rect x="10" y="35" width="310" height="30" fill="none" stroke="#888"/><text x="20" y="55" font-size="12" fill="#888">gather → getDefaultRouteAddresses</text>
<rect x="10" y="80" width="310" height="30" fill="#fdecea" stroke="#c0392b"/><text x="20" y="100" font-size="12" fill="#c0392b">hosts = stunServers + turnServers</text>
<rect x="10" y="125" width="310" height="30" fill="#fdecea" stroke="#c0392b"/><text x="20" y="145" font-size="12" fill="#c0392b">DNS: stun.l.google.com を解決（待ち発生）</text>
</svg>
<svg width="330" height="190" viewBox="0 0 330 190" xmlns="http://www.w3.org/2000/svg" style="border:1px solid #888;border-radius:6px">
<text x="10" y="20" font-size="13" font-weight="bold" fill="#1e8449">After（relay-only）</text>
<rect x="10" y="35" width="310" height="30" fill="none" stroke="#888"/><text x="20" y="55" font-size="12" fill="#888">gather → getDefaultRouteAddresses</text>
<rect x="10" y="80" width="310" height="30" fill="#e9f7ef" stroke="#1e8449"/><text x="20" y="100" font-size="12" fill="#1e8449">routeProbeHosts = turnServers のみ</text>
<rect x="10" y="125" width="310" height="30" fill="#e9f7ef" stroke="#1e8449"/><text x="20" y="145" font-size="12" fill="#1e8449">DNS: STUN は解決しない</text>
</svg>
</div>

赤が問題のあった経路、緑が変更後の経路です。"all" ポリシーでは従来どおり STUN、TURN の順に探索します。

## 3. 主要変更

- [packages/ice/src/ice.ts:1223](review-file:packages/ice/src/ice.ts:1223) で `routeProbeHosts` を組み立てます。`isRelayOnlyGathering(this.options)` が真なら STUN ホストを除き、TURN のホストだけにします。変更の核は [packages/ice/src/ice.ts:1223](review-diff:packages/ice/src/ice.ts:1223) です。
- `this.stunServers` は変更していません。ICE restart で "relay" から "all" に戻すと、STUN ホストは再び探索対象になります。
- [packages/ice/tests/ice/default-route.test.ts](review-diff:packages/ice/tests/ice/default-route.test.ts) に 8 件のテストを追加しました。内訳は次のとおりです。
  - 既定 STUN と明示 STUN が解決されないこと
  - STUN と TURN が同一ホストなら TURN として解決されること
  - "all" ポリシーが従来どおりであること
  - IPv4 と IPv6 を併用しても STUN が解決されないこと
  - ICE restart での relay→relay、all→relay、relay→all
- [changelog.md](review-diff:changelog.md) に項目を追加しました。

## 4. 判断理由

`stunServers` を空にする案は採りませんでした。`Connection.stunServers` の公開状態が変わり、restart で "all" に戻したときに復元が必要になるためです。探索対象のホスト一覧だけを絞れば、影響は既定ルート探索に限られます。

## 5. 確認してほしい点・リスク

- 公開 API の変更はありません。変わるのは relay-only 時の DNS 解決だけです。
- STUN と TURN が同じホストの場合、TURN 側で解決されます。これはテストで確認しています。
- relay-only では `defaultRoutes` の利用者（host 候補の local preference と wildcard / representative STUN クエリの選別）が `localStunPromises` と `!gatherRelayOnly` ブロックの中だけにあり、relay-only では使われない、とチケットの調査にあります。この点は差分だけからは読み取れないので、[packages/ice/src/candidateGatherer.ts](review-file:packages/ice/src/candidateGatherer.ts) で確認してください。
- 採らなかった案: relay-only ではルート探索自体を省く方法です。ネットワーク副作用はさらに減りますが、TURN ホストの探索を残して `all` との意味をそろえました。求められれば切り替えられます。

## 6. 検証結果

HEAD `cb9e75567` で次を実行しました（`packages/ice`）。

- `npx vitest run tests/ice/default-route.test.ts tests/ice/restart-gather-options.test.ts tests/ice/turn.test.ts`: 3 ファイル、49 件すべて成功
- `npm run type`: エラーなし

次は今回実行していません。`npm test` 全体、webrtc 層のテスト（`iceRestartConfigMatrix.test.ts`、`iceGatheringMultiNic.test.ts`）、`npm run format`、`npm run doc:check` です。
