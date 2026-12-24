# [ICE] UDPソケットの送受信バッファサイズを接続ごとに指定できるようにする

調査基準: `bf7d70b68`(2026-12-22 時点。`origin/develop` との差は GitHub Actions の依存更新 1 件だけ)。行番号はこの revision のもの。

## 1. 目的と背景

### 目的

ICE が使う UDP ソケットの OS 受信・送信バッファサイズ(`SO_RCVBUF` / `SO_SNDBUF`)を、`RTCPeerConnection` と `werift-ice` の `Connection` から接続単位で任意指定できるようにする。未指定なら今と同じく OS の既定値を使う。

### 背景

- [PigeonFS の変更](https://github.com/PeerPigeon/PigeonFS/commit/c4d5de5943780bc476e3702b178b02e2596a9cc2)では、werift 内部の UDP ソケットのバッファを広げるため、`dgram.createSocket` をプロセス全体で差し替えている。werift の ESM ビルドは `createSocket` を名前付き import するため、差し替えを届けるのに `syncBuiltinESMExports()` も必要だった(差分で確認済み)。
- 現行の `UdpTransport` は `createSocket(socketType)` を呼ぶだけで(`packages/common/src/transport.ts:79`)、バッファサイズを渡す経路は `UdpTransportOptions`、`IceOptions`、`PeerConfig` のどこにもない。
- [#310](https://github.com/shinyoshiaki/werift-webrtc/issues/310) の DataChannel 送信キューとは別の話である。
- これは設定 API の要望である。現行版での転送失敗・性能低下は再現しておらず、既定値を増やす根拠もない。

## 2. 実装する内容

### 2.1 追加するオプション

すべて任意、単位はバイト、既定は `undefined`(OS の既定値)。受信と送信は独立に指定できる。

| 層 | 型 | 追加するフィールド |
| --- | --- | --- |
| `werift` | `PeerConfig` | `iceUdpRecvBufferSize` / `iceUdpSendBufferSize`(`number \| undefined`) |
| `werift-ice` | `IceOptions` | `udpRecvBufferSize?` / `udpSendBufferSize?` |
| `werift-ice` | `TurnClientOptions` | `udpRecvBufferSize?` / `udpSendBufferSize?`(`transport: "udp"` のときだけ有効) |
| `werift-common` | `UdpTransportOptions` | `recvBufferSize?` / `sendBufferSize?`(Node.js と同じ名前) |

名前は本チケットでの提案。オブジェクト 1 個にまとめずフラットにするのは、`setConfiguration()` の `deepMerge` が最上位キー単位の上書きで(`packages/webrtc/src/utils.ts:450`)、片方だけの更新でもう片方が消えないようにするため。

### 2.2 適用範囲

| ソケット | 生成箇所 | 適用 |
| --- | --- | --- |
| ICE ホスト候補(アドレスごと。STUN 問い合わせも同じソケット) | `packages/ice/src/candidateGatherer.ts:232` | する |
| STUN 用の wildcard ソケット(ファミリーごと) | `packages/ice/src/candidateGatherer.ts:812` | する |
| TURN over UDP(サーバごと) | `packages/ice/src/candidateGatherer.ts:956` → `packages/ice/src/turn/protocol.ts:1230` | する |
| TURN over TCP/TLS、UDP 失敗時の TCP フォールバック(`candidateGatherer.ts:972`)、ICE-TCP | — | しない |
| 短命または ICE データ経路外のソケット: `findPort` / `randomPort`、既定経路の判定(`internal/defaultRoute.ts`)、mDNS(`dns/lookup.ts`)、`getGlobalIp()`、`ice-server`、polyfill の `sourceIo.ts`、`navigator.ts` | — | しない |

wildcard ソケットは元の説明に明記がないが、server-reflexive 候補の経路として選択されデータを運び得るため、対象に含める。

### 2.3 値の検証

- 有効値は `1` 以上 `2147483647`(2^31−1)以下の整数。`undefined`(`null` も同じ扱い)は未指定。
- それ以外(`0`、負数、小数、`NaN`、文字列、2^31 以上)は `RangeError`。メッセージにオプション名を含める。
- 検証位置:
  - `RTCPeerConnection` のコンストラクタと `setConfiguration()`: 設定を書き換える前に同期的に throw し、元の設定を変えない。
  - `Connection`(`werift-ice`)のコンストラクタ: 同期的に throw。
  - `UdpTransport.init()`: ソケット生成前に reject。`createTurnClient()` などの直接利用もここで守られる。

### 2.4 OS がサイズ設定を拒否した場合

有効値でも OS が拒否することがある(3.2)。そのときは**ログを残して OS の値のまま接続を続ける**。候補収集もプロセスも落とさない。

### 2.5 `setConfiguration()` での変更

`icePortRange` と同じ扱いにする。新しい値は**その後に作られる ICE transport** から有効で、作成済みの transport には反映しない。ICE restart は既存の UDP ソケットを再利用するため、restart でもサイズは変わらない。`undefined` の明示では解除されない(`deepMerge` が `undefined` を無視する既存動作)。この 3 点を TSDoc に書く。

## 3. 技術的な実装アプローチ

### 3.1 伝播経路

```
PeerConfig.iceUdp{Recv,Send}BufferSize
  └ secureTransportManager.createTransport()  (packages/webrtc/src/secureTransportManager.ts:242 付近)
      └ IceOptions.udp{Recv,Send}BufferSize   (packages/ice/src/iceBase.ts:763 付近)
          ├ StunProtocol.connectionMade(..., { bindAddress, recvBufferSize, sendBufferSize })
          │   (packages/ice/src/stun/protocol.ts:89。ホスト用と wildcard 用の 2 呼び出し)
          └ createStunOverTurnClient(..., { udpRecvBufferSize, udpSendBufferSize })
              └ UdpTransport.init(type, { recvBufferSize, sendBufferSize })
```

- `connectionMade` は公開 API なので、位置引数は増やさず既存の第 4 引数(オプションオブジェクト)に足す。
- `generateDefaultPeerConfig()` は `Required<PeerConfig>` を返すため、`undefined` の既定値を足さないと型エラーになる(`peerConfig.ts:896` 付近)。
- 値は数値なので `clonePeerConfiguration()` の変更は不要。`mergeIceServerOptions()`(`iceBase.ts:1099`)も `...current` で値を保つため変更不要。
- 検証関数は `packages/common/src/transport.ts` に 1 つ置いて 3 か所から使う。`common` は `werift` から全再 export されるので `@internal` を付ける。

### 3.2 バッファの設定方法(元の提案からの変更点)

元の提案は `dgram.createSocket({ recvBufferSize, sendBufferSize })` の利用だったが、**bind 完了後に `socket.setRecvBufferSize()` / `setSendBufferSize()` を try/catch 付きで呼ぶ方式を推奨する**。`createSocket(socketType)` は今のまま残す。

理由: `createSocket` に渡した場合、設定は bind 完了時の Node.js 内部コールバックで行われ、失敗は `error` イベントにも `bind()` の例外にもならず **uncaughtException** になる。werift 側では捕捉できず、プロセスが落ちる。

確認した事実:

- Node.js v24.18.0(Linux)で `recvBufferSize: 2**31` を渡すと `ERR_SOCKET_BUFFER_SIZE` で uncaughtException になった(`error` リスナーあり)。同じ値でも bind 後の setter なら通常の例外として捕捉でき、ソケットも正常に閉じられた。
- Node.js v22.18.0 の `lib/dgram.js` も、`startListening()` 内で捕捉せずに設定する同じ構造(ソースで確認、実行は未確認)。
- FreeBSD は上限超過を `ENOBUFS` で拒否する(`uipc_sockbuf.c` で確認)。範囲内の値でも起きるので、2.3 の検証だけでは防げない。
- macOS(xnu)は原則 `sb_max` に切り詰めるが、`ENOBUFS` を返す分岐もある(ソースで確認、実機は未確認)。

設定タイミングは Node.js 内部の処理(bind と受信開始の後、`listening` 発火の直前)とほぼ同じで、候補を通知する前に終わる。

実装の要点(`UdpTransport.init()` の `onListening`):

- 受信と送信を別々に try/catch し、片方が失敗してももう片方は適用する。
- 指定があるときだけ setter を呼ぶ。指定時は要求値と `getRecvBufferSize()` / `getSendBufferSize()` の実効値を debug ログに出す。
- `0` を setter に渡すと「取得」扱いになり何も設定されない(libuv の仕様)。検証で除外する。

### 3.3 変更ファイル

- `packages/common/src/transport.ts`
- `packages/ice/src/`: `iceBase.ts`、`candidateGatherer.ts`、`stun/protocol.ts`、`turn/protocol.ts`
- `packages/webrtc/src/`: `api/peerConfig.ts`、`secureTransportManager.ts`
- テスト(5 章)
- ドキュメント: `packages/webrtc/README.md`、`packages/ice/README.md`、`changelog.md`(Unreleased の Features)、`npm run doc` で再生成する `doc/` と `packages/ice/doc/`

上記のソースはいずれも `// werift:sans-io` 対象外。`website/docs` は `iceInterfaceAddresses` も載っていない古い内容なので更新しない。

## 4. 制約と注意点

- **指定値は保証しない。** README と TSDoc に次を書く。
  - Linux は `net.core.rmem_max` / `wmem_max` で切り詰め、`getRecvBufferSize()` などは設定値の 2 倍を返す。実測(上限 4194304): 65536 → 131072、8 MiB → 8388608、1 GiB → 8388608。
  - 上限を超えて広げるには OS 側の設定変更が必要。
  - macOS や BSD では上限や拒否の挙動が異なる。
- **メモリ量:** 値はソケット 1 個ごとの上限。1 接続でも、アドレス数・wildcard・TURN サーバ数・ICE transport 数だけソケットができる。
- 小さい値は OS の下限まで引き上げられる(Linux 実測: 1 → 受信 2304 / 送信 4608)。既定より小さくする指定も許可する。
- 既定値の変更、自動調整、実効値を返す公開 API は対象外。
- `dgram` の差し替えやモジュールスコープの状態を `src` に入れない(ルート `AGENTS.md`)。
- 新規フィールドは任意指定で、未指定時の動作は変わらない。破壊的変更には当たらず、patch リリースの対象。

## 5. 完了条件

### 5.1 テスト

実効値は OS で変わるため、固定値とは比較しない。テスト内で作った素の `dgram` ソケットに同じ値を設定し、その `getRecvBufferSize()` / `getSendBufferSize()` と比較する。要求値は、一般的な上限に収まり Linux の既定とも区別できる `65536` を使う。ソケットは公開フィールド `UdpTransport.socket` から読む。

`packages/common/tests/transport.test.ts`

- [ ] 受信のみ、送信のみ、両方の指定が、それぞれ該当するバッファだけに反映される。
- [ ] `portRange` 併用時も、最終的なソケットに反映される。
- [ ] 未指定なら setter が呼ばれず、実効値が素のソケットと一致する。
- [ ] setter が例外を投げても `init()` は成功し、送受信でき、もう片方の設定は適用される。uncaughtException は起きない。
- [ ] 2.3 の無効値はソケットを作らずに `RangeError` で reject される。

`packages/ice/tests/ice/`(新規ファイル。`createLocalStunServer` / `createLocalTurnServer` / `createTestConnection` を利用)

- [ ] ホスト候補、wildcard、TURN over UDP の各ソケットに反映される。
- [ ] TURN over TCP/TLS は、指定があっても従来どおり接続できる。
- [ ] ICE restart 後も同じソケットとサイズが保たれる。
- [ ] `Connection` のコンストラクタが無効値で `RangeError` を投げる。

`packages/webrtc/tests/`(`transport/ice.test.ts` の `turnUdpFamily` のテスト群が手本)

- [ ] `PeerConfig` の値が `ice.connection.options` に渡り、未指定なら `undefined` のまま。
- [ ] 異なる値を持つ 2 つの `RTCPeerConnection` を同一プロセスで接続し、それぞれのソケットに自分の値だけが反映され、DataChannel で送受信できる。
- [ ] コンストラクタと `setConfiguration()` が無効値で `RangeError` を投げ、`getConfiguration()` の値は変わらない。
- [ ] `setConfiguration()` での変更が 2.5 のとおりに働く。

テストは Arrange / Act / Assert で書き、Act / Assert には日本語コメントを付ける。

### 5.2 コマンド

- [ ] `npm run format`
- [ ] `npm run type`
- [ ] `npm run test:small`(複数パッケージと公開 API にまたがる変更のため)
- [ ] `npm run doc` の後に `npm run doc:check`
- [ ] `packages/webrtc` で `npm run build` した後、`npm run test:types --workspace import-test`(`@internal` を追加するため)

### 5.3 ドキュメント

- [ ] 両 README に、使用例、適用範囲、単位、4 章の OS 差、`setConfiguration()` での扱いが載っている。
- [ ] TSDoc と changelog の記述が実装と一致している。

## 6. 未確認事項

- macOS / FreeBSD 実機での挙動(ソースコードの確認のみ)。
- バッファ拡大による werift の性能改善効果。本チケットでは測定せず、ドキュメントにも効果を断定して書かない。
- 3.2 の方式変更と 2.1 のオプション名は調査に基づく提案で、起票者の確認は得ていない。
