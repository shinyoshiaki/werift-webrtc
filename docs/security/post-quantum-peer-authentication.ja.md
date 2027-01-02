# 耐量子のピア認証:2 つの実験の比較

[English](./post-quantum-peer-authentication.md)

このレポートは、WebRTC の ECDSA / RSA によるピア認証を置き換える 2 つの方式を比較します。どちらも、werift の `dtls.experimentalPeerAuthentication` の**実験的**なモードとして使えます。本番環境での設定については、[耐量子暗号への移行ガイド](./post-quantum.ja.md)を参照してください。

> どちらの方式も、WebRTC 向けに W3C や IETF のワーキンググループで採択されたものではなく、対応するブラウザもありません。werift のデフォルトは変わりません。このオプション、証明書、SDP の行は、どのリリースでも変更または削除される可能性があります。

## 推奨

**A2(無署名証明書 + ML-DSA-44)を継続し、B はプロトタイプにとどめる。**

- A2 で変わるのは証明書と署名だけです。SDP、`a=fingerprint` の照合、再ネゴシエーション、ICE restart、BUNDLE、SRTP の鍵の導出はそのままで、BoringSSL の DTLS スタックとはすでに相互接続できています。
- A2 のコストは、DTLS ハンドシェイクが ECDSA より約 7 KB 増えることです。損失がなければ、測定できるほどの遅延は増えませんでした。パケット損失 5% では、最初のメディアの到着が中央値で約 45 ms、90 パーセンタイルで約 400 ms 遅くなりました。
- A1(自己署名)には、WebRTC のピア同士で使う限り、A2 に対する利点がありません。通信量が 5 KB 多く、誰も検証しない署名が 1 つ増えるだけです。役に立つのは、検証できる自己署名を必須とする相手の場合だけです。
- B のほうが高速で小さい設計です(メディアの開始が 1 往復早く、各方向 1.5 KB 以下)。ただし、草案はまだ骨子の段階です。通信上の形式が確定するまでは、試験の相手になる別の実装も存在しえません。

いずれも、ブラウザが出荷するまではデフォルトにすべきではありません。

## 比較した方式

| | オプションの値 | ピア認証 | SRTP の鍵 |
| --- | --- | --- | --- |
| 基準 | (なし) | ECDSA P-256 証明書、`a=fingerprint` | DTLS exporter |
| A1 | `"ml-dsa-44"` | ML-DSA-44、自己署名証明書(RFC 9881)、`a=fingerprint` | DTLS exporter |
| A2 | `"ml-dsa-44-unsigned"` | ML-DSA-44、無署名証明書(RFC 9925)、`a=fingerprint` | DTLS exporter |
| B | `"sdp-hpke-required"`、`"sdp-hpke-preferred"` | offer / answer での HPKE 交換(ML-KEM-768 + X25519)から得る DTLS 1.3 の外部 PSK | HPKE exporter(DTLS より前) |

どの方式も、DTLS の鍵交換に X25519MLKEM768 を使って測定しました。B については、DTLS の鍵交換に通常の X25519 を使う構成も **B′** として載せています。これは草案が提案している構成で、耐量子の秘密はすでに PSK に含まれています。

## 測定結果

測定には `benchmark/pq-peer-auth.ts`(`cd benchmark && npm run pq-peer-auth`)を使いました。1 つのプロセス内の werift のピア 2 つを、Node.js 24.24.0 / OpenSSL 3.5.10、Ryzen 7 9700X で 2026-12-23 に測定したものです。UDP 中継が、STUN、DTLS、SRTP に同じように遅延と損失を加えます。offer と answer にも同じ片道遅延がかかります。DTLS のデータグラムは最大 1200 バイトです。時間は `createOffer()` の前から測り、鍵の生成を含みます。値は中央値で、括弧内は 10〜90 パーセンタイルです。

### メディアと DataChannel が使えるまでの時間

片道遅延 50 ms、損失なし、60 回:

| 方式 | offerer への最初のメディア(ms) | answerer への最初のメディア(ms) | 両側で DataChannel が open(ms) |
| --- | --- | --- | --- |
| 基準 | 315 (309–326) | 367 (359–379) | 618 (610–632) |
| A1 | 313 (310–320) | 364 (361–372) | 615 (611–624) |
| A2 | 312 (309–323) | 364 (362–374) | 615 (612–627) |
| B | 209 (206–216) | 260 (257–268) | 614 (609–624) |
| B′ | 208 (206–215) | 260 (257–268) | 615 (610–624) |

