import { vi } from "vitest";

import type { RTCIceCandidate, RTCPeerConnection } from "../../src";
import type { PeerConfig } from "../../src/peerConnection";
import type { RTCIceTransport } from "../../src/transport/ice";
import {
  createIceTransportsWithoutPeerCandidates,
  createLocalPeerConnection,
  endIceTransportGeneration,
  waitUntil,
} from "../utils";

const isConnected = (state: string) =>
  state === "connected" || state === "completed";

/** Arrange: a peer whose ICE uses only 127.0.0.1 host candidates. */
export function createLoopbackPeer(config: Partial<PeerConfig> = {}) {
  return createLocalPeerConnection({
    iceUseIpv6: false,
    iceInterfaceAddresses: { udp4: "127.0.0.1" },
    iceAdditionalHostAddresses: ["127.0.0.1"],
    iceFilterCandidatePair: (pair) => pair.remoteCandidate.host === "127.0.0.1",
    ...config,
  });
}

/**
 * Arrange: the `iceConnectionState` values `pc` announces from now on.
 * `withoutPair` lists the connected / completed ones announced while a live
 * transport had no selected pair.
 */
export function recordIceConnectionStates(pc: RTCPeerConnection) {
  const states: string[] = [];
  const withoutPair: string[] = [];
  pc.iceConnectionStateChange.subscribe((state) => {
    states.push(state);
    if (!isConnected(state)) return;
    const live = pc.iceTransports.filter(({ state }) => state !== "closed");
    if (live.some(({ connection }) => !connection.nominated)) {
      withoutPair.push(state);
    }
  });
  return { states, withoutPair };
}

/** Act: wait until every peer has finished gathering. */
export async function waitForGatheringComplete(...pcs: RTCPeerConnection[]) {
  await waitUntil(
    () => pcs.every((pc) => pc.iceGatheringState === "complete"),
    "ICE gathering did not complete",
  );
}

/** Act: wait until every peer's `connectionState` is connected. */
export async function waitForConnected(...pcs: RTCPeerConnection[]) {
  await waitUntil(
    () => pcs.every((pc) => pc.connectionState === "connected"),
    "peers did not connect",
  );
}

/**
 * Arrange: deliver each local candidate of both peers on its own
 * (Trickle ICE), held until the receiver has a remote description.
 */
export function trickleBetween(a: RTCPeerConnection, b: RTCPeerConnection) {
  const errors: unknown[] = [];
  const deliver = (from: RTCPeerConnection, to: RTCPeerConnection) => {
    const held: RTCIceCandidate[] = [];
    const flush = () => {
      if (!to.remoteDescription) return;
      for (const candidate of held.splice(0)) {
        to.addIceCandidate(candidate).catch((error) => errors.push(error));
      }
    };
    from.onIceCandidate.subscribe((candidate) => {
      if (candidate) held.push(candidate);
      flush();
    });
    return flush;
  };
  const flushes = [deliver(a, b), deliver(b, a)];
  return { errors, flush: () => flushes.forEach((flush) => flush()) };
}

/** Arrange: `sdp` without its candidates, as Trickle ICE signals it. */
export const withoutCandidates = (sdp: string) =>
  sdp
    .split("\r\n")
    .filter((line) => !/^a=(candidate:|end-of-candidates)/.test(line))
    .join("\r\n");

/**
 * Arrange: transports with everything exchanged where 1 gathers a new
 * generation that has produced its candidates but not returned yet.
 * `finishGathering()` lets it return: called right before start(), the
 * gathering returns between start() and its connect().
 */
export async function createTransportsWithHeldGathering() {
  const { transport1, transport2 } =
    await createIceTransportsWithoutPeerCandidates(5_000);
  endIceTransportGeneration(transport1, transport2, "remote");
  const agent = transport1.connection as unknown as {
    gatherGeneration(generation: number): Promise<void>;
  };
  const gatherGeneration = agent.gatherGeneration.bind(agent);
  let finishGathering!: () => void;
  const held = new Promise<void>((resolve) => {
    finishGathering = resolve;
  });
  let gathered: Promise<void> | undefined;
  vi.spyOn(agent, "gatherGeneration").mockImplementation((generation) => {
    gathered = gatherGeneration(generation);
    return held;
  });
  const gathering = transport1.gather();
  await waitUntil(() => !!gathered, "gathering did not start");
  await gathered;

  const exchange = (from: RTCIceTransport, to: RTCIceTransport) => {
    to.setRemoteParams(from.localParameters);
    from.localCandidates.forEach(to.addRemoteCandidate);
  };
  exchange(transport1, transport2);
  exchange(transport2, transport1);
  return { transport1, transport2, gathering, finishGathering };
}

/**
 * Arrange: the local candidate ports `pc` announces, and whether it announced
 * the end of its candidates, since the last `reset()`.
 */
export function recordLocalCandidates(pc: RTCPeerConnection) {
  const record = {
    ports: [] as number[],
    ended: false,
    reset() {
      record.ports = [];
      record.ended = false;
    },
  };
  pc.onIceCandidate.subscribe((candidate) => {
    if (candidate)
      record.ports.push(Number(candidate.candidate!.split(" ")[5]));
    else record.ended = true;
  });
  return record;
}

/**
 * Arrange: an application that signals `localDescription` once `pc` announces
 * the end of its candidates (rejects if it never does).
 */
export function sendOnGatheringEnd(pc: RTCPeerConnection) {
  const sent = pc.onIceCandidate
    .watch((candidate) => !candidate, 5_000)
    .then(() => pc.localDescription!);
  // The caller awaits it later; a timeout must not be unhandled meanwhile.
  sent.catch(() => {});
  return sent;
}

/** Arrange: `sdp` as an answerer without BUNDLE writes it. */
export const withoutBundle = (sdp: string) =>
  sdp.replace(/^a=group:BUNDLE.*\r\n/m, "");

/** Arrange: the messages `pc` receives on the DataChannels its peer opens. */
export function recordChannelMessages(pc: RTCPeerConnection) {
  const messages: (string | Buffer)[] = [];
  pc.onDataChannel.subscribe((channel) => {
    channel.onMessage.subscribe((message) => {
      messages.push(message);
    });
  });
  return messages;
}
