# 他に基本的なユースケースについて全体的にパフォーマンス改善できるところがないか探して改善する。libdatachannelに近いCPU性能を出したい

- 元の description は空。要求はタイトルのとおり（「他に」＝ DataChannel の小さいメッセージを扱った `1bf45505` の続き）。
- GitHub Issue: タイトルにも description にも番号がなく、**特定できなかった**。作業環境に `gh` がなく、Issue の検索もしていない。
- 調査時点のリビジョン: `70dafb4ab`（以下「変更前」）
- 表記: **［事実］** は計測・コードで確かめたこと、**［推測］** は確かめていないこと。

## 1. 目的と背景

- 基本的なユースケース（DataChannel の小メッセージ、DataChannel の大量転送、映像 RTP の送受信、SFU の中継、接続確立、待機）を libdatachannel と同じ条件で測り、差の大きいところから CPU コストを下げる。
- `1bf45505` は小さい DataChannel メッセージだけを対象にし、「映像（SRTP）の大量送信時のスループット改善」を範囲外にしていた。

### 変更前の計測［事実］

`benchmark/use-cases.ts`（本チケットで追加）、Node.js v24.24.0、16 vCPU の共有ホスト、両ピアとも同一プロセス。libdatachannel は node-datachannel 0.33.7（libdatachannel 0.24.6）。5 秒の計測 1 回の概数。

| シナリオ | 単位 | werift | libdatachannel | 比 |
| --- | --- | --- | --- | --- |
| dc-small（100 B、1000 msg/s、エコー） | µs/往復 | 70.6 | 61.9 | 1.1 |
| dc-bulk（16 KiB、順序保証、最大速度） | CPU ms/MB | 28.8 | 10.6 | 2.7 |
| rtp（1100 B、2000 pps、1 対 1） | µs/packet | 43.8 | 16.4 | 2.7 |
| sfu（1000 pps を 5 人へ） | µs/配送 packet | 31.2 | 15.9 | 2.0 |
| connect（接続と切断） | ms/接続 | 7.5 | 2.4 | 3.1 |
| idle（20 接続、通信なし） | µs/秒/接続 | 約 480（25 秒計測） | 約 130 | 3.7 |

下限の目安［事実］: Node.js の `dgram` だけの送受信が約 12 µs/packet。AES-128-GCM（1100 B）は暗号化 2.5 µs、復号 2.2 µs。これだけで約 17 µs になるので、純 TypeScript のままでは rtp を libdatachannel と同等（16 µs）にはできない。**縮められるのは残りの約 27 µs（werift の JS とその GC）**である。

### プロファイルで見つけた無駄［事実］

1. `getBit`（`packages/common/src/bits.ts`）が数値を 2 進文字列と配列に変換して取り出す。rtp の CPU の約 10 %、ヒープ割り当ての約 30 %。
2. 受信 RTP のヘッダーを認証前と復号後の 2 回解析し、復号結果をヘッダー付きの新しいバッファーへ複写する。
3. SRTP の replay window が 1024 ビットの `BigInt` で、1 パケットごとに作り直す。
4. `uint32Add` が `BigInt`、`int` が文字列経由。`ntpTime` は拡張を交渉していなくても毎パケット計算する。
5. SCTP が DATA 1 パケットごとに SACK を返す（RFC 9260 §6.2 は「少なくとも 2 パケットに 1 回」）。dc-bulk の受信側で SACK の送信が約 18 %。
6. CRC32c が呼び出しごとに 15 個の表を配列の分割代入（イテレーター）で取り出す。
7. STUN の consent で、メッセージの組み立てと解析の割り当てが多い（idle の割り当ての大半）。

## 2. 変更内容

