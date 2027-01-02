import * as dgram from "node:dgram";
import * as dns from "node:dns";
import * as net from "node:net";
import type * as os from "node:os";
import * as tls from "node:tls";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { deepStrictEqual } from "assert";
import { EventEmitter } from "events";
import { readFileSync } from "fs";
import type mdns from "multicast-dns";
import {
  type Address,
  Event,
  type Transport,
  UdpTransport,
} from "../../common/src";
import {
  makeLongTermKey,
  NodeStunServer,
  NodeTurnServer,
  PasswordAlgorithm,
} from "../../ice-server/src";
import { seededRandom } from "../../pbt/src";
import { Candidate } from "../src/candidate";
import { MdnsLookup } from "../src/dns/lookup";
import {
  TransactionCancelled,
  TransactionFailed,
  TransactionTimeout,
} from "../src/exceptions";
import { Connection } from "../src/ice";
import {
  CandidatePair,
  CandidatePairState,
  type IceOptions,
  normalizeIceServerOptions,
} from "../src/iceBase";
import {
  connectionDatagramEvent,
  type IceDatagramContext,
} from "../src/internal/datagram";
import type { ProvisionalChecklist } from "../src/provisional";
import type { AttributeKey } from "../src/stun/attributes";
import {
  classes,
  type MessageIntegrityAlgorithm,
  type MessageIntegrityMode,
  methods,
} from "../src/stun/const";
import { Message, parseMessage } from "../src/stun/message";
import { StunProtocol } from "../src/stun/protocol";
import { splitTurnTcpFrames } from "../src/turn/frame";
import {
  createTurnClient,
  makeIntegrityKey,
  StunOverTurnProtocol,
  TurnProtocol,
} from "../src/turn/protocol";
import type { Protocol, TransactionRequestOptions } from "../src/types/model";
import { getHostAddresses } from "../src/utils";

export const TURN_TEST_USERNAME = "turn-user";
export const TURN_TEST_PASSWORD = "turn-password";

/** Arrange helper: accepts TCP but never completes a TLS handshake. */
export async function createHangingTlsServer() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;

  return {
    address: [address.address, address.port] as [string, number],
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

export type ConsentOutcome = "success" | "timeout";

export type ConsentHarness = {
  connection: Connection;
  nominated: CandidatePair;
  protocol: ConsentMockProtocol;
  request: ConsentMockProtocol["request"];
  requestTimes: number[];
  sentMessages: Message[];
};
/** Shared Arrange helper: host candidate for consent harnesses. */
export function createConsentCandidate(
  host: string,
  port: number,
  ufrag?: string,
  transport = "udp",
): Candidate {
  return new Candidate(
    "foundation",
    1,
    transport,
    2_130_706_431,
    host,
    port,
    "host",
    undefined,
    undefined,
    transport === "tcp" ? "active" : undefined,
    0,
    ufrag,
  );
}

/**
 * Mock Protocol used by consent freshness tests.
 * Counts request() and sendStun() so UDP / TCP / TURN paths can share Arrange.
 */
export class ConsentMockProtocol implements Protocol {
  type: string;
  localCandidate: Candidate;
  onRequestReceived = new Event<[Message, any, Buffer]>();
  onDataReceived = new Event<[Buffer, Address]>();
  sentMessages: Message[] = [];
  sendStunCount = 0;
  requestTimes: number[] = [];
  /** Transaction options of each request(), normalized to the object form. */
  requestOptions: TransactionRequestOptions[] = [];
  readonly request: Protocol["request"];

  constructor(
    options: {
      type?: string;
      localCandidate?: Candidate;
      outcomes?: ConsentOutcome[];
      responseDelayMilliseconds?: number;
      /** When set, request() delegates to a real-style single-shot sendStun path. */
      useSendStunPath?: boolean;
    } = {},
  ) {
    this.type = options.type ?? "udp";
    this.localCandidate =
      options.localCandidate ??
      createConsentCandidate("192.0.2.1", 4000, "local");
    const outcomes = options.outcomes ?? [];
    const responseDelayMilliseconds = options.responseDelayMilliseconds ?? 0;

    this.request = (async (
      message: Message,
      _addr,
      _integrityKey?,
      retransmissionsOrOptions?: number | TransactionRequestOptions,
      onRequestSent?: (attempt: number) => void,
    ) => {
      this.requestTimes.push(Date.now());
      this.sentMessages.push(message);
      this.requestOptions.push(
        typeof retransmissionsOrOptions === "object" &&
          retransmissionsOrOptions !== null
          ? retransmissionsOrOptions
          : { retransmissions: retransmissionsOrOptions, onRequestSent },
      );

      const retransmissions =
        typeof retransmissionsOrOptions === "object" &&
        retransmissionsOrOptions !== null
          ? (retransmissionsOrOptions.retransmissions ?? 0)
          : (retransmissionsOrOptions ?? 0);
      const responseTimeout =
        typeof retransmissionsOrOptions === "object" &&
        retransmissionsOrOptions !== null
          ? (retransmissionsOrOptions.responseTimeout ?? 50)
          : 50;
      const signal =
        typeof retransmissionsOrOptions === "object" &&
        retransmissionsOrOptions !== null
          ? retransmissionsOrOptions.signal
          : undefined;
      const sentCb =
        typeof retransmissionsOrOptions === "object" &&
        retransmissionsOrOptions !== null
          ? retransmissionsOrOptions.onRequestSent
          : onRequestSent;

      // One initial send + retransmissions (consent uses 0).
      const maxSends = 1 + retransmissions;
      for (let attempt = 0; attempt < maxSends; attempt++) {
        sentCb?.(attempt);
        this.sendStunCount++;
        if (attempt < maxSends - 1) {
          await delay(responseTimeout * 2 ** attempt, signal);
        }
      }

      if (responseDelayMilliseconds > 0) {
        await delay(responseDelayMilliseconds, signal);
      }

      const outcome = outcomes.shift() ?? "success";
      if (outcome === "timeout") {
        throw new Error("simulated STUN timeout");
      }
      return [
        new Message(methods.BINDING, classes.RESPONSE),
        ["192.0.2.2", 5000] as const,
      ];
    }) as Protocol["request"];
  }

  async sendStun(message: Message) {
    this.sendStunCount++;
    this.sentMessages.push(message);
  }
  async sendData() {}
  async connectionMade() {}
  async close() {}
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Arrange: Connection with a nominated pair and scripted consent outcomes.
 * Starts the consent checks (`consent.start()`) so tests only advance timers.
 */
export function createConsentHarness(
  outcomes: ConsentOutcome[],
  options: {
    iceControlling?: boolean;
    remoteIsLite?: boolean;
    responseDelayMilliseconds?: number;
    protocolType?: string;
    transport?: string;
    /** Options of the agent (e.g. `nomination`, `renomination`). */
    iceOptions?: Partial<IceOptions>;
    /** The peer advertised renomination. */
    remoteRenomination?: boolean;
  } = {},
): ConsentHarness {
  const iceControlling = options.iceControlling ?? true;
  const protocol = new ConsentMockProtocol({
    type: options.protocolType ?? "udp",
    localCandidate: createConsentCandidate(
      "192.0.2.1",
      4000,
      "local",
      options.transport ?? "udp",
    ),
    outcomes: [...outcomes],
    responseDelayMilliseconds: options.responseDelayMilliseconds,
  });
  const remoteCandidate = createConsentCandidate(
    "192.0.2.2",
    5000,
    "remote",
    options.transport ?? "udp",
  );
  const nominated = new CandidatePair(
    protocol,
    remoteCandidate,
    iceControlling,
  );
  nominated.nominated = true;
  nominated.updateState(CandidatePairState.SUCCEEDED);

  const connection = new Connection(iceControlling, options.iceOptions);
  connection.remoteUsername = "remote";
  connection.remotePassword = "remote-password";
  connection.remoteIsLite = options.remoteIsLite ?? true;
  connection.remoteRenomination = options.remoteRenomination ?? false;
  connection.nominated = nominated;
  connection.state = "connected";
  // Private method is reachable at runtime for consent lifecycle tests.
  (connection as any).consent.start();

  return {
    connection,
    nominated,
    protocol,
    request: protocol.request,
    requestTimes: protocol.requestTimes,
    sentMessages: protocol.sentMessages,
  };
}

/** How the scripted peer of {@link createConsentNetworkHarness} answers one consent request. */
export type ConsentPeerReply = {
  /** Round trip (ms) from the request's send to the response's arrival. */
  delay: number;
  /** The request or its response is lost: nothing arrives. */
  drop?: boolean;
  /** Source address of the response (default: the remote candidate). */
  from?: Address;
  /** MESSAGE-INTEGRITY key (default: the remote password); null: unsigned. */
  key?: string | null;
  /** Answer with another transaction ID than the request's (an unknown txid). */
  unknownTransactionId?: boolean;
};

/** A consent request the scripted peer saw. */
export type ConsentPeerRequest = {
  /** 0-based index of the request on the wire. */
  index: number;
  sentAt: number;
  transactionIdHex: string;
};

/** The peer's script: replies to a request (one entry per response it sends). */
export type ConsentPeerScript = (
  request: ConsentPeerRequest,
) => ConsentPeerReply | ConsentPeerReply[] | undefined;

/** Outcome of a response the scripted peer delivered to the agent. */
export type ConsentDelivery = {
  transactionIdHex: string;
  requestIndex: number;
  at: number;
  /** Its transaction was still registered in the protocol when it arrived. */
  registered: boolean;
  /** `responsesReceived` of the pair grew: consent took the response. */
  accepted: boolean;
};

export type ConsentNetworkHarness = {
  connection: Connection;
  nominated: CandidatePair;
  protocol: StunProtocol;
  remoteAddr: Address;
  /** Consent requests on the wire, in order. */
  requests: ConsentPeerRequest[];
  /** Every response delivered to the agent, in order. */
  deliveries: ConsentDelivery[];
  /** Application data that reached the transport. */
  dataSent: Buffer[];
  /** Replace the peer's script (an RTT step, a loss burst). */
  setScript: (script: ConsentPeerScript) => void;
  /** Transactions the protocol still has open. */
  openTransactions: () => number;
  /** Unhandled promise rejections since the harness was built. */
  unhandledRejections: unknown[];
  /** Time (ms) since the harness was built (the clock of every recorded time). */
  elapsed: () => number;
  /** When the agent moved to `failed` (undefined: it did not). */
  failedAt: () => number | undefined;
  dispose: () => Promise<void>;
};

/**
 * Arrange: a Connection whose selected pair uses a real `StunProtocol` (and
 * so real `Transaction`s), its UDP transport replaced by a scripted network.
 * Every consent request on the wire goes to a peer that answers it as
 * `script` says (round trip, loss, source address, MESSAGE-INTEGRITY key,
 * unknown txid), with a BINDING success response signed with the remote
 * password and fingerprinted, delivered through `datagramReceived`, so a
 * response that comes after its transaction ended is dropped as on a real
 * socket. Use with fake timers and a fixed `Math.random`; starts consent
 * (`consent.start()`) as the selection does.
 */
export function createConsentNetworkHarness(
  script: ConsentPeerScript,
  options: {
    /** RTT (s) the pair measured before its selection (undefined: unknown). */
    initialRtt?: number;
    remoteIsLite?: boolean;
    iceControlling?: boolean;
    iceOptions?: Partial<IceOptions>;
  } = {},
): ConsentNetworkHarness {
  const remoteAddr: Address = ["192.0.2.2", 5000];
  const remotePassword = "remote-password";
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const protocol = new StunProtocol();
  protocol.localCandidate = createConsentCandidate("192.0.2.1", 4000, "local");
  const requests: ConsentPeerRequest[] = [];
  const deliveries: ConsentDelivery[] = [];
  const dataSent: Buffer[] = [];
  let current = script;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const nominated = new CandidatePair(
    protocol,
    createConsentCandidate(remoteAddr[0], remoteAddr[1], "remote"),
    options.iceControlling ?? true,
  );
  // A nominated pair is a valid pair (RFC 8445 §8.1.1): its check succeeded.
  nominated.updateState(CandidatePairState.SUCCEEDED);
  nominated.nominated = true;
  nominated.rtt = options.initialRtt;

  const deliver = (request: ConsentPeerRequest, reply: ConsentPeerReply) => {
    const transactionId = reply.unknownTransactionId
      ? Buffer.alloc(12, 0xab)
      : Buffer.from(request.transactionIdHex, "hex");
    const response = new Message(
      methods.BINDING,
      classes.RESPONSE,
      transactionId,
    );
    response.setAttribute("XOR-MAPPED-ADDRESS", ["192.0.2.1", 4000]);
    const key = reply.key === undefined ? remotePassword : reply.key;
    if (key !== null) {
      response.addMessageIntegrity(Buffer.from(key, "utf8"));
    }
    response.addFingerprint();
    const registered = response.transactionIdHex in protocol.transactions;
    const before = nominated.responsesReceived;
    (protocol as any).datagramReceived(
      response.bytes,
      reply.from ?? remoteAddr,
    );
    const delivery: ConsentDelivery = {
      transactionIdHex: response.transactionIdHex,
      requestIndex: request.index,
      at: elapsed(),
      registered,
      accepted: false,
    };
    deliveries.push(delivery);
    // The consent callback runs after the transaction's promise settles.
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => Promise.resolve())
      .then(() => {
        delivery.accepted = nominated.responsesReceived > before;
      });
  };

  (protocol as any).transport = {
    closed: false,
    socketType: "udp4",
    type: "udp",
    addressFamily: 4,
    address: { address: "192.0.2.1", port: 4000 },
    close: async () => {},
    send: async (data: Buffer) => {
      const message = parseMessage(data);
      if (!message) {
        dataSent.push(Buffer.from(data));
        return;
      }
      if (
        message.messageClass !== classes.REQUEST ||
        message.messageMethod !== methods.BINDING
      ) {
        return;
      }
      const request: ConsentPeerRequest = {
        index: requests.length,
        sentAt: elapsed(),
        transactionIdHex: message.transactionIdHex,
      };
      requests.push(request);
      const result = current(request);
      const replies = result === undefined ? [] : [result].flat();
      for (const reply of replies) {
        if (reply.drop) continue;
        const timer = setTimeout(() => {
          timers.delete(timer);
          deliver(request, reply);
        }, reply.delay);
        timers.add(timer);
      }
    },
  };

  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const connection = new Connection(
    options.iceControlling ?? true,
    options.iceOptions,
  );
  connection.remoteUsername = "remote";
  connection.remotePassword = remotePassword;
  connection.remoteIsLite = options.remoteIsLite ?? true;
  connection.nominated = nominated;
  connection.state = "connected";
  let failedAt: number | undefined;
  connection.stateChanged.subscribe((state) => {
    if (state === "failed" && failedAt === undefined) failedAt = elapsed();
  });
  // Private method is reachable at runtime for consent lifecycle tests.
  (connection as any).consent.start();

  return {
    connection,
    nominated,
    protocol,
    remoteAddr,
    requests,
    deliveries,
    dataSent,
    setScript: (next) => {
      current = next;
    },
    openTransactions: () => Object.keys(protocol.transactions).length,
    unhandledRejections,
    elapsed,
    failedAt: () => failedAt,
    dispose: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await connection.close();
      await protocol.close();
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

/**
 * A {@link ConsentPeerScript} answering every request after `rtt` ms, losing
 * `loss` of the round trips by a seeded stream (`seededRandom`), so a loss
 * pattern replays exactly.
 */
export function lossyConsentPeer(
  rtt: number | ((request: ConsentPeerRequest) => number),
  loss = 0,
  seed = 1,
): ConsentPeerScript {
  const random = seededRandom(seed);
  return (request) => ({
    delay: typeof rtt === "number" ? rtt : rtt(request),
    drop: loss > 0 && random.chance(loss),
  });
}

export function readMessage(name: string) {
  let data!: Buffer;

  try {
    data = readFileSync("./tests/data/" + name);
  } catch (error) {
    data = readFileSync("./packages/ice/tests/data/" + name);
  }

  return data;
}

function readTlsAsset(name: string) {
  try {
    return readFileSync("./packages/dtls/assets/" + name);
  } catch (error) {
    return readFileSync("./../dtls/assets/" + name);
  }
}

export function getLocalTurnServerTlsOptions() {
  return {
    cert: readTlsAsset("cert.pem"),
    key: readTlsAsset("key.pem"),
  };
}

export function getLocalTurnClientTlsOptions() {
  return {
    rejectUnauthorized: false,
  };
}

export async function inviteAccept(a: Connection, b: Connection) {
  // # invite
  await a.gatherCandidates();
  b.remoteCandidates = a.localCandidates;
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;

  // # accept
  await b.gatherCandidates();
  a.remoteCandidates = b.localCandidates;
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
}

export function assertCandidateTypes(conn: Connection, expected: string[]) {
  const types = conn.localCandidates.map((v) => v.type);
  deepStrictEqual(new Set(types), new Set(expected));
}

export function createTestConnection(
  iceControlling: boolean,
  options: Partial<IceOptions> = {},
) {
  const connection = new Connection(iceControlling, options);
  // Tests query only the STUN servers they configure, never the built-in
  // public default.
  connection.stunServers = normalizeIceServerOptions(options).stunServers;
  return connection;
}

/**
 * Shared Arrange: an agent with UDP host sockets bound to `interfaceAddresses`
 * and no STUN server (only host candidates are gathered).
 */
export function createInterfaceBoundConnection(
  iceControlling: boolean,
  interfaceAddresses: IceOptions["interfaceAddresses"],
  options: Partial<IceOptions> = {},
) {
  return createTestConnection(iceControlling, {
    interfaceAddresses,
    ...options,
  });
}

/** UDP host candidates of `connection` with the address their socket is bound to. */
export function udpHostCandidatesWithBinding(connection: Connection) {
  return (connection as unknown as { protocols: Protocol[] }).protocols
    .filter(
      (protocol): protocol is StunProtocol =>
        protocol instanceof StunProtocol &&
        protocol.localCandidate?.type === "host" &&
        protocol.localCandidate.transport === "udp",
    )
    .map((protocol) => ({
      candidate: [protocol.localCandidate!.host, protocol.localCandidate!.port],
      bound: protocol.getExtraInfo(),
      localIp: protocol.localIp,
    }));
}

export async function createLocalStunServer(host: string) {
  const server = new NodeStunServer({
    host,
    port: 0,
    software: "werift-ice-server/test",
  });
  await server.listen();
  return server;
}

/**
 * Shared Arrange: a local TURN server. `credentials` replaces the default
 * test user; `authenticatedUsernames` records the username of every request
 * the server authenticated, in order, except the Refresh with LIFETIME 0
 * that deletes a closed client's allocation: that one keeps the credential
 * of the allocation and goes to `deletionUsernames`.
 */
export async function createLocalTurnServer(
  host: string,
  options: {
    tls?: boolean;
    credentials?: Record<string, string>;
    /** Seconds a NONCE stays valid; the server default otherwise. */
    nonceLifetime?: number;
    /** Clock of the server in milliseconds, to expire nonces without waiting. */
    now?: () => number;
    passwordAlgorithms?: PasswordAlgorithm[];
  } = {},
) {
  const credentials = options.credentials ?? {
    [TURN_TEST_USERNAME]: TURN_TEST_PASSWORD,
  };
  const authenticatedUsernames: string[] = [];
  const deletionUsernames: string[] = [];
  const server = new NodeTurnServer({
    host,
    port: 0,
    relayAddress: host,
    relayBindAddress: host,
    getPassword: (username) => {
      const password = credentials[username];
      if (password !== undefined) authenticatedUsernames.push(username);
      return password;
    },
    realm: "werift.local",
    software: "werift-ice-server/test",
    tls: options.tls ? getLocalTurnServerTlsOptions() : undefined,
    nonceLifetime: options.nonceLifetime,
    now: options.now,
    passwordAlgorithms: options.passwordAlgorithms,
  });
  await server.listen();
  const protocol = server.protocol as unknown as {
    handleRefreshRequest: (
      input: unknown,
      message: Message,
      now: number,
    ) => unknown;
  };
  const handleRefreshRequest = protocol.handleRefreshRequest.bind(protocol);
  protocol.handleRefreshRequest = (input, message, now) => {
    const before = authenticatedUsernames.length;
    const actions = handleRefreshRequest(input, message, now);
    if (message.getAttributeValue("LIFETIME") === 0) {
      deletionUsernames.push(...authenticatedUsernames.splice(before));
    }
    return actions;
  };
  return Object.assign(server, { authenticatedUsernames, deletionUsernames });
}

/**
 * Shared Arrange helper: two loopback Connections with a nominated pair.
 * Sockets are bound to 127.0.0.1 so the datagram source always matches the
 * candidate address (wildcard sockets on multi-homed hosts may not).
 * `options` / `optionsB` apply to `a` and `b`; `optionsB` defaults to `options`.
 */
export async function createConnectedPair(
  options: Partial<IceOptions> = {},
  optionsB: Partial<IceOptions> = options,
) {
  const { a, b, connecting } = await startConnectingPair(options, optionsB);
  await connecting;
  return { a, b };
}

export async function startConnectingPair(
  options: Partial<IceOptions> = {},
  optionsB: Partial<IceOptions> = options,
  { endOfCandidates = true }: { endOfCandidates?: boolean } = {},
) {
  const loopbackOptions: Partial<IceOptions> = {
    useIpv6: false,
    interfaceAddresses: { udp4: "127.0.0.1" },
    additionalHostAddresses: ["127.0.0.1"],
    filterCandidatePair: (pair) => pair.remoteCandidate.host === "127.0.0.1",
  };
  const a = createTestConnection(true, { ...loopbackOptions, ...options });
  const b = createTestConnection(false, { ...loopbackOptions, ...optionsB });
  if (endOfCandidates) {
    await inviteAccept(a, b);
  } else {
    await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      to.remoteUsername = from.localUsername;
      to.remotePassword = from.localPassword;
      for (const candidate of from.localCandidates) {
        await to.addRemoteCandidate(candidate);
      }
    }
  }
  const connecting = Promise.all([a.connect(), b.connect()]);
  connecting.catch(() => undefined);
  return { a, b, connecting };
}

/** Arrange: collect internal datagram contexts delivered by a Connection. */
export function collectDatagrams(connection: Connection) {
  const received: IceDatagramContext[] = [];
  connectionDatagramEvent(connection).subscribe((ctx) => {
    received.push(ctx);
  });
  return received;
}

/**
 * Shared Arrange: a full controlling agent `a` connected to an ICE-lite agent
 * `b` (which sends no checks of its own, so `a` selects a pair only from the
 * candidates it was given).
 */
export async function createConnectedLitePair() {
  const a = createTestConnection(true);
  const b = createTestConnection(false, { iceLite: true });
  await inviteAccept(a, b);
  a.remoteIsLite = true;
  await Promise.all([a.connect(), b.connect()]);
  return { a, b };
}

/**
 * Arrange: stage a new local generation on both sides and feed
 * each side the other's staged credentials and candidates, as a pranswer
 * carrying an ICE restart would.
 */
export async function stageProvisionalGeneration(
  a: Connection,
  b: Connection,
  {
    gatherOptionsA,
  }: {
    /** The options `a`'s staged generation gathers with. */
    gatherOptionsA?: Partial<IceOptions>;
  } = {},
) {
  const credentials = {
    a: { usernameFragment: "provA", password: "provisional-password-a-000" },
    b: { usernameFragment: "provB", password: "provisional-password-b-000" },
  };
  a.stageLocalCredentials(
    credentials.a.usernameFragment,
    credentials.a.password,
    gatherOptionsA,
  );
  b.stageLocalCredentials(
    credentials.b.usernameFragment,
    credentials.b.password,
  );
  a.setProvisionalRemoteParams(credentials.b);
  b.setProvisionalRemoteParams(credentials.a);
  for (const [local, remote] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const candidate of remote.localCandidates) {
      await local.addProvisionalRemoteCandidate(
        Candidate.fromSdp(candidate.toSdp()),
      );
    }
    await local.addProvisionalRemoteCandidate(undefined);
  }
  return credentials;
}

/** Wait until the provisional generation of `connection` has a nominated pair. */
export async function waitProvisionalNominated(
  connection: Connection,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!connection.provisionalNominated) {
    if (Date.now() > deadline)
      throw new Error("provisional generation was not nominated");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return connection.provisionalNominated;
}

/** Data sent on the selected pair from `from` arrives at `to`. */
export async function expectDataFlows(
  from: Connection,
  to: Connection,
  text: string,
) {
  const received = to.onData.watch((data) => data.toString() === text, 2000);
  await from.send(Buffer.from(text));
  await received;
}

/**
 * Shared Arrange: `connection` keeps sending application data every
 * `everyMs` (as media does); returns the function that stops it. A send
 * that fails (no selected pair for a moment) is ignored.
 */
export function keepSending(connection: Connection, everyMs = 50) {
  const timer = setInterval(() => {
    connection.send(Buffer.from("media")).catch(() => {});
  }, everyMs);
  return () => clearInterval(timer);
}

/** Arrange: controlling Connection with one TCP mock protocol and no pairs yet. */
export function createTcpCheckHarness() {
  const protocol = new ConsentMockProtocol({
    type: "tcp",
    localCandidate: createConsentCandidate("192.0.2.1", 9, "local", "tcp"),
  });
  const connection = new Connection(true);
  connection.remoteUsername = "remote";
  connection.remotePassword = "remote-password";
  const remoteAddr: Address = ["192.0.2.2", 5000];
  return { connection, protocol, remoteAddr };
}

/** Arrange: TCP pair (local active -> remote passive) added to the check list. */
export function addTcpPair(harness: ReturnType<typeof createTcpCheckHarness>) {
  const remoteCandidate = createConsentCandidate(
    harness.remoteAddr[0],
    harness.remoteAddr[1],
    "remote",
    "tcp",
  );
  remoteCandidate.tcptype = "passive";
  const pair = new CandidatePair(
    harness.protocol,
    remoteCandidate,
    harness.connection.iceControlling,
  );
  pair.updateState(CandidatePairState.WAITING);
  harness.connection.checkList.push(pair);
  return pair;
}

/** Arrange: incoming ICE connectivity check sent by the controlled peer. */
export function createIncomingCheck(
  connection: Connection,
  options: { useCandidate?: boolean; nomination?: number } = {},
) {
  const request = new Message(methods.BINDING, classes.REQUEST);
  request
    .setAttribute(
      "USERNAME",
      `${connection.localUsername}:${connection.remoteUsername}`,
    )
    .setAttribute("PRIORITY", 1_000)
    .setAttribute("ICE-CONTROLLED", 1n);
  if (options.useCandidate) request.setAttribute("USE-CANDIDATE", null);
  if (options.nomination !== undefined) {
    request.setAttribute("NOMINATION", options.nomination);
  }
  return request;
}

/** Arrange: two agents (a = controlling) gathering TCP host candidates only. */
export function createTcpOnlyConnections(extra: Partial<IceOptions> = {}) {
  const options: Partial<IceOptions> = {
    useTcp: true,
    useIpv6: false,
    stunServer: undefined,
    ...extra,
  };
  return {
    a: createTestConnection(true, options),
    b: createTestConnection(false, options),
  };
}

/**
 * Arrange: offer/answer exchange that only exposes TCP candidates.
 * `offered` narrows what b learns of a's candidates (a browser that
 * advertises only active TCP candidates, or none).
 */
export async function exchangeTcpOnlyCandidates(
  a: Connection,
  b: Connection,
  offered: (candidate: Candidate) => boolean = () => true,
) {
  await a.gatherCandidates();
  b.remoteCandidates = a.localCandidates.filter(
    (candidate) => candidate.transport === "tcp" && offered(candidate),
  );
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;
  await b.gatherCandidates();
  a.remoteCandidates = b.localCandidates.filter(
    (candidate) => candidate.transport === "tcp",
  );
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
}

/** Arrange: TCP-only agents that completed ICE with each other. */
export async function connectTcpOnly(extra: Partial<IceOptions> = {}) {
  const { a, b } = createTcpOnlyConnections(extra);
  await exchangeTcpOnlyCandidates(a, b);
  await Promise.all([a.connect(), b.connect()]);
  return { a, b };
}

/** Socket of the TCP connection behind `connection.nominated`. */
export function getSelectedTcpSocket(connection: Connection) {
  const pair = connection.nominated;
  if (!pair) return;
  const sockets: Map<string, { socket: net.Socket }> | undefined = (
    pair.protocol as any
  ).sockets;
  return sockets?.get(`${pair.remoteAddr[0]}:${pair.remoteAddr[1]}`)?.socket;
}

/** Arrange: plain TCP server that records accepted sockets. */
export async function createRecordingTcpServer(host = "127.0.0.1") {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address() as net.AddressInfo;
  return {
    address: [host, address.port] as Address,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Arrange: a loopback TCP port with nothing listening on it. */
export async function getClosedTcpPort(host = "127.0.0.1") {
  const server = await createRecordingTcpServer(host);
  await server.close();
  return server.address;
}

/**
 * Arrange: replace the mDNS lookup of `connection` with one the test
 * resolves, so a `.local` candidate can stay resolving while other
 * operations (end-of-candidates, restart, replacement) run.
 */
export function stubMdnsLookup(connection: Connection) {
  const pending: ((address: string) => void)[] = [];
  const stub = {
    lookup: () =>
      new Promise<string>((resolve) => {
        pending.push(resolve);
      }),
    close: () => undefined,
  };
  (connection as unknown as { lookup?: typeof stub }).lookup = stub;
  return {
    get pending() {
      return pending.length;
    },
    resolveAll: (address = "127.0.0.1") => {
      for (const resolve of pending.splice(0)) resolve(address);
    },
  };
}

/** A remote host candidate at `host:port` (`host` may be an mDNS name). */
export function remoteHostCandidate(port: number, host = "127.0.0.1") {
  return Candidate.fromSdp(
    `candidate${port} 1 udp 2130706431 ${host} ${port} typ host`,
  );
}

/** Test-only observation of the provisional generation of `connection`. */
export function provisionalGeneration(connection: Connection) {
  return provisionalChecklistOf(connection).generation;
}

/**
 * Arrange: hold the responses of the check requests sent for `pair` from now
 * on; `release` answers them with a success response from the pair's address.
 */
export function holdCheckResponses(pair: CandidatePair) {
  const protocol = pair.protocol;
  const original = protocol.request.bind(protocol);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  protocol.request = (async () => {
    await held;
    return [new Message(methods.BINDING, classes.RESPONSE), pair.remoteAddr];
  }) as typeof protocol.request;
  return {
    release: () => {
      protocol.request = original;
      release();
    },
  };
}

/** Test-only access to the agent's provisional (pranswer ICE restart) checklist. */
export function provisionalChecklistOf(connection: Connection) {
  return (
    connection as unknown as { provisionalChecklist: ProvisionalChecklist }
  ).provisionalChecklist;
}

/** Test-only access to start one provisional check of `pair` directly. */
export function checkProvisionalPair(
  connection: Connection,
  pair: CandidatePair,
) {
  const checklist = provisionalChecklistOf(connection);
  const generation = checklist.generation!;
  generation.started = true;
  return (
    checklist as unknown as {
      check: (generation: unknown, pair: CandidatePair) => Promise<void>;
    }
  ).check(generation, pair);
}

/**
 * Transport stub that records every destination address it is asked to send
 * to, without touching the network. `metadata` is what the transport reports
 * about itself; leave it empty to model a custom transport that reports
 * nothing.
 */
export function createRecordingTransport(
  type: "udp" | "tcp",
  metadata: Pick<Transport, "addressFamily" | "remoteAddress"> = {},
) {
  const sentTo: Address[] = [];
  /** Every STUN message sent, in order. */
  const sentMessages: Message[] = [];
  const transport: Transport = {
    type,
    closed: false,
    onData: () => {},
    address: { address: "127.0.0.1", port: 0, family: "IPv4" },
    send: async (data: Buffer, addr?: Address) => {
      if (addr) sentTo.push(addr);
      const message = parseMessage(data);
      if (message) sentMessages.push(message);
    },
    close: async () => {},
    ...metadata,
  };
  return { transport, sentTo, sentMessages };
}

/**
 * Replace a real transport's send with a recorder, so tests can see where a
 * built-in transport would send without putting packets on the network.
 */
export function recordSends(transport: Transport) {
  const sentTo: Address[] = [];
  vi.spyOn(transport, "send").mockImplementation(
    async (_data: Buffer, addr?: Address) => {
      if (addr) sentTo.push(addr);
    },
  );
  return sentTo;
}

/**
 * Stub dns.promises.lookup. `answer` picks the address for each call from the
 * requested family and the call index; the requested families are recorded.
 */
export function stubLookup(
  answer: (family: number | undefined, call: number) => string,
) {
  const families: (number | undefined)[] = [];
  const spy = vi.spyOn(dns.promises, "lookup").mockImplementation((async (
    _host: string,
    options?: { family?: number },
  ) => {
    const address = answer(options?.family, families.length);
    families.push(options?.family);
    return { address, family: net.isIP(address) };
  }) as unknown as typeof dns.promises.lookup);
  return { families, restore: () => spy.mockRestore() };
}

/**
 * Stub dns.promises.lookup for a dual-stack host: family 4 answers the IPv4
 * address, family 6 and family 0 (no preference) answer the IPv6 address,
 * like a resolver that returns AAAA first. Records the requested families.
 */
export function stubDualStackLookup(ipv4: string, ipv6: string) {
  return stubLookup((family) => (family === 4 ? ipv4 : ipv6));
}

/**
 * Stub dns.promises.lookup for a host whose answer changes: the first call
 * answers `first`, every later call answers `later` (DNS rotation).
 */
export function stubRotatingLookup(first: string, later: string) {
  return stubLookup((_family, call) => (call === 0 ? first : later));
}

/** Success response a TURN server would send for a request. */
export function createTurnSuccessResponse(request: Message) {
  const response = new Message(
    request.messageMethod,
    classes.RESPONSE,
    request.transactionId,
  );
  if (request.messageMethod === methods.ALLOCATE) {
    response
      .setAttribute("XOR-RELAYED-ADDRESS", ["198.51.100.1", 50000])
      .setAttribute("XOR-MAPPED-ADDRESS", ["198.51.100.2", 40000])
      .setAttribute("LIFETIME", 600);
  }
  return response;
}

/** Where a redirecting test TURN server sends clients; mutable. */
export interface TurnRedirectTarget {
  alternate?: Address;
  /** Sent after `alternate` as further ALTERNATE-SERVER attributes. */
  extraAlternates?: Address[];
  alternateDomain?: string;
}

/** 300 (Try Alternate) error response a TURN server would send for a request. */
export function createTurnTryAlternateResponse(
  request: Message,
  { alternate, extraAlternates = [], alternateDomain }: TurnRedirectTarget,
) {
  const response = new Message(
    request.messageMethod,
    classes.ERROR,
    request.transactionId,
  ).setAttribute("ERROR-CODE", [300, "Try Alternate"]);
  if (alternate) {
    response.setAttribute("ALTERNATE-SERVER", alternate);
    // Message#setAttribute keeps one value per name, so the repeated
    // attributes are appended as raw wire attributes (RFC 8489 §14.15).
    for (const extra of extraAlternates) {
      const packed = new Message(methods.ALLOCATE, classes.ERROR)
        .setAttribute("ALTERNATE-SERVER", extra)
        .bytes.subarray(24); // 20 byte header + 4 byte attribute header
      response.appendRawAttribute(0x8023, packed);
    }
  }
  if (alternateDomain) {
    response.setAttribute("ALTERNATE-DOMAIN", alternateDomain);
  }
  return response;
}

/**
 * TURN server on UDP 127.0.0.1 that answers every request with 300 (Try
 * Alternate) to `target`, read when each request arrives, and records the
 * requests it receives.
 */
export async function createUdpTurnRedirectServer(
  target: TurnRedirectTarget = {},
) {
  const requests: Message[] = [];
  const socket = dgram.createSocket("udp4");
  socket.on("message", (data, rinfo) => {
    const request = parseMessage(data);
    if (!request) return;
    requests.push(request);
    socket.send(
      createTurnTryAlternateResponse(request, target).bytes,
      rinfo.port,
      rinfo.address,
    );
  });
  await new Promise<void>((resolve) =>
    socket.bind(0, "127.0.0.1", () => resolve()),
  );
  const address: Address = ["127.0.0.1", socket.address().port];
  return {
    address,
    requests,
    target,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** Stream (TCP/TLS) counterpart of createUdpTurnRedirectServer. */
export async function createStreamTurnRedirectServer(
  target: TurnRedirectTarget = {},
  { tls: useTls = false }: { tls?: boolean } = {},
) {
  const server = await createStreamTurnServer({
    tls: useTls,
    reply: (request) => createTurnTryAlternateResponse(request, target),
  });
  const address: Address = ["127.0.0.1", server.port];
  return { ...server, address, target };
}

/**
 * Minimal TURN server over TCP or TLS on 127.0.0.1. It records the requests
 * it receives. With `respond`, it answers every request with `reply`,
 * createTurnSuccessResponse (no authentication) by default.
 */
export async function createStreamTurnServer({
  tls: useTls = false,
  respond = true,
  reply = createTurnSuccessResponse,
}: {
  tls?: boolean;
  respond?: boolean;
  reply?: (request: Message) => Message;
} = {}) {
  const requests: Message[] = [];
  const sockets = new Set<net.Socket>();
  const onConnection = (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      const { frames, rest } = splitTurnTcpFrames(
        Buffer.concat([buffer, data]),
      );
      buffer = rest;
      for (const frame of frames) {
        const request = parseMessage(frame);
        if (!request) continue;
        requests.push(request);
        if (respond) {
          socket.write(reply(request).bytes);
        }
      }
    });
    socket.on("error", () => {});
  };
  const server = useTls
    ? tls.createServer(getLocalTurnServerTlsOptions(), onConnection)
    : net.createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  return {
    port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Shared Arrange: a STUN server that answers Binding Requests with the
 * source address (XOR-MAPPED-ADDRESS) but ignores those from
 * `ignoredSources`, so a socket bound to such an address cannot reach it
 * (a network interface without a route to the STUN server).
 */
export async function createSelectiveStunServer(
  host: string,
  ignoredSources: string[] = [],
) {
  const socket = dgram.createSocket(net.isIPv4(host) ? "udp4" : "udp6");
  const ignored = new Set(ignoredSources);
  const answeredSources: string[] = [];
  socket.on("message", (data, rinfo) => {
    const request = parseMessage(data);
    if (
      !request ||
      request.messageMethod !== methods.BINDING ||
      request.messageClass !== classes.REQUEST ||
      ignored.has(rinfo.address)
    ) {
      return;
    }
    answeredSources.push(rinfo.address);
    const response = new Message(
      methods.BINDING,
      classes.RESPONSE,
      request.transactionId,
    );
    response.setAttribute("XOR-MAPPED-ADDRESS", [rinfo.address, rinfo.port]);
    socket.send(response.bytes, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, host, () => resolve()));
  const address: Address = [host, socket.address().port];
  return {
    address,
    /** Source addresses of the requests the server answered. */
    answeredSources,
    close: () =>
      new Promise<void>((resolve) => {
        socket.close(() => resolve());
      }),
  };
}

/** Whether a UDP socket can bind `address` on this host. */
export async function canBindAddress(address: string) {
  const socket = dgram.createSocket(net.isIPv4(address) ? "udp4" : "udp6");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, address, () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      socket.close();
    } catch {}
  }
}

/** Ports of `[min, max]` no UDP socket holds (on any IPv4 address). */
export async function freeUdpPorts([min, max]: [number, number]) {
  const ports: number[] = [];
  for (let port = min; port <= max; port++) {
    const socket = dgram.createSocket("udp4");
    const bound = await new Promise<boolean>((resolve) => {
      socket.once("error", () => resolve(false));
      socket.bind(port, "0.0.0.0", () => resolve(true));
    });
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    if (bound) ports.push(port);
  }
  return ports;
}

/**
 * Shared Arrange: a port range of exactly `count` free UDP ports, below the
 * ephemeral ports so that other sockets do not take one of them.
 */
export async function findFreeUdpPortRange(
  count: number,
): Promise<[number, number]> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const min = 12000 + Math.floor(Math.random() * 18000);
    const range: [number, number] = [min, min + count - 1];
    if ((await freeUdpPorts(range)).length === count) return range;
  }
  throw new Error(`no free range of ${count} UDP ports`);
}

/**
 * Shared Arrange: an `os.networkInterfaces()` result where each entry of
 * `nics` is a non-internal interface holding the given addresses, so local
 * addresses such as 127.0.0.2 look like separate NICs to the gathering.
 */
export function fakeNetworkInterfaces(nics: Record<string, string[]>) {
  return Object.fromEntries(
    Object.entries(nics).map(([nic, addresses]) => [
      nic,
      addresses.map((address) => {
        const ipv4 = net.isIPv4(address);
        return {
          address,
          netmask: ipv4 ? "255.0.0.0" : "ffff:ffff:ffff:ffff::",
          family: ipv4 ? "IPv4" : "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: `${address}/${ipv4 ? 8 : 64}`,
          ...(ipv4 ? {} : { scopeid: 0 }),
        };
      }),
    ]),
  ) as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

/**
 * Shared Arrange: records the source address of every STUN request the UDP
 * host sockets of `connection` receive (call after gathering).
 */
export function recordUdpRequestSources(connection: Connection) {
  const sources: [string, number][] = [];
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    if (
      protocol instanceof StunProtocol &&
      protocol.localCandidate?.type === "host"
    ) {
      protocol.onRequestReceived.subscribe((_message, addr) => {
        sources.push([addr[0], addr[1]]);
      });
    }
  }
  return sources;
}

/** Whether a UDP socket can bind the IPv6 loopback address on this host. */
export async function canBindIpv6Loopback() {
  const socket = dgram.createSocket("udp6");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, "::1", () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      socket.close();
    } catch {}
  }
}

