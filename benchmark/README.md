# Werift WebRTC DataChannel ベンチマーク

このパッケージはWerift WebRTCのDataChannelに対するベンチマークテストを提供します。

## 機能

以下のベンチマークが利用可能です：

0. **ユースケース別 CPU** (`use-cases` / `compare`): DataChannel の小メッセージと大量転送、RTP、SFU、接続確立、待機の CPU コスト。別リビジョンや libdatachannel と比べられる。
0. **CPU テスト** (`cpu`): 小さいメッセージを高頻度にやり取りする負荷（低スペック端末の制御チャネル相当）での CPU 使用率・送受信数・UDP 送信数・イベントループ遅延。

1. **シンプルテスト** (`simple`): 基本的なRTT（往復時間）測定。1KBのデータを使用した単純なエコーテスト。
2. **サイズテスト** (`size`): 異なるサイズのデータ（1KB, 10KB, 100KB, 1MB）を使用したパフォーマンス測定。
3. **オプションテスト** (`options`): DataChannelの各種設定（順序保証、再送回数、パケット生存時間）による性能の違いを評価。

## セットアップ

インストールは不要です。各スクリプトはリポジトリの `packages/*/src` を直接読み込み、
Node.js の型ストリッピング（`node --import ../tools/node-ts/register.mjs`、Node.js 22.18+）で実行します。

## 実行方法

### ユースケース別 CPU（別リビジョン・libdatachannel との比較）

```sh
SCENARIO=rtp npm run use-cases                      # 1 シナリオを 1 回
IMPL=libdatachannel NODE_DATACHANNEL=/tmp/ndc SCENARIO=rtp npm run use-cases
```

| `SCENARIO` | 内容 | 主な値 |
| --- | --- | --- |
| `dc-small` | 100 B を 1000 件/秒で送り、相手がエコー（順序なし・再送なし） | `cpuUsPerUnit`（往復あたり µs） |
| `dc-bulk` | 16 KiB を順序保証・再送ありで最大速度 | `cpuMsPerMB`、`mbps` |
| `rtp` | 1100 B の映像 RTP を 2000 pps で 1 対 1 | `cpuUsPerUnit`（パケットあたり µs） |
| `sfu` | 1000 pps を受けて 5 人へ中継 | `cpuUsPerUnit`（配送 1 パケットあたり µs） |
| `connect` | 接続と切断の繰り返し | `cpuUsPerUnit`（1 接続あたり µs） |
| `idle` | 通信のない 20 接続 | `cpuUsPerUnit`（1 秒・1 接続あたり µs） |

どちらの実装でも全ピアが同じプロセスにいるので、送信と受信（と libdatachannel のスレッド）を合わせた CPU になります。
環境変数は `use-cases.ts` の先頭にあります。libdatachannel は `node-datachannel` を使います。リポジトリの依存ではないので、
別のディレクトリーに入れて `NODE_DATACHANNEL` で渡してください（`mkdir /tmp/ndc && cd /tmp/ndc && npm init -y && npm i node-datachannel`）。

変更の前後は `compare` で比べます。シナリオごとに各側を別プロセスで交互に測り、中央値を表にします。

```sh
git worktree add --detach /tmp/werift-base <rev>
ln -s "$(git rev-parse --show-toplevel)/node_modules" /tmp/werift-base/node_modules   # 依存が同じ場合
ln -s "$(git rev-parse --show-toplevel)/packages/webrtc/node_modules" /tmp/werift-base/packages/webrtc/node_modules
BASE=/tmp/werift-base NODE_DATACHANNEL=/tmp/ndc npm run compare
BASE=/tmp/werift-base SCENARIOS=rtp,sfu ROUNDS=7 npm run compare
BASE=/tmp/werift-base SCENARIOS=idle SECS=25 npm run compare
```

- `ROUNDS`（既定 5）、`SECS` / `WARMUP_SECS`（既定 8 / 8）。暖機が短いと、最適化前のコードを測ってしまう
- 全プロセスで V8 の新世代の大きさをそろえる（semi-space 16 MB。`SEMI_SPACE_MB` で変更、`0` で V8 の既定の動作）。既定の動作では、ヒープのわずかな差で新世代が 13 MB で止まるか 25 MB に広がるかが分かれ、それだけで `dc-small` の CPU が約 25% 変わる
- `CONTROL=1` で変更前をもう 1 回測る（`base again`）。`base` との差が測定の揺れなので、それより小さい `new` の差には意味がない
- `PARALLEL=3` で 3 シナリオを同時に測る。早く終わるが絶対値は高く出るので、同じ実行の中でだけ比べる
- `idle` は STUN の確認（4〜6 秒おき）より十分に長く測る

### CPU テスト（パケットあたりの CPU コスト）

