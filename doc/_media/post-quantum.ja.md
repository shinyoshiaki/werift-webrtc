# 耐量子暗号(PQC)への移行ガイド

[English](./post-quantum.md)

このガイドは、werift を本番環境で動かしていて(SFU、メディアサーバ、ゲートウェイ、ボットなど)、楕円曲線暗号からの移行を求められている人向けです。werift の耐量子対応で何が守られ、何が守られないのか、werift とアプリで何を設定すればよいかを説明します。

## 要点

| 項目 | werift の状況 | 必要な対応 |
| --- | --- | --- |
| 鍵交換(記録された通信の秘匿) | DTLS 1.3 で **X25519MLKEM768** により耐量子化(オプトイン) | `dtls.keyExchange` を有効にする([werift の設定](#werift-の設定)) |
| 認証(通信相手が誰か) | **従来方式のまま**。ECDSA P-256 / RSA の証明書を SDP の `a=fingerprint` と照合する | 証明書を使い回さない。シグナリングを保護し、相手を認証する([チェックリスト](#アプリ運用側のチェックリスト)) |
| DTLS 1.2 | **従来方式のみ**。耐量子の鍵交換を載せられない | 相手が対応していれば DTLS 1.3 を使う |
| 接続ごとの DTLS 証明書 | **v0.29.4 からデフォルト**(`certificateScope: "standard"`) | デフォルトのまま使う。長期間使う `certificates` / `dtls.keys` を渡さない |

## いま移行する理由

2026-12-02、米国の国家サイバー長官室(ONCD)、NSA、CISA が
[共同声明](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
で、最近の進展が「現在使われている一部の暗号の安全性に影響する」と発表しました。主要な IT 企業も、NIST の耐量子暗号(PQC)標準へできるだけ早く移行するよう[求めています](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)。

WebRTC で考えるべき脅威は 2 つあり、それぞれ対策が違います。

1. **今記録して、後で解読する(harvest now, decrypt later)**:今日記録された通信は、鍵交換(ECDH)が破られた時点で解読されます。防げるのは、**今**使う耐量子の鍵交換だけです。
2. **なりすまし(中間者攻撃)**:ECDSA が破られると、通信経路上の攻撃者が、破られた**後**の接続で相手になりすませます。記録済みの通信は解読できません。

## werift が守るもの

**鍵交換:X25519MLKEM768 を交渉した接続は守られる。** DTLS 1.3 のハンドシェイクで X25519MLKEM768(ML-KEM-768 + X25519、RFC 10024)を交渉した接続では、どちらか一方のアルゴリズムが安全である限りセッション鍵は漏れず、SRTP のメディアと DataChannel のデータの両方が守られます。設定だけではこれは保証されません。

- `dtls.keyExchange: "hybrid-preferred"` は X25519MLKEM768 を提示しますが、相手が X25519 を選べば X25519 で接続します(hybrid 非対応の相手や、X25519 を優先するサーバなど)。その接続は「今記録して、後で解読する」攻撃から**守られません**。
- `"hybrid-required"` は X25519MLKEM768 でなければ接続しません。保護が必須の場合はこちらを使ってください。
- 接続が実際に使っている鍵交換は、`getStats()` の transport の `warpTlsGroup`(`"X25519MLKEM768"` または `"x25519"`)で確認できます。

**認証:耐量子ではない。** WebRTC は、相手の DTLS 証明書を、シグナリングで届いた `a=fingerprint` と照合して相手を確かめます。この証明書と署名は ECDSA P-256 または RSA で、現在どのブラウザも WebRTC ではそれ以外を使えません。そのため、どの WebRTC 実装でもこの段階はまだ耐量子にできません。

実際の影響:

- ECDSA を破れる攻撃者がメディアの経路上にいれば、接続中の通信の盗聴・改ざん・なりすましができます。攻撃者自身がハンドシェイクの当事者になるので、hybrid の鍵交換では防げません。
- **証明書を使い回す**と、この攻撃はずっと簡単になります。一度普通の利用者として接続すれば証明書が手に入り、時間制限なくオフラインで解読できるからです。**接続ごとに証明書を作る**(v0.29.4 からのデフォルト)と、攻撃者は 1 回のハンドシェイクの間(数秒)に鍵を計算しなければならず、そのような速さの攻撃は知られていません。
- **シグナリングがもう半分です。** シグナリングを改ざんできる攻撃者は、暗号を破らずに `a=fingerprint` を差し替えられます。シグナリングの接続には、次の 2 つの保護が別々に関わります。
  - **鍵交換。** hybrid 鍵交換(X25519MLKEM768)の TLS は、記録されたシグナリング(`a=fingerprint` や ICE の認証情報を含む)が後で解読されるのを防ぎます。サーバの認証はしません。
  - **サーバの認証。** シグナリングサーバは HTTPS 証明書で自分を証明します。この証明書は現在 ECDSA か RSA なので、この段階は耐量子ではありません。接続ごとの DTLS 証明書と違い、HTTPS 証明書は長期間使われ、誰でも入手できます。攻撃者は証明書の有効期間中ずっと、オフラインでその鍵を解読し続けられます。その鍵が破られる(または盗まれる)と、攻撃者はシグナリングサーバになりすまして `a=fingerprint` を差し替えられます。DTLS 証明書を接続ごとに作っていても防げません。

耐量子で保護・認証されたシグナリング、接続ごとの証明書、X25519MLKEM768 を使う DTLS 1.3 をそろえれば、**上のシグナリングサーバの認証が破られない限り**、現時点では事実上安全です。そのとき残るのは、1 回のハンドシェイクの間に ECDSA の鍵を破れるほど高速な攻撃が将来現れるリスクで、これには耐量子署名が必要です([今後の予定](#今後の予定))。シグナリングが長期間使う ECDSA / RSA の HTTPS 証明書に頼っている間は、その鍵をオフラインで破れる攻撃者は、このガイドの対策をすべて迂回できます。HTTPS の耐量子認証は、公開 Web ではまだ一般に使えません。

## werift の設定

### 証明書:接続ごとに 1 枚

v0.29.4 から、ブラウザと同じく `RTCPeerConnection` ごとに ECDSA P-256 の証明書を生成します(`certificateScope: "standard"`)。CPU コストは接続 1 本あたり 1 ms を大きく下回ります。

- 非常に多くの接続を一度に作る場合は、証明書を事前に生成し、1 枚を**1 つの接続だけ**に渡せます(`new RTCPeerConnection({ certificates: [cert] })`)。
- `certificateScope: "process"`(プロセス全体で 1 枚。v0.29.3 までのデフォルト)も残っています。証明書の使い回しが許される場面(テストなど)に限って使ってください。

### 推奨設定

```ts
import { DtlsVersion, isX25519MLKEM768Supported, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  // certificateScope: "standard" がデフォルト(接続ごとに 1 枚)
  dtls: {
    // DTLS 1.3 を優先し、古い相手には DTLS 1.2
    protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
    keyExchange: isX25519MLKEM768Supported() ? "hybrid-preferred" : "classic",
  },
});
```

- X25519MLKEM768 に対応し、それを優先する相手(この設定の werift、Chrome / Chromium、DTLS client としての Firefox)とはそれを使います。対応していない相手とも従来の ECDHE で接続できますが、その接続は耐量子ではありません。
- 鍵交換のグループは DTLS server が選びます。X25519 を優先する server は、双方が hybrid に対応していても X25519 を選びます。DTLS server としての Firefox(通常の構成では、Firefox が offer を出し werift が answer するとき)がこれに当たり、X25519 を上位に置く他の DTLS server も同様です。`getStats()` の `warpTlsGroup` で確認し、すべての接続を耐量子にする必要があるなら、次の厳格なポリシーを使ってください。

### 厳格なポリシー(耐量子の鍵交換を必須にする)

```ts
import { DtlsVersion, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  dtls: {
    protocolVersions: [DtlsVersion.V1_3], // DTLS 1.2 は使わない
    keyExchange: "hybrid-required", // X25519MLKEM768 のみ
  },
});

// 接続後に、交渉されたグループを記録する
const stats = await pc.getStats();
for (const report of stats.values()) {
  if (report.type === "transport") {
    console.log(report.tlsVersion, report.warpTlsGroup); // "DTLS 1.3" "X25519MLKEM768"
  }
}
```

- DTLS 1.3 または X25519MLKEM768 に対応していない相手とは接続できません(`handshake_failure`。接続は `"failed"` になります)。werift が黙って ECDHE に戻すことはありません。
- `"hybrid-required"` と、`protocolVersions` の DTLS 1.2 は併用できません(構築時に例外になります)。
- このポリシーで接続できないブラウザ:Chrome 148 以前と、DTLS 1.3 を無効にしたブラウザ。
- 一部の組み込み向け DTLS サーバとは、このポリシーでは接続できません(このポリシーで必要になる大きい最初のハンドシェイクメッセージを受け付けないため)。そうした相手には `"hybrid-preferred"` を使ってください。

### 動作要件

- Node.js 24.7 以降で、OpenSSL 3.5 以降でビルドされたもの(Node.js 22 は不可)。それ以外では hybrid のモードは構築時に例外になります。`isX25519MLKEM768Supported()` で確認できます。
- transport stats の `warpTlsGroup` は werift 独自のフィールドです。ブラウザの `getStats()` は鍵交換のグループを報告しません。

## アプリ・運用側のチェックリスト

以下は werift 側では強制できないので、アプリと運用で対応してください。

1. **DTLS 証明書を使い回さない。** `certificateScope: "standard"` のままにします。`RTCCertificate`(werift のもの、ブラウザの IndexedDB に保存したもの)を保存して複数の接続で使ったり、同じ `dtls.keys` を複数の接続に渡したりしないでください。事前生成したプールは、1 枚を 1 回だけ使うなら問題ありません。
2. **シグナリングは hybrid 鍵交換の TLS で通す。** シグナリングには ICE の認証情報と `a=fingerprint` が乗っています。Node.js 24 は TLS でデフォルトで X25519MLKEM768 を使い、現行の Chrome と Firefox は HTTPS / WebSocket でこれを提示します。リバースプロキシやロードバランサも確認してください。これで守れるのはシグナリングの秘匿性だけで、サーバの認証は耐量子になりません。
3. **シグナリングサーバの長期間使う HTTPS 証明書の限界を把握する。** その ECDSA / RSA の鍵がすべてのシグナリング接続を認証するので、一度破られると攻撃者は `a=fingerprint` を差し替えられます。これが問題になる場合は、証明書の有効期間を短くして鍵を更新する、鍵を保護する(HSM など)、アプリ側で相手をエンドツーエンドで認証する、クライアントが対応したら耐量子(ML-DSA)の証明書に移行する計画を立てる、といった対策をとってください。
4. **ICE を始める前に、シグナリング層で相手を認証する。** 認証していない相手に ICE の認証情報を送らないでください。
5. **hybrid グループ付きの DTLS 1.3 を使う**([werift の設定](#werift-の設定))。`warpTlsGroup` を記録し、まだ従来方式で接続している割合を把握してください。
6. **自分で管理するサーバ同士では厳格なポリシーを使う**(werift 同士、SFU のカスケード、サーバ間のメディア転送など)。
7. **TURN over TLS(`turns:`)を Node.js 24 で使う**と、TURN でも同じ hybrid 鍵交換になります。TURN の運営者はメディアの経路上にいるので、信頼できる運営者を選んでください。

## ブラウザの対応状況

| | Chrome / Chromium | Firefox |
| --- | --- | --- |
| WebRTC の DTLS 1.3 | 149 からデフォルト | 127 からデフォルト |
| werift `"hybrid-preferred"` との X25519MLKEM768 | 対応(どちらの DTLS ロールでも) | werift が DTLS server のときは対応。Firefox が DTLS server のときは X25519(必要なら `"hybrid-required"` を使う) |
| WebRTC の耐量子署名(ML-DSA) | 非対応 | 非対応 |

## 今後の予定

計画中または検討中で、デフォルトでは使えないもの:

- **hybrid 鍵交換のデフォルト化**(実行環境が対応している場合)。
- **耐量子のピア認証**:werift 同士の接続向けに、ML-DSA-44 証明書を使う方式と、SDP で鍵カプセル化を行う方式の 2 つを**実験的**なオプション(`dtls.experimentalPeerAuthentication`)として用意しています。対応するブラウザはなく、どのリリースでも変わりうるため、本番では使わないでください。[比較レポート](./post-quantum-peer-authentication.ja.md)を参照してください。
- **DTLS 1.2 の段階的な廃止**:ブラウザの DTLS 1.3 への移行に合わせる。

## 関連資料

- `packages/webrtc/README.md` の「Hybrid post-quantum key exchange」、`werift-dtls` は `packages/dtls/README.md`
- RFC 10024(X25519MLKEM768)、FIPS 203(ML-KEM)、FIPS 204(ML-DSA)、RFC 8827(WebRTC のセキュリティアーキテクチャ)
