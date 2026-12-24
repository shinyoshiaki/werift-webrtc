import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RTCPeerConnection } from "../../src";
import {
  type RTCPeerConnectionStats,
  RTCStatsReport,
} from "../../src/media/stats";
import { MediaStream, MediaStreamTrack } from "../../src/media/track";
import { expectRtpDelivered, negotiate } from "../issue/705.helpers";
import { createDataChannelPair } from "../utils";
import {
  audioTrack,
  createStatsPair,
  createStatsPeer,
  createStoppedVideoPair,
  inboundIn,
  mediaSourceIdOf,
  mediaSources,
  mediaSourcesIn,
  msidLines,
  outboundIn,
  videoTrack,
} from "./getStatsUtils";

describe("RTCPeerConnection.getStats() - Comprehensive Tests", () => {
  describe("Basic Functionality", () => {
    let pc1: RTCPeerConnection;
    let pc2: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
      pc2 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
      await pc2.close();
    });

    // RTCStatsReportインスタンスの正常な生成とMap継承の確認
    test("getStats() returns RTCStatsReport instance", async () => {
      const stats = await pc1.getStats();
      expect(stats).toBeInstanceOf(RTCStatsReport);
      expect(stats).toBeInstanceOf(Map);
    });

    // nullセレクターで全統計情報が取得できることを確認
    test("getStats() with null selector returns all stats", async () => {
      const stats = await pc1.getStats(null);
      expect(stats).toBeInstanceOf(RTCStatsReport);

      // Should contain peer-connection stats
      const pcStats = Array.from(stats.values()).find(
        (stat) => stat.type === "peer-connection",
      );
      expect(pcStats).toBeDefined();
    });

    // 全統計オブジェクトが必須プロパティ（id, timestamp, type）を持つことを確認
    test("stats have required properties", async () => {
      const stats = await pc1.getStats();

      for (const [id, stat] of stats) {
        // All stats should have basic properties
        expect(stat.id).toBe(id);
        expect(typeof stat.timestamp).toBe("number");
        expect(stat.timestamp).toBeGreaterThan(0);
        expect(typeof stat.type).toBe("string");
      }
    });

    // 統計オブジェクトのIDが重複しないことを確認
    test("stats IDs are unique", async () => {
      const stats = await pc1.getStats();

      const ids = Array.from(stats.keys());
      const uniqueIds = new Set(ids);

      expect(ids.length).toBe(uniqueIds.size);
    });

    // 連続したgetStats()呼び出しでタイムスタンプが単調増加することを確認
    test("consecutive getStats() calls have increasing timestamps", async () => {
      const stats1 = await pc1.getStats();

      // Small delay to ensure different timestamps
      await new Promise((resolve) => setTimeout(resolve, 10));

      const stats2 = await pc1.getStats();

      const stat1 = Array.from(stats1.values())[0];
      const stat2 = Array.from(stats2.values())[0];

      expect(stat2.timestamp).toBeGreaterThanOrEqual(stat1.timestamp);
    });
  });

  describe("Basic Statistics", () => {
    let pc1: RTCPeerConnection;
    let pc2: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
      pc2 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
      await pc2.close();
    });

    describe("peer-connection statistics", () => {
      // デフォルトでpeer-connection統計が含まれることを確認
      test("contains peer-connection stats by default", async () => {
        const stats = await pc1.getStats();

        const pcStats = Array.from(stats.values()).find(
          (stat) => stat.type === "peer-connection",
        );

        expect(pcStats).toBeDefined();
        expect(pcStats?.id).toMatch(/^peer-connection/);
        expect(pcStats?.timestamp).toBeTypeOf("number");
        expect(pcStats?.timestamp).toBeGreaterThan(0);
      });

      // データチャンネル作成時にカウンター情報が含まれることを確認
      test("includes data channel counters", async () => {
        // Create multiple data channels
        const dc1 = pc1.createDataChannel("test-channel-1");
        const dc2 = pc1.createDataChannel("test-channel-2");

        const stats = await pc1.getStats();
        const pcStats = Array.from(stats.values()).find(
          (stat) => stat.type === "peer-connection",
        ) as RTCPeerConnectionStats | undefined;

        expect(pcStats).toBeDefined();
        expect(pcStats?.dataChannelsOpened).toBe(2);
        expect(pcStats?.dataChannelsClosed).toBe(0);
      });
    });

    describe("data-channel statistics", () => {
      // データチャンネル作成後にdata-channel統計が含まれることを確認
      test("includes data-channel stats after creating data channel", async () => {
        const dc1 = pc1.createDataChannel("test-channel", {
          maxRetransmits: 3,
        });

        const stats = await pc1.getStats();

        // Should contain data-channel stats
        const dataChannelStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "data-channel",
        );

        expect(dataChannelStats.length).toBeGreaterThan(0);

        const dcStat = dataChannelStats[0] as any;
        expect(dcStat.id).toMatch(/^data-channel/);
        expect(dcStat.label).toBe("test-channel");
        expect(dcStat.state).toBe("connecting");

        if (dcStat.dataChannelIdentifier !== undefined) {
          expect(dcStat.dataChannelIdentifier).toBeTypeOf("number");
        }
      });

      // 複数のデータチャンネルがそれぞれのラベルで追跡されることを確認
      test("tracks data channels with their labels", async () => {
        const dc1 = pc1.createDataChannel("channel-1");
        const dc2 = pc1.createDataChannel("channel-2");

        const stats = await pc1.getStats();
        const dataChannelStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "data-channel",
        );

        expect(dataChannelStats.length).toBe(2);

        const labels = dataChannelStats.map((stat: any) => stat.label);
        expect(labels.sort()).toEqual(["channel-1", "channel-2"]);
      });

      // データチャンネルのプロトコル情報と設定が統計に含まれることを確認
      test("includes protocol and configuration info", async () => {
        const dc1 = pc1.createDataChannel("test-channel", {
          protocol: "test-protocol",
          maxRetransmits: 5,
        });

        const stats = await pc1.getStats();
        const dataChannelStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "data-channel",
        );

        const dcStat = dataChannelStats[0] as any;
        expect(dcStat.protocol).toBe("test-protocol");
      });
    });

    describe("media-source statistics", () => {
      // オーディオトラックを追加時にmedia-source統計が含まれることを確認
      test("includes media-source stats for audio tracks", async () => {
        const track = new MediaStreamTrack({ kind: "audio" });
        pc1.addTrack(track);

        const stats = await pc1.getStats();
        const mediaSourceStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "media-source",
        );

        expect(mediaSourceStats.length).toBeGreaterThan(0);

        const audioStat = mediaSourceStats.find(
          (stat: any) => stat.kind === "audio",
        ) as any;
        expect(audioStat).toBeDefined();
        expect(audioStat.trackIdentifier).toBe(track.id);
        expect(audioStat.kind).toBe("audio");
        expect(audioStat.id).toMatch(/^media-source/);
      });

      // ビデオトラックを追加時にmedia-source統計が含まれることを確認
      test("includes media-source stats for video tracks", async () => {
        const track = new MediaStreamTrack({ kind: "video" });
        pc1.addTrack(track);

        const stats = await pc1.getStats();
        const mediaSourceStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "media-source",
        );

        expect(mediaSourceStats.length).toBeGreaterThan(0);

        const videoStat = mediaSourceStats.find(
          (stat: any) => stat.kind === "video",
        ) as any;
        expect(videoStat).toBeDefined();
        expect(videoStat.trackIdentifier).toBe(track.id);
        expect(videoStat.kind).toBe("video");
      });

      // 複数のメディアソースが個別に管理されることを確認
      test("tracks multiple media sources separately", async () => {
        const audioTrack = new MediaStreamTrack({ kind: "audio" });
        const videoTrack = new MediaStreamTrack({ kind: "video" });
        pc1.addTrack(audioTrack);
        pc1.addTrack(videoTrack);

        const stats = await pc1.getStats();
        const mediaSourceStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "media-source",
        );

        expect(mediaSourceStats.length).toBe(2);

        const kinds = mediaSourceStats.map((stat: any) => stat.kind);
        expect(kinds).toContain("audio");
        expect(kinds).toContain("video");
      });
    });

    describe("codec statistics", () => {
      // トランシーバーが存在する時にcodec統計が取得できることを確認
      test("handles codec stats when transceivers are present", async () => {
        const track = new MediaStreamTrack({ kind: "audio" });
        pc1.addTrack(track);
        await createDataChannelPair(undefined, pc1, pc2);

        const stats = await pc1.getStats();
        const codecStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "codec",
        );

        expect(codecStats.length).toBeGreaterThan(0);
        const codecStat = codecStats[0] as any;
        expect(codecStat.id).toMatch(/^codec/);
        expect(codecStat.payloadType).toBeTypeOf("number");
        expect(codecStat.mimeType).toBeTypeOf("string");
        expect(codecStat.transportId).toBeTypeOf("string");
      });

      // codec統計が利用可能時にコーデック詳細が正しく取得できることを確認
      test("validates codec details when available", async () => {
        const audioTrack = new MediaStreamTrack({ kind: "audio" });
        const videoTrack = new MediaStreamTrack({ kind: "video" });
        pc1.addTrack(audioTrack);
        pc1.addTrack(videoTrack);
        await createDataChannelPair(undefined, pc1, pc2);

        const stats = await pc1.getStats();
        const codecStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "codec",
        );

        expect(codecStats.length).toBeGreaterThan(0);
        for (const codecStat of codecStats) {
          const codec = codecStat as any;
          expect(codec.payloadType).toBeGreaterThanOrEqual(0);
          expect(codec.mimeType).toMatch(/^(audio|video)\//);
          if (codec.clockRate) {
            expect(codec.clockRate).toBeGreaterThan(0);
          }
        }
        expect(
          codecStats.some((codec: any) => codec.mimeType.startsWith("audio/")),
        ).toBe(true);
        expect(
          codecStats.some((codec: any) => codec.mimeType.startsWith("video/")),
        ).toBe(true);
      });
    });

    describe("outbound-rtp statistics", () => {
      // トラック追加時にoutbound-rtp統計が含まれることを確認
      test("includes outbound-rtp stats for added tracks", async () => {
        const track = new MediaStreamTrack({ kind: "audio" });
        pc1.addTrack(track);

        const stats = await pc1.getStats();
        const outboundStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "outbound-rtp",
        );

        expect(outboundStats.length).toBeGreaterThan(0);

        const outboundStat = outboundStats[0] as any;
        expect(outboundStat.id).toMatch(/^outbound-rtp/);
        expect(outboundStat.ssrc).toBeTypeOf("number");
        expect(outboundStat.kind).toBeTypeOf("string");

        // mediaSourceId might be undefined in some implementations or timing conditions
        if (outboundStat.mediaSourceId !== undefined) {
          expect(outboundStat.mediaSourceId).toBeTypeOf("string");
        }
      });

      // 異なるトラックが個別に管理されることを確認
      test("tracks different tracks separately", async () => {
        const audioTrack = new MediaStreamTrack({ kind: "audio" });
        const videoTrack = new MediaStreamTrack({ kind: "video" });
        pc1.addTrack(audioTrack);
        pc1.addTrack(videoTrack);

        const stats = await pc1.getStats();
        const outboundStats = Array.from(stats.values()).filter(
          (stat) => stat.type === "outbound-rtp",
        );

        expect(outboundStats.length).toBe(2);

        const kinds = outboundStats.map((stat: any) => stat.kind);
        expect(kinds).toContain("audio");
        expect(kinds).toContain("video");
      });
    });
  });

  describe("Selector Functionality", () => {
    let pc1: RTCPeerConnection;
    let pc2: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
      pc2 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
      await pc2.close();
    });

    // トラックセレクターで結果が正しくフィルタリングされることを確認
    test("getStats() with track selector filters results correctly", async () => {
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      const videoTrack = new MediaStreamTrack({ kind: "video" });

      pc1.addTrack(audioTrack);
      pc1.addTrack(videoTrack);

      // Get stats with audio track selector
      const audioStats = await pc1.getStats(audioTrack);
      const videoStats = await pc1.getStats(videoTrack);
      const allStats = await pc1.getStats();

      // Audio stats should only contain audio-related statistics
      const audioOutboundStats = Array.from(audioStats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );
      for (const stat of audioOutboundStats) {
        expect((stat as any).kind).toBe("audio");
      }

      // Video stats should only contain video-related statistics
      const videoOutboundStats = Array.from(videoStats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );
      for (const stat of videoOutboundStats) {
        expect((stat as any).kind).toBe("video");
      }

      // All stats should contain both
      const allOutboundStats = Array.from(allStats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );
      expect(allOutboundStats.length).toBe(2);
    });

    // セレクターでmedia-source統計が正しくフィルタリングされることを確認
    test("selector filters media-source stats correctly", async () => {
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      const videoTrack = new MediaStreamTrack({ kind: "video" });

      pc1.addTrack(audioTrack);
      pc1.addTrack(videoTrack);

      const audioStats = await pc1.getStats(audioTrack);
      const audioMediaSourceStats = Array.from(audioStats.values()).filter(
        (stat) => stat.type === "media-source",
      );

      // Should only contain audio media source
      expect(audioMediaSourceStats.length).toBe(1);
      expect((audioMediaSourceStats[0] as any).trackIdentifier).toBe(
        audioTrack.id,
      );
      expect((audioMediaSourceStats[0] as any).kind).toBe("audio");
    });

    // セレクターで関係のない統計が除外されることを確認
    test("selector excludes unrelated statistics", async () => {
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      const videoTrack = new MediaStreamTrack({ kind: "video" });

      pc1.addTrack(audioTrack);
      pc1.addTrack(videoTrack);

      const audioStats = await pc1.getStats(audioTrack);

      // Should not contain video-related outbound-rtp stats
      const outboundStats = Array.from(audioStats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );

      const videoOutboundStats = outboundStats.filter(
        (stat: any) => stat.kind === "video",
      );
      expect(videoOutboundStats.length).toBe(0);
    });

    // セレクター結果が peer-wide/data-channel を混ぜず、参照 closure を含むことを確認
    test("selector only returns the selected stats graph closure", async () => {
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      pc1.createDataChannel("unrelated-data-channel");
      pc1.addTrack(audioTrack);
      await createDataChannelPair(undefined, pc1, pc2);

      // Act: selector 付きで audio sender の stats graph を取得する。
      const audioStats = await pc1.getStats(audioTrack);

      // Assert: peer-wide / data-channel を含めず、参照先 transport は closure に含む。
      expect(
        Array.from(audioStats.values()).some(
          (stat) => stat.type === "peer-connection",
        ),
      ).toBe(false);
      expect(
        Array.from(audioStats.values()).some(
          (stat) => stat.type === "data-channel",
        ),
      ).toBe(false);

      const outbound = Array.from(audioStats.values()).find(
        (stat) => stat.type === "outbound-rtp",
      ) as any;
      expect(outbound).toBeDefined();
      if (outbound.transportId) {
        expect(audioStats.has(outbound.transportId)).toBe(true);
      }
      if (outbound.codecId) {
        expect(audioStats.has(outbound.codecId)).toBe(true);
      }
      if (outbound.mediaSourceId) {
        expect(audioStats.has(outbound.mediaSourceId)).toBe(true);
      }

      const transport = outbound.transportId
        ? audioStats.get(outbound.transportId)
        : undefined;
      if ((transport as any)?.selectedCandidatePairId) {
        expect(audioStats.has((transport as any).selectedCandidatePairId)).toBe(
          true,
        );
        const pair = audioStats.get(
          (transport as any).selectedCandidatePairId,
        ) as any;
        expect(audioStats.has(pair.localCandidateId)).toBe(true);
        expect(audioStats.has(pair.remoteCandidateId)).toBe(true);
      }
    });

    // selector 付きの report が sender/receiver API と同じく RTCStatsReport であることを確認
    test("sender and receiver getStats return RTCStatsReport", async () => {
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      const sender = pc1.addTrack(audioTrack);
      await createDataChannelPair(undefined, pc1, pc2);

      // Act: sender/receiver の公開 API から stats を取得する。
      const senderStats = await sender.getStats();
      const receiver = pc2
        .getReceivers()
        .find((candidate) => candidate.kind === "audio");
      const receiverStats = receiver ? await receiver.getStats() : undefined;

      // Assert: どちらも W3C 互換の RTCStatsReport を返す。
      expect(senderStats).toBeInstanceOf(RTCStatsReport);
      expect(receiverStats).toBeInstanceOf(RTCStatsReport);
    });

    test("sender and receiver codec stats use distinct ids on the same transport", async () => {
      const localAudioTrack = new MediaStreamTrack({ kind: "audio" });
      const remoteAudioTrack = new MediaStreamTrack({ kind: "audio" });
      pc1.addTrack(localAudioTrack);
      pc2.addTrack(remoteAudioTrack);
      await createDataChannelPair(undefined, pc1, pc2);

      // Act: full-duplex audio 接続の stats を取得する。
      const stats = await pc1.getStats();

      // Assert: inbound/outbound が同一 payload type でも codecId は衝突しない。
      const outbound = Array.from(stats.values()).find(
        (stat) =>
          stat.type === "outbound-rtp" && (stat as any).kind === "audio",
      ) as any;
      const inbound = Array.from(stats.values()).find(
        (stat) => stat.type === "inbound-rtp" && (stat as any).kind === "audio",
      ) as any;
      expect(outbound?.codecId).toBeDefined();
      expect(inbound?.codecId).toBeDefined();
      expect(outbound.codecId).not.toBe(inbound.codecId);
      expect(stats.has(outbound.codecId)).toBe(true);
      expect(stats.has(inbound.codecId)).toBe(true);
    });
  });

  describe("Error Cases", () => {
    let pc1: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
    });

    // 存在しないトラックでgetStats()を呼び出してもエラーにならないことを確認
    test("getStats() with non-existent track returns empty filtered results", async () => {
      const nonExistentTrack = new MediaStreamTrack({ kind: "audio" });

      const stats = await pc1.getStats(nonExistentTrack);

      // Should return an empty report because no monitored object matches selector
      expect(stats).toBeInstanceOf(RTCStatsReport);
      expect(stats.size).toBe(0);
    });

    // トラック削除後の lifetime を固定し、selector からは外れることを確認
    test("getStats() keeps sender stats but drops selector roots after track removal", async () => {
      const track = new MediaStreamTrack({ kind: "audio" });
      const sender = pc1.addTrack(track);

      // Verify track is added
      let stats = await pc1.getStats();
      let outboundStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );
      expect(outboundStats.length).toBeGreaterThan(0);

      // Act: sender を removeTrack して peer-wide stats を取り直す。
      pc1.removeTrack(sender);
      stats = await pc1.getStats();
      outboundStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "outbound-rtp",
      );
      const selectorStats = await pc1.getStats(track);

      // Assert: sender object 由来の outbound は残り、selector root は消える。
      expect(stats).toBeInstanceOf(RTCStatsReport);
      expect(outboundStats.length).toBeGreaterThan(0);
      expect(
        Array.from(stats.values()).some((stat) => stat.type === "media-source"),
      ).toBe(false);
      expect(selectorStats.size).toBe(0);
    });

    // close 後の lifetime を固定し、transport state が closed に止まることを確認
    test("getStats() preserves report shape after close with closed transport states", async () => {
      const remote = new RTCPeerConnection();
      await createDataChannelPair(undefined, pc1, remote);
      await pc1.close();

      // Act: close 後の report を取得する。
      const stats = await pc1.getStats();
      await remote.close();

      // Assert: peer-connection は残り、transport は closed に遷移済み。
      expect(stats).toBeInstanceOf(RTCStatsReport);
      expect(
        Array.from(stats.values()).some(
          (stat) => stat.type === "peer-connection",
        ),
      ).toBe(true);
      const transportStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "transport",
      ) as any[];
      expect(transportStats.length).toBeGreaterThan(0);
      for (const transportStat of transportStats) {
        expect(transportStat.dtlsState).toBe("closed");
        expect(transportStat.iceState).toBe("closed");
      }
    });

    // 無効なセレクターでもgetStats()がグレースフルに処理されることを確認
    test("getStats() handles invalid selector gracefully", async () => {
      // Test with invalid selector types
      const stats1 = await pc1.getStats(undefined as any);
      const stats2 = await pc1.getStats({} as any);

      expect(stats1).toBeInstanceOf(RTCStatsReport);
      expect(stats2).toBeInstanceOf(RTCStatsReport);
    });
  });

  describe("Connection Statistics", () => {
    let pc1: RTCPeerConnection;
    let pc2: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
      pc2 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
      await pc2.close();
    });

    // 新しい接続では基本統計のみが含まれることを確認
    test("empty stats for new connection", async () => {
      const stats = await pc1.getStats();

      // Should only contain peer-connection stats for new connection
      const statTypes = Array.from(stats.values()).map((stat) => stat.type);
      expect(statTypes).toContain("peer-connection");

      // Should not contain transport stats yet (no connection established)
      expect(statTypes).not.toContain("transport");
      expect(statTypes).not.toContain("candidate-pair");
    });

    // WebRTC接続確立後にtransport統計が含まれることを確認
    test("includes transport stats after connection establishment", async () => {
      await createDataChannelPair(undefined, pc1, pc2);

      const stats = await pc1.getStats();
      const transportStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "transport",
      );

      expect(transportStats.length).toBeGreaterThan(0);
      const transportStat = transportStats[0] as any;
      expect(transportStat.id).toMatch(/^transport/);
      expect(transportStat.dtlsState).toBeDefined();
    });

    // ICE候補統計が接続時に含まれることを確認
    test("includes ICE candidate stats after connection", async () => {
      await createDataChannelPair(undefined, pc1, pc2);

      const stats = await pc1.getStats();
      const localCandidateStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "local-candidate",
      );
      const remoteCandidateStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "remote-candidate",
      );

      expect(localCandidateStats.length).toBeGreaterThan(0);
      expect(remoteCandidateStats.length).toBeGreaterThan(0);
      const candidateStat = localCandidateStats[0] as any;
      expect(candidateStat.id).toMatch(/^local-candidate/);
      expect(candidateStat.candidateType).toBeDefined();
    });

    // candidate-pair統計が必要なプロパティを持つことを確認
    test("candidate pair stats include required properties", async () => {
      await createDataChannelPair(undefined, pc1, pc2);

      const stats = await pc1.getStats();
      const candidatePairStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "candidate-pair",
      );

      expect(candidatePairStats.length).toBeGreaterThan(0);
      const pairStat = candidatePairStats[0] as any;
      expect(pairStat.id).toMatch(/^candidate-pair/);
      expect(pairStat.localCandidateId).toBeDefined();
      expect(pairStat.remoteCandidateId).toBeDefined();
      expect(pairStat.state).toMatch(
        /^(frozen|waiting|in-progress|failed|succeeded)$/,
      );
    });

    // 接続後に証明書統計が含まれることを確認
    test("includes certificate stats after connection", async () => {
      await createDataChannelPair(undefined, pc1, pc2);

      const stats = await pc1.getStats();
      const certificateStats = Array.from(stats.values()).filter(
        (stat) => stat.type === "certificate",
      );

      expect(certificateStats.length).toBeGreaterThan(0);
      for (const certStat of certificateStats as any[]) {
        expect(certStat.id).toMatch(/^certificate/);
        expect(certStat.fingerprint).toBeDefined();
        expect(certStat.fingerprintAlgorithm).toBeDefined();
        expect(certStat.base64Certificate).toBeTruthy();
      }
    });
  });

  describe("Performance & Validation", () => {
    let pc1: RTCPeerConnection;

    beforeEach(() => {
      pc1 = new RTCPeerConnection();
    });

    afterEach(async () => {
      await pc1.close();
    });

    // getStats()のパフォーマンスが合理的な範囲内であることを確認
    test("getStats() performance is reasonable", async () => {
      // Add multiple tracks to increase stats complexity
      for (let i = 0; i < 5; i++) {
        pc1.addTrack(new MediaStreamTrack({ kind: "audio" }));
        pc1.addTrack(new MediaStreamTrack({ kind: "video" }));
        pc1.createDataChannel(`channel-${i}`);
      }

      const startTime = performance.now();
      const stats = await pc1.getStats();
      const endTime = performance.now();

      const duration = endTime - startTime;

      // Should complete within reasonable time (adjusted for realistic performance)
      expect(duration).toBeLessThan(500); // 500ms max - more realistic threshold
      expect(stats.size).toBeGreaterThan(0);
    });

    // タイムスタンプが単調増加することを確認
    test("timestamps are monotonically increasing", async () => {
      pc1.addTrack(new MediaStreamTrack({ kind: "audio" }));

      const stats1 = await pc1.getStats();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const stats2 = await pc1.getStats();

      // All timestamps in stats2 should be >= corresponding stats in stats1
      for (const [id, stat2] of stats2) {
        const stat1 = stats1.get(id);
        if (stat1) {
          expect(stat2.timestamp).toBeGreaterThanOrEqual(stat1.timestamp);
        }
      }
    });

    // 統計IDがgetStats()呼び出し間で一貫していることを確認
    test("stat IDs remain consistent across calls", async () => {
      pc1.addTrack(new MediaStreamTrack({ kind: "audio" }));
      pc1.createDataChannel("test");

      const stats1 = await pc1.getStats();
      const stats2 = await pc1.getStats();

      // Should have same IDs (for stable components)
      const ids1 = Array.from(stats1.keys()).sort();
      const ids2 = Array.from(stats2.keys()).sort();

      expect(ids1).toEqual(ids2);
    });

    // 数値統計値が合理的な範囲内であることを確認
    test("validates numeric stat values are reasonable", async () => {
      pc1.addTrack(new MediaStreamTrack({ kind: "audio" }));

      const stats = await pc1.getStats();

      for (const [id, stat] of stats) {
        // Timestamps should be positive and reasonable
        expect(stat.timestamp).toBeGreaterThan(0);
        expect(stat.timestamp).toBeLessThan(Date.now() + 1000); // Not in far future

        // Check numeric properties in stats
        if (stat.type === "outbound-rtp") {
          const rtpStat = stat as any;
          if (typeof rtpStat.ssrc === "number") {
            expect(rtpStat.ssrc).toBeGreaterThan(0);
          }
          if (typeof rtpStat.packetsSent === "number") {
            expect(rtpStat.packetsSent).toBeGreaterThanOrEqual(0);
          }
          if (typeof rtpStat.bytesSent === "number") {
            expect(rtpStat.bytesSent).toBeGreaterThanOrEqual(0);
          }
        }
      }
    });
  });
});

