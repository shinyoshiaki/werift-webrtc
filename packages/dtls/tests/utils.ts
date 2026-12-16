import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { vi } from "vitest";
import type { Address, Transport } from "../../common/src";
import { UdpTransport } from "../../common/src";
import {
  type DtlsAlert,
  DtlsAlertError,
  DtlsClient,
  DtlsServer,
  DtlsVersion,
} from "../src";
import {
  CipherSuite,
  CurveType,
  HashAlgorithm,
  NamedCurveAlgorithm,
  SignatureAlgorithm,
  signatures,
} from "../src/cipher/const";
import { createCipher } from "../src/cipher/create";
import { SessionType } from "../src/cipher/suites/abstract";
import {
  type CertificateNameAttribute,
  createSelfSignedCertificatePem,
} from "../src/context/certificate";
import { CipherContext } from "../src/context/cipher";
import { DtlsContext } from "../src/context/dtls";
import { TransportContext } from "../src/context/transport";
import type { Dtls13Connection } from "../src/engine/v1_3/connection";
import { DTLS13_REASSEMBLER_OPTIONS } from "../src/engine/v1_3/types";
import { HandshakeType } from "../src/handshake/const";
import { EllipticCurves } from "../src/handshake/extensions/ellipticCurves";
import { Signature } from "../src/handshake/extensions/signature";
import { Alert } from "../src/handshake/message/alert";
import { ClientHello } from "../src/handshake/message/client/hello";
import { ServerHelloVerifyRequest } from "../src/handshake/message/server/helloVerifyRequest";
import { ServerKeyExchange } from "../src/handshake/message/server/keyExchange";
import { DtlsRandom } from "../src/handshake/random";
import { createPlaintext } from "../src/record/builder";
import { ContentType } from "../src/record/const";
import { FragmentedHandshake } from "../src/record/message/fragment";
import { DtlsPlaintext } from "../src/record/message/plaintext";
import { HandshakeReassembler } from "../src/record/message/reassembler";
import { parsePacket } from "../src/record/receive";
import {
  encryptRecord,
  serializePlaintextRecord,
} from "../src/record/v1_3/record";
import type { DtlsSocket, Options } from "../src/socket";
import {
  certPem,
  collectOpensslOutput,
  ecdsaP256CertPem,
  ecdsaP256KeyPem,
  keyPem,
  spawnOpensslDtls12Server,
  writeOpensslPemFiles,
} from "./fixture";

/**Transport that records every sent datagram instead of using a real socket */
export class RecordingTransport implements Transport {
  type = "recording";
  address = { address: "127.0.0.1", port: 0, family: "IPv4" } as any;
  closed = false;
  sent: Buffer[] = [];
  onData: (data: Buffer, addr: Address) => void = () => {};

  send = async (data: Buffer) => {
    this.sent.push(data);
  };

  close = async () => {
    this.closed = true;
  };
}

/**DtlsServer with a freshly generated ECDSA (P-256 / SHA-256) certificate */
export const createEcdsaDtlsServer = async (options: Partial<Options> = {}) => {
  const transport = new RecordingTransport();
  const { certPem, keyPem, signatureHash } =
    await CipherContext.createSelfSignedCertificateWithKey(
      { hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3 },
      NamedCurveAlgorithm.secp256r1_23,
    );
  const server = new DtlsServer({
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash,
    ...options,
  });
  return { server, transport, certPem };
};

/**
 * DtlsServer (no socket) with the fixture RSA or ECDSA P-256 certificate, for
 * tests that call the ClientHello negotiation directly.
 */
export const createDtls12ServerWithKey = (
  type: "ec" | "rsa",
  options: Partial<Options> = {},
) =>
  new DtlsServer({
    transport: new RecordingTransport(),
    ...certificateOptions(type),
    ...options,
  });

/** DTLS 1.2 ClientHello (ECDSA / P-256) with extra extensions appended. */
export const createDtls12ClientHello = (
  extraExtensions: { type: number; data: Buffer }[] = [],
  cipherSuites: number[] = [
    CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195,
  ],
) => {
  const curves = EllipticCurves.createEmpty();
  curves.data = [NamedCurveAlgorithm.secp256r1_23];
  const signature = Signature.createEmpty();
  signature.data = signatures;
  return new ClientHello(
    { major: 255 - 1, minor: 255 - 2 },
    { gmt_unix_time: 0, random_bytes: Buffer.alloc(28, 1) },
    Buffer.alloc(0),
    Buffer.alloc(0),
    cipherSuites,
    [0],
    [curves.extension, signature.extension, ...extraExtensions],
  );
};

/**ClientHello handshake as a DTLS client would send it in flight 1 / 3 */
export const createClientHelloHandshake = ({
  random,
  cookie = Buffer.alloc(0),
  extraExtensions = [],
}: {
  random: DtlsRandom;
  cookie?: Buffer;
  /** appended after the default extensions (e.g. a large key_share) */
  extraExtensions?: { type: number; data: Buffer }[];
}) => {
  const curves = EllipticCurves.createEmpty();
  curves.data = [NamedCurveAlgorithm.secp256r1_23];
  const signature = Signature.createEmpty();
  signature.data = signatures;

  const hello = new ClientHello(
    { major: 255 - 1, minor: 255 - 2 },
    random,
    Buffer.alloc(0),
    cookie,
    [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195],
    [0], // don't compress
    [curves.extension, signature.extension, ...extraExtensions],
  );
  return hello.toFragment();
};

/**
 * ClientHello as large as Chrome's post-quantum one (an X25519MLKEM768
 * key_share is 1,216 bytes of public key): over 1,200 bytes, so it must be
 * fragmented. The key share bytes are random, so a missing range cannot be
 * mistaken for zero-filled data.
 */
export const createLargeClientHelloHandshake = ({
  random,
  cookie,
  keyShareLength = 1216,
}: {
  random: DtlsRandom;
  cookie?: Buffer;
  keyShareLength?: number;
}) =>
  createClientHelloHandshake({
    random,
    cookie,
    // key_share (RFC 8446 §4.2.8) の形だけを真似た未知の拡張として送る
    extraExtensions: [{ type: 51, data: randomBytes(keyShareLength) }],
  });

/** Fragments of `handshake` (fragment_length <= `size`) picked in `order` (indexes). */
export const fragmentHandshake = (
  handshake: FragmentedHandshake,
  size: number,
  order?: number[],
) => {
  const fragments = handshake.chunk(size);
  return order ? order.map((i) => fragments[i]) : fragments;
};

/** One handshake fragment cut at an arbitrary `[start, end)` of `handshake`. */
export const sliceHandshake = (
  handshake: FragmentedHandshake,
  start: number,
  end: number,
  fragment = handshake.fragment.subarray(start, end),
) =>
  new FragmentedHandshake(
    handshake.msg_type,
    handshake.length,
    handshake.message_seq,
    start,
    end - start,
    Buffer.from(fragment),
  );

/**
 * A fragment that leaves message `message_seq` (of `length` bytes) partial:
 * only its first byte. Each call advances `clock` by 1 ms, so the messages
 * are updated in call order.
 */