/** Relay-only TURN options of a local test server for `createTestConnection`. */
export function localTurnOptions(
  server: Awaited<ReturnType<typeof createLocalTurnServer>>,
  {
    username = TURN_TEST_USERNAME,
    password = TURN_TEST_PASSWORD,
  }: { username?: string; password?: string } = {},
) {
  return {
    stunServer: undefined,
    turnServer: server.address!,
    turnUsername: username,
    turnPassword: password,
    forceTurn: true,
  };
}

/** The dgram sockets of `connection`, by what ICE uses them for. */
export function udpSocketsByRole(connection: Connection) {
  const sockets = {
    host: [] as dgram.Socket[],
    wildcard: [] as dgram.Socket[],
    turn: [] as dgram.Socket[],
  };
  for (const protocol of connectionProtocols(connection)) {
    if (protocol instanceof StunProtocol) {
      const role =
        protocol.localCandidate?.type === "host" ? "host" : "wildcard";
      sockets[role].push(protocol.transport.socket);
    } else if (
      protocol instanceof StunOverTurnProtocol &&
      protocol.turn.transport instanceof UdpTransport
    ) {
      sockets.turn.push(protocol.turn.transport.socket);
    }
  }
  return sockets;
}

/** TURN allocations (relay protocols) a connection currently holds. */
export function turnAllocations(connection: Connection) {
  return (
    (connection as unknown as { protocols: unknown[] })
      .protocols as StunOverTurnProtocol[]
  ).filter((protocol) => protocol.localCandidate?.type === "relay");
}

export function localRelayCandidates(connection: Connection) {
  return connection.localCandidates.filter(
    (candidate) => candidate.type === "relay",
  );
}

/**
 * Arrange: a UDP proxy in front of `target` (a local TURN server) that holds
 * client-to-server datagrams until `release()`, so a gather's TURN
 * allocation (or STUN query) completes only when the test lets it.
 */
export async function createHeldUdpProxy(target: Address) {
  const host = target[0];
  const family = net.isIPv4(host) ? "udp4" : "udp6";
  const front = dgram.createSocket(family);
  await new Promise<void>((resolve) => front.bind(0, host, resolve));
  const upstream = new Map<string, dgram.Socket>();
  const queued: (() => void)[] = [];
  let held = true;
  /** Each datagram waits this long (ms) in either direction (`setDelay`). */
  let delayMs = 0;
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;
  const later = (send: () => void) => {
    if (closed) return;
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        send();
      }, delayMs);
      timers.add(timer);
    } else send();
  };
  front.on("message", (data, rinfo) => {
    const key = `${rinfo.address}:${rinfo.port}`;
    let socket = upstream.get(key);
    if (!socket) {
      socket = dgram.createSocket(family);
      socket.bind(0, host);
      socket.on("message", (reply) => {
        later(() => front.send(reply, rinfo.port, rinfo.address));
      });
      upstream.set(key, socket);
    }
    const forward = () => later(() => socket!.send(data, target[1], target[0]));
    if (held) queued.push(forward);
    else forward();
  });
  return {
    address: [host, front.address().port] as Address,
    release() {
      held = false;
      for (const forward of queued.splice(0)) forward();
    },
    /** Queue the following datagrams again until the next `release()`. */
    hold() {
      held = true;
    },
    /** Delay every following datagram by `ms` in each direction (the path's RTT grows by 2 × `ms`). */
    setDelay(ms: number) {
      delayMs = ms;
    },
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of upstream.values()) socket.close();
      front.close();
    },
  };
}

/**
 * Shared Arrange: give each connection the other's current ICE credentials
 * (as the descriptions of a negotiation would).
 */
export function exchangeIceCredentials(a: Connection, b: Connection) {
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;
}

/** Shared Arrange: deliver `from`'s local candidates (and optionally end-of-candidates) to `to`. */
export async function deliverLocalCandidates(
  from: Connection,
  to: Connection,
  { endOfCandidates }: { endOfCandidates: boolean },
) {
  for (const candidate of from.localCandidates) {
    await to.addRemoteCandidate(Candidate.fromSdp(candidate.toSdp()));
  }
  if (endOfCandidates) await to.addRemoteCandidate(undefined);
}

/**
 * Shared Arrange: two relay-only connections (b reaches the TURN server
 * through `proxy`, released) with a nominated relay pair. `options` / `optionsB`
 * are added to the options of `a` / `b`.
 */
export async function createConnectedRelayOnlyPair(
  options: Partial<IceOptions> = {},
  optionsB: Partial<IceOptions> = options,
) {
  const server = await createLocalTurnServer(getHostAddresses(true, false)[0]!);
  const proxy = await createHeldUdpProxy(server.address!);
  proxy.release();
  const a = createTestConnection(true, {
    ...localTurnOptions(server),
    ...options,
  });
  const b = createTestConnection(false, {
    ...proxiedTurnOptions(proxy),
    ...optionsB,
  });
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  await Promise.all([a.connect(), b.connect()]);
  return {
    a,
    b,
    proxy,
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
      proxy.close();
      await server.close();
    },
  };
}

/** Relay-only TURN options that reach `server` through `proxy`. */
export function proxiedTurnOptions(proxy: { address: Address }) {
  return {
    stunServer: undefined,
    turnServer: proxy.address,
    turnUsername: TURN_TEST_USERNAME,
    turnPassword: TURN_TEST_PASSWORD,
    forceTurn: true,
  };
}

/**
 * Act helper: send one connectivity check from `from`'s selected pair to its
 * peer, addressed to `remoteUfrag` and signed with `remotePassword`, claiming
 * the controlled role with the highest tie-breaker (a role conflict for a
 * controlled peer). Resolves with the ERROR-CODE the verified response
 * carries; a response the password cannot verify is dropped (timeout).
 */
export async function sendRoleConflictCheck(
  from: Connection,
  {
    remoteUfrag,
    localUfrag,
    remotePassword,
  }: { remoteUfrag: string; localUfrag: string; remotePassword: string },
) {
  const pair = from.nominated!;
  const request = new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", `${remoteUfrag}:${localUfrag}`)
    .setAttribute("PRIORITY", 1)
    .setAttribute("ICE-CONTROLLED", 2n ** 64n - 1n);
  try {
    await pair.protocol.request(
      request,
      pair.remoteAddr,
      Buffer.from(remotePassword, "utf8"),
      0,
    );
    return undefined;
  } catch (error) {
    return (error as { response?: Message }).response?.getAttributeValue(
      "ERROR-CODE",
    )?.[0] as number | undefined;
  }
}

