## 背景・目的
関連PR: #937

単一のUDPリスナーで多数のDTLSクライアントを多重化する場合、送信元アドレスの検証が完了するまではクライアントごとの DtlsServer / association を生成せず、リスナーでステートレスに HelloVerifyRequest (HVR) を処理したい。

develop (ddbf9ab) の DTLS 1.2 サーバーは association 内部の cookieSecret で生成したCookieのみを受理する。外部リスナーで検証済みの ClientHello をそのまま渡せないため、拡張APIの追加は妥当。DTLS 1.3 の addressValidation オプションをそのまま流用してDTLS 1.2の検証を無効化することは本タスクの目的ではない。

## #937 の課題
- verifyHelloVerifyCookie で検証のみを差し替える一方、空Cookieや拒否されたCookieへの HVR (flight2) は内部秘密鍵で生成する。外部検証器が内部Cookieを受理しない場合は再チャレンジが繰り返される。
- CH2の再送でも検証器を呼ぶため、単回使用の検証や短い有効期限ではFlight4の再送を妨げる場合がある。
- 現行テストは主にFlight4到達を確認するもので、実際の外部HVRとのハンドシェイク完了や例外時の動作が未検証。

## 修正方針
1. DTLS 1.2 専用の明示的な外部検証モードを設ける。最小構成では #937 の同期 verifyHelloVerifyCookie(cookie, context): boolean を利用し、外部リスナーが HVR の生成・再チャレンジを担当する。外部モードで空Cookie/不正Cookieを受信した場合は association をcommitせず破棄し、内部秘密鍵による HVR を生成しない。
2. もし DtlsServer 自身による再チャレンジもサポートする場合は、Cookie生成・検証を一体として提供する専用Providerを採用し、空Cookieと拒否時のHVRにも同一Providerを使う。検証専用APIと内部生成を暗黙に混在させない。APIの最終形は実装時に既存オプションとの整合性を確認する。
3. 検証コンテキストとして既存の cookiePeerKey(replyTo) と再構成済みClientHello bodyを渡し、送信元アドレス、ClientHelloパラメータとの結合、Cookie期限・鍵ローテーション、再送時の再検証に関する契約を文書化する。Cookieを除外した正規化が必要な方式については生成側と検証側で一致させる。
4. 検証結果は厳密に true の場合だけ受理する。例外、非boolean値（誤って渡されたPromise等）を成功扱いせず、例外が未処理のまま漏れないようにする。コールバックによるBuffer変更がハンドシェイク処理に影響しないよう、必要に応じてコピーを渡す。
5. 検証成功前に association の暗号パラメータ確定、送信先pin、Flight4送信を行わない。既存のpeer identity policy、generation/close処理を維持する。再送は既存のキャッシュ済みFlight4を利用し、検証済みの正当なCH2再送に対応する（検証器の再送契約を明記し、安易に未検証の別ClientHelloを受け入れない）。
6. オプション未指定時は現在の内部HMAC Cookie方式とHVR動作を維持する。DTLS 1.3、WebRTCの既存の認証・fingerprint検証に変更を加えない。

## 変更対象
- packages/dtls/src/socket.ts (Options、公開API)
- packages/dtls/src/server.ts (ClientHello / Cookie 検証とcommit)
- packages/dtls/src/flight/server/flight2.ts (生成Providerも採用する場合)
- packages/dtls/tests/e2e/、公開APIドキュメント、changelog.md

## 受け入れ条件
- 実際のUDPリスナーで外部HVRを生成し、正しいCookieのCH2を渡した後、DTLS 1.2ハンドシェイクとアプリケーションデータ通信が完了する。
- 外部モードで空Cookie、拒否Cookie、送信元またはClientHelloパラメータ不一致のCookie、検証器の例外/不正な返り値を受理せず、commit/Flight4/pinが発生しない。検証器の実装例に対してアドレス・ClientHello結合のテストも行う。
- 外部モードの拒否時に内部Cookieを生成しない（Provider方式なら同一Providerによる再チャレンジから成功できる）。
- CH2再送でFlight4が再送され、暗号状態が再生成されない。接続後やclose/restart後の不正な入力で状態が破壊されない。
- デフォルトのCookie検証、HVR再チャレンジ、DTLS 1.2/1.3既存テストが退行しない。
- 関連テスト、型チェック、CIを成功させる。

参考: RFC 6347 §4.2.1 (Denial-of-Service Countermeasures)。本タスクはアドレス検証の拡張であり、DTLSピアの証明書認証を省略するものではない。