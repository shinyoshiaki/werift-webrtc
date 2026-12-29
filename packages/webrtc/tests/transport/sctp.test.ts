import { vi } from "vitest";
import { SCTP_STATE, SCTPSendPermissionRevokedError } from "../../../sctp/src";
import { Event, RTCDataChannel, RTCSctpTransport } from "../../src";
import { WEBRTC_BINARY } from "../../src/const";
import { RTCDataChannelParameters } from "../../src/dataChannel";
import { dtlsTransportPair } from "../fixture";
import {
  captureSctpDataChunks,
  captureSctpSendOptions,
  DCEP_CHANNEL_TYPE_CASES,
  SCTP_DATA_UNORDERED,
} from "../utils";

describe("RTCSctpTransportTest", () => {
  test("reuses outbound MTU when replacing the DTLS transport", async () => {
    const [first] = await dtlsTransportPair();
    const [second] = await dtlsTransportPair();
    const transport = new RTCSctpTransport(5000, undefined, { mtu: 1052 });

    // Act: DTLS transport を差し替えて SCTP association を再生成する。
    transport.setDtlsTransport(first);
    transport.setDtlsTransport(second);

    // Assert: constructor で指定した MTU が再生成後にも保持される。
    expect(transport.sctp.mtu).toBe(1052);
  });

  test("stop discards unsent messages and keeps them in bufferedAmount", async () => {
    // Arrange: association 確立前の transport に未送信メッセージを積む。
    const [first, second] = await dtlsTransportPair();
    const transport = new RTCSctpTransport();
    transport.setDtlsTransport(first);
    const channel = new RTCDataChannel(
      transport,
      new RTCDataChannelParameters({ label: "unsent" }),
    );
    transport.datachannelSend(channel, Buffer.from("stale-1"));
    transport.datachannelSend(channel, "stale-2");
    expect(channel.bufferedAmount).toBe(14);

    // Act: rollback と同じく予約 ID を返してから停止し、別の DTLS transport で再接続する。
    transport.releaseUnannouncedStreamIds();
    await transport.stop();
    transport.setDtlsTransport(second);
    const sent: unknown[] = [];
    const send = transport.sctp.send.bind(transport.sctp);
    transport.sctp.send = ((...args: Parameters<typeof send>) => {
      sent.push(args[2]);
      return send(...args);
    }) as typeof send;
    const sendWithCallback = transport.sctp.sendWithCallback.bind(
      transport.sctp,
    );
    transport.sctp.sendWithCallback = (
      streamId,
      ppId,
      data,
      expiry,
      maxRetransmits,
      ordered,
      onResult,
      onError,
    ) => {
      sent.push(data);
      sendWithCallback(
        streamId,
        ppId,
        data,
        expiry,
        maxRetransmits,
        ordered,
        onResult,
        onError,
      );
    };
    transport["dataChannelFlush"]();

    // Assert: 古いメッセージは SCTP に渡されない。送られていないので bufferedAmount は減らない (W3C)。
    expect(sent).toHaveLength(0);
    // 存続するチャネルの DATA_CHANNEL_OPEN だけが残る。
    expect(channel.readyState).toBe("connecting");
    expect(transport["dataChannelQueue"].toArray().map((i) => i[1])).toEqual([
      50,
    ]);
    expect(channel.bufferedAmount).toBe(14);
  });

  test("reconnect does not announce a channel closed while stopped", async () => {
    // Arrange: 未確立の transport で OPEN を積み、停止後にチャネルが closed になる。
    const [first] = await dtlsTransportPair();
    const [clientDtls, serverDtls] = await dtlsTransportPair();
    const client = new RTCSctpTransport();
    client.setDtlsTransport(first);
    const closedChannel = new RTCDataChannel(
      client,
      new RTCDataChannelParameters({ label: "closed-before-reconnect" }),
    );
    const aliveChannel = new RTCDataChannel(
      client,
      new RTCDataChannelParameters({ label: "alive" }),
    );
    await client.stop();
    closedChannel.setReadyState("closed");
    const server = new RTCSctpTransport();
    server.setDtlsTransport(serverDtls);
    const labels: string[] = [];
    server.onDataChannel.subscribe((c) => labels.push(c.label));

    // Act: 同じ transport に DTLS を再設定して association を確立する。
    client.setDtlsTransport(clientDtls);
    await Promise.all([server.start(client.port), client.start(server.port)]);
    await waitForOutcome(client, server);
    await new Promise((r) => setTimeout(r, 300));

    // Assert: stop で closed になったチャネルの OPEN は再接続後に送られない。
    expect(aliveChannel.readyState).toBe("closed");
    expect(labels).toEqual([]);
    expect(client["dataChannelQueue"].length).toBe(0);
  });

  function trackChannels(transport: RTCSctpTransport) {
    const channels: RTCDataChannel[] = [];

    transport.onDataChannel.subscribe((channel) => {
      channels.push(channel);
    });

    return { channels, event: transport.onDataChannel };
  }

  async function waitForOutcome(
    client: RTCSctpTransport,
    server: RTCSctpTransport,
  ) {
    await Promise.all([
      client.sctp.stateChanged.connected.asPromise(),
      server.sctp.stateChanged.connected.asPromise(),
    ]);
  }

  /** DTLS ペア上で SCTP association を確立した client / server を返す。 */
  async function connectedPair() {
    const [clientTransport, serverTransport] = await dtlsTransportPair();
    const client = new RTCSctpTransport();
    client.setDtlsTransport(clientTransport);
    const server = new RTCSctpTransport();
    server.setDtlsTransport(serverTransport);
    await Promise.all([server.start(client.port), client.start(server.port)]);
    await waitForOutcome(client, server);
    return { client, server };
  }

  /** client が SCTP に渡す DCEP (ppid 50) メッセージを記録する。 */
  function captureDcep(transport: RTCSctpTransport) {
    const dcep: Buffer[] = [];
    const send = transport.sctp.send.bind(transport.sctp);
    transport.sctp.send = ((...args: Parameters<typeof send>) => {
      if (args[1] === 50) dcep.push(Buffer.from(args[2]));
      return send(...args);
    }) as typeof send;
    return dcep;
  }

  test("test_connect_then_client_creates_data_channel", async () =>
    new Promise<void>(async (done) => {
      const [clientTransport, serverTransport] = await dtlsTransportPair();

      const client = new RTCSctpTransport();
      client.setDtlsTransport(clientTransport);
      const server = new RTCSctpTransport();
      server.setDtlsTransport(serverTransport);

      await Promise.all([server.start(client.port), client.start(server.port)]);

      // wait for sctp connected
      await waitForOutcome(client, server);

      const serverChannels = trackChannels(server);
      serverChannels.event.subscribe((channel) => {
        channel.send(Buffer.from("ping"));
        channel.onMessage.subscribe((data) => {
          expect(data.toString()).toBe("pong");
          done();
        });
      });

      const channel = new RTCDataChannel(
        client,
        new RTCDataChannelParameters({ label: "chat" }),
      );
      channel.onMessage.subscribe((data) => {
        expect(data.toString()).toBe("ping");
        channel.send(Buffer.from("pong"));
      });
    }));

  test("INIT 送信許可の取消しを reject し、次の start で association を再構築する", async () => {
    // Arrange: DTLS bridge の最初の送信だけ送信許可の取消しで失敗させる
    // (単なる送信失敗は損失として T1 が再送する)。
    const sendData = vi
      .fn<(...args: [Buffer]) => Promise<void>>()
      .mockRejectedValueOnce(
        new SCTPSendPermissionRevokedError("INIT send failed"),
      )
      .mockResolvedValue(undefined);
    const dtls = {
      id: "fake-dtls",
      role: "server",
      onStateChange: new Event<[string]>(),
      onRoleChange: new Event<[]>(),
      dataReceiver: () => {},
      sendData,
    } as any;
    const transport = new RTCSctpTransport();
    transport.setDtlsTransport(dtls);

    // Act: 初回の INIT failure は接続待ちのまま残さず reject する。
    await expect(transport.start(5001)).rejects.toThrow("INIT send failed");
    const failedAssociation = transport.sctp;

    // Assert: 失敗 association は CLOSED で、次回 start は新 association を使う。
    expect(failedAssociation.associationState).toBe(SCTP_STATE.CLOSED);
    await transport.start(5001);
    expect(transport.sctp).not.toBe(failedAssociation);
    expect(transport.sctp.associationState).toBe(SCTP_STATE.COOKIE_WAIT);

    await transport.stop();
  });

  /** Arrange: DTLS server stand-in exposing the early-attempt lifecycle events. */
  function createEarlyDtlsStub() {
    return {
      id: "fake-dtls-early",
      role: "server",
      state: "connecting",
      onStateChange: new Event<[string]>(),
      onRoleChange: new Event<[]>(),
      onEarlyApplicationAttemptCancelled: new Event<[]>(),
      onEarlyApplicationSendRevoked: new Event<[]>(),
      dataReceiver: () => {},
      sendData: vi.fn(async () => {}),
    };
  }

  test.each([
    { authenticatedBeforeCancel: false, cancelled: true },
    { authenticatedBeforeCancel: true, cancelled: false },
  ])(
    "認証前に始めた early start は認証前だけ取り消され、認証後の SPED reset では維持される (authenticated=$authenticatedBeforeCancel)",
    async ({ authenticatedBeforeCancel, cancelled }) => {
      // Arrange: DTLS server が認証前 (connecting) に SCTP を開始し COOKIE_WAIT にいる
      const dtls = createEarlyDtlsStub();
      const transport = new RTCSctpTransport();
      transport.setDtlsTransport(dtls as any);
      await transport.start(5001);
      const association = transport.sctp;
      expect(association.associationState).toBe(SCTP_STATE.COOKIE_WAIT);

      try {
        if (authenticatedBeforeCancel) {
          // Act: COOKIE_WAIT のまま DTLS が認証済み (connected) になる
          dtls.state = "connected";
          dtls.onStateChange.execute("connected");
        }
        // Act: SPED reset / ICE restart による early attempt の取消し通知
        dtls.onEarlyApplicationAttemptCancelled.execute();

        // Assert: 認証前なら early attempt として取り消し、認証後は同じ
        // association のまま開始を続ける (T1 が INIT を再送する)
        if (cancelled) {
          expect(association.associationState).toBe(SCTP_STATE.CLOSED);
          expect(association.startCancellationError).toBeDefined();
        } else {
          expect(transport.sctp).toBe(association);
          expect(association.associationState).toBe(SCTP_STATE.COOKIE_WAIT);
          expect(association.startCancellationError).toBeUndefined();
        }
      } finally {
        await transport.stop();
      }
    },
  );

  test.each(DCEP_CHANNEL_TYPE_CASES)(
    "DATA_CHANNEL_OPEN encodes $name",
    async ({ options, channelType, reliability }) => {
      // Arrange: SCTP association を確立し、client が送る DCEP を記録する。
      const { client, server } = await connectedPair();
      const dcep = captureDcep(client);
      const remote = server.onDataChannel.asPromise();

      // Act: 指定の ordered / 部分信頼性でチャネルを作成し OPEN を送らせる。
      new RTCDataChannel(
        client,
        new RTCDataChannelParameters({ label: "dcep", ...options }),
      );
      const [received] = await remote;

      // Assert: OPEN の Channel Type と reliability が RFC 8832 の値になる。
      expect(dcep).toHaveLength(1);
      expect(dcep[0].readUInt8(0)).toBe(3);
      expect(dcep[0].readUInt8(1)).toBe(channelType);
      expect(dcep[0].readUInt32BE(4)).toBe(reliability);
      // Assert: 受信側チャネルは送信側と同じ ordered / 部分信頼性を持つ。
      expect(received.ordered).toBe(options.ordered);
      expect(received.maxRetransmits).toBe(options.maxRetransmits ?? null);
      expect(received.maxPacketLifeTime).toBe(
        options.maxPacketLifeTime ?? null,
      );

      await Promise.all([client.stop(), server.stop()]);
    },
  );

  test.each(DCEP_CHANNEL_TYPE_CASES)(
    "remote peer sends DATA chunks with the $name delivery mode",
    async ({ options }) => {
      // Arrange: SCTP association を確立し、OPEN を受けた server が送る DATA chunk を記録する。
      const { client, server } = await connectedPair();
      const serverChunks = captureSctpDataChunks(server);
      const remote = server.onDataChannel.asPromise();
      const local = new RTCDataChannel(
        client,
        new RTCDataChannelParameters({ label: "dcep", ...options }),
      );
      const [received] = await remote;
      const replies = local.onMessage.asPromise();

      // Act: OPEN から構築された server 側チャネルで 2 件送り、client で受信する。
      received.send(Buffer.from("pong-1"));
      received.send(Buffer.from("pong-2"));
      const [first] = await replies;

      // Assert: server が実際に送った user DATA chunk の U ビットと SSN が
      // client 側で指定した ordered / unordered に一致する。
      expect(first.toString()).toBe("pong-1");
      // 再送で同じ TSN が複数回記録されても 1 件として扱う。
      const userChunks = [
        ...new Map(
          serverChunks
            .filter(
              (chunk) =>
                chunk.streamId === local.id && chunk.protocol === WEBRTC_BINARY,
            )
            .map((chunk) => [chunk.tsn, chunk]),
        ).values(),
      ];
      expect(userChunks).toHaveLength(2);
      const unordered = userChunks.map(
        (chunk) => (chunk.flags & SCTP_DATA_UNORDERED) !== 0,
      );
      expect(unordered).toEqual([!options.ordered, !options.ordered]);
      // Assert: ordered なら SSN が 1 ずつ進み (0 は DCEP ACK が使用済み)、
      // unordered なら SSN を進めない。
      const [ssn1, ssn2] = userChunks.map((chunk) => chunk.streamSeqNum);
      expect(ssn2 - ssn1).toBe(options.ordered ? 1 : 0);

      await Promise.all([client.stop(), server.stop()]);
    },
  );

  test("passes maxPacketLifeTime (ms) to SCTP as an epoch-ms expiry", async () => {
    // Arrange: SCTP association を確立し、client の SCTP.send 呼び出しを記録する。
    const [clientTransport, serverTransport] = await dtlsTransportPair();
    const client = new RTCSctpTransport();
    client.setDtlsTransport(clientTransport);
    const server = new RTCSctpTransport();
    server.setDtlsTransport(serverTransport);
    await Promise.all([server.start(client.port), client.start(server.port)]);
    await waitForOutcome(client, server);
    const calls = captureSctpSendOptions(client);
    const channel = new RTCDataChannel(
      client,
      new RTCDataChannelParameters({
        label: "lifetime",
        maxPacketLifeTime: 500,
      }),
    );

    // Act: 寿命 500ms のチャネルでユーザーメッセージを送る。
    const before = Date.now();
    channel.send(Buffer.from("ping"));
    const after = Date.now();

    // Assert: expiry は送信時刻 + 500ms (epoch ミリ秒) として SCTP に渡される。
    const userCall = calls.find((c) => c.ppId === WEBRTC_BINARY);
    expect(userCall?.options?.expiry).toBeGreaterThanOrEqual(before + 500);
    expect(userCall?.options?.expiry).toBeLessThanOrEqual(after + 500);

    await Promise.all([client.stop(), server.stop()]);
  });
  test("passes maxRetransmits: 0 to SCTP from both the local and the DCEP-created remote channel", async () => {
    // Arrange: SCTP association を確立し、両端の SCTP.send 呼び出しを記録する。
    const { client, server } = await connectedPair();
    try {
      const clientCalls = captureSctpSendOptions(client);
      const serverCalls = captureSctpSendOptions(server);
      const remote = server.onDataChannel.asPromise();
      const local = new RTCDataChannel(
        client,
        new RTCDataChannelParameters({
          label: "control",
          ordered: false,
          maxRetransmits: 0,
        }),
      );
      const [received] = await remote;
      // ACK 前の送信は RFC 8832 section 6 により ordered になるので、open (ACK 受信) を待つ。
      await vi.waitFor(() => expect(local.readyState).toBe("open"));
      const reply = local.onMessage.asPromise();

      // Act: 送信側チャネルと、OPEN から構築された受信側チャネルの両方で送る。
      local.send(Buffer.from("ping"));
      received.send(Buffer.from("pong"));
      await reply;

      // Assert: どちらも 0 を「未指定」に落とさず SCTP へ maxRetransmits: 0 として渡す。
      const expected = { ordered: false, maxRetransmits: 0, expiry: undefined };
      expect(
        clientCalls.find((c) => c.ppId === WEBRTC_BINARY)?.options,
      ).toEqual(expected);
      expect(
        serverCalls.find((c) => c.ppId === WEBRTC_BINARY)?.options,
      ).toEqual(expected);
    } finally {
      await Promise.all([client.stop(), server.stop()]);
    }
  });

  test("a channel built directly from RTCDataChannelParameters with maxRetransmits: null stays reliable", async () => {
    // Arrange: SCTP association を確立し、送信側の SCTP.send 呼び出しを記録する。
    const { client, server } = await connectedPair();
    try {
      const clientCalls = captureSctpSendOptions(client);
      const remote = server.onDataChannel.asPromise();

      // Act: createDataChannel() を経ずに、JavaScript から null を渡してチャネルを作り送信する。
      const local = new RTCDataChannel(
        client,
        new RTCDataChannelParameters({
          label: "direct-null",
          maxRetransmits: null as unknown as undefined,
        }),
      );
      const [received] = await remote;
      const echoed = received.onMessage.asPromise();
      local.send(Buffer.from("ping"));
      await echoed;

      // Assert: null は 0 に変換されず信頼チャネルのまま (maxRetransmits は null、SCTP へは未指定で渡る)。
      expect(local.maxRetransmits).toBeNull();
      expect(
        clientCalls.find((c) => c.ppId === WEBRTC_BINARY)?.options,
      ).toEqual({
        ordered: true,
        maxRetransmits: undefined,
        expiry: undefined,
      });
      // Assert: DCEP でも信頼チャネルとして通知され、受信側のチャネルも maxRetransmits が null になる。
      expect(received.maxRetransmits).toBeNull();
    } finally {
      await Promise.all([client.stop(), server.stop()]);
    }
  });

  test.each([
    { name: "ASCII", label: "chat", protocol: "json" },
    {
      name: "multi-byte and surrogate pairs",
      label: "日本語ラベル😀",
      protocol: "プロトコル/ü",
    },
    { name: "empty label", label: "", protocol: "日本語😀" },
    { name: "empty protocol", label: "ラベル😀", protocol: "" },
  ])(
    "DATA_CHANNEL_OPEN carries $name label / protocol as UTF-8 byte lengths",
    async ({ label, protocol }) => {
      // Arrange: SCTP association を確立し、client が送る DCEP を記録する。
      const { client, server } = await connectedPair();
      const dcep = captureDcep(client);
      const remote = server.onDataChannel.asPromise();
      const labelBytes = Buffer.byteLength(label, "utf8");
      const protocolBytes = Buffer.byteLength(protocol, "utf8");

      // Act: in-band negotiation でチャネルを作成し OPEN を送らせる。
      new RTCDataChannel(
        client,
        new RTCDataChannelParameters({ label, protocol }),
      );
      const [received] = await remote;

      // Assert: OPEN の Label / Protocol Length は UTF-8 のバイト数で、
      // ヘッダの長さとペイロードの長さが一致する (RFC 8832 5.1)。
      expect(dcep).toHaveLength(1);
      expect(dcep[0].readUInt8(0)).toBe(3);
      expect(dcep[0].readUInt16BE(8)).toBe(labelBytes);
      expect(dcep[0].readUInt16BE(10)).toBe(protocolBytes);
      expect(dcep[0].length).toBe(12 + labelBytes + protocolBytes);
      // Assert: server 側チャネルの label / protocol が送信値と完全に一致する。
      expect(received.label).toBe(label);
      expect(received.protocol).toBe(protocol);

      await Promise.all([client.stop(), server.stop()]);
    },
  );

  test.each([
    {
      name: "label",
      // "あ" は 3 バイトなので 21846 文字 = 65538 バイトで 16 ビットを超える。
      parameters: { label: "あ".repeat(21846), protocol: "" },
    },
    {
      name: "protocol",
      parameters: { label: "ok", protocol: "あ".repeat(21846) },
    },
  ])(
    "DATA_CHANNEL_OPEN rejects an over-long $name without reserving a stream ID",
    async ({ parameters }) => {
      // Arrange: SCTP association を確立し、client が送る DCEP を記録する。
      const { client, server } = await connectedPair();
      const dcep = captureDcep(client);

      // Act: UTF-8 で 65535 バイトを超える値で作成する。
      const create = () =>
        new RTCDataChannel(client, new RTCDataChannelParameters(parameters));

      // Assert: TypeError で失敗し、OPEN は送られない。
      expect(create).toThrow(TypeError);
      expect(dcep).toHaveLength(0);

      // Act: 有効な label で作り直す。
      const remote = server.onDataChannel.asPromise();
      const retry = new RTCDataChannel(
        client,
        new RTCDataChannelParameters({ label: "retry" }),
      );
      const [received] = await remote;

      // Assert: 失敗した作成は ID を予約しておらず、DTLS client の最初の
      // 偶数 ID 0 が割り当たり、作り直したチャネルが相手側に届く。
      expect(retry.id).toBe(0);
      expect(received.label).toBe("retry");

      await Promise.all([client.stop(), server.stop()]);
    },
  );
});