/** Requests `connection` sends from now on, over every protocol it holds. */
export function recordCheckRequests(connection: Connection) {
  let count = 0;
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    const original = protocol.request.bind(protocol);
    protocol.request = ((...args: Parameters<typeof original>) => {
      count++;
      return original(...args);
    }) as typeof protocol.request;
  }
  return { count: () => count };
}

// --- spec coverage: ice ---

/**
 * Arrange: run `atSelection` right after `connection` selects its first pair
 * (in the microtask that follows the successful check that nominated it),
 * before `connect()` resolves and before any consent request is sent. The
 * returned promise settles with what `atSelection` returned.
 */
export function atFirstSelection<T>(
  connection: Connection,
  atSelection: (pair: CandidatePair) => T,
) {
  let selected: CandidatePair | undefined;
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  Object.defineProperty(connection, "nominated", {
    configurable: true,
    enumerable: true,
    get: () => selected,
    set: (pair: CandidatePair | undefined) => {
      const first = !selected && !!pair;
      selected = pair;
      if (!first) return;
      queueMicrotask(() => {
        try {
          resolve(atSelection(pair!));
        } catch (error) {
          reject(error);
        }
      });
    },
  });
  return result;
}

/**
 * Shared Arrange / Act for fake timers: start `connection.connect()` and
 * record when it selects its first pair and when connect() settles.
 */
export function recordConnect(connection: Connection) {
  const record: {
    selectedAt?: number;
    settledAt?: number;
    error?: Error;
    outcome: "pending" | "connected" | "rejected";
  } = { outcome: "pending" };
  void atFirstSelection(connection, () => {
    record.selectedAt = Date.now();
  });
  void connection.connect().then(
    () => {
      record.settledAt = Date.now();
      record.outcome = "connected";
    },
    (error: Error) => {
      record.settledAt = Date.now();
      record.outcome = "rejected";
      record.error = error;
    },
  );
  return record;
}

/** The consent session of `connection` runs (`ConsentFreshness`). */
export function consentRunning(connection: Connection) {
  return !!(connection as unknown as { consent: { handle?: unknown } }).consent
    .handle;
}

/**
 * Stub dns.promises.lookup so every lookup waits until `release()`, then
 * answers `address` (a request whose lookup outlives its protocol).
 */
export function holdLookup(address: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi.spyOn(dns.promises, "lookup").mockImplementation((async () => {
    await released;
    return { address, family: net.isIP(address) };
  }) as unknown as typeof dns.promises.lookup);
  return { release, restore: () => spy.mockRestore() };
}

/** `process.getActiveResourcesInfo()` entries of `type` (e.g. `Timeout`). */
export function activeResourceCount(type: string) {
  return process.getActiveResourcesInfo().filter((t) => t === type).length;
}

/** Shared Arrange: a bound IPv4 STUN protocol on the loopback interface. */
export async function createLoopbackStunProtocol() {
  const protocol = new StunProtocol();
  await protocol.connectionMade(true);
  return protocol;
}

/**
 * Shared Arrange: a controlling agent with gathered host candidates whose
 * checks go to a remote candidate that never answers (the discard port), so
 * a check stays in flight; `transactions()` counts the STUN transactions
 * its sockets wait on.
 */
export async function createUnansweredCheckAgent(
  options: Partial<IceOptions> = {},
) {
  const agent = createTestConnection(true, options);
  await agent.gatherCandidates();
  agent.remoteUsername = "remote";
  agent.remotePassword = "remote-password-0000000000";
  await agent.addRemoteCandidate(remoteHostCandidate(9));
  await agent.addRemoteCandidate(undefined);
  const transactions = () =>
    (
      agent as unknown as {
        protocols: { transactions?: Record<string, unknown> }[];
      }
    ).protocols.reduce(
      (sum, p) => sum + Object.keys(p.transactions ?? {}).length,
      0,
    );
  return { agent, transactions };
}