export const createPartialFragment = (
  clock: { now: number },
  message_seq: number,
  length: number,
) => {
  clock.now++;
  return new FragmentedHandshake(
    HandshakeType.certificate_11,
    length,
    message_seq,
    0,
    1,
    Buffer.alloc(1),
  );
};

/**
 * HandshakeReassembler with the options of the DTLS 1.3 engine
 * (`DTLS13_REASSEMBLER_OPTIONS`) on a test clock.
 */
export const createDtls13Reassembler = (clock = { now: 0 }) =>
  new HandshakeReassembler({
    ...DTLS13_REASSEMBLER_OPTIONS,
    now: () => clock.now,
  });

/** Add every fragment to `reassembler` and return each add() result. */
export const addAllFragments = (
  reassembler: HandshakeReassembler,
  fragments: FragmentedHandshake[],
  epoch = 0,
) => fragments.map((fragment) => reassembler.add(fragment, epoch));

/**
 * DtlsServer that has received only the middle fragment of a large
 * ClientHello, so its reassembler holds one partial message.
 */
export const createServerWithPartialHandshake = async () => {
  const { server, transport } = await createEcdsaDtlsServer();
  const hello = createLargeClientHelloHandshake({ random: new DtlsRandom() });
  const [, middle] = fragmentHandshake(hello, Math.ceil(hello.length / 3));
  transport.onData(
    createHandshakeRecord(middle, { sequenceNumber: 0 }),
    undefined as any,
  );
  const reassembler = (server as any).reassembler as HandshakeReassembler;
  return { server, transport, reassembler, hello };
};

/** A plaintext handshake record (one datagram) carrying `fragment`. */
export const createHandshakeRecord = (
  fragment: FragmentedHandshake,
  {
    epoch = 0,
    sequenceNumber = 0,
  }: { epoch?: number; sequenceNumber?: number } = {},
) => {
  const raw = fragment.serialize();
  return new DtlsPlaintext(
    {
      contentType: ContentType.handshake,
      protocolVersion: { major: 255 - 1, minor: 255 - 2 },
      epoch,
      sequenceNumber,
      contentLen: raw.length,
    },
    raw,
  ).serialize();
};

/** Handshake messages (msg_type) of the plaintext records in `datagrams`. */
export const sentHandshakeTypes = (datagrams: Buffer[]) =>
  datagrams.flatMap((datagram) =>
    parsePacket(datagram)
      .filter(
        (packet) =>
          packet.recordLayerHeader.contentType === ContentType.handshake &&
          packet.recordLayerHeader.epoch === 0,
      )
      .map(
        (packet) => FragmentedHandshake.deSerialize(packet.fragment).msg_type,
      ),
  );

/**extract ServerKeyExchange from datagrams sent by the server */
export const findServerKeyExchange = (datagrams: Buffer[]) => {
  for (const datagram of datagrams) {
    for (const packet of parsePacket(datagram)) {
      const handshake = FragmentedHandshake.deSerialize(packet.fragment);
      if (handshake.msg_type === HandshakeType.server_key_exchange_12) {
        return ServerKeyExchange.deSerialize(handshake.fragment);
      }
    }
  }
};

/**verify the ServerKeyExchange signature (RFC 4492 5.4) with given randoms */
export const verifyServerKeyExchangeSignature = ({
  certPem,
  keyExchange,
  clientRandom,
  serverRandom,
}: {
  certPem: string;
  keyExchange: ServerKeyExchange;
  clientRandom: DtlsRandom;
  serverRandom: DtlsRandom;
}) => {
  const serverParams = Buffer.alloc(4);
  serverParams.writeUInt8(CurveType.named_curve_3, 0);
  serverParams.writeUInt16BE(keyExchange.namedCurve, 1);
  serverParams.writeUInt8(keyExchange.publicKey.length, 3);
  const data = Buffer.concat([
    clientRandom.serialize(),
    serverRandom.serialize(),
    serverParams,
    keyExchange.publicKey,
  ]);
  return verify(
    "sha256",
    data,
    createPublicKey(certPem),
    keyExchange.signature,
  );
};

/** PEM の各行をインデントした文字列（インデント付きテンプレートリテラル相当）を作る。 */
export const indentPem = (pem: string, indent = "    ") =>
  pem
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");

/** 証明書生成テスト用の鍵ペアを作る（ECDSA は P-256、RSA は 2048 bit）。 */
export const createCertificateKeyPair = (type: "ec" | "rsa") =>
  type === "ec"
    ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : generateKeyPairSync("rsa", { modulusLength: 2048 });

/**
 * In-memory transport connected to a peer transport. Every sent datagram is
 * recorded and delivered to the peer asynchronously (like UDP) unless the
 * peer is closed. `sendBehavior` lets a test make sending hang or fail.
 */
export class PairedTransport implements Transport {
  type = "paired";
  address = { address: "127.0.0.1", port: 0, family: "IPv4" } as any;
  closed = false;
  closeCount = 0;
  sent: Buffer[] = [];
  peer?: PairedTransport;
  sendBehavior: "deliver" | "hang" | "reject" = "deliver";
  /**
   * Network impairment: rewrites one sent datagram into the datagrams the
   * peer receives (none = loss, several = re-fragmentation / duplication).
   * Datagrams sent in the same tick are then delivered together.
   */
  impair?: (data: Buffer, index: number) => Buffer[];
  /** With {@link impair}: deliver the datagrams of one tick in reverse order. */
  reverseOrder = false;
  /** One-way latency: deliver each datagram this many ms after it was sent. */
  delayMs = 0;
  onData: (data: Buffer, addr: Address) => void = () => {};
  private impairedCount = 0;
  private pending?: Buffer[];

  send = async (data: Buffer) => {
    this.sent.push(data);
    if (this.sendBehavior === "hang") {
      return new Promise<void>(() => {});
    }
    if (this.sendBehavior === "reject") {
      throw new Error("send failed");
    }
    const peer = this.peer;
    if (!this.closed && peer && !peer.closed) {
      if (this.impair) {
        this.deliverImpaired(peer, this.impair(data, this.impairedCount++));
        return;
      }
      const deliver = () => {
        if (!peer.closed) peer.onData(data, this.address);
      };
      if (this.delayMs > 0) setTimeout(deliver, this.delayMs);
      else setImmediate(deliver);
    }
  };

  private deliverImpaired(peer: PairedTransport, datagrams: Buffer[]) {
    if (this.pending) {
      this.pending.push(...datagrams);
      return;
    }
    this.pending = [...datagrams];
    setImmediate(() => {
      const batch = this.pending ?? [];
      this.pending = undefined;
      if (this.reverseOrder) batch.reverse();
      for (const datagram of batch) {
        if (peer.closed) return;
        peer.onData(datagram, this.address);
      }
    });
  }

  close = async () => {
    this.closed = true;
    this.closeCount++;
  };
}

