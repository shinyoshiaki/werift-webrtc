# 耐量子暗号(PQC)への移行と WebRTC の脅威モデル

[English](./post-quantum.md)

このガイドでは、werift の耐量子対応で何が守られ、何が守られないのかを説明します。そのうえで、werift とアプリをどう設定すればよいかをまとめます。
対象は、werift を本番環境で動かしていて(SFU、メディアサーバ、ゲートウェイ、ボットなど)、楕円曲線暗号からの早期移行を求められている人です。

確認環境(2026-12-04):werift(このリポジトリ)、Node.js 24.22 / OpenSSL 3.5.9、Chromium 159、Google Chrome 158、Firefox 159。

## 要点

| 項目 | werift の状況 | 必要な対応 |
| --- | --- | --- |
| 鍵交換(記録された通信の秘匿) | DTLS 1.3 で **X25519MLKEM768** により耐量子化(オプトイン) | `dtls.keyExchange` を有効にする([推奨設定](#推奨設定)) |
| 認証(通信相手が誰か) | **従来方式のまま**。ECDSA P-256 / RSA の証明書を SDP の `a=fingerprint` と照合する | 証明書を使い回さない。シグナリングを保護し、相手を認証する([チェックリスト](#アプリ運用側のチェックリスト)) |
| DTLS 1.2 | **従来方式のみ**。仕組み上、耐量子の鍵交換を載せられない | 相手が対応していれば DTLS 1.3 を使う |
| 接続ごとの DTLS 証明書 | **v0.29.4 からデフォルト**(`certificateScope: "standard"`) | デフォルトのまま使う。長期間使う `certificates` / `dtls.keys` を渡さない |

## 背景

2026-12-02、米国の国家サイバー長官室(ONCD)、NSA、CISA が
[共同声明](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
を出しました。高度な AI モデルによって「現在使われている一部の暗号の安全性に影響する」発見があった、という内容です。
- 影響を受けるアルゴリズムの名前や期限は示されていません。
- 「直ちに広範な脅威にはならない」と評価されています。

主要な IT 企業はこの声明を[支持](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)し、NIST の耐量子暗号(PQC)標準へ「できるだけ早く」移行するよう求めています。

ここから考えるべき脅威は 2 つあり、それぞれ対策が違います。

1. **今記録して、後で解読する(harvest now, decrypt later)**
   - 今日記録された通信は、鍵交換(ECDH)が破られた時点で解読されます。破るのが量子計算機でも、新しい古典的な攻撃でも同じです。
   - いつ破られるかは関係ありません。防げるのは、**今**使う耐量子の鍵交換だけです。
2. **なりすまし(能動的な中間者攻撃)**
   - ECDSA が破られると、証明書の秘密鍵を計算した攻撃者がその相手になりすませます。
   - 成立するのは、破られた**後**の接続に対して、その時点で通信経路上にいる攻撃者だけです。記録済みの通信は解読できません。

## werift が守るもの

### 鍵交換:守られる(DTLS 1.3 + X25519MLKEM768)

DTLS 1.3 で `dtls.keyExchange` を `"hybrid-preferred"` または `"hybrid-required"` にすると、ハンドシェイクで ML-KEM-768(FIPS 203)と X25519 を組み合わせて使います(RFC 10024、TLS NamedGroup `0x11EC`)。
- ML-KEM-768 と X25519 の**どちらか一方**が安全である限り、セッション鍵は漏れません。
- SRTP と DataChannel(SCTP)の鍵はこのハンドシェイクから作られるので、メディアとデータの両方が守られます。

### 認証:耐量子ではない

WebRTC は次の 2 段階で相手を認証します。

1. 各端末が DTLS 証明書のハッシュ(`a=fingerprint`)を SDP に入れ、シグナリングで相手に送ります。
2. DTLS のハンドシェイクで、各端末が証明書を示し、その秘密鍵でハンドシェイクに署名します(CertificateVerify)。受け取った側は、ハッシュを SDP と照合し、署名を証明書で検証します。

この証明書と署名は ECDSA P-256(または RSA)です。Chrome も Firefox も、WebRTC ではこれ以外の証明書を作ることも受け入れることもできません([ブラウザの対応状況](#ブラウザの対応状況))。そのため現時点では、どの WebRTC 実装でもこの段階を耐量子にはできません。

## 認証が破られたときの具体的な脅威

利用者に被害が出るのは、次の条件が**すべて**そろったときだけです。

| 条件 | 内容 |
| --- | --- |
| A. ECDSA を破れる | 公開鍵から秘密鍵を計算できる(量子計算機、または新しい古典的な攻撃) |
| B. メディアの経路上にいる | 同じ Wi-Fi、ISP、乗っ取られたルータ、TURN サーバの運営者、国家レベルの盗聴など |
| C. 相手の証明書を持っている | 公開鍵が必要。`a=fingerprint` はハッシュなので、そこから公開鍵は分からない |
| D. 間に合うように計算できる | 接続ごとの証明書なら、ハンドシェイクのタイムアウト(数秒〜数十秒)以内に計算する必要がある。使い回された証明書なら、時間制限なくオフラインで計算できる |
| E. シグナリングを改ざんできない | 改ざんできるなら、`a=fingerprint` を差し替えるだけで済み、暗号を破る必要がない |

**攻撃者が証明書を入手する方法(条件 C):普通の利用者として接続する。**
ハンドシェイクを終えた相手は、誰でも相手側の証明書を受け取ります。
- サーバがすべての接続で同じ証明書を使い回していると(v0.29.3 までの werift のデフォルト `certificateScope: "process"`)、攻撃者は一度普通にログインするだけで、他のすべての利用者の接続も守っている証明書を入手できます。
- その鍵をオフラインで解読すれば、後で誰に対してもサーバになりすませます。
- 接続ごとに証明書を作る場合(v0.29.4 からのデフォルト。[証明書](#証明書接続ごとに-1-枚)を参照)、攻撃者が受け取った証明書は二度と使われません。

その後、攻撃者にできること:

- **通話中の盗聴**
  - 両方の端末の鍵を持っていれば、それぞれと別々にハンドシェイクして中継できます。
  - 攻撃者自身が両方の鍵交換の当事者になっているので、hybrid の鍵交換では防げません。
- **改ざんと注入**
  - メディアを書き換えたり、DataChannel のメッセージを書き換え・追加したりできます。
  - 遠隔操作、ファイル転送、IoT 機器、ゲームや取引の状態のやり取りなどで実害が出ます。
- **片方へのなりすまし**
  - 鍵が 1 つだけ(例えばサーバの鍵)でも、被害者のカメラ映像・マイク音声・データを受け取り、偽のデータを送れます。
  - ただし、本物の相手への中継はできません。

攻撃者にできないこと:
- 記録済みの通信の解読。これは鍵交換が防ぎます。
- 自分が経路上にいない接続への攻撃。

### 耐量子で保護・認証されたシグナリングがあれば脅威は消えるか

それだけでは消えません。ただし、ほかの推奨対策と組み合わせれば事実上安全です。まず、次の条件をすべて満たしたとします。
- シグナリングは耐量子で保護されている。
- 相手はシグナリングで認証済み。
- 認証されていない相手とは ICE を始めない。

このとき:
- **経路の外にいる攻撃者**は締め出せます。ICE の認証情報を知らず、`a=fingerprint` も書き換えられないからです。
- **経路上にいる攻撃者**は、正規の ICE の接続確認をそのまま中継し、同じアドレスで自分が DTLS を終端できます。
  - ICE が証明するのは「経路が通じること」で、「誰が DTLS を終端しているか」ではありません。
  - 認証済みのシグナリングと DTLS セッションを結びつけているのは証明書だけで、その鍵は ECDSA です。

**推奨対策をすべて組み合わせれば、事実上安全です。** 推奨対策とは次の 3 つです。
- 耐量子で認証されたシグナリング
- 接続ごとの証明書(v0.29.4 からのデフォルト)
- X25519MLKEM768 を使う DTLS 1.3

この場合、経路上の攻撃者が証明書を入手できるのは、対象のハンドシェイクの中だけです。DTLS 1.3 では証明書が暗号化されて流れ、その証明書が別の接続で使われることもありません。そのため攻撃者は、そのハンドシェイクがタイムアウトするまで(数秒〜数十秒)に ECDSA P-256 の秘密鍵を計算しなければなりません。通信を中継するには、それを両端の分、続けて行う必要があります。2026-12-03 時点で、公開されている攻撃手法にも、量子計算機について公表されている見積もりにも、この速さに近いものはありません。残るのは、そのような攻撃が将来現れるリスクだけです。これは耐量子署名(ML-DSA。[今後の予定](#今後の予定)を参照)で解消できます。

この結論は、シグナリングの認証も耐量子であることが前提です。シグナリングサーバを長期間使う ECDSA / RSA の HTTPS 証明書で認証していると、その鍵をオフラインで解読されてシグナリングを乗っ取られ、上の対策がすべて迂回されます。

注意:2026-12-03 時点では、公開 Web でシグナリング自体の**認証**を耐量子にすることは困難です。
- HTTPS のサーバ証明書は ECDSA / RSA です。
- Chrome が ML-DSA の証明書を信頼するのは、企業ポリシーで追加したルートだけです。
- Firefox が ML-DSA を有効にしているのは Nightly だけです。

## 推奨設定

### 証明書:接続ごとに 1 枚

v0.29.4 から `certificateScope` のデフォルトは `"standard"` になりました。ブラウザと同じく、`RTCPeerConnection` ごとに ECDSA P-256 の証明書を生成します。ある相手が見た証明書が、別の接続で使われることはありません。

- コスト:接続 1 本あたり約 **0.2 ms の CPU 時間**です(実測で 1 枚 0.18 ms、1 コアで毎秒約 5,500 枚)。通話中の SRTP の処理に比べれば無視できます。
- 1,000 本の接続を同じ瞬間に作ると、イベントループが合計で約 60 ms 止まります。問題になる場合は、次のどちらかで対処できます。
  - 証明書を事前に生成しておき、1 枚を**1 つの接続だけ**に渡す(`new RTCPeerConnection({ certificates: [cert] })`)。
  - 接続の作成を複数のイベントループのターンに分ける。
- `certificateScope: "process"`(プロセス全体で 1 枚。v0.29.3 までのデフォルト)も引き続き使えます。証明書の使い回しが許される場面(テストなど)に限って使ってください。

### 標準的な設定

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

- この設定で、Chrome 149 以降はどちらの DTLS ロールでも X25519MLKEM768 で接続します。Firefox も、werift が DTLS server のときは X25519MLKEM768 です。
- Firefox 158 以降が DTLS server のとき(werift が Firefox の offer に answer するとき)は X25519 になります。Firefox は client が share を送ったグループを使い、X25519 を優先するためです。この方向でも鍵交換を耐量子にする必要があるなら、次の厳格なポリシーを使ってください。
- DTLS 1.3 や hybrid に対応していない相手とも、従来の ECDHE で接続できます。
- werift が DTLS client のときは、X25519MLKEM768 を先頭に並べますが、key share は X25519 のものだけを送ります。そのため最初の ClientHello は 1 datagram に収まります(断片化された最初の ClientHello を受け付けないサーバ(wolfSSL のデフォルトなど)があり、大きい最初の ClientHello は TURN relay だけの経路でハンドシェイクを止めたことがあるためです)。hybrid を優先するサーバ(werift、Chrome)は HelloRetryRequest で hybrid を求めます。1 往復増え、その後の ClientHello は約 1.5 KB で 2 datagram になります。

### 厳格なポリシー(耐量子の鍵交換を必須にする)

```ts
import { DtlsVersion, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  certificateScope: "standard", // デフォルト。共有の証明書は渡さない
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

- DTLS 1.3 または X25519MLKEM768 に対応していない相手とは、`handshake_failure` で失敗します(接続は `"failed"` になります)。werift が黙って ECDHE に戻すことはありません。
- `"hybrid-required"` と、`protocolVersions` の DTLS 1.2 は併用できません。DTLS 1.2 の相手が ECDHE で接続してしまうため、構築時に例外になります。
- Node.js 24.7 以降で、OpenSSL 3.5 以降でビルドされたものが必要です(Node.js 22 は不可)。それ以外の環境では構築時に例外になります。`isX25519MLKEM768Supported()` で環境を確認できます。
- `warpTlsGroup` は werift 独自のフィールドです。ブラウザの `getStats()` はグループを報告しません。
- このポリシーで接続できないブラウザ:Chrome 148 以前(従来のグループのみ、または DTLS 1.2 のみ)と、DTLS 1.3 を無効にしたブラウザ。
- werift が DTLS client のときは、最初の ClientHello が約 1.5 KB の hybrid の key share を含み、2 datagram に分かれます。断片化された最初の ClientHello を受け付けないサーバ(wolfSSL のデフォルト)とは接続できません。

## アプリ・運用側のチェックリスト

以下は werift 側では強制できないので、アプリと運用で対応してください。

1. **DTLS 証明書を使い回さない。**
   - `certificateScope: "standard"` のままにします。
   - `RTCCertificate`(werift のもの、ブラウザの IndexedDB に保存したもの)を保存して複数の接続で使ったり、同じ `dtls.keys` を複数の接続に渡したりしないでください。
   - 事前生成したプールは、1 枚を 1 回だけ使うなら問題ありません。
2. **シグナリングは hybrid 鍵交換の TLS で通す。**
   - シグナリングには ICE の認証情報と `a=fingerprint` が乗っています。
   - Node.js 24(OpenSSL 3.5)は、TLS でデフォルトで X25519MLKEM768 を使います(Node.js 24.22 同士で確認済み)。Node.js 22 は使えません。
   - 現行の Chrome と Firefox は、HTTPS / WebSocket でこのグループを提示します。
   - リバースプロキシやロードバランサも確認してください。
3. **ICE / SPED を始める前に、シグナリング層で相手を認証する。** 認証していない相手に ICE の認証情報を送らないでください。経路の外にいる攻撃者を締め出せます。
4. **hybrid グループ付きの DTLS 1.3 を使う**([推奨設定](#推奨設定))。`warpTlsGroup` を記録し、まだ従来方式で接続している割合を把握してください。
5. **自分で管理するサーバ同士では厳格なポリシーを使う。** werift 同士、SFU のカスケード、サーバ間のメディア転送などは両端が対応しているので、従来方式への切り替えは不要です。
6. **TURN over TLS(`turns:`)**
   - werift は Node.js の TLS を使うので、Node.js 24 なら同じ hybrid 鍵交換になります。
   - TURN の認証情報やリレーアドレスはシグナリングほど機密ではありません。ただし TURN の運営者はメディアの経路上にいます(上の条件 B)。

## ブラウザの対応状況

2026-12-04 に、実ブラウザ(werift に送られた ClientHello)とソースコードで確認しました。

| | Chrome / Chromium | Firefox |
| --- | --- | --- |
| WebRTC の DTLS 1.3 | 149 からデフォルト | 127 からデフォルト |
| X25519MLKEM768(鍵交換) | 149 からデフォルトで先頭に提示(hybrid と X25519 の share を送る) | 提示する。146〜157 は hybrid の share も送り、158 以降は X25519 の share のみ(werift は HelloRetryRequest で hybrid を求める) |
| werift との交渉(E2E) | 成立:Chromium 159、Chrome 158。werift が DTLS client のときも server のときも | Firefox 159:werift が DTLS server のときは成立(HelloRetryRequest を経る)。werift が DTLS client のときは、`"hybrid-preferred"` は X25519(server の Firefox は X25519 の share を使う)、`"hybrid-required"` は X25519MLKEM768 |
| WebRTC の耐量子署名(ML-DSA) | 非対応:`generateCertificate()` は ECDSA / RSA のみ。`signature_algorithms` に ML-DSA なし | 非対応:同上。NSS は TLS で ML-DSA に対応しているが、有効なのは Nightly の HTTPS だけ |

詳細と出典:`packages/dtls/tests/e2e/boringssl/README.md`。ブラウザ E2E:`e2e/tests/dtls/hybridKeyExchange.test.ts`、`e2e/tests/datachannel/hybridKeyExchange.test.ts`。

## 今後の予定

計画中または検討中で、まだ実装していないもの:

- **hybrid 鍵交換のデフォルト化**:実行環境が対応していれば、DTLS `[1.3, 1.2]` + `"hybrid-preferred"` をデフォルトにする。
- **ML-DSA の証明書と CertificateVerify**(DTLS 1.3、`draft-ietf-tls-mldsa`):werift 同士向け。ブラウザが対応するまでは、ブラウザ相手には ECDSA を使う。
- **DTLS 1.2 の段階的な廃止**:ブラウザの DTLS 1.3 への移行に合わせる。
- **AES-256 の暗号スイート**:CNSA 2.0 で求められた場合だけ。AES-128 も量子攻撃に対して十分とされています。

## 関連資料

- DTLS 1.3 と hybrid 鍵交換:`packages/dtls/README.md`、`packages/webrtc/README.md` の「Hybrid post-quantum key exchange」
- RFC 10024(X25519MLKEM768)、FIPS 203(ML-KEM)、FIPS 204(ML-DSA)、RFC 8827(WebRTC のセキュリティアーキテクチャ)
