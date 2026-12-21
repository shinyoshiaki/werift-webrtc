## 背景

[PigeonFS の変更](https://github.com/PeerPigeon/PigeonFS/commit/c4d5de5943780bc476e3702b178b02e2596a9cc2)では、werift 0.24.4 が内部で作る UDP ソケットの送受信バッファを調整するため、Node.js の `dgram.createSocket` をプロセス全体で差し替えています。最初の変更は werift の ESM 側の名前付き import に届かず、追加で `syncBuiltinESMExports()` が必要でした。

現行 `develop` でも [`UdpTransport`](https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/common/src/transport.ts#L44-L79) は内部で `createSocket(socketType)` を呼び、公開 ICE 設定から送受信バッファサイズは指定できません。[#310](https://github.com/shinyoshiaki/werift-webrtc/issues/310) の DataChannel 送信キューとは別の、OS の UDP ソケットバッファの話です。

## 提案

- UDP ソケットの受信・送信バッファサイズ（バイト単位）を、`RTCPeerConnection` / `werift-ice` から接続単位で任意指定できるようにする。既定は変更せず、未指定なら OS の既定値を使う。
- ICE ホスト候補の UDP ソケット（STUN も共有）と TURN over UDP のソケットに設定を渡す。TCP/TLS には適用しない。
- [Node.js の `dgram.createSocket(options)`](https://nodejs.org/api/dgram.html#dgramcreatesocketoptions-callback) の `recvBufferSize` / `sendBufferSize` を利用し、OS による上限や実効値の違いを文書化する。指定値を保証しない。
- グローバルな差し替えなしで、指定値の伝播と、省略時に従来の挙動を保つことをテストする。

これは設定 API の要望です。現行版における転送失敗・性能低下の再現や、既定値を一律に増やす必要性は確認していません。