/** DtlsClient / DtlsServer pair over {@link PairedTransport} (RSA fixture certificate). */
export const createDtlsPair = ({
  client: clientOptions = {},
  server: serverOptions = {},
}: {
  client?: Partial<Options>;
  server?: Partial<Options>;
} = {}) => {
  const clientTransport = new PairedTransport();
  const serverTransport = new PairedTransport();
  clientTransport.peer = serverTransport;
  serverTransport.peer = clientTransport;
  const signatureHash = {
    hash: HashAlgorithm.sha256_4,
    signature: SignatureAlgorithm.rsa_1,
  };
  const server = new DtlsServer({
    transport: serverTransport,
    cert: certPem,
    key: keyPem,
    signatureHash,
    ...serverOptions,
  });
  const client = new DtlsClient({
    transport: clientTransport,
    cert: certPem,
    key: keyPem,
    signatureHash,
    ...clientOptions,
  });
  return { client, server, clientTransport, serverTransport };
};

/** Connect a pair made by {@link createDtlsPair} and wait until both sides are connected. */
export const connectDtlsPair = async (
  pair: ReturnType<typeof createDtlsPair>,
) => {
  const connected = Promise.all([
    pair.client.onConnect.asPromise(),
    pair.server.onConnect.asPromise(),
  ]);
  await pair.client.connect();
  await connected;
};

/** Record-layer view (content type / epoch / fragment) of sent datagrams. */
export const sentRecords = (datagrams: Buffer[]) =>
  datagrams.flatMap((datagram) =>
    parsePacket(datagram).map((packet) => ({
      contentType: packet.recordLayerHeader.contentType,
      epoch: packet.recordLayerHeader.epoch,
      sequenceNumber: packet.recordLayerHeader.sequenceNumber,
      fragment: packet.fragment,
    })),
  );

/** Sent records without sequence numbers (a resend repeats them with new numbers). */
export const recordsWithoutSequence = (datagrams: Buffer[]) =>
  sentRecords(datagrams).map(({ contentType, epoch, fragment }) => ({
    contentType,
    epoch,
    fragment: fragment.toString("hex"),
  }));

export const sentRecordNumbers = (datagrams: Buffer[]) =>
  sentRecords(datagrams).map(
    ({ epoch, sequenceNumber }) => `${epoch}:${sequenceNumber}`,
  );

/** Anti-replay window of the receiving peer (RFC 6347 §4.1.2.6, as OpenSSL / BoringSSL); `lose` drops datagrams before it. */
export const createReplayWindowImpairment = (
  lose: (data: Buffer, index: number) => boolean = () => false,
) => {
  const received = new Set<string>();
  const discarded: string[] = [];
  const impair = (data: Buffer, index: number) => {
    if (lose(data, index)) return [];
    const kept = parsePacket(data).filter((packet) => {
      const { epoch, sequenceNumber } = packet.recordLayerHeader;
      const key = `${epoch}:${sequenceNumber}`;
      if (received.has(key)) {
        discarded.push(key);
        return false;
      }
      received.add(key);
      return true;
    });
    return kept.length ? [Buffer.concat(kept.map((p) => p.serialize()))] : [];
  };
  return { impair, discarded };
};

/**
 * One alert record carrying several alerts (RFC 5246 §6.2.1 lets a record
 * hold several messages of one content type), protected the way `sender`
 * protects its own alerts: plaintext at epoch 0, encrypted with the current
 * epoch after ChangeCipherSpec.
 */
export const createMultiAlertRecord = (
  sender: DtlsClient | DtlsServer,
  alerts: DtlsAlert[],
) => {
  const [packet] = createPlaintext(sender.dtls)(
    [
      {
        type: ContentType.alert,
        fragment: Buffer.concat(
          alerts.map((a) => new Alert(a.level, a.description).serialize()),
        ),
      },
    ],
    ++sender.dtls.recordSequenceNumber,
  );
  return sender.dtls.epoch > 0
    ? sender.cipher.encryptPacket(packet).serialize()
    : packet.serialize();
};

/**
 * A plaintext epoch-0 handshake record (as it would be injected on the path
 * after the handshake): `fragment` is a serialized FragmentedHandshake.
 */
export const createEpoch0HandshakeRecord = (
  sender: DtlsClient | DtlsServer,
  fragment: Buffer,
) =>
  new DtlsPlaintext(
    {
      contentType: ContentType.handshake,
      protocolVersion: sender.dtls.version,
      epoch: 0,
      sequenceNumber: 1000,
      contentLen: fragment.length,
    },
    fragment,
  ).serialize();

/**
 * {@link PairedTransport.impair} that re-fragments every unfragmented
 * plaintext (epoch 0) handshake message into fragments of at most
 * `maxFragmentLength` bytes, one record per datagram, as a peer with a small
 * MTU would send them. `firstFragmentLast` delivers each message's
 * offset-0 fragment after its other fragments (the fragment ending the
 * message then arrives while the start is still missing). `duplicate`
 * repeats every fragment; `dropOnce` loses the first fragment it matches,
 * to force a retransmission.
 */
export const createRefragmentingImpairment = ({
  maxFragmentLength,
  firstFragmentLast = false,
  duplicate = false,
  dropOnce,
}: {
  maxFragmentLength: number;
  firstFragmentLast?: boolean;
  duplicate?: boolean;
  dropOnce?: (fragment: FragmentedHandshake) => boolean;
}) => {
  let dropped = false;
  return (data: Buffer): Buffer[] =>
    parsePacket(data).flatMap((packet) => {
      const { contentType, epoch, sequenceNumber } = packet.recordLayerHeader;
      if (contentType !== ContentType.handshake || epoch !== 0) {
        return [packet.serialize()];
      }
      const handshakes: FragmentedHandshake[] = [];
      for (let start = 0; start < packet.fragment.length; ) {
        const handshake = FragmentedHandshake.deSerialize(
          packet.fragment.subarray(start),
        );
        handshakes.push(handshake);
        start += 12 + handshake.fragment_length;
      }
      return handshakes
        .flatMap((handshake) => {
          if (handshake.fragment_length !== handshake.length) {
            return [handshake];
          }
          const [first, ...rest] = handshake.chunk(maxFragmentLength);
          return firstFragmentLast ? [...rest, first] : [first, ...rest];
        })
        .filter((fragment) => {
          if (!dropped && dropOnce?.(fragment)) {
            dropped = true;
            return false;
          }
          return true;
        })
        .flatMap((fragment) => {
          const record = createHandshakeRecord(fragment, {
            epoch,
            sequenceNumber,
          });
          return duplicate ? [record, record] : [record];
        });
    });
};

