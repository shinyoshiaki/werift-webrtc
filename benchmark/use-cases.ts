/**
 * CPU cost of the basic WebRTC use cases, for werift and (as a reference)
 * libdatachannel through node-datachannel.
 *
 * Every peer of a scenario lives in this process, for both implementations,
 * so the CPU time covers sending and receiving (and libdatachannel's threads).
 * Scenarios: see `scenarios` below, or README.md.
 *
 * Environment:
 *   SCENARIO  dc-small | dc-bulk | rtp | sfu | connect | idle. Default dc-small.
 *   IMPL      werift | libdatachannel. Default werift.
 *   SRC       werift checkout to load (`packages/webrtc/src`), to measure
 *             another revision with this script. Default: this repository.
 *   NODE_DATACHANNEL  directory whose node_modules has node-datachannel. It is
 *             not a dependency of this repository; install it elsewhere.
 *   SECS / WARMUP_SECS  measured / warmup seconds. Default 10 / 5.
 *   RATE      messages or packets per second (dc-small 1000, rtp 2000, sfu 1000).
 *   SIZE      payload bytes (dc-small 100, dc-bulk 16384, rtp / sfu 1100).
 *   COUNT     sfu subscribers (5), idle connections (20).
 *   JSON=1    print one JSON line only.
 *
 * Run (from this directory):
 *   SCENARIO=rtp node --import ../tools/node-ts/register.mjs use-cases.ts
 */

import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const env = process.env;
const SCENARIO = env.SCENARIO ?? "dc-small";
const IMPL = env.IMPL ?? "werift";
const SECS = Number(env.SECS ?? 10);
const WARMUP_SECS = Number(env.WARMUP_SECS ?? 5);
const PAYLOAD_TYPE = 96;

type Receive = (data: Buffer) => void;
type SendPath = { send: (data: Buffer) => void };
type ChannelPath = SendPath & { bufferedAmount: () => number };
type ChannelOptions = { unreliable: boolean };

/** What the scenarios need from an implementation. */
type Implementation = {
  /** Connect two peers with a DataChannel; `onReceive` gets B's messages. */
  channel: (
    options: ChannelOptions,
    onReceive: (reply: SendPath) => Receive,
    onReturn: Receive,
  ) => Promise<ChannelPath>;
  /** Connect two peers with one video track A -> B. */
  media: (onReceive: Receive) => Promise<SendPath>;
  /** publisher -> server -> `subscribers` peers. */
  sfu: (subscribers: number, onReceive: Receive) => Promise<SendPath>;
  /** Connect and close one DataChannel pair. */
  connectOnce: () => Promise<void>;
};

/** RFC 3550 packet without extensions, as an encoder or ffmpeg would write it. */
function rtpPacket(seq: number, size: number) {
  const packet = Buffer.alloc(12 + size, 0x5a);
  packet[0] = 0x80;
  packet[1] = PAYLOAD_TYPE | (seq % 10 === 9 ? 0x80 : 0);
  packet.writeUInt16BE(seq & 0xffff, 2);
  packet.writeUInt32BE((Math.floor(seq / 10) * 3000) >>> 0, 4);
  packet.writeUInt32BE(1234, 8);
  return packet;
}

