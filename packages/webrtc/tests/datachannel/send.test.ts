import { RTCPeerConnection, type RTCPeerConnectionConfig } from "../../src";
import { awaitMessage, createDataChannelPair } from "../utils";

const helloString = "hello";
const unicodeString = "世界你好";
const helloBuffer = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f]);

describe.each([{}, { negotiated: true, id: 0 }])(
  "datachannel/send",
  (options) => {
    const mode = `${options.negotiated ? "negotiated " : ""}datachannel`;

    test(`${mode} should be able to send simple string and receive as string`, async () => {
      return createDataChannelPair(options)
        .then(([channel1, channel2]) => {
          channel1.send(helloString);
          return awaitMessage(channel2);
        })
        .then((message) => {
          expect(typeof message).toBe("string");
          expect(message).toBe(helloString);
        });
    });

    test(`${mode} should be able to send Uint8Array message and receive as Buffer`, async () => {
      // Arrange: 接続済みの DataChannel ペア
      const [channel1, channel2] = await createDataChannelPair(options);

      // Act: Uint8Array を送る
      const receiving = awaitMessage(channel2);
      (channel1 as any).send(new Uint8Array(helloBuffer));
      const messageBuffer = await receiving;

      // Assert: 同じバイト列が Buffer として届き、bufferedAmount が 0 に戻る
      expect(Buffer.isBuffer(messageBuffer)).toBeTruthy();
      expect(messageBuffer).toEqual(helloBuffer);
      await vi.waitFor(() => expect(channel1.bufferedAmount).toBe(0));
    });

    test(`${mode} normalizes ArrayBuffer and offset views without dropping bytes`, async () => {
      // Arrange: ArrayBuffer、オフセット付き Uint8Array、オフセット付き DataView
      const [channel1, channel2] = await createDataChannelPair(options);
      const backing = (prefix: number[], payload: number[], suffix: number[]) =>
        new Uint8Array([...prefix, ...payload, ...suffix]).buffer;
      const cases = [
        {
          name: "ArrayBuffer",
          data: new Uint8Array([10, 11, 12]).buffer,
          expected: Buffer.from([10, 11, 12]),
        },
        {
          name: "offset Uint8Array",
          data: new Uint8Array(backing([1], [20, 21, 22], [2]), 1, 3),
          expected: Buffer.from([20, 21, 22]),
        },
        {
          name: "offset DataView",
          data: new DataView(backing([3], [30, 31, 32, 33], [4]), 1, 4),
          expected: Buffer.from([30, 31, 32, 33]),
        },
      ];
      let expectedBytes = 0;

      for (const { name, data, expected } of cases) {
        // Act: 各入力を DataChannel で送る
        const receiving = awaitMessage(channel2);
        (channel1 as any).send(data);
        const received = await receiving;

        // Assert: 入力の表示範囲だけが同じバイト列で届く
        expect(Buffer.isBuffer(received), name).toBe(true);
        expect(received, name).toEqual(expected);
        expect(Number.isFinite(channel1.bufferedAmount), name).toBe(true);
        expect(Number.isInteger(channel1.bufferedAmount), name).toBe(true);
        expect(channel1.bufferedAmount, name).toBeGreaterThanOrEqual(0);
        await vi.waitFor(() => expect(channel1.bufferedAmount, name).toBe(0));
        expectedBytes += expected.length;
      }

      // Assert: 送信統計は正規化したバイト数と一致する
      expect(channel1.bytesSent).toBe(expectedBytes);
      expect(channel1.messagesSent).toBe(cases.length);
    });

    test.each<{
      name: string;
      config: RTCPeerConnectionConfig;
      binaryType: string;
      kind: "Buffer" | "ArrayBuffer" | "Blob";
    }>([
      {
        name: "default",
        config: {},
        binaryType: "nodebuffer",
        kind: "Buffer",
      },
      {
        name: "dataChannelBinaryType: standard",
        config: { dataChannelBinaryType: "standard" },
        binaryType: "arraybuffer",
        kind: "ArrayBuffer",
      },
      {
        name: "compatibility: standard",
        config: { compatibility: "standard" },
        binaryType: "arraybuffer",
        kind: "ArrayBuffer",
      },
      {
        name: "dataChannelBinaryType: blob",
        config: { dataChannelBinaryType: "blob" },
        binaryType: "blob",
        kind: "Blob",
      },
    ])(
      `${mode} $name: Buffer / Uint8Array / ArrayBuffer / offset DataView / string arrive in the binaryType form`,
      async ({ config, binaryType, kind }) => {
        // Arrange: binaryType を決める設定の PeerConnection 同士で開いた DataChannel ペア
        const pc1 = new RTCPeerConnection(config);
        const pc2 = new RTCPeerConnection(config);
        try {
          const [channel1, channel2] = await createDataChannelPair(
            options,
            pc1,
            pc2,
          );
          const viewBacking = new Uint8Array([9, 40, 41, 42, 9]).buffer;
          const cases = [
            { name: "Buffer", data: helloBuffer, expected: helloBuffer },
            {
              name: "Uint8Array",
              data: new Uint8Array([1, 2, 3]),
              expected: Buffer.from([1, 2, 3]),
            },
            {
              name: "ArrayBuffer",
              data: new Uint8Array([4, 5]).buffer,
              expected: Buffer.from([4, 5]),
            },
            {
              name: "offset DataView",
              data: new DataView(viewBacking, 1, 3),
              expected: Buffer.from([40, 41, 42]),
            },
          ];

          // Assert: 受信側 channel の binaryType は設定どおり
          expect(channel2.binaryType).toBe(binaryType);

          for (const { name, data, expected } of cases) {
            // Act: バイナリを送り、message イベントと onMessage の両方で受ける
            const viaEvent = awaitMessage(channel2);
            const viaOnMessage = channel2.onMessage.asPromise();
            (channel1 as any).send(data);
            const eventData: unknown = await viaEvent;
            const [raw] = await viaOnMessage;

            // Assert: message イベントは binaryType の型で、送った表示範囲と同じバイト列
            if (kind === "Buffer") {
              expect(Buffer.isBuffer(eventData), name).toBe(true);
              expect(eventData, name).toEqual(expected);
            } else if (kind === "ArrayBuffer") {
              expect(eventData, name).toBeInstanceOf(ArrayBuffer);
              expect(Buffer.from(eventData as ArrayBuffer), name).toEqual(
                expected,
              );
            } else {
              expect(eventData, name).toBeInstanceOf(Blob);
              expect(
                Buffer.from(await (eventData as Blob).arrayBuffer()),
                name,
              ).toEqual(expected);
            }
            // Assert: onMessage は binaryType によらず Buffer
            expect(Buffer.isBuffer(raw), name).toBe(true);
            expect(raw, name).toEqual(expected);
          }

          // Act: 文字列を送る
          const text = awaitMessage(channel2);
          channel1.send(unicodeString);

          // Assert: 文字列は binaryType によらず文字列のまま届く
          expect(await text).toBe(unicodeString);
        } finally {
          await Promise.all([pc1.close(), pc2.close()]);
        }
      },
    );

    test(`${mode} sending multiple messages with different types should succeed and be received`, async () =>
      new Promise<void>(async (done) => {
        const receivedMessages: any[] = [];

        const onMessage = (data: any) => {
          receivedMessages.push(data);

          if (receivedMessages.length === 3) {
            expect(receivedMessages[0]).toEqual(helloBuffer);
            expect(receivedMessages[1]).toBe(unicodeString);
            expect(receivedMessages[2]).toEqual(helloBuffer);

            done();
          }
        };

        createDataChannelPair(options).then(([channel1, channel2]) => {
          channel2.onMessage.subscribe(onMessage);

          channel1.send(helloBuffer);
          channel1.send(unicodeString);
          channel1.send(helloBuffer);
        });
      }));

    test(`${mode} should reject oversized messages without changing bufferedAmount or send stats`, async () => {
      const [channel1] = await createDataChannelPair(options);
      channel1.sctp.setRemoteMaxMessageSize(5);

      expect(() => channel1.send(Buffer.from("hello!"))).toThrow(
        "max-message-size exceeded",
      );
      expect(channel1.bufferedAmount).toBe(0);
      expect(channel1.messagesSent).toBe(0);
      expect(channel1.bytesSent).toBe(0);
    });

    test(`${mode} should use byte length for unicode strings when enforcing max-message-size`, async () => {
      const [channel1] = await createDataChannelPair(options);
      channel1.sctp.setRemoteMaxMessageSize(unicodeString.length);

      expect(() => channel1.send(unicodeString)).toThrow(
        "max-message-size exceeded",
      );
      expect(channel1.bufferedAmount).toBe(0);
      expect(channel1.messagesSent).toBe(0);
      expect(channel1.bytesSent).toBe(0);
    });
  },
);
