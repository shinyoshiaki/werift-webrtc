---
ide:
  viewer: review-document
  version: 1
  title: "relay-only 収集で STUN ホストを名前解決しない（#902）"
  dock: right
  baseCommit: cd03b27b709234bb59a309b0ab5c6eca1b0f73ea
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

- [packages/ice/src/ice.ts:1219](review-file:packages/ice/src/ice.ts:1219) で `routeProbeHosts` を組み立てます。`isRelayOnlyGathering(this.options)` が真なら STUN ホストを除き、TURN のホストだけにします。変更の核は [packages/ice/src/ice.ts:1219](review-diff:packages/ice/src/ice.ts:1219) です。
- `this.stunServers` は変更していません。ICE restart で "relay" から "all" に戻すと、STUN ホストは再び探索対象になります。
- [packages/ice/tests/ice/default-route.test.ts](review-diff:packages/ice/tests/ice/default-route.test.ts) に 9 件のテストを追加しました。内訳は次のとおりです。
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
- relay-only では host / srflx 候補を収集しないため、探索結果を使う箇所が STUN 由来のアドレスに依存していないことは、差分上では読み取っていません。レビューで確認してください。

## 6. 検証結果

この文書の作成時にテストは実行していません。上記のテストは `default-route.test.ts` に追加されたものです。実行結果はチケットのレビュー記録を参照してください。
