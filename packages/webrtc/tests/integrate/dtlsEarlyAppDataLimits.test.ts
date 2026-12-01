import { EARLY_APP_DATA_UNLIMITED } from "../../src/imports/dtls";
import { createDataChannelPair, createLocalPeerConnection } from "../utils";
import { transportStatsOf } from "./warpArrange";

/**
 * PeerConfig.dtls.maxEarlyAppDataRecords / maxEarlyAppDataBytes: the amount
 * of pre-authentication DTLS application data a PeerConnection holds is set
 * from its constructor and reaches the DTLS socket (DTLS 1.2 records that
 * overtook the peer's Finished, DTLS 1.3 early records) and the SDP
 * fingerprint gate of every DTLS transport.
 */

/** Limits each DTLS transport of `pc` actually uses. */
const transportLimits = (pc: ReturnType<typeof createLocalPeerConnection>) =>
  pc.dtlsTransports.map((transport) => {
    const t = transport as any;
    return {
      config: {
        maxEarlyAppDataRecords: transport.config.maxEarlyAppDataRecords,
        maxEarlyAppDataBytes: transport.config.maxEarlyAppDataBytes,
      },
      socket: {
        maxEarlyAppDataRecords: t.dtls?.options.maxEarlyAppDataRecords,
        maxEarlyAppDataBytes: t.dtls?.options.maxEarlyAppDataBytes,
      },
      gate: {
        maxPackets: t.applicationGate.buffer.maxPackets,
        maxBytes: t.applicationGate.buffer.maxBytes,
      },
    };
  });

