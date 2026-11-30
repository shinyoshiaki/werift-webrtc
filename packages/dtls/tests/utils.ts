import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import type { Address, Transport } from "../../common/src";
import { UdpTransport } from "../../common/src";
import { type DtlsAlert, DtlsAlertError, DtlsClient, DtlsServer } from "../src";
import {
  CipherSuite,
  CurveType,
  HashAlgorithm,
  NamedCurveAlgorithm,
  SignatureAlgorithm,
  signatures,
} from "../src/cipher/const";
import { SessionType } from "../src/cipher/suites/abstract";
import {
  type CertificateNameAttribute,
  createSelfSignedCertificatePem,
} from "../src/context/certificate";
import { CipherContext } from "../src/context/cipher";
import { DtlsContext } from "../src/context/dtls";
import { TransportContext } from "../src/context/transport";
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
import type { HandshakeReassembler } from "../src/record/message/reassembler";
import { parsePacket } from "../src/record/receive";
import type { Options } from "../src/socket";
import { certPem, ecdsaP256CertPem, ecdsaP256KeyPem, keyPem } from "./fixture";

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

/** DTLS 1.2 ClientHello (ECDSA / P-256) with extra extensions appended. */
export const createDtls12ClientHello = (
  extraExtensions: { type: number; data: Buffer }[] = [],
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
    [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195],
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

/**
 * Sent records without their record sequence number: a resent flight must
 * repeat the plaintext records of its first send, with new sequence numbers
 * (RFC 6347 §4.1).
 */
export const recordsWithoutSequence = (datagrams: Buffer[]) =>
  sentRecords(datagrams).map(({ contentType, epoch, fragment }) => ({
    contentType,
    epoch,
    fragment: fragment.toString("hex"),
  }));

/** `epoch:sequenceNumber` of every sent record (each must be unique). */
export const sentRecordNumbers = (datagrams: Buffer[]) =>
  sentRecords(datagrams).map(
    ({ epoch, sequenceNumber }) => `${epoch}:${sequenceNumber}`,
  );

/**
 * Network impairment that gives the receiving peer an anti-replay window
 * (RFC 6347 §4.1.2.6), as OpenSSL / BoringSSL have: a record whose epoch /
 * sequence number was already received is discarded. `lose` drops a whole
 * datagram on the path, before it reaches the window.
 */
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

/**
 * On-path attacker for {@link PairedTransport.impair} (the single
 * handshake-rewriting MITM of the DTLS 1.2 peer-authentication tests):
 * every unfragmented plaintext (epoch 0) handshake message of `msgType` is
 * passed to `mutate`, which returns the replacement body (the handshake
 * header length is updated) or `undefined` to drop the message. Other
 * records are forwarded unchanged.
 */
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

/** Copy of `buf` with the byte at `index` (negative: from the end) XOR-ed. */
export const flipByte = (buf: Buffer, index: number) => {
  const copy = Buffer.from(buf);
  const i = index < 0 ? copy.length + index : index;
  copy[i] ^= 0x01;
  return copy;
};

/** Certificate / key / signatureHash options of one key type (DTLS 1.2). */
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

/**
 * A private key of the same type that does not belong to the certificate of
 * {@link certificateOptions}: signatures made with it fail verification.
 */
export const mismatchedKeyPem = (type: "ec" | "rsa") =>
  createCertificateKeyPair(type).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;

/**
 * Shared Arrange of the DTLS 1.2 peer-authentication tests: a pair made by
 * {@link createDtlsPair} whose public events are recorded.
 */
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

/**
 * The single local {@link DtlsAlertError} reported on onError, or undefined
 * (no error, another error, or more than one).
 */
export const localAlert = (errors: Error[]) => {
  const alerts = errors.filter(
    (e): e is DtlsAlertError =>
      e instanceof DtlsAlertError && e.source === "local",
  );
  return alerts.length === 1 && errors.length === 1 ? alerts[0] : undefined;
};

/**
 * Whether a datagram sent by a DTLS 1.2 server carries its Flight6: the
 * ChangeCipherSpec or a protected (epoch > 0) handshake record (Finished).
 * Application data and alerts are not Flight6.
 */
export const isFlight6Datagram = (data: Buffer) =>
  parsePacket(data).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.changeCipherSpec ||
      (p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch > 0),
  );

/**
 * Make `transport` send each DTLS record of a datagram as its own datagram,
 * as a peer that does not pack the records of a flight together does
 * (werift before it packed whole flights). Tests that reorder, hold or drop
 * a ChangeCipherSpec apart from the Finished of the same flight use it,
 * since werift now sends both in one datagram. Wraps the current `send`, so
 * call it after any `send` interception the test installs (an `impair`
 * function then sees one record per call).
 */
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