/** On-path MITM: `mutate` rewrites (or drops, `undefined`) each unfragmented epoch-0 handshake message of `msgType`. */
export const createHandshakeTamper = ({
  msgType,
  mutate,
}: {
  msgType: number;
  mutate: (body: Buffer) => Buffer | undefined;
}) => {
  return (data: Buffer): Buffer[] =>
    parsePacket(data).flatMap((packet) => {
      const { contentType, epoch, sequenceNumber } = packet.recordLayerHeader;
      if (contentType !== ContentType.handshake || epoch !== 0) {
        return [packet.serialize()];
      }
      const out: Buffer[] = [];
      for (let start = 0; start < packet.fragment.length; ) {
        const handshake = FragmentedHandshake.deSerialize(
          packet.fragment.subarray(start),
        );
        start += 12 + handshake.fragment_length;
        if (
          handshake.msg_type !== msgType ||
          handshake.fragment_length !== handshake.length
        ) {
          out.push(createHandshakeRecord(handshake, { epoch, sequenceNumber }));
          continue;
        }
        const body = mutate(Buffer.from(handshake.fragment));
        if (!body) continue;
        out.push(
          createHandshakeRecord(
            new FragmentedHandshake(
              handshake.msg_type,
              body.length,
              handshake.message_seq,
              0,
              body.length,
              body,
            ),
            { epoch, sequenceNumber },
          ),
        );
      }
      return out;
    });
};

export const flipByte = (buf: Buffer, index: number) => {
  const copy = Buffer.from(buf);
  const i = index < 0 ? copy.length + index : index;
  copy[i] ^= 0x01;
  return copy;
};

export const certificateOptions = (type: "ec" | "rsa") =>
  type === "rsa"
    ? {
        cert: certPem,
        key: keyPem,
        signatureHash: {
          hash: HashAlgorithm.sha256_4,
          signature: SignatureAlgorithm.rsa_1,
        },
      }
    : {
        cert: ecdsaP256CertPem,
        key: ecdsaP256KeyPem,
        signatureHash: {
          hash: HashAlgorithm.sha256_4,
          signature: SignatureAlgorithm.ecdsa_3,
        },
      };

export const mismatchedKeyPem = (type: "ec" | "rsa") =>
  createCertificateKeyPair(type).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;

export const observeDtlsPair = (pair: ReturnType<typeof createDtlsPair>) => {
  const seen = {
    clientConnected: false,
    serverConnected: false,
    clientErrors: [] as Error[],
    serverErrors: [] as Error[],
    clientData: [] as Buffer[],
    serverData: [] as Buffer[],
  };
  pair.client.onConnect.subscribe(() => {
    seen.clientConnected = true;
  });
  pair.server.onConnect.subscribe(() => {
    seen.serverConnected = true;
  });
  pair.client.onError.subscribe((e) => seen.clientErrors.push(e));
  pair.server.onError.subscribe((e) => seen.serverErrors.push(e));
  pair.client.onData.subscribe((d) => seen.clientData.push(d));
  pair.server.onData.subscribe((d) => seen.serverData.push(d));
  return seen;
};

/** The only error, when it is a local DtlsAlertError; otherwise undefined. */
export const localAlert = (errors: Error[]) => {
  const alerts = errors.filter(
    (e): e is DtlsAlertError =>
      e instanceof DtlsAlertError && e.source === "local",
  );
  return alerts.length === 1 && errors.length === 1 ? alerts[0] : undefined;
};

/** CCS or an epoch>0 handshake record (Finished); not application data / alerts. */
export const isFlight6Datagram = (data: Buffer) =>
  parsePacket(data).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.changeCipherSpec ||
      (p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch > 0),
  );

/** Emulates a peer that sends each record alone (werift before flight packing); install after any `send` interception. */
export const sendEachRecordAlone = (transport: { send: Transport["send"] }) => {
  const send = transport.send;
  transport.send = async (data: Buffer, ...rest: unknown[]) => {
    const records: Buffer[] = [];
    for (let offset = 0; offset + 13 <= data.length; ) {
      const end = offset + 13 + data.readUInt16BE(offset + 11);
      records.push(data.subarray(offset, end));
      offset = end;
    }
    await Promise.all(records.map((record) => (send as any)(record, ...rest)));
  };
};

export const isChangeCipherSpecDatagram = (data: Buffer) =>
  parsePacket(data).some(
    (p) => p.recordLayerHeader.contentType === ContentType.changeCipherSpec,
  );

export const createTestDtls12ClientHello = () =>
  new ClientHello(
    { major: 254, minor: 253 },
    new DtlsRandom(),
    Buffer.alloc(0),
    Buffer.alloc(0),
    [0xc02f],
    [0],
    [],
  );

/** Client DtlsContext in flight 1 whose Flight3 loop ends after its first send; `sent` records every datagram. */
export const arrangeFlight3Client = async ({
  sentClientHello = false,
  dualStackCookieClientHello,
}: {
  sentClientHello?: boolean;
  /** State after a dual-stack Flight1 sent its cookie ClientHello (message_seq 0) from `firstRecord`. */
  dualStackCookieClientHello?: {
    cookieFill: number;
    firstClientHelloRecords: number[];
    firstRecord: number;
  };
} = {}) => {
  const transport = await UdpTransport.init("udp4");
  transport.rinfo = { address: "127.0.0.1", port: 9 } as any;
  const sent: Buffer[] = [];
  transport.send = async (buf: Buffer) => {
    sent.push(Buffer.from(buf));
  };
  const dtls = new DtlsContext({ transport } as any, SessionType.CLIENT);
  dtls.flight = 1;
  dtls.flightSleep = async () => {
    dtls.flight = 5;
  };
  const hello = createTestDtls12ClientHello();
  if (sentClientHello) {
    hello.messageSeq = 0;
    dtls.sequenceNumber = 1;
  }
  if (dualStackCookieClientHello) {
    hello.messageSeq = 0;
    hello.cookie = Buffer.alloc(20, dualStackCookieClientHello.cookieFill);
    dtls.cookie = hello.cookie;
    dtls.sequenceNumber = 1;
    for (const seq of dualStackCookieClientHello.firstClientHelloRecords) {
      dtls.clientHelloRecordSequences.add(seq);
    }
    dtls.clientHelloRecordSequences.add(dualStackCookieClientHello.firstRecord);
    dtls.cookieClientHelloFirstRecordSequence =
      dualStackCookieClientHello.firstRecord;
    dtls.continueRecordSequenceFrom(
      0,
      dualStackCookieClientHello.firstRecord + 1,
    );
  }
  dtls.lastFlight = [hello] as any;
  return {
    transport,
    sent,
    dtls,
    hello,
    udp: new TransportContext(transport),
    hvr: (fill: number) =>
      new ServerHelloVerifyRequest(
        { major: 254, minor: 253 },
        Buffer.alloc(20, fill),
      ),
  };
};

export const waitUntil = async (condition: () => boolean, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return condition();
};

/** Tags every received datagram with `rxGeneration: current()`; call after the socket installed `onData`. */
export const deliverWithRxGeneration = (
  transport: PairedTransport,
  current: () => number,
) => {
  const deliver = transport.onData as (
    data: Buffer,
    addr: Address,
    meta?: { rxGeneration?: number },
  ) => void;
  transport.onData = ((
    data: Buffer,
    addr: Address,
    meta?: { rxGeneration?: number },
  ) => deliver(data, addr, meta ?? { rxGeneration: current() })) as any;
  return {
    inject: (data: Buffer, rxGeneration: number) =>
      deliver(data, transport.peer?.address, { rxGeneration }),
  };
};

