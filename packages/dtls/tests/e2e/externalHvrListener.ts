import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import {
  type Address,
  type Transport,
  UdpTransport,
} from "../../../common/src";
import {
  type Dtls12HelloVerifyCookieContext,
  DtlsClient,
  DtlsServer,
  DtlsVersion,
  normalizeDtls12ClientHelloForCookie,
  type Options,
} from "../../src";
import { SignatureAlgorithm } from "../../src/cipher/const";
import { HandshakeType } from "../../src/handshake/const";
import { SupportedVersions } from "../../src/handshake/extensions/supportedVersions";
import { ClientHello } from "../../src/handshake/message/client/hello";
import { ServerHelloVerifyRequest } from "../../src/handshake/message/server/helloVerifyRequest";
import { ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import { serializePlaintextRecord } from "../../src/record/v1_3/record";
import {
  build12ClientHello,
  certPem,
  chAsAssembled,
  fixedClientRandom,
  keyPem,
  rsaSignatureHash,
} from "../fixture";
import { createHandshakeRecord, RecordingTransport, waitUntil } from "../utils";

/**
 * Shared Arrange for `Options.verifyHelloVerifyCookie` (external DTLS 1.2
 * HelloVerifyRequest listener). Every piece of state lives in the objects the
 * factories return (no module state).
 */

/** DTLS 1.3 in supported_versions (RFC 9147 §5.3). */
const DTLS13_WIRE_VERSION = 0xfefc;

/** Length of the example cookie: issuedAt(4) || mac(28) — within NSS's 32. */
const COOKIE_LENGTH = 32;

/**
 * Example stateless cookie of an external listener (the README example):
 * `issuedAt(4) || HMAC-SHA256(secret, issuedAt || peerKey || 0x00 ||
 * SHA-256(normalized ClientHello))[0:28]`. Bound to the source and to the
 * ClientHello parameters, valid for `maxAgeSec`.
 */
export const createListenerCookies = ({
  secret = randomBytes(32),
  maxAgeSec = 60,
  nowSec = () => Math.floor(Date.now() / 1000),
}: {
  secret?: Buffer;
  maxAgeSec?: number;
  nowSec?: () => number;
} = {}) => {
  const mac = (issuedAt: Buffer, peerKey: string, clientHello: Buffer) =>
    createHmac("sha256", secret)
      .update(issuedAt)
      .update(peerKey)
      .update(Buffer.from([0]))
      .update(
        createHash("sha256")
          .update(normalizeDtls12ClientHelloForCookie(clientHello))
          .digest(),
      )
      .digest()
      .subarray(0, COOKIE_LENGTH - 4);
  /** Cookie for the ClientHello `clientHello` (body) from `peerKey`. */
  const mint = (
    peerKey: string,
    clientHello: Buffer,
    // Rounded: a retransmitted first ClientHello gets the same cookie.
    issuedAtSec = Math.floor(nowSec() / 10) * 10,
  ) => {
    const issuedAt = Buffer.alloc(4);
    issuedAt.writeUInt32BE(issuedAtSec >>> 0, 0);
    return Buffer.concat([issuedAt, mac(issuedAt, peerKey, clientHello)]);
  };
  const verify = (
    cookie: Buffer,
    { peerKey, clientHello }: Dtls12HelloVerifyCookieContext,
  ): boolean => {
    if (cookie.length !== COOKIE_LENGTH) return false;
    const issuedAt = cookie.subarray(0, 4);
    let expected: Buffer;
    try {
      expected = mac(issuedAt, peerKey, clientHello);
    } catch {
      return false; // a ClientHello that does not parse
    }
    if (!timingSafeEqual(cookie.subarray(4), expected)) return false;
    const age = nowSec() - issuedAt.readUInt32BE(0);
    return age >= -5 && age <= maxAgeSec;
  };
  return { mint, verify };
};

export type ListenerCookies = ReturnType<typeof createListenerCookies>;

/** A whole epoch-0 ClientHello alone in `datagram`, else undefined. */
export const parseClientHelloDatagram = (datagram: Buffer) => {
  try {
    const packets = parsePacket(datagram);
    if (packets.length !== 1) return undefined;
    const [packet] = packets;
    const header = packet.recordLayerHeader;
    if (header.contentType !== ContentType.handshake || header.epoch !== 0) {
      return undefined;
    }
    const handshake = FragmentedHandshake.deSerialize(packet.fragment);
    if (
      handshake.msg_type !== HandshakeType.client_hello_1 ||
      handshake.fragment_offset !== 0 ||
      handshake.fragment_length !== handshake.length
    ) {
      return undefined;
    }
    return {
      body: Buffer.from(handshake.fragment),
      clientHello: ClientHello.deSerialize(handshake.fragment),
      messageSeq: handshake.message_seq,
      recordSequence: header.sequenceNumber,
    };
  } catch {
    return undefined;
  }
};

/** Whether `clientHello` lists DTLS 1.3 in supported_versions. */
const offersDtls13 = (clientHello: ClientHello) => {
  const extension = clientHello.extensions.find(
    (e) => e.type === SupportedVersions.type,
  );
  if (!extension) return false;
  try {
    return SupportedVersions.fromData(extension.data, false).versions.includes(
      DTLS13_WIRE_VERSION,
    );
  } catch {
    return false;
  }
};

/** Stateless HelloVerifyRequest echoing the ClientHello's message_seq and record number. */
export const helloVerifyRequestDatagram = (
  cookie: Buffer,
  messageSeq: number,
  recordSequence: number,
) => {
  const hvr = new ServerHelloVerifyRequest({ major: 254, minor: 253 }, cookie);
  hvr.messageSeq = messageSeq;
  return serializePlaintextRecord(
    ContentType.handshake,
    0,
    recordSequence,
    hvr.toFragment().serialize(),
  );
};

/** Every verifier call a test observes. */
export type VerifierCall = {
  cookie: Buffer;
  context: Dtls12HelloVerifyCookieContext;
};

/**
 * A real UDP listener that answers each cookie-less ClientHello with its own
 * HelloVerifyRequest and creates a `DtlsServer({ verifyHelloVerifyCookie })`
 * per source only for a ClientHello whose cookie it verified; every later
 * datagram from that source goes to that server's transport. A dual-stack
 * server also gets a ClientHello that offers DTLS 1.3 as it is (it validates
 * the address with its own DTLS 1.3 cookie). A server whose connection ended,
 * or that did not connect within `handshakeTimeoutMs`, is forgotten, so its
 * source can connect again. Reads only a ClientHello that arrives whole in one
 * datagram.
 *
 * At most `maxConnectingServers` servers may be waiting for their handshake;
 * a new source beyond that is ignored until one connects or times out. Keep
 * such a bound: a dual-stack listener creates a server for every source that
 * sends a DTLS 1.3 ClientHello, before its address is validated, so spoofed
 * sources can use it up (a real listener may count DTLS 1.3 sources apart, or
 * limit their rate, so that they do not hold up verified DTLS 1.2 ones).
 */
export const createExternalHvrListener = async ({
  cookies = createListenerCookies(),
  serverOptions = {},
  serverVerifier = cookies.verify,
  dropServerDatagram = () => false,
  handshakeTimeoutMs = 30_000,
  maxConnectingServers = 1_000,
  newServer = (options) => new DtlsServer(options),
}: {
  cookies?: ListenerCookies;
  serverOptions?: Partial<Options>;
  /** What the created servers use as `verifyHelloVerifyCookie` (default: `cookies.verify`). */
  serverVerifier?: NonNullable<Options["verifyHelloVerifyCookie"]>;
  /** Return true to drop a datagram a server sends (loss injection). */
  dropServerDatagram?: (datagram: Buffer, server: DtlsServer) => boolean;
  /** How long a server may take to connect before it is dropped. */
  handshakeTimeoutMs?: number;
  /** How many servers may be waiting for their handshake at a time. */
  maxConnectingServers?: number;
  /** Builds the server of a source (default: from the options of this listener). */
  newServer?: (options: Options) => DtlsServer;
} = {}) => {
  const socket = createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const address = socket.address() as AddressInfo;
  const servers = new Map<string, DtlsServer>();
  const transports = new Map<string, Transport>();
  /** One timer per server that has not connected yet. */
  const handshakeTimers = new Set<ReturnType<typeof setTimeout>>();
  const serverSelects13 =
    serverOptions.protocolVersions?.includes(DtlsVersion.V1_3) ?? false;
  const seen = {
    /** HelloVerifyRequests the listener sent. */
    helloVerifyRequests: 0,
    /** Calls of the servers' verifier. */
    verifierCalls: [] as VerifierCall[],
    /** Datagrams the servers sent (dropped ones included). */
    serverDatagrams: [] as Buffer[],
  };
  const verifyHelloVerifyCookie: NonNullable<
    Options["verifyHelloVerifyCookie"]
  > = (cookie, context) => {
    seen.verifierCalls.push({ cookie, context });
    return serverVerifier(cookie, context);
  };

  const createServer = (peer: Address, peerKey: string) => {
    const transport: Transport = {
      type: "udp",
      address,
      closed: false,
      onData: () => {},
      send: async (data, addr) => {
        seen.serverDatagrams.push(Buffer.from(data));
        if (dropServerDatagram(data, server)) return;
        const [host, port] = addr ?? peer;
        await new Promise<void>((resolve) =>
          socket.send(data, port, host, () => resolve()),
        );
      },
      // The server closes its transport whenever its connection ends (an
      // error, the peer's close_notify, close()): forget the source.
      close: async () => {
        transport.closed = true;
        stopHandshakeTimer();
        if (transports.get(peerKey) === transport) {
          servers.delete(peerKey);
          transports.delete(peerKey);
        }
      },
    };
    const server = newServer({
      transport,
      cert: certPem,
      key: keyPem,
      signatureHash: rsaSignatureHash,
      ...serverOptions,
      verifyHelloVerifyCookie,
    });
    servers.set(peerKey, server);
    transports.set(peerKey, transport);
    const handshakeTimer = setTimeout(() => {
      stopHandshakeTimer();
      void server.close().catch(() => {});
    }, handshakeTimeoutMs);
    handshakeTimers.add(handshakeTimer);
    const stopHandshakeTimer = () => {
      clearTimeout(handshakeTimer);
      handshakeTimers.delete(handshakeTimer);
    };
    server.onConnect.subscribe(stopHandshakeTimer);
    return transport;
  };

  socket.on("message", (data, rinfo) => {
    const peer: Address = [rinfo.address, rinfo.port];
    const peerKey = `${rinfo.address}:${rinfo.port}`;
    const hello = parseClientHelloDatagram(data);
    const selects13 =
      serverSelects13 && !!hello && offersDtls13(hello.clientHello);
    if (hello && hello.clientHello.cookie.length === 0 && !selects13) {
      // A first ClientHello (also a peer restart): stateless answer.
      seen.helloVerifyRequests++;
      socket.send(
        helloVerifyRequestDatagram(
          cookies.mint(peerKey, hello.body),
          hello.messageSeq,
          hello.recordSequence,
        ),
        rinfo.port,
        rinfo.address,
      );
      return;
    }
    let transport = transports.get(peerKey);
    if (!transport) {
      // DTLS 1.2: only a verified cookie creates per-source state.
      if (
        !hello ||
        (!selects13 &&
          !cookies.verify(hello.clientHello.cookie, {
            peerKey,
            clientHello: hello.body,
          }))
      ) {
        return;
      }
      if (handshakeTimers.size >= maxConnectingServers) return;
      transport = createServer(peer, peerKey);
    }
    transport.onData(data, peer);
  });

  const close = async () => {
    for (const timer of handshakeTimers) clearTimeout(timer);
    await Promise.all(
      [...servers.values()].map((s) => s.close().catch(() => {})),
    );
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  };
  return { address, servers, handshakeTimers, seen, close };
};

/** A DtlsClient on its own UDP socket aimed at `address`, with what it saw. */
export const createListenerClient = async (
  address: AddressInfo,
  options: Partial<Options> = {},
  /** Local port (default: any). */
  port?: number,
) => {
  const transport = await UdpTransport.init("udp4", { port });
  transport.rinfo = { address: address.address, port: address.port };
  const client = new DtlsClient({
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
    ...options,
  });
  const seen = observeSocket(client);
  return { client, transport, seen };
};

/**
 * Another DtlsClient sending from the same UDP socket as `transport` (a peer
 * restart, RFC 6347 §4.2.8); the old client keeps receiving too.
 */
export const createRestartingListenerClient = (transport: UdpTransport) => {
  const restartTransport: Transport = {
    type: "udp",
    address: transport.address,
    closed: false,
    onData: () => {},
    send: (data, addr) => transport.send(data, addr),
    close: async () => {
      restartTransport.closed = true;
    },
  };
  const deliverToOldClient = transport.onData;
  transport.onData = (data, addr) => {
    deliverToOldClient(data, addr);
    restartTransport.onData(data, addr);
  };
  const client = new DtlsClient({
    transport: restartTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
  });
  return { client, seen: observeSocket(client) };
};

/** onConnect / onData / onError / onPeerRestart of a DTLS socket. */
export const observeSocket = (socket: DtlsClient | DtlsServer) => {
  const seen = {
    connected: false,
    peerRestarts: 0,
    data: [] as Buffer[],
    errors: [] as Error[],
  };
  socket.onConnect.subscribe(() => {
    seen.connected = true;
  });
  socket.onPeerRestart.subscribe(() => {
    seen.peerRestarts++;
  });
  socket.onData.subscribe((data) => seen.data.push(data));
  socket.onError.subscribe((error) => seen.errors.push(error));
  return seen;
};

/**
 * A DtlsServer in the external cookie mode on a recording transport, fed
 * ClientHellos directly (no socket), with the example cookies and the
 * verifier calls it saw. It pins its peer (`"datagram-address"`). `verifier`
 * defaults to the example verifier.
 */
export const createExternalModeServer = ({
  cookies = createListenerCookies(),
  verifier,
  options = {},
  transport = new RecordingTransport(),
}: {
  cookies?: ListenerCookies;
  verifier?: (
    cookie: Buffer,
    context: Dtls12HelloVerifyCookieContext,
  ) => unknown;
  options?: Partial<Options>;
  transport?: RecordingTransport;
} = {}) => {
  const calls: VerifierCall[] = [];
  const verify = verifier ?? cookies.verify;
  const server = new DtlsServer({
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
    // The address pin is opt-in for DTLS 1.2: makes "no pin" observable.
    peerIdentityMode: "datagram-address",
    ...options,
    verifyHelloVerifyCookie: (cookie, context) => {
      calls.push({ cookie, context });
      return verify(cookie, context) as boolean;
    },
  });
  return { server, transport, cookies, calls };
};

/** Source addresses for the direct-feed tests (TEST-NET-2). */
export const peerA: Address = ["198.51.100.1", 10001];
export const peerB: Address = ["198.51.100.2", 10002];

export const peerKeyOf = (peer: Address) => `${peer[0]}:${peer[1]}`;

/**
 * A ClientHello pair as a client sends it: CH1 without a cookie and the
 * cookie-bearing CH2 (same random) with the listener's cookie for `peer`.
 */
export const createCookieClientHello = (
  cookies: ListenerCookies,
  peer: Address,
  opts: Parameters<typeof build12ClientHello>[0] = {},
  /** Peer key of the server's `peerIdentityMode` (default: the address). */
  peerKey = peerKeyOf(peer),
) => {
  const random = opts.random ?? fixedClientRandom();
  const ch1 = build12ClientHello({ ...opts, random, cookie: Buffer.alloc(0) });
  const cookie = cookies.mint(peerKey, ch1.serialize());
  const ch2 = build12ClientHello({ ...opts, random, cookie });
  return { ch1, ch2, cookie };
};

/**
 * Parameters of a ClientHello that share nothing of one kind with a server
 * that has the RSA fixture certificate and SRTP profile 1: its cookie can
 * verify, but the negotiation fails.
 */
export const unnegotiableParameters = {
  cipherSuite: { ciphers: [0x1301] },
  curve: { curves: [24] },
  signature: { signature: SignatureAlgorithm.ecdsa_3 },
  srtpProfile: { srtpProfiles: [7] },
} satisfies Record<string, Parameters<typeof build12ClientHello>[0]>;

/** The SRTP profiles {@link unnegotiableParameters} assumes. */
export const externalModeSrtpProfiles: Options["srtpProfiles"] = [1];

/**
 * An external-mode server connected in memory with a DtlsClient at
 * {@link peerA}, whose first ClientHello a stateless listener answered.
 * `associationHello` is the ClientHello the association was committed with;
 * datagrams the server sends later also reach the (then idle) client.
 */
export const createConnectedExternalModeServer = async (
  options: Parameters<typeof createExternalModeServer>[0] = {},
) => {
  const transport = new RecordingTransport();
  const external = createExternalModeServer({ ...options, transport });
  const { server, cookies } = external;
  const cookieKey =
    server.peerIdentityMode === "authenticated-single-peer"
      ? "authenticated-single-peer"
      : peerKeyOf(peerA);
  const clientTransport = new RecordingTransport();
  let associationHello: Buffer | undefined;
  clientTransport.send = async (data) => {
    const hello = parseClientHelloDatagram(data);
    if (hello?.clientHello.cookie.length === 0) {
      const answer = helloVerifyRequestDatagram(
        cookies.mint(cookieKey, hello.body),
        hello.messageSeq,
        hello.recordSequence,
      );
      setImmediate(() => clientTransport.onData(answer, peerB));
      return;
    }
    if (hello) associationHello = Buffer.from(data);
    setImmediate(() => transport.onData(data, peerA));
  };
  const record = transport.send;
  transport.send = async (data) => {
    await record(data);
    setImmediate(() => clientTransport.onData(data, peerB));
  };
  const client = new DtlsClient({
    transport: clientTransport,
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
  });
  void client.connect();
  await waitUntil(() => client.connected && server.connected);
  if (!server.connected || !associationHello) {
    throw new Error("the external-mode server did not connect");
  }
  return { ...external, client, cookieKey, associationHello };
};

/**
 * Feed a ClientHello to the server's DTLS 1.2 handshake handler. Resolves when
 * the handler returned, or once Flight4 is out (its retransmission keeps the
 * handler waiting for flight 5); a later rejection surfaces as unhandled.
 */
export const deliverClientHello = async (
  server: DtlsServer,
  hello: ClientHello,
  peer: Address | undefined,
  {
    recordSequence = 1,
    rxGeneration,
  }: { recordSequence?: number; rxGeneration?: number } = {},
) => {
  const handled = (server as any).handleHandshakes(
    chAsAssembled(hello),
    peer,
    rxGeneration === undefined ? undefined : { rxGeneration },
    recordSequence,
  ) as Promise<void>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 50);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The datagram of a ClientHello for `transport.onData` (the whole receive path:
 * record parsing, reassembly, handshake errors). `truncate` drops bytes from
 * the end of its body, so the message arrives whole but does not parse.
 */
export const clientHelloDatagram = (
  hello: ClientHello,
  {
    recordSequence = 1,
    truncate = 0,
  }: { recordSequence?: number; truncate?: number } = {},
) => {
  const body = hello.serialize();
  const received = body.subarray(0, body.length - truncate);
  return createHandshakeRecord(
    new FragmentedHandshake(
      HandshakeType.client_hello_1,
      received.length,
      hello.cookie.length === 0 ? 0 : 1,
      0,
      received.length,
      received,
    ),
    { sequenceNumber: recordSequence },
  );
};

/**
 * One datagram with bytes `[start, end)` of a cookie-bearing ClientHello
 * `body` (a fragment, RFC 6347 §4.2.3).
 */
export const clientHelloFragmentDatagram = (
  body: Buffer,
  start: number,
  end: number,
  recordSequence: number,
) =>
  createHandshakeRecord(
    new FragmentedHandshake(
      HandshakeType.client_hello_1,
      body.length,
      1,
      start,
      end - start,
      body.subarray(start, end),
    ),
    { sequenceNumber: recordSequence },
  );

/** ClientHello.supported_versions wire values. */
export const wireVersions = {
  /** Offers DTLS 1.3 and 1.2: a dual-stack server selects 1.3. */
  dtls13And12: [0xfefc, 0xfefd],
  /** DTLS 1.1 only: no version in common with any werift server. */
  unsupported: [0xfeff],
};

/** Association state a dropped ClientHello must not change. */
export const externalModeState = (server: DtlsServer) => {
  const s = server as any;
  return {
    flight: s.dtls.flight,
    clientHelloCommitted: s.dtls.clientHelloCommitted,
    cookie: s.dtls.cookie,
    externallyVerifiedClientHello: s.dtls.externallyVerifiedClientHello,
    pinnedPeer: s.transport.pinnedPeer,
    remoteRandom: s.cipher.remoteRandom,
    localRandom: s.cipher.localRandom,
    localKeyPair: s.cipher.localKeyPair,
    engine13Started: s.engine13 !== undefined,
    tornDown: s.associationTornDown,
    alertSent: s.alertSent,
    terminated: server.terminated,
  };
};