async function loadWerift(): Promise<Implementation> {
  const root = resolve(env.SRC ?? join(import.meta.dirname, ".."));
  const werift: typeof import("../packages/webrtc/src") = await import(
    pathToFileURL(join(root, "packages/webrtc/src/index.ts")).href
  );
  type Peer = InstanceType<typeof werift.RTCPeerConnection>;
  type Track = InstanceType<typeof werift.MediaStreamTrack>;

  const peer = () =>
    new werift.RTCPeerConnection({
      iceServers: [],
      iceUseIpv6: false,
      iceUseDefaultStunServer: false,
      codecs: {
        audio: [],
        video: [
          new werift.RTCRtpCodecParameters({
            mimeType: "video/VP8",
            clockRate: 90000,
            payloadType: PAYLOAD_TYPE,
          }),
        ],
      },
    });

  const connect = async (a: Peer, b: Peer) => {
    const connected = Promise.all(
      [a, b].map((pc) =>
        pc.connectionStateChange.watch((state) => state === "connected", 20000),
      ),
    );
    await a.setLocalDescription(await a.createOffer());
    if (a.iceGatheringState !== "complete")
      await a.iceGatheringStateChange.watch((s) => s === "complete", 10000);
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    if (b.iceGatheringState !== "complete")
      await b.iceGatheringStateChange.watch((s) => s === "complete", 10000);
    await a.setRemoteDescription(b.localDescription!);
    await connected;
  };

  const channel: Implementation["channel"] = async (
    { unreliable },
    onReceive,
    onReturn,
  ) => {
    const [a, b] = [peer(), peer()];
    const local = a.createDataChannel(
      "bench",
      unreliable ? { ordered: false, maxRetransmits: 0 } : {},
    );
    local.onMessage.subscribe((data) => onReturn(data as Buffer));
    b.onDataChannel.subscribe((remote) => {
      const receive = onReceive({ send: (data) => remote.send(data) });
      remote.onMessage.subscribe((data) => receive(data as Buffer));
    });
    await connect(a, b);
    if (local.readyState !== "open")
      await local.stateChanged.watch((state) => state === "open", 20000);
    return {
      send: (data) => local.send(data),
      bufferedAmount: () => local.bufferedAmount,
    };
  };

  /** One sendonly connection; resolves to the receiving track of the remote. */
  const mediaLink = async () => {
    const [a, b] = [peer(), peer()];
    const source = new werift.MediaStreamTrack({ kind: "video" });
    a.addTransceiver(source, { direction: "sendonly" });
    const received = new Promise<Track>((done) => {
      b.onTrack.subscribe(done);
    });
    await connect(a, b);
    return { source, remote: await received };
  };

  return {
    channel,
    media: async (onReceive) => {
      const { source, remote } = await mediaLink();
      remote.onReceiveRtp.subscribe((packet) => onReceive(packet.payload));
      return { send: (data) => source.writeRtp(data) };
    },
    sfu: async (subscribers, onReceive) => {
      const { source, remote } = await mediaLink();
      for (let i = 0; i < subscribers; i++) {
        const [server, client] = [peer(), peer()];
        server.addTransceiver(remote, { direction: "sendonly" });
        client.onTrack.subscribe((track) => {
          track.onReceiveRtp.subscribe((packet) => onReceive(packet.payload));
        });
        await connect(server, client);
      }
      return { send: (data) => source.writeRtp(data) };
    },
    connectOnce: async () => {
      const [a, b] = [peer(), peer()];
      const local = a.createDataChannel("bench");
      await connect(a, b);
      if (local.readyState !== "open")
        await local.stateChanged.watch((state) => state === "open", 20000);
      await Promise.all([a.close(), b.close()]);
    },
  };
}

