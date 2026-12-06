/**
 * Shared Arrange for the DTLS 1.3 hybrid key exchange (X25519MLKEM768) tests:
 * unit tests of the key_share codec / key exchange and the self E2E.
 */

import type { KeyObject } from "node:crypto";
import * as nodeCrypto from "node:crypto";

import { UdpTransport } from "../../common/src";
import {
  DtlsClient,
  DtlsServer,
  DtlsVersion,
  HybridNamedGroup,
  NamedCurveAlgorithm,
} from "../src";
import type { Dtls13NamedGroups } from "../src/cipher/const";
import { MLKEM768_ENCAPSULATION_KEY_LENGTH } from "../src/cipher/tls13/keyExchange";
import { HandshakeType } from "../src/handshake/const";
import { EllipticCurves } from "../src/handshake/extensions/ellipticCurves";
import { KeyShare } from "../src/handshake/extensions/keyShare";
import { ClientHello } from "../src/handshake/message/client/hello";
import { ServerHello } from "../src/handshake/message/server/hello";
import { ContentType } from "../src/record/const";
import { FragmentedHandshake } from "../src/record/message/fragment";
import type { Options } from "../src/socket";
import { certPem, keyPem } from "./fixture";

export const X25519MLKEM768 = HybridNamedGroup.X25519MLKEM768;
export const X25519 = NamedCurveAlgorithm.x25519_29;
export const P256 = NamedCurveAlgorithm.secp256r1_23;

/** `namedGroups` of each opt-in mode (and the default classic list). */
export const groupModes = {
  hybridPreferred: [X25519MLKEM768, X25519, P256],
  hybridRequired: [X25519MLKEM768],
  classic: [X25519, P256],
} satisfies Record<string, Dtls13NamedGroups[]>;

/** DTLS 1.3-only options with `namedGroups` (and anything else) for one side. */
export const dtls13Options = (
  namedGroups: readonly Dtls13NamedGroups[] | undefined,
  extra: Partial<Options> = {},
): Partial<Options> => ({
  protocolVersions: [DtlsVersion.V1_3],
  addressValidation: "none",
  ...(namedGroups ? { namedGroups } : {}),
  ...extra,
});

/** key_share client_shares vector with raw entries (no length checks). */
export const rawClientKeyShare = (
  entries: { group: number; keyExchange: Buffer }[],
): Buffer => KeyShare.forClient(entries).serializeClientData();

/** key_share server_share with a raw entry (no length checks). */
export const rawServerKeyShare = (entry: {
  group: number;
  keyExchange: Buffer;
}): Buffer => KeyShare.forServer(entry).serializeServerData();

/** ML-KEM `decapsulate` of node:crypto (Node.js 24.7+; typed locally). */
export const mlKemDecapsulate = (key: KeyObject, ciphertext: Buffer): Buffer =>
  (
    nodeCrypto as unknown as {
      decapsulate(key: KeyObject, ciphertext: Buffer): Buffer;
    }
  ).decapsulate(key, ciphertext);

/**
 * Encapsulation key whose first coefficient is 0xFFF (≥ q = 3329), so it
 * fails the FIPS 203 §7.2 modulus check, followed by a valid X25519 part.
 */
export const withBadModulus = (clientKeyExchange: Buffer): Buffer => {
  const bad = Buffer.from(clientKeyExchange);
  bad[0] = 0xff;
  bad[1] = 0xff;
  return bad;
};

/** Client key_exchange with an all-zero X25519 half (low-order point). */
export const withZeroX25519 = (clientKeyExchange: Buffer): Buffer => {
  const bad = Buffer.from(clientKeyExchange);
  bad.fill(0, MLKEM768_ENCAPSULATION_KEY_LENGTH);
  return bad;
};

/**
 * Epoch-0 handshake fragments of datagrams. Plaintext records precede the
 * DTLS 1.3 ciphertext (unified header 001xxxxx) in a datagram, so parsing
 * stops at the first ciphertext record.
 */
const epoch0Handshakes = (datagrams: readonly Buffer[]) => {
  const out: FragmentedHandshake[] = [];
  for (const datagram of datagrams) {
    let offset = 0;
    while (offset + 13 <= datagram.length) {
      if ((datagram[offset] & 0xe0) === 0x20) break;
      const type = datagram[offset];
      const epoch = datagram.readUInt16BE(offset + 3);
      const length = datagram.readUInt16BE(offset + 11);
      const record = datagram.subarray(offset + 13, offset + 13 + length);
      offset += 13 + length;
      if (type === ContentType.handshake && epoch === 0) {
        out.push(FragmentedHandshake.deSerialize(record));
      }
    }
  }
  return out;
};

