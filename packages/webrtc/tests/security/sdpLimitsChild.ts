/**
 * tests/security/sdpLimits.test.ts が `node --max-old-space-size=256` の子プロセスで
 * 実行するスクリプト。監査の PoC と同じ形の offer を `setRemoteDescription()` に
 * 渡し、各結果を 1 行の JSON で標準出力に書く。プロセスが abort せずに最後まで
 * 進んだことは、最後の `done` 行で親が確かめる。
 */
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
  ["conflicting", buildRtcpFbStarAttackSdp(n, { conflicting: true })],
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