```sh
RATE=25 SECS=30 npm run cpu
# または
RATE=25 SECS=30 node --import ../tools/node-ts/register.mjs datachannel-cpu.ts
```

同一プロセス内の werift 2 ピアで `createDataChannel("control", { ordered: false, maxRetransmits: 0 })` を開き、
A が約 `SIZE` バイトの JSON を `RATE` 件/秒で送り、B がエコーします。ウォームアップ後の `SECS` 秒間について、次を出力します。

- CPU %（`process.cpuUsage()` の user + system を経過時間で割った値。1 コア = 100 %。2 ピアの合計）
- A の送信数、B のエコー数、A の受信数
- プロセスが送った UDP データグラム数（2 ピア合計、STUN を含む）
- イベントループ遅延の p50 / p99 / max（`perf_hooks.monitorEventLoopDelay()`）

| 環境変数 | 既定値 | 意味 |
| --- | --- | --- |
| `RATE` | `25` | A の送信レート（件/秒）。`0` は接続だけ（待機コスト） |
| `SECS` | `20` | 計測する秒数 |
| `WARMUP_SECS` | `3` | 計測前に負荷をかける秒数 |
| `SIZE` | `100` | メッセージのおおよそのバイト数 |
| `JSON` | なし | `1` で結果を JSON 1 行だけ出力 |

CPU % は 1 回ではぶれるので、次の手順で比べてください（変更前は
`git worktree add --detach <dir> <rev>` で作った別の worktree で同じコマンドを実行します）。

- 同一ホスト・同一 Node.js バージョンで測る
- ウォームアップを 10〜20 秒（`WARMUP_SECS=10`〜`20`）、計測を 60 秒以上（`SECS=60`〜）にする
- 変更前と変更後を交互に 7〜10 回測り、中央値とばらつき（最小・最大）を記録する
- `RATE=0` も測って固定コスト（待機中のタイマーなど）を把握する。固定コストを差し引いた値は原因分析に使い、
  合否はチケットどおりプロセス全体の CPU % で判定する
- `RATE=200` で変更前後の CPU プロファイルも比較し、新しい最適化は 1 つずつ入れて個別の効果を測る

```sh
for i in 1 2 3 4 5 6 7; do
  for dir in /tmp/werift-base /path/to/werift-webrtc; do
    (cd $dir/benchmark && RATE=200 SECS=60 WARMUP_SECS=10 JSON=1 \
      node --import ../tools/node-ts/register.mjs datachannel-cpu.ts)
  done
done
```

#### プロファイル

どの関数が CPU を使っているかは、V8 の CPU プロファイルで確かめます。

```sh
RATE=25 SECS=40 node --cpu-prof --cpu-prof-interval 200 --cpu-prof-dir /tmp/werift-prof \
  --import ../tools/node-ts/register.mjs datachannel-cpu.ts
```

`/tmp/werift-prof/*.cpuprofile` を Chrome DevTools の Performance パネル（または `chrome://inspect` の
「Open dedicated DevTools for Node」→ Profiler）で開き、Bottom-Up（自己時間）で上位の関数を見ます。

### シンプルテスト

```sh
npm run simple
```

基本的なDataChannelのRTT（往復時間）を測定します。1KBのデータを100回エコーしてRTTを計測します。

### サイズテスト

```sh
npm run size
```

複数のデータサイズを使用してパフォーマンスを評価します：
- 小サイズ (1KB)
- 中サイズ (10KB)
- 大サイズ (100KB)
- 超大サイズ (1MB)

### オプションテスト

```sh
npm run options
```

DataChannelの各種設定を変更してパフォーマンスを比較します：
- デフォルト設定（順序保証あり）
- 順序保証なし
- 再送回数制限
- パケット生存時間制限
- 順序保証なし＋再送なし

### 耐量子ピア認証の比較

```sh
npm run pq-peer-auth                               # すべて
npm run pq-peer-auth -- --only cpu                 # loopback | delay | loss | cpu
npm run pq-peer-auth -- --only loss --runs 100
```

`dtls.experimentalPeerAuthentication`（実験的）の各方式を、同じ条件（遅延・損失を加える UDP 中継越し）で比べます。初回メディアと DataChannel open までの時間、SDP と DTLS のバイト数、CPU 時間を Markdown の表で出力します。`npm install` は不要です（Node.js 24.7+、リポジトリのルートで `npm ci` 済みであること）。結果と読み方は `docs/security/post-quantum-peer-authentication.ja.md`（英語版: `post-quantum-peer-authentication.md`）にあります。

## 結果の出力

各ベンチマークでは以下の情報が出力されます：

- 平均RTT（往復時間）
- 最小RTT
- 最大RTT
- 中央値RTT
- スループット（Mbps）
- エラー数（該当する場合）
- パケットロス（該当する場合）

結果はテーブル形式とCSV形式の両方で出力されます。