片道遅延 50 ms、損失 5%、100 回:

| 方式 | offerer への最初のメディア(ms) | answerer への最初のメディア(ms) | 両側で DataChannel が open(ms) | ICE 接続から DTLS 接続まで(ms) | 再送したレコード数 |
| --- | --- | --- | --- | --- | --- |
| 基準 | 322 (311–718) | 374 (363–772) | 668 (615–4017) | 107 (104–507) | 0 (0–7) |
| A1 | 469 (314–1127) | 515 (366–1176) | 1023 (620–4035) | 160 (106–913) | 2 (0–20) |
| A2 | 365 (312–1114) | 417 (364–1169) | 1016 (616–4017) | 138 (105–908) | 0 (0–14) |
| B | 211 (207–260) | 261 (258–310) | 667 (613–3665) | 104 (102–504) | 0 (0–2) |
| B′ | 211 (207–259) | 261 (257–307) | 658 (611–3622) | 104 (102–502) | 0 (0–1) |

ループバック、60 回:

| 方式 | offerer への最初のメディア(ms) | answerer への最初のメディア(ms) | 両側で DataChannel が open(ms) | ICE 接続から DTLS 接続まで(ms) | プロセスの CPU 時間(ms) |
| --- | --- | --- | --- | --- | --- |
| 基準 | 57 (33–62) | 58 (34–62) | 57 (32–58) | 2 (2–3) | 9.0 (6.6–23.8) |
| A1 | 62 (32–63) | 62 (32–64) | 59 (31–62) | 4 (3–5) | 11.7 (9.1–17.9) |
| A2 | 59 (32–62) | 61 (32–63) | 58 (29–60) | 4 (3–5) | 10.3 (8.3–18.5) |
| B | 57 (54–59) | 57 (54–59) | 55 (54–57) | 2 (1–2) | 7.6 (6.1–12.0) |
| B′ | 57 (56–58) | 57 (55–58) | 55 (54–56) | 1 (1–2) | 7.5 (5.6–10.2) |

結果の読み方:

- **B ではメディアが 1 往復(100 ms)早く届き**、DTLS のデータグラムが失われてもメディアは遅れません。遅延を加えた測定では、すべての回(160 回中 160 回)で、DTLS の完了前に SRTP が流れていました。ループバックでは、両者はほぼ同時に完了します。DTLS を完全に遮断した場合も、統合テストで確認しています。
- **B でも DataChannel が早く開くことはありません。** DTLS ハンドシェイクを待つ点は同じで、その往復回数も変わらないためです。
- **A には、損失がなければ測定できるほどのコストはありません。** 大きくなったフライトも、続けて一度に送られるためです。損失がある場合は、片方向 7〜9 個のデータグラムのどれかが失われる確率が上がり、失われるとそのフライトは 400 ms の再送タイマーを待ちます。
- ループバックの時間は、ほとんどが ICE のタイマーによるものです。ループバックでは「ICE 接続から DTLS 接続まで」と CPU の列を見てください。CPU 時間には、両方のピア、中継、テスト用メディアが含まれます。
- 90 パーセンタイルで DataChannel が 3〜4 秒になるのは、SCTP 自身の最初の再送タイマー(3 秒)によるもので、どの方式でも起こります。

### バイト数とデータグラム数

SDP は、音声なしで、映像の m-line 1 つと DataChannel 1 つを持つ offer / answer です。DTLS client は answerer です。「レコード数」は DTLS ハンドシェイクのレコード数で、1 つのデータグラムに収まらないメッセージは複数のレコードに分割されます。

| 方式 | offer(バイト) | answer(バイト) | client のフライト 1 | server のフライト | client のフライト 2 | レコード数 client / server |
| --- | --- | --- | --- | --- | --- | --- |
| 基準 | 1167 | 1165 | 1356(2 データグラム) | 1897(2) | 605(1) | 5 / 6 |
| A1 | 1167 | 1165 | 1354(2) | 7905(9) | 6616(7) | 10 / 11 |
| A2 | 1167 | 1165 | 1354(2) | 5412(7) | 4123(5) | 8 / 9 |
| B | 2658 | 2485 | 1403(2) | 1332(3) | 66(1) | 3 / 4 |
| B′ | 2658 | 2485 | 196(1) | 219(2) | 66(1) | 2 / 3 |