| 番号 | 内容 | 対象 |
| --- | --- | --- |
| A | `benchmark/use-cases.ts`（6 シナリオ、werift / libdatachannel、別リビジョンの計測）と交互計測の `benchmark/compare.ts` を追加し、README に手順を書く | `benchmark/` |
| B | `getBit`・`uint32Add`・`int`・CRC32c を数値演算にする | `packages/common` |
| C | replay window を固定長のビット表にする。復号後のヘッダー再解析と複写をなくす | `packages/rtp/src/srtp` |
| D | RTP の送受信で毎パケット作っている不要な値・配列を減らす | `packages/webrtc/src/media`、`packages/rtp/src/rtp` |
| E | SACK を「2 パケットに 1 回、端数は同じイベントループの周回の終わり」にし（開始時・300 ms 以上の途切れの後・損失の後は毎パケット）、スロースタートの増加を 1 SACK あたり最大 2 パケット分にする | `packages/sctp` |
| F | STUN と接続確立は、プロファイルで効果を確かめられたものだけ直す | `packages/ice-server`、`packages/dtls` |

## 3. 制約と注意点

- 公開 API と、RTP / SRTP / STUN のワイヤ上のバイト列は変えない。変わるのは E の SACK の頻度とスロースタートの速さだけ。
- 壊れたパケットの扱いを変えない。`getBit` は範囲外の読み出し（`undefined`）で例外になることに codec の解析が依存しているので、例外を残す。
- SACK: 欠落・重複・順序の入れ替わりを見つけたときは、これまでどおりすぐ返す。端数の 1 パケットを 200 ms 待たせない。
- 復号したヘッダーと payload は、認証に成功した後でだけ外へ渡す。
- `// werift:sans-io` のファイルは scriptc の `--lib` ビルドを保つ（AGENTS.md Do 14）。
- node-datachannel はネイティブ依存なので、リポジトリの依存に加えない。
- 共有ホストではばらつきが大きいので、変更前後を別プロセスで交互に測り、中央値で比べる。

## 4. 完了条件（確認方法）

1. `benchmark/` の手順だけで 6 シナリオを werift・libdatachannel・別リビジョンで測れる（README のとおりに実行する）。
2. 変更前との比（`benchmark/compare.ts`、交互 5 回以上の中央値）: rtp と sfu の CPU が 25 % 以上減る。dc-bulk の CPU/MB が 15 % 以上減る。
3. dc-small・connect・idle の CPU が悪化しない（中央値で +5 % 以内）。
4. 変更前・変更後・libdatachannel の数値と、残る差の理由を「5. 結果」に書く。
5. 置き換えた関数（`getBit`、`uint32Add`、CRC32c、replay window、SRTP の復号）が変更前と同じ結果になることを、旧実装をオラクルにしたテストで確かめる。
6. SACK の頻度と、欠落・重複時に即時で返すことをテストで確かめる。輻輳制御の既存のテストと PBT が通る。
7. `npm run type`、`npm run test:small`、`npm run test:browser --workspace packages/rtp`、`npm run sans-io:scriptc`、`npm run test:interop-develop`（packages/webrtc）、`npm run doc:check` 相当、影響するパッケージの `pbt:deep` が通る。
8. `changelog.md` の Unreleased に記載する。

## 5. 結果

### 計測（完了条件 2〜4）［事実］

`benchmark/compare.ts`、変更前 `70dafb4ab`、交互 5 回の中央値、暖機 8 秒・計測 8 秒（idle は 4 秒・25 秒）、`PARALLEL=3`。
他の作業も動いている共有ホスト（load average 約 45）で測ったので、絶対値は 1 章の表より大きい。比だけを見る。

| シナリオ | 単位 | 変更前 | 変更後 | 変化 | libdatachannel | 変更後 / libdatachannel |
| --- | --- | --- | --- | --- | --- | --- |
| dc-small | µs/往復 | 102.4 | 101.8 | −0.6 % | 102.6 | 1.0 |
| dc-bulk | CPU ms/MB | 50.7 | 41.1 | **−18.9 %** | 14.5 | 2.8 |
| dc-bulk | Mbps | 167 | 215 | +29 % | 684 | 0.31 |
| rtp | µs/packet | 71.8 | 49.4 | **−31.3 %** | 25.0 | 2.0 |
| sfu | µs/配送 packet | 69.0 | 49.1 | **−28.9 %** | 25.6 | 1.9 |
| connect | ms/接続 | 15.2 | 14.7 | −3.6 % | 5.2 | 2.8 |
| idle | µs/秒/接続 | 1102 | 1077 | −2.3 % | 323 | 3.3 |