describe("PeerConfig.dtls early application-data limits", () => {
  test("constructor limits reach the DTLS socket and the fingerprint gate of a connected transport", async () => {
    // Arrange: 保留上限を指定した PeerConnection と、既定のままの相手
    const pc1 = createLocalPeerConnection({
      dtls: { maxEarlyAppDataRecords: 8, maxEarlyAppDataBytes: 4096 },
    });
    const pc2 = createLocalPeerConnection();
    try {
      // Act: DataChannel を開いて DTLS を接続する
      await createDataChannelPair(undefined, pc1, pc2);

      // Assert: 公開設定と、各 DTLS transport の設定・DTLS ソケット・gate に指定値が入る
      expect(pc1.getConfiguration().dtls).toMatchObject({
        maxEarlyAppDataRecords: 8,
        maxEarlyAppDataBytes: 4096,
      });
      const limits = transportLimits(pc1);
      expect(limits.length).toBeGreaterThan(0);
      for (const entry of limits) {
        expect(entry).toEqual({
          config: { maxEarlyAppDataRecords: 8, maxEarlyAppDataBytes: 4096 },
          socket: { maxEarlyAppDataRecords: 8, maxEarlyAppDataBytes: 4096 },
          gate: { maxPackets: 8, maxBytes: 4096 },
        });
      }
      // Assert: 指定しない側は既定値（256 件 / 256 KiB）のまま
      for (const entry of transportLimits(pc2)) {
        expect(entry.socket).toEqual({
          maxEarlyAppDataRecords: undefined,
          maxEarlyAppDataBytes: undefined,
        });
        expect(entry.gate).toEqual({ maxPackets: 256, maxBytes: 256 * 1024 });
      }
    } finally {
      await Promise.allSettled([pc1.close(), pc2.close()]);
    }
  }, 30_000);

  test("EARLY_APP_DATA_UNLIMITED is accepted", async () => {
    // Arrange / Act: 上限なしを指定して生成する
    const pc = createLocalPeerConnection({
      dtls: {
        maxEarlyAppDataRecords: EARLY_APP_DATA_UNLIMITED,
        maxEarlyAppDataBytes: EARLY_APP_DATA_UNLIMITED,
      },
    });
    try {
      // Assert: 公開設定に Infinity が入る
      expect(pc.getConfiguration().dtls.maxEarlyAppDataRecords).toBe(
        Number.POSITIVE_INFINITY,
      );
      expect(pc.getConfiguration().dtls.maxEarlyAppDataBytes).toBe(
        Number.POSITIVE_INFINITY,
      );
    } finally {
      await pc.close();
    }
  });

  test.each([
    ["maxEarlyAppDataRecords", 0],
    ["maxEarlyAppDataRecords", -1],
    ["maxEarlyAppDataRecords", 1.5],
    ["maxEarlyAppDataBytes", Number.NaN],
    ["maxEarlyAppDataBytes", 0],
    ["maxEarlyAppDataRecords", null],
    ["maxEarlyAppDataBytes", null],
  ] as const)(
    "an invalid %s (%s) throws from the constructor and setConfiguration",
    async (name, value) => {
      // Arrange: 既定設定の PeerConnection
      const pc = createLocalPeerConnection();
      try {
        // Act / Assert: コンストラクタと setConfiguration が同期的に例外を投げ、設定は変わらない
        expect(() =>
          createLocalPeerConnection({ dtls: { [name]: value } }),
        ).toThrow(name);
        expect(() => pc.setConfiguration({ dtls: { [name]: value } })).toThrow(
          name,
        );
        expect(pc.getConfiguration().dtls[name]).toBeUndefined();
      } finally {
        await pc.close();
      }
    },
  );

  test.each([true, 1, "dtls", [1]])(
    "a dtls value that is not an object (%s) throws a configuration TypeError",
    async (value) => {
      // Arrange: 既定設定の PeerConnection
      const pc = createLocalPeerConnection();
      try {
        // Act / Assert: コンストラクタと setConfiguration が分かりやすい TypeError を同期的に投げる
        expect(() => createLocalPeerConnection({ dtls: value as any })).toThrow(
          "dtls must be an object",
        );
        expect(() => pc.setConfiguration({ dtls: value as any })).toThrow(
          "dtls must be an object",
        );
      } finally {
        await pc.close();
      }
    },
  );

  test("dtls: null counts as omitted", async () => {
    // Arrange: 既定設定の PeerConnection
    const pc = createLocalPeerConnection();
    try {
      // Act: dtls に null を渡す
      const create = () => createLocalPeerConnection({ dtls: null as any });
      // Assert: 例外にならず、既存の dtls 設定（protocolVersions）も変わらない
      const before = pc.getConfiguration().dtls;
      expect(create).not.toThrow();
      expect(() => pc.setConfiguration({ dtls: null as any })).not.toThrow();
      expect(pc.getConfiguration().dtls).toEqual(before);
    } finally {
      await pc.close();
    }
  });

  test("the limits cannot be changed after a DTLS transport is created", async () => {
    // Arrange: 上限を指定し、offer の適用で DTLS transport を作った PeerConnection
    const pc = createLocalPeerConnection({
      dtls: { maxEarlyAppDataRecords: 16 },
    });
    try {
      pc.createDataChannel("dc");
      await pc.setLocalDescription(await pc.createOffer());
      expect(pc.dtlsTransports.length).toBeGreaterThan(0);

      // Act: 同じ値と異なる値で setConfiguration する
      const same = () =>
        pc.setConfiguration({ dtls: { maxEarlyAppDataRecords: 16 } });
      const changed = () =>
        pc.setConfiguration({ dtls: { maxEarlyAppDataBytes: 1024 } });

      // Assert: 同じ値は許され、変更は例外になり設定は保たれる
      expect(same).not.toThrow();
      expect(changed).toThrow(
        "dtls.maxEarlyAppDataRecords / maxEarlyAppDataBytes cannot be changed after a DTLS transport is created",
      );
      expect(pc.getConfiguration().dtls.maxEarlyAppDataBytes).toBeUndefined();
    } finally {
      await pc.close();
    }
  });

  test("after a DTLS transport is created, passing the default values to a connection that omitted them is not a change", async () => {
    // Arrange: 上限を省略（既定 256 件 / 256 KiB）し、DTLS transport を作った PeerConnection
    const pc = createLocalPeerConnection();
    try {
      pc.createDataChannel("dc");
      await pc.setLocalDescription(await pc.createOffer());
      expect(pc.dtlsTransports.length).toBeGreaterThan(0);

      // Act: 既定値と同じ値、および既定値と異なる値で setConfiguration する
      const sameAsDefault = () =>
        pc.setConfiguration({
          dtls: {
            maxEarlyAppDataRecords: 256,
            maxEarlyAppDataBytes: 256 * 1024,
          },
        });
      const changed = () =>
        pc.setConfiguration({ dtls: { maxEarlyAppDataRecords: 255 } });

      // Assert: 実効値が同じなら例外にならず、異なる値は例外になる
      expect(sameAsDefault).not.toThrow();
      expect(changed).toThrow(
        "dtls.maxEarlyAppDataRecords / maxEarlyAppDataBytes cannot be changed after a DTLS transport is created",
      );
    } finally {
      await pc.close();
    }
  });

  test.each(["client", "server"] as const)(
    "getStats() reports the DTLS 1.2 records held / dropped before the peer's Finished (DTLS %s role)",
    async (role) => {
      // Arrange: 保留上限 1 件の 2 つの PeerConnection を DTLS 1.2 で接続し、指定ロールの transport を選ぶ
      const pc1 = createLocalPeerConnection({
        dtls: { maxEarlyAppDataRecords: 1 },
      });
      const pc2 = createLocalPeerConnection({
        dtls: { maxEarlyAppDataRecords: 1 },
      });
      try {
        await createDataChannelPair(undefined, pc1, pc2);
        const pc = [pc1, pc2].find(
          (p) => (p.dtlsTransports[0] as any).role === role,
        )!;
        const socket = (pc.dtlsTransports[0] as any).dtls;
        const before = await transportStatsOf(pc);

        // Act: Finished より先に届いた 27 byte と 11 byte の epoch 1 レコードを保留させる
        // （上限 1 件なので 2 件目は破棄される）
        socket.holdLegacy12EarlyAppData(Buffer.alloc(27), 1, undefined);
        socket.holdLegacy12EarlyAppData(Buffer.alloc(11), 1, undefined);
        const after = await transportStatsOf(pc);

        // Assert: 保留 1 件（27 byte）と破棄 1 件（11 byte）が getStats() の warp 早着統計に加算される
        expect({
          bufferedPackets:
            (after.warpEarlyBufferedPackets ?? 0) -
            (before.warpEarlyBufferedPackets ?? 0),
          bufferedBytes:
            (after.warpEarlyBufferedBytes ?? 0) -
            (before.warpEarlyBufferedBytes ?? 0),
          droppedPackets:
            (after.warpEarlyDroppedPackets ?? 0) -
            (before.warpEarlyDroppedPackets ?? 0),
          droppedBytes:
            (after.warpEarlyDroppedBytes ?? 0) -
            (before.warpEarlyDroppedBytes ?? 0),
        }).toEqual({
          bufferedPackets: 1,
          bufferedBytes: 27,
          droppedPackets: 1,
          droppedBytes: 11,
        });
      } finally {
        await Promise.allSettled([pc1.close(), pc2.close()]);
      }
    },
    30_000,
  );
});