証明書は両方のピアが送るので、接続 1 本あたり A1 では約 12 KB、A2 では約 7 KB 増えます。B では、1.5 KB が offer に、1.3 KB が answer に移ります。

### 処理ごとの CPU 時間

500 回の中央値(µs)。括弧内は 10〜90 パーセンタイル:

| 処理 | 時間 | 使う方式(ピアごと) |
| --- | --- | --- |
| ECDSA P-256 の鍵と自己署名証明書の生成 | 76 (71–86) | 基準 |
| ML-DSA-44 の鍵と自己署名証明書の生成 | 353 (230–759) | A1 |
| ML-DSA-44 の鍵と無署名証明書の生成 | 93 (90–100) | A2 |
| ECDSA P-256 の署名 / 検証 | 32 (31–48) / 49 (48–52) | 基準 |
| ML-DSA-44 の署名 / 検証 | 315 (196–673) / 81 (80–83) | A1、A2 |
| HPKE の鍵ペア生成 | 58 (57–62) | B の offerer |
| HPKE のカプセル化 | 101 (97–122) | B の answerer |
| HPKE のカプセル化解除 | 72 (70–88) | B の offerer |
| DTLS 鍵交換 X25519(両側の合計) | 118 (117–122) | B′ |
| DTLS 鍵交換 X25519MLKEM768(両側の合計) | 204 (202–216) | B′ 以外のすべて |

ML-DSA の署名は、条件を満たす候補が得られるまで繰り返すので、ばらつきが大きくなります。認証のコストは、ピアごとに約 0.16 ms(基準)、0.75 ms(A1)、0.49 ms(A2)、0.10〜0.13 ms(B)です。

これらは方式そのもののコストです。werift の ML-DSA モードは、このほかに `isMlDsa44Supported()` で実行環境を確認します。この確認では、設定の検証のたびと DTLS ソケットの作成のたびに、鍵ペアを 1 つ生成します(約 0.1 ms)。上の接続時間とプロセスの CPU 時間には、この確認の分に加えて、現在の werift ではもう行わない、証明書ごとに 1 つ余分な鍵ペア生成の分も含まれています。

## 互換性

| 相手 | 基準 | A1 / A2 | B |
| --- | --- | --- | --- |
| werift | 対応 | 対応 | 対応 |
| Chromium 159 | 対応 | **非対応**:DTLS ハンドシェイクが失敗する | **非対応**:`required` は offer / answer の段階で拒否される。`preferred` は証明書で接続する |
| Firefox 159 | 対応 | **非対応**:DTLS ハンドシェイクが失敗する | **非対応**:Chromium と同じ |
| BoringSSL(`a204be27`)、DTLS のみ | 対応 | 対応。アプリが ML-DSA の検証を有効にすれば(BoringSSL のデフォルトの一覧には含まれない)、どちらのロールでも相互認証できる | **非対応**:BoringSSL にあるのは RFC 9258 の PSK importer だけで、草案は通常の外部 PSK を使う |
| Pion | 対応 | **非対応**(見込み、未試験) | **非対応**(見込み、未試験) |

実験的なモードが、結果として ECDSA や DTLS-SRTP での接続になることはありません。例外は、そのフォールバックを目的とする `"sdp-hpke-preferred"` だけです。次のケースをテストしています。

| ケース | 結果 | テスト |
| --- | --- | --- |
| DTLS 1.2 も有効にしている、ECDSA 証明書を設定している、実行環境が ML-DSA / ML-KEM に対応していない | コンストラクタと `setConfiguration()` が例外を投げる | `packages/webrtc/tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts` |
| 相手が ECDSA / RSA の証明書しか持たない、またはその CertificateVerify を送ってくる | ハンドシェイクが失敗する | `packages/webrtc/tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts`、`packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts` |
| `required` モードで、answer に `a=hpke:enc` がない | `setRemoteDescription()` が reject する | `packages/webrtc/tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts` |
| PSK binder が一致しない(公開鍵またはカプセル化された秘密が途中で変えられた) | ハンドシェイクが失敗し、SRTP が止まる | `packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts`、`packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts` |
| `preferred` モードで、HPKE の answer から `a=hpke` の行が取り除かれた | `setRemoteDescription()` が reject する(その answer には fingerprint がないため) | `packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts` |
| すべてのモードで Chromium、Firefox に接続する | 上の表のとおり | `e2e/tests/datachannel/peerAuthentication.test.ts` |

