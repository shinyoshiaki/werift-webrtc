/**
 * One peer of `icePaths.sim.ts` in its own process (network namespace).
 *
 *   icePathsPeer.ts werift <entry file> <RTCConfiguration JSON> <stun url>
 *   icePathsPeer.ts chromium <stun url>
 *
 * Commands on stdin, one JSON per line: offer / answer / accept / cand /
 * ping. A description is given once its candidates are complete; candidates
 * gathered later (ICE restart) follow as `{ cand }`.
 */
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

import { chromium } from "playwright-core";

import type { RTCPeerConnection as WeriftPeerConnection } from "../../../packages/webrtc/src";

type Command = {
  cmd: "offer" | "answer" | "accept" | "cand" | "ping";
  sdp: string;
  cand: { candidate: string };
  restart?: boolean;
  timeoutMs: number;
};
type Handler = (command: Command) => Promise<object | undefined>;

const [, , kind, ...args] = process.argv;
const stunUrl = args[args.length - 1]!;
const print = (value: object) =>
  void process.stdout.write(`${JSON.stringify(value)}\n`);

async function weriftPeer(): Promise<Handler> {
  const { RTCPeerConnection } = await import(args[0]!);
  const { transports = 1, turn, ...config } = JSON.parse(args[1]!);
  const pc: WeriftPeerConnection = new RTCPeerConnection({
    iceServers: [{ urls: stunUrl }, ...(turn ? [turn] : [])],
    iceUseIpv6: false,
    ...(transports > 1 ? { bundlePolicy: "disable" } : {}),
    ...config,
  });
  let described = false;
  pc.onIceCandidate.subscribe((candidate) => {
    if (described && candidate?.candidate) print({ cand: candidate.toJSON() });
  });
  const echoes = new Set<string>();
  let channel: ReturnType<typeof pc.createDataChannel> | undefined;
  const use = (dc: NonNullable<typeof channel>) => {
    channel = dc;
    dc.onMessage.subscribe((data) => {
      const text = String(data);
      if (text.startsWith("echo:")) echoes.add(text.slice(5));
      else dc.send(`echo:${text}`);
    });
  };
  pc.onDataChannel.subscribe(use);
  const describe = async () => {
    const deadline = Date.now() + 9_000;
    while (
      Date.now() < deadline &&
      !pc.iceTransports.every((t) => t.connection.localCandidatesEnd)
    ) {
      await setTimeout(20);
    }
    described = true;
    return { sdp: pc.localDescription!.sdp };
  };
  return async ({ cmd, sdp, cand, restart, timeoutMs }) => {
    switch (cmd) {
      case "offer":
        if (!channel) {
          if (transports > 1) {
            pc.addTransceiver("audio");
            pc.addTransceiver("video");
          }
          use(pc.createDataChannel("ping"));
        }
        await pc.setLocalDescription(
          await pc.createOffer({ iceRestart: !!restart }),
        );
        return describe();
      case "answer":
        await pc.setRemoteDescription({ type: "offer", sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        return describe();
      case "accept":
        await pc.setRemoteDescription({ type: "answer", sdp });
        return { ok: true };
      case "cand":
        await pc.addIceCandidate(cand).catch(() => {});
        return undefined;
      case "ping": {
        // A new message each time: one of an earlier path does not count.
        const deadline = Date.now() + timeoutMs;
        const connected = () =>
          pc.iceTransports.every(
            ({ state }) => state === "connected" || state === "completed",
          );
        const id = `ping ${Date.now()}`;
        while (Date.now() < deadline && !(echoes.has(id) && connected())) {
          if (channel?.readyState === "open") channel.send(id);
          await setTimeout(200);
        }
        return {
          ok: echoes.has(id) && connected(),
          states: pc.iceTransports.map(({ state }) => state),
        };
      }
    }
  };
}

async function chromiumPeer(): Promise<Handler> {
  const browser = await chromium.launch({
    // Real addresses in place of mDNS names nobody resolves here.
    args: ["--no-sandbox", "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const page = await browser.newPage();
  await page.evaluate((urls) => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls }] });
    const echoes = new Set<string>();
    const state = { pc, echoes, channel: undefined as any };
    (globalThis as any).peer = state;
    pc.ondatachannel = ({ channel }) => {
      state.channel = channel;
      channel.binaryType = "arraybuffer";
      channel.onmessage = ({ data }) => {
        const text =
          typeof data === "string" ? data : new TextDecoder().decode(data);
        if (text.startsWith("echo:")) echoes.add(text.slice(5));
        else channel.send(`echo:${text}`);
      };
    };
  }, stunUrl);
  process.stdin.once("end", () => void browser.close());
  return async ({ cmd, sdp, cand }) => {
    if (cmd === "cand") {
      await page.evaluate(
        (candidate) =>
          (globalThis as any).peer.pc
            .addIceCandidate(candidate)
            .catch(() => {}),
        cand,
      );
      return undefined;
    }
    if (cmd !== "answer" && cmd !== "offer" && cmd !== "accept") {
      throw new Error(`chromium does not support ${cmd}`);
    }
    return page.evaluate(
      async ({ cmd, sdp }) => {
        const state = (globalThis as any).peer;
        const pc: RTCPeerConnection = state.pc;
        if (cmd === "accept") {
          await pc.setRemoteDescription({ type: "answer", sdp });
          return { ok: true };
        }
        if (cmd === "offer") {
          const event = { channel: pc.createDataChannel("ping") };
          pc.ondatachannel!(event as RTCDataChannelEvent);
          await pc.setLocalDescription(await pc.createOffer());
        } else {
          await pc.setRemoteDescription({ type: "offer", sdp });
          await pc.setLocalDescription(await pc.createAnswer());
        }
        // The state is still the previous generation's "complete" right
        // after an ICE restart, so wait for a candidate first.
        const deadline = Date.now() + 8_000;
        while (
          Date.now() < deadline &&
          !(
            pc.localDescription!.sdp.includes("a=candidate") &&
            pc.iceGatheringState === "complete"
          )
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return { sdp: pc.localDescription!.sdp };
      },
      { cmd, sdp },
    );
  };
}

const handle = await (kind === "chromium" ? chromiumPeer() : weriftPeer());
print({ ready: kind });
for await (const line of createInterface({ input: process.stdin })) {
  const answer = await handle(JSON.parse(line));
  if (answer) print(answer);
}
process.exit(0);