/** Shared Arrange: a UDP socket that receives and never answers (an unreachable TURN or STUN server). */
export async function createSilentUdpServer(host = "127.0.0.1") {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, host, () => resolve()));
  return {
    address: [host, socket.address().port] as Address,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** A UDP peer that answers every Binding request with a 400 error response. */
export async function createRejectingStunPeer(
  password: string,
  host = "127.0.0.1",
) {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (data, rinfo) => {
    const request = parseMessage(data);
    if (
      !request ||
      request.messageClass !== classes.REQUEST ||
      request.messageMethod !== methods.BINDING
    ) {
      return;
    }
    const response = new Message(
      methods.BINDING,
      classes.ERROR,
      request.transactionId,
    );
    response.setAttribute("ERROR-CODE", [400, "Bad Request"]);
    response.addMessageIntegrity(Buffer.from(password, "utf8"));
    response.addFingerprint();
    socket.send(response.bytes, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, host, () => resolve()));
  return {
    address: [host, socket.address().port] as Address,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

// --- late TURN relay candidates ---

/** Poll until `predicate` holds (rejects after `timeoutMs`). */
export async function waitUntil(predicate: () => boolean, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Shared Arrange: deliver `from`'s local candidates gathered so far to `to`,
 * and every later one as `from` trickles it.
 */
export function forwardLocalCandidates(from: Connection, to: Connection) {
  for (const candidate of from.localCandidates) {
    void to.addRemoteCandidate(Candidate.fromSdp(candidate.toSdp()));
  }
  from.onIceCandidate.subscribe((candidate) => {
    void to.addRemoteCandidate(Candidate.fromSdp(candidate.toSdp()));
  });
}

/**
 * Shared Arrange: `late` (controlling) gathers host candidates and a TURN
 * allocation that reaches the local server through a held proxy, so its relay
 * candidate arrives only on `proxy.release()`. `early` (controlled) has
 * finished gathering (relay-only by default) and both know each other's ICE
 * credentials. `gathering` is `late`'s pending gatherCandidates().
 */
const multiNicSafeLoopbackHost = "127.0.0.1";

export async function createLateRelaySetup({
  late: lateOptions = {},
  early: earlyOptions,
}: {
  late?: Partial<IceOptions>;
  early?: (
    server: Awaited<ReturnType<typeof createLocalTurnServer>>,
    late: Connection,
  ) => Partial<IceOptions>;
} = {}) {
  const host = multiNicSafeLoopbackHost;
  const interfaceAddresses = { udp4: host };
  const server = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(server.address!);
  const late = createTestConnection(true, {
    interfaceAddresses,
    ...proxiedTurnOptions(proxy),
    forceTurn: false,
    ...lateOptions,
  });
  const early = createTestConnection(false, {
    interfaceAddresses,
    ...(earlyOptions ? earlyOptions(server, late) : localTurnOptions(server)),
  });
  await early.gatherCandidates();
  const gathering = late.gatherCandidates();
  exchangeIceCredentials(late, early);
  return {
    server,
    proxy,
    late,
    early,
    gathering,
    close: async () => {
      proxy.release();
      await Promise.allSettled([late.close(), early.close()]);
      proxy.close();
      await server.close();
    },
  };
}

/** Pairs of `connection`'s check list whose local candidate is a relay. */
export function relayPairs(connection: Connection) {
  return connection.checkList.filter(
    (pair) => pair.localCandidate.type === "relay",
  );
}

/** Check list results `connection` has queued for connect() (ICE_FAILED / ICE_COMPLETED). */
export function queuedCheckListResults(connection: Connection) {
  return (
    connection as unknown as {
      checkListState: { queue: Promise<number>[] };
    }
  ).checkListState.queue.length;
}

/** Shared Arrange: a filterStunResponse that answers only checks from `peer`'s relay candidates. */
export function answerOnlyRelayOf(peer: Connection) {
  return (_message: Message, addr: Address) =>
    peer.localCandidates.some(
      (candidate) =>
        candidate.type === "relay" &&
        candidate.host === addr[0] &&
        candidate.port === addr[1],
    );
}

/** Wire bytes of one STUN attribute (4 byte header, value padded to 4 bytes). */
export function stunAttributeBytes(type: number, value: Buffer) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(value.length, 2);
  return Buffer.concat([
    header,
    value,
    Buffer.alloc((4 - (value.length % 4)) % 4),
  ]);
}

/** `message` bytes with `attribute` appended and the header length updated. */
export function appendStunAttributeBytes(message: Buffer, attribute: Buffer) {
  const bytes = Buffer.concat([message, attribute]);
  bytes.writeUInt16BE(bytes.length - 20, 2);
  return bytes;
}

/**
 * Wire bytes of `message` (typed and raw attributes as they are) followed by a
 * MESSAGE-INTEGRITY computed over all of them, so every attribute in `message`
 * is inside the signed range.
 */
export function signStunMessageBytes(message: Message, key: Buffer) {
  const body = message.bytes;
  const integrity = stunAttributeBytes(0x0008, message.messageIntegrity(key));
  return appendStunAttributeBytes(body, integrity);
}

/** Wire value of an ALTERNATE-SERVER attribute for `address`. */
export function alternateServerValue(address: Address) {
  return new Message(methods.ALLOCATE, classes.ERROR)
    .setAttribute("ALTERNATE-SERVER", address)
    .bytes.subarray(24);
}

// --- check / nomination cancellation ---

/** How ScriptedCheckProtocol answers one request: a response, an error code, or no answer until released. */
export type ScriptedReply = "success" | "hold" | 401 | 487;

/** One request ScriptedCheckProtocol received. */
export type ScriptedRequest = {
  message: Message;
  /** Destination of the request (the pair's remote address). */
  addr: Address;
  nominate: boolean;
  /** Settled (answered, failed, or cancelled by its signal). */
  done: boolean;
  /** `Date.now()` when it was sent. */
  at: number;
  /** An earlier request to the same address was still unanswered. */
  repeat: boolean;
  /**
   * Answer a held request now. A failure ends what the request belongs to: a
   * nomination as unanswered, an ordinary check (which goes on with its next
   * request when one is unanswered) with an error response.
   */
  release: (outcome: "success" | "failure") => void;
};

/** One request per check and no timeout of its own: the script decides the outcome. */
export const SCRIPTED_CHECK_TIMING = {
  intervalMs: 60_000,
  timeoutMs: 60_000,
} as const;

/**
 * Mock Protocol whose request() answers as `reply` scripts it. A held request
 * stays in flight until its signal aborts (as a real transaction cancels) or
 * until `release`; `honorSignal: false` models a result that arrives after
 * the generation ended (the signal is ignored).
 */
export class ScriptedCheckProtocol implements Protocol {
  type: string;
  localCandidate: Candidate;
  onRequestReceived = new Event<[Message, any, Buffer]>();
  onDataReceived = new Event<[Buffer, Address]>();
  readonly requests: ScriptedRequest[] = [];
  /** Options passed to each request() call (object form or legacy count). */
  readonly requestOptions: TransactionRequestOptions[] = [];
  readonly request: Protocol["request"];

  constructor(
    transport: "udp" | "tcp",
    reply: (request: { nominate: boolean; index: number }) => ScriptedReply,
    honorSignal = true,
  ) {
    this.type = transport;
    this.localCandidate = createConsentCandidate(
      "192.0.2.1",
      4000,
      "local",
      transport,
    );
    this.request = ((
      message: Message,
      addr: Address,
      _integrityKey?: Buffer,
      options?: number | TransactionRequestOptions,
    ) => {
      this.requestOptions.push(
        typeof options === "object" && options !== null
          ? { ...options }
          : { retransmissions: options },
      );
      const signal = typeof options === "object" ? options.signal : undefined;
      const nominate = message.attributesKeys.includes("USE-CANDIDATE");
      const answer = reply({ nominate, index: this.requests.length });
      return new Promise((resolve, reject) => {
        const entry: ScriptedRequest = {
          message,
          addr,
          nominate,
          at: Date.now(),
          repeat: this.requests.some(
            (earlier) => !earlier.done && earlier.addr[1] === addr[1],
          ),
          done: false,
          release: (outcome) => {
            if (entry.done) return;
            entry.done = true;
            if (outcome === "success") {
              resolve([new Message(methods.BINDING, classes.RESPONSE), addr]);
            } else if (
              typeof options === "object" &&
              options.retransmitInterval !== undefined
            ) {
              reject(new TransactionTimeout());
            } else {
              const response = new Message(methods.BINDING, classes.ERROR);
              response.setAttribute("ERROR-CODE", [400, "scripted"]);
              reject(new TransactionFailed(response, addr));
            }
          },
        };
        this.requests.push(entry);
        if (answer === "success") {
          entry.release("success");
          return;
        }
        if (answer === 401 || answer === 487) {
          entry.done = true;
          const response = new Message(methods.BINDING, classes.ERROR);
          response.setAttribute("ERROR-CODE", [answer, "scripted"]);
          reject(new TransactionFailed(response, addr));
          return;
        }
        if (!honorSignal || !signal) return;
        const cancel = () => {
          if (entry.done) return;
          entry.done = true;
          reject(new TransactionCancelled());
        };
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
      });
    }) as Protocol["request"];
  }

  /** Requests still waiting for an answer (each one is a live STUN transaction). */
  pending() {
    return this.requests.filter((request) => !request.done).length;
  }

  async sendStun() {}
  async sendData() {}
  async connectionMade() {}
  async close() {}
}

/**
 * Shared Arrange: from its `from`-th request on (0-based), `protocol` ends
 * every request as a closed socket does. The third such request never
 * settles, so a check that starts again without a wait fails its test
 * instead of exhausting the worker's memory.
 */
export function closeSocketForRequests(protocol: Protocol, from = 0) {
  const request = protocol.request.bind(protocol);
  const counter = { total: 0, refused: 0 };
  protocol.request = (async (...args: Parameters<Protocol["request"]>) => {
    if (counter.total++ < from) return request(...args);
    if (++counter.refused >= 3) return new Promise<never>(() => {});
    throw new TransactionCancelled();
  }) as Protocol["request"];
  return counter;
}

/**
 * Act helper: a check with USE-CANDIDATE from `addr`, signed for the ufrag
 * pair `username`, reaches `connection` on `protocol` before connect().
 */
export function queueNominatingCheck(
  connection: Connection,
  {
    protocol,
    addr,
    username,
  }: { protocol: Protocol; addr: Address; username: string },
) {
  const message = new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", username)
    .setAttribute("PRIORITY", 1)
    .setAttribute("ICE-CONTROLLING", 1n)
    .setAttribute("USE-CANDIDATE", null);
  (
    connection as unknown as {
      queueOrCheckIncoming(m: Message, a: Address, p: Protocol): void;
    }
  ).queueOrCheckIncoming(message, addr, protocol);
}

/** A USE-CANDIDATE check of the live checklist (ICE-lite or regular nomination) is in flight. */
export function nominationInFlight(connection: Connection) {
  const internals = connection as unknown as {
    liteNominating: boolean;
    nomination: { inFlight: boolean };
  };
  return internals.liteNominating || internals.nomination.inFlight;
}

/**
 * Shared Arrange: a controlling Connection whose remote credentials are set
 * and whose single protocol is a ScriptedCheckProtocol; `addPair()` puts a
 * WAITING pair on the checklist and `check(pair)` starts its check the way
 * the scheduler does (the handle is kept on the pair).
 */
export function createScriptedCheckHarness({
  transport = "udp",
  remoteIsLite = false,
  honorSignal = true,
  reply,
}: {
  transport?: "udp" | "tcp";
  remoteIsLite?: boolean;
  honorSignal?: boolean;
  reply: (request: { nominate: boolean; index: number }) => ScriptedReply;
}) {
  const protocol = new ScriptedCheckProtocol(transport, reply, honorSignal);
  const connection = new Connection(true, {
    connectivityCheckTiming: SCRIPTED_CHECK_TIMING,
  });
  connection.remoteIsLite = remoteIsLite;
  const setRemoteCredentials = () => {
    connection.remoteUsername = "remote";
    connection.remotePassword = "remote-password-0000000000";
  };
  setRemoteCredentials();
  let port = 5000;
  const addPair = () => {
    const remoteCandidate = createConsentCandidate(
      "192.0.2.2",
      port++,
      "remote",
      transport,
    );
    if (transport === "tcp") remoteCandidate.tcptype = "passive";
    const pair = new CandidatePair(protocol, remoteCandidate, true);
    pair.updateState(CandidatePairState.WAITING);
    connection.checkList.push(pair);
    return pair;
  };
  const check = (pair: CandidatePair) => {
    pair.handle = connection.checkStart(pair);
    return pair.handle;
  };
  const nominating = () => nominationInFlight(connection);
  return {
    connection,
    protocol,
    addPair,
    check,
    nominating,
    setRemoteCredentials,
  };
}

/** Arrange/Assert helper: force full GCs, letting settled promises be freed between them. */
export async function collectGarbage(rounds = 3) {
  const exposed = (globalThis as { gc?: () => void }).gc;
  let gc: () => void;
  if (typeof exposed === "function") {
    gc = exposed;
  } else {
    setFlagsFromString("--expose-gc");
    gc = runInNewContext("gc") as () => void;
  }
  for (let i = 0; i < rounds; i++) {
    gc();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// --- regular nomination ---

/**
 * Shared Arrange for regular nomination: a controlling full agent whose local
 * gathering finished, with one ScriptedCheckProtocol. Ordinary checks stay in
 * flight until `succeed` / `fail`; USE-CANDIDATE checks are answered by
 * `nominationReply` (success by default). Remote candidates are trickled with
 * `addRemote(priority)` (a higher priority makes a higher-priority pair), the
 * way signaling delivers them, so the agent sees each pair being added.
 */
export function createNominationHarness({
  nomination = "regular",
  renomination = false,
  nominationDelayMs,
  remoteIsLite = false,
  nominationReply = () => "success",
  localPriorities = [undefined],
  localTypes = [],
  forceTurn,
  honorSignal = true,
  checkTiming = SCRIPTED_CHECK_TIMING,
}: {
  /** `IceOptions.nomination`; the regular nomination cases are the default. */
  nomination?: "regular" | "semi-aggressive";
  /** Both agents advertise renomination (`IceOptions.renomination`). */
  renomination?: boolean;
  nominationDelayMs?: number;
  remoteIsLite?: boolean;
  /**
   * The answer to a USE-CANDIDATE check. With semi-aggressive nomination
   * ordinary checks carry USE-CANDIDATE too: pass `() => "hold"` and answer
   * them with `release`.
   */
  nominationReply?: (nominationIndex: number) => ScriptedReply;
  /** One local candidate (socket) per entry; undefined keeps the host default. */
  localPriorities?: (number | undefined)[];
  /** Protocol type per local candidate (`"stun"`: a host socket, `"turn"`: a relay); unset keeps the scripted type. */
  localTypes?: ("stun" | "turn" | undefined)[];
  forceTurn?: boolean;
  /** false: a held request still answers after its signal aborted (a late response). */
  honorSignal?: boolean;
  checkTiming?: IceOptions["connectivityCheckTiming"];
} = {}) {
  let nominationCount = 0;
  const protocols = localPriorities.map((priority, index) => {
    const local = new ScriptedCheckProtocol(
      "udp",
      ({ nominate }) =>
        nominate ? nominationReply(nominationCount++) : "hold",
      honorSignal,
    );
    local.localCandidate.foundation = `local${index}`;
    local.localCandidate.port = 4000 + index;
    if (forceTurn && index === 0) {
      // The first scripted path stands in for TURN in forceTurn cases.
      local.localCandidate.type = "relay";
    }
    if (priority !== undefined) local.localCandidate.priority = priority;
    const type = localTypes[index];
    if (type) local.type = type;
    return local;
  });
  const [protocol] = protocols;
  const requestsOf = (pair: CandidatePair) =>
    (pair.protocol as ScriptedCheckProtocol).requests;
  const allRequests = () => protocols.flatMap((local) => local.requests);
  const connection = new Connection(true, {
    nomination,
    renomination,
    nominationDelayMs,
    connectivityCheckTiming: checkTiming,
    forceTurn,
    ...(forceTurn
      ? {
          turnServer: ["192.0.2.10", 3478] as const,
          turnUsername: "test-user",
          turnPassword: "test-password",
        }
      : {}),
  });
  connection.remoteIsLite = remoteIsLite;
  connection.remoteRenomination = renomination;
  connection.remoteUsername = "remote";
  connection.remotePassword = "remote-password-0000000000";
  connection.localCandidatesEnd = true;
  (connection as unknown as { protocols: Protocol[] }).protocols.push(
    ...protocols,
  );
  // As gathering does: the agent listens to each socket's events.
  for (const local of protocols) {
    (
      connection as unknown as { ensureProtocol(protocol: Protocol): void }
    ).ensureProtocol(local);
  }

  let port = 5000;
  const remoteCandidate = (priority: number) =>
    new Candidate(
      `remote${port}`,
      1,
      "udp",
      priority,
      "192.0.2.2",
      port++,
      "host",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
  /**
   * Trickle a remote candidate; returns the live pairs it formed, one per
   * local candidate in `localPriorities` order.
   */
  const addRemotePairs = async (priority: number) => {
    const candidate = remoteCandidate(priority);
    await connection.addRemoteCandidate(candidate);
    return protocols.map(
      (local) =>
        connection.checkList.find(
          (pair) =>
            pair.remoteCandidate === candidate && pair.protocol === local,
        )!,
    );
  };
  /** Trickle a remote candidate; returns the pair it formed with the first local candidate. */
  const addRemote = async (priority: number) =>
    (await addRemotePairs(priority))[0];
  /** Start the ordinary check of `pair` as the scheduler does. */
  const check = (pair: CandidatePair) => {
    pair.handle = connection.checkStart(pair);
    return pair.handle;
  };
  const pendingCheck = (pair: CandidatePair) =>
    requestsOf(pair).find(
      (request) =>
        !request.nominate &&
        !request.done &&
        request.addr[0] === pair.remoteAddr[0] &&
        request.addr[1] === pair.remoteAddr[1],
    );
  /** Answer the ordinary check of `pair` in flight. */
  const succeed = async (pair: CandidatePair) => {
    pendingCheck(pair)!.release("success");
    await vi.advanceTimersByTimeAsync(0);
  };
  /** Let the ordinary check of `pair` in flight fail. */
  const fail = async (pair: CandidatePair) => {
    pendingCheck(pair)!.release("failure");
    await vi.advanceTimersByTimeAsync(0);
  };
  /**
   * Answer the oldest request to `pair` still in flight, whatever it
   * carries (semi-aggressive checks carry USE-CANDIDATE, renomination
   * checks NOMINATION).
   */
  const release = async (
    pair: CandidatePair,
    outcome: "success" | "failure" = "success",
  ) => {
    requestsOf(pair)
      .find(
        (request) =>
          !request.done &&
          request.addr[0] === pair.remoteAddr[0] &&
          request.addr[1] === pair.remoteAddr[1],
      )!
      .release(outcome);
    await vi.advanceTimersByTimeAsync(0);
  };
  /** The requests sent to `pair`, in order. */
  const requestsTo = (pair: CandidatePair) =>
    requestsOf(pair).filter(
      (request) =>
        request.addr[0] === pair.remoteAddr[0] &&
        request.addr[1] === pair.remoteAddr[1],
    );
  /** USE-CANDIDATE checks sent so far, with the port they were sent to. */
  const nominations = () => allRequests().filter((request) => request.nominate);
  /** Let every request still in flight time out (checks and nominations). */
  const timeOutPending = async () => {
    for (const request of allRequests()) {
      if (!request.done) request.release("failure");
    }
    await vi.advanceTimersByTimeAsync(0);
  };
  /** Every request sent, ordinary checks and nominations alike. */
  const requests = () => allRequests();
  const ordinaryChecks = () =>
    allRequests().filter((request) => !request.nominate);

  // Provisional generation (an ICE restart signalled in a pranswer).
  const stageProvisional = () => {
    connection.stageLocalCredentials("provA", "provisional-password-a-000");
    connection.setProvisionalRemoteParams({
      usernameFragment: "provB",
      password: "provisional-password-b-000",
    });
    connection.startProvisionalChecks();
  };
  /**
   * Trickle a provisional remote candidate (its checks start at once);
   * returns its pairs, one per local candidate in `localPriorities` order.
   */
  const addProvisionalRemotePairs = async (priority: number) => {
    const candidate = remoteCandidate(priority);
    await connection.addProvisionalRemoteCandidate(candidate);
    return protocols.map(
      (local) =>
        provisionalGeneration(connection)!.pairs.find(
          (pair) =>
            pair.remoteCandidate === candidate && pair.protocol === local,
        )!,
    );
  };
  /** Trickle a provisional remote candidate; returns its pair with the first local candidate. */
  const addProvisionalRemote = async (priority: number) =>
    (await addProvisionalRemotePairs(priority))[0];
  /** Replacement pranswer: new remote credentials for the provisional checklist. */
  const replaceProvisionalRemote = () =>
    connection.setProvisionalRemoteParams({
      usernameFragment: "provC",
      password: "provisional-password-c-000",
    });
  /**
   * The final answer of the restart `stageProvisional` started, the way the
   * webrtc transport commits it: the agent restarts with the staged local
   * credentials and takes the answer's remote ones (by default the
   * pranswer's) and gathering ends again.
   */
  const finalAnswer = async ({
    usernameFragment = "provB",
    password = "provisional-password-b-000",
  } = {}) => {
    await connection.restart();
    connection.commitLocalCredentials("provA", "provisional-password-a-000");
    connection.setRemoteParams({
      iceLite: remoteIsLite,
      usernameFragment,
      password,
    });
    connection.localCandidatesEnd = true;
    // The live checks of the new generation begin, as connect() marks them.
    (connection as unknown as { checksBegun: boolean }).checksBegun = true;
  };
  /**
   * The commit drops the local socket of `pair` from the agent, as
   * `gatherCandidates()` does for a TURN allocation it replaces or a socket
   * the gather options exclude.
   */
  const dropLocalSocketOf = (pair: CandidatePair) => {
    const internals = connection as unknown as { protocols: Protocol[] };
    internals.protocols = internals.protocols.filter(
      (protocol) => protocol !== pair.protocol,
    );
  };
  /**
   * Signal the remote candidate of `pair` (a provisional one) again to the
   * live checklist; returns the live pair with the same local candidate.
   */
  const addRemoteLike = async (pair: CandidatePair) => {
    const { remoteCandidate: c } = pair;
    const candidate = new Candidate(
      c.foundation,
      c.component,
      c.transport,
      c.priority,
      c.host,
      c.port,
      c.type,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    await connection.addRemoteCandidate(candidate);
    return connection.checkList.find(
      (live) =>
        live.remoteCandidate === candidate && live.protocol === pair.protocol,
    )!;
  };

  /** Role change as a role-conflict repair makes it (RFC 8445 §7.3.1.1). */
  const switchRole = (iceControlling: boolean) =>
    (
      connection as unknown as { switchRole: (controlling: boolean) => void }
    ).switchRole(iceControlling);
  /**
   * The peer's ordinary check arrives from the address of `pair` (a
   * provisional pair) on its socket; returns the live pair it forms (a
   * peer-reflexive one when that address was not signalled).
   */
  const receiveCheckLike = (pair: CandidatePair) => {
    connection.checkIncoming(
      createIncomingCheck(connection),
      pair.remoteAddr,
      pair.protocol,
    );
    return connection.checkList.find(
      (live) =>
        live.protocol === pair.protocol &&
        live.remoteAddr[0] === pair.remoteAddr[0] &&
        live.remoteAddr[1] === pair.remoteAddr[1],
    )!;
  };
  /** The peer (controlling) nominates provisional `pair` with USE-CANDIDATE. */
  const receiveProvisionalNomination = (pair: CandidatePair) => {
    const request = new Message(methods.BINDING, classes.REQUEST)
      .setAttribute("USERNAME", "provA:provB")
      .setAttribute("PRIORITY", 1_000)
      .setAttribute("ICE-CONTROLLING", 1n)
      .setAttribute("USE-CANDIDATE", null);
    provisionalChecklistOf(connection).checkIncoming(
      provisionalGeneration(connection)!,
      request,
      pair.remoteAddr,
      pair.protocol,
    );
  };
  /**
   * The peer (now controlling) nominates `pair` with USE-CANDIDATE, or with
   * a NOMINATION value (renomination).
   */
  const receiveNomination = (pair: CandidatePair, nomination?: number) =>
    connection.checkIncoming(
      createIncomingCheck(
        connection,
        nomination === undefined ? { useCandidate: true } : { nomination },
      ),
      pair.remoteAddr,
      pair.protocol,
    );

  /** The peer sends application data on `pair` (it arrives from its remote address). */
  const receiveData = (pair: CandidatePair) =>
    (pair.protocol as ScriptedCheckProtocol).onDataReceived.execute(
      Buffer.from("data"),
      pair.remoteAddr,
    );

  return {
    connection,
    protocol,
    switchRole,
    receiveNomination,
    receiveData,
    receiveProvisionalNomination,
    timeOutPending,
    requests,
    addRemote,
    addRemotePairs,
    check,
    succeed,
    fail,
    release,
    requestsTo,
    nominations,
    ordinaryChecks,
    stageProvisional,
    addProvisionalRemote,
    addProvisionalRemotePairs,
    replaceProvisionalRemote,
    finalAnswer,
    addRemoteLike,
    receiveCheckLike,
    dropLocalSocketOf,
  };
}

/**
 * Arrange: `connection` processes the first `count` USE-CANDIDATE checks it
 * receives (so it may select their pair) but their responses, including the
 * ones answering retransmissions, never leave: only the response is lost.
 * Call after gathering, when the connection's sockets exist.
 */
export function dropNominationResponses(connection: Connection, count = 1) {
  const dropped = new Set<string>();
  let remaining = count;
  /** USE-CANDIDATE checks received from now on are answered. */
  const stop = () => {
    remaining = 0;
  };
  const protocols = (connection as unknown as { protocols: Protocol[] })
    .protocols;
  for (const protocol of protocols) {
    const execute = protocol.onRequestReceived.execute;
    protocol.onRequestReceived.execute = (message, addr, data) => {
      const id = message.transactionIdHex;
      if (
        message.attributesKeys.includes("USE-CANDIDATE") &&
        !dropped.has(id) &&
        remaining > 0
      ) {
        remaining--;
        dropped.add(id);
      }
      execute(message, addr, data);
    };
    const sendStun = protocol.sendStun.bind(protocol);
    protocol.sendStun = async (message, addr) => {
      if (
        message.messageClass !== classes.REQUEST &&
        dropped.has(message.transactionIdHex)
      ) {
        return;
      }
      return sendStun(message, addr);
    };
  }
  return { dropped, stop };
}

/**
 * Arrange: from now on `connection` ignores every STUN request reaching its
 * socket at `host`:`port` (checks on that path time out); requests it sends
 * itself are unaffected.
 */
export function ignoreRequestsOn(
  connection: Connection,
  host: string,
  port: number,
) {
  const protocols = (connection as unknown as { protocols: Protocol[] })
    .protocols;
  for (const protocol of protocols) {
    const local = protocol.localCandidate;
    if (local?.host !== host || local.port !== port) continue;
    protocol.onRequestReceived.execute = () => {};
  }
}

/**
 * Arrange: a controlling and a controlled host-only agent that each gather
 * the loopback address beside the machine's own, so several valid pairs
 * exist. Candidates and credentials are exchanged; checks have not started.
 */
export async function createMultiPathPair() {
  const options: Partial<IceOptions> = {
    nomination: "regular",
    useIpv6: false,
    additionalHostAddresses: ["127.0.0.1"],
  };
  const a = createTestConnection(true, options);
  const b = createTestConnection(false, options);
  await inviteAccept(a, b);
  return { a, b };
}

/** Copy of `candidate` as signalling delivers it again (no ufrag: either generation may take it). */
const signalledCandidate = (candidate: Candidate) =>
  new Candidate(
    candidate.foundation,
    candidate.component,
    candidate.transport,
    candidate.priority,
    candidate.host,
    candidate.port,
    candidate.type,
    candidate.relatedAddress,
    candidate.relatedPort,
    candidate.tcptype,
    undefined,
    undefined,
  );

/**
 * Shared Arrange: `createMultiPathPair` connected, then an ICE restart
 * negotiated up to its pranswer, the way the webrtc transport drives it.
 * Both agents stage the restart credentials and run the provisional
 * checklist; the controlling agent `a` only learns `b`'s lowest-priority
 * candidate (`bLowest`) in the pranswer (the others follow in the final answer), so the
 * provisional checklist nominates a pair the live checklist would rank
 * lower. `commit(agent, remoteCandidates)` applies the final answer to one
 * agent and starts its live checks.
 */
export async function createProvisionalRestartPair() {
  const { a, b } = await createMultiPathPair();
  await Promise.all([a.connect(), b.connect()]);
  const credentials = new Map([
    [a, { usernameFragment: "provA", password: "provisional-password-a-000" }],
    [b, { usernameFragment: "provB", password: "provisional-password-b-000" }],
  ]);
  const peerOf = (agent: Connection) => (agent === a ? b : a);
  const aCandidates = a.localCandidates.map(signalledCandidate);
  const bCandidates = b.localCandidates.map(signalledCandidate);
  // b signals its loopback candidate with the lowest priority, so its pairs
  // rank below the others in a's checklists.
  const bLowest =
    bCandidates.find((candidate) => candidate.host === "127.0.0.1") ??
    bCandidates[0];
  bLowest.priority -= 1000;

  const startProvisional = async () => {
    for (const agent of [a, b]) {
      const own = credentials.get(agent)!;
      agent.stageLocalCredentials(own.usernameFragment, own.password);
    }
    for (const agent of [a, b]) {
      agent.setProvisionalRemoteParams(credentials.get(peerOf(agent))!);
    }
    for (const candidate of aCandidates) {
      await b.addProvisionalRemoteCandidate(candidate);
    }
    await b.addProvisionalRemoteCandidate(undefined);
    await a.addProvisionalRemoteCandidate(signalledCandidate(bLowest));
    await a.addProvisionalRemoteCandidate(undefined);
    b.startProvisionalChecks();
    a.startProvisionalChecks();
  };

  /**
   * The final answer reaches `agent`: it restarts to the staged generation.
   * `signalCandidates: false`: the answer carries end-of-candidates but none
   * of the peer's candidates (only incoming checks form pairs).
   */
  const commit = async (
    agent: Connection,
    { signalCandidates = true } = {},
  ) => {
    const own = credentials.get(agent)!;
    await agent.restart();
    agent.commitLocalCredentials(own.usernameFragment, own.password);
    agent.setRemoteParams({
      iceLite: false,
      ...credentials.get(peerOf(agent))!,
    });
    await agent.gatherCandidates();
    for (const candidate of signalCandidates
      ? agent === a
        ? bCandidates
        : aCandidates
      : []) {
      await agent.addRemoteCandidate(candidate);
    }
    await agent.addRemoteCandidate(undefined);
    return agent.connect();
  };

  return { a, b, bLowest, startProvisional, commit };
}

/** `udp/host`, `tcp/host`, `udp/srflx`, `udp/relay`, ... of the local candidates. */
export function localCandidateKinds(connection: Connection) {
  return [
    ...new Set(
      connection.localCandidates.map(
        (candidate) => `${candidate.transport.toLowerCase()}/${candidate.type}`,
      ),
    ),
  ].sort();
}

/**
 * Shared Arrange: a local STUN server and a local TURN server, and a
 * connection built with `options(servers)` that gathered once. `stunOptions`
 * / `turnOptions` are the server fields of an update for setIceServers.
 */
export async function createGatheredConnectionWithLocalServers(
  options: (servers: {
    stunOptions: { stunServer: Address };
    turnOptions: ReturnType<typeof localTurnOptions>;
  }) => Partial<IceOptions>,
) {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createLocalStunServer(host);
  const turn = await createLocalTurnServer(host);
  const servers = {
    stunOptions: { stunServer: stun.address! },
    turnOptions: localTurnOptions(turn),
  };
  const connection = createTestConnection(true, options(servers));
  await connection.gatherCandidates();
  return {
    ...servers,
    connection,
    close: async () => {
      await connection.close();
      await turn.close();
      await stun.close();
    },
  };
}

/** Act: apply an ICE server update, restart ICE and gather the new generation. */
export async function restartWithIceServers(
  connection: Connection,
  update: Partial<IceOptions>,
) {
  connection.setIceServers(update);
  await connection.restart();
  await connection.gatherCandidates();
}

/**
 * Arrange: stage a provisional generation on `connection` that gathers with
 * `gatherOptions`, with remote credentials and one remote host candidate, as
 * an ICE restart offer applied before its answer would. `relay` is the TURN
 * allocation `connection` kept from its current generation.
 */
export async function stageProvisionalWithKeptRelay(
  connection: Connection,
  gatherOptions: Partial<IceOptions>,
) {
  const relay = connectionProtocols(connection).find(
    (protocol) => protocol.localCandidate?.type === "relay",
  );
  if (!relay) throw new Error("expected a kept TURN allocation");
  const local = {
    usernameFragment: "provL",
    password: "provisional-local-000",
  };
  const remote = {
    usernameFragment: "provR",
    password: "provisional-remote-000",
  };
  connection.stageLocalCredentials(
    local.usernameFragment,
    local.password,
    gatherOptions,
  );
  connection.setProvisionalRemoteParams(remote);
  await connection.addProvisionalRemoteCandidate(
    new Candidate("1", 1, "udp", 100, "127.0.0.1", 50000, "host"),
  );
  return { relay, local, remote };
}

/** The pairs of the provisional checklist `connection` staged. */
export function provisionalPairs(connection: Connection) {
  return (
    (
      connection as unknown as {
        provisional?: { pairs: CandidatePair[] };
      }
    ).provisional?.pairs ?? []
  );
}

/**
 * Act: deliver a connectivity check for the staged generation on `protocol`
 * from `addr`; resolves with whether `protocol` sent a response.
 */
export async function deliverProvisionalCheck(
  protocol: Protocol,
  { local, remote }: Awaited<ReturnType<typeof stageProvisionalWithKeptRelay>>,
  addr: Address = ["127.0.0.1", 50001],
) {
  const sendStun = vi
    .spyOn(protocol, "sendStun")
    .mockResolvedValue(undefined as never);
  const request = new Message(methods.BINDING, classes.REQUEST)
    .setAttribute(
      "USERNAME",
      `${local.usernameFragment}:${remote.usernameFragment}`,
    )
    .setAttribute("PRIORITY", 1_000)
    .setAttribute("ICE-CONTROLLED", 1n)
    .addMessageIntegrity(Buffer.from(local.password, "utf8"))
    .addFingerprint();
  protocol.onRequestReceived.execute(request, addr, request.bytes);
  await new Promise((resolve) => setImmediate(resolve));
  const responded = sendStun.mock.calls.length > 0;
  sendStun.mockRestore();
  return responded;
}

/** The transport protocols (sockets / allocations) `connection` keeps. */
export function connectionProtocols(connection: Connection) {
  return (connection as unknown as { protocols: Protocol[] }).protocols;
}

/**
 * Shared Arrange: a relay-only controlling agent `a` (forceTurn through a
 * local TURN server) and a host-only controlled agent `b`, connected, then an
 * ICE restart negotiated up to its pranswer: both stage the restart
 * credentials and run the provisional checklist, which `a` checks over the
 * TURN allocation it kept. `commit(agent)` applies the final answer to one
 * agent (restart to the staged credentials and gather); `connectBoth()`
 * then exchanges the committed candidates and connects both.
 */
export async function createRelayProvisionalRestartPair() {
  const host = "127.0.0.1";
  const server = await createLocalTurnServer(host);
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    interfaceAddresses: { udp4: host },
  };
  const a = createTestConnection(true, {
    ...shared,
    ...localTurnOptions(server),
    nomination: "regular",
  });
  const b = createTestConnection(false, shared);
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  await Promise.all([a.connect(), b.connect()]);

  const credentials = new Map([
    [a, { usernameFragment: "provA", password: "provisional-password-a-000" }],
    [b, { usernameFragment: "provB", password: "provisional-password-b-000" }],
  ]);
  const peerOf = (agent: Connection) => (agent === a ? b : a);

  const startProvisional = async () => {
    for (const agent of [a, b]) {
      const own = credentials.get(agent)!;
      agent.stageLocalCredentials(own.usernameFragment, own.password);
    }
    for (const agent of [a, b]) {
      agent.setProvisionalRemoteParams(credentials.get(peerOf(agent))!);
      for (const candidate of peerOf(agent).localCandidates) {
        await agent.addProvisionalRemoteCandidate(
          signalledCandidate(candidate),
        );
      }
      await agent.addProvisionalRemoteCandidate(undefined);
    }
    b.startProvisionalChecks();
    a.startProvisionalChecks();
  };

  /** The final answer reaches `agent`: it restarts to the staged generation and gathers it. */
  const commit = async (agent: Connection) => {
    const own = credentials.get(agent)!;
    await agent.restart();
    agent.commitLocalCredentials(own.usernameFragment, own.password);
    agent.setRemoteParams({
      iceLite: false,
      ...credentials.get(peerOf(agent))!,
    });
    await agent.gatherCandidates();
  };

  /** Signal each committed generation's candidates to the other and connect both. */
  const connectBoth = async () => {
    await deliverLocalCandidates(a, b, { endOfCandidates: true });
    await deliverLocalCandidates(b, a, { endOfCandidates: true });
    await Promise.all([a.connect(), b.connect()]);
  };

  return {
    a,
    b,
    startProvisional,
    commit,
    connectBoth,
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
      await server.close();
    },
  };
}
// --- mDNS lookup lifecycle ---

/** Shared Arrange: an in-memory `multicast-dns` stand-in (no socket). */
export function createFakeMdns() {
  const emitter = new EventEmitter();
  const queries: string[] = [];
  let destroyCount = 0;
  type MdnsInstance = mdns.MulticastDNS;
  const instance = {
    on: ((event: string, listener: (...args: any[]) => void) => {
      emitter.on(event, listener);
      return instance;
    }) as MdnsInstance["on"],
    removeListener: ((event: string, listener: (...args: any[]) => void) => {
      emitter.removeListener(event, listener);
      return instance;
    }) as MdnsInstance["removeListener"],
    setMaxListeners: ((n: number) => {
      emitter.setMaxListeners(n);
      return instance;
    }) as MdnsInstance["setMaxListeners"],
    query: ((name: string) => {
      queries.push(name);
    }) as MdnsInstance["query"],
    destroy: (() => {
      destroyCount++;
    }) as MdnsInstance["destroy"],
  } as unknown as MdnsInstance;
  return {
    factory: () => instance,
    queries,
    get destroyCount() {
      return destroyCount;
    },
    get listenerCount() {
      return emitter.listenerCount("response");
    },
    /** Emit `error` as multicast-dns does for a socket's EACCES / EADDRINUSE. */
    emitError: (error: Error) => emitter.emit("error", error),
    /** Answer `name` with an A record `address`. */
    respond: (name: string, address = "127.0.0.1") => {
      emitter.emit("response", {
        answers: [{ type: "A", name, data: address }],
      });
    },
  };
}

/** Shared Arrange: give `connection` an {@link MdnsLookup} backed by a fake mDNS. */
export function installFakeMdnsLookup(connection: Connection) {
  const mdns = createFakeMdns();
  const lookup = new MdnsLookup(mdns.factory);
  connection.lookup = lookup;
  return { mdns, lookup };
}

/** Shared Arrange: a protocol whose close() runs `onClose` before it resolves. */
export function addClosingProtocol(
  connection: Connection,
  onClose: () => void | Promise<void>,
) {
  (connection as unknown as { protocols: Partial<Protocol>[] }).protocols.push({
    close: async () => onClose(),
  });
}

// --- MESSAGE-INTEGRITY-SHA256 (RFC 8489) ---

/**
 * Shared Arrange: ICE options that send connectivity checks with `mode` and
 * record the integrity algorithm of every check the agent receives (through
 * filterStunResponse, which sees each incoming Binding request).
 */
export function integrityOptions(mode?: MessageIntegrityMode) {
  const received: (MessageIntegrityAlgorithm | undefined)[] = [];
  const options: Partial<IceOptions> = {
    messageIntegrity: mode,
    filterStunResponse: (message) => {
      received.push(message.integrityAlgorithm);
      return true;
    },
  };
  return { options, received };
}

/**
 * Act helper: send one connectivity check from `from`'s selected pair to its
 * peer `to`, signed with `integrityAlgorithm`, and resolve with the verified
 * response (success, or the error response a role conflict draws).
 * `roleConflict` claims the controlled role with the highest tie-breaker, so
 * a controlled `to` answers 487.
 */
export async function sendSignedCheck(
  from: Connection,
  to: Connection,
  {
    integrityAlgorithm,
    roleConflict = false,
  }: { integrityAlgorithm: MessageIntegrityMode; roleConflict?: boolean },
): Promise<Message> {
  const pair = from.nominated!;
  const request = new Message(methods.BINDING, classes.REQUEST)
    .setAttribute("USERNAME", `${to.localUsername}:${from.localUsername}`)
    .setAttribute("PRIORITY", 1);
  if (roleConflict) request.setAttribute("ICE-CONTROLLED", 2n ** 64n - 1n);
  else request.setAttribute("ICE-CONTROLLING", 0n);
  try {
    const [response] = await pair.protocol.request(
      request,
      pair.remoteAddr,
      Buffer.from(to.localPassword, "utf8"),
      { retransmissions: 0, responseTimeout: 2000, integrityAlgorithm },
    );
    return response;
  } catch (error) {
    if (error instanceof TransactionFailed) return error.response;
    throw error;
  }
}

/**
 * Fixed MESSAGE-INTEGRITY-SHA256 vectors in tests/data (short-term
 * credentials). They carry the RFC 5769 §2.1 sample request contents, signed
 * with `password` by an independent implementation (Python hmac / zlib.crc32,
 * RFC 8489 §14.5 / §14.6 / §14.7):
 * - binding_request_mi_sha256.bin: MESSAGE-INTEGRITY-SHA256 (32 bytes)
 * - binding_request_mi_sha256_16.bin: MESSAGE-INTEGRITY-SHA256 truncated to 16
 * - binding_request_mi_both.bin: MESSAGE-INTEGRITY + MESSAGE-INTEGRITY-SHA256
 * each followed by FINGERPRINT.
 */
export const integritySha256Vector = {
  password: Buffer.from("VOkJxbRl1RmTxUk/WvJxBt", "utf8"),
  transactionId: Buffer.from("b7e7a701bc34d686fa87dfae", "hex"),
  /** The request the vectors sign, unsigned. */
  request() {
    return new Message(methods.BINDING, classes.REQUEST, this.transactionId)
      .setAttribute("SOFTWARE", "STUN test client")
      .setAttribute("PRIORITY", 0x6e0001ff)
      .setAttribute("ICE-CONTROLLED", BigInt("0x932ff9b151263b36"))
      .setAttribute("USERNAME", "evtj:h6vY");
  },
};

// --- TURN long-term credentials (RFC 8489 §9.2) ---

export const TURN_TEST_REALM = "test.local";

/** Integrity key of the TURN test user in `realm`. */
export function turnTestIntegrityKey(realm = TURN_TEST_REALM) {
  return makeIntegrityKey(TURN_TEST_USERNAME, realm, TURN_TEST_PASSWORD);
}

export function turnTestSha256Key(realm = TURN_TEST_REALM) {
  return makeLongTermKey(
    PasswordAlgorithm.SHA256,
    TURN_TEST_USERNAME,
    realm,
    TURN_TEST_PASSWORD,
  );
}

export const PASSWORD_ALGORITHMS_SHA256_AND_MD5 = Buffer.from([
  0, 2, 0, 0, 0, 1, 0, 0,
]);

/** How a long-term credential error response is built. */
export interface TurnErrorResponseOptions {
  realm?: string;
  nonce?: Buffer;
  /** Signs the response (MESSAGE-INTEGRITY + FINGERPRINT) with this key. */
  signWith?: Buffer;
  /** Answer a different transaction than the request's. */
  transactionId?: Buffer;
  /** Extra attributes, e.g. PASSWORD-ALGORITHMS. */
  attributes?: [AttributeKey, unknown][];
}

/**
 * Wire bytes of an error response a TURN server would send for `request`.
 * Without `signWith` it is unsigned, like the 401/438 of werift's own TURN
 * server and Cloudflare.
 */
export function createTurnErrorResponse(
  request: Message,
  errorCode: number,
  {
    realm,
    nonce,
    signWith,
    transactionId,
    attributes = [],
  }: TurnErrorResponseOptions = {},
) {
  const response = new Message(
    request.messageMethod,
    classes.ERROR,
    transactionId ?? request.transactionId,
  ).setAttribute("ERROR-CODE", [errorCode, `error ${errorCode}`]);
  if (realm !== undefined) response.setAttribute("REALM", realm);
  if (nonce !== undefined) response.setAttribute("NONCE", nonce);
  for (const [key, value] of attributes) response.setAttribute(key, value);
  if (signWith) response.addMessageIntegrity(signWith).addFingerprint();
  return response.bytes;
}

export const PASSWORD_ALGORITHMS_MD5_ONLY = Buffer.from([0, 1, 0, 0]);

export const STUN_ATTRIBUTE_TYPES = {
  NONCE: 0x0015,
  "PASSWORD-ALGORITHMS": 0x8002,
} as const;

export function createMd5OnlyPasswordAlgorithmsChallenge(
  request: Message,
  errorCode: 401 | 438,
  nonce: Buffer,
) {
  return createTurnErrorResponse(request, errorCode, {
    realm: TURN_TEST_REALM,
    nonce,
    attributes: [["PASSWORD-ALGORITHMS", PASSWORD_ALGORITHMS_MD5_ONLY]],
  });
}

export function appendRawAttributesToUnsignedWire(
  bytes: Buffer,
  attributes: [type: number, value: Buffer][],
) {
  const appended = attributes.map(([type, value]) => {
    const header = Buffer.alloc(4);
    header.writeUInt16BE(type, 0);
    header.writeUInt16BE(value.length, 2);
    const padding = Buffer.alloc((4 - (value.length % 4)) % 4);
    return Buffer.concat([header, value, padding]);
  });
  const message = Buffer.concat([bytes, ...appended]);
  message.writeUInt16BE(message.length - 20, 2);
  return message;
}

/** Wire bytes of a success response to `request` signed with `key`. */
export function createSignedTurnSuccessResponse(
  request: Message,
  key: Buffer,
  integrity: "sha1" | "sha256" = "sha1",
) {
  return createTurnSuccessResponse(request)
    .addIntegrity(key, integrity)
    .addFingerprint().bytes;
}

/** What the scripted TURN server sends back for one request. */
export type TurnScriptedReply =
  | Buffer
  | { bytes: Buffer; from: Address }
  | undefined;

/** One request the scripted TURN server received. */
export interface TurnScriptedRequest {
  message: Message;
  /** Wire bytes, to verify MESSAGE-INTEGRITY as the server would. */
  bytes: Buffer;
}

/**
 * Shared Arrange: a TurnProtocol over a scripted UDP or TCP transport that
 * never touches the network. Every request is recorded and passed to
 * `answer` (settable), whose reply is delivered from the server address as
 * the next macrotask. With `authenticated`, the protocol already holds the
 * realm, nonce and integrity key of a successful Allocate.
 */
export function createTurnCredentialHarness({
  transport: type = "udp",
  authenticated = true,
}: {
  transport?: "udp" | "tcp";
  authenticated?: boolean;
} = {}) {
  const server: Address = ["127.0.0.1", 3478];
  const requests: TurnScriptedRequest[] = [];
  const harness = {
    server,
    requests,
    nonce: Buffer.from("nonce-1"),
    /** Reply to the `index`-th request (retransmissions included). */
    answer: (_request: Message, _index: number): TurnScriptedReply => undefined,
    turn: undefined as unknown as TurnProtocol,
    /** Requests of `method`, retransmissions included. */
    requestsOf: (method: methods) =>
      requests.filter((request) => request.message.messageMethod === method),
  };
  const transport: Transport = {
    type,
    closed: false,
    onData: () => {},
    address: { address: "127.0.0.1", port: 50000, family: "IPv4" },
    remoteAddress: type === "tcp" ? server : undefined,
    send: async (data: Buffer) => {
      const message = parseMessage(data);
      if (!message) return;
      requests.push({ message, bytes: data });
      if (message.messageClass !== classes.REQUEST) return;
      const reply = harness.answer(message, requests.length - 1);
      if (!reply) return;
      const { bytes, from } = Buffer.isBuffer(reply)
        ? { bytes: reply, from: server }
        : reply;
      setImmediate(() => transport.onData(bytes, from));
    },
    close: async () => {},
  };
  const turn = new TurnProtocol(
    server,
    TURN_TEST_USERNAME,
    TURN_TEST_PASSWORD,
    600,
    transport,
  );
  (turn as unknown as { attachTransport: () => void }).attachTransport();
  turn.relayedAddress = ["198.51.100.1", 50000];
  turn.mappedAddress = ["198.51.100.2", 40000];
  if (authenticated) {
    turn.realm = TURN_TEST_REALM;
    turn.nonce = harness.nonce;
    turn.integrityKey = turnTestIntegrityKey();
  }
  harness.turn = turn;
  return harness;
}

/** Allocation-wide long-term credential state of a TurnProtocol. */
export function turnCredentialState(turn: TurnProtocol) {
  return {
    realm: turn.realm,
    nonce: turn.nonce,
    integrityKey: turn.integrityKey,
  };
}

/**
 * Shared Arrange for third-party TURN server interop: two TURN clients
 * allocated on `server` over `transport`.
 */
export async function createTurnClientPair(
  server: { address: Address; username: string; password: string },
  transport: "udp" | "tcp",
) {
  const receiver = await createTurnClient(server, { transport });
  const sender = await createTurnClient(server, { transport });
  return { receiver, sender };
}

/**
 * Act shared by the interop tests: Refresh, CreatePermission and ChannelBind
 * from `sender` to `receiver`, then one ChannelData; resolves with what
 * `receiver` got.
 */
export async function exchangeOverTurnRequests(
  sender: TurnProtocol,
  receiver: TurnProtocol,
  payload: string,
) {
  await sender.requestWithRetry(
    new Message(methods.REFRESH, classes.REQUEST).setAttribute("LIFETIME", 600),
    sender.server,
  );
  await sender.getPermission(receiver.relayedAddress);
  await sender.getChannel(receiver.relayedAddress);
  await receiver.getChannel(sender.relayedAddress);
  const received = new Promise<string>((resolve) => {
    receiver.onData.subscribe((data) => resolve(data.toString()));
  });
  await sender.sendData(Buffer.from(payload), receiver.relayedAddress);
  return received;
}

/** Milliseconds `promise` took to settle, with its outcome. */
export async function timeSettle<T>(promise: Promise<T>) {
  const started = performance.now();
  const result = await promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { ...result, elapsedMs: performance.now() - started };
}

/**
 * Shared Arrange: two relay-only connections on one werift TURN server over
 * `transport`, with a nominated relay pair. `advanceServerClock` moves only
 * the server's clock (to expire its nonces), and `credentials` is the live
 * table the server looks passwords up in (delete a user to revoke it).
 */
export async function createRelayPairOnLocalTurnServer(
  transport: "udp" | "tcp" | "tls",
  { nonceLifetime }: { nonceLifetime?: number } = {},
) {
  let clockOffsetMs = 0;
  const credentials: Record<string, string> = {
    [TURN_TEST_USERNAME]: TURN_TEST_PASSWORD,
  };
  const server = await createLocalTurnServer(
    getHostAddresses(true, false)[0]!,
    {
      tls: transport === "tls",
      credentials,
      nonceLifetime,
      now: () => Date.now() + clockOffsetMs,
    },
  );
  const options = {
    ...localTurnOptions(server),
    turnServer: transport === "tls" ? server.tlsAddress! : server.address!,
    turnTransport: transport,
    turnTlsOptions:
      transport === "tls" ? getLocalTurnClientTlsOptions() : undefined,
  };
  const a = createTestConnection(true, options);
  const b = createTestConnection(false, options);
  const close = async () => {
    await Promise.allSettled([a.close(), b.close()]);
    await server.close();
  };
  try {
    await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
    exchangeIceCredentials(a, b);
    await deliverLocalCandidates(a, b, { endOfCandidates: true });
    await deliverLocalCandidates(b, a, { endOfCandidates: true });
    await Promise.all([a.connect(), b.connect()]);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    a,
    b,
    credentials,
    advanceServerClock: (ms: number) => {
      clockOffsetMs += ms;
    },
    close,
  };
}

/** Internal ChannelBind state of a TURN client. */
function turnChannels(turn: TurnProtocol) {
  return Object.values(
    (
      turn as unknown as {
        channelByAddr: Record<string, { number: number; refreshAt: number }>;
      }
    ).channelByAddr,
  );
}

/**
 * Arrange: make every channel of `turn` due for refresh, so the next data
 * sent on it issues an authenticated ChannelBind first.
 */
export function makeTurnChannelsDue(turn: TurnProtocol) {
  const channels = turnChannels(turn);
  for (const channel of channels) channel.refreshAt = 0;
  return channels;
}

/**
 * Arrange: record the TURN requests `turn` makes from now on. `calls` are
 * the operations (requestWithRetry), `attempts` each transaction they sent
 * with its outcome: "success", the ERROR-CODE, or "error" for anything else.
 * `idle()` waits until no recorded call is running: ICE checks sent beside
 * the test make requests too, so compare the two only after it.
 */
export function recordTurnRequests(turn: TurnProtocol) {
  const calls: methods[] = [];
  const running = new Set<Promise<void>>();
  const attempts: { method: methods; result: "success" | "error" | number }[] =
    [];
  const request = turn.request.bind(turn);
  turn.request = async (...args: Parameters<TurnProtocol["request"]>) => {
    const method = args[0].messageMethod;
    try {
      const result = await request(...args);
      attempts.push({ method, result: "success" });
      return result;
    } catch (error) {
      attempts.push({
        method,
        result:
          error instanceof TransactionFailed
            ? error.response.getAttributeValue("ERROR-CODE")[0]
            : "error",
      });
      throw error;
    }
  };
  const requestWithRetry = turn.requestWithRetry.bind(turn);
  turn.requestWithRetry = (
    ...args: Parameters<TurnProtocol["requestWithRetry"]>
  ) => {
    calls.push(args[0].messageMethod);
    const call = requestWithRetry(...args);
    const settled = call.then(
      () => void running.delete(settled),
      () => void running.delete(settled),
    );
    running.add(settled);
    return call;
  };
  return {
    idle: async () => {
      while (running.size > 0) await Promise.all(running);
    },
    calls: (method: methods) => calls.filter((value) => value === method),
    attempts: (method: methods) =>
      attempts
        .filter((attempt) => attempt.method === method)
        .map((attempt) => attempt.result),
  };
}
// --- multiple STUN / TURN servers ---

/**
 * Shared Arrange: a local STUN server that records the source address of
 * every Binding request it receives.
 */
export async function createCountingStunServer(host: string) {
  const server = await createLocalStunServer(host);
  const bindingRequests: Address[] = [];
  const { protocol } = server;
  const handleDatagram = protocol.handleDatagram.bind(protocol);
  protocol.handleDatagram = (input) => {
    const message = parseMessage(input.data);
    if (
      message?.messageMethod === methods.BINDING &&
      message.messageClass === classes.REQUEST
    ) {
      bindingRequests.push(input.remoteAddress);
    }
    return handleDatagram(input);
  };
  return Object.assign(server, { bindingRequests });
}

/**
 * Shared Arrange: a UDP STUN server that answers every Binding request with
 * `mapped` as the XOR-MAPPED-ADDRESS (a NAT that maps per destination), and
 * records the source address of each request.
 */
export async function createFixedMappingStunServer(
  host: string,
  mapped: Address,
) {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, host, () => resolve()));
  const bindingRequests: Address[] = [];
  socket.on("message", (data, remote) => {
    const request = parseMessage(data);
    if (
      request?.messageMethod !== methods.BINDING ||
      request.messageClass !== classes.REQUEST
    ) {
      return;
    }
    bindingRequests.push([remote.address, remote.port]);
    const response = new Message(
      methods.BINDING,
      classes.RESPONSE,
      request.transactionId,
    ).setAttribute("XOR-MAPPED-ADDRESS", mapped);
    socket.send(response.bytes, remote.port, remote.address);
  });
  return {
    address: [host, socket.address().port] as Address,
    bindingRequests,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

/** An Allocate request a counting TURN server received. */
export type AllocateRequestRecord = {
  transport: "udp" | "tcp" | "tls";
  /** USERNAME of the request; undefined for the first, unauthenticated one. */
  username?: string;
};

/**
 * Shared Arrange: a local TURN server (see {@link createLocalTurnServer})
 * that records every Allocate request it receives, with the transport it
 * arrived over and its USERNAME. With `credentials` it authenticates only
 * those users, so an Allocate with another server's credential gets 401.
 */
export async function createCountingTurnServer(
  host: string,
  options: Parameters<typeof createLocalTurnServer>[1] = {},
) {
  const server = await createLocalTurnServer(host, options);
  const allocateRequests: AllocateRequestRecord[] = [];
  const protocol = server.protocol as unknown as {
    handleAllocateRequest: (
      input: { transport: AllocateRequestRecord["transport"] },
      message: Message,
      now: number,
    ) => unknown;
  };
  const handleAllocateRequest = protocol.handleAllocateRequest.bind(protocol);
  protocol.handleAllocateRequest = (input, message, now) => {
    allocateRequests.push({
      transport: input.transport,
      username: message.getAttributeValue("USERNAME"),
    });
    return handleAllocateRequest(input, message, now);
  };
  return Object.assign(server, { allocateRequests });
}

/** TURN options entry of a local test server for `IceOptions.turnServers`. */
export function localTurnServerEntry(
  server: Awaited<ReturnType<typeof createLocalTurnServer>>,
  {
    username = TURN_TEST_USERNAME,
    password = TURN_TEST_PASSWORD,
    transport = "udp",
  }: {
    username?: string;
    password?: string;
    transport?: "udp" | "tcp" | "tls";
  } = {},
) {
  return {
    address: transport === "tls" ? server.tlsAddress! : server.address!,
    username,
    password,
    transport,
  };
}

/** Server-reflexive candidates of `connection`. */
export function localReflexiveCandidates(connection: Connection) {
  return connection.localCandidates.filter(
    (candidate) => candidate.type === "srflx",
  );
}

/**
 * Where connect() of the agent under test waits when its generation ends:
 * - `empty`: an empty check list after end-of-candidates (the wait for an
 *   incoming check).
 * - `scheduling`: the scheduling loop, remote end-of-candidates not received.
 * - `completion`: the wait for the check list result, its only pair checking
 *   a UDP address that never answers.
 * - `lite`: an ICE-lite agent waiting for the peer's nomination.
 */
export type ConnectWaitPhase = "empty" | "scheduling" | "completion" | "lite";

/**
 * Shared Arrange: host-only UDP agents (a = controlling, never started) whose
 * `b.connect()` waits in `phase`. `connecting` settles with that connect()'s
 * outcome and duration; `cleanup` closes both agents and the silent socket.
 */
export async function startConnectWaitingIn(phase: ConnectWaitPhase) {
  const options: Partial<IceOptions> = {
    useIpv6: false,
    stunServer: undefined,
    incomingCheckTimeout: 30,
  };
  const a = createTestConnection(true, options);
  const b = createTestConnection(false, {
    ...options,
    iceLite: phase === "lite",
  });
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;

  let silent: dgram.Socket | undefined;
  if (phase === "completion") {
    // A bound socket that reads and never answers: the check retransmits.
    const host = b.localCandidates[0].host;
    silent = dgram.createSocket("udp4");
    silent.on("message", () => {});
    await new Promise<void>((resolve) => silent!.bind(0, host, resolve));
    const { port } = silent.address();
    b.remoteCandidates = [
      new Candidate("silent", 1, "udp", 1_000, host, port, "host"),
    ];
  } else if (phase !== "scheduling") {
    b.remoteCandidates = [];
  }

  const connecting = timeSettle(b.connect());
  await new Promise((resolve) => setTimeout(resolve, 100));
  const cleanup = async () => {
    await Promise.all([a.close(), b.close()]);
    silent?.close();
  };
  return { a, b, connecting, cleanup };
}

/**
 * Shared Arrange: end the generation of the agents of `startConnectWaitingIn`.
 * `end` is "local" (both restart and gather again) or "remote" (only a
 * restarts and gathers; b drops its remote generation and keeps its own
 * credentials and candidates). Nothing is exchanged yet (see
 * `exchangeGeneration`), so b expects more remote candidates meanwhile.
 */
export async function restartGeneration(
  a: Connection,
  b: Connection,
  end: "local" | "remote",
) {
  await a.restart();
  if (end === "local") {
    await b.restart();
    await b.gatherCandidates();
  } else {
    b.restartRemote();
  }
  await a.gatherCandidates();
}

/** Shared Arrange: every state `connection` announces from now on. */
export function recordConnectionStates(connection: Connection) {
  const states: string[] = [];
  connection.stateChanged.subscribe((state) => {
    states.push(state);
  });
  return states;
}

/** Shared Arrange: exchange candidates and credentials of a new generation. */
export function exchangeGeneration(a: Connection, b: Connection) {
  b.remoteCandidates = a.localCandidates;
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;
  a.remoteCandidates = b.localCandidates;
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
}

/**
 * Shared Arrange: a full (controlling) agent and an ICE-lite agent on host
 * UDP candidates. The full agent knows every candidate of the lite one; the
 * lite one knows the full agent's credentials but none of its candidates, so
 * its check list starts empty and only the full agent's checks can fill it.
 */
export async function createLiteAgentWithoutPeerCandidates(
  incomingCheckTimeout: number,
) {
  const options: Partial<IceOptions> = {
    useIpv6: false,
    stunServer: undefined,
    incomingCheckTimeout,
  };
  const full = createTestConnection(true, options);
  const lite = createTestConnection(false, { ...options, iceLite: true });
  await Promise.all([full.gatherCandidates(), lite.gatherCandidates()]);
  lite.remoteCandidates = [];
  lite.remoteUsername = full.localUsername;
  lite.remotePassword = full.localPassword;
  full.remoteCandidates = lite.localCandidates;
  full.remoteUsername = lite.localUsername;
  full.remotePassword = lite.localPassword;
  return { full, lite };
}

/**
 * Shared Arrange: as `createLiteAgentWithoutPeerCandidates`, but the lite
 * agent's gathering has only just started (no socket is open yet), and the
 * full agent learns its candidates once `gathering` settles (it does not
 * connect unless the test calls `full.connect()`).
 */
export async function createLiteAgentStillGathering(
  incomingCheckTimeout: number,
  /** Options of the lite agent only (e.g. no address family: no socket). */
  liteOptions: Partial<IceOptions> = {},
) {
  const options: Partial<IceOptions> = {
    useIpv6: false,
    stunServer: undefined,
    incomingCheckTimeout,
  };
  const full = createTestConnection(true, options);
  const lite = createTestConnection(false, {
    ...options,
    iceLite: true,
    ...liteOptions,
  });
  await full.gatherCandidates();
  lite.remoteCandidates = [];
  lite.remoteUsername = full.localUsername;
  lite.remotePassword = full.localPassword;
  const gathering = lite.gatherCandidates().then(() => {
    full.remoteCandidates = lite.localCandidates;
    full.remoteUsername = lite.localUsername;
    full.remotePassword = lite.localPassword;
  });
  return { full, lite, gathering };
}

// --- semi-aggressive nomination / renomination ---

/**
 * Shared Arrange: two agents over real loopback sockets with two host paths
 * each (a = controlling), credentials and candidates exchanged with
 * end-of-candidates. `options` applies to both (e.g. `renomination: true`);
 * `remoteRenomination` marks that each one saw the other advertise
 * renomination, as the webrtc layer does from `a=ice-options`.
 */
export async function createSelectionPair({
  options = {},
  remoteRenomination = false,
}: {
  options?: Partial<IceOptions>;
  remoteRenomination?: boolean;
} = {}) {
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    additionalHostAddresses: ["127.0.0.1"],
    ...options,
  };
  const a = createTestConnection(true, shared);
  const b = createTestConnection(false, shared);
  a.remoteRenomination = remoteRenomination;
  b.remoteRenomination = remoteRenomination;
  await inviteAccept(a, b);
  return { a, b };
}

/** A STUN request an agent sent, as `recordSentRequests` keeps it. */
export type SentRequest = {
  address: Address;
  useCandidate: boolean;
  /** The NOMINATION value, when the request carried one. */
  nomination?: number;
  controlling: boolean;
};

/** Arrange: record every STUN request `connection`'s sockets send from now on. */
export function recordSentRequests(connection: Connection) {
  const sent: SentRequest[] = [];
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    const original = protocol.request.bind(protocol);
    protocol.request = ((
      message: Message,
      address: Address,
      ...rest: unknown[]
    ) => {
      const keys = message.attributesKeys;
      sent.push({
        address,
        useCandidate: keys.includes("USE-CANDIDATE"),
        nomination: keys.includes("NOMINATION")
          ? message.getAttributeValue("NOMINATION")
          : undefined,
        controlling: keys.includes("ICE-CONTROLLING"),
      });
      return (original as (...args: unknown[]) => unknown)(
        message,
        address,
        ...rest,
      );
    }) as typeof protocol.request;
  }
  return sent;
}

/** The selected pairs of `a` and `b` are the same path (one 5-tuple seen from both ends). */
export function selectSamePath(a: Connection, b: Connection) {
  const pa = a.nominated;
  const pb = b.nominated;
  if (!pa || !pb) return false;
  return (
    pa.localCandidate.host === pb.remoteAddr[0] &&
    pa.localCandidate.port === pb.remoteAddr[1] &&
    pb.localCandidate.host === pa.remoteAddr[0] &&
    pb.localCandidate.port === pa.remoteAddr[1]
  );
}

/**
 * Shared Arrange: a controlling agent `a` with a host and a TURN relay
 * candidate, and a controlled host-only agent `b`. The host ↔ host pair
 * outranks the relay one, but the requests of both agents on it wait
 * (unsent, cancellable) until `open()`: the agents select the relay pair
 * first, while `b`'s check of the host pair is still in flight. With
 * `drop`, those requests are lost instead (they time out at once), so both
 * agents' checks of the host pair fail before `open()`. `nomination` /
 * `nominationDelayMs` set `IceOptions` of both agents.
 */
export async function createDelayedPreferredPathPair({
  renomination = false,
  drop = false,
  nomination,
  nominationDelayMs,
}: {
  renomination?: boolean;
  drop?: boolean;
  nomination?: IceOptions["nomination"];
  nominationDelayMs?: number;
} = {}) {
  const host = "127.0.0.1";
  const server = await createLocalTurnServer(host);
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    interfaceAddresses: { udp4: host },
    renomination,
    nomination,
    nominationDelayMs,
  };
  const a = createTestConnection(true, {
    ...shared,
    ...localTurnOptions(server),
    forceTurn: false,
  });
  const b = createTestConnection(false, shared);
  a.remoteRenomination = renomination;
  b.remoteRenomination = renomination;
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);

  let isOpen = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = () => {
      isOpen = true;
      resolve();
    };
  });
  const hostOf = (connection: Connection) =>
    connection.localCandidates.find((candidate) => candidate.type === "host")!;
  const hold = (connection: Connection, peer: Candidate) => {
    for (const protocol of (connection as unknown as { protocols: Protocol[] })
      .protocols) {
      if (protocol.localCandidate?.type !== "host") continue;
      const original = protocol.request.bind(protocol);
      protocol.request = (async (
        message: Message,
        address: Address,
        integrityKey?: Buffer,
        options?: TransactionRequestOptions,
      ) => {
        if (address[0] === peer.host && address[1] === peer.port) {
          if (drop && !isOpen) {
            // An error, not silence: the check fails before the relay connects.
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw new TransactionFailed(
              new Message(methods.BINDING, classes.ERROR).setAttribute(
                "ERROR-CODE",
                [400, "scripted"],
              ),
              address,
            );
          }
          const signal = options?.signal;
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(new TransactionCancelled());
            if (signal?.aborted) return abort();
            signal?.addEventListener("abort", abort, { once: true });
            void opened.then(() => {
              signal?.removeEventListener("abort", abort);
              resolve();
            });
          });
        }
        return original(message, address, integrityKey, options);
      }) as typeof protocol.request;
    }
  };
  hold(a, hostOf(b));
  hold(b, hostOf(a));
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });

  /** `connection` selected the host ↔ host pair. */
  const selectsPreferred = (connection: Connection) =>
    connection.nominated?.localCandidate.type === "host" &&
    connection.nominated.remoteCandidate.type === "host";
  /** `connection`'s host ↔ host pair. */
  const preferredPair = (connection: Connection) =>
    connection.checkList.find(
      (pair) =>
        pair.localCandidate.type === "host" &&
        pair.remoteCandidate.type === "host",
    )!;
  /** `connection`'s relay pair (a's relay candidate ↔ b's host). */
  const relayPair = (connection: Connection) =>
    connection.checkList.find(
      (pair) =>
        pair.localCandidate.type === "relay" ||
        pair.remoteCandidate.type === "relay",
    )!;
  return {
    a,
    b,
    open,
    selectsPreferred,
    preferredPair,
    relayPair,
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
      await server.close();
    },
  };
}

