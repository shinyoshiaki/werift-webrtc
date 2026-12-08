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

/**
 * Shared Arrange for the `iceGatheringCompletion` tests
 * (iceGatheringCompletion.test.ts): local STUN / TURN servers that answer
 * late or never, and peers that record what they trickle.
 */

export const completionTestHost = getHostAddresses(true, false)[0]!;

export { activeResourceCount, delay };

/**
 * A local TURN server reached through a proxy that holds every datagram
 * until `release()` (a TURN allocation that takes as long as the test wants,
 * like the 13–25 s of a slow server). `iceServer` names the proxy.
 */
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

/** A STUN server URL whose server never answers (a 701 after `iceStunGatherTimeout`). */
export async function createSilentStunServer() {
  const silent = await createSilentUdpServer(completionTestHost);
  return {
    url: `stun:${completionTestHost}:${silent.address[1]}`,
    close: silent.close,
  };
}

/** One trickled `icecandidate`: the candidate type, or `null` for end-of-candidates. */
export type TrickleRecord = {
  type: string | null;
  sdpMid?: string;
  sdpMLineIndex?: number;
  usernameFragment?: string;
  candidate?: string;
  /** Whether setLocalDescription() had resolved when it fired. */
  afterResolve: boolean;
};

/**
 * A peer with one IPv4 UDP host socket, no built-in STUN server and
 * `iceGatheringCompletion: "standard"` (unless `config` says otherwise),
 * recording every `icecandidate` (`trickled`), `icecandidateerror`
 * (`errors`) and `onIceGatheringError` (`gatheringErrors`).
 * `markResolved()` flags the following records as fired after
 * setLocalDescription() resolved.
 */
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

/**
 * Act helper: apply a local offer (one audio transceiver unless the peer
 * already has one) and return how long setLocalDescription() took, in ms.
 */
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

/** Candidate types (`host`, `srflx`, `relay`) of the `a=candidate` lines of `sdp`. */
export function sdpCandidateTypes(sdp: string) {
  return sdp
    .split("\r\n")
    .filter((line) => line.startsWith("a=candidate:"))
    .map((line) => line.split(" ")[7]);
}

/** The `a=candidate` lines of `sdp`. */
export function sdpCandidateLines(sdp: string) {
  return sdp.split("\r\n").filter((line) => line.startsWith("a=candidate:"));
}

/** The media section of `sdp` whose `a=mid` is `mid`. */
export function sdpMediaSection(sdp: string, mid: string) {
  return (
    sdp
      .split("\r\nm=")
      .slice(1)
      .find((section) => section.split("\r\n").includes(`a=mid:${mid}`)) ?? ""
  );
}

/** Whether `sdp` carries `a=end-of-candidates`. */
export function hasEndOfCandidates(sdp: string) {
  return sdp.split("\r\n").includes("a=end-of-candidates");
}

/** The `a=ice-ufrag` values of `sdp`. */
export function sdpUfrags(sdp: string) {
  return sdp
    .split("\r\n")
    .filter((line) => line.startsWith("a=ice-ufrag:"))
    .map((line) => line.slice("a=ice-ufrag:".length));
}

/** Resolves when `pc.iceGatheringState` is "complete". */
export async function gatheringComplete(pc: RTCPeerConnection) {
  while (pc.iceGatheringState !== "complete") {
    await pc.iceGatheringStateChange.asPromise();
  }
}

/** Poll until `condition` holds (rejects after `timeout` ms). */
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

/** The first ICE transport of `pc`. */
export function iceTransportOf(pc: RTCPeerConnection) {
  return (
    pc as unknown as { secureManager: { iceTransports: RTCIceTransport[] } }
  ).secureManager.iceTransports[0]!;
}

/**
 * Hold the next gathering of `transport`'s ICE agent before it opens a
 * socket (so no host candidate is gathered) until the returned `release()`.
 * setLocalDescription() does not wait for it under `"standard"`.
 */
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

/**
 * Shared Arrange: deliver every candidate `from` trickles to `to`, as a
 * trickle signaling channel would (end-of-candidates is not needed to pair).
 */
export function trickleTo(from: RTCPeerConnection, to: RTCPeerConnection) {
  from.onIceCandidate.subscribe((candidate) => {
    if (!candidate || to.signalingState === "closed") return;
    to.addIceCandidate(candidate).catch(() => {
      // 相手が既に閉じた / 世代が置き換わった候補は無視する
    });
  });
}

/**
 * Shared Arrange: an offerer and an answerer (both {@link createTricklePeer})
 * that trickle to each other, and a held TURN server only `heldSide` uses.
 * `close()` closes the peers and the server.
 */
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

/**
 * Act helper: one offer/answer exchange of `pair` (a data channel on the
 * offerer), each description sent as soon as setLocalDescription()
 * resolved.
 */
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

/**
 * Shared Arrange: the new BUNDLE owner transports the next local
 * description of `pc` announces (`takePreparedCandidateTransports`) each
 * report a TURN server's error response (`errorCode`, 401 by default; a 701
 * is "not reached") and, unless `gatheringError` is false, a
 * `gathering-failed` gathering error just before they are announced: while
 * the description still holds their gathering events (pending only, not
 * trickling yet). `statesAtAnnounce` records `pc.iceGatheringState` then.
 */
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

/**
 * Shared Arrange: until `restore()`, the gathering of an ICE transport not
 * in `existing` that starts (a new BUNDLE owner) ends only after
 * `release()`: its host candidates come as usual, then its agent's
 * `gatherCandidates()` waits for the release before it returns.
 */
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

/**
 * Shared Arrange: `transport` gathers without any STUN / TURN server (its
 * gathering ends at its host candidates), whatever the configuration says.
 */
export function clearIceServersOf(transport: RTCIceTransport) {
  const connection = transport.connection as unknown as {
    stunServers: unknown[];
    turnServers: unknown[];
  };
  connection.stunServers = [];
  connection.turnServers = [];
}

/**
 * The non-trickle wait of the README's "Trickle ICE" section, as written
 * there: every BUNDLE tag and every m-line outside a BUNDLE group (not
 * rejected) carries a=end-of-candidates.
 */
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

/** Shared Act: the README's wait loop, bounded by `timeout` ms (rejects when it does not settle). */
export async function waitLikeReadme(pc: RTCPeerConnection, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!readmeGatheringEnded(pc.localDescription!.sdp)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("the README wait did not settle");
    await Promise.race([pc.onIceCandidate.asPromise(), delay(left)]);
  }
}
