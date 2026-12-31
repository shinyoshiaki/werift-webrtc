import * as dgram from "node:dgram";
import { findPort } from "../src/network";
import { TcpTransport, TlsTransport, UdpTransport } from "../src/transport";
import {
  createHangingStreamServer,
  createLoopbackUdpTransport,
  createRecvmsgConnRefusedError,
  createUninitializedUdpTransport,
  findLoopbackUdpPortRange,
  INVALID_UDP_BUFFER_SIZES,
  LOOPBACK,
  occupyUdpPort,
  plainUdpBufferSizes,
  recordCreatedUdpSockets,
  udpBufferSizesOf,
  waitForUdpData,
} from "./utils";

describe("stream transport connection timeout", () => {
  test("times out and destroys a socket when TLS negotiation never completes", async () => {
    // Arrange: TCP 接続だけを受理し、TLS handshake に応答しないサーバーを用意する。
    const server = await createHangingStreamServer();
    const startedAt = Date.now();

    try {
      // Act: 短い上限時間で TLS transport の初期化を試みる。
      await expect(
        TlsTransport.init(
          server.address,
          { rejectUnauthorized: false },
          {
            connectTimeoutMs: 200,
          },
        ),
      ).rejects.toThrow("tls connect timed out after 200ms");

      // Assert: OS の接続待ちに依存せず終了し、サーバー側の socket も閉じられる。
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      await vi.waitFor(() => expect(server.sockets.size).toBe(0));
    } finally {
      await server.close();
    }
  });

  test("bounds a pending TCP connection attempt", async () => {
    // Arrange: 外部へルーティングされない TEST-NET 宛先と短い上限時間を設定する。
    const startedAt = Date.now();

    // Act: TCP transport の初期化が失敗するまで待つ。
    await expect(
      TcpTransport.init(["192.0.2.1", 9], { connectTimeoutMs: 200 }),
    ).rejects.toThrow();

    // Assert: OS の長い SYN timeout を待たず、指定時間付近で処理が戻る。
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

describe("UdpTransport send semantics", () => {
  test("IP send is fire-and-forget; send with confirm awaits the kernel callback", async () => {
    // Arrange
    const t = await UdpTransport.init("udp4");
    let callbackInvoked = false;
    const orig = t.socket.send.bind(t.socket);
    t.socket.send = ((...args: unknown[]) => {
      const last = args[args.length - 1];
      if (typeof last === "function") {
        const rest = args.slice(0, -1) as Parameters<typeof orig>;
        const ret = orig(...rest);
        setTimeout(() => {
          callbackInvoked = true;
          (last as (err: Error | null) => void)(null);
        }, 40);
        return ret;
      }
      return orig(...(args as Parameters<typeof orig>));
    }) as typeof t.socket.send;

    try {
      // Act: 解決済み IP への send は callback を待たない
      await t.send(Buffer.from("hot"), ["127.0.0.1", t.port]);
      // Assert
      expect(callbackInvoked).toBe(false);

      // Act: confirm 付きの send（close_notify 用）は callback 完了を待つ
      const flushed = t.send(Buffer.from("flush"), ["127.0.0.1", t.port], {
        confirm: true,
      });
      expect(callbackInvoked).toBe(false);
      await flushed;
      expect(callbackInvoked).toBe(true);
    } finally {
      await t.close();
    }
  });
});

describe("UdpTransport bindAddress", () => {
  test("binds the socket to bindAddress", async () => {
    // Act: bindAddress を指定して初期化する
    const transport = await UdpTransport.init("udp4", {
      bindAddress: "127.0.0.1",
    });

    try {
      // Assert: wildcard ではなく指定アドレスに bind される
      expect(transport.address.address).toBe("127.0.0.1");
    } finally {
      await transport.close();
    }
  });

  test("bindAddress takes precedence over interfaceAddresses", async () => {
    // Act: interfaceAddresses (wildcard) と bindAddress を両方指定する
    const transport = await UdpTransport.init("udp4", {
      interfaceAddresses: { udp4: "0.0.0.0" },
      bindAddress: "127.0.0.1",
    });

    try {
      // Assert: bindAddress が優先される
      expect(transport.address.address).toBe("127.0.0.1");
    } finally {
      await transport.close();
    }
  });

  test("bindAddress with portRange binds a port of the range on that address", async () => {
    // Act: portRange と bindAddress を指定して初期化する
    const transport = await UdpTransport.init("udp4", {
      bindAddress: "127.0.0.1",
      portRange: [45400, 45500],
    });

    try {
      // Assert: 指定アドレスの範囲内ポートに bind される
      const { address, port } = transport.address;
      expect(address).toBe("127.0.0.1");
      expect(port).toBeGreaterThanOrEqual(45400);
      expect(port).toBeLessThanOrEqual(45500);
    } finally {
      await transport.close();
    }
  });

  test("rejects init and closes the socket when bindAddress is not assigned locally", async () => {
    // Arrange: ソケットの close を記録する
    const close = vi.spyOn(dgram.Socket.prototype, "close");

    try {
      // Act: このホストにない TEST-NET-1 アドレスへの bind を試みる
      const init = UdpTransport.init("udp4", { bindAddress: "192.0.2.1" });

      // Assert: EADDRNOTAVAIL で reject され、作成したソケットは閉じられる
      await expect(init).rejects.toMatchObject({ code: "EADDRNOTAVAIL" });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });
});

describe("UdpTransport buffer sizes", () => {
  const SIZE = 65536;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    { name: "recv only", requested: { recv: SIZE } },
    { name: "send only", requested: { send: SIZE } },
    { name: "both", requested: { recv: SIZE, send: SIZE / 2 } },
  ])(
    "applies the requested sizes only to their buffers ($name)",
    async ({ requested }: { requested: { recv?: number; send?: number } }) => {
      // Arrange: 同じ値を設定した素の socket の実効値を期待値にする
      const expected = await plainUdpBufferSizes(requested);
      const defaults = await plainUdpBufferSizes();

      // Act: サイズを指定して初期化する
      const transport = await UdpTransport.init("udp4", {
        recvBufferSize: requested.recv,
        sendBufferSize: requested.send,
      });

      try {
        // Assert: 指定した側だけが変わり、もう片方は OS の既定値のまま
        const actual = udpBufferSizesOf(transport.socket);
        expect(actual).toEqual(expected);
        if (requested.recv === undefined)
          expect(actual.recv).toBe(defaults.recv);
        if (requested.send === undefined)
          expect(actual.send).toBe(defaults.send);
      } finally {
        await transport.close();
      }
    },
  );

  test("applies the sizes to the final socket with portRange", async () => {
    // Arrange: 期待値を素の socket から得る
    const expected = await plainUdpBufferSizes({ recv: SIZE, send: SIZE });

    // Act: portRange とサイズを併用して初期化する (同じ socket で空きポートを探す)
    const transport = await UdpTransport.init("udp4", {
      portRange: [45600, 45700],
      recvBufferSize: SIZE,
      sendBufferSize: SIZE,
    });

    try {
      // Assert: 範囲内のポートに bind された最終的な socket に反映される
      expect(transport.port).toBeGreaterThanOrEqual(45600);
      expect(transport.port).toBeLessThanOrEqual(45700);
      expect(udpBufferSizesOf(transport.socket)).toEqual(expected);
    } finally {
      await transport.close();
    }
  });

  test("keeps the OS default without calling a setter when unset", async () => {
    // Arrange: OS の既定値を得てから setter の呼び出しを記録する
    const defaults = await plainUdpBufferSizes();
    const setRecv = vi.spyOn(dgram.Socket.prototype, "setRecvBufferSize");
    const setSend = vi.spyOn(dgram.Socket.prototype, "setSendBufferSize");

    // Act: 未指定で初期化する
    const transport = await UdpTransport.init("udp4");

    try {
      // Assert: setter は呼ばれず、素の socket と同じ値になる
      expect(setRecv).not.toHaveBeenCalled();
      expect(setSend).not.toHaveBeenCalled();
      expect(udpBufferSizesOf(transport.socket)).toEqual(defaults);
    } finally {
      await transport.close();
    }
  });

  test.each([
    { refused: "setRecvBufferSize", applied: "send" },
    { refused: "setSendBufferSize", applied: "recv" },
  ] as const)(
    "stays usable when the OS refuses $refused",
    async ({ refused, applied }) => {
      // Arrange: 片方の setter だけが ENOBUFS で拒否される OS を再現する
      const expected = await plainUdpBufferSizes({ [applied]: SIZE });
      const setter = vi
        .spyOn(dgram.Socket.prototype, refused)
        .mockImplementation(() => {
          throw Object.assign(new Error("no buffer space"), {
            code: "ENOBUFS",
          });
        });
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);
      process.on("uncaughtException", onUncaught);

      try {
        // Act: 両方のサイズを指定して初期化し、自分自身へ送信する
        const transport = await createLoopbackUdpTransport({
          recvBufferSize: SIZE,
          sendBufferSize: SIZE,
        });
        try {
          const received = waitForUdpData(transport);
          await transport.send(Buffer.from("ping"), [
            "127.0.0.1",
            transport.port,
          ]);

          // Assert: 拒否された側は既定値のまま、もう片方は適用され、送受信できる
          expect((await received).toString()).toBe("ping");
          expect(setter).toHaveBeenCalledTimes(1);
          expect(udpBufferSizesOf(transport.socket)).toEqual(expected);
        } finally {
          await transport.close();
        }

        // Assert: 非同期の例外としてプロセスにも漏れない
        await new Promise((resolve) => setImmediate(resolve));
        expect(uncaught).toEqual([]);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    },
  );

  test("rejects an invalid size with a RangeError before creating a socket", async () => {
    // Arrange: プロセス内で作られる dgram socket を記録する
    const created = recordCreatedUdpSockets();

    try {
      for (const option of ["recvBufferSize", "sendBufferSize"] as const) {
        for (const size of INVALID_UDP_BUFFER_SIZES) {
          // Act: 無効値で初期化する
          const error = await UdpTransport.init("udp4", {
            [option]: size,
          }).catch((error) => error);

          // Assert: オプション名を含む RangeError で reject される
          expect(error).toBeInstanceOf(RangeError);
          expect(error.message).toContain(option);
        }
      }
      // Assert: socket は 1 つも作られていない
      expect(created.sockets).toHaveLength(0);

      // Act: 有効な最小値で初期化する
      const transport = await UdpTransport.init("udp4", { recvBufferSize: 1 });
      await transport.close();

      // Assert: 有効値なら socket が作られ、上の記録方法が機能している
      expect(created.sockets).toEqual([transport.socket]);
    } finally {
      created.dispose();
    }
  });
});

describe("UdpTransport socket error handling", () => {
  test("rejects init and closes the socket when bind fails", async () => {
    // Arrange: 使用中のポートを用意する。
    const occupied = await occupyUdpPort();

    try {
      // Act: 同じポートへの bind を試みる。
      const init = createLoopbackUdpTransport({ port: occupied.port });

      // Assert: uncaught exception にならず、EADDRINUSE で reject される。
      await expect(init).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await occupied.close();
    }
  });

  test("rejects init without leaking the socket when no port is free", async () => {
    // Arrange: portRange 内の唯一のポートを占有する。
    const occupied = await occupyUdpPort();

    try {
      // Act: 空きのない portRange で初期化を試みる。
      const init = createLoopbackUdpTransport({
        portRange: [occupied.port, occupied.port],
      });

      // Assert: 範囲を使い切ったことを示すエラーで reject される。
      await expect(init).rejects.toThrow("port not found");
    } finally {
      await occupied.close();
    }
  });

  test("sockets opened concurrently share a range of exactly as many ports", async () => {
    // Arrange: 連続して空いている 6 ポートの範囲を用意する。
    const count = 6;
    const portRange = await findLoopbackUdpPortRange(count);

    // Act: 範囲と同じ数の transport を同時に開く。
    const results = await Promise.allSettled(
      Array.from({ length: count }, () =>
        createLoopbackUdpTransport({ portRange }),
      ),
    );
    const transports = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );

    try {
      // Assert: 同じポートを取り合って失敗せず、全ポートが 1 つずつ使われる。
      expect(transports.map(({ port }) => port).sort((a, b) => a - b)).toEqual(
        Array.from({ length: count }, (_, i) => portRange[0] + i),
      );

      // Act: 最後に開いた socket が受信できるか確認する。
      const last = transports[count - 1];
      const received = waitForUdpData(last);
      await transports[0].send(Buffer.from("ping"), ["127.0.0.1", last.port]);

      // Assert: データが届く。
      expect((await received).toString()).toBe("ping");
    } finally {
      await Promise.all(transports.map((transport) => transport.close()));
    }
  });

  test("skips a used port of the range, and the port is free again after close", async () => {
    // Arrange: 2 ポートの範囲の先頭を使用中にする。
    const portRange = await findLoopbackUdpPortRange(2);
    const first = await createLoopbackUdpTransport({ port: portRange[0] });

    // Act: 範囲を指定して開く。
    const second = await createLoopbackUdpTransport({ portRange });

    try {
      // Assert: 使用中のポートを読み飛ばす。
      expect(second.port).toBe(portRange[1]);

      // Act: 先頭のポートを close してから、もう 1 本開く。
      await first.close();
      const third = await createLoopbackUdpTransport({ portRange });

      // Assert: 解放されたポートを再利用する。
      expect(third.port).toBe(portRange[0]);
      await third.close();
    } finally {
      await first.close();
      await second.close();
    }
  });

  test("a used port of the range is not reported to onError", async () => {
    // Arrange: 2 ポートの範囲の先頭を使用中にし、onError を購読する。
    const portRange = await findLoopbackUdpPortRange(2);
    const used = await createLoopbackUdpTransport({ port: portRange[0] });
    const { transport, init } = createUninitializedUdpTransport({
      portRange,
      interfaceAddresses: LOOPBACK,
    });
    const errors: Error[] = [];
    transport.onError.subscribe((error) => errors.push(error));

    try {
      // Act: 使用中のポートを読み飛ばして開く。
      await init();

      // Assert: 探索中の EADDRINUSE は通知されない。
      expect(transport.port).toBe(portRange[1]);
      expect(errors).toEqual([]);
    } finally {
      await transport.close();
      await used.close();
    }
  });

  test("close during the port search stops it and leaves no socket", async () => {
    // Arrange: 先頭が使用中の範囲で、最初の bind の失敗時に close する。
    const portRange = await findLoopbackUdpPortRange(3);
    const used = await createLoopbackUdpTransport({ port: portRange[0] });
    const { transport, init } = createUninitializedUdpTransport({
      portRange,
      interfaceAddresses: LOOPBACK,
    });
    const bind = vi.spyOn(transport.socket, "bind");
    transport.socket.once("error", () => transport.close());

    try {
      // Act / Assert: init は reject し、次のポートを試さない。
      await expect(init()).rejects.toThrow();
      expect(bind).toHaveBeenCalledTimes(1);

      // Assert: 残りのポートはどれも確保されていない。
      const rest = await Promise.all(
        [portRange[0] + 1, portRange[0] + 2].map((port) =>
          createLoopbackUdpTransport({ port }),
        ),
      );
      await Promise.all(rest.map((opened) => opened.close()));
    } finally {
      await transport.close();
      await used.close();
    }
  });

  test("a range starting at 0 never yields a port outside the range", async () => {
    // Arrange: bind に渡されるポートを記録する。
    const bind = vi.spyOn(dgram.Socket.prototype, "bind");

    try {
      // Act: 下限 0 の範囲で開く (権限により特権ポートは bind できないことがある)。
      const port = await createLoopbackUdpTransport({ portRange: [0, 3] }).then(
        async (transport) => {
          const { port } = transport;
          await transport.close();
          return port;
        },
        (error: Error) => error.message,
      );

      // Assert: 範囲内のポートか "port not found" で、OS 任せの 0 は試さない。
      expect([1, 2, 3, "port not found"]).toContain(port);
      const tried = bind.mock.calls.map(
        ([options]) => (options as unknown as dgram.BindOptions).port,
      );
      expect(tried[0]).toBe(1);
      expect(tried).not.toContain(0);
    } finally {
      bind.mockRestore();
    }
  });

  test("the range [0, 0] has no port to bind and leaves no socket", async () => {
    // Arrange: 作られる dgram socket を記録する。
    const created = recordCreatedUdpSockets();

    try {
      // Act / Assert: 範囲外のエフェメラルポートを使わず reject する。
      await expect(
        createLoopbackUdpTransport({ portRange: [0, 0] }),
      ).rejects.toThrow("port not found");

      // Assert: 作った socket は閉じている。
      expect(created.sockets).toHaveLength(1);
      expect(() => created.sockets[0].address()).toThrow();
    } finally {
      created.dispose();
    }
  });

  test("findPort never returns a port outside a range starting at 0", async () => {
    // Act / Assert: [0, 0] は OS 任せのポートを返さない。
    await expect(findPort(0, 0, "udp4", LOOPBACK)).rejects.toThrow(
      "port not found",
    );
  });

  test("routes a runtime socket error to onError and keeps the socket usable", async () => {
    // Arrange: 送受信用の transport 2 つとエラー受信の記録先を用意する。
    const transport = await createLoopbackUdpTransport();
    const peer = await createLoopbackUdpTransport();
    const errors: Error[] = [];
    transport.onError.subscribe((error) => errors.push(error));
    const error = createRecvmsgConnRefusedError();

    try {
      // Act: Bun の recvmsg ECONNREFUSED 相当を socket の error として emit する。
      transport.socket.emit("error", error);

      // Assert: 例外にならず onError に 1 回だけ通知され、transport は閉じない。
      expect(errors).toEqual([error]);
      expect(transport.closed).toBe(false);

      // Act: エラー後もピアとの間で送信できるか確認する。
      const received = waitForUdpData(peer);
      await transport.send(Buffer.from("ping"), ["127.0.0.1", peer.port]);

      // Assert: 一過性のエラーとして扱われ、データが届く。
      expect((await received).toString()).toBe("ping");
    } finally {
      await transport.close();
      await peer.close();
    }
  });

  test("handles ECONNREFUSED after the remote endpoint disappears", async () => {
    // Arrange: ピアを閉じて、その宛先ポートを記録しておく。
    const transport = await createLoopbackUdpTransport();
    const peer = await createLoopbackUdpTransport();
    const closedPort = peer.port;
    await peer.close();
    const errors: Error[] = [];
    transport.onError.subscribe((error) => errors.push(error));

    try {
      // Act: 閉じたポートへ送信し、ランタイムが出す可能性のある error を注入する。
      await transport.send(Buffer.from("rtp"), ["127.0.0.1", closedPort]);
      transport.socket.emit("error", createRecvmsgConnRefusedError());
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert: プロセスは落ちず、ECONNREFUSED が通知され、transport は開いたまま。
      expect(errors.map((e) => (e as NodeJS.ErrnoException).code)).toContain(
        "ECONNREFUSED",
      );
      expect(transport.closed).toBe(false);
    } finally {
      await transport.close();
    }
  });

  test("close is idempotent after a runtime error", async () => {
    // Arrange: ランタイムエラーを受けた transport を用意する。
    const transport = await createLoopbackUdpTransport();
    transport.socket.emit("error", createRecvmsgConnRefusedError());

    // Act: close を連続で呼ぶ。
    const results = Promise.all([transport.close(), transport.close()]);

    // Assert: 2 回とも resolve し、追加の close も resolve する。
    await expect(results).resolves.toBeDefined();
    await expect(transport.close()).resolves.toBeUndefined();
    expect(transport.closed).toBe(true);
  });

  test("releases the socket when an onError completion handler throws", async () => {
    // Arrange: 完了コールバックが例外を投げる onError 購読者を持つ transport を用意する。
    const transport = await createLoopbackUdpTransport();
    const port = transport.port;
    transport.onError.subscribe(
      () => {},
      () => {
        throw new Error("onError complete failed");
      },
    );

    // Act: 完了通知が例外を投げる状態で close する。
    await expect(transport.close()).resolves.toBeUndefined();

    // Assert: 例外後もソケットが解放され、同じポートを再利用できる。
    const reused = await createLoopbackUdpTransport({ port });
    expect(reused.port).toBe(port);
    await reused.close();
  });

  test("does not settle twice or notify errors after close", async () => {
    // Arrange: 初期化済みの transport とエラー受信の記録先を用意する。
    const transport = await createLoopbackUdpTransport();
    const errors: Error[] = [];
    transport.onError.subscribe((error) => errors.push(error));

    // Act: listening 後に error を emit してから close し、close 後にも error を emit する。
    transport.socket.emit("error", createRecvmsgConnRefusedError());
    await transport.close();
    transport.socket.emit("error", createRecvmsgConnRefusedError());

    // Assert: close 前のエラーだけが通知され、close 後のエラーは例外にも通知にもならない。
    expect(errors).toHaveLength(1);
  });

  test("ignores a late listening event after close", async () => {
    // Arrange: 初期化済みの transport を閉じておく。
    const transport = await createLoopbackUdpTransport();
    await transport.close();

    // Act: close 後に listening / error を emit する。
    const emitLate = () => {
      transport.socket.emit("listening");
      transport.socket.emit("error", createRecvmsgConnRefusedError());
    };

    // Assert: init の Promise は再 settle されず、例外も発生しない。
    expect(emitLate).not.toThrow();
    expect(transport.closed).toBe(true);
  });
});

describe("transport failure reporting (failover of the selected ICE pair)", () => {
  test("a datagram sent with confirm rejects with the OS send error; without it the error is not reported", async () => {
    // Arrange: loopback に bind した transport と、送れない宛先 (broadcast) を用意する。
    const transport = await createLoopbackUdpTransport();
    const unsendable: [string, number] = ["255.255.255.255", 9];

    try {
      // Act / Assert: confirm 付きの送信は OS のエラー (code 付き) で reject する。
      await expect(
        transport.send(Buffer.from("x"), unsendable, { confirm: true }),
      ).rejects.toMatchObject({ code: expect.any(String), syscall: "send" });

      // Act / Assert: confirm なしの送信 (IP アドレス宛て) は従来どおりエラーを報告しない。
      await expect(
        transport.send(Buffer.from("x"), unsendable),
      ).resolves.toBeUndefined();
    } finally {
      await transport.close();
    }
  });

  test("a TCP transport whose peer closed the connection reports onClosed once; close() does not", async () => {
    // Arrange: TCP サーバーと、それに接続した transport 2 つ (相手に切られる側・自分で閉じる側) を用意する。
    const server = await createHangingStreamServer();
    const closedByPeer = await TcpTransport.init(server.address);
    const closedLocally = await TcpTransport.init(server.address);
    const peerCloses: number[] = [];
    const localCloses: number[] = [];
    closedByPeer.onClosed.subscribe(() => peerCloses.push(Date.now()));
    closedLocally.onClosed.subscribe(() => localCloses.push(Date.now()));

    try {
      // Act: 自分の側から 1 つを閉じ、サーバー側から残りの接続を切る。
      await closedLocally.close();
      await vi.waitFor(() => expect(server.sockets.size).toBe(1));
      for (const socket of server.sockets) socket.destroy();

      // Assert: 相手に切られた transport だけが onClosed を 1 回通知し、closed になる。
      await vi.waitFor(() => expect(peerCloses).toHaveLength(1));
      expect(closedByPeer.closed).toBe(true);
      expect(localCloses).toEqual([]);
    } finally {
      await closedByPeer.close();
      await server.close();
    }
  });
});
