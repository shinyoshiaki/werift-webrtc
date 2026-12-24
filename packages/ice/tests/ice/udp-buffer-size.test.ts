import {
  INVALID_UDP_BUFFER_SIZES,
  plainUdpBufferSizes,
  udpBufferSizesOf,
} from "../../../common/tests/utils";
import { getHostAddresses } from "../../src/utils";
import {
  createLocalStunServer,
  createLocalTurnServer,
  createTestConnection,
  deliverLocalCandidates,
  exchangeIceCredentials,
  expectDataFlows,
  getLocalTurnClientTlsOptions,
  localTurnServerEntry,
  turnAllocations,
  udpSocketsByRole,
} from "../utils";

const localHost = getHostAddresses(true, false)[0]!;
const RECV_SIZE = 65536;
const SEND_SIZE = 32768;
const bufferSizes = {
  udpRecvBufferSize: RECV_SIZE,
  udpSendBufferSize: SEND_SIZE,
};

describe("ICE UDP socket buffer sizes", () => {
  test("applies to the host, wildcard and TURN over UDP sockets", async () => {
    // Arrange: STUN / TURN server と、3 種類の socket を作る agent を用意する
    const expected = await plainUdpBufferSizes({
      recv: RECV_SIZE,
      send: SEND_SIZE,
    });
    const stun = await createLocalStunServer(localHost);
    const turn = await createLocalTurnServer(localHost);
    const connection = createTestConnection(true, {
      ...bufferSizes,
      stunServers: [stun.address!],
      turnServers: [localTurnServerEntry(turn)],
      useIpv6: false,
    });

    try {
      // Act: candidate を収集する
      await connection.gatherCandidates();
      await connection.waitForLocalCandidatesEnd();

      // Assert: どの種類の socket も存在し、すべてに指定値が反映されている
      const sockets = udpSocketsByRole(connection);
      for (const role of ["host", "wildcard", "turn"] as const) {
        expect(sockets[role].length, role).toBeGreaterThan(0);
        for (const socket of sockets[role]) {
          expect(udpBufferSizesOf(socket), role).toEqual(expected);
        }
      }
    } finally {
      await connection.close();
      await Promise.all([stun.close(), turn.close()]);
    }
  });

  test.each(["tcp", "tls"] as const)(
    "a TURN over %s server still connects with the sizes given",
    async (transport) => {
      // Arrange: サイズを指定した relay のみの agent を 2 つ用意する
      const turn = await createLocalTurnServer(localHost, {
        tls: transport === "tls",
      });
      const options = {
        ...bufferSizes,
        turnServers: [localTurnServerEntry(turn, { transport })],
        turnTlsOptions: getLocalTurnClientTlsOptions(),
        forceTurn: true,
      };
      const a = createTestConnection(true, options);
      const b = createTestConnection(false, options);

      try {
        // Act: relay candidate を収集・交換して接続する
        await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
        exchangeIceCredentials(a, b);
        await deliverLocalCandidates(a, b, { endOfCandidates: true });
        await deliverLocalCandidates(b, a, { endOfCandidates: true });
        await Promise.all([a.connect(), b.connect()]);

        // Assert: 指定した transport の allocation で双方向に通信できる
        for (const connection of [a, b]) {
          const allocations = turnAllocations(connection);
          expect(allocations.map(({ turn }) => turn.transport.type)).toEqual([
            transport,
          ]);
        }
        await expectDataFlows(a, b, "a to b");
        await expectDataFlows(b, a, "b to a");
      } finally {
        await Promise.all([a.close(), b.close()]);
        await turn.close();
      }
    },
  );

  test("an ICE restart keeps the sockets and their sizes", async () => {
    // Arrange: host / wildcard socket を収集済みの agent を用意する
    const expected = await plainUdpBufferSizes({
      recv: RECV_SIZE,
      send: SEND_SIZE,
    });
    const stun = await createLocalStunServer(localHost);
    const connection = createTestConnection(true, {
      ...bufferSizes,
      stunServers: [stun.address!],
      useIpv6: false,
    });

    try {
      await connection.gatherCandidates();
      await connection.waitForLocalCandidatesEnd();
      const before = udpSocketsByRole(connection);
      expect(before.host.length).toBeGreaterThan(0);
      expect(before.wildcard.length).toBeGreaterThan(0);

      // Act: ICE restart して新しい世代を収集する
      await connection.restart();
      await connection.gatherCandidates();
      await connection.waitForLocalCandidatesEnd();

      // Assert: 同じ socket が使われ、サイズも変わらない
      const after = udpSocketsByRole(connection);
      for (const role of ["host", "wildcard"] as const) {
        expect(after[role].length).toBe(before[role].length);
        for (const [index, socket] of after[role].entries()) {
          expect(socket).toBe(before[role][index]);
          expect(udpBufferSizesOf(socket)).toEqual(expected);
        }
      }
    } finally {
      await connection.close();
      await stun.close();
    }
  });

  test("setIceServers keeps the sizes for the sockets gathered afterwards", async () => {
    // Arrange: サイズを指定した収集前の agent を用意する
    const expected = await plainUdpBufferSizes({
      recv: RECV_SIZE,
      send: SEND_SIZE,
    });
    const turn = await createLocalTurnServer(localHost);
    const connection = createTestConnection(true, bufferSizes);

    try {
      // Act: サーバだけを差し替えてから収集する
      connection.setIceServers({
        turnServers: [localTurnServerEntry(turn)],
        forceTurn: true,
      });
      await connection.gatherCandidates();

      // Assert: 後から設定した TURN server の socket にも反映される
      const sockets = udpSocketsByRole(connection).turn;
      expect(sockets).toHaveLength(1);
      expect(udpBufferSizesOf(sockets[0])).toEqual(expected);
    } finally {
      await connection.close();
      await turn.close();
    }
  });

  test.each(["udpRecvBufferSize", "udpSendBufferSize"] as const)(
    "the constructor throws a RangeError for an invalid %s",
    (option) => {
      for (const size of INVALID_UDP_BUFFER_SIZES) {
        // Act: 無効値で Connection を生成する
        const create = () => createTestConnection(true, { [option]: size });

        // Assert: オプション名を含む RangeError が同期的に投げられる
        expect(create).toThrow(RangeError);
        expect(create).toThrow(option);
      }
    },
  );
});
