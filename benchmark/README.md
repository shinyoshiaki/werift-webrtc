# Werift WebRTC DataChannel ベンチマーク

このパッケージはWerift WebRTCのDataChannelに対するベンチマークテストを提供します。

## 機能

以下の3種類のベンチマークが利用可能です：

1. **シンプルテスト** (`simple`): 基本的なRTT（往復時間）測定。1KBのデータを使用した単純なエコーテスト。
2. **サイズテスト** (`size`): 異なるサイズのデータ（1KB, 10KB, 100KB, 1MB）を使用したパフォーマンス測定。
3. **オプションテスト** (`options`): DataChannelの各種設定（順序保証、再送回数、パケット生存時間）による性能の違いを評価。

## セットアップ

必要な依存関係をインストールします：

```sh
npm install
```

## 実行方法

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

`dtls.peerAuthentication`（実験的）の各方式を、同じ条件（遅延・損失を加える UDP 中継越し）で比べます。初回メディアと DataChannel open までの時間、SDP と DTLS のバイト数、CPU 時間を Markdown の表で出力します。`npm install` は不要です（Node.js 24.7+、リポジトリのルートで `npm ci` 済みであること）。結果と読み方は `docs/security/post-quantum-peer-authentication.md` にあります。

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
