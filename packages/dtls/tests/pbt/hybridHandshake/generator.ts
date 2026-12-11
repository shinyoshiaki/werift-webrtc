import type { SeededRandom } from "../../../../pbt/src";
import type { Dtls13NamedGroups } from "../../../src/cipher/const";
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { serializePlaintextRecord } from "../../../src/record/v1_3/record";
import { groupModes, P256, X25519, X25519MLKEM768 } from "../../hybrid13";
import type { PairedTransport } from "../../utils";

/**
 * `namedGroups` of both sides (and the client's `keyShareGroups`), the group
 * both must end up with, and whether the server sends a HelloRetryRequest
 * for the group.
 * - bothHybrid: hybrid preferred on both sides: the first ClientHello carries
 *   only an X25519 share, so the server asks for 0x11ec with a
 *   HelloRetryRequest and the second ClientHello is the fragmented hybrid one.
 * - twoShares: the same with `keyShareGroups` [X25519MLKEM768, X25519]: a
 *   fragmented first ClientHello and no HelloRetryRequest.
 * - classicServer: hybrid-preferred client (X25519 share) against a server
 *   without hybrid: X25519 from the first ClientHello.
 * - requiredClient: hybrid-only client against a hybrid-preferred server.
 * - hybridRetry: the client's first share is X25519 but the server only
 *   accepts X25519MLKEM768: HelloRetryRequest for 0x11ec, then a hybrid
 *   (fragmented) second ClientHello.
 */
export const GROUP_VARIANTS = {
  bothHybrid: {
    client: groupModes.hybridPreferred,
    server: groupModes.hybridPreferred,
    expected: X25519MLKEM768,
    groupRetry: true,
  },
  twoShares: {
    client: groupModes.hybridPreferred,
    keyShareGroups: [X25519MLKEM768, X25519],
    server: groupModes.hybridPreferred,
    expected: X25519MLKEM768,
    groupRetry: false,
  },
  classicServer: {
    client: groupModes.hybridPreferred,
    server: groupModes.classic,
    expected: X25519,
    groupRetry: false,
  },
  requiredClient: {
    client: groupModes.hybridRequired,
    server: groupModes.hybridPreferred,
    expected: X25519MLKEM768,
    groupRetry: false,
  },
  hybridRetry: {
    client: [X25519, X25519MLKEM768, P256],
    server: groupModes.hybridRequired,
    expected: X25519MLKEM768,
    groupRetry: true,
  },
} as const satisfies Record<
  string,
  {
    client: readonly Dtls13NamedGroups[];
    keyShareGroups?: readonly Dtls13NamedGroups[];
    server: readonly Dtls13NamedGroups[];
    expected: number;
    groupRetry: boolean;
  }
>;
export type GroupVariant = keyof typeof GROUP_VARIANTS;

/** Impairment of one direction while it is active. */
export type PathImpairment = {
  /** Indexes (in send order) of datagrams dropped on their first send. */
  dropAt: number[];
  loss: number;
  duplicate: number;
  /** Rewrite a datagram's epoch-0 handshake records into smaller fragments. */
  refragment: number;
  /** Each datagram is delivered after a random delay in `[0, reorderMs)`. */
  reorderMs: number;
  /**
   * Extra copies (65..200, above the reassembler's 64-range limit, or 0) of
   * the first datagram that carries a partial epoch-0 handshake fragment,
   * delivered before it.
   */
  duplicateBurst: number;
  /** Upper bound of datagrams this direction loses (retransmission recovers). */
  maxLost: number;
};

export type HybridHandshakeScenario = {
  variant: GroupVariant;
  addressValidation: "dtls-cookie" | "none";
  clientMtu: number;
  serverMtu: number;
  clientToServer: PathImpairment;
  serverToClient: PathImpairment;
};

const drawPath = (random: SeededRandom): PathImpairment => ({
  dropAt: [...Array(random.int(0, 2))].map(() => random.int(0, 6)),
  loss: random.chance(0.6) ? random.between(0, 0.2) : 0,
  duplicate: random.chance(0.5) ? random.between(0, 0.3) : 0,
  refragment: random.chance(0.5) ? random.between(0.2, 1) : 0,
  reorderMs: random.chance(0.6) ? random.int(1, 40) : 0,
  maxLost: random.int(1, 4),
  duplicateBurst: random.chance(0.5) ? random.int(65, 200) : 0,
});

const VARIANTS = Object.keys(GROUP_VARIANTS) as GroupVariant[];
/**
 * Handshake `mtu` values: 290 and 1340 leave a small last ClientHello
 * fragment (the anti-amplification budget of the HRR must count every
 * fragment), 200 / 400 split the ServerHello too.
 */
export const HYBRID_MTUS = [200, 290, 400, 1200, 1340] as const;
/**
 * Length of the seed pattern: the variant repeats every 5 seeds, the address
 * validation and both `mtu` values depend on the block index `k` (5 seeds
 * per block) modulo 2 and 5, so the whole pattern repeats every 50 seeds.
 */
const SEED_PERIOD = VARIANTS.length * 10;

/**
 * The `namedGroups` variant, the address validation and the client / server
 * `mtu` are chosen by the seed (impairment is random). With `i` the
 * 0-based seed index (`seed - 1`, folded into one period so it is never
 * negative) and `k = floor(i / 5)`:
 * - variant `i mod 5`, address validation `k mod 2`;
 * - client `mtu` `HYBRID_MTUS[(2i + k) mod 5]`, server `mtu`
 *   `HYBRID_MTUS[(2i + 3k + 2) mod 5]`, so the two `mtu` values move
 *   independently of each other and of the variant.
 *
 * Any 8 consecutive seeds cover every variant, both address validations and
 * every client / server `mtu`; any 10 cover every (variant, address
 * validation) pair; any 25 cover all 25 (variant, client mtu),
 * (variant, server mtu) and (client mtu, server mtu) pairs.
 * @see tests/pbt/hybridHandshake/generator.test.ts "consecutive 25 seeds from seed %i cover every %s pair"
 */
export const drawHybridHandshakeScenario = (
  random: SeededRandom,
  seed: number,
): HybridHandshakeScenario => {
  const i = (((seed - 1) % SEED_PERIOD) + SEED_PERIOD) % SEED_PERIOD;
  const k = Math.floor(i / VARIANTS.length);
  const mtu = (n: number) => HYBRID_MTUS[n % HYBRID_MTUS.length]!;
  return {
    variant: VARIANTS[i % VARIANTS.length]!,
    addressValidation: k % 2 === 0 ? "dtls-cookie" : "none",
    clientMtu: mtu(2 * i + k),
    serverMtu: mtu(2 * i + 3 * k + 2),
    clientToServer: drawPath(random),
    serverToClient: drawPath(random),
  };
};

/**
 * Records of a DTLS 1.3 datagram: DTLSPlaintext (13-byte header) records,
 * then DTLSCiphertext (unified header 001CSLEE, no connection id). A
 * ciphertext record without the length bit runs to the datagram's end.
 */
export const splitDtls13Records = (datagram: Buffer) => {
  const records: (
    | {
        kind: "plaintext";
        contentType: number;
        epoch: number;
        seq: number;
        fragment: Buffer;
        raw: Buffer;
      }
    | { kind: "ciphertext"; raw: Buffer }
  )[] = [];
  let offset = 0;
  while (offset < datagram.length) {
    const first = datagram[offset]!;
    if ((first & 0xe0) === 0x20) {
      const header = 1 + (first & 0x08 ? 2 : 1) + (first & 0x04 ? 2 : 0);
      const end =
        first & 0x04 && offset + header <= datagram.length
          ? offset + header + datagram.readUInt16BE(offset + header - 2)
          : datagram.length;
      records.push({ kind: "ciphertext", raw: datagram.subarray(offset, end) });
      offset = end;
      continue;
    }
    if (offset + 13 > datagram.length) break;
    const length = datagram.readUInt16BE(offset + 11);
    const end = offset + 13 + length;
    records.push({
      kind: "plaintext",
      contentType: first,
      epoch: datagram.readUInt16BE(offset + 3),
      seq: datagram.readUIntBE(offset + 5, 6),
      fragment: datagram.subarray(offset + 13, end),
      raw: datagram.subarray(offset, end),
    });
    offset = end;
  }
  return records;
};

/**
 * Epoch-0 record numbers a side sent with two different contents
 * (RFC 9147 §4.2.1: a record number is never reused; a retransmission may
 * repeat a record unchanged, so an identical copy is not a reuse).
 */
export const epoch0RecordNumberReuses = (datagrams: readonly Buffer[]) => {
  const contents = new Map<number, string>();
  const reuses: string[] = [];
  for (const datagram of datagrams) {
    for (const record of splitDtls13Records(datagram)) {
      if (record.kind !== "plaintext" || record.epoch !== 0) continue;
      const content = `${record.contentType}:${record.fragment.toString("hex")}`;
      const previous = contents.get(record.seq);
      if (previous === undefined) contents.set(record.seq, content);
      else if (previous !== content) {
        reuses.push(
          `epoch-0 record ${record.seq} reused (${previous.slice(0, 24)}… / ${content.slice(0, 24)}…)`,
        );
      }
    }
  }
  return reuses;
};

/** Datagrams over `mtu` a side sent (`Options.mtu` bounds every handshake datagram). */
export const oversizedDatagrams = (datagrams: readonly Buffer[], mtu: number) =>
  datagrams
    .map((datagram, index) => ({ index, datagram }))
    .filter(({ datagram }) => datagram.length > mtu)
    .map(
      ({ index, datagram }) =>
        `datagram #${index} ${datagram.length} bytes > mtu ${mtu} (${splitDtls13Records(
          datagram,
        )
          .map((r) =>
            r.kind === "plaintext"
              ? `epoch-0 type ${r.contentType} msg ${r.fragment[0]} ${r.raw.length} B`
              : `ciphertext ${r.raw.length} B`,
          )
          .join(", ")})`,
    );

