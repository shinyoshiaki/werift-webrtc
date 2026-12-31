## 背景
[Perch / Roost の修正 fd9b0978](https://github.com/Just-Rice/perch/commit/fd9b0978c91f618cbea15c00a2abf09b9cf2be4e)（werift 0.25.0）では `Connection.checkComplete()` で nominated を検知し、`connect()` の完了を待たず暗号化処理を開始する workaround を追加している。

## 最新 develop での確認
`b37da4f700cdf621914b9f702703e626c9fcbc66` をチェックアウトし Node.js 24.24.0、ローカルの UDP loopback、STUN/TURN 無効、IPv4・各 1 host candidate で `Connection` の2エージェントを接続。`checkComplete()` 実行後の最初の nominated と `connect()` resolve の時刻を performance.now() で計測した（観測用ラップのみ）。10回・双方20サンプルすべてで nomination 後も待機し、差は **11.03〜19.94ms**（大半は16〜20ms）。ブラウザ/DTLS 全体の短縮量は未測定。

- [connect() scheduling loop](https://github.com/shinyoshiaki/werift-webrtc/blob/b37da4f700cdf621914b9f702703e626c9fcbc66/packages/ice/src/ice.ts#L2140-L2218) はチェックを開始して `await timers.setTimeout(20)`。その間に nomination が完了してもタイマー満了まで戻らない。
- [checkComplete()](https://github.com/shinyoshiaki/werift-webrtc/blob/b37da4f700cdf621914b9f702703e626c9fcbc66/packages/ice/src/ice.ts#L3120-L3137) は `ICE_COMPLETED` を通知するが scheduling loop を起こさない。
- [transport activation](https://github.com/shinyoshiaki/werift-webrtc/blob/b37da4f700cdf621914b9f702703e626c9fcbc66/packages/webrtc/src/negotiation/transportActivation.ts#L308-L352) は SPED 無効の場合 ICE start 完了後に DTLS を開始するため、この待機がクリティカルパスに入る。

## 期待する変更
Ta (20ms) の送信間隔自体は維持する。選択が成立したときだけ scheduler の待機を起こし、現行の connect() 完了処理（残チェックの整理、consent freshness、状態通知）を正しく実行する。単純に外部から Promise.race で完了扱いし、元の処理を残す方式は採用しない。

- 選択済みの live generation に限る。restart / close / failure 時も待機を解除し、古い世代の通知が新世代を成功させないこと。
- regular / semi-aggressive / renomination、優先度の高いペアの継続チェック、failover、trickle、ICE-lite、SPED の既存動作を壊さない。
- nomination 前のチェック送信間隔を短縮せず、バーストを増やさないこと。
- 回帰テストで実際の nomination と start 完了の間の残余待機が解消されること、restart/close のキャンセル、相互接続を確認。

## 重複確認
#928 は DTLS client の固定100ms待機と初回 ClientHello の競合。#947 / #990 は connectivity check の再送間隔と期限。#735 / #852 は nomination 方針。いずれも今回の nomination 後の scheduling 待機とは別のため独立起票する。