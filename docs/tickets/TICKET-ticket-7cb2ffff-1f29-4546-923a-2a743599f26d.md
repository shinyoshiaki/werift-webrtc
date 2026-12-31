## 背景
下流の [monitor-cs 0e721ab](https://github.com/syuhadahanif13/monitor-cs/commit/0e721ab06d6ce3d2b786ae1b8a62dd72949273d6) は werift ^0.29.4 を使用し、Node cluster workerでエフェメラルポート利用時に `ERR_INTERNAL_ASSERTION` が発生すると報告。workerごとに固定ポート範囲を割り当てる回避策を入れている。

## 現行developで確認した問題
[6125ff39 の UdpTransport.bind](https://github.com/shinyoshiaki/werift-webrtc/blob/6125ff399a976f5f179ab9707d2a5027b62f3598/packages/common/src/transport.ts#L293-L296) は `exclusive` を指定しない。`findPort` / `randomPort` のbindも確認対象。

Node.js v24.24.0、Linux、2つのcluster workerでそれぞれ独立した `UdpTransport.init("udp4", {bindAddress:"127.0.0.1"})` を実行すると、両workerで同じポート（33438）を取得。外部のローカルUDP送信元から10データグラムを送ると4/6に分配された。意図したtransportに確実に届かないことを再現できた。ローカル検証用コピーでbindの2箇所に `exclusive:true` を指定すると別ポート（45548/48824）となり、片方宛ての10 datagramは10/0で配送された。

Node公式の [socket.bind(options)](https://nodejs.org/api/dgram.html#socketbindoptions-callback) にも、clusterでexclusive=falseならハンドルが共有される旨が記載されている。下流のassertionクラッシュ自体は同一環境で未再現であり、別の問題として扱う。

## 検討・受入条件
- 独立したICE/UDP transportがcluster worker間で意図せず同じsocketを共有しないよう、原則排他的bindを検討。
- エフェメラルポート、明示port、portRangeの割り当て/探索/競合/終了時再利用、およびIPv4/IPv6を確認する。
- clusterなしでの既存動作、bindエラーの通知、ソケット解放を維持。
- 2 workerで独立したポート割り当てと正しい宛先配送を回帰テスト化する。Node 22の下流クラッシュとの因果関係は別途検証。

既存Issue/PRのcluster、exclusive、port 0、ERR_INTERNAL_ASSERTIONの検索では本件と同一のものは確認できなかった。