async function loadLibdatachannel(): Promise<Implementation> {
  const from = resolve(env.NODE_DATACHANNEL ?? ".", "index.js");
  const library: any = createRequire(from)("node-datachannel");
  type Any = any;
  // The binding frees a peer when its wrapper is collected.
  const alive: Any[] = [];

  const peers = () => {
    const make = (name: string) =>
      new library.PeerConnection(name, {
        iceServers: [],
        bindAddress: undefined,
        disableAutoNegotiation: true,
      });
    const pair = [make("a"), make("b")];
    alive.push(...pair);
    return pair;
  };

  const connect = async (a: Any, b: Any) => {
    const connected = Promise.all(
      [a, b].map(
        (pc) =>
          new Promise<void>((done) => {
            pc.onStateChange((state: string) => {
              if (state === "connected") done();
            });
          }),
      ),
    );
    const gather = (pc: Any) =>
      new Promise<void>((done) => {
        pc.onGatheringStateChange((state: string) => {
          if (state === "complete") done();
        });
        pc.setLocalDescription();
      });
    await gather(a);
    b.setRemoteDescription(a.localDescription().sdp, "offer");
    await gather(b);
    a.setRemoteDescription(b.localDescription().sdp, "answer");
    await connected;
  };

  const mediaLink = async (onReceive: Receive) => {
    const [a, b] = peers();
    const video = new library.Video("video", "SendOnly");
    video.addVP8Codec(PAYLOAD_TYPE);
    video.addSSRC(1234, "bench", "bench", "video");
    const local = a.addTrack(video);
    alive.push(local);
    b.onTrack((track: Any) => {
      alive.push(track);
      track.onMessage(onReceive);
    });
    await connect(a, b);
    return {
      send: (data: Buffer) => {
        if (local.isOpen()) local.sendMessageBinary(data);
      },
    };
  };

  const channel: Implementation["channel"] = async (
    { unreliable },
    onReceive,
    onReturn,
  ) => {
    const [a, b] = peers();
    const local = a.createDataChannel(
      "bench",
      unreliable ? { unordered: true, maxRetransmits: 0 } : {},
    );
    alive.push(local);
    local.onMessage(onReturn);
    b.onDataChannel((remote: Any) => {
      alive.push(remote);
      remote.onMessage(
        onReceive({ send: (data) => remote.sendMessageBinary(data) }),
      );
    });
    const open = new Promise<void>((done) => {
      local.onOpen(done);
    });
    await connect(a, b);
    await open;
    return {
      send: (data) => local.sendMessageBinary(data),
      bufferedAmount: () => local.bufferedAmount(),
    };
  };

  return {
    channel,
    media: mediaLink,
    sfu: async (subscribers, onReceive) => {
      const outputs: SendPath[] = [];
      const input = await mediaLink((data) => {
        for (const output of outputs) output.send(data);
      });
      for (let i = 0; i < subscribers; i++)
        outputs.push(await mediaLink(onReceive));
      return input;
    },
    connectOnce: async () => {
      const [a, b] = peers();
      const local = a.createDataChannel("bench");
      const open = new Promise<void>((done) => {
        local.onOpen(done);
      });
      await connect(a, b);
      await open;
      a.close();
      b.close();
      alive.length = 0;
    },
  };
}

/** Send `rate` items a second in 10 ms ticks (setInterval alone drifts). */
function pace(rate: number, send: (seq: number) => void) {
  const start = performance.now();
  let seq = 0;
  setInterval(() => {
    const due = ((performance.now() - start) / 1000) * rate;
    while (seq < due) send(seq++);
  }, 10);
}

type Counter = { sent: number; received: number; bytes: number };

/** A scenario starts its load and counts into `counter` until the exit. */
type Scenario = {
  rate?: number;
  size?: number;
  count?: number;
  start: (
    impl: Implementation,
    counter: Counter,
    options: { rate: number; size: number; count: number },
  ) => Promise<void>;
};

