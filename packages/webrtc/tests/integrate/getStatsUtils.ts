/** getStats テストの Arrange / 読み取り用ユーティリティ。 */
import { onTestFinished } from "vitest";
import { MediaStreamTrack, type RTCPeerConnection } from "../../src";
import type {
  RTCInboundRtpStreamStats,
  RTCMediaSourceStats,
  RTCOutboundRtpStreamStats,
  RTCStatsReport,
} from "../../src/media/stats";
import {
  createNegotiatedPair,
  createPeer,
  negotiate,
} from "../issue/705.helpers";

/** テスト終了時に閉じる peer を作る */
export function createStatsPeer() {
  const pc = createPeer();
  closeAfterTest(pc);
  return pc;
}

/** audio + video を交渉済みで、テスト終了時に閉じるペアを作る */
export async function createStatsPair(
  options?: Parameters<typeof createNegotiatedPair>[0],
) {
  const pair = await createNegotiatedPair(options);
  closeAfterTest(pair.caller, pair.callee);
  return pair;
}

/** caller の video を停止し、port 0 まで交渉を確定させたペアを作る */
export async function createStoppedVideoPair() {
  const pair = await createStatsPair();
  pair.video.stop();
  await negotiate(pair.caller, pair.callee);
  return pair;
}

function closeAfterTest(...pcs: RTCPeerConnection[]) {
  onTestFinished(async () => {
    await Promise.all(pcs.map((pc) => pc.close()));
  });
}

export function audioTrack(id?: string) {
  return new MediaStreamTrack({ kind: "audio", ...(id && { id }) });
}

export function videoTrack(id?: string) {
  return new MediaStreamTrack({ kind: "video", ...(id && { id }) });
}

type StatsSource = { getStats(): Promise<RTCStatsReport> };

export function mediaSourcesIn(report: RTCStatsReport) {
  return [...report.values()].filter(
    (stat): stat is RTCMediaSourceStats => stat.type === "media-source",
  );
}

/** report にある media-source の一覧 */
export async function mediaSources(source: StatsSource) {
  return mediaSourcesIn(await source.getStats());
}

/** `trackIdentifier` が `id` の media-source の統計 ID (なければ undefined) */
export async function mediaSourceIdOf(source: StatsSource, id: string) {
  return (await mediaSources(source)).find((s) => s.trackIdentifier === id)?.id;
}

/** `ssrc` の sender の outbound-rtp */
export function outboundIn(report: RTCStatsReport, ssrc: number) {
  return [...report.values()].find(
    (stat): stat is RTCOutboundRtpStreamStats =>
      stat.type === "outbound-rtp" &&
      (stat as RTCOutboundRtpStreamStats).ssrc === ssrc,
  )!;
}

export function inboundIn(report: RTCStatsReport, kind: "audio" | "video") {
  return [...report.values()].find(
    (stat): stat is RTCInboundRtpStreamStats =>
      stat.type === "inbound-rtp" &&
      (stat as RTCInboundRtpStreamStats).kind === kind,
  )!;
}

/** SDP の `a=msid:` 行 */
export function msidLines(sdp: string) {
  return sdp.split("\r\n").filter((line) => line.startsWith("a=msid:"));
}