### 計画から増えた変更

- **GC**: JS スレッドの外（GC の補助スレッド）が rtp で約 2 割、sfu で約 3 割の CPU を使っていた。rtp の JS ヒープ割り当ては
  1 パケット約 26.5 KB → 9.3 KB になった。長い `async` 関数は変数すべてを含むフレームを呼び出しごとに割り当てるので、
  `RTCRtpSender` の送信経路を同期の段階と短い調整役に分けた（段階の順序と、待った後の再確認は同じ）。
- **スロースタート（E）**: SACK を半分にしただけでは、遅延のある回線で立ち上がりが遅くなった
  （片道 25 ms・2 MB: 487 → 649 ms、片道 75 ms: 1442 → 1893 ms）。RFC 9260 §7.2.1 の L を 2 にして、503 ms・1455 ms に戻した。
  T3 満了後は L = 1（RFC 3465 §2.3）。損失 0.2 %・1 % の転送時間は、乱数 6 通りで前後の差がばらつきの範囲だった。
- **F**: 待機と接続で、`abort()` が作る `DOMException`（どちらも約 5 %）と、決着済みの STUN トランザクションの例外を作らないようにした。
  STUN メッセージは 1 つのバッファーに書く。idle・connect への効果は小さい（上の表）。

### 残る差の理由

- **rtp / sfu**: 残りの大半は `dgram` の送受信と `node:crypto`（パケットごとに暗号オブジェクトを作る API しかない）で、TypeScript 側では減らせない。
  werift 自身の JS は変更前の約半分になった。
- **dc-bulk**: 16 KiB を約 1.2 KB の DATA に分け、1 つずつ DTLS で暗号化して `dgram` で送る費用が、パケット数に比例して残る。
- **connect / idle**: 証明書と鍵の解析、STUN の組み立て・HMAC と、タイマー・イベントに広く分散していて、1 か所で大きく減る場所は見つからなかった。

### 検証（完了条件 1・5〜8）

- 旧実装をオラクルにしたテスト: `packages/rtp/tests/pbt/packetOracle`。SACK とスロースタート: `packages/sctp/tests/sack.test.ts`。
  STUN のバイト列: `packages/ice-server/tests/wire-order.test.ts`。
- 成功: `npm run type`、`npm run test:small`、`npm run sans-io:scriptc`、`npm run test:browser --workspace packages/rtp`、
  `npm run e2e`（137 件）、`pbt:deep`（rtp・ice・dtls・sctp・webrtc。確定した失敗 0）、`npm run doc` の再生成が一致。
- `npm run test:interop-develop`（相手は変更前 `70dafb4ab`）: 161 件すべて成功。DTLS の損失テスト 48 件は再試行なし（`--retry=0`）でも成功。
  - 当初は `warp SPED + DTLS 1.3/1.2 … first client-hello-1 lost` の 1 件が、変更前どうしの組み合わせでも 8 回中 8 回失敗していた。
  - 原因はテスト補助の不備で、製品の不具合ではない。SPED では最初の ClientHello が `Connection.send` を通らず `protocol.sendData` で直接送られるので、
    `Connection.send` を監視する `dropFirstDtlsFlight` は何も落とせなかった。以前は 400 ms 後の再送を落として通っていたが、
    早く届いた ClientHello を保持する改善で再送が不要になり、失敗するようになった。
  - `packages/webrtc/tests/interop/develop/harness.ts` の監視場所を各 ICE protocol の `sendData` に移して直した。

### メモリの確認（変更前 `067d43418` との比較）［事実］

- `npm run memleak` の各シナリオ（1 時間相当、connection・datachannel・media・renegotiation）は変更前後とも「リークなし」で、終了時の heap の差は 0.2 MB 以内。
- 1 本の接続を使い続ける計測（dc-small 12 万・dc-bulk 4.8 万メッセージ、rtp 24 万・sfu 9.6 万パケット）でも、GC 後のメモリは横ばい。
- **見つけて直した問題**: `SrtpSession.decryptPacket()` のヘッダー拡張が受信データグラムのビューだったので、アプリなどが
  パケットを保持すると暗号文も丸ごと残った（1100 バイトの payload・拡張 3 個で 1 個あたり約 2.1 → 3.3 KB）。拡張を専用の小さなバッファーに写し、
  データ領域は変更前と同じ量に戻した（JS ヒープを含めると約 1.45 → 1.77 KB）。復号の CPU 時間の差はばらつきの範囲。
  テスト: `packages/rtp/tests/srtp/decryptPacket.test.ts`。