実際に使われた方式は、transport stats の `warpPeerAuthentication` で確認できます。

## 各方式で変わること

| | A1 / A2 | B |
| --- | --- | --- |
| SDP | 変更なし | `a=hpke` の行が増える。answer とそれ以降の description には `a=fingerprint` がない。最初の offer と answer はそれぞれ約 1.3〜1.5 KB 増える |
| DTLS | `signature_algorithms` と CertificateVerify に `mldsa44`、新しい種類の証明書 | 外部 PSK(`pre_shared_key`、`psk_dhe_ke`、binder)。証明書のメッセージも `use_srtp` もない |
| SRTP | 変更なし | DTLS exporter ではなく HPKE から得た鍵を、DTLS より前、answer を適用した時点で設定する |
| WebRTC API | ML-DSA の鍵を持つ `RTCCertificate` | 表示できる証明書や fingerprint がない。DTLS transport が `"connecting"` の間も SRTP が流れうる |

### 鍵

| | A1 / A2 | B |
| --- | --- | --- |
| 生成 | 接続ごとに ML-DSA の鍵ペア 1 つ | 鍵交換ごとに KEM の鍵ペア 1 つ(その交換の最初の offer で生成) |
| 保持 | 秘密鍵を、接続が続く間 | KEM の秘密鍵は、最初の有効な `a=hpke:enc` を開くまで。PSK は、DTLS の認証が済むまで。SRTP の鍵は、transport が閉じるまで |
| 破棄 | 接続とともに | 上の各時点で上書きし、`close()` ですべて上書きする。JavaScript の実行環境にコピーが残っている可能性はある |
| 再ネゴシエーション | 変更なし(`a=fingerprint` を繰り返す) | `a=hpke:existing` を使う。鍵を設定した transport を使っている間は、新しい鍵を拒否する |
| ICE restart | 同じ DTLS アソシエーションと鍵を使い続ける | 同じ。DTLS の接続中でも、SRTP は新しい経路に移る |
| 前方秘匿性 | すべて DTLS の鍵交換による | DataChannel は同じく DTLS の鍵交換による。SRTP は、KEM の秘密鍵が消去されている場合に限られる |

### シグナリングへの信頼

基準も含めて、どの方式も offer と answer を信頼します。これらを**改ざん**できる攻撃者は、fingerprint や公開鍵を差し替えて中間者になれます。一方、読まれるだけなら、B も含めてどの方式でも鍵は漏れません。見えるのは公開鍵とカプセル化された秘密だけだからです。

違いは 2 つ残ります。

- A では、相手がハンドシェイクの中で秘密鍵を持っていることも証明します。B では、メディアも含めてすべてが、シグナリングでの 1 回の交換にかかっています。
- `"sdp-hpke-preferred"` は、offer から `a=hpke` を取り除く攻撃者によってダウングレードされえます。その攻撃者は fingerprint も差し替えられるので、SDP を改ざんできる攻撃者が新しく得るものはありません。それでも、接続は気付かれないまま耐量子の認証を失います。`"sdp-hpke-required"` を使うか、`warpPeerAuthentication` を確認してください。

