import { setTimeout as delay } from "node:timers/promises";
import { getHostAddresses } from "../../../ice/src/utils";
import {
  activeResourceCount,
  createHeldUdpProxy,
  createLocalTurnServer,
  createSilentUdpServer,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
} from "../../../ice/tests/utils";
import {
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  type RTCPeerConnectionIceErrorEvent,
} from "../../src";
import { RTCIceTransport } from "../../src/transport/ice";


export const completionTestHost = getHostAddresses(true, false)[0]!;

export { activeResourceCount, delay };

/** A local TURN server behind a proxy that holds every datagram until `release()`. */
export async function createHeldTurnServer() {
  const server = await createLocalTurnServer(completionTestHost);
  const proxy = await createHeldUdpProxy(server.address!);
  return {
    server,
    proxy,
    iceServer: {
      urls: `turn:${completionTestHost}:${proxy.address[1]}?transport=udp`,
      username: TURN_TEST_USERNAME,
      credential: TURN_TEST_PASSWORD,
    },
    release: () => proxy.release(),
    close: async () => {
      proxy.release();
      proxy.close();
      await server.close();
    },
  };
}

export async function createSilentStunServer() {
  const silent = await createSilentUdpServer(completionTestHost);
  return {
    url: `stun:${completionTestHost}:${silent.address[1]}`,
    close: silent.close,
  };
}

export type TrickleRecord = {
  type: string | null;
  sdpMid?: string;
  sdpMLineIndex?: number;
  usernameFragment?: string;
  candidate?: string;
  afterResolve: boolean;
};

export function createTricklePeer(
  config: Partial<RTCPeerConnectionConfig> = {},
) {
  const pc = new RTCPeerConnection({
    iceUseIpv6: false,
    iceInterfaceAddresses: { udp4: completionTestHost },
    iceUseDefaultStunServer: false,
    iceServers: [],
    iceGatheringCompletion: "standard",
    ...config,
  });
  const trickled: TrickleRecord[] = [];
  const errors: RTCPeerConnectionIceErrorEvent[] = [];
  const gatheringErrors: string[] = [];
  let resolved = false;
  pc.addEventListener("icecandidate", (event) => {
    const candidate = (
      event as {
        candidate?: {
          sdpMid?: string;
          sdpMLineIndex?: number;
          usernameFragment?: string;
          candidate: string;
        } | null;
      }
    ).candidate;
    trickled.push(
      candidate
        ? {
            // "candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <type>"
            type: candidate.candidate.split(" ")[7] ?? null,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex,
            usernameFragment: candidate.usernameFragment,
            candidate: candidate.candidate,
            afterResolve: resolved,
          }
        : { type: null, afterResolve: resolved },
    );
  });
  pc.addEventListener("icecandidateerror", (event) => {
    errors.push(event as RTCPeerConnectionIceErrorEvent);
  });
  pc.onIceGatheringError.subscribe((details) => {
    gatheringErrors.push(details.reason);
  });
  return {
    pc,
    trickled,
    errors,
    gatheringErrors,
    markResolved: () => {
      resolved = true;
    },
  };
}

/** Returns how long setLocalDescription() took, in ms. */
export async function applyLocalOffer(
  peer: ReturnType<typeof createTricklePeer>,
) {
  if (peer.pc.getTransceivers().length === 0) peer.pc.addTransceiver("audio");
  const offer = await peer.pc.createOffer();
  const started = Date.now();
  await peer.pc.setLocalDescription(offer);
  peer.markResolved();
  return Date.now() - started;
}

export function sdpCandidateTypes(sdp: string) {
  return sdp
    .split("\r\n")
    .filter((line) => line.startsWith("a=candidate:"))
    .map((line) => line.split(" ")[7]);
}

export function sdpCandidateLines(sdp: string) {
  return sdp.split("\r\n").filter((line) => line.startsWith("a=candidate:"));
}

export function sdpMediaSection(sdp: string, mid: string) {
  return (
    sdp
      .split("\r\nm=")
      .slice(1)
      .find((section) => section.split("\r\n").includes(`a=mid:${mid}`)) ?? ""
  );
}

export function hasEndOfCandidates(sdp: string) {
  return sdp.split("\r\n").includes("a=end-of-candidates");
}

export function sdpUfrags(sdp: string) {
  return sdp
    .split("\r\n")
    .filter((line) => line.startsWith("a=ice-ufrag:"))
    .map((line) => line.slice("a=ice-ufrag:".length));
}

export async function gatheringComplete(pc: RTCPeerConnection) {
  while (pc.iceGatheringState !== "complete") {
    await pc.iceGatheringStateChange.asPromise();
  }
}

export async function waitFor(
  condition: () => boolean,
  message: string,
  timeout = 10_000,
) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await delay(20);
  }
}

export function iceTransportOf(pc: RTCPeerConnection) {
  return (
    pc as unknown as { secureManager: { iceTransports: RTCIceTransport[] } }
  ).secureManager.iceTransports[0]!;
}

/** Holds the next gathering before any socket opens, until the returned `release()`. */
export function holdGatheringStart(transport: RTCIceTransport) {
  const connection = transport.connection as unknown as {
    gatherCandidates: () => Promise<void>;
    state: string;
  };
  const gatherCandidates = connection.gatherCandidates.bind(connection);
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  connection.gatherCandidates = async () => {
    connection.gatherCandidates = gatherCandidates;
    await released;
    if (connection.state === "closed") return;
    return gatherCandidates();
  };
  return release;
}

