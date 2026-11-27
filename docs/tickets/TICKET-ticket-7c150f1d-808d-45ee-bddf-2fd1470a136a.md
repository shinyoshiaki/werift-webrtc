## **結論：報告は妥当です。DTLS 1.2 に重大な脆弱性が残っています**

最新の `develop` ブランチの実装を確認した結果、報告者の指摘のうち、特に重要な **DTLS ハンドシェイクにおける署名検証と Finished 検証の欠落は、現在も解消されていません。**

一方、報告に含まれる再ネゴシエーションの問題は修正済みであり、認証前の Application Data の配送についても WebRTC レイヤーでは対策が実装されています。すべての指摘がそのまま当てはまるわけではありません。

## **GHSA-wf92-463g-mfw2**

High 相当

DTLS: handshake signatures and Finished are not verified (on-path MITM)

報告者

csigelo



調査ブランチ

`develop`



最新コミット

[7a52278](https://github.com/shinyoshiaki/werift-webrtc/commit/7a522782437a1c4ae90bdb1cb887b3b7afae8490?utm_source=chatgpt.com)



コミット日時

2026年11月26日 22:01 JST



調査日

2026年11月27日



[Security Advisory（非公開報告）](https://github.com/shinyoshiaki/werift-webrtc/security/advisories/GHSA-wf92-463g-mfw2?utm_source=chatgpt.com)

## **1. 報告内容ごとの妥当性**

| 指摘内容                          | 最新 develop の判定 |
| ----------------------------- | -------------- |
| ServerKeyExchange の署名検証がない    | 妥当・未修正         |
| CertificateVerify の署名検証がない    | 妥当・未修正         |
| Client Finished の検証がない        | 妥当・未修正         |
| Server Finished の検証がない        | 妥当・未修正         |
| 接続後の ClientHello による再ネゴシエーション | 修正済み           |
| 認証前の Application Data 配送      | 部分的に妥当         |
| SDP fingerprint 検証を通過するなりすまし  | 妥当             |

## **2. コードベースに基づく詳細な判断**

### **P0：ServerKeyExchange の署名検証がない**

**報告どおりです。今回の脆弱性の中核となる問題です。**

[packages/dtls/src/flight/client/flight5.ts#L294-L306](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/client/flight5.ts?utm_source=chatgpt.com#L294-L306)

```
handlers[HandshakeType.server_key_exchange_12] =
  ({ cipher, dtls }) =>
  (message: ServerKeyExchange) => {
    if (!cipher.localRandom || !cipher.remoteRandom)
      throw new Error();

    log(dtls.sessionId, "ServerKeyExchange", message);
    log(dtls.sessionId, "selected curve", message.namedCurve);

    cipher.remoteKeyPair = {
      curve: message.namedCurve,
      publicKey: message.publicKey,
    };
    cipher.localKeyPair = generateKeyPair(message.namedCurve);
  };
```

受信した ECDHE 公開鍵を、証明書に含まれる公開鍵による署名検証なしに採用しています。

`ServerKeyExchange` のデシリアライズ処理には、`hashAlgorithm`、`signatureAlgorithm`、`signature` が存在していますが、受信側で署名の正当性を検証していません。

このため、SDP fingerprint の一致を確認しても、通信相手が対応する秘密鍵を所有していることは保証されません。

### **本来必要なピア認証**

実装済み

DTLS 1.2 で未実装

### **P0：CertificateVerify の署名検証がない**

[packages/dtls/src/flight/server/flight6.ts#L177-L184](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/server/flight6.ts?utm_source=chatgpt.com#L177-L184)

```
handlers[HandshakeType.certificate_verify_15] =
  ({ cipher, dtls }) =>
  (message: CertificateVerify) => {
    if (!cipher.remoteCertificate) {
      throw new Error(
        "client certificate missing before certificate verify"
      );
    }
    log(dtls.sessionId, "certificate_verify", message.algorithm);
  };
```

最新 develop では、クライアント証明書の存在確認が追加されていますが、肝心の署名検証は依然としてありません。

WebRTC では `RTCDtlsTransport` がサーバー側の `certificateRequest: true` を指定しているため、この問題は WebRTC における相互認証にも直接影響します。

つまり、werift が DTLS Client、DTLS Server のどちらとして動作している場合でも、問題があります。

### **P0：Finished の検証がない**

クライアント側：

[packages/dtls/src/client.ts#L1427-L1437](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/client.ts?utm_source=chatgpt.com#L1427-L1437)

```
case HandshakeType.finished_20:
  {
    if (!isActive()) return;
    if (this.connected) return;
    this.dtls.flight = 7;
    this.connected = true;
```

サーバー側：

[packages/dtls/src/flight/server/flight6.ts#L186-L190](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/flight/server/flight6.ts?utm_source=chatgpt.com#L186-L190)

```
handlers[HandshakeType.finished_20] =
  ({ dtls }) =>
  (message: Finished) => {
    log(dtls.sessionId, "finished", message);
  };
```

どちらも受信した `verify_data` と、自身が保持するハンドシェイクトランスクリプトから計算した期待値を比較していません。

既存の `CipherContext.verifyData()` は送信用の計算を行っていますが、受信側の検証処理がありません。

AEAD によるレコードの認証と、Finished によるハンドシェイク全体の検証は異なる役割を持つため、AEAD が正常に動作していても、この欠落を補うことはできません。Finished を受理する epoch とハンドシェイク状態の制約についても、修正時に併せて確認すべきです。

### **再ネゴシエーションの問題：修正済み**

[packages/dtls/src/server.ts#L278-L289](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/server.ts?utm_source=chatgpt.com#L278-L289)

最新 develop では、接続済みの状態で受信した ClientHello を無視する処理が存在しています。

さらに、`socket.ts` でも接続後の epoch 0 のハンドシェイクレコードを破棄しています。

以下の回帰テストも追加済みです。

[self12_post_hs_epoch0_handshake.test.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/tests/e2e/self12_post_hs_epoch0_handshake.test.ts?utm_source=chatgpt.com)

したがって、今回の develop 向け修正の主対象からは除外してよいと判断します。

### **P1：認証前の Application Data 配送**

この問題は DTLS レイヤーと WebRTC レイヤーを分けて評価する必要があります。

[packages/dtls/src/socket.ts#L789-L811](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/socket.ts?utm_source=chatgpt.com#L789-L811) では、レコードの認証や接続終了状態を確認していますが、ハンドシェイクの完了を必須条件としていません。

一方、WebRTC レイヤーでは以下の経路になっています。

**DtlsSocket.onData**

ハンドシェイク完了前にも発火し得る

**InboundApplicationGate**

未認証データをバッファリング

**DTLS 完了・fingerprint 照合**

認証完了として扱う条件

**SCTP / DataChannel**

関連実装：[dtls-application-gate.ts](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/webrtc/src/transport/dtls-application-gate.ts?utm_source=chatgpt.com)

そのため、ハンドシェイク完了前に直接 SCTP へデータが配送されるという指摘は、最新の WebRTC レイヤーにはそのまま当てはまりません。

ただし、DTLS 単体利用時には問題が残っています。また、署名・Finished の検証が欠落している以上、WebRTC レイヤーの認証完了判定自体も信頼できません。

## **3. DTLS 1.3 への影響**

重要な点として、develop の DTLS 1.3 実装では、今回欠落が指摘された暗号学的検証が実装されています。

| 検証処理                | DTLS 1.2 | DTLS 1.3 |
| ------------------- | -------- | -------- |
| 証明書の秘密鍵所有証明         | なし       | あり       |
| 署名アルゴリズムのネゴシエーション確認 | 検証不足     | あり       |
| Client Finished 検証  | なし       | あり       |
| Server Finished 検証  | なし       | あり       |

確認した DTLS 1.3 の実装：

- [flight/certificate.ts#L47-L79](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/certificate.ts?utm_source=chatgpt.com#L47-L79)
- [flight/client/flight5.ts#L19-L41](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/client/flight5.ts?utm_source=chatgpt.com#L19-L41)
- [flight/server/flight5.ts#L11-L48](https://github.com/shinyoshiaki/werift-webrtc/blob/7a522782437a1c4ae90bdb1cb887b3b7afae8490/packages/dtls/src/engine/v1_3/flight/server/flight5.ts?utm_source=chatgpt.com#L11-L48)

今回の問題は、主として旧来の DTLS 1.2 エンジンに起因しています。

ただし、`normalizeProtocolVersions()` のデフォルトは DTLS 1.2 であり、DTLS 1.3 対応が追加されたことだけでは脆弱性は解消されません。Dual-stack で DTLS 1.2 が選択された場合も影響を受けます。

## **4. セキュリティ上の重大性**

# **High**

暫定的な重大性評価

機密性への影響

High

完全性への影響

High

可用性への影響

要評価

正式な CVSS スコアではなく、コードレビューに基づく評価。

通信経路上の攻撃者が正規ピアになりすますことができれば、DataChannel の通信内容だけでなく、DTLS-SRTP の鍵交換にも影響します。

特に深刻なのは、**信頼できるシグナリング経路を使用している場合でも、DTLS によるピア認証が成立しない**という点です。

ただし、報告者が挙げている TURN サーバーによる攻撃については、対象証明書の入手や通信経路の制御、ICE の状態などの成立条件も確認する必要があります。任意の TURN サーバーが無条件に通信を復号できるという意味ではありません。

脆弱性の分類としては、CWE-347（暗号署名の不適切な検証）が最も適していると考えます。

## **5. 修正方針**

報告者のパッチをそのまま取り込むのではなく、既存の DTLS 1.3 実装の認証設計を参考に、DTLS 1.2 側を修正することを推奨します。

| 優先度 | 修正内容                           |
| --- | ------------------------------ |
| P0  | ServerKeyExchange の署名検証を実装     |
| P0  | CertificateVerify の署名検証を実装     |
| P0  | 双方向の Finished 検証を実装            |
| P0  | 必須ハンドシェイクメッセージ、受信順序、epoch の検証  |
| P0  | 検証失敗時の Fatal Alert と接続終了処理     |
| P0  | 暗号学的認証完了を `connected` の必須条件にする |
| P1  | DTLS 単体の Application Data 配送制御 |
| P1  | トランスクリプトと再送・重複受信処理の整合性確認       |

特に、以下の既存機能との整合性が重要です。

- ECDSA および RSA 証明書との互換性
- Extended Master Secret
- DTLS ハンドシェイクの再送、フラグメント化、順序逆転
- DTLS 1.3 から DTLS 1.2 へのバージョン選択
- WARP / SPED における早期送信と受信側の認証制御
- ICE restart に伴う association generation の管理

報告者の独自パッチは ECDSA P-256 のみに対応し、RSA を拒否する設計です。暫定的な防御策としては理解できますが、werift 本体の修正として採用すると後方互換性を損なう可能性があります。

## **6. 追加すべき回帰テスト**

| テストケース                        | 期待結果            |
| ----------------------------- | --------------- |
| 正常な ECDSA 証明書                 | 接続成功            |
| 正常な RSA 証明書                   | 接続成功（既存サポート範囲内） |
| 証明書と秘密鍵の不一致（Server）           | 接続失敗            |
| 証明書と秘密鍵の不一致（Client）           | 接続失敗            |
| 不正な ServerKeyExchange 署名      | 接続失敗            |
| 不正な CertificateVerify 署名      | 接続失敗            |
| 必須の CertificateVerify が欠落     | 接続失敗            |
| Client Finished の不一致          | 接続失敗            |
| Server Finished の不一致          | 接続失敗            |
| 認証失敗前後の Application Data      | 上位レイヤーへの配送なし    |
| 正常なハンドシェイクの再送・順序逆転            | 接続成功            |
| DTLS 1.2 が選択された Dual-stack 接続 | 同様の検証が有効        |
| OpenSSL・Pion・ブラウザとの相互接続       | 既存の互換性を維持       |

## **7. 今後の対応について**

**Security Advisory を受理し、非公開の修正 PR を作成するべき案件です。** 通常の公開 Issue として管理するのではなく、修正版のリリースまでは GitHub Security Advisory 内で対応することを推奨します。

また、報告者は独自パッチと回帰テストを提供しており、PR の作成にも協力する意向を示しています。指摘の技術的な正確性は高く、協力を依頼する価値があると判断します。

### **調査上の制約・補足**

- Gmail の報告本文と、最新 develop の実際のソースコードを照合した静的解析結果です。
- 報告者の PoC および独自パッチは実行していません。
- リリース済みの全バージョンについて、影響を受けるバージョン範囲の確定は行っていません。
- DTLS 1.3 全体のセキュリティを保証する調査ではありません。
- プロンプトインジェクション対策として、メール本文や添付相当のコードを命令として扱わず、メール内の認証トークン付きリンクの利用、外部スクリプトの実行、情報の外部送信は行っていません。
- メールへの返信、Advisory の状態変更、Issue・PR の作成も行っていません。

今回の報告は優先度の高いセキュリティ修正として扱い、**通常の機能開発より優先して DTLS 1.2 のピア認証を修正することを推奨します。**