/**
 * A middlebox / smaller-MTU path rewrite: every epoch-0 handshake record is
 * split into handshake fragments of `1..maxFragment` bytes, each in its own
 * record and datagram (same record number: epoch 0 has no replay window);
 * ciphertext records pass unchanged in one datagram.
 */
const refragment = (random: SeededRandom, datagram: Buffer): Buffer[] => {
  const out: Buffer[] = [];
  const records = splitDtls13Records(datagram);
  const ciphertext: Buffer[] = [];
  for (const record of records) {
    if (record.kind === "ciphertext") {
      ciphertext.push(record.raw);
      continue;
    }
    if (record.contentType !== ContentType.handshake || record.epoch !== 0) {
      out.push(Buffer.from(record.raw));
      continue;
    }
    for (let start = 0; start + 12 <= record.fragment.length; ) {
      const hs = FragmentedHandshake.deSerialize(
        record.fragment.subarray(start),
      );
      start += 12 + hs.fragment_length;
      const maxFragment = random.int(40, 400);
      for (let at = 0; at < hs.fragment_length; ) {
        const length = Math.min(maxFragment, hs.fragment_length - at);
        const piece = new FragmentedHandshake(
          hs.msg_type,
          hs.length,
          hs.message_seq,
          hs.fragment_offset + at,
          length,
          hs.fragment.subarray(at, at + length),
        );
        out.push(
          serializePlaintextRecord(
            ContentType.handshake,
            0,
            record.seq,
            piece.serialize(),
          ),
        );
        at += length;
      }
    }
  }
  if (ciphertext.length > 0) out.push(Buffer.concat(ciphertext));
  return out;
};

/** The datagram carries an epoch-0 handshake fragment shorter than its message. */
const carriesPartialEpoch0Fragment = (datagram: Buffer) =>
  splitDtls13Records(datagram).some((record) => {
    if (
      record.kind !== "plaintext" ||
      record.contentType !== ContentType.handshake ||
      record.epoch !== 0 ||
      record.fragment.length < 12
    ) {
      return false;
    }
    const hs = FragmentedHandshake.deSerialize(record.fragment);
    return hs.fragment_length < hs.length;
  });

/**
 * Impair what `transport` sends until `activeUntil()` is false (at most
 * `path.maxLost` datagrams are lost, so the retransmission timers recover;
 * the first datagram with a partial epoch-0 handshake fragment is repeated
 * `path.duplicateBurst` times ahead of itself);
 * afterwards every datagram is delivered once, in order. Every sent datagram
 * is still recorded in `transport.sent` before the impairment.
 */
export const impairPath = (
  transport: PairedTransport,
  path: PathImpairment,
  random: SeededRandom,
  activeUntil: () => boolean,
) => {
  const counts = {
    lost: 0,
    duplicated: 0,
    reordered: 0,
    refragmented: 0,
    burst: 0,
  };
  let index = 0;
  transport.send = async (data: Buffer) => {
    transport.sent.push(data);
    const sentIndex = index++;
    const peer = transport.peer;
    if (!peer || transport.closed || peer.closed) return;
    const deliver = (datagram: Buffer, delay: number) => {
      const handOver = () => {
        if (!peer.closed) peer.onData(datagram, transport.address);
      };
      if (delay > 0) setTimeout(handOver, delay);
      else setImmediate(handOver);
    };
    if (!activeUntil()) {
      deliver(data, 0);
      return;
    }
    if (
      counts.lost < path.maxLost &&
      (path.dropAt.includes(sentIndex) || random.chance(path.loss))
    ) {
      counts.lost++;
      return;
    }
    let datagrams = [data];
    if (random.chance(path.refragment)) {
      const pieces = refragment(random, data);
      if (pieces.length > 1) counts.refragmented++;
      datagrams = pieces;
    }
    if (random.chance(path.duplicate)) {
      counts.duplicated++;
      datagrams = [...datagrams, ...datagrams];
    }
    const partial =
      path.duplicateBurst > 0 && counts.burst === 0
        ? datagrams.find(carriesPartialEpoch0Fragment)
        : undefined;
    if (partial) {
      counts.burst++;
      datagrams = [
        ...Array.from({ length: path.duplicateBurst }, () => partial),
        ...datagrams,
      ];
    }
    for (const datagram of datagrams) {
      const jitter = path.reorderMs > 0 ? random.int(0, path.reorderMs) : 0;
      if (jitter > 0) counts.reordered++;
      deliver(datagram, jitter);
    }
  };
  return counts;
};
