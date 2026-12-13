## 背景・妥当性
下流の Ekko Studio [#4003](https://github.com/EKKOLearnAI/ekko-studio/pull/4003) / [#4009](https://github.com/EKKOLearnAI/ekko-studio/pull/4009) は、answer が相手に届く前に開始された UDP connectivity check が約1.55秒で失敗し、NAT hole punching のタイミングが合わないため、end-of-candidates の削除と内部 checkStart の再実行で回避している。

2026-12-12 JST の develop (8a742f990a7b642fa4218a3eb294331388da2aa8) を静的確認:
- [ice-server/src/stun/const.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/8a742f990a7b642fa4218a3eb294331388da2aa8/packages/ice-server/src/stun/const.ts#L16-L17): RETRY_RTO=50ms。
- [ice/src/ice.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/8a742f990a7b642fa4218a3eb294331388da2aa8/packages/ice/src/ice.ts#L3439-L3456): UDP check は retransmissions=4、responseTimeout 指定なし。
- [transaction.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/8a742f990a7b642fa4218a3eb294331388da2aa8/packages/ice/src/stun/transaction.ts#L144-L147) と [retry](https://github.com/shinyoshiaki/werift-webrtc/blob/8a742f990a7b642fa4218a3eb294331388da2aa8/packages/ice/src/stun/transaction.ts#L317-L335): 初回を含む5回、50+100+200+400+800=1550msでタイムアウトする。
- 最新 develop は [failureGraceSeconds / checkListFailedForGood](https://github.com/shinyoshiaki/werift-webrtc/blob/8a742f990a7b642fa4218a3eb294331388da2aa8/packages/ice/src/ice.ts#L2227-L2231) による遅延到着チェックの猶予を持つため、接続全体が常に1.55秒で failed になるとは断定しない。

RFC 8445 §14.3 は connectivity check の RTO を MAX(500ms, Ta * N * (Num-Waiting + Num-In-Progress)) とすることを推奨する。Ta の既定50msとは区別が必要。 https://www.rfc-editor.org/rfc/rfc8445.html#section-14.3

## 対応方針
- UDP connectivity check の再送タイミングをチェックリストの負荷・遅延を踏まえた RFC 8445 の推奨に近づける。既定と設定可能性、再送数・上限を別々に検討する。
- connectivity check / gathering / consent / nomination の期限を混同せず、既存の consent (#867) と TCP の再送なしを維持する。
- end-of-candidates を削除する回避策や内部 checkStart の直接操作を前提にせず、late triggered check、ICE restart / provisional generation、close で旧タイマーが残らないことを確認する。
- 接続失敗判定の遅延・負荷増大とのトレードオフを検証し、互換性を考慮する。

## 回帰テスト
遅延した answer、高 RTT、初期パケットロス、双方の候補収集終了、遅れて届く認証済み triggered check を制御し、成功可能な UDP 経路で過早に pair が失敗しないこと、失敗経路が有限時間で終了すること、TCP/relay/consent に退行がないことを確認する。

関連 #945 (gathering の completed 誤通知)、#878/#946 (非ブロッキング gathering)、#867/#880 (consent) は別件。既存 Issue/PR 検索で同一の UDP connectivity check RTO 問題は見つからなかった。最新 develop の実行再現は未実施。