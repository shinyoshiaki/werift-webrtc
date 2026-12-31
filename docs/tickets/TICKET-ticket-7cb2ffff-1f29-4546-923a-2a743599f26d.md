# [ICE/UDP] Node.js cluster worker間でUDPポートが意図せず共有される

GitHub Issue: #1020

## 1. 目的と背景

### 目的

Node.js の cluster worker で werift を使ったとき、独立した ICE/UDP socket がそれぞれ専用のポートを持ち、自分宛てのデータグラムを確実に受信できるようにする。あわせて、同じ原因で起きる `ERR_INTERNAL_ASSERTION` による worker のクラッシュをなくす。

### 背景

- 下流の [monitor-cs 0e721ab](https://github.com/syuhadahanif13/monitor-cs/commit/0e721ab06d6ce3d2b786ae1b8a62dd72949273d6) は werift ^0.29.4 を cluster worker で使い、エフェメラルポート利用時に `ERR_INTERNAL_ASSERTION`(`node:internal/cluster/child`)で worker が落ちると報告している。回避策として worker ごとに固定ポート範囲を割り当てている。
- 原因は、werift が `dgram` の `socket.bind()` に `exclusive` を指定していないこと。既定の `false` では、cluster worker の bind は primary に依頼され、同じハンドルが worker 間で共有される([Node.js の公式文書](https://nodejs.org/api/dgram.html#socketbindoptions-callback))。

### 確認した事実

特記がなければ Linux、Node.js v24.18.0 での実測。`packages/common/src` は、元の調査対象 6125ff39 から HEAD まで変更なし。

**症状は 3 つあり、原因は同じ。**

| 症状 | 現行の結果 | 排他的 bind にした結果 |
| --- | --- | --- |
| A. worker 間のポート共有(エフェメラル、明示 `port`、`portRange`、udp4 / udp6 のすべて) | 2 worker が同じポートを取得。片方宛ての 10 データグラムが 8/2、6/4、3/7 などに分かれる | エフェメラルと `portRange` は別ポートになり、10/0 で届く。明示 `port` は 2 つ目が `EADDRINUSE` |
| B. **1 つの worker 内**で同じアドレスのエフェメラル transport を 2 本開く | `ERR_INTERNAL_ASSERTION`(uncaught exception) | 別ポートで両方成功 |
| C. mDNS socket(`.local` candidate の解決) | 2 worker が 1 本ずつ開くと応答を取りこぼす(解決 6/10 と 4/10)。1 worker で 2 本開くと B と同じクラッシュ | 10/10 と 10/10。2 本ずつでも 20/20 |

**B は元の説明で「未再現・別問題」としていた下流クラッシュと同じエラー。** `werift-ice` の `Connection` を 1 worker で 2 つ gather しても再現し、`exclusive: true` で解消する。

- 機構: `UdpTransport` は `bind({ address })` と、ポートを省略して呼ぶ。primary がハンドルのキーに連番を付けるのは `port === 0` のときだけなので、ポート省略だと 2 本目が同じキーになり、`child.js` の `assert(handles.has(key) === false)` に失敗する。素の dgram でも、ポート省略は落ち、`port: 0` は落ちない。
- この例外は IPC のメッセージ処理中に投げられるため、`UdpTransport.init()` の reject では捕捉できない。
- Node.js のバージョンに依存する。

| 系列 | クラッシュしない(実測) | クラッシュする(実測) |
| --- | --- | --- |
| 20.x | 20.19.5、20.19.6 | なし |
| 22.x | 22.19.0、22.21.1、22.22.0 | 22.22.2、22.23.2、22.24.0 |
| 24.x | 24.7.0、24.10.0、24.11.1 | 24.13.1、24.14.1、24.15.0、24.18.0、24.24.0 |
| 25.x / 26.x | 25.0.0、25.2.1 | 26.1.0、26.5.0 |

症状 A は、クラッシュしない 22.19.0 と 22.21.1 でも起きる。

### 確認できていないこと(推測)

- 下流のクラッシュが B と同一であること。エラーコード、発生箇所、発生条件は一致するが、下流の Node.js の正確なバージョンとスタックトレースは公開情報になく、下流アプリでの再現もしていない。
- Node.js 側で挙動が変わった具体的なコミット。上の表の境界だけを確認した。
- macOS など Linux 以外での挙動。

## 2. 実装する変更

### 必須

1. **`UdpTransport` の bind を常に排他的にする**(`packages/common/src/transport.ts:294`、`:296`)。
2. **`portRange` では、空きポートの探索と確保を 1 回の bind にまとめる**(`packages/common/src/transport.ts:249-263`)。探索用 socket を閉じてから bind し直す現在の方式をやめる。理由は 3 章。
3. **`findPort()` / `randomPort()` の bind も排他的にする**(`packages/common/src/network.ts:19`、`:64`)。どちらも公開 API なので、シグネチャと戻り値は変えない。現状の `findPort()` は、別 worker が使用中のポートを空きと返しうる。
4. **mDNS socket の bind を排他的にする**(`packages/ice/src/dns/lookup.ts` の `createMulticastDns()`)。`.local` candidate を受け取る接続が 1 worker に 2 つあるとクラッシュするため、1〜3 だけでは ICE 利用時のクラッシュが残る。
5. **回帰テスト**(5 章)。
6. **文書**
   - `changelog.md` の `Unreleased`: Bug Fixes に A〜C の修正、Behavior changes に「cluster worker 間で同じ明示 `port` を使うと、2 つ目は `EADDRINUSE` になる」を記載する。
   - `packages/webrtc/README.md` の「Fixed UDP port range」: cluster worker が同じ `icePortRange` を使う場合、ポートは共有されないので、全 worker の合計分を確保する必要があると追記する。worker ごとの範囲分割は不要になる。
   - TSDoc を変えた場合は `npm run doc` で生成文書を更新する。

### 対象外

- 共有を選ぶ公開オプション。独立した transport の受信が別 worker に渡る構成に正しい用途がないため、追加しない。1 socket を複数接続で使う要望は #650 で扱う。
- `packages/ice-server` の STUN / TURN 待受 socket。固定ポートの共有を利用者が意図している可能性がある。
- **別チケット候補**: TURN サーバーの relay socket(`packages/ice-server/src/node/turnServer.ts:473`)。`port: 0` を `exclusive` なしで bind している。同じ引数の素の dgram bind では、2 worker が同じポートを得た。`TurnServer` 自体では未確認。

### 変更不要と確認した箇所

- TCP ICE の待受(`packages/ice/src/stun/tcpProtocol.ts:60`)は、すでに `exclusive: true`。
- 経路調査(`packages/ice/src/internal/defaultRoute.ts`)は bind せず `connect()` を呼ぶ。この場合、Node.js 内部で `exclusive: true` が使われる。
- `StunProtocol` と TURN/UDP クライアントは `UdpTransport.init()` を通るため、1 と 2 で直る。

## 3. 実装アプローチ

### `exclusive: true` の追加だけでは足りない

排他的にすると、「探索 socket で確認 → 閉じる → 本 socket で bind」の隙間に別 worker が割り込み、`EADDRINUSE` で `init()` が失敗する。各 worker が同時に開く操作を 200 回繰り返した結果:

| worker 数 × 本数、範囲 | 現行 | `exclusive` 追加のみ | 本 socket で直接探索 |
| --- | --- | --- | --- |
| 2 × 1、100 ポート | 400 本中 200 本が重複 | 31 / 400 が失敗 | 失敗 0、重複 0 |
| 4 × 3、100 ポート | 2400 本中 1800 本が重複 | 319 / 2400 が失敗 | 失敗 0、重複 0 |
| 2 × 3、6 ポート(空きなし) | 1200 本中 599 本が重複 | 124 / 1200 が失敗 | 失敗 0、重複 0 |

直接探索は 22.21.1 と 26.5.0 でも、下 2 行の構成を各 100 回試して失敗 0、重複 0 だった。

### `UdpTransport.init()` の構成

既存の bind 処理(Promise 部分)を 1 ポート分の private メソッドに分け、範囲指定時は同じ `this.socket` で順に試す。

```ts
const { port, portRange } = this.options;
if (port || !portRange) {
  return this.bindSocket(port || undefined, address);
}
for (let p = portRange[0]; p <= portRange[1]; p++) {
  try {
    return await this.bindSocket(p, address);
  } catch (error) {
    if (this.closed) throw error; // init 中の close() は探索を続けない
  }
}
throw new Error("port not found");
```

- `bindSocket()` は `bind({ port, address, exclusive: true })` を呼ぶ。リスナーの解除、同期例外の処理、`applyBufferSizes()` は現行のまま移す。
- 同じ socket は bind 失敗後に再度 bind できる。udp4 / udp6、個別アドレス / ワイルドカードで、使用中ポートの読み飛ばし、受信、close 後の再利用を確認した。
- 優先順位(`port` → `portRange` → エフェメラル)、小さい番号からの探索、範囲を使い切ったときの `port not found` は維持する。
- 試作版を一時 worktree に置いて既存テストを実行し、`packages/common` は 175 件、`packages/ice` は 4238 件が成功した(ice の 17 件は skip)。

### mDNS

`multicast-dns` 7.2.5 は `socket.bind(port, address)` の形で呼び、`exclusive` を渡せない。`createMulticastDns()` で `bind: false` を渡し、werift 側で `socket.bind({ port, address, exclusive: true })` を呼ぶ。

- `reuseAddr: true` は維持する。複数 socket が 5353 番を同時に使う、cluster なしと同じ動作になる。
- 呼び出し側の `bind`、`port`、`socket` オプションの意味を保つ。
- リスナーの登録後に bind する。bind の失敗は、従来どおり `error` イベント経由で `MdnsLookup` に伝わること。
- 試作版で既存の mDNS 関連テスト 24 件が成功した。

## 4. 制約と注意点

- **互換性**: `cluster.isWorker` が偽のプロセス(cluster なし、primary)では、`exclusive` は動作に影響しない。cluster を使わない別プロセス同士でも、`portRange` の割り込み失敗は 2 の変更で解消する見込み(未測定)。
- **利用者に見える変化**: cluster で同じ `icePortRange` を共有していた場合、必要なポート数は全 worker の合計になる。不足すると、後から開いた socket の candidate が失われる。
- **エラー通知**: 明示 `port` の競合は `EADDRINUSE` で reject し、socket を閉じる。範囲探索の途中で起きた bind エラーを `onError` に流さない。
- **`close()` との競合**: 範囲探索中に close されたら、探索を止めて reject し、socket を残さない。
- **`port: 0` への置き換えは解決策にならない**: クラッシュは避けられるが、worker 間の共有は残る。
- **範囲の下限が 0 の場合**: `portRange: [0, n]` では、ポート 0 の bind が範囲外のポートを返しうる。`findPort()` は範囲外を捨てるので、直接探索でも同じ結果になるようにする。
- **Bun**: 1.2.21 では、現行でも使用中のポートに bind でき、`portRange` で重複した。今回の変更で直らず、悪化もしない。
- **リポジトリ規約**: `packages/*/src` で dgram を差し替えない。モジュールスコープに状態を置かない。`transport.ts` と `network.ts` は Sans-I/O の対象外。

## 5. 完了条件

### 回帰テスト

`packages/common/tests` に追加する。テストから、`node --import <rel>/tools/node-ts/register.mjs` で cluster の primary 用 fixture を子プロセスとして起動し、結果を IPC か標準出力で受け取る。vitest のプロセス自体は cluster primary にしない。worker はテスト終了時と失敗時に必ず終了させ、タイムアウトを設ける。Arrange / Act / Assert と日本語コメントの規約に従う。

- [x] 2 worker のエフェメラル transport が別ポートになり、片方宛ての 10 データグラムがすべてその worker に届く(udp4、udp6)。
- [x] 同じ `portRange` を使う 2 worker が別ポートになり、同様に正しく届く(udp4、udp6)。
- [x] 2 worker が、必要数ちょうどの範囲で同時に開く操作を繰り返しても、失敗と重複がない。
- [x] 同じ明示 `port` は 1 つだけ成功し、もう一方は `EADDRINUSE` で reject する。成功側を close すると、もう一方の worker が同じポートを使える。
- [x] 1 worker で同じアドレスのエフェメラル transport を複数開いても、uncaught exception が起きない。
- [x] `findPort()` が、別 worker が使用中のポートを返さない。
- [x] cluster なし: 使用中ポートの読み飛ばし、`port not found`、探索中の `close()`、close 後のポート再利用。

`packages/ice/tests` に追加する。

- [x] 1 worker で `Connection` を 2 つ gather してもクラッシュしない。
- [x] 1 worker で `MdnsLookup` を 2 つ開いてもクラッシュせず、2 worker がそれぞれ `.local` 名を解決できる。

IPv6 ループバックを使えない環境では、udp6 のケースだけを skip する。修正前のコードで各 cluster テストが失敗することも確認する。クラッシュのテストは、上の表でクラッシュする Node.js で確認する(CI の 24.x / 26.x の最新版は該当する見込み)。

### 検証コマンド

- [x] `packages/common` と `packages/ice` で `npm test` と `npm run type`
- [x] `npm run test:browser --workspace packages/rtp`(`packages/common/src` の変更時に必須)
- [x] `npm run type` と `npm run test:small`
- [x] `npm run doc:check`
- [ ] Node.js 22.22.2 以降の 22.x で cluster テストを手動実行し、結果を PR に記録する(CI に 22.x がないため)

### 下流クラッシュの扱い

- [ ] PR に「同じエラーを再現し、修正で解消した」と記載する。下流アプリでの解消は、利用者の確認が取れるまで断定しない。

## 6. 実施結果(2026-12-31、PR への転記用)

- 同じエラー(`ERR_INTERNAL_ASSERTION`)を再現し、修正で解消した。下流アプリでの解消は未確認。
- cluster テスト(common 8 件、ice 3 件)の結果:

| Node.js | 修正後 | 修正前の `src` |
| --- | --- | --- |
| 22.21.1(クラッシュしない版) | 11 件成功 | 9 件失敗(クラッシュだけを見る 2 件は成功) |
| 22.24.0 | 11 件成功 | 11 件失敗 |
| 24.24.0 | 11 件成功 | 11 件失敗 |
| 26.15.1 | 11 件成功 | 11 件失敗 |

- `exclusive` の追加だけにした版では、必要数ちょうどの範囲を同時に開くテストが `EADDRINUSE` で失敗する。
- レビュー指摘への対応:
  - `portRange: [0, 0]` と `findPort()` の下限 0 の範囲は、範囲外のポートを返さず `port not found` で reject する。
  - mDNS の bind は multicast-dns に任せ、werift が渡す socket の `bind` で `exclusive` を付ける。`ready` は bind の完了後にだけ出る。
  - 回帰テスト(実 socket)と PBT `packages/common/tests/pbt/udpPortRange` を追加した。新しいテストが修正前の `src` で失敗することを確認した。
- `npm run type`、`packages/common` と `packages/ice` の `npm test`、`npm run test:browser --workspace packages/rtp`、`npm run test:small`、`npm run doc:check` は成功(2026-12-31、Node.js 24)。
- 上の表の Node.js 別の結果は、レビュー対応前のコードで測ったもの。
- レビュー対応後のコードで、Node.js 22.24.0 の cluster テスト 11 件は成功。common の PBT と mDNS の bind テストも 22.24.0 で成功。
- 残り: PR への上記の記載。