// --- failover of the selected pair (FailoverMonitor) ---

/** One request a FailoverPathProtocol sent. */
export type FailoverRequest = {
  message: Message;
  addr: Address;
  /** `Date.now()` when it was sent. */
  at: number;
  useCandidate: boolean;
  nomination?: number;
  controlling: boolean;
  /** Settled (answered, timed out, or cancelled by its signal). */
  done: boolean;
  cancelled: boolean;
  /** A response came back. */
  answered: boolean;
};

/** Total wait (ms) of a mock transaction, as `Transaction` waits. */
function transactionWaitMs(options: TransactionRequestOptions) {
  const { retransmissions = 0, responseTimeout = 50 } = options;
  // The fixed interval: the response timeout is the whole deadline.
  if (options.retransmitInterval !== undefined) return responseTimeout;
  // 1 + 2 + 4 ... waits
  return responseTimeout * (2 ** (retransmissions + 1) - 1);
}

/**
 * Mock Protocol for failover tests: a request to a reachable remote address
 * is answered at once; one to an unreachable address (`down`) times out as
 * a transaction does (the response timeout per transmission, doubling), or
 * is cancelled by its signal.
 */
export class FailoverPathProtocol implements Protocol {
  type: string;
  localCandidate: Candidate;
  onRequestReceived = new Event<[Message, any, Buffer]>();
  onDataReceived = new Event<[Buffer, Address]>();
  /** See `Protocol.onPathBroken` (`createFailoverHarness().breakPath`). */
  onPathBroken = new Event<[Address | undefined, Error]>();
  readonly requests: FailoverRequest[] = [];
  /** Unreachable remote ports; `"all"`: the whole socket is cut off. */
  readonly unreachable = new Set<number | "all">();
  /** The peer answers this long (ms) after a request; one slower than the response timeout times out. */
  responseDelayMs = 0;
  dropRequest?: (request: FailoverRequest) => boolean;
  /** Nominations (USE-CANDIDATE / NOMINATION) wait unanswered until `releaseNominations()`. */
  holdNominations = false;
  private readonly heldNominations: (() => void)[] = [];

