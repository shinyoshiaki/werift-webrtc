/**
 * Time per packet of `SrtpSession` / `SrtcpSession`, this revision against
 * another one in a detached worktree, in alternating rounds of one process:
 *
 *   git worktree add --detach /tmp/werift-base <rev>
 *   cd packages/rtp && node --import ../../tools/node-ts/register.mjs \
 *     tools/srtpBench.ts --baseline /tmp/werift-base
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROUNDS = 60;
const WARMUP = 15;
const PACKETS = 1500;

type Sessions = typeof import("../src/srtp/srtp") &
  typeof import("../src/srtp/srtcp") &
  typeof import("../src/rtp/rtp");

async function load(root: string): Promise<Sessions> {
  const src = path.join(root, "packages/rtp/src");
  const [srtp, srtcp, rtp] = await Promise.all(
    ["srtp/srtp.ts", "srtp/srtcp.ts", "rtp/rtp.ts"].map(
      (file) => import(pathToFileURL(path.join(src, file)).href),
    ),
  );
  return { ...srtp, ...srtcp, ...rtp };
}

/** One round per call: the times of the four operations in µs per packet. */
function createRounds(modules: Sessions, profile: number) {
  const { SrtpSession, SrtcpSession, RtpHeader } = modules;
  const key = Buffer.alloc(16, 1);
  const salt = Buffer.alloc(profile === 7 ? 12 : 14, 2);
  const config = {
    profile,
    keys: {
      localMasterKey: key,
      localMasterSalt: salt,
      remoteMasterKey: key,
      remoteMasterSalt: salt,
    },
  };
  const srtp = new SrtpSession(config);
  const srtcp = new SrtcpSession(config);
  const payload = Buffer.alloc(1200, 3);
  const report = Buffer.alloc(52, 4);
  report.set([0x81, 200, 0, 12, 0, 0, 0, 9]);
  let sequenceNumber = 0;
  const time = <T>(items: T[], run: (item: T) => Buffer) => {
    const start = process.hrtime.bigint();
    const results = items.map(run);
    const elapsed = Number(process.hrtime.bigint() - start);
    return { results, micros: elapsed / 1000 / items.length };
  };
  return () => {
    const headers = Array.from({ length: PACKETS }, () => {
      sequenceNumber = (sequenceNumber + 1) % 0x10000;
      return new RtpHeader({ ssrc: 9, sequenceNumber, payloadType: 96 });
    });
    const rtp = time(headers, (header) => srtp.encrypt(payload, header));
    const rtcp = time(headers, () => srtcp.encrypt(report));
    return [
      rtp.micros,
      time(rtp.results, srtp.decrypt).micros,
      rtcp.micros,
      time(rtcp.results, srtcp.decrypt).micros,
    ];
  };
}

const median = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

const at = process.argv.indexOf("--baseline");
const baselineRoot = at > 0 ? process.argv[at + 1] : undefined;
if (!baselineRoot) {
  console.error("usage: srtpBench.ts --baseline <worktree of the revision>");
  process.exit(2);
}
const now = await load(path.resolve(import.meta.dirname, "../../.."));
const before = await load(path.resolve(baselineRoot));
const operations = ["SRTP out", "SRTP in", "SRTCP out", "SRTCP in"];
console.log("us per packet (median)    before    now   change");
for (const [name, profile] of [
  ["AES-CM ", 1],
  ["AES-GCM", 7],
] as const) {
  const sides = [createRounds(before, profile), createRounds(now, profile)];
  const samples = sides.map(() => operations.map((): number[] => []));
  for (let round = 0; round < ROUNDS + WARMUP; round++) {
    // Alternate which side goes first, so drift hits both alike.
    for (const side of round % 2 === 0 ? [0, 1] : [1, 0]) {
      sides[side]().forEach((micros, i) => {
        if (round >= WARMUP) samples[side][i].push(micros);
      });
    }
  }
  operations.forEach((operation, i) => {
    const [old, current] = samples.map((side) => median(side[i]));
    const change = ((current / old - 1) * 100).toFixed(1);
    console.log(
      `${name} ${operation.padEnd(12)} ${old.toFixed(2).padStart(10)} ${current.toFixed(2).padStart(6)} ${change.padStart(7)}%`,
    );
  });
}