/**
 * Reassembled epoch-0 handshake message bodies of `msgType` in the datagrams,
 * one per message_seq (retransmitted / re-fragmented copies overlap).
 */
export const epoch0Messages = (
  datagrams: readonly Buffer[],
  msgType: number,
): Buffer[] => {
  const bySeq = new Map<number, Buffer>();
  for (const frag of epoch0Handshakes(datagrams)) {
    if (frag.msg_type !== msgType) continue;
    const body = bySeq.get(frag.message_seq) ?? Buffer.alloc(frag.length);
    frag.fragment.copy(body, frag.fragment_offset);
    bySeq.set(frag.message_seq, body);
  }
  return [...bySeq.entries()].sort(([a], [b]) => a - b).map(([, body]) => body);
};

/**
 * Epoch-0 record numbers the datagrams used for two different records (a
 * retransmission of the same datagram may repeat a number with the same bytes).
 */
export const epoch0RecordNumberConflicts = (
  datagrams: readonly Buffer[],
): number[] => {
  const bySequence = new Map<number, string>();
  const conflicts = new Set<number>();
  for (const datagram of datagrams) {
    let offset = 0;
    while (offset + 13 <= datagram.length) {
      if ((datagram[offset] & 0xe0) === 0x20) break;
      const epoch = datagram.readUInt16BE(offset + 3);
      const sequence = datagram.readUIntBE(offset + 5, 6);
      const end = offset + 13 + datagram.readUInt16BE(offset + 11);
      const record = datagram.subarray(offset, end).toString("hex");
      offset = end;
      if (epoch !== 0) continue;
      const seen = bySequence.get(sequence);
      if (seen !== undefined && seen !== record) conflicts.add(sequence);
      bySequence.set(sequence, record);
    }
  }
  return [...conflicts];
};

/** Number of epoch-0 fragments of `msgType` the datagrams carried. */
export const epoch0FragmentCount = (
  datagrams: readonly Buffer[],
  msgType: number,
): number =>
  epoch0Handshakes(datagrams).filter((f) => f.msg_type === msgType).length;

/**
 * Number of epoch-0 fragments of `msgType` the datagrams carried, per
 * message_seq (index): e.g. `[1, 3]` = the first ClientHello in one
 * fragment, the one after a HelloRetryRequest in three.
 */
export const epoch0FragmentCounts = (
  datagrams: readonly Buffer[],
  msgType: number,
): number[] => {
  const counts: number[] = [];
  for (const f of epoch0Handshakes(datagrams)) {
    if (f.msg_type !== msgType) continue;
    counts[f.message_seq] = (counts[f.message_seq] ?? 0) + 1;
  }
  return Array.from(counts, (n) => n ?? 0);
};

/**
 * {@link PairedTransport.impair} for the client → server direction that
 * models a server refusing a fragmented first ClientHello (wolfSSL's default
 * without `WOLFSSL_DTLS_CH_FRAG`): a datagram carrying an epoch-0
 * ClientHello fragment of message_seq 0 shorter than the message is dropped.
 * The ClientHello after a HelloRetryRequest (message_seq 1) passes, fragmented
 * or not.
 */
export const createFragmentedClientHello1Filter = () => {
  const counts = { dropped: 0, passedClientHello1: 0 };
  const impair = (data: Buffer): Buffer[] => {
    const hellos = epoch0Handshakes([data]).filter(
      (f) => f.msg_type === CLIENT_HELLO && f.message_seq === 0,
    );
    if (hellos.some((f) => f.fragment_length < f.length)) {
      counts.dropped++;
      return [];
    }
    if (hellos.length > 0) counts.passedClientHello1++;
    return [data];
  };
  return { impair, counts };
};

/**
 * Extension types whose whole extension (header and data) lies inside the
 * first `available` bytes of a ClientHello body, in wire order. A first
 * fragment (offset 0) cut inside the extensions yields the leading ones only.
 */
export const clientHelloExtensionsWithin = (
  body: Buffer,
  available = body.length,
): number[] => {
  const end = Math.min(available, body.length);
  // legacy_version(2) random(32) session_id<1> legacy_cookie<1>
  let off = 2 + 32;
  if (off + 1 > end) return [];
  off += 1 + body[off];
  if (off + 1 > end) return [];
  off += 1 + body[off];
  if (off + 2 > end) return [];
  off += 2 + body.readUInt16BE(off); // cipher_suites<2>
  if (off + 1 > end) return [];
  off += 1 + body[off]; // legacy_compression_methods<1>
  if (off + 2 > end) return [];
  off += 2; // extensions<2>
  const types: number[] = [];
  while (off + 4 <= end) {
    const type = body.readUInt16BE(off);
    const extEnd = off + 4 + body.readUInt16BE(off + 2);
    if (extEnd > end) break;
    types.push(type);
    off = extEnd;
  }
  return types;
};