/** RSA certificate (2.5 KB DER) larger than one DTLS 1.2 handshake fragment. */
export const largeCertificateOptions = () => ({
  cert: readFileSync(join(__dirname, "../assets/large_cert.pem"), "utf8"),
  key: readFileSync(join(__dirname, "../assets/large_key.pem"), "utf8"),
  signatureHash: {
    hash: HashAlgorithm.sha256_4,
    signature: SignatureAlgorithm.rsa_1,
  },
});

export const rsaCertificateOptionsOfSize = (bits: number) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: bits,
  });
  const notBefore = new Date();
  const cert = createSelfSignedCertificatePem({
    publicKey,
    privateKey,
    signatureAlgorithm: "rsa-sha256",
    name: [["CN", `werift-rsa-${bits}`]],
    notBefore,
    notAfter: new Date(notBefore.getTime() + 24 * 60 * 60 * 1000),
  });
  return {
    cert,
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    signatureHash: {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.rsa_1,
    },
  };
};

/** ECDSA P-256 certificate whose DER exceeds one plaintext record (2^14 bytes). */
export const hugeCertificateOptions = () => {
  const { publicKey, privateKey } = createCertificateKeyPair("ec");
  const notBefore = new Date();
  const cert = createSelfSignedCertificatePem({
    publicKey,
    privateKey,
    signatureAlgorithm: "ecdsa-sha256",
    name: Array.from(
      { length: 300 },
      (_, i) =>
        ["O", `werift-huge-certificate-${i}-${"x".repeat(40)}`] as const,
    ) as [CertificateNameAttribute, string][],
    notBefore,
    notAfter: new Date(notBefore.getTime() + 24 * 60 * 60 * 1000),
  });
  return {
    cert,
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    signatureHash: {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.ecdsa_3,
    },
  };
};

/**
 * Self-signed ECDSA P-256 certificate of about `bytes` DER bytes (padded with
 * Organization attributes), standing in for a large chain such as three
 * ML-DSA-65 certificates (~16 KB).
 */
export const certificateOptionsOfSize = (bytes: number) => {
  const { publicKey, privateKey } = createCertificateKeyPair("ec");
  const notBefore = new Date();
  const attribute = (i: number) =>
    ["O", `werift-large-chain-${i}-${"x".repeat(40)}`] as const;
  const cert = createSelfSignedCertificatePem({
    publicKey,
    privateKey,
    signatureAlgorithm: "ecdsa-sha256",
    name: Array.from({ length: Math.ceil(bytes / 75) }, (_, i) =>
      attribute(i),
    ) as [CertificateNameAttribute, string][],
    notBefore,
    notAfter: new Date(notBefore.getTime() + 24 * 60 * 60 * 1000),
  });
  return {
    cert,
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    signatureHash: {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.ecdsa_3,
    },
  };
};

/** Deterministic loss pattern: drops about `rate` of the datagrams (seeded LCG). */
export const seededLoss = (rate: number, seed: number) => {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32 < rate;
  };
};

export const carriesClientHelloOnly = (data: Buffer) => {
  const records = parsePacket(data);
  return (
    records.length === 1 &&
    records[0].recordLayerHeader.contentType === ContentType.handshake &&
    records[0].recordLayerHeader.epoch === 0 &&
    records[0].fragment[0] === HandshakeType.client_hello_1
  );
};

/** Violations of: datagram ≤ `maxDatagram`, record plaintext ≤ 2^14, unique epoch / sequence number. */
export const wireInvariantViolations = (
  datagrams: Buffer[],
  maxDatagram: number,
) => {
  const violations: string[] = [];
  for (const d of datagrams) {
    if (d.length > maxDatagram && !carriesClientHelloOnly(d)) {
      violations.push(`datagram ${d.length} bytes`);
    }
  }
  for (const r of sentRecords(datagrams)) {
    if (r.epoch === 0 && r.fragment.length > 2 ** 14) {
      violations.push(`plaintext record ${r.fragment.length} bytes`);
    }
  }
  const numbers = sentRecordNumbers(datagrams);
  const seen = new Set<string>();
  for (const n of numbers) {
    if (seen.has(n)) violations.push(`record number ${n} reused`);
    seen.add(n);
  }
  return violations;
};

/** Plaintext (epoch 0) handshake type of a single-record datagram, or -1. */
export const plaintextHandshakeType = (record: Buffer) => {
  const [p] = parsePacket(record);
  return p.recordLayerHeader.contentType === ContentType.handshake &&
    p.recordLayerHeader.epoch === 0
    ? FragmentedHandshake.deSerialize(p.fragment).msg_type
    : -1;
};

/** Captures the server's Flight4 records after its HelloVerifyRequest until `release()`; `deliver(type)` hands one to the client. */
export const captureServerFlight4 = (
  pair: ReturnType<typeof createDtlsPair>,
) => {
  const captured: Buffer[] = [];
  let capturing = true;
  pair.serverTransport.impair = (data) => {
    const records = parsePacket(data).map((p) => p.serialize());
    if (
      !capturing ||
      records.some(
        (r) =>
          plaintextHandshakeType(r) === HandshakeType.hello_verify_request_3,
      )
    ) {
      return [data];
    }
    captured.push(...records);
    return [];
  };
  const deliverToClient = pair.clientTransport.onData;
  return {
    captured,
    /** Resolves once the whole Flight4 (up to ServerHelloDone) was captured. */
    complete: () =>
      waitUntil(() =>
        captured.some(
          (r) =>
            plaintextHandshakeType(r) === HandshakeType.server_hello_done_14,
        ),
      ),
    deliver: (type: number) => {
      const record = captured.find((r) => plaintextHandshakeType(r) === type);
      if (!record) throw new Error(`no captured handshake type ${type}`);
      deliverToClient(record, pair.serverTransport.address);
    },
    release: () => {
      capturing = false;
    },
  };
};

/**
 * Peer restart on the same transport (RFC 6347 §4.2.8): a new DtlsClient that
 * sends from the pair client's address and receives everything sent to it,
 * while the old client keeps its association. `options` override the RSA
 * fixture certificate of {@link createDtlsPair}.
 */
export const createRestartingDtlsClient = (
  pair: ReturnType<typeof createDtlsPair>,
  options: Partial<Options> = {},
) => {
  const transport = new PairedTransport();
  transport.address = pair.clientTransport.address;
  transport.peer = pair.serverTransport;
  const deliverToOldClient = pair.clientTransport.onData;
  pair.clientTransport.onData = (data, addr) => {
    deliverToOldClient(data, addr);
    transport.onData(data, addr);
  };
  const client = new DtlsClient({
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash: {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.rsa_1,
    },
    ...options,
  });
  const seen = {
    connected: false,
    errors: [] as Error[],
    data: [] as Buffer[],
  };
  client.onConnect.subscribe(() => {
    seen.connected = true;
  });
  client.onError.subscribe((e) => seen.errors.push(e));
  client.onData.subscribe((d) => seen.data.push(d));
  return { client, transport, seen };
};