  /** Let the held nominations through (answered now). */
  releaseNominations() {
    this.holdNominations = false;
    for (const release of this.heldNominations.splice(0)) release();
  }
  readonly request: Protocol["request"];

  constructor({
    type,
    candidateType,
    priority,
    port,
    transport = "udp",
  }: {
    type: string;
    candidateType: string;
    priority: number;
    port: number;
    transport?: "udp" | "tcp";
  }) {
    this.type = type;
    this.localCandidate = new Candidate(
      `local${port}`,
      1,
      transport,
      priority,
      "192.0.2.1",
      port,
      candidateType,
      undefined,
      undefined,
      transport === "tcp" ? "active" : undefined,
      0,
      undefined,
    );
    this.request = (async (
      message: Message,
      addr: Address,
      _integrityKey?: Buffer,
      options?: number | TransactionRequestOptions,
    ) => {
      const opts = typeof options === "object" ? options : {};
      const keys = message.attributesKeys;
      const entry: FailoverRequest = {
        message,
        addr,
        at: Date.now(),
        useCandidate: keys.includes("USE-CANDIDATE"),
        nomination: keys.includes("NOMINATION")
          ? message.getAttributeValue("NOMINATION")
          : undefined,
        controlling: keys.includes("ICE-CONTROLLING"),
        done: false,
        cancelled: false,
        answered: false,
      };
      this.requests.push(entry);
      try {
        if (
          this.holdNominations &&
          (entry.useCandidate || entry.nomination !== undefined)
        ) {
          await new Promise<void>((resolve, reject) => {
            this.heldNominations.push(resolve);
            opts.signal?.addEventListener(
              "abort",
              () => {
                entry.cancelled = true;
                reject(new TransactionCancelled());
              },
              { once: true },
            );
          });
        }
        const dropped = this.dropRequest?.(entry) ?? false;
        if (dropped || !this.reaches(addr)) {
          const wait = transactionWaitMs(opts);
          try {
            await delay(wait, opts.signal);
          } catch {
            entry.cancelled = true;
            throw new TransactionCancelled();
          }
          throw new TransactionTimeout();
        }
        if (this.responseDelayMs > 0) {
          const limit = transactionWaitMs(opts);
          try {
            await delay(Math.min(this.responseDelayMs, limit), opts.signal);
          } catch {
            entry.cancelled = true;
            throw new TransactionCancelled();
          }
          if (this.responseDelayMs > limit) throw new TransactionTimeout();
        }
        if (opts.signal?.aborted) {
          entry.cancelled = true;
          throw new TransactionCancelled();
        }
        entry.answered = true;
        return [new Message(methods.BINDING, classes.RESPONSE), addr];
      } finally {
        entry.done = true;
      }
    }) as Protocol["request"];
  }

  /** Requests to `addr` reach the peer. */
  reaches(addr: Address) {
    return !this.unreachable.has("all") && !this.unreachable.has(addr[1]);
  }

  /** Requests still in flight (live STUN transactions). */
  pending() {
    return this.requests.filter((request) => !request.done).length;
  }

  async sendStun() {}
  async sendData() {}
  async connectionMade() {}
  async close() {}
}

export const FAILOVER_HIGH = 2_000_000_000;
export const FAILOVER_MID = 1_000_000_000;
export const FAILOVER_LOW = 100;

/**
 * Shared Arrange for failover: an agent whose local sockets are
 * FailoverPathProtocols (`locals`, highest priority first by default: a
 * host socket and a TURN allocation) and whose remote candidates
 * (`remotes`, by priority) all arrive before the checks. The pair of the
 * first local and the first remote candidate is selected as the
 * scheduler / the peer would select it, and the consent checks start as
 * `connect()` starts them. Use with fake timers (and a fixed Math.random).
 *
 * - controlling: its check succeeds (semi-aggressive: with USE-CANDIDATE;
 *   renomination and regular nomination: then the nomination check).
 * - controlled: the peer nominates it with USE-CANDIDATE.
 * - `selectDirectly`: the pair is set as the selection without checks (an
 *   ICE-TCP selection).
 */
export async function createFailoverHarness({
  iceControlling = true,
  nomination = "semi-aggressive",
  renomination = false,
  remoteIsLite = false,
  locals = [
    { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
    { type: "turn", candidateType: "relay", priority: FAILOVER_LOW },
  ],
  remotes = [FAILOVER_HIGH],
  remoteTransports = [],
  selectDirectly = false,
  responseDelayMs = 0,
  failover,
  iceLite = false,
}: {
  iceControlling?: boolean;
  iceLite?: boolean;
  nomination?: "regular" | "semi-aggressive";
  renomination?: boolean;
  /** `IceOptions.failover` (thresholds). */
  failover?: IceOptions["failover"];
  remoteIsLite?: boolean;
  locals?: {
    type: string;
    candidateType: string;
    priority: number;
    transport?: "udp" | "tcp";
  }[];
  remotes?: number[];
  /** Transport of each remote candidate; unset: the first local's. */
  remoteTransports?: ("udp" | "tcp")[];
  selectDirectly?: boolean;
  /** Every socket's peer answers this long (ms) after a request, from the first check on. */
  responseDelayMs?: number;
} = {}) {
  const protocols = locals.map(
    (local, index) =>
      new FailoverPathProtocol({ ...local, port: 4000 + index }),
  );
  for (const protocol of protocols) protocol.responseDelayMs = responseDelayMs;
  const connection = new Connection(iceControlling, {
    nomination,
    renomination,
    failover,
    iceLite,
  });
  connection.remoteIsLite = remoteIsLite;
  connection.remoteRenomination = renomination;
  connection.remoteUsername = "remote";
  connection.remotePassword = "remote-password-0000000000";
  connection.localCandidatesEnd = true;
  const internals = connection as unknown as {
    protocols: Protocol[];
    ensureProtocol(protocol: Protocol): void;
    queryConsent(): void;
    switchRole(controlling: boolean): void;
    selection: {
      evaluate(): void;
      nominate(pair: CandidatePair): void;
      nominatingPair?: CandidatePair;
    };
    failover: { selected(pair: CandidatePair): void };
  };
  internals.protocols.push(...protocols);
  for (const protocol of protocols) internals.ensureProtocol(protocol);
  const states: { state: string; at: number }[] = [];
  connection.stateChanged.subscribe((state) => {
    states.push({ state, at: Date.now() });
  });

  const remoteCandidates = remotes.map((priority, index) => {
    const transport = remoteTransports[index] ?? locals[0].transport ?? "udp";
    return new Candidate(
      `remote${index}`,
      1,
      transport,
      priority,
      "192.0.2.2",
      5000 + index,
      "host",
      undefined,
      undefined,
      transport === "tcp" ? "passive" : undefined,
      undefined,
      undefined,
    );
  });
  for (const candidate of remoteCandidates) {
    await connection.addRemoteCandidate(candidate);
  }
  /** The pair of local socket `local` and remote candidate `remote` (indexes). */
  const pairOf = (local: number, remote = 0) =>
    connection.checkList.find(
      (pair) =>
        pair.protocol === protocols[local] &&
        pair.remoteCandidate === remoteCandidates[remote],
    )!;

  const selection = pairOf(0, 0);
  // A delayed answer arrives while the selecting check is in flight.
  const settle = () => vi.advanceTimersByTimeAsync(responseDelayMs * 2);
  if (selectDirectly) {
    selection.nominated = true;
    selection.updateState(CandidatePairState.SUCCEEDED);
    connection.nominated = selection;
    internals.failover.selected(selection);
  } else if (iceControlling) {
    selection.handle = connection.checkStart(selection);
    // Regular nomination waits for nominationDelayMs before its check.
    await vi.advanceTimersByTimeAsync(nomination === "regular" ? 1000 : 0);
    await settle();
  } else {
    connection.checkIncoming(
      createIncomingCheck(connection, { useCandidate: true }),
      selection.remoteAddr,
      selection.protocol,
    );
    await vi.advanceTimersByTimeAsync(0);
    await settle();
  }
  // (A reachable pair above it may have replaced the selection already.)
  if (!selection.nominated || !connection.nominated) {
    throw new Error("failover harness: the first pair was not selected");
  }
  // As connect() ends: consent freshness starts and the agent is connected.
  connection.state = "connected";
  internals.queryConsent();

  /** Requests sent to the remote address of `pair` on its socket, in order. */
  const requestsTo = (pair: CandidatePair) =>
    (pair.protocol as FailoverPathProtocol).requests.filter(
      (request) =>
        request.addr[0] === pair.remoteAddr[0] &&
        request.addr[1] === pair.remoteAddr[1],
    );
  /** Cut socket `local` off (every remote address), or only its path to `remote`. */
  const cut = (local: number, remote?: number) =>
    protocols[local].unreachable.add(
      remote === undefined ? "all" : remoteCandidates[remote].port,
    );
  /** Restore socket `local` (every path). */
  const restore = (local: number) => protocols[local].unreachable.clear();
  /**
   * Socket `local` reports its path to `remote` gone (a send error such as
   * ENETUNREACH), or every path of it when `remote` is undefined (its TURN
   * allocation is lost): `Protocol.onPathBroken`. With `cut` (default) the
   * path is cut off as well, as it is once the OS says so.
   */
  const breakPath = (
    local: number,
    remote?: number,
    { cut: alsoCut = true }: { cut?: boolean } = {},
  ) => {
    if (alsoCut) cut(local, remote);
    const error = Object.assign(new Error("send ENETUNREACH"), {
      code: "ENETUNREACH",
    });
    protocols[local].onPathBroken.execute(
      remote === undefined
        ? undefined
        : [remoteCandidates[remote].host, remoteCandidates[remote].port],
      error,
    );
  };
  /** Advance until `predicate` holds (or `limitMs` passed); returns the time it took. */
  const advanceUntil = async (predicate: () => boolean, limitMs: number) => {
    const start = Date.now();
    while (!predicate() && Date.now() - start < limitMs) {
      await vi.advanceTimersByTimeAsync(100);
    }
    return Date.now() - start;
  };
  /**
   * Cut socket `local` right after the selected pair's last check was
   * answered (the worst moment: the longest silence before the next one);
   * returns when it was cut.
   */
  const cutRightAfterAnswer = async (local: number, remote?: number) => {
    const answered = requestsTo(selection).length;
    await advanceUntil(
      () =>
        requestsTo(selection).length > answered &&
        !!requestsTo(selection).at(-1)?.answered,
      10_000,
    );
    cut(local, remote);
    return Date.now();
  };
  /** Trickle a remote candidate (UDP host); returns its index for `pairOf`. */
  const addRemote = async (priority: number) => {
    const index = remoteCandidates.length;
    const candidate = new Candidate(
      `remote${index}`,
      1,
      "udp",
      priority,
      "192.0.2.2",
      5000 + index,
      "host",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    remoteCandidates.push(candidate);
    await connection.addRemoteCandidate(candidate);
    return index;
  };
  /** The application data the peer sends on `pair`. */
  const receiveData = (pair: CandidatePair) =>
    (pair.protocol as FailoverPathProtocol).onDataReceived.execute(
      Buffer.from("data"),
      pair.remoteAddr,
    );
  /**
   * The peer keeps sending application data on `pair` every `everyMs` (its
   * media still arrives); returns the function that stops it.
   */
  const keepReceiving = (pair: CandidatePair, everyMs = 200) => {
    const timer = setInterval(() => receiveData(pair), everyMs);
    return () => clearInterval(timer);
  };
  /** The peer (controlling) nominates `pair`: USE-CANDIDATE, or a NOMINATION value. */
  const receiveNomination = (pair: CandidatePair, value?: number) =>
    connection.checkIncoming(
      createIncomingCheck(
        connection,
        value === undefined ? { useCandidate: true } : { nomination: value },
      ),
      pair.remoteAddr,
      pair.protocol,
    );
  return {
    connection,
    protocols,
    selection,
    states,
    pairOf,
    requestsTo,
    cut,
    restore,
    advanceUntil,
    breakPath,
    cutRightAfterAnswer,
    receiveData,
    keepReceiving,
    receiveNomination,
    addRemote,
    switchRole: (controlling: boolean) => internals.switchRole(controlling),
    /** Re-evaluate the selection, as the outcome of any other check does. */
    evaluateSelection: () => internals.selection.evaluate(),
    /** Send the separate nominating check of `pair`. */
    nominate: (pair: CandidatePair) => internals.selection.nominate(pair),
    /** The pair whose separate nominating check is in flight. */
    nominatingPair: () => internals.selection.nominatingPair,
    /** Every request still in flight on every socket. */
    pending: () =>
      protocols.reduce((sum, protocol) => sum + protocol.pending(), 0),
    /** Every request sent on every socket. */
    requests: () => protocols.flatMap((protocol) => protocol.requests),
  };
}

/** Where the alternative path of a failover matrix cell is, against the selected pair. */
export type FailoverMatrixPhase =
  | "other-socket-lower"
  | "other-socket-upper"
  | "same-socket-lower"
  | "same-socket-upper";

/**
 * Shared Arrange for the failover matrix: a failover harness whose first
 * pair (local 0, remote 0) is selected and whose alternative path `alt` sits
 * where `phase` says (another local socket or another remote address on the
 * selected socket, below or above the selection). With `altDownMs` > 0 the
 * alternative path is unreachable from before the selection (the harness
 * always selects pair (0, 0), so `cut` would come too late) and comes back
 * after that time; `restoreAlt()` brings it back at once.
 */
export async function createFailoverMatrixCell({
  iceControlling,
  renomination,
  phase,
  altDownMs,
  deadNominee = false,
}: {
  iceControlling: boolean;
  renomination: boolean;
  phase: FailoverMatrixPhase;
  altDownMs: number;
  /** Add a lowest-priority socket that reaches nothing (see `nominateDead`). */
  deadNominee?: boolean;
}) {
  const layout = {
    "other-socket-lower": {
      locals: [
        { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
        { type: "turn", candidateType: "relay", priority: FAILOVER_LOW },
      ],
      remotes: [FAILOVER_HIGH],
      alt: [1, 0],
    },
    "other-socket-upper": {
      locals: [
        { type: "stun", candidateType: "host", priority: FAILOVER_MID },
        { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
      ],
      remotes: [FAILOVER_HIGH],
      alt: [1, 0],
    },
    "same-socket-lower": {
      locals: [
        { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
      ],
      remotes: [FAILOVER_HIGH, FAILOVER_LOW],
      alt: [0, 1],
    },
    "same-socket-upper": {
      locals: [
        { type: "stun", candidateType: "host", priority: FAILOVER_HIGH },
      ],
      remotes: [FAILOVER_MID, FAILOVER_HIGH],
      alt: [0, 1],
    },
  }[phase];
  const [altLocal, altRemote] = layout.alt;
  const altPort = 5000 + altRemote;
  let altDown = altDownMs > 0;
  const reaches = FailoverPathProtocol.prototype.reaches;
  const spy = vi
    .spyOn(FailoverPathProtocol.prototype, "reaches")
    .mockImplementation(function (this: FailoverPathProtocol, addr: Address) {
      if (
        altDown &&
        this.localCandidate.port === 4000 + altLocal &&
        addr[1] === altPort
      ) {
        return false;
      }
      return reaches.call(this, addr);
    });
  const h = await createFailoverHarness({
    iceControlling,
    renomination,
    locals: deadNominee
      ? [
          ...layout.locals,
          { type: "turn", candidateType: "relay", priority: 1 },
        ]
      : layout.locals,
    remotes: layout.remotes,
  });
  const deadLocal = layout.locals.length;
  if (deadNominee) h.cut(deadLocal);
  if (altDown) {
    setTimeout(() => {
      altDown = false;
    }, altDownMs);
  }
  return {
    h,
    alt: h.pairOf(altLocal, altRemote),
    restoreAlt: () => {
      altDown = false;
    },
    /** Put a nomination in flight that nobody answers (`deadNominee`). */
    nominateDead: () => {
      h.protocols[deadLocal].holdNominations = true;
      h.nominate(h.pairOf(deadLocal, 0));
    },
    /** Cut the selected path (local 0 to remote 0) only. */
    cutSelected: () => h.cut(0, 0),
    close: async () => {
      await h.connection.close();
      spy.mockRestore();
    },
  };
}

/**
 * Shared Arrange: a controlling agent `a` with host and TURN relay
 * candidates and a controlled host-only agent `b` (both full ICE, default
 * semi-aggressive nomination or renomination), candidates exchanged and
 * connected over real sockets. `cutHostPath()` cuts every host ↔ host path
 * in both directions (requests time out, responses and data are dropped),
 * while `a`'s relay still reaches `b`'s host sockets. `loseHostRoute()`
 * cuts the same paths, but as a network interface of `a` that went away:
 * the OS rejects `a`'s datagrams to `b`'s host candidates with ENETUNREACH
 * (reported to a send with `confirm`), and `b`'s never arrive.
 */
export async function createFailoverRealPair({
  renomination = false,
}: {
  renomination?: boolean;
} = {}) {
  const host = multiNicSafeLoopbackHost;
  const server = await createLocalTurnServer(host);
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    renomination,
    interfaceAddresses: { udp4: host },
  };
  const a = createTestConnection(true, {
    ...shared,
    ...localTurnOptions(server),
    forceTurn: false,
  });
  const b = createTestConnection(false, shared);
  a.remoteRenomination = renomination;
  b.remoteRenomination = renomination;
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });

  let cut = false;
  let routeLost = false;
  const hostsOf = (connection: Connection) =>
    connection.localCandidates.filter((candidate) => candidate.type === "host");
  const hostProtocolsOf = (connection: Connection) =>
    (connection as unknown as { protocols: Protocol[] }).protocols.filter(
      (protocol) => protocol.localCandidate?.type === "host",
    );
  const toHostOf = (peer: Connection) => (address: Address) =>
    hostsOf(peer).some(
      (candidate) =>
        candidate.host === address[0] && candidate.port === address[1],
    );
  const block = (
    connection: Connection,
    peer: Connection,
    active: () => boolean,
  ) => {
    const toPeerHost = toHostOf(peer);
    const blocked = (address: Address) => active() && toPeerHost(address);
    for (const protocol of hostProtocolsOf(connection)) {
      const request = protocol.request.bind(protocol);
      protocol.request = (async (
        message: Message,
        address: Address,
        integrityKey?: Buffer,
        options?: TransactionRequestOptions,
      ) => {
        if (!blocked(address)) {
          return request(message, address, integrityKey, options);
        }
        // Lost on the way: the transaction times out (or is cancelled).
        const wait = transactionWaitMs(options ?? {});
        try {
          await delay(wait, options?.signal);
        } catch {
          throw new TransactionCancelled();
        }
        throw new TransactionTimeout();
      }) as typeof protocol.request;
      const sendStun = protocol.sendStun.bind(protocol);
      protocol.sendStun = async (message, address) => {
        if (blocked(address)) return;
        return sendStun(message, address);
      };
      const sendData = protocol.sendData.bind(protocol);
      protocol.sendData = async (data, address) => {
        if (blocked(address)) return;
        return sendData(data, address);
      };
    }
  };
  block(a, b, () => cut);
  block(b, a, () => cut || routeLost);
  // `a`'s route to `b`'s host candidates is gone: the OS refuses the
  // datagram (an error a confirmed send sees) and nothing goes out.
  const toPeerHost = toHostOf(b);
  for (const protocol of hostProtocolsOf(a)) {
    const transport = (protocol as StunProtocol).transport;
    const send = transport.send.bind(transport);
    transport.send = async (data, address, options) => {
      if (!routeLost || !address || !toPeerHost(address)) {
        return send(data, address, options);
      }
      if (!options?.confirm) return;
      throw Object.assign(new Error(`send ENETUNREACH ${address[0]}`), {
        code: "ENETUNREACH",
        syscall: "send",
      });
    };
  }

  /** `connection` selected a host ↔ host pair. */
  const selectsHostPath = (connection: Connection) =>
    connection.nominated?.localCandidate.type === "host" &&
    connection.nominated.remoteCandidate.type === "host";
  /** `connection` selected a pair through `a`'s relay. */
  const selectsRelayPath = (connection: Connection) =>
    connection.nominated?.localCandidate.type === "relay" ||
    connection.nominated?.remoteCandidate.port ===
      a.localCandidates.find((candidate) => candidate.type === "relay")?.port;
  return {
    a,
    b,
    selectsHostPath,
    selectsRelayPath,
    cutHostPath: () => {
      cut = true;
    },
    loseHostRoute: () => {
      routeLost = true;
    },
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
      await server.close();
    },
  };
}

/**
 * Shared Arrange: the live or the provisional checklist of a
 * `createNominationHarness`, behind the same operations, so one scenario
 * runs on both (they share `RegularNomination`).
 */
export function nominationChecklist(
  h: ReturnType<typeof createNominationHarness>,
  kind: "live" | "provisional",
) {
  if (kind === "provisional") h.stageProvisional();
  return {
    kind,
    /** Trickle a remote candidate and start its check; its pair, if one formed. */
    add: async (priority: number) => {
      if (kind === "provisional") return h.addProvisionalRemote(priority);
      const pair = await h.addRemote(priority);
      if (pair) h.check(pair);
      return pair;
    },
    endOfCandidates: () =>
      kind === "provisional"
        ? h.connection.addProvisionalRemoteCandidate(undefined)
        : h.connection.addRemoteCandidate(undefined),
    nominated: () =>
      kind === "provisional"
        ? h.connection.provisionalNominated
        : h.connection.nominated,
    /** The peer (controlling) nominates `pair` with USE-CANDIDATE. */
    receiveNomination: (pair: CandidatePair) =>
      kind === "provisional"
        ? h.receiveProvisionalNomination(pair)
        : h.receiveNomination(pair),
  };
}

// --- switching the selection by receiving state and RTT (SelectionController) ---

/** Pair priority of the equal-priority sockets of `createRttSwitchHarness`. */
export const RTT_SWITCH_PRIORITY = 1_000_000;

/**
 * Shared Arrange for `SelectionController`: a controlling failover harness
 * whose sockets are two TURN allocations of equal priority (the pairs to the
 * one remote candidate tie on priority), the pair of socket 0 selected, and
 * the RTT of each socket injected as the delay of its peer's answers
 * (`setRtt`, fake time). `liveness(pair)` is what the failover monitor knows
 * of a pair; `switchNominations(pair)` the nominating checks sent for it
 * (USE-CANDIDATE or NOMINATION) since the selection.
 */
export async function createRttSwitchHarness({
  renomination = false,
  locals = [
    {
      type: "turn",
      candidateType: "relay",
      priority: RTT_SWITCH_PRIORITY,
    },
    {
      type: "turn",
      candidateType: "relay",
      priority: RTT_SWITCH_PRIORITY,
    },
  ],
}: {
  renomination?: boolean;
  locals?: { type: string; candidateType: string; priority: number }[];
} = {}) {
  const h = await createFailoverHarness({
    renomination,
    locals,
    remotes: [FAILOVER_HIGH],
  });
  const selectedAt = h.requests().length;
  const failover = (
    h.connection as unknown as {
      failover: {
        livenessOf(pair: CandidatePair):
          | {
              lastReceived: number;
              missedSince?: number;
              responses: number;
            }
          | undefined;
      };
    }
  ).failover;
  return {
    ...h,
    /** The peer answers checks on socket `local` after `ms` (its RTT, fake time). */
    setRtt: (local: number, ms: number) => {
      h.protocols[local].responseDelayMs = ms;
    },
    liveness: (pair: CandidatePair) => failover.livenessOf(pair),
    /** Checks carrying a nomination (USE-CANDIDATE / NOMINATION) sent to `pair` after the first selection; consent checks of the selected pair carry one too. */
    switchNominations: (pair: CandidatePair) =>
      h
        .requestsTo(pair)
        .filter(
          (request) =>
            h.requests().indexOf(request) >= selectedAt &&
            (request.useCandidate || request.nomination !== undefined),
        ),
  };
}

/**
 * Shared Arrange: a controlling relay-only agent `a` (forceTurn) with two
 * TURN allocations of equal priority on one local TURN server, each reached
 * through its own UDP proxy, and a controlled agent `b` with one IPv4 host
 * candidate, connected over real sockets. `delay(index, ms)` delays every
 * datagram between `a` and the TURN server on allocation `index` (its proxy)
 * by `ms` each way; `relayIndexOf(connection)` is the allocation the
 * selection of `a` or `b` goes through.
 */
export async function createRttSwitchRealPair({
  renomination = false,
}: {
  renomination?: boolean;
} = {}) {
  const host = multiNicSafeLoopbackHost;
  const interfaceAddresses = { udp4: host };
  const server = await createLocalTurnServer(host);
  const proxies = [
    await createHeldUdpProxy(server.address!),
    await createHeldUdpProxy(server.address!),
  ];
  for (const proxy of proxies) proxy.release();
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    renomination,
    interfaceAddresses,
  };
  const a = createTestConnection(true, {
    ...shared,
    stunServer: undefined,
    forceTurn: true,
    turnServers: proxies.map((proxy) => ({
      address: proxy.address,
      username: TURN_TEST_USERNAME,
      password: TURN_TEST_PASSWORD,
      transport: "udp" as const,
    })),
  });
  const b = createTestConnection(false, {
    ...shared,
  });
  a.remoteRenomination = renomination;
  b.remoteRenomination = renomination;
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  await Promise.all([a.connect(), b.connect()]);

  const relays = a.localCandidates.filter(
    (candidate) => candidate.type === "relay",
  );
  /** The relay candidate of `a` the selection of `connection` uses (index in `relays`), or -1. */
  const relayIndexOf = (connection: Connection) => {
    const pair = connection.nominated;
    if (!pair) return -1;
    const candidate =
      connection === a ? pair.localCandidate : pair.remoteCandidate;
    return relays.findIndex(
      (relay) => relay.host === candidate.host && relay.port === candidate.port,
    );
  };
  /** The proxy of the allocation behind relay candidate `index` of `a`. */
  const proxyOf = (index: number) => {
    const relay = relays[index];
    const protocol = (a as unknown as { protocols: Protocol[] }).protocols.find(
      (protocol) =>
        protocol.localCandidate?.host === relay.host &&
        protocol.localCandidate?.port === relay.port,
    ) as unknown as { turn?: { server: Address } } | undefined;
    const server = protocol?.turn?.server;
    const proxy = proxies.find(
      (proxy) =>
        server &&
        proxy.address[0] === server[0] &&
        proxy.address[1] === server[1],
    );
    if (!proxy) throw new Error(`rtt switch: no proxy for relay ${index}`);
    return proxy;
  };
  /** `a`'s pair on relay candidate `index` (the peer has one host candidate). */
  const relayPairOf = (index: number) => {
    const relay = relays[index];
    const pair = a.checkList.find(
      (pair) =>
        pair.localCandidate.host === relay.host &&
        pair.localCandidate.port === relay.port,
    );
    if (!pair) throw new Error(`rtt switch: no pair for relay ${index}`);
    return pair;
  };
  return {
    a,
    b,
    relays,
    relayIndexOf,
    relayPairOf,
    /** Delay every datagram of relay `index` of `a` by `ms` each way. */
    delay: (index: number, ms: number) => proxyOf(index).setDelay(ms),
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
      for (const proxy of proxies) proxy.close();
      await server.close();
    },
  };
}

