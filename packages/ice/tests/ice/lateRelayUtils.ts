import { vi } from "vitest";
import { type Address, Event } from "../../../common/src";
import { Candidate, candidatePriority } from "../../src/candidate";
import type { Connection } from "../../src/ice";
import type { IceOptions } from "../../src/iceBase";
import type { Message } from "../../src/stun/message";
import { parseMessage } from "../../src/stun/message";
import { StunProtocol } from "../../src/stun/protocol";
import {
  StunOverTurnProtocol,
  type TurnProtocol,
} from "../../src/turn/protocol";
import type { Protocol } from "../../src/types/model";
import { createTestConnection, exchangeIceCredentials } from "../utils";

/**
 * Shared Arrange for the late UDP relay tests (turn-late-relay.test.ts and
 * tests/pbt/lateRelay): a relay-only agent and a peer behind a NAT, on an
 * in-memory network for fake timers (install them first).
 */

export type RelayTransport = "udp" | "tcp" | "tls";

/** How the candidate the agent is told for the peer relates to its address. */
export type PeerCandidateKind =
  | "host"
  | "srflx"
  /** Same IP, another port (symmetric NAT): the peer is learned as prflx. */
  | "otherPort";

export type LateRelayScene = {
  /** The role of the relay-only agent. */
  agentControlling: boolean;
  agent?: Partial<IceOptions>;
  peer?: Partial<IceOptions>;
  peerKind?: PeerCandidateKind;
  /** The NAT of the peer admits only an address and port the peer sent to. */
  peerFiltered?: boolean;
  /** One way delay between the agent and the TURN server, per transport. */
  legMs?: Record<"udp" | "tcp", number>;
};

type Internals = {
  protocols: Protocol[];
  ensureProtocol(protocol: Protocol): void;
  pairLocalProtocol(protocol: Protocol): void;
  localCandidatesStart: boolean;
};

const PEER_PRIVATE: Address = ["10.0.0.2", 5000];
export const PEER_PUBLIC: Address = ["198.51.100.2", 6000];
const RELAY_HOST = "203.0.113.1";
/** One way delay between the TURN server and the peer. */
const PATH_MS = 5;

/** As `RELAY_PREFERENCES` of candidateGatherer.ts. */
const LOCAL_PREFERENCE = { udp: 65535, tcp: 32767, tls: 16383 };

/** The real timer, also while fake timers are installed. */
const realSetImmediate = setImmediate;