export function trickleTo(from: RTCPeerConnection, to: RTCPeerConnection) {
  from.onIceCandidate.subscribe((candidate) => {
    if (!candidate || to.signalingState === "closed") return;
    to.addIceCandidate(candidate).catch(() => {
      // 相手が既に閉じた / 世代が置き換わった候補は無視する
    });
  });
}

export async function createTricklePair({
  heldSide = "offerer",
  offerer: offererConfig = {},
  answerer: answererConfig = {},
}: {
  heldSide?: "offerer" | "answerer";
  offerer?: Partial<RTCPeerConnectionConfig>;
  answerer?: Partial<RTCPeerConnectionConfig>;
} = {}) {
  const turn = await createHeldTurnServer();
  const held = { iceServers: [turn.iceServer] };
  const offerer = createTricklePeer({
    ...(heldSide === "offerer" ? held : {}),
    ...offererConfig,
  });
  const answerer = createTricklePeer({
    ...(heldSide === "answerer" ? held : {}),
    ...answererConfig,
  });
  trickleTo(offerer.pc, answerer.pc);
  trickleTo(answerer.pc, offerer.pc);
  return {
    turn,
    offerer,
    answerer,
    held: heldSide === "offerer" ? offerer : answerer,
    close: async () => {
      await Promise.allSettled([offerer.pc.close(), answerer.pc.close()]);
      await turn.close();
    },
  };
}

export async function exchangeTrickle(
  pair: Awaited<ReturnType<typeof createTricklePair>>,
) {
  const { offerer, answerer } = pair;
  if (!offerer.pc.sctpTransport) offerer.pc.createDataChannel("trickle");
  await offerer.pc.setLocalDescription(await offerer.pc.createOffer());
  offerer.markResolved();
  await answerer.pc.setRemoteDescription(offerer.pc.localDescription!);
  await answerer.pc.setLocalDescription(await answerer.pc.createAnswer());
  answerer.markResolved();
  await offerer.pc.setRemoteDescription(answerer.pc.localDescription!);
}

/** New BUNDLE owners report a server error (and gathering-failed) just before the next local description announces them. */
export function failBeforeAnnouncing(
  pc: RTCPeerConnection,
  {
    errorCode = 401,
    url = "turn:failing.example:3478?transport=udp",
    gatheringError = true,
  }: { errorCode?: number; url?: string; gatheringError?: boolean } = {},
) {
  const negotiation = (
    pc as unknown as {
      negotiation: {
        takePreparedCandidateTransports: () => {
          iceTransport: RTCIceTransport;
        }[];
      };
    }
  ).negotiation;
  const statesAtAnnounce: string[] = [];
  const take = negotiation.takePreparedCandidateTransports.bind(negotiation);
  negotiation.takePreparedCandidateTransports = () => {
    negotiation.takePreparedCandidateTransports = take;
    const transports = take();
    statesAtAnnounce.push(pc.iceGatheringState);
    for (const { iceTransport } of transports) {
      iceTransport.onIceCandidateError.execute({
        address: errorCode === 701 ? completionTestHost : null,
        port: errorCode === 701 ? 9 : null,
        url,
        errorCode,
        errorText: errorCode === 701 ? "not reached" : "Unauthorized",
      });
      if (gatheringError) {
        iceTransport.onGatheringError.execute({
          reason: "gathering-failed",
          errorText: "the server failed",
        });
      }
    }
    return transports;
  };
  return { statesAtAnnounce };
}

export function holdNewTransportsGatheringEnd(existing: RTCIceTransport[]) {
  const gather = RTCIceTransport.prototype.gather;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new WeakSet<RTCIceTransport>();
  RTCIceTransport.prototype.gather = function (
    this: RTCIceTransport,
    ...args: Parameters<typeof gather>
  ) {
    if (!existing.includes(this) && !held.has(this)) {
      held.add(this);
      const connection = this.connection as unknown as {
        gatherCandidates: () => Promise<void>;
      };
      const gatherCandidates = connection.gatherCandidates.bind(connection);
      connection.gatherCandidates = async () => {
        connection.gatherCandidates = gatherCandidates;
        await gatherCandidates();
        await released;
      };
    }
    return gather.apply(this, args);
  };
  return {
    release,
    restore: () => {
      RTCIceTransport.prototype.gather = gather;
    },
  };
}

export function clearIceServersOf(transport: RTCIceTransport) {
  const connection = transport.connection as unknown as {
    stunServers: unknown[];
    turnServers: unknown[];
  };
  connection.stunServers = [];
  connection.turnServers = [];
}

/** A copy of `gatheringEnded` in "Trickle ICE" of packages/webrtc/README.md. */
export function readmeGatheringEnded(sdp: string) {
  const groups = [...sdp.matchAll(/^a=group:BUNDLE (.*)$/gm)].map((group) =>
    group[1].trim().split(/\s+/),
  );
  const tags = new Set(groups.map((group) => group[0]));
  const bundled = new Set(groups.flat());
  return sdp
    .split(/^m=/m)
    .slice(1)
    .every((section) => {
      if (/^\S+ 0 /.test(section)) return true; // rejected m-line
      const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
      if (mid && bundled.has(mid) && !tags.has(mid)) return true;
      return /^a=end-of-candidates/m.test(section);
    });
}

export async function waitLikeReadme(pc: RTCPeerConnection, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!readmeGatheringEnded(pc.localDescription!.sdp)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("the README wait did not settle");
    await Promise.race([pc.onIceCandidate.asPromise(), delay(left)]);
  }
}