// --- checks a staged restart receives before its answer ---

/**
 * Shared Arrange: `a` (controlling) staged an ICE restart (its offer) and
 * `b`, which applied that offer, restarted and checked the staged ufrag
 * before its answer reached `a`. Like Firefox, `b` does not repeat a check
 * that succeeded: it is controlled and only waits for the nomination
 * (`bConnected`). Resolves once every check of `b` finished.
 * `incomingCheckTimeout` is 1 s.
 */
export async function createRestartCheckedBeforeAnswer(
  beforeBChecks?: (a: Connection) => void,
) {
  // A generation left without a pair fails after 1 s instead of waiting the
  // default 30 s for a check that the peer never repeats.
  const { a, b } = await createConnectedPair({ incomingCheckTimeout: 1 });
  const staged = {
    usernameFragment: "rstA",
    password: "restart-password-a-0000",
  };
  a.stageLocalCredentials(staged.usernameFragment, staged.password);
  beforeBChecks?.(a);
  await b.restart();
  await b.gatherCandidates();
  b.remoteUsername = staged.usernameFragment;
  b.remotePassword = staged.password;
  for (const candidate of a.localCandidates) {
    await b.addRemoteCandidate(
      remoteHostCandidate(candidate.port, candidate.host),
    );
  }
  await b.addRemoteCandidate(undefined);
  const bConnected = b.connect();
  // close() で終わる場合もあるので未処理の reject にしない。
  bConnected.catch(() => {});
  await waitUntil(
    () =>
      b.checkList.length > 0 &&
      b.checkList.every((pair) =>
        (
          [
            CandidatePairState.SUCCEEDED,
            CandidatePairState.FAILED,
          ] as CandidatePairState[]
        ).includes(pair.state),
      ),
  );
  return { a, b, staged, bConnected };
}

/**
 * Act helper: `a` applies the answer of `b` (ICE restart commit, as
 * `RTCIceTransport.commitLocalRestartIfStaged` does) with `committed` as the
 * live local credentials. The answer carries no candidate `a` can use, only
 * end-of-candidates (as Firefox's restart answer); `remoteUsername` defaults
 * to `b`'s current ufrag.
 */
export async function commitRestartWithoutCandidates(
  a: Connection,
  b: Connection,
  committed: { usernameFragment: string; password: string },
  remoteUsername = b.localUsername,
) {
  await a.restart();
  a.commitLocalCredentials(committed.usernameFragment, committed.password);
  await a.gatherCandidates();
  a.remoteUsername = remoteUsername;
  a.remotePassword = b.localPassword;
  await a.addRemoteCandidate(undefined);
  return a.connect();
}

/** Test-only observation of the checks `connection` carries into its next connect(). */
export function carriedCheckCount(connection: Connection) {
  const internals = connection as unknown as {
    carriedChecks: unknown[];
    endedStagedChecks?: { checks: unknown[] };
    earlyChecks: unknown[];
  };
  return (
    internals.carriedChecks.length +
    (internals.endedStagedChecks?.checks.length ?? 0) +
    internals.earlyChecks.length
  );
}

/**
 * Arrange helper: `count` checks for `a`'s staged ufrag from `senderUfrag`
 * (a remote generation the answer will not carry), each from its own address.
 */
export function injectStagedChecksFrom(
  a: Connection,
  stagedUfrag: string,
  senderUfrag: string,
  count: number,
  options: { useCandidate?: boolean; port?: (i: number) => number } = {},
) {
  const checklist = provisionalChecklistOf(a);
  const protocol = (a as unknown as { protocols: Protocol[] }).protocols[0];
  for (let i = 0; i < count; i++) {
    const message = new Message(methods.BINDING, classes.REQUEST);
    message
      .setAttribute("USERNAME", `${stagedUfrag}:${senderUfrag}`)
      .setAttribute("PRIORITY", 1);
    if (options.useCandidate) message.setAttribute("USE-CANDIDATE", null);
    checklist.checkIncoming(
      checklist.generation!,
      message,
      ["203.0.113.1", options.port?.(i) ?? 40000 + i],
      protocol,
    );
  }
}

/** Test-only observation of the checks the staged generation of `a` keeps for its commit. */
export function stagedChecks(a: Connection) {
  return provisionalGeneration(a)?.receivedChecks ?? [];
}

/**
 * Shared Arrange: `a` (controlled, renomination) staged an ICE restart; the
 * controlling peer `b`, which applied that offer and restarted, renominated
 * on its two host paths before its answer reached `a`: `nominations` lists
 * the NOMINATION value of each check in arrival order, by path (`0` / `1`,
 * `b`'s first and second socket). `b` never repeats a check, so only these
 * checks tell `a` the path `b` selected. `paths` are `b`'s addresses.
 */
export async function createRenominatedBeforeAnswer(
  nominations: { path: 0 | 1; value: number }[],
) {
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    additionalHostAddresses: ["127.0.0.1"],
    renomination: true,
    incomingCheckTimeout: 1,
  };
  const a = createTestConnection(false, shared);
  const b = createTestConnection(true, shared);
  a.remoteRenomination = true;
  b.remoteRenomination = true;
  await inviteAccept(a, b);
  await Promise.all([a.connect(), b.connect()]);
  const staged = {
    usernameFragment: "rstR",
    password: "restart-password-r-0000",
  };
  a.stageLocalCredentials(staged.usernameFragment, staged.password);
  await b.restart();
  await b.gatherCandidates();
  b.remoteUsername = staged.usernameFragment;
  b.remotePassword = staged.password;
  const bHosts = b.localCandidates.filter((c) => c.type === "host");
  const paths = [bHosts[0], bHosts[1]].map((c) => [c.host, c.port] as Address);
  const checklist = provisionalChecklistOf(a);
  const aProtocol = (a as unknown as { protocols: Protocol[] }).protocols[0];
  for (const { path, value } of nominations) {
    const message = new Message(methods.BINDING, classes.REQUEST);
    message
      .setAttribute("USERNAME", `${staged.usernameFragment}:${b.localUsername}`)
      .setAttribute("PRIORITY", 1)
      .setAttribute("ICE-CONTROLLING", BigInt(1))
      .setAttribute("NOMINATION", value);
    checklist.checkIncoming(
      checklist.generation!,
      message,
      paths[path],
      aProtocol,
    );
  }
  return { a, b, staged, paths };
}

/** The NOMINATION value each stored staged check of `a` carries, by sender address. */
export function stagedNominations(a: Connection) {
  return stagedChecks(a).map(([message, addr]) => ({
    addr,
    nomination: message.getAttributeValue("NOMINATION") as number | undefined,
  }));
}

/**
 * Shared Arrange / Act: `a` committed a restart that carried a staged check
 * (`createRestartCheckedBeforeAnswer`), started `connect()` and, while that
 * connect() still replays the carried check, `interrupt` ends the generation
 * (`restart()` or `restartRemote()`). Resolves with the interrupted connect()
 * (already settled) and `earlyChecksDone` right after it settled.
 */
export async function interruptCarriedReplay(
  interrupt: "restart" | "restartRemote",
) {
  const pair = await createRestartCheckedBeforeAnswer();
  const { a, b, staged } = pair;
  await a.restart();
  a.commitLocalCredentials(staged.usernameFragment, staged.password);
  await a.gatherCandidates();
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
  await a.addRemoteCandidate(undefined);
  // connect() は carried check の再生中に await で中断する。その間に世代を終わらせる。
  const interrupted = a.connect();
  if (interrupt === "restart") {
    void a.restart();
    await a.gatherCandidates();
  } else {
    a.restartRemote();
  }
  const outcome = await interrupted.then(
    () => "connected" as const,
    (error: Error) => error,
  );
  const internals = a as unknown as {
    earlyChecksDone: boolean;
    earlyChecks: unknown[];
  };
  return { ...pair, outcome, earlyChecksDone: internals.earlyChecksDone };
}

/**
 * Act helper: `b` restarts toward `a`'s current local credentials and
 * candidates and checks them (`b` keeps checking until `a` nominates); `a`
 * has not applied `b`'s new credentials yet. Resolves once `a` queued an early
 * check of `b`'s new generation, with the count queued.
 */
export async function checkNextGenerationBeforeAnswer(
  a: Connection,
  b: Connection,
) {
  await b.restart();
  await b.gatherCandidates();
  b.remoteUsername = a.localUsername;
  b.remotePassword = a.localPassword;
  for (const candidate of a.localCandidates) {
    await b.addRemoteCandidate(
      remoteHostCandidate(candidate.port, candidate.host),
    );
  }
  await b.addRemoteCandidate(undefined);
  const bConnected = b.connect();
  // close() で終わる場合もあるので未処理の reject にしない。
  bConnected.catch(() => {});
  const internals = a as unknown as { earlyChecks: unknown[] };
  await waitUntil(() => internals.earlyChecks.length > 0);
  return { bConnected, queued: internals.earlyChecks.length };
}

/**
 * Arrange helper: a Binding request for `stagedUfrag` from `senderUfrag`, as
 * a check the staged generation received.
 */
export function stagedCheckMessage(
  stagedUfrag: string,
  senderUfrag: string,
  { useCandidate = false } = {},
) {
  const message = new Message(methods.BINDING, classes.REQUEST);
  message
    .setAttribute("USERNAME", `${stagedUfrag}:${senderUfrag}`)
    .setAttribute("PRIORITY", 1);
  if (useCandidate) message.setAttribute("USE-CANDIDATE", null);
  return message;
}

/**
 * Arrange helper: a socket the commit closed (a TURN allocation an ICE
 * restart replaced): it is not among the agent's protocols any more.
 */
export function closedRelayProtocol(transport: "udp" | "tcp" = "udp") {
  return {
    localCandidate: { type: "relay", transport, tcptype: undefined },
  } as unknown as Protocol;
}

/**
 * Shared Arrange: an ICE-lite agent (it sends no triggered check) that knows
 * the peer's UDP candidate at `peer`, and a passive TCP socket of its own,
 * so a check from that address can arrive on TCP as well. `checkOnTcp`
 * delivers such a check.
 */
export function createLiteAgentWithUdpPeerAt(peer: Address) {
  const agent = createTestConnection(false, { iceLite: true });
  agent.remoteUsername = "peer";
  agent.remotePassword = "peer-password-0000000000";
  agent.remoteCandidates.push(
    new Candidate("udp1", 1, "udp", 100, peer[0], peer[1], "host"),
  );
  const tcpSocket = {
    localCandidate: new Candidate(
      "tcp1",
      1,
      "tcp",
      200,
      "192.0.2.10",
      9,
      "host",
      undefined,
      undefined,
      "passive",
    ),
  } as unknown as Protocol;
  const checkOnTcp = () =>
    agent.checkIncoming(
      stagedCheckMessage(agent.localUsername, "peer"),
      peer,
      tcpSocket,
    );
  return { agent, checkOnTcp };
}

/**
 * Shared Arrange: `a` commits `staged` with `checks` as the checks carried
 * into connect() (instead of those its staged generation received), and
 * applies `b`'s answer without candidates. The caller starts `a.connect()`.
 */
export async function commitWithCarriedChecks(
  a: Connection,
  b: Connection,
  staged: { usernameFragment: string; password: string },
  checks: [Message, Address, Protocol][],
) {
  await a.restart();
  a.commitLocalCredentials(staged.usernameFragment, staged.password);
  (a as unknown as { carriedChecks: unknown[] }).carriedChecks = checks;
  await a.gatherCandidates();
  a.remoteUsername = b.localUsername;
  a.remotePassword = b.localPassword;
  await a.addRemoteCandidate(undefined);
}

/**
 * Shared Arrange: `createProvisionalRestartPair` whose pranswer checklist
 * selected one path (the controlling `a` nominated it and the controlled `b`
 * accepted it), with each agent holding checks the peer's provisional
 * checklist sent. Neither agent checks again until its own final answer is
 * applied, so the agent that commits first learns the peer only from the
 * checks it received before the commit. `provisional` is the path as `a`
 * sees it (`a`'s local address, `b`'s address).
 */
export async function createPranswerCheckedBeforeFinalAnswer() {
  const pair = await createProvisionalRestartPair();
  const { a, b } = pair;
  await pair.startProvisional();
  await waitUntil(
    () =>
      a.provisionalNominated !== undefined &&
      b.provisionalNominated !== undefined &&
      stagedChecks(a).length > 0 &&
      stagedChecks(b).length > 0,
  );
  const nominated = a.provisionalNominated!;
  const provisional = {
    local: [nominated.localCandidate.host, nominated.localCandidate.port],
    remote: nominated.remoteAddr,
  };
  return { ...pair, provisional };
}

/**
 * Act helper: `connecting` settles within `ms` (a connect() that waits for a
 * check the peer never repeats would only fail after `incomingCheckTimeout`).
 */
export async function settlesWithin(connecting: Promise<unknown>, ms: number) {
  connecting.catch(() => {});
  return Promise.race([
    connecting.then(
      () => "connected" as const,
      () => "failed" as const,
    ),
    new Promise<"pending">((resolve) =>
      setTimeout(() => resolve("pending"), ms),
    ),
  ]);
}

/**
 * Arrange helper: `a` forgets the checks its staged generation received, as
 * if none of the peer's checks had reached it before the commit.
 */
export function forgetStagedChecks(a: Connection) {
  stagedChecks(a).length = 0;
}

// --- TURN failure propagation ---

/**
 * Shared Arrange: collect process-level `uncaughtException` /
 * `unhandledRejection` while a test runs (`dispose` unsubscribes).
 */
export function watchProcessErrors() {
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(error);
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return {
    errors,
    /** Let rejections that settle late (next ticks, short timers) surface. */
    flush: async (ms = 20) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    dispose: () => {
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    },
  };
}

/** How `createFaultyTurnTcpServer` misbehaves. */
export type FaultyTurnTcpMode =
  /** Nothing listens on the port: connect fails with ECONNREFUSED. */
  | "refuse"
  /** Accepts the connection but never answers. */
  | "blackhole"
  /** Resets (RST) every connection as soon as it is accepted. */
  | "rstOnConnect"
  /** Answers the Allocate with success, then resets the connection. */
  | "rstAfterAllocate"
  /** Answers the Allocate with success, then closes the connection (FIN). */
  | "endAfterAllocate"
  /** Answers every request with success after `ms`. */
  | { delayedResponse: number };

/**
 * Shared Arrange: a TURN TCP server on 127.0.0.1 failing as `mode` says.
 * A successful Allocate carries `lifetime` (seconds). Stopped by `close()`.
 */