/** Connected pair plus a counter of the server's onPeerRestart / onConnect / onClose events. */
export const connectObservedDtlsPair = async (
  options: Parameters<typeof createDtlsPair>[0] = {},
) => {
  const pair = createDtlsPair(options);
  const seen = observeDtlsPair(pair);
  await connectDtlsPair(pair);
  const events = { peerRestarts: 0, serverConnects: 0, serverCloses: 0 };
  pair.server.onPeerRestart.subscribe(() => events.peerRestarts++);
  pair.server.onConnect.subscribe(() => events.serverConnects++);
  pair.server.onClose.subscribe(() => events.serverCloses++);
  return { pair, seen, events };
};

/** The server's epoch-1 application data still flows to the old client and back. */
export const expectOldAssociationWorks = async (
  pair: ReturnType<typeof createDtlsPair>,
  seen: ReturnType<typeof observeDtlsPair>,
  label: string,
) => {
  const serverBefore = seen.serverData.length;
  const clientBefore = seen.clientData.length;
  await pair.client.send(Buffer.from(`${label}-from-client`));
  await pair.server.send(Buffer.from(`${label}-from-server`));
  await waitUntil(
    () =>
      seen.serverData.length > serverBefore &&
      seen.clientData.length > clientBefore,
    2000,
  );
  return {
    server: seen.serverData.slice(serverBefore).map(String),
    client: seen.clientData.slice(clientBefore).map(String),
  };
};

/** The DTLS 1.3 engine of a DtlsClient / DtlsServer (undefined before / after 1.3). */
export const dtls13Engine = (side: DtlsClient | DtlsServer) =>
  (side as unknown as { engine13: Dtls13Connection }).engine13;

/**
 * DTLS 1.3 DtlsClient / DtlsServer over {@link PairedTransport}, connected,
 * with {@link observeDtlsPair} watching errors and data from the start.
 */
export const connectDtls13PairedPair = async (
  options: Partial<Options> = {},
) => {
  const dtls13 = {
    protocolVersions: [DtlsVersion.V1_3],
    addressValidation: "none" as const,
    ...options,
  };
  const pair = createDtlsPair({ client: dtls13, server: dtls13 });
  const seen = observeDtlsPair(pair);
  await connectDtlsPair(pair);
  // onConnect fires before the final Finished is ACKed: let that ACK go out
  await settlePairedTransport();
  return { ...pair, seen };
};

/**
 * A partial fragment (`[start, end)` of a `length`-byte message) whose
 * message_seq is `seqAhead` past the next one `receiver` expects.
 */
export const futureHandshakeFragment = (
  receiver: DtlsClient | DtlsServer,
  { seqAhead = 3, length = 600, start = 0, end = 200, msg_type = 4 } = {},
) => {
  const message_seq = dtls13Engine(receiver).nextReceiveSeq + seqAhead;
  const body = Buffer.alloc(length, 0x5a);
  return sliceHandshake(
    new FragmentedHandshake(msg_type, length, message_seq, 0, length, body),
    start,
    end,
  );
};

/**
 * One handshake fragment as an epoch ≥ 2 record encrypted with `sender`'s
 * current write keys (a fresh record number each call, as a retransmission).
 */
export const encryptedHandshakeRecord = (
  sender: DtlsClient | DtlsServer,
  fragment: FragmentedHandshake,
) => {
  const engine = dtls13Engine(sender);
  const epoch = engine.epochs.get(engine.writeEpoch);
  if (!epoch?.writeKeys) throw new Error("no DTLS 1.3 write keys");
  return encryptRecord(fragment.serialize(), ContentType.handshake, epoch);
};

/**
 * One epoch ≥ 2 handshake record of `sender` carrying `fragments` (several
 * handshake fragments in one record), with its record number, so a test can
 * resend the very same record (same bytes, same record number).
 */
export const encryptedHandshakeRecordWithNumber = (
  sender: DtlsClient | DtlsServer,
  fragments: readonly FragmentedHandshake[],
) => {
  const engine = dtls13Engine(sender);
  const epoch = engine.epochs.get(engine.writeEpoch);
  if (!epoch?.writeKeys) throw new Error("no DTLS 1.3 write keys");
  const sequenceNumber = epoch.writeSequence;
  const record = encryptRecord(
    Buffer.concat(fragments.map((f) => f.serialize())),
    ContentType.handshake,
    epoch,
  );
  return { record, epoch: epoch.epoch, sequenceNumber };
};

/** Let the PairedTransport deliveries and the handlers they trigger run. */
export const settlePairedTransport = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Send `data` both ways over a connected pair and wait until both sides got it. */
export const echoBothWays = async (
  pair: ReturnType<typeof createDtlsPair>,
  seen: ReturnType<typeof observeDtlsPair>,
  data = Buffer.from("ping"),
) => {
  const clientReceived = seen.clientData.length;
  const serverReceived = seen.serverData.length;
  await pair.client.send(data);
  await pair.server.send(data);
  await waitUntil(
    () =>
      seen.serverData.length > serverReceived &&
      seen.clientData.length > clientReceived,
  );
  return {
    server: seen.serverData.at(-1),
    client: seen.clientData.at(-1),
  };
};

/**
 * The records of one ClientHello datagram re-sent as `parts` handshake
 * fragments (RFC 6347 §4.2.3), each in its own datagram. `order` permutes the
 * fragment indexes (repeat an index to duplicate a fragment).
 */
export const splitClientHelloDatagram = (
  data: Buffer,
  parts: number,
  order: number[] = Array.from({ length: parts }, (_, i) => i),
) => {
  const [record] = parsePacket(data);
  const whole = FragmentedHandshake.deSerialize(record.fragment);
  const chunks = whole.chunk(Math.ceil(whole.fragment.length / parts));
  return order.map((index) =>
    createHandshakeRecord(chunks[index], {
      sequenceNumber: record.recordLayerHeader.sequenceNumber + index,
    }),
  );
};

/**
 * {@link PairedTransport.impair} for DTLS 1.3 paths: every epoch-0 handshake
 * record is re-cut into fragments of `sizes[n % sizes.length]` bytes (`n`
 * counts the datagrams, so each retransmission is cut at other boundaries),
 * one record per datagram with the original record number (epoch 0 has no
 * replay window); the first partial fragment of each message arrives
 * `burst` extra times, ahead of the rest of the message. `lose()` drops
 * whole datagrams first; ciphertext records pass unchanged.
 */
