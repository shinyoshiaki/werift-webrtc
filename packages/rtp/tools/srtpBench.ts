/**
 * Time per packet of `SrtpSession` / `SrtcpSession`, this revision against
 * another one in a detached worktree. The two run in turn, each in processes of
 * its own: in one process the JIT and the GC slowed one side for a whole run,
 * by up to 100% and not always the same side.
 *
 *   git worktree add --detach /tmp/werift-base <rev>
 *   cd packages/rtp && node --import ../../tools/node-ts/register.mjs \
 *     tools/srtpBench.ts --baseline /tmp/werift-base [--runs 15]
 */
import { execFileSync } from "node:child_process";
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

const OPERATIONS = ["SRTP out", "SRTP in", "SRTCP out", "SRTCP in"];

/** The child process: the medians of one revision, as JSON. */
async function measure(root: string, profile: number) {
  const run = createRounds(await load(root), profile);
  const samples = OPERATIONS.map((): number[] => []);
  for (let round = 0; round < ROUNDS + WARMUP; round++) {
    const times = run();
    if (round >= WARMUP) times.forEach((time, i) => samples[i].push(time));
  }
  console.log(JSON.stringify(samples.map(median)));
}

function compare(baselineRoot: string, runs: number) {
  const roots = [baselineRoot, path.resolve(import.meta.dirname, "../../..")];
  console.log(
    "us per packet (median)    before    now   change   of each pair: min / max",
  );
  for (const [name, profile] of [
    ["AES-CM ", 1],
    ["AES-GCM", 7],
  ] as const) {
    const results: number[][][] = [[], []];
    for (let run = 0; run < runs; run++) {
      // Alternate which side goes first, so drift hits both alike.
      for (const side of run % 2 === 0 ? [0, 1] : [1, 0]) {
        const output = execFileSync(
          process.execPath,
          [
            ...process.execArgv,
            import.meta.filename,
            "--measure",
            roots[side],
            `${profile}`,
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
        );
        results[side].push(JSON.parse(output));
      }
    }
    OPERATIONS.forEach((operation, i) => {
      const [before, now] = results.map((side) => side.map((run) => run[i]));
      const percent = (from: number, to: number) => (to / from - 1) * 100;
      const pairs = now.map((time, run) => percent(before[run], time));
      const [old, current] = [median([...before]), median([...now])];
      console.log(
        `${name} ${operation.padEnd(12)} ${old.toFixed(2).padStart(10)} ${current.toFixed(2).padStart(6)} ${percent(old, current).toFixed(1).padStart(7)}%   ${Math.min(...pairs).toFixed(1)}% / ${Math.max(...pairs).toFixed(1)}%`,
      );
    });
  }
}

const option = (name: string) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const measured = option("--measure");
const baselineRoot = option("--baseline");
if (measured) {
  await measure(measured, Number(process.argv.at(-1)));
} else if (baselineRoot) {
  compare(path.resolve(baselineRoot), Number(option("--runs") ?? 15));
} else {
  console.error("usage: srtpBench.ts --baseline <worktree of the revision>");
  process.exit(2);
}