export function createLateRelayNetwork({
  agentControlling,
  agent: agentOptions = {},
  peer: peerOptions = {},
  peerKind = "srflx",
  peerFiltered = false,
  legMs = { udp: 10, tcp: 10 },
}: LateRelayScene) {
  const create = (controlling: boolean, options: Partial<IceOptions>) => {
    const connection = createTestConnection(controlling, {
      useIpv6: false,
      stunServer: undefined,
      ...options,
    });
    const internals = connection as unknown as Internals;
    internals.localCandidatesStart = true;
    return { connection, internals };
  };
  const agent = create(agentControlling, { forceTurn: true, ...agentOptions });
  const peer = create(!agentControlling, peerOptions);
  exchangeIceCredentials(agent.connection, peer.connection);

  /** Relays by port: what the TURN server does with a datagram of the peer. */
  const relays = new Map<number, (data: Buffer) => void>();
  /** `ip:port` the peer sent to. */
  const peerOpened = new Set<string>();
  /** Requests the agent sent through a relay. */
  const agentChecks: {
    at: number;
    over: RelayTransport;
    to: Address;
    message: Message;
  }[] = [];

  const peerProtocol = new StunProtocol();
  peerProtocol.localCandidate = new Candidate(
    "peer",
    1,
    "udp",
    candidatePriority("host"),
    PEER_PRIVATE[0],
    PEER_PRIVATE[1],
    "host",
  );
  peerProtocol.transport = {
    type: "udp",
    closed: false,
    addressFamily: 4,
    onData: () => {},
    onError: new Event<[Error]>(),
    address: {
      address: PEER_PRIVATE[0],
      port: PEER_PRIVATE[1],
      family: "IPv4",
    },
    send: async (data: Buffer, [host, port]: Address) => {
      peerOpened.add(`${host}:${port}`);
      const bytes = Buffer.from(data);
      setTimeout(() => {
        if (host === RELAY_HOST) relays.get(port)?.(bytes);
      }, PATH_MS);
    },
    close: async () => {},
  } as unknown as StunProtocol["transport"];
  peer.internals.protocols.push(peerProtocol);
  peer.internals.ensureProtocol(peerProtocol);
  peer.connection.localCandidatesEnd = true;

  const toPeer = (data: Buffer, relayPort: number, [host, port]: Address) => {
    setTimeout(() => {
      const from: Address = [RELAY_HOST, relayPort];
      if (host !== PEER_PUBLIC[0] || port !== PEER_PUBLIC[1]) return;
      if (peerFiltered && !peerOpened.has(from.join(":"))) return;
      (
        peerProtocol as unknown as {
          datagramReceived(data: Buffer, addr: Address): void;
        }
      ).datagramReceived(data, from);
    }, PATH_MS);
  };

  let relayPort = 40_000;
  /**
   * An allocation over `transport` completed: the agent pairs its relay as
   * `CandidateGatherer.addRelayProtocol` does. The TURN server drops what
   * comes from an IP address without a permission, and the agent installs one
   * (a round trip) before the first datagram it sends to that address.
   */
  const allocate = (transport: RelayTransport) => {
    const port = relayPort++;
    const leg = legMs[transport === "udp" ? "udp" : "tcp"];
    const permissions = new Set<string>();
    const installing = new Map<string, Promise<void>>();
    const onData = new Event<[Buffer, Address]>();
    const permit = (ip: string) => {
      let ready = installing.get(ip);
      if (!ready) {
        ready = new Promise<void>((resolve) => {
          setTimeout(() => permissions.add(ip), leg);
          setTimeout(resolve, 2 * leg);
        });
        installing.set(ip, ready);
      }
      return ready;
    };
    const turn = {
      transport: { type: transport },
      transactions: {},
      onData,
      onAllocationLost: new Event<[Error]>(),
      assertUsable: () => {},
      sendData: async (data: Buffer, addr: Address) => {
        const bytes = Buffer.from(data);
        const message = parseMessage(bytes);
        if (message?.messageClass === 0) {
          agentChecks.push({
            at: Date.now(),
            over: transport,
            to: addr,
            message,
          });
        }
        await permit(addr[0]);
        setTimeout(() => toPeer(bytes, port, addr), leg);
      },
      close: async () => {},
    };
    relays.set(port, (data) => {
      if (!permissions.has(PEER_PUBLIC[0])) return;
      setTimeout(() => onData.execute(data, PEER_PUBLIC), leg);
    });
    const protocol = new StunOverTurnProtocol(turn as unknown as TurnProtocol);
    protocol.localCandidate = new Candidate(
      `relay-${transport}`,
      1,
      "udp",
      candidatePriority("relay", LOCAL_PREFERENCE[transport]),
      RELAY_HOST,
      port,
      "relay",
      "0.0.0.0",
      9,
    );
    agent.internals.ensureProtocol(protocol);
    agent.internals.protocols.push(protocol);
    agent.internals.pairLocalProtocol(protocol);
    return protocol;
  };

  const tellAgent = (
    type: "host" | "srflx",
    [host, port]: Address,
    localPreference = 65535,
  ) =>
    agent.connection.addRemoteCandidate(
      new Candidate(
        `${type}-${host}`,
        1,
        "udp",
        candidatePriority(type, localPreference),
        host,
        port,
        type,
      ),
    );

  const overUdp = () =>
    (agent.connection.nominated?.protocol as StunOverTurnProtocol | undefined)
      ?.turn.transport.type === "udp";

  const received = { agent: [] as string[], peer: [] as string[] };
  agent.connection.onData.subscribe((data) =>
    received.agent.push(data.toString()),
  );
  peer.connection.onData.subscribe((data) =>
    received.peer.push(data.toString()),
  );

  /** Advance in small steps, letting the real event loop run. */
  const advance = async (ms: number, until: () => boolean = () => false) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !until()) {
      await vi.advanceTimersByTimeAsync(Math.min(5, end - Date.now()));
      await new Promise<void>((resolve) => realSetImmediate(resolve));
    }
    return until();
  };

  return {
    agent: agent.connection,
    peer: peer.connection,
    agentChecks,
    allocate,
    advance,
    received,
    /** Tell the peer the relay of `protocol`. */
    tellPeer: (protocol: StunOverTurnProtocol) =>
      peer.connection.addRemoteCandidate(
        Candidate.fromSdp(protocol.localCandidate.toSdp()),
      ),
    /** Tell the agent the peer's reachable candidate. */
    tellAgentPeer: () =>
      tellAgent(
        peerKind === "host" ? "host" : "srflx",
        peerKind === "otherPort"
          ? [PEER_PUBLIC[0], PEER_PUBLIC[1] + 1]
          : PEER_PUBLIC,
        // 到達できない候補より下に並べる
        peerKind === "host" ? 100 : undefined,
      ),
    /** Tell the agent the `index`-th candidate nothing answers from. */
    tellAgentUnreachable: (
      index: number,
      type: "host" | "srflx" = "host",
      localPreference = 65_000 - index,
    ) =>
      tellAgent(type, [`10.9.0.${index + 1}`, 7000 + index], localPreference),
    /** Start both agents; the outcomes are read from their state. */
    connect: () => {
      for (const { connection } of [agent, peer]) {
        connection.connect().catch(() => {});
      }
    },
    bothSelected: () =>
      !!agent.connection.nominated && !!peer.connection.nominated,
    /** Both agents use the path through the UDP relay. */
    bothOverUdp: () =>
      overUdp() &&
      peer.connection.nominated?.remoteAddr[1] ===
        agent.connection.nominated?.localCandidate.port,
    /** Both agents use one path, whichever relay it is. */
    samePath: () =>
      !!agent.connection.nominated &&
      peer.connection.nominated?.remoteAddr[1] ===
        agent.connection.nominated.localCandidate.port,
    /** Send one datagram each way; whether both arrived. */
    exchange: async (text: string) => {
      await Promise.all([
        agent.connection.send(Buffer.from(text)),
        peer.connection.send(Buffer.from(text)),
      ]);
      return advance(
        1_000,
        () => received.agent.includes(text) && received.peer.includes(text),
      );
    },
    close: () =>
      Promise.allSettled([agent.connection.close(), peer.connection.close()]),
  };
}
export type LateRelayNetwork = ReturnType<typeof createLateRelayNetwork>;

/** The selected pairs, for the message of a failed expectation. */
export const describeSelection = (h: LateRelayNetwork) =>
  [h.agent, h.peer]
    .map((connection: Connection) => {
      const pair = connection.nominated;
      return pair
        ? `${pair.localCandidate.port}->${pair.remoteAddr.join(":")}`
        : "none";
    })
    .join(" / ");