export async function createFaultyTurnTcpServer(
  mode: FaultyTurnTcpMode,
  { lifetime = 600 }: { lifetime?: number } = {},
) {
  const requests: Message[] = [];
  const sockets = new Set<net.Socket>();
  const reply = (request: Message) => {
    const response = createTurnSuccessResponse(request);
    if (request.messageMethod === methods.ALLOCATE) {
      response.setAttribute("LIFETIME", lifetime);
    }
    return response.bytes;
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (mode === "rstOnConnect") {
      socket.resetAndDestroy();
      return;
    }
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      const { frames, rest } = splitTurnTcpFrames(
        Buffer.concat([buffer, data]),
      );
      buffer = rest;
      for (const frame of frames) {
        const request = parseMessage(frame);
        if (!request) continue;
        requests.push(request);
        if (mode === "blackhole") continue;
        if (typeof mode === "object") {
          setTimeout(() => {
            if (!socket.destroyed) socket.write(reply(request));
          }, mode.delayedResponse);
          continue;
        }
        socket.write(reply(request), () => {
          // The response reaches the client before the connection goes.
          setTimeout(() => {
            if (mode === "rstAfterAllocate") socket.resetAndDestroy();
            else socket.end();
          }, 20);
        });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  if (mode === "refuse") await stop();

  return {
    address: ["127.0.0.1", port] as Address,
    requests,
    sockets,
    close: stop,
  };
}

// --- Binding Request authentication (RFC 8445 §7.3) ---

/**
 * A Binding Request of a third party that knows no ICE credentials: USERNAME
 * `username` (no ":" by default), the highest PRIORITY and no
 * MESSAGE-INTEGRITY. `sign` adds MESSAGE-INTEGRITY with that key (a wrong
 * password), `attributes` adds e.g. ICE-CONTROLLING.
 */
export function forgedBindingRequest({
  username = "x",
  sign,
  method = methods.BINDING,
  attributes = [],
}: {
  username?: string;
  sign?: Buffer;
  method?: number;
  attributes?: [AttributeKey, unknown][];
} = {}) {
  const request = new Message(method as never, classes.REQUEST)
    .setAttribute("USERNAME", username)
    .setAttribute("PRIORITY", 0xffffffff);
  for (const [key, value] of attributes) request.setAttribute(key, value);
  if (sign) request.addMessageIntegrity(sign);
  return request.addFingerprint();
}

/** Snapshot of the state a forged check must not change on `connection`. */
export function iceStateSnapshot(connection: Connection) {
  return {
    selectedRemote: connection.nominated?.remoteAddr,
    iceControlling: connection.iceControlling,
    remoteCandidates: connection.remoteCandidates.length,
    prflxCandidates: connection.remoteCandidates.filter(
      (c) => c.type === "prflx",
    ).length,
    pairs: connection.checkList.length,
    earlyChecks: (connection as any).earlyChecks.length as number,
  };
}

/**
 * Shared Arrange: a third-party UDP socket on 127.0.0.1 aimed at the local
 * socket of `victim`'s selected pair (the attacker knows only that host
 * candidate's address and port). With `relayTo` the socket relays as the
 * SEC-01 attacker does: whatever `victim` sends it goes to `relayTo`'s
 * selected-pair socket and every answer back to `victim`. `fromVictim`
 * counts the datagrams `victim` sent to the socket (a triggered check, a
 * response, DTLS).
 */
export async function createThirdPartySocket(
  victim: Connection,
  { relayTo }: { relayTo?: Connection } = {},
) {
  const victimPair = victim.nominated!;
  const victimAddr: Address = [
    victimPair.localCandidate.host,
    victimPair.localCandidate.port,
  ];
  const peerAddr = relayTo
    ? ([
        relayTo.nominated!.localCandidate.host,
        relayTo.nominated!.localCandidate.port,
      ] as Address)
    : undefined;
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const fromVictim: Buffer[] = [];
  socket.on("message", (data, rinfo) => {
    if (rinfo.address === victimAddr[0] && rinfo.port === victimAddr[1]) {
      fromVictim.push(data);
      if (peerAddr) socket.send(data, peerAddr[1], peerAddr[0]);
    } else if (
      peerAddr &&
      rinfo.address === peerAddr[0] &&
      rinfo.port === peerAddr[1]
    ) {
      socket.send(data, victimAddr[1], victimAddr[0]);
    }
  });
  return {
    address: ["127.0.0.1", socket.address().port] as Address,
    fromVictim,
    send: (message: Message | Buffer) =>
      new Promise<void>((resolve, reject) =>
        socket.send(
          Buffer.isBuffer(message) ? message : message.bytes,
          victimAddr[1],
          victimAddr[0],
          (error) => (error ? reject(error) : resolve()),
        ),
      ),
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

// --- check list failure (check-list-before-candidates-end.test.ts) ---

/** An agent whose STUN server never answers and whose TURN proxy holds its datagrams. */
export async function createSlowServerAgent({
  turnPassword,
  incomingCheckTimeout,
  connectivityCheckTiming,
}: {
  /** A TURN password other than the server's (its allocation then fails with 401). */
  turnPassword?: string;
  incomingCheckTimeout?: number;
  connectivityCheckTiming?: IceOptions["connectivityCheckTiming"];
} = {}) {
  const host = getHostAddresses(true, false)[0]!;
  const stun = await createSilentUdpServer(host);
  const turn = await createLocalTurnServer(host);
  const proxy = await createHeldUdpProxy(turn.address!);
  const agent = createTestConnection(true, {
    ...proxiedTurnOptions(proxy),
    ...(turnPassword ? { turnPassword } : {}),
    ...(incomingCheckTimeout !== undefined ? { incomingCheckTimeout } : {}),
    ...(connectivityCheckTiming !== undefined
      ? { connectivityCheckTiming }
      : {}),
    forceTurn: false,
    stunServer: stun.address,
    stunGatherTimeout: 3,
    useIpv6: false,
    interfaceAddresses: { udp4: host },
  });
  return {
    agent,
    host,
    proxy,
    close: async () => {
      proxy.release();
      await agent.close();
      proxy.close();
      await turn.close();
      await stun.close();
    },
  };
}

export async function waitForHostCandidate(
  agent: ReturnType<typeof createTestConnection>,
) {
  await waitUntil(() =>
    agent.localCandidates.some(({ type }) => type === "host"),
  );
}

export async function checkAgainstRejectingPeer(
  agent: ReturnType<typeof createTestConnection>,
  host: string,
  { remoteEnd = true }: { remoteEnd?: boolean } = {},
) {
  agent.remoteUsername = "peer";
  agent.remotePassword = "peer-password";
  const peer = await createRejectingStunPeer(agent.remotePassword, host);
  await agent.addRemoteCandidate(
    Candidate.fromSdp(
      `1 1 udp 2130706431 ${peer.address[0]} ${peer.address[1]} typ host`,
    ),
  );
  if (remoteEnd) await agent.addRemoteCandidate(undefined);
  let settled = false;
  const connecting = agent.connect().finally(() => {
    settled = true;
  });
  connecting.catch(() => {});
  const allPairsFailed = () =>
    agent.candidatePairs.length > 0 &&
    agent.candidatePairs.every(
      ({ state }) => state === CandidatePairState.FAILED,
    );
  return { peer, connecting, settled: () => settled, allPairsFailed };
}

/**
 * Shared Arrange: two full-ICE loopback agents with gathered host candidates,
 * exchanged credentials and end-of-candidates. `options` applies to both and
 * `optionsB` overrides it for `b`.
 */
export async function createLoopbackCheckPair(
  options: Partial<IceOptions> = {},
  optionsB: Partial<IceOptions> = {},
) {
  const shared: Partial<IceOptions> = {
    useIpv6: false,
    stunServer: undefined,
    interfaceAddresses: { udp4: "127.0.0.1" },
    ...options,
  };
  const a = createTestConnection(true, shared);
  const b = createTestConnection(false, { ...shared, ...optionsB });
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  return {
    a,
    b,
    close: async () => {
      await Promise.allSettled([a.close(), b.close()]);
    },
  };
}

/**
 * Shared Arrange: fast connectivity-check timing for tests that wait for a failed check list.
 */
export const FAST_CONNECTIVITY_CHECK_TIMING = {
  intervalMs: 50,
  timeoutMs: 250,
} as const;

/**
 * Arrange: a NAT address-dependent filter on `connection`. An incoming check
 * from a remote endpoint is dropped until `connection` has sent a STUN
 * message to that endpoint; any outbound message to the endpoint opens the
 * mapping (as a real address-dependent NAT filter does).
 */
export function filterUntilSent(connection: Connection) {
  const sentByProtocol = new Map<Protocol, Set<string>>();
  const keyOf = (addr: Address) => `${addr[0]}:${addr[1]}`;
  const protocols = (connection as unknown as { protocols: Protocol[] })
    .protocols;
  for (const protocol of protocols) {
    const sent = new Set<string>();
    sentByProtocol.set(protocol, sent);
    const originalSendStun = protocol.sendStun.bind(protocol);
    protocol.sendStun = async (message, addr) => {
      sent.add(keyOf(addr));
      return originalSendStun(message, addr);
    };
    const execute = protocol.onRequestReceived.execute;
    protocol.onRequestReceived.execute = (...args) => {
      const addr = args[1] as Address;
      if (!sent.has(keyOf(addr))) return;
      execute(...args);
    };
  }
  return {
    /** Whether any socket of the connection has sent to `addr`. */
    sentTo: (addr: Address) =>
      protocols.some((protocol) =>
        sentByProtocol.get(protocol)?.has(keyOf(addr)),
      ),
    /** Whether any socket of the connection has sent a STUN message. */
    hasSent: () =>
      protocols.some(
        (protocol) => (sentByProtocol.get(protocol)?.size ?? 0) > 0,
      ),
  };
}

/**
 * Shared Arrange + Act of S2: both peers behind address-dependent NAT
 * filters, `b` starts `offsetMs` before `a`, and both lose every outgoing
 * STUN send for `burstMs` from the start (an initial loss burst). Returns
 * the settled `connect()` results, elapsed time and pair counters.
 */
export async function runBothFilteredLossBurst(
  options: Partial<IceOptions>,
  { offsetMs, burstMs }: { offsetMs: number; burstMs: number },
) {
  const { a, b, close } = await createLoopbackCheckPair(options);
  try {
    filterUntilSent(a);
    filterUntilSent(b);
    dropOutgoingStunFor(a, burstMs);
    dropOutgoingStunFor(b, burstMs);
    const startedAt = Date.now();
    const bConnecting = b.connect();
    bConnecting.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, offsetMs));
    const results = await Promise.allSettled([a.connect(), bConnecting]);
    const pairs = [...a.candidatePairs, ...b.candidatePairs];
    return {
      statuses: results.map((result) => result.status),
      states: [a.state, b.state],
      elapsedMs: Date.now() - startedAt,
      pairStates: pairs.map((pair) => pair.state),
      requestsSent: [a, b].map((connection) =>
        connection.candidatePairs.reduce(
          (sum, pair) => sum + pair.requestsSent,
          0,
        ),
      ),
      nominated: [a.nominated, b.nominated],
    };
  } finally {
    await close();
  }
}

/** Arrange: delay every outgoing STUN send of `connection` by `delayMs` (one-way path delay). */
export function delayOutgoingStun(connection: Connection, delayMs: number) {
  if (delayMs <= 0) return;
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    const originalSendStun = protocol.sendStun.bind(protocol);
    protocol.sendStun = async (message, addr) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return originalSendStun(message, addr);
    };
  }
}

/**
 * Arrange: drop every outgoing STUN send of `connection` for `durationMs`
 * from now (an initial packet-loss burst).
 */
export function dropOutgoingStunFor(
  connection: Connection,
  durationMs: number,
) {
  const deadline = Date.now() + durationMs;
  for (const protocol of (connection as unknown as { protocols: Protocol[] })
    .protocols) {
    const originalSendStun = protocol.sendStun.bind(protocol);
    protocol.sendStun = async (message, addr) => {
      if (Date.now() < deadline) return;
      return originalSendStun(message, addr);
    };
  }
}

/** Drops every check `connection` receives until `release()` (a peer behind a NAT before it applied the answer). */
export function dropIncomingChecks(connection: Connection) {
  let dropping = true;
  const protocols = (connection as unknown as { protocols: Protocol[] })
    .protocols;
  for (const protocol of protocols) {
    const execute = protocol.onRequestReceived.execute;
    protocol.onRequestReceived.execute = (...args) => {
      if (dropping) return;
      execute(...args);
    };
  }
  return {
    release: () => {
      dropping = false;
    },
  };
}

/** The controlled `a` is connecting while the controlling `b` drops its checks. */
export async function arrangeLateCheckingPeer(
  incomingCheckTimeout: number,
  options: Partial<IceOptions> = {},
) {
  // Keep the peer's source equal to its signalled address. On multi-NIC
  // hosts a route through another interface can create a new prflx pair
  // instead of triggering the failed one.
  const shared = {
    useIpv6: false,
    stunServer: undefined,
    interfaceAddresses: { udp4: "127.0.0.1" },
    connectivityCheckTiming: FAST_CONNECTIVITY_CHECK_TIMING,
    ...options,
  };
  const a = createTestConnection(false, { ...shared, incomingCheckTimeout });
  const b = createTestConnection(true, shared);
  await Promise.all([a.gatherCandidates(), b.gatherCandidates()]);
  exchangeIceCredentials(a, b);
  const drop = dropIncomingChecks(b);
  await deliverLocalCandidates(b, a, { endOfCandidates: true });
  await deliverLocalCandidates(a, b, { endOfCandidates: true });
  const startedAt = Date.now();
  let settled = false;
  const connecting = a.connect().finally(() => {
    settled = true;
  });
  connecting.catch(() => {});
  const allPairsFailed = () =>
    a.candidatePairs.length > 0 &&
    a.candidatePairs.every(({ state }) => state === CandidatePairState.FAILED);
  return {
    a,
    b,
    drop,
    connecting,
    startedAt,
    settled: () => settled,
    allPairsFailed,
    close: () => Promise.allSettled([a.close(), b.close()]),
  };
}

export type LinkMonitorConfig = {
  nomination: "semi-aggressive" | "renomination" | "regular";
  peer: "full" | "lite";
  transport: "udp" | "tcp";
  role: "controlling" | "controlled";
};

export const LINK_MONITOR_CONFIGS: LinkMonitorConfig[] = (
  ["semi-aggressive", "renomination", "regular"] as const
).flatMap((nomination) =>
  (["full", "lite"] as const).flatMap((peer) =>
    (["udp", "tcp"] as const).flatMap((transport) =>
      (["controlling", "controlled"] as const)
        .filter((role) => peer === "full" || role === "controlling")
        .map((role) => ({ nomination, peer, transport, role })),
    ),
  ),
);

/** Shared Arrange (ticket 6bbd76d2): one local socket, so no backup. */
export async function createLinkMonitorHarness(
  config: LinkMonitorConfig,
  extra: { responseDelayMs?: number; failover?: IceOptions["failover"] } = {},
) {
  const tcp = config.transport === "tcp";
  return createFailoverHarness({
    ...extra,
    iceControlling: config.role === "controlling",
    nomination: config.nomination === "regular" ? "regular" : "semi-aggressive",
    renomination: config.nomination === "renomination",
    remoteIsLite: config.peer === "lite",
    locals: [
      {
        type: tcp ? "tcp" : "stun",
        candidateType: "host",
        priority: FAILOVER_HIGH,
        transport: config.transport,
      },
    ],
    remotes: [FAILOVER_HIGH],
    remoteTransports: [config.transport],
    selectDirectly: tcp,
  });
}

// --- TURN allocation release on close() (RFC 8656 §8) ---

/** A Refresh request the observed TURN server received. */
export type RefreshRequestRecord = {
  transport: "udp" | "tcp" | "tls";
  /** Requested LIFETIME; 0 deletes the allocation. */
  lifetime?: number;
  /** USERNAME; undefined for an unauthenticated request. */
  username?: string;
};

/**
 * Shared Arrange: a counting TURN server (see {@link createCountingTurnServer})
 * on 127.0.0.1 that also records every Refresh and tells how many allocations
 * it holds.
 */
export async function createReleaseObservedTurnServer(
  options: Parameters<typeof createLocalTurnServer>[1] = {},
) {
  const server = await createCountingTurnServer("127.0.0.1", options);
  const refreshRequests: RefreshRequestRecord[] = [];
  const protocol = server.protocol as unknown as {
    allocations: Map<string, unknown>;
    handleRefreshRequest: (
      input: { transport: RefreshRequestRecord["transport"] },
      message: Message,
      now: number,
    ) => unknown;
  };
  const handleRefreshRequest = protocol.handleRefreshRequest.bind(protocol);
  protocol.handleRefreshRequest = (input, message, now) => {
    refreshRequests.push({
      transport: input.transport,
      lifetime: message.getAttributeValue("LIFETIME"),
      username: message.getAttributeValue("USERNAME"),
    });
    return handleRefreshRequest(input, message, now);
  };
  return Object.assign(server, {
    refreshRequests,
    allocationCount: () => protocol.allocations.size,
  });
}

/** An inclusive [min, max] range of `width` UDP ports that were free a moment ago. */
export async function freePortRange(width: number): Promise<[number, number]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const sockets: dgram.Socket[] = [];
    const bind = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const socket = dgram.createSocket("udp4");
        sockets.push(socket);
        socket.once("error", reject);
        socket.bind(port, () => resolve(socket.address().port));
      });
    try {
      const min = await bind(0);
      for (let i = 1; i < width; i++) await bind(min + i);
      return [min, min + width - 1];
    } catch {
      // A neighbour is in use (or above 65535): try another start.
    } finally {
      await Promise.all(
        sockets.map(
          (socket) =>
            new Promise<void>((resolve) => socket.close(() => resolve())),
        ),
      );
    }
  }
  throw new Error(`no ${width} adjacent free UDP ports`);
}

/** A UDP port range of width 1 (see {@link freePortRange}). */
export const singlePortRange = () => freePortRange(1);

/**
 * Shared Arrange: a TURN server on 127.0.0.1 without authentication over UDP
 * or TCP. `reply` decides the answer to each request (undefined: silent) and
 * can be replaced while the test runs. `messages` are the STUN messages it
 * received, `others` the remaining frames (ChannelData).
 */
export async function createScriptedTurnServer(
  transport: "udp" | "tcp",
  reply: (request: Message) => Buffer | undefined = (request) =>
    createTurnSuccessResponse(request).bytes,
) {
  const messages: Message[] = [];
  const others: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  let sendToClient: (data: Buffer) => void = () => {};
  const receive = (frame: Buffer, answer: (data: Buffer) => void) => {
    sendToClient = answer;
    const message = parseMessage(frame);
    if (!message) {
      others.push(frame);
      return;
    }
    messages.push(message);
    if (message.messageClass !== classes.REQUEST) return;
    const response = server.reply(message);
    if (response) answer(response);
  };

  let port: number;
  let close: () => Promise<void>;
  if (transport === "udp") {
    const socket = dgram.createSocket("udp4");
    socket.on("message", (data, rinfo) =>
      receive(data, (answer) => socket.send(answer, rinfo.port, rinfo.address)),
    );
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    port = socket.address().port;
    close = () => new Promise((resolve) => socket.close(() => resolve()));
  } else {
    const listener = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      let buffer: Buffer = Buffer.alloc(0);
      socket.on("data", (data) => {
        const { frames, rest } = splitTurnTcpFrames(
          Buffer.concat([buffer, data]),
        );
        buffer = rest;
        for (const frame of frames) {
          receive(frame, (answer) => socket.write(answer));
        }
      });
    });
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    port = (listener.address() as net.AddressInfo).port;
    close = async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    };
  }

  const requestsOf = (method: methods) =>
    messages.filter(
      (message) =>
        message.messageClass === classes.REQUEST &&
        message.messageMethod === method,
    );
  const server = {
    address: ["127.0.0.1", port] as Address,
    messages,
    others,
    reply,
    close,
    requestsOf,
    /** Refresh requests with LIFETIME 0, retransmissions included. */
    releases: () =>
      requestsOf(methods.REFRESH).filter(
        (message) => message.getAttributeValue("LIFETIME") === 0,
      ),
    /** Send `data` to the client that sent the last message. */
    sendToClient: (data: Buffer) => sendToClient(data),
    /** Close every TCP connection. */
    disconnect: () => {
      for (const socket of sockets) socket.destroy();
    },
  };
  return server;
}

/** Script of createScriptedTurnServer: only Allocate is answered. */
export function answerAllocateOnly(request: Message) {
  return request.messageMethod === methods.ALLOCATE
    ? createTurnSuccessResponse(request).bytes
    : undefined;
}

/** Distinct transactions among `requests` (retransmissions count once). */
export function transactionCount(requests: Message[]) {
  return new Set(requests.map((request) => request.transactionIdHex)).size;
}

/** A TURN client of `server`, allocated over `transport`. */
export function allocateOn(
  address: Address,
  options: Parameters<typeof createTurnClient>[1] = {},
) {
  return createTurnClient(
    { address, username: TURN_TEST_USERNAME, password: TURN_TEST_PASSWORD },
    options,
  );
}

/**
 * Act: allocate on `server` from one fixed UDP port (an ephemeral one over
 * TCP) and close, twice. Returns the outcome of each deletion Refresh and the
 * local UDP ports. An allocation left behind rejects the second Allocate with
 * 437; it is retried for `deletionGraceMs`, for a server that answers the
 * deletion before it deletes.
 */
export async function allocateTwiceOnOnePort(
  server: { address: Address; username: string; password: string },
  transport: "udp" | "tcp",
  { deletionGraceMs = 0 }: { deletionGraceMs?: number } = {},
) {
  const portRange = await singlePortRange();
  const allocate = async (deadline: number) => {
    for (;;) {
      try {
        return await createTurnClient(server, { transport, portRange });
      } catch (error) {
        const mismatch =
          error instanceof TransactionFailed &&
          error.response.getAttributeValue("ERROR-CODE")?.[0] === 437;
        if (!mismatch || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  };
  const deletions: ("success" | "error" | number)[][] = [];
  const ports: number[] = [];
  for (let i = 0; i < 2; i++) {
    const turn = await allocate(Date.now() + deletionGraceMs);
    if (transport === "udp") ports.push(turn.transport.address.port);
    const recorded = recordTurnRequests(turn);
    await turn.close();
    deletions.push(recorded.attempts(methods.REFRESH));
  }
  return { deletions, ports, portRange };
}

/** The real timer, also while fake timers are installed. */
const realSetImmediate = setImmediate;

/**
 * Shared Arrange: two full agents on an in-memory network for fake timers
 * (install them first), with the real StunProtocol and Transaction, so the
 * default check schedule runs in virtual time. `oneWayMs` is the delay of
 * each direction; a filtered agent sits behind an address-dependent NAT
 * (nothing gets in before it sent something). `drop` loses a datagram.
 * With `provisional`, `early` checks with the provisional checklist of an ICE
 * restart instead of the live one (`late` is the peer that answered with a
 * pranswer).
 */
export async function createVirtualCheckPair({
  oneWayMs,
  filtered,
  earlyControlling,
  provisional = false,
  endOfCandidates = true,
  lateIsLite = false,
  drop,
  options = {},
}: {
  oneWayMs: number;
  filtered: { early: boolean; late: boolean };
  earlyControlling: boolean;
  provisional?: boolean;
  /** false: both live agents still expect remote candidates (trickle). */
  endOfCandidates?: boolean;
  /** `late` is an ICE-lite agent, and `early` knows it. */
  lateIsLite?: boolean;
  drop?: (datagram: { from: "early" | "late"; message: Message }) => boolean;
  options?: Partial<IceOptions>;
}) {
  type Name = "early" | "late";
  const addresses: Record<Name, Address> = {
    early: ["192.0.2.1", 4000],
    late: ["192.0.2.2", 5000],
  };
  const sent: { from: Name; at: number; message: Message }[] = [];
  const opened: Record<Name, boolean> = {
    early: !filtered.early,
    late: !filtered.late,
  };
  const create = (name: Name, controlling: boolean) => {
    const connection = createTestConnection(controlling, {
      useIpv6: false,
      stunServer: undefined,
      ...options,
      ...(name === "late" && lateIsLite ? { iceLite: true } : {}),
    });
    const [host, port] = addresses[name];
    const protocol = new StunProtocol();
    protocol.localCandidate = new Candidate(
      name,
      1,
      "udp",
      2_130_706_431,
      host,
      port,
      "host",
    );
    const internals = connection as unknown as {
      protocols: Protocol[];
      ensureProtocol(protocol: Protocol): void;
      localCandidatesStart: boolean;
    };
    internals.protocols.push(protocol);
    internals.ensureProtocol(protocol);
    internals.localCandidatesStart = true;
    connection.localCandidatesEnd = true;
    return { connection, protocol };
  };
  const agents = {
    early: create("early", earlyControlling),
    late: create("late", !earlyControlling),
  };
  const attach = (name: Name, peer: Name) => {
    const transport = {
      type: "udp",
      closed: false,
      addressFamily: 4,
      onData: () => {},
      onError: new Event<[Error]>(),
      address: {
        address: addresses[name][0],
        port: addresses[name][1],
        family: "IPv4",
      },
      send: async (data: Buffer) => {
        const message = parseMessage(data);
        if (!message) return;
        opened[name] = true;
        sent.push({ from: name, at: Date.now(), message });
        if (drop?.({ from: name, message })) return;
        // A copy: the receiver must not see the sender's buffer.
        const bytes = Buffer.from(data);
        setTimeout(() => {
          if (!opened[peer]) return;
          (
            agents[peer].protocol as unknown as {
              datagramReceived(data: Buffer, addr: Address): void;
            }
          ).datagramReceived(bytes, addresses[name]);
        }, oneWayMs);
      },
      close: async () => {},
    };
    agents[name].protocol.transport =
      transport as unknown as StunProtocol["transport"];
  };
  attach("early", "late");
  attach("late", "early");
  const early = agents.early.connection;
  const late = agents.late.connection;
  early.remoteIsLite = lateIsLite;
  exchangeIceCredentials(early, late);
  const candidateOf = (name: Name) =>
    Candidate.fromSdp(agents[name].protocol.localCandidate!.toSdp());
  if (provisional) {
    late.remoteUsername = "provisional";
    late.remotePassword = "provisional-password-000000";
    early.stageLocalCredentials(late.remoteUsername, late.remotePassword);
    early.setProvisionalRemoteParams({
      usernameFragment: late.localUsername,
      password: late.localPassword,
    });
    await early.addProvisionalRemoteCandidate(candidateOf("late"));
    await early.addProvisionalRemoteCandidate(undefined);
  } else {
    await early.addRemoteCandidate(candidateOf("late"));
    if (endOfCandidates) await early.addRemoteCandidate(undefined);
  }
  await late.addRemoteCandidate(candidateOf("early"));
  if (endOfCandidates) await late.addRemoteCandidate(undefined);

  const outcomes: Record<Name, "pending" | "connected" | "failed"> = {
    early: "pending",
    late: "pending",
  };
  const connect = (name: Name) => {
    if (name === "early" && provisional) {
      early.startProvisionalChecks();
      return;
    }
    agents[name].connection.connect().then(
      () => {
        outcomes[name] = "connected";
      },
      () => {
        outcomes[name] = "failed";
      },
    );
  };
  const pairOf = (name: Name) =>
    name === "early" && provisional
      ? provisionalGeneration(early)!.pairs[0]
      : agents[name].connection.checkList[0];
  const selected = (name: Name) =>
    name === "early" && provisional
      ? provisionalGeneration(early)!.nominated
      : agents[name].connection.nominated;
  /** Advance in small steps, letting the real event loop run (node:timers/promises is not faked). */
  const advance = async (ms: number, until: () => boolean = () => false) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !until()) {
      await vi.advanceTimersByTimeAsync(Math.min(5, end - Date.now()));
    }
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  };
  return {
    early,
    late,
    sent,
    outcomes,
    connect,
    pairOf,
    selected,
    advance,
    bothSelected: () => !!selected("early") && !!selected("late"),
    /** Live STUN transactions of both agents. */
    transactions: () =>
      agents.early.protocol.transactionsKeys.length +
      agents.late.protocol.transactionsKeys.length,
    close: () => Promise.allSettled([early.close(), late.close()]),
  };
}