[移行ガイド](./post-quantum.ja.md#werift-が守るもの)で説明しているとおり、シグナリングサーバ自体の認証には、今も従来方式の HTTPS 証明書が使われています。ここで比較したどの方式も、それを変えるものではありません。

## 長所と短所

| | 長所 | 短所 |
| --- | --- | --- |
| A1 | 信頼モデルの変更が最も小さい。自己署名を検証するコードにも受け入れられる | ハンドシェイクが最も大きい。誰も必要としない署名がある |
| A2 | A1 と同じ利点に加えて、接続ごとに 5 KB 少なく、証明書の生成も軽い | ECDSA より約 7 KB 多く、損失があると影響が出る。証明書を解析するすべての箇所で RFC 9925 への対応が必要 |
| B | メディアの開始が 1 往復早い。ハンドシェイクが最も小さい。CPU 時間が最も少ない。証明書が不要 | SDP、DTLS の PSK、SRTP に新しい経路が必要。SDP が大きくなる。メディアの鍵が 1 つの KEM 鍵に依存する。相互接続できる相手がない。草案に未定の点が多い |

## 未解決の点と仮の決定

以下はどれも、WebRTC の標準として決まったものではありません。コードでも、仮の決定であることを明記しています。

**A**

- *RFC 9925 の証明書の受け入れ*:この RFC は、パス検証でこの種の証明書を受け入れることを禁じています。werift は、WebRTC 一般と同じくパス検証を行わず、fingerprint を照合するので、ML-DSA モードに限って受け入れます。これを認める WebRTC の仕様はまだありません(W3C webrtc-extensions #207 で議論中)。issuer には subject のコピーを入れています。
- *コードポイント*:`mldsa44` = `0x0904` は draft-ietf-tls-mldsa によるもので、変わる可能性があります。
- *ネゴシエーション*:SDP では ML-DSA を使うことを通知しないので、対応していない相手とはハンドシェイクで失敗します。ブラウザと併用する環境では、通知の仕組みか、`signature_algorithms` に応じて選ぶ 2 枚目の証明書が必要です。

**B**(draft-lennox-avtcore-sdp-hpke。版番号のない骨子)

- *`info` と exporter context のエンコード*:各要素の前に 32 ビットの長さを付け、先頭の要素を `sdp-hpke info`、`sdp-hpke srtp`、`sdp-hpke dtls psk` のいずれかにします。`info` には、提示されたすべての `hpke:pk` の値と、選ばれた tag が入ります。ICE の認証情報や SDP の他の部分は束縛しません。
- *名前*:`MLKEM768-X25519`(draft-ietf-hpke-pq の KEM `0x647a`)と `HKDF-SHA256` を使います。KEM と KDF はそれぞれ 1 種類だけで、行はセッションレベルに置きます。
- *`a=hpke:srtp`*:メディアがなくても、最初の offer と answer に入れます。後から同じ鍵交換のままメディアを追加できるようにするためです。RTP メディアがあるのに使える profile がない description は拒否します。提示した profile の一覧は、草案の記述どおり、SRTP の exporter context だけに束縛されます。そのため、シグナリングで一覧から profile が 1 つ取り除かれると、DTLS は接続できますが、SRTP の鍵が食い違い、メディアは届きません。answer が選んだ profile を変えた場合も同じです。
- *BUNDLE とメディアの再追加*:transport は 1 つだけです(`bundlePolicy: "max-bundle"`)。すべてのメディアを削除してから再び追加した場合に、SRTP の鍵の再利用をどう避けるかは、草案に書かれていません。werift は、transport が続く限り、パケットカウンタも含めて同じ SRTP セッションを使い続けます。鍵交換は、m-line を 1 つも受け入れない最初の answer で終わります。その answer は両方のピアに見えるので、どちらかがその交渉の前や途中でメディアを追加していても、両者の判断は一致します。次の offer には、新しい transport のための新しい `a=hpke:pk` が入り、古い鍵をそこへ移すことはありません。この鍵交換が証明書にフォールバックすることは、`"sdp-hpke-preferred"` でもありません。
- *answer の到着前や DTLS transport の開始前に届いた SRTP*:WARP の早期メディアと同じ上限付きのキューに保持し、鍵がそろった時点で順番どおりに渡します。`"sdp-hpke-preferred"` が証明書にフォールバックした場合は、`warp.earlyMediaPolicy` が `"buffer"` でない限り、DTLS の開始時にキューを破棄します。
- *上限*:SDP HPKE のモードでは、`a=hpke` の行が 16 を超える SDP と、4096 文字を超える値を含む SDP を拒否します。他のモードは、これらの行を無視します。
- *answer が失われた場合や開けない場合*:answerer はすでに自分の鍵を使っていますが、offerer には鍵がなく、鍵を更新する手段もありません。その後の両者間の offer は拒否されるので、新しい `RTCPeerConnection` を作ってください。
- *`experimentalPeerAuthentication` の変更*:DTLS transport ができるまでは、`setConfiguration()` で変更できます。ただし、offer が保留中の間は変更できません。その offer には、現在のモードの鍵または証明書が入っているためです。
- *SRTP が流れている間に DTLS が失敗した場合*:transport は `"failed"` になり、SRTP は止まります。
- *非対応*:既存の transport での新しい鍵交換、`pranswer`、forking、SPED、early data、DTLS 1.2、RFC 9258 の PSK importer。
- *メディアだけのセッション*:草案では DTLS は不要ですが、werift では DTLS も実行します。
