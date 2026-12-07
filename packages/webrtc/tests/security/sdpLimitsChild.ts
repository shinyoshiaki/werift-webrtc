// Test: tests/security/acceptance.test.ts "1章: ヒープ 256 MB のプロセスに攻撃 offer (N=12,000) を渡しても、プロセスは終了せず各 offer の結果が返る"
import { RTCPeerConnection } from "../../src";
import { SDP_PARSE_LIMITS } from "../../src/sdp";
import {
  buildFingerprintAmplificationSdp,
  buildManyMediaFeedbackSdp,
  buildRtcpFbStarAttackSdp,
} from "./sdpLimitsUtils";

const n = Number(process.argv[2] ?? 12_000);
const offers: [string, string][] = [
  ["identical", buildRtcpFbStarAttackSdp(n)],
  ["conflicting", buildRtcpFbStarAttackSdp(n, { conflictingCodecNames: true })],
  ["manyMedia", buildManyMediaFeedbackSdp(SDP_PARSE_LIMITS.maxSdpBytes)],
  ["fingerprints", buildFingerprintAmplificationSdp(8000, 8000)],
];

async function main() {
  for (const [name, sdp] of offers) {
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
    });
    let result: string;
    try {
      await pc.setRemoteDescription({ type: "offer", sdp });
      result = "resolved";
    } catch (error) {
      result = `rejected ${(error as Error).name}`;
    }
    console.log(
      JSON.stringify({
        name,
        result,
        heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1e6),
      }),
    );
    await pc.close();
  }
  console.log(JSON.stringify({ name: "done" }));
}

void main();