export const createDuplicateBurstImpairment = ({
  sizes,
  burst,
  lose = () => false,
}: {
  sizes: readonly number[];
  burst: number;
  lose?: () => boolean;
}) => {
  const burstMessages = new Set<string>();
  const counts = { bursts: 0, refragmented: 0 };
  let n = 0;
  const impair = (data: Buffer): Buffer[] => {
    const size = sizes[n++ % sizes.length]!;
    if (lose()) return [];
    const out: Buffer[] = [];
    let offset = 0;
    // DTLSPlaintext records (13-byte header) precede the unified-header ciphertext
    while (offset + 13 <= data.length && (data[offset]! & 0xe0) !== 0x20) {
      const end = offset + 13 + data.readUInt16BE(offset + 11);
      const type = data[offset];
      const epoch = data.readUInt16BE(offset + 3);
      const sequenceNumber = data.readUIntBE(offset + 5, 6);
      const body = data.subarray(offset + 13, end);
      if (type !== ContentType.handshake || epoch !== 0) {
        out.push(Buffer.from(data.subarray(offset, end)));
        offset = end;
        continue;
      }
      offset = end;
      for (let at = 0; at + 12 <= body.length; ) {
        const hs = FragmentedHandshake.deSerialize(body.subarray(at));
        at += 12 + hs.fragment_length;
        for (let start = 0; start < hs.fragment_length; start += size) {
          const length = Math.min(size, hs.fragment_length - start);
          const piece = new FragmentedHandshake(
            hs.msg_type,
            hs.length,
            hs.message_seq,
            hs.fragment_offset + start,
            length,
            hs.fragment.subarray(start, start + length),
          );
          const record = serializePlaintextRecord(
            ContentType.handshake,
            0,
            sequenceNumber,
            piece.serialize(),
          );
          const key = `${hs.msg_type}:${hs.message_seq}`;
          if (length < hs.length && !burstMessages.has(key)) {
            burstMessages.add(key);
            counts.bursts++;
            for (let i = 0; i < burst; i++) out.push(Buffer.from(record));
          }
          out.push(record);
        }
        if (hs.fragment_length > size) counts.refragmented++;
      }
    }
    if (offset < data.length) out.push(Buffer.from(data.subarray(offset)));
    return out;
  };
  return { impair, counts };
};

/**
 * Track the largest number of partial messages and buffered bytes any
 * DTLS 1.3 reassembler (`addFrom`) reached while the spy is installed.
 */
export const trackReassemblerHighWater = () => {
  const high = { size: 0, bufferedBytes: 0 };
  const addFrom = HandshakeReassembler.prototype.addFrom;
  vi.spyOn(HandshakeReassembler.prototype, "addFrom").mockImplementation(
    function (this: HandshakeReassembler, ...args) {
      const result = addFrom.apply(this, args);
      high.size = Math.max(high.size, this.size);
      high.bufferedBytes = Math.max(high.bufferedBytes, this.bufferedBytes);
      return result;
    },
  );
  return high;
};

/**
 * Cleanups a test registers while it arranges (sockets, `openssl` processes,
 * temporary files); `runTestCleanups` runs them in reverse order from
 * `afterEach`.
 */
export type TestCleanups = (() => unknown)[];

export const runTestCleanups = async (cleanups: TestCleanups) => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await Promise.resolve()
      .then(cleanup)
      .catch(() => {});
  }
};

/** Shared Arrange: OpenSSL `-cert` / `-key` files of the fixture RSA or ECDSA P-256 certificate. */
export const opensslPemFiles = (cleanups: TestCleanups, type: "ec" | "rsa") => {
  if (type === "rsa") {
    return { certFile: "./assets/cert.pem", keyFile: "./assets/key.pem" };
  }
  const files = writeOpensslPemFiles(ecdsaP256CertPem, ecdsaP256KeyPem);
  cleanups.push(files.cleanup);
  return files;
};

/** Shared Arrange: `openssl s_server -dtls1_2` with a certificate of `type` and its output collected. */
export const arrangeOpensslDtls12Server = async (
  cleanups: TestCleanups,
  type: "ec" | "rsa",
  extraArgs: string[],
) => {
  const server = await spawnOpensslDtls12Server(
    extraArgs,
    opensslPemFiles(cleanups, type),
  );
  cleanups.push(server.close);
  return { ...server, output: collectOpensslOutput(server.stdout) };
};

/** Shared Arrange: a werift client with a certificate of `type`, offering SRTP, pointed at `127.0.0.1:port`. */
export const arrangeDtls12KeyClient = async (
  cleanups: TestCleanups,
  type: "ec" | "rsa",
  port: number,
  protocolVersions: DtlsVersion[] = [DtlsVersion.V1_2],
) => {
  const transport = await UdpTransport.init("udp4");
  transport.rinfo = { address: "127.0.0.1", port };
  const client = new DtlsClient({
    transport,
    ...certificateOptions(type),
    protocolVersions,
    srtpProfiles: [0x0001],
  });
  cleanups.push(() => transport.close());
  cleanups.push(() => client.close());
  return { client, transport };
};

/** Shared Arrange: a werift server with a certificate of `type`, accepting SRTP, on a random UDP port. */
export const arrangeDtls12KeyServer = async (
  cleanups: TestCleanups,
  type: "ec" | "rsa",
  options: Partial<Options> = {},
) => {
  const transport = await UdpTransport.init("udp4");
  const server = new DtlsServer({
    transport,
    ...certificateOptions(type),
    srtpProfiles: [0x0001],
    ...options,
  });
  cleanups.push(() => transport.close());
  cleanups.push(() => server.close());
  return { server, transport };
};

/** Resolve when `socket` connects, reject on its first error. */
export const waitForDtlsConnect = (socket: DtlsSocket, timeoutMs = 12_000) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("DTLS connect timeout")),
      timeoutMs,
    );
    socket.onConnect.subscribe(() => {
      clearTimeout(timer);
      resolve();
    });
    socket.onError.subscribe((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

/** Resolve with the first application data `socket` receives. */
export const nextDtlsAppData = (socket: DtlsSocket, timeoutMs = 8_000) =>
  new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("no application data")),
      timeoutMs,
    );
    socket.onData.once((data) => {
      clearTimeout(timer);
      resolve(data.toString());
    });
  });

/** The `EXTRACTOR-dtls_srtp` value an `openssl` command printed (`-keymatexport`), as lower-case hex. */
export const opensslKeyingMaterial = (output: string) =>
  /Keying material: ([0-9A-F]+)/.exec(output)?.[1]?.toLowerCase();

/**
 * Shared Arrange: a DTLS 1.2 AEAD cipher of `suite` with its keys derived
 * (`init`) from the given secrets, as both ends of a connection derive them.
 */
export const initializedDtls12Cipher = (
  suite: number,
  {
    masterSecret,
    serverRandom,
    clientRandom,
  }: { masterSecret: Buffer; serverRandom: Buffer; clientRandom: Buffer },
) => {
  const cipher = createCipher(suite);
  cipher.init(masterSecret, serverRandom, clientRandom);
  return cipher;
};

/** message_seq and cookie of every epoch-0 ClientHello record in one datagram. */
export const clientHellosOf = (datagram: Buffer) =>
  parsePacket(datagram)
    .filter(
      (p) =>
        p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch === 0 &&
        p.fragment[0] === HandshakeType.client_hello_1,
    )
    .map((p) => {
      const { cookie } = ClientHello.deSerialize(p.fragment.subarray(12));
      return {
        messageSeq: p.fragment.readUInt16BE(4),
        cookieLength: cookie.length,
        cookie: cookie.toString("hex"),
      };
    });