### Chrome（dcsctp）からの受信の速度低下と対策［事実］

- **問題**: dcsctp はスロースタートで、確認された量によらず 1 SACK あたり最大 1 パケット分しか cwnd を増やさない。
  SACK を一律に 2 パケットに 1 回へ減らすと、遅延・損失のある回線で Chrome → werift が遅くなった。pion はバイト数で増やすので影響しない。
- **対策**（`packages/sctp/src/sctp.ts` の `beginDataPacket`）: 次の間は、次の DATA が届いたときに前のパケットの SACK を先に返し、1 パケットに 1 つの SACK にする。
  - 関連付けの開始時と、DATA が 300 ms 以上途切れた後: 2000 パケット（cwnd が受信ウィンドウ 1 MiB に届くまでの約 1,800 パケットを覆う）。
  - 欠落・重複の後: 200 パケット。最初は 2000 にしたが、最大速度の転送では UDP の受信バッファーあふれが約 2,400 パケットに 1 回起き、
    ほぼ常に毎パケットになって dc-bulk の削減が −0.6 % まで消えたので短くした。T3 満了後のスロースタートは「途切れ」で検出する。
  - 1 周回に 1 パケットのまばらな通信では回数を使わず、SACK はこれまでどおり返信に相乗りできる。

Chrome 159 → werift の所要時間。変更前と同じ乱数の組で比べた中央値（かっこ内は平均の変化の 95 % 信頼区間）:

| 条件（遅延は片道） | 組数 | 変更前 | 一律に削減 | 対策後 |
| --- | --- | --- | --- | --- |
| 64 KB、25 ms | 12 | 167 ms | 215 ms（+25〜+33 %） | 164 ms（−3〜+4 %） |
| 1 MB、75 ms | 12 | 1136 ms | 1408 ms（+17〜+34 %） | 1102 ms（−7〜+5 %） |
| 4 MB、75 ms | 12 | 2520 ms | 2789 ms（−3〜+18 %） | 2579 ms（−20〜+19 %） |
| 512 KB、10 ms、損失 1 % | 40 | 406 ms | 723 ms（+17〜+61 %） | 383 ms（−5〜+2 %） |
| 6 MB、10 ms、損失 0.2 % | 40 | 3260 ms | 3716 ms（+4〜+23 %） | 3321 ms（−6〜+7 %） |

- pion v4.2.30 → werift（1 MB、75 ms、40 組）: 1412 → 1424 ms（−6〜+13 %）。
- werift → Chrome（1 MB、25 ms、39 組）: 所要時間の平均の変化は −25〜+7 % で差は見えない。ただし再送の中央値は 約 57 → 97（一律に削減）・118（対策後）パケットに増えた
  （送信側のコードは両者で同じ）。
  - 原因［事実］: 2 つの変更を別々に入れ替えて 40 回ずつ比べると、増やしているのはスロースタートの L = 2 だけだった（再送の平均 11 → 23、SACK の削減だけなら 15）。
    Chrome の UDP 受信バッファーのあふれによる実際の損失で（再送 3368 個に対し破棄 3360 個）、所要時間は 693 → 530 ms に短くなっている。
  - 対応: 送信間隔をならす仕組み（ペーシング）は、サブタスク `c013dc82-56f7-41ce-8244-0d711625e4dc` で扱う。
- CPU（変更前 `70dafb4ab`、交互 5 回の中央値）: dc-bulk 48.33 → 37.39 ms/MB（**−22.6 %**）、dc-small 93.9 → 92.2 µs/往復（−1.8 %）。
- 成功: `npm run type`、`npm run test:small`、`npm run e2e`、`pbt:deep`（sctp・webrtc。確定した失敗 0）。
  テスト: `packages/sctp/tests/sack.test.ts`。