/** supported_versions / cookie / key_share extension types (RFC 8446 §4.2). */
export const SUPPORTED_VERSIONS_EXTENSION = 43;
export const COOKIE_EXTENSION = 44;
export const KEY_SHARE_EXTENSION = 51;

/** First fragment (fragment_offset 0) of the epoch-0 `msgType` with `messageSeq`. */
export const epoch0FirstFragment = (
  datagrams: readonly Buffer[],
  msgType: number,
  messageSeq: number,
): FragmentedHandshake => {
  const frag = epoch0Handshakes(datagrams).find(
    (f) =>
      f.msg_type === msgType &&
      f.message_seq === messageSeq &&
      f.fragment_offset === 0,
  );
  if (!frag) {
    throw new Error(`no first fragment of type ${msgType} seq ${messageSeq}`);
  }
  return frag;
};

/**
 * {@link PairedTransport.impair} for the client → server direction that
 * models a stateless cookie server accepting a fragmented ClientHello only
 * after a cookie HelloRetryRequest (wolfSSL with `WOLFSSL_DTLS_CH_FRAG`,
 * wolfSSL issue #11697): the first fragment (offset 0) of a ClientHello with
 * message_seq ≥ 1 must hold supported_versions and the whole cookie
 * extension, since the server keeps no state and verifies the cookie before
 * buffering the rest. Datagrams carrying such a first fragment without them
 * are dropped. The first ClientHello (message_seq 0) must not be fragmented,
 * as in {@link createFragmentedClientHello1Filter}.
 */
export const createStatelessCookieServerFilter = () => {
  const counts = {
    droppedClientHello1: 0,
    droppedClientHello2: 0,
    passedClientHello2FirstFragment: 0,
  };
  const impair = (data: Buffer): Buffer[] => {
    const hellos = epoch0Handshakes([data]).filter(
      (f) => f.msg_type === CLIENT_HELLO,
    );
    for (const f of hellos) {
      if (f.message_seq === 0 && f.fragment_length < f.length) {
        counts.droppedClientHello1++;
        return [];
      }
    }
    for (const f of hellos) {
      if (f.message_seq === 0 || f.fragment_offset !== 0) continue;
      const types = clientHelloExtensionsWithin(f.fragment, f.fragment_length);
      if (
        !types.includes(SUPPORTED_VERSIONS_EXTENSION) ||
        !types.includes(COOKIE_EXTENSION)
      ) {
        counts.droppedClientHello2++;
        return [];
      }
      counts.passedClientHello2FirstFragment++;
    }
    return [data];
  };
  return { impair, counts };
};

/** Group list of the ClientHello key_share and supported_groups. */
export const clientHelloGroups = (body: Buffer) => {
  const ch = ClientHello.deSerialize(body);
  const ks = ch.extensions.find((e) => e.type === KeyShare.type);
  const sg = ch.extensions.find((e) => e.type === EllipticCurves.type);
  return {
    keyShares: ks
      ? (KeyShare.fromClientData(ks.data).clientShares ?? []).map((s) => ({
          group: s.group,
          length: s.keyExchange.length,
        }))
      : [],
    supportedGroups: sg ? EllipticCurves.fromData(sg.data).data : [],
  };
};

/** key_share of a ServerHello / HelloRetryRequest body. */
export const serverHelloKeyShare = (body: Buffer) => {
  const sh = ServerHello.deSerialize(body);
  const ks = sh.extensions.find((e) => e.type === KeyShare.type);
  return ks ? KeyShare.fromServerData(ks.data) : undefined;
};

export const CLIENT_HELLO = HandshakeType.client_hello_1;
export const SERVER_HELLO = HandshakeType.server_hello_2;

/**
 * UDP-linked DtlsClient / DtlsServer (RSA fixture certificate), not yet
 * connected. Over real UDP the client pins the server address, so it accepts
 * the server's plaintext alert (PairedTransport has no peer address).
 */
export async function createUdpPair({
  client,
  server,
}: {
  client: Partial<Options>;
  server: Partial<Options>;
}) {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;
  return {
    server: new DtlsServer({
      transport: serverTransport,
      cert: certPem,
      key: keyPem,
      ...server,
    }),
    client: new DtlsClient({
      transport: clientTransport,
      cert: certPem,
      key: keyPem,
      ...client,
    }),
  };
}