const scenarios: Record<string, Scenario> = {
  // Control channel / game state: small unreliable messages, echoed.
  "dc-small": {
    rate: 1000,
    size: 100,
    start: async (impl, counter, { rate, size }) => {
      const path = await impl.channel(
        { unreliable: true },
        (reply) => (data) => reply.send(data),
        (data) => {
          counter.received++;
          counter.bytes += data.length;
        },
      );
      const message = Buffer.alloc(size, 0x61);
      pace(rate, () => {
        counter.sent++;
        path.send(message);
      });
    },
  },
  // File transfer: ordered, reliable, as fast as bufferedAmount allows.
  "dc-bulk": {
    size: 16384,
    start: async (impl, counter, { size }) => {
      const path = await impl.channel(
        { unreliable: false },
        () => (data) => {
          counter.received++;
          counter.bytes += data.length;
        },
        () => {},
      );
      const message = Buffer.alloc(size, 0x61);
      const fill = () => {
        while (path.bufferedAmount() < 1024 * 1024) {
          counter.sent++;
          path.send(message);
        }
        setTimeout(fill, 1);
      };
      fill();
    },
  },
  // Camera / ffmpeg to a peer: one video track, one receiver.
  rtp: {
    rate: 2000,
    size: 1100,
    start: async (impl, counter, { rate, size }) => {
      const path = await impl.media((data) => {
        counter.received++;
        counter.bytes += data.length;
      });
      pace(rate, (seq) => {
        counter.sent++;
        path.send(rtpPacket(seq, size));
      });
    },
  },
  // Selective forwarding: one publisher to `count` subscribers.
  sfu: {
    rate: 1000,
    size: 1100,
    count: 5,
    start: async (impl, counter, { rate, size, count }) => {
      const path = await impl.sfu(count, (data) => {
        counter.received++;
        counter.bytes += data.length;
      });
      pace(rate, (seq) => {
        counter.sent++;
        path.send(rtpPacket(seq, size));
      });
    },
  },
  // Connection setup: ICE, DTLS, SCTP and close, one pair after another.
  connect: {
    start: async (impl, counter) => {
      const loop = async () => {
        while (true) {
          counter.sent++;
          // An attempt that never completes (seen with node-datachannel, once
          // in several thousand) must not stop the loop; it is not counted.
          const connected = await Promise.race([
            impl.connectOnce().then(() => true),
            sleep(2000, false, { ref: false }),
          ]);
          if (connected) counter.received++;
        }
      };
      void loop();
    },
  },
  // Open connections without traffic (timers, STUN consent).
  idle: {
    count: 20,
    start: async (impl, counter, { count }) => {
      for (let i = 0; i < count; i++) {
        await impl.channel(
          { unreliable: false },
          () => () => {},
          () => {},
        );
      }
      counter.received = count;
    },
  },
};

async function main() {
  const scenario = scenarios[SCENARIO];
  if (!scenario) throw new Error(`unknown SCENARIO ${SCENARIO}`);
  const options = {
    rate: Number(env.RATE ?? scenario.rate ?? 0),
    size: Number(env.SIZE ?? scenario.size ?? 0),
    count: Number(env.COUNT ?? scenario.count ?? 0),
  };
  const impl = await (IMPL === "libdatachannel"
    ? loadLibdatachannel()
    : loadWerift());

  const counter: Counter = { sent: 0, received: 0, bytes: 0 };
  await scenario.start(impl, counter, options);
  await sleep(WARMUP_SECS * 1000);

  const before = {
    ...counter,
    cpu: process.cpuUsage(),
    time: performance.now(),
  };
  await sleep(SECS * 1000);
  const { user, system } = process.cpuUsage(before.cpu);
  const elapsedMs = performance.now() - before.time;

  const received = counter.received - before.received;
  const bytes = counter.bytes - before.bytes;
  const round = (value: number) => Math.round(value * 100) / 100;
  const cpuMs = (user + system) / 1000;
  const result = {
    scenario: SCENARIO,
    impl: IMPL,
    ...options,
    cpuPercent: round((cpuMs / elapsedMs) * 100),
    sent: counter.sent - before.sent,
    received,
    /** CPU per delivered message / packet / connection (idle: per second and pair). */
    cpuUsPerUnit: round(
      SCENARIO === "idle"
        ? (cpuMs * 1000) / options.count / (elapsedMs / 1000)
        : (cpuMs * 1000) / Math.max(received, 1),
    ),
    mbps: round((bytes * 8) / 1000 / elapsedMs),
    cpuMsPerMB: bytes > 0 ? round(cpuMs / (bytes / 1e6)) : undefined,
    rssMB: Math.round(process.memoryUsage.rss() / 1e6),
  };
  if (env.JSON === "1") console.log(JSON.stringify(result));
  else console.log(result);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