/** Whether a datagram carries a cookie ClientHello with message_seq other than 1. */
export const isCookieHelloNotSeq1 = (data: Buffer) =>
  clientHellosOf(data).some((h) => h.cookieLength > 0 && h.messageSeq !== 1);

/** `message_seq:hasCookie` of every ClientHello the client sent, in send order. */
export const sentHelloShapeSequence = (sent: Buffer[]) =>
  sent
    .flatMap(clientHellosOf)
    .map((h) => `${h.messageSeq}:${h.cookieLength > 0}`);

/** Distinct `message_seq:hasCookie` of the ClientHellos the client sent. */
export const sentHelloShapes = (sent: Buffer[]) => [
  ...new Set(sentHelloShapeSequence(sent)),
];

/**
 * An unauthenticated DTLS 1.2 HelloVerifyRequest record (message_seq 0 unless
 * given) as an off-path forger or a server that does not echo record numbers
 * sends it.
 */
export const helloVerifyRequestRecord = ({
  cookie = Buffer.alloc(16, 0xab),
  recordNumber = 0,
  messageSeq = 0,
}: {
  cookie?: Buffer;
  recordNumber?: number;
  messageSeq?: number;
} = {}) => {
  const hvr = new ServerHelloVerifyRequest({ major: 254, minor: 253 }, cookie);
  hvr.messageSeq = messageSeq;
  const fragment = hvr.toFragment();
  fragment.message_seq = messageSeq;
  return createPlaintext(new DtlsContext({} as Options, SessionType.SERVER))(
    [{ type: ContentType.handshake, fragment: fragment.serialize() }],
    recordNumber,
  )[0].serialize();
};

/** Whether a datagram carries a HelloVerifyRequest. */
export const carriesHelloVerifyRequest = (data: Buffer) =>
  parsePacket(data).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.handshake &&
      p.fragment[0] === HandshakeType.hello_verify_request_3,
  );

/**
 * Put a pion/dtls-like DTLS 1.2 server in front of the werift DTLS 1.2 server
 * of `pair`, on the wire only: a cookie ClientHello whose message_seq is not
 * 1 is not handshaken (pion/dtls v3 drops it; with `answerCookieHelloWithHvr`
 * the server answers it with its last HelloVerifyRequest again), and every
 * epoch-0 server record is numbered from the server's own counter instead of
 * echoing the ClientHello's record number; every HelloVerifyRequest repeats
 * the first cookie (pion/dtls mints one per association; the werift server
 * behind still accepts it within its cookie lifetime). `dropFirstHvrs` loses the first
 * HelloVerifyRequests, so the client sends CH-A more often before its
 * HelloVerifyRequest arrives.
 */
export const emulateStrictMessageSeqServer = (
  pair: ReturnType<typeof createDtlsPair>,
  {
    answerCookieHelloWithHvr = false,
    dropFirstHvrs = 0,
  }: { answerCookieHelloWithHvr?: boolean; dropFirstHvrs?: number } = {},
) => {
  const stats = {
    hvrsSent: 0,
    cookieHellosIgnored: 0,
    /** Hex cookies of the server's HelloVerifyRequests. */
    cookies: new Set<string>(),
  };
  let nextRecordNumber = 0;
  let lastHvr: Buffer | undefined;
  /** Renumber the epoch-0 records of a server datagram from the server counter. */
  const renumber = (data: Buffer) => {
    const out = Buffer.from(data);
    for (let off = 0; off + 13 <= out.length; ) {
      if (out.readUInt16BE(off + 3) === 0) {
        out.writeUIntBE(nextRecordNumber++, off + 5, 6);
      }
      off += 13 + out.readUInt16BE(off + 11);
    }
    return out;
  };
  const deliverToClient = (data: Buffer) =>
    setImmediate(() => {
      if (!pair.clientTransport.closed) {
        pair.clientTransport.onData(data, pair.serverTransport.address);
      }
    });
  pair.clientTransport.impair = (data) => {
    if (!isCookieHelloNotSeq1(data)) return [data];
    stats.cookieHellosIgnored++;
    if (answerCookieHelloWithHvr && lastHvr) {
      stats.hvrsSent++;
      deliverToClient(renumber(Buffer.from(lastHvr)));
    }
    return [];
  };
  let firstCookie: Buffer | undefined;
  /** pion/dtls mints one cookie per association: repeat the first one. */
  const repeatFirstCookie = (out: Buffer) => {
    for (let off = 0; off + 13 <= out.length; ) {
      const body = off + 13;
      if (
        out[off] === ContentType.handshake &&
        out[body] === HandshakeType.hello_verify_request_3
      ) {
        const cookieOffset = body + 12 + 3;
        const length = out[body + 12 + 2];
        const cookie = out.subarray(cookieOffset, cookieOffset + length);
        firstCookie ??= Buffer.from(cookie);
        if (firstCookie.length === length) firstCookie.copy(cookie);
        stats.cookies.add(cookie.toString("hex"));
      }
      off += 13 + out.readUInt16BE(off + 11);
    }
    return out;
  };
  pair.serverTransport.impair = (data) => {
    if (!carriesHelloVerifyRequest(data)) return [renumber(data)];
    const out = repeatFirstCookie(renumber(data));
    lastHvr = out;
    stats.hvrsSent++;
    return stats.hvrsSent <= dropFirstHvrs ? [] : [out];
  };
  return stats;
};

/**
 * Deliver `forged` datagrams to the client of `pair` `delayMs` after the
 * first datagram the client sends that `trigger` matches (wrapping the
 * client's current {@link PairedTransport.impair}). Returns how many were
 * delivered.
 */
export const forgeAfterClientSends = (
  pair: ReturnType<typeof createDtlsPair>,
  trigger: (data: Buffer) => boolean,
  forged: Buffer[],
  delayMs = 0,
) => {
  const stats = { delivered: 0 };
  const inner = pair.clientTransport.impair;
  let fired = false;
  pair.clientTransport.impair = (data, index) => {
    if (!fired && trigger(data)) {
      fired = true;
      setTimeout(() => {
        for (const datagram of forged) {
          if (pair.clientTransport.closed) return;
          stats.delivered++;
          pair.clientTransport.onData(datagram, pair.serverTransport.address);
        }
      }, delayMs);
    }
    return inner ? inner(data, index) : [data];
  };
  return stats;
};

/** Whether a datagram carries a cookie ClientHello. */
export const carriesCookieHello = (data: Buffer) =>
  clientHellosOf(data).some((h) => h.cookieLength > 0);

/**
 * Lose every server datagram of `pair` except HelloVerifyRequests for the
 * first `ms` after the call (the server's flight 4 and its retransmissions).
 */
export const loseServerFlightsExceptHvrFor = (
  pair: ReturnType<typeof createDtlsPair>,
  ms: number,
) => {
  const startedAt = performance.now();
  const stats = { lost: 0 };
  pair.serverTransport.impair = (data) => {
    if (
      performance.now() - startedAt < ms &&
      !carriesHelloVerifyRequest(data)
    ) {
      stats.lost++;
      return [];
    }
    return [data];
  };
  return stats;
};
