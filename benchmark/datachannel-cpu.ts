/**
 * CPU cost of a robot-like DataChannel load (drivabot/robot#7).
 *
 * Two werift peers in one process open `control` with
 * `{ ordered: false, maxRetransmits: 0 }`. Peer A sends a small JSON message
 * `RATE` times a second and peer B echoes every message back. After a warmup
 * the script measures for `SECS` seconds and prints:
 *
 * - CPU % of the process (`process.cpuUsage()`, user + system, against wall
 *   time; 100 % = one core). Both peers are in the process, so this is the sum.
 * - messages sent by A, echoed by B, received back by A.
 * - UDP datagrams sent (both peers; STUN consent included), to see how many
 *   packets a change saves.
 * - event loop delay p50 / p99 / max (`perf_hooks.monitorEventLoopDelay`), to
 *   see the stalls the issue reported.
 *
 * Environment:
 *   RATE         messages per second from A (0 = connection only). Default 25.
 *   SECS         measured seconds. Default 20.
 *   WARMUP_SECS  seconds of load before the measurement. Default 3.
 *   SIZE         approximate JSON message size in bytes. Default 100.
 *   JSON=1       print only one JSON line (for scripts).
 *
 * Run (from this directory):
 *   RATE=25 SECS=30 node --import ../tools/node-ts/register.mjs datachannel-cpu.ts
 */

import * as dgram from "node:dgram";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { type RTCDataChannel, RTCPeerConnection } from "../packages/webrtc/src";

const RATE = Number(process.env.RATE ?? 25);
const SECS = Number(process.env.SECS ?? 20);
const WARMUP_SECS = Number(process.env.WARMUP_SECS ?? 3);
const SIZE = Number(process.env.SIZE ?? 100);
const JSON_ONLY = process.env.JSON === "1";

/**
 * Counts every UDP datagram the process sends. Benchmark-only: it wraps
 * `dgram.Socket.prototype.send` of this process, which werift's sockets use.
 */
function countDatagrams() {
  const counter = { sent: 0 };
  const proto = dgram.Socket.prototype as unknown as {
    send: (...args: unknown[]) => unknown;
  };
  const original = proto.send;
  proto.send = function (this: unknown, ...args: unknown[]) {
    counter.sent++;
    return original.apply(this, args);
  };
  return counter;
}

async function gatheringComplete(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return;
  await pc.iceGatheringStateChange.watch(
    (state) => state === "complete",
    10_000,
  );
}

async function connect() {
  const config = {
    iceServers: [],
    iceUseIpv6: false,
    iceUseDefaultStunServer: false,
  };
  const a = new RTCPeerConnection(config);
  const b = new RTCPeerConnection(config);

  const control = a.createDataChannel("control", {
    ordered: false,
    maxRetransmits: 0,
  });
  const echoed = { count: 0 };
  const remote = new Promise<RTCDataChannel>((resolve) => {
    b.onDataChannel.subscribe((channel) => {
      channel.onMessage.subscribe((message) => {
        echoed.count++;
        channel.send(message);
      });
      resolve(channel);
    });
  });

  await a.setLocalDescription(await a.createOffer());
  await gatheringComplete(a);
  await b.setRemoteDescription(a.localDescription!);
  await b.setLocalDescription(await b.createAnswer());
  await gatheringComplete(b);
  await a.setRemoteDescription(b.localDescription!);

  if (control.readyState !== "open") {
    await control.stateChanged.watch((state) => state === "open", 20_000);
  }
  await remote;
  return { a, b, control, echoed };
}

function message(seq: number) {
  const base = { t: "drive", seq, v: [0.25, -0.5], ts: Date.now(), pad: "" };
  const length = JSON.stringify(base).length;
  base.pad = "x".repeat(Math.max(0, SIZE - length));
  return JSON.stringify(base);
}

async function main() {
  const datagrams = countDatagrams();
  const { a, b, control, echoed } = await connect();

  const received = { count: 0 };
  control.onMessage.subscribe(() => {
    received.count++;
  });

  let seq = 0;
  let sent = 0;
  const timer =
    RATE > 0
      ? setInterval(() => {
          control.send(message(seq++));
          sent++;
        }, 1000 / RATE)
      : undefined;

  await sleep(WARMUP_SECS * 1000);

  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const start = {
    cpu: process.cpuUsage(),
    time: process.hrtime.bigint(),
    sent,
    echoed: echoed.count,
    received: received.count,
    datagrams: datagrams.sent,
  };

  await sleep(SECS * 1000);

  const cpu = process.cpuUsage(start.cpu);
  const elapsedMs = Number(process.hrtime.bigint() - start.time) / 1e6;
  histogram.disable();
  if (timer) clearInterval(timer);

  const ms = (ns: number) => Math.round((ns / 1e6) * 100) / 100;
  const result = {
    rate: RATE,
    secs: SECS,
    size: SIZE,
    node: process.version,
    cpuPercent:
      Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 10000) / 100,
    sent: sent - start.sent,
    echoed: echoed.count - start.echoed,
    received: received.count - start.received,
    datagrams: datagrams.sent - start.datagrams,
    eventLoopDelayMs: {
      p50: ms(histogram.percentile(50)),
      p99: ms(histogram.percentile(99)),
      max: ms(histogram.max),
    },
  };

  if (JSON_ONLY) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `RATE=${result.rate} msg/s SECS=${result.secs} SIZE=${result.size} (${result.node})`,
    );
    console.log(`  CPU            ${result.cpuPercent} % (1 core = 100 %)`);
    console.log(
      `  messages       sent ${result.sent} / echoed ${result.echoed} / received ${result.received}`,
    );
    console.log(`  UDP datagrams  ${result.datagrams}`);
    console.log(
      `  loop delay     p50 ${result.eventLoopDelayMs.p50} ms / p99 ${result.eventLoopDelayMs.p99} ms / max ${result.eventLoopDelayMs.max} ms`,
    );
  }

  await Promise.all([a.close(), b.close()]);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