/** Whether `data` carries a ChangeCipherSpec record. */
export const isChangeCipherSpecDatagram = (data: Buffer) =>
  parsePacket(data).some(
    (p) => p.recordLayerHeader.contentType === ContentType.changeCipherSpec,
  );

/**
 * A minimal DTLS 1.2 ClientHello (TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256, no
 * extensions) for unit tests that drive the HelloVerifyRequest flights.
 */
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

/**
 * Shared Arrange of the Flight3 (HelloVerifyRequest) unit tests: a client
 * DtlsContext in flight 1 whose last flight is the ClientHello `hello`
 * (message_seq 0 already sent when `sentClientHello`), a transport that
 * records every datagram, and a retransmission sleep that ends the Flight3
 * loop after its first send.
 */
export const arrangeFlight3Client = async ({
  sentClientHello = false,
  dualStackCookieClientHello,
}: {
  sentClientHello?: boolean;
  /**
   * The state after a dual-stack client's Flight1 sent its cookie-bearing
   * ClientHello (message_seq 0, cookie filled with `cookieFill`): the first
   * ClientHello went out under the record numbers `firstClientHelloRecords`,
   * and the cookie ClientHello from `firstRecord` on.
   */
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
  // End the Flight3 retransmit loop after the first send (past nextFlight=5).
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
    /** A HelloVerifyRequest whose 20-byte cookie is filled with `fill`. */
    hvr: (fill: number) =>
      new ServerHelloVerifyRequest(
        { major: 254, minor: 253 },
        Buffer.alloc(20, fill),
      ),
  };
};

/** Poll `condition` every 10 ms; resolves true when met, false after `timeoutMs`. */
export const waitUntil = async (condition: () => boolean, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return condition();
};

/**
 * Shared Arrange for RX-generation (ICE restart) tests: every datagram the
 * socket bound to `transport` receives carries `rxGeneration: current()`
 * unless a meta is passed explicitly. Call after the socket was created
 * (it installs `transport.onData`).
 */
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
    /** Deliver `data` as if received in `rxGeneration`. */
    inject: (data: Buffer, rxGeneration: number) =>
      deliver(data, transport.peer?.address, { rxGeneration }),
  };
};

/**
 * Options with the multi-KB RSA certificate in `assets/large_cert.pem`
 * (2.5 KB DER): its Certificate message is larger than one DTLS 1.2
 * handshake fragment, so the sender itself splits it on the wire.
 */
export const largeCertificateOptions = () => ({
  cert: readFileSync(join(__dirname, "../assets/large_cert.pem"), "utf8"),
  key: readFileSync(join(__dirname, "../assets/large_key.pem"), "utf8"),
  signatureHash: {
    hash: HashAlgorithm.sha256_4,
    signature: SignatureAlgorithm.rsa_1,
  },
});

/** Options with a self-signed RSA certificate whose key has `bits` bits. */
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

/**
 * Options with a freshly generated ECDSA P-256 certificate whose DER is over
 * 16 KiB (a long subject), larger than one plaintext record (2^14 bytes).
 */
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

/** Deterministic loss pattern: drops about `rate` of the datagrams (seeded LCG). */
export const seededLoss = (rate: number, seed: number) => {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32 < rate;
  };
};

/** Whether `data` is one plaintext ClientHello record (never fragmented). */
export const carriesClientHelloOnly = (data: Buffer) => {
  const records = parsePacket(data);
  return (
    records.length === 1 &&
    records[0].recordLayerHeader.contentType === ContentType.handshake &&
    records[0].recordLayerHeader.epoch === 0 &&
    records[0].fragment[0] === HandshakeType.client_hello_1
  );
};

/**
 * DTLS 1.2 wire invariants of everything one side sent: every datagram fits
 * `maxDatagram`, every plaintext record body is at most 2^14 bytes, and
 * every record has its own epoch / sequence number. Returns the violations.
 */
export const wireInvariantViolations = (
  datagrams: Buffer[],
  maxDatagram: number,
) => {
  const violations: string[] = [];
  for (const d of datagrams) {
    // The cookie exchange is sent whole whatever the mtu is.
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

/**
 * Shared Arrange for tests that drive the client through the server's
 * Flight4 one message at a time: every record the server sends after its
 * HelloVerifyRequest is captured (not delivered) until `release()`.
 * `deliver(type)` hands the captured record of that handshake type to the
 * client.
 */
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
