import {
  INVALID_UDP_BUFFER_SIZES,
  plainUdpBufferSizes,
  udpBufferSizesOf,
} from "../../../common/tests/utils";
import type { Connection } from "../../../ice/src";
import { udpSocketsByRole } from "../../../ice/tests/utils";
import type { RTCIceTransport, RTCPeerConnection } from "../../src";
import {
  awaitMessage,
  createDataChannelPair,
  createLocalPeerConnection,
  createPeerConnectionWithIceTransport,
  firstIceTransport,
  negotiate,
} from "../utils";

const hostSocketsOf = (pc: RTCPeerConnection) =>
  udpSocketsByRole(firstIceTransport(pc).connection as Connection).host;

const iceTransportsOf = (pc: RTCPeerConnection) =>
  (pc as any).secureManager.iceTransports as RTCIceTransport[];

describe("PeerConfig.iceUdpRecvBufferSize / iceUdpSendBufferSize", () => {
  test("Connection の udpRecvBufferSize / udpSendBufferSize に伝搬する", async () => {
    // Arrange
    const { pc, ice } = createPeerConnectionWithIceTransport({
      iceUdpRecvBufferSize: 65536,
      iceUdpSendBufferSize: 32768,
    });
    try {
      // Act: 生成された Connection のオプションを読む
      const { udpRecvBufferSize, udpSendBufferSize } = ice.connection.options;

      // Assert: 受信と送信が入れ替わらずに渡っている
      expect(udpRecvBufferSize).toBe(65536);
      expect(udpSendBufferSize).toBe(32768);
    } finally {
      await pc.close();
    }
  });

  test("未指定なら undefined のまま", async () => {
    // Arrange
    const { pc, ice } = createPeerConnectionWithIceTransport();
    try {
      // Act: 生成された Connection のオプションを読む
      const { udpRecvBufferSize, udpSendBufferSize } = ice.connection.options;

      // Assert: 既定値は補われない (OS の既定値を使う)
      expect(udpRecvBufferSize).toBeUndefined();
      expect(udpSendBufferSize).toBeUndefined();
    } finally {
      await pc.close();
    }
  });

  test("同一プロセスの 2 接続がそれぞれ自分の値だけを使い、DataChannel で通信できる", async () => {
    // Arrange: 値の異なる 2 つの PeerConnection と、それぞれの期待値を用意する
    const sizes = [
      { recv: 65536, send: 32768 },
      { recv: 32768, send: 65536 },
    ];
    const expected = await Promise.all(
      sizes.map((size) => plainUdpBufferSizes(size)),
    );
    const [pc1, pc2] = sizes.map(({ recv, send }) =>
      createLocalPeerConnection({
        iceUseIpv6: false,
        iceUdpRecvBufferSize: recv,
        iceUdpSendBufferSize: send,
      }),
    );

    try {
      // Act: 接続して双方向に送信する
      const [dc1, dc2] = await createDataChannelPair(undefined, pc1, pc2);
      const atPc2 = awaitMessage(dc2);
      dc1.send("from pc1");
      const receivedAtPc2 = await atPc2;
      const atPc1 = awaitMessage(dc1);
      dc2.send("from pc2");
      const receivedAtPc1 = await atPc1;

      // Assert: 双方向に届き、各 socket は自分の接続の値だけを持つ
      expect(receivedAtPc2).toBe("from pc1");
      expect(receivedAtPc1).toBe("from pc2");
      for (const [index, pc] of [pc1, pc2].entries()) {
        const sockets = hostSocketsOf(pc);
        expect(sockets.length).toBeGreaterThan(0);
        for (const socket of sockets) {
          expect(udpBufferSizesOf(socket)).toEqual(expected[index]);
        }
      }
    } finally {
      await Promise.all([pc1.close(), pc2.close()]);
    }
  });

  test.each(["iceUdpRecvBufferSize", "iceUdpSendBufferSize"] as const)(
    "無効な %s は RangeError になり、設定を変えない",
    async (option) => {
      // Arrange: 有効な値を持つ PeerConnection を用意する
      const pc = createLocalPeerConnection({
        iceUdpRecvBufferSize: 65536,
        iceUdpSendBufferSize: 32768,
      });
      const before = pc.getConfiguration();

      try {
        for (const size of INVALID_UDP_BUFFER_SIZES) {
          // Act: コンストラクタと setConfiguration に無効値を渡す
          const construct = () => createLocalPeerConnection({ [option]: size });
          const reconfigure = () =>
            pc.setConfiguration({ iceUseTcp: true, [option]: size });

          // Assert: どちらもオプション名を含む RangeError を同期的に投げる
          for (const act of [construct, reconfigure]) {
            expect(act).toThrow(RangeError);
            expect(act).toThrow(option);
          }
        }
        // Assert: 一緒に渡した有効な項目も含めて元の設定のまま
        expect(pc.getConfiguration()).toEqual(before);
      } finally {
        await pc.close();
      }
    },
  );

  test("setConfiguration の値は以後に作られる ICE transport だけに使われる", async () => {
    // Arrange: 作成済みの ICE transport を 1 つ持つ PeerConnection を用意する
    const { pc, ice } = createPeerConnectionWithIceTransport({
      bundlePolicy: "disable",
      iceUdpRecvBufferSize: 65536,
      iceUdpSendBufferSize: 65536,
    });
    try {
      // Act: 受信だけを更新し、送信には undefined を明示してから transport を増やす
      pc.setConfiguration({
        iceUdpRecvBufferSize: 32768,
        iceUdpSendBufferSize: undefined,
      });
      pc.addTransceiver("audio");

      // Assert: 設定は受信だけが変わり、undefined の明示では解除されない
      expect(pc.getConfiguration()).toMatchObject({
        iceUdpRecvBufferSize: 32768,
        iceUdpSendBufferSize: 65536,
      });
      // Assert: 作成済みの transport は元の値、新しい transport は新しい値を持つ
      const added = iceTransportsOf(pc).filter((other) => other !== ice);
      expect(added).toHaveLength(1);
      expect(ice.connection.options).toMatchObject({
        udpRecvBufferSize: 65536,
        udpSendBufferSize: 65536,
      });
      expect(added[0].connection.options).toMatchObject({
        udpRecvBufferSize: 32768,
        udpSendBufferSize: 65536,
      });
    } finally {
      await pc.close();
    }
  });

  test("setConfiguration の後に ICE restart しても、既存の socket とサイズが保たれる", async () => {
    // Arrange: サイズを指定した offerer を接続しておく
    const expected = await plainUdpBufferSizes({ recv: 65536, send: 65536 });
    const offerer = createLocalPeerConnection({
      iceUseIpv6: false,
      iceUdpRecvBufferSize: 65536,
      iceUdpSendBufferSize: 65536,
    });
    const answerer = createLocalPeerConnection({ iceUseIpv6: false });
    try {
      const [channel, remoteChannel] = await createDataChannelPair(
        undefined,
        offerer,
        answerer,
      );
      const { connection } = firstIceTransport(offerer);
      const before = hostSocketsOf(offerer);
      const username = connection.localUsername;
      expect(before.length).toBeGreaterThan(0);

      // Act: サイズを変更し、ICE restart を交渉する
      offerer.setConfiguration({
        iceUdpRecvBufferSize: 32768,
        iceUdpSendBufferSize: 32768,
      });
      offerer.restartIce();
      await negotiate(offerer, answerer);
      const received = awaitMessage(remoteChannel);
      channel.send("after restart");

      // Assert: 世代は変わったが、socket もサイズも元のままで通信が続く
      expect(await received).toBe("after restart");
      expect(connection.localUsername).not.toBe(username);
      const after = hostSocketsOf(offerer);
      expect(after.length).toBe(before.length);
      for (const [index, socket] of after.entries()) {
        expect(socket).toBe(before[index]);
        expect(udpBufferSizesOf(socket)).toEqual(expected);
      }
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });
});