describe("media-source follows the attached track (webrtc-stats §8.11)", () => {
  test("addTrack, addTransceiver and replaceTrack keep the id of the track", async () => {
    // Arrange: 明示した id を持つ track
    const pc = createStatsPeer();
    const [a, b, c] = [audioTrack("a"), audioTrack("b"), videoTrack("c")];

    // Act: attach する 3 つの操作を通す
    const sender = pc.addTrack(a);
    pc.addTransceiver(c);
    await sender.replaceTrack(b);

    // Assert: どの track も id が変わらず、sender.trackId とは別の値
    expect([a.id, b.id, c.id]).toEqual(["a", "b", "c"]);
    expect(sender.trackId).not.toBe(b.id);
  });

  test("trackIdentifier is track.id and mediaSourceId refers to the media-source", async () => {
    // Arrange
    const pc = createStatsPeer();
    const track = audioTrack("mic");
    const sender = pc.addTrack(track);

    // Act: 3 つの取得経路で report を作る
    const reports = [
      await pc.getStats(),
      await pc.getStats(track),
      await sender.getStats(),
    ];

    // Assert: どの report にも同じ media-source が 1 件あり、outbound-rtp から参照される
    const ids = reports.map((report) => {
      const sources = mediaSourcesIn(report);
      expect(sources).toHaveLength(1);
      expect(sources[0].trackIdentifier).toBe("mic");
      expect(outboundIn(report, sender.ssrc).mediaSourceId).toBe(sources[0].id);
      return sources[0].id;
    });
    expect(new Set(ids).size).toBe(1);
  });

  test("replaceTrack changes the media-source and continues the outbound-rtp", async () => {
    // Arrange: RTP を送信済みの接続
    const {
      caller,
      callee,
      audio,
      audioTrack: a,
    } = await createStatsPair({
      connect: true,
    });
    const receiverTransceiver = callee.getTransceivers()[0];
    await expectRtpDelivered({
      track: a,
      receiverTransceiver,
      payload: "before",
    });
    const b = audioTrack("b");
    const before = await caller.getStats();

    // Act: track を差し替え、新しい track から送信する
    await audio.sender.replaceTrack(b);
    const replaced = await caller.getStats();
    await expectRtpDelivered({
      track: b,
      receiverTransceiver,
      payload: "after",
    });
    const after = await caller.getStats();

    // Assert: media-source は b の新しいものに変わり、a のものは消える
    const outbound = [before, replaced, after].map((report) =>
      outboundIn(report, audio.sender.ssrc),
    );
    expect(outbound[1].mediaSourceId).not.toBe(outbound[0].mediaSourceId);
    expect(replaced.has(outbound[0].mediaSourceId!)).toBe(false);
    expect(replaced.get(outbound[1].mediaSourceId!)).toMatchObject({
      trackIdentifier: "b",
    });
    expect(outbound[2].mediaSourceId).toBe(outbound[1].mediaSourceId);
    // Assert: outbound-rtp は同じ統計のまま、カウンターが戻らず増え続ける
    expect(new Set(outbound.map(({ id }) => id)).size).toBe(1);
    const sent = outbound.map(({ packetsSent }) => packetsSent!);
    expect(sent[0]).toBeGreaterThan(0);
    expect(sent[1]).toBeGreaterThanOrEqual(sent[0]);
    expect(sent[2]).toBeGreaterThan(sent[1]);
  });

  test.each(["replaceTrack(null)", "removeTrack"])(
    "%s ends the media-source",
    async (operation) => {
      // Arrange
      const pc = createStatsPeer();
      const sender = pc.addTrack(audioTrack());
      expect(await mediaSources(pc)).toHaveLength(1);

      // Act: track を外す
      if (operation === "removeTrack") pc.removeTrack(sender);
      else await sender.replaceTrack(null);

      // Assert: media-source と、それへの参照が消える
      const report = await pc.getStats();
      expect(mediaSourcesIn(report)).toHaveLength(0);
      const outbound = outboundIn(report, sender.ssrc);
      expect(outbound).toBeDefined();
      expect(outbound.mediaSourceId).toBeUndefined();
    },
  );

  test.each([true, false])(
    "a reattached track gets a new media-source (stats read while detached: %s)",
    async (readWhileDetached) => {
      // Arrange
      const pc = createStatsPeer();
      const track = audioTrack("a");
      const sender = pc.addTrack(track);
      const first = await mediaSourceIdOf(pc, "a");

      // Act: 外してから同じ track を付け直す
      await sender.replaceTrack(null);
      if (readWhileDetached) await pc.getStats();
      await sender.replaceTrack(track);

      // Assert: 終わった統計 ID は再利用しない
      const second = await mediaSourceIdOf(pc, "a");
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
    },
  );

  test("a track moved to another sender with a gap gets a new media-source", async () => {
    // Arrange: a を持つ sender と、track のない sender
    const pc = createStatsPeer();
    const track = audioTrack("a");
    const s1 = pc.addTransceiver(track).sender;
    const s2 = pc.addTransceiver("audio").sender;
    const first = await mediaSourceIdOf(pc, "a");

    // Act: s1 から外した後に s2 へ付ける (間に attach 先がない)
    await s1.replaceTrack(null);
    await s2.replaceTrack(track);

    // Assert: 新しい media-source になる
    expect(await mediaSourceIdOf(pc, "a")).toBeDefined();
    expect(await mediaSourceIdOf(pc, "a")).not.toBe(first);
  });

  test("replaceTrack with the same track and track.stop() keep the media-source", async () => {
    // Arrange
    const pc = createStatsPeer();
    const track = audioTrack("a");
    const sender = pc.addTrack(track);
    const first = await mediaSourceIdOf(pc, "a");
    expect(first).toBeDefined();

    // Act / Assert: 同じ track への差し替えでは attach が途切れない
    await sender.replaceTrack(track);
    expect(await mediaSourceIdOf(pc, "a")).toBe(first);

    // Act / Assert: 終了した track も sender に付いたままなので維持する
    track.stop();
    expect(await mediaSourceIdOf(pc, "a")).toBe(first);
  });

  test("two senders of one track share its media-source until both let it go", async () => {
    // Arrange: 同じ track を 2 つの sender に付ける
    const pc = createStatsPeer();
    const track = audioTrack("shared");
    const s1 = pc.addTransceiver(track).sender;
    const s2 = pc.addTransceiver(track).sender;

    // Act
    const shared = await pc.getStats();

    // Assert: media-source は 1 件で、両方の outbound-rtp が参照する
    const sources = mediaSourcesIn(shared);
    expect(sources).toHaveLength(1);
    expect(sources[0].trackIdentifier).toBe("shared");
    for (const { ssrc } of [s1, s2]) {
      expect(outboundIn(shared, ssrc).mediaSourceId).toBe(sources[0].id);
    }

    // Act: 片方だけ別の track に差し替える
    await s1.replaceTrack(audioTrack("other"));

    // Assert: 残った sender の media-source は同じ ID のまま、もう一方は新規
    const partly = await pc.getStats();
    expect(outboundIn(partly, s2.ssrc).mediaSourceId).toBe(sources[0].id);
    expect(
      partly.get(outboundIn(partly, s1.ssrc).mediaSourceId!),
    ).toMatchObject({ trackIdentifier: "other" });
    expect(mediaSourcesIn(partly)).toHaveLength(2);

    // Act: 両方から外す
    await s1.replaceTrack(null);
    await s2.replaceTrack(null);

    // Assert: 1 件も残らない
    expect(await mediaSources(pc)).toHaveLength(0);
  });

  test("two tracks with the same id have their own media-source", async () => {
    // Arrange: id が同じ別オブジェクトの track
    const pc = createStatsPeer();
    const s1 = pc.addTransceiver(audioTrack("same")).sender;
    const s2 = pc.addTransceiver(audioTrack("same")).sender;

    // Act
    const report = await pc.getStats();

    // Assert: trackIdentifier は同じでも統計は 2 件に分かれる
    expect(mediaSourcesIn(report).map((s) => s.trackIdentifier)).toEqual([
      "same",
      "same",
    ]);
    expect(outboundIn(report, s1.ssrc).mediaSourceId).not.toBe(
      outboundIn(report, s2.ssrc).mediaSourceId,
    );
  });

  test("adding the track to another connection does not affect the first one", async () => {
    // Arrange
    const [pc1, pc2] = [createStatsPeer(), createStatsPeer()];
    const track = audioTrack("a");
    pc1.addTrack(track);
    const [before] = await mediaSources(pc1);

    // Act: 同じ track を別の PC にも追加する
    pc2.addTrack(track);

    // Assert: 元の PC の統計は変わらず、統計 ID は PC 間で共有しない
    const [after] = await mediaSources(pc1);
    expect(after).toMatchObject({ id: before.id, trackIdentifier: "a" });
    const [other] = await mediaSources(pc2);
    expect(other.trackIdentifier).toBe("a");
    expect(other.id).not.toBe(before.id);
  });

  test("forwarding a received track keeps the inbound-rtp of the receiving connection", async () => {
    // Arrange: callee が audio を受信している
    const { callee, audioTrack: source } = await createStatsPair({
      connect: true,
    });
    const receiverTransceiver = callee.getTransceivers()[0];
    await expectRtpDelivered({
      track: source,
      receiverTransceiver,
      payload: "media",
    });
    const received = receiverTransceiver.receiver.track;
    const before = inboundIn(await callee.getStats(), "audio");

    // Act: 受信 track を別の PC に中継する
    const relay = createStatsPeer();
    relay.addTrack(received);

    // Assert: 受信側の統計 ID と trackIdentifier は変わらない
    const after = inboundIn(await callee.getStats(), "audio");
    expect(before.id).toBeDefined();
    expect(after.id).toBe(before.id);
    expect(after.trackIdentifier).toBe(before.trackIdentifier);
    expect(after.trackIdentifier).toBe(received.id);
    // Assert: 中継側の media-source も受信 track の id を示す
    expect((await mediaSources(relay))[0].trackIdentifier).toBe(received.id);
  });

  test("replaceTrack keeps the a=msid of the offer", async () => {
    // Arrange: stream 付きの sender
    const pc = createStatsPeer();
    const { sender } = pc.addTransceiver(audioTrack("a"), {
      streams: [new MediaStream({ id: "stream", tracks: [] })],
    });
    const before = msidLines((await pc.createOffer()).sdp);

    // Act
    await sender.replaceTrack(audioTrack("b"));
    const after = msidLines((await pc.createOffer()).sdp);

    // Assert: msid は sender.trackId のまま
    expect(before).toEqual([`a=msid:stream ${sender.trackId}`]);
    expect(after).toEqual(before);
  });

  test("a stopped transceiver keeps its media-source until its m-line is taken over", async () => {
    // Arrange: 交渉済みのペア
    const { caller, callee, video, videoTrack: old } = await createStatsPair();
    const first = await mediaSourceIdOf(caller, old.id);
    expect(first).toBeDefined();

    // Act / Assert: stop とその交渉の後も一覧にある間は維持する
    video.stop();
    expect(await mediaSourceIdOf(caller, old.id)).toBe(first);
    await negotiate(caller, callee);
    expect(video.stopped).toBe(true);
    expect(await mediaSourceIdOf(caller, old.id)).toBe(first);

    // Act: 別の transceiver が m-line を引き継ぐ
    const next = caller.addTransceiver(videoTrack("next"));
    expect(caller.getTransceivers()).not.toContain(video);

    // Assert: 旧 track の media-source は終わり、新しい track のものができる
    const report = await caller.getStats();
    expect(report.has(first!)).toBe(false);
    expect(
      report.get(outboundIn(report, next.sender.ssrc).mediaSourceId!),
    ).toMatchObject({ trackIdentifier: "next" });
  });

  test("a rollback gives a displaced stopped transceiver's track a new media-source", async () => {
    // Arrange: 停止済み video がある状態で offer を適用中
    const { caller, video, videoTrack: old } = await createStoppedVideoPair();
    const first = await mediaSourceIdOf(caller, old.id);
    await caller.setLocalDescription(await caller.createOffer());

    // Act: pending 中に m-line を引き継がせる
    caller.addTransceiver(videoTrack("next"));
    const next = await mediaSourceIdOf(caller, "next");

    // Assert: 旧 track の media-source は終わる
    expect(first).toBeDefined();
    expect(next).toBeDefined();
    expect(await mediaSourceIdOf(caller, old.id)).toBeUndefined();

    // Act: rollback で旧 transceiver が一覧に戻る
    await caller.setLocalDescription({ type: "rollback" });
    expect(caller.getTransceivers()).toContain(video);

    // Assert: 旧 track は新しい統計 ID になり、追加した track のものは続く
    const restored = await mediaSourceIdOf(caller, old.id);
    expect(restored).toBeDefined();
    expect(restored).not.toBe(first);
    expect(await mediaSourceIdOf(caller, "next")).toBe(next);
  });

  test("a transceiver a remote offer moves onto a stopped m-line keeps its media-source", async () => {
    // Arrange: callee が未関連付けの video を持ったまま、旧 video の停止が確定する
    const { caller, callee, video } = await createStatsPair();
    const old = callee.getTransceivers()[1];
    const pending = callee.addTransceiver(videoTrack("callee"));
    video.stop();
    await negotiate(caller, callee);
    const before = await mediaSourceIdOf(callee, "callee");
    const count = callee.getTransceivers().length;

    // Act: caller が停止位置を再利用した offer を送る
    const reused = caller.addTransceiver(videoTrack("caller"));
    await negotiate(caller, callee);

    // Assert: 未関連付けだった transceiver が旧 transceiver と入れ替わり、media-source は続く
    expect(callee.getTransceivers()).not.toContain(old);
    expect(pending.mLineIndex).toBe(reused.mLineIndex);
    expect(callee.getTransceivers()).toHaveLength(count - 1);
    expect(before).toBeDefined();
    expect(await mediaSourceIdOf(callee, "callee")).toBe(before);
  });

  test("close() ends the media-sources", async () => {
    // Arrange
    const pc = createStatsPeer();
    pc.addTrack(audioTrack());
    expect(await mediaSources(pc)).toHaveLength(1);

    // Act
    await pc.close();

    // Assert: sender.track が null になり media-source も残らない
    expect(await mediaSources(pc)).toHaveLength(0);
  });
});
