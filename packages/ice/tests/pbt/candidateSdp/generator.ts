import type { SeededRandom } from "../../../../pbt/src";
import { Candidate } from "../../../src/candidate";

export const TRANSPORTS = ["udp", "tcp", "UDP", "TCP"] as const;
export const CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"] as const;
export const TCP_TYPES = ["active", "passive", "so"] as const;
const HOSTS = [
  "1.2.3.4",
  "192.0.2.10",
  "2a02:0db8:85a3::8a2e:0370:7334",
  "::1",
  "example.test",
];
const TOKEN_CHARS =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:";

const randomToken = (random: SeededRandom) => {
  const length = random.int(1, 10);
  let text = "";
  for (let i = 0; i < length; i++) {
    text += TOKEN_CHARS[random.int(0, TOKEN_CHARS.length)];
  }
  return text;
};

export const OPTIONAL_FIELDS = [
  "relatedAddress",
  "relatedPort",
  "tcptype",
  "generation",
  "ufrag",
] as const;

/** Draws a complete candidate with every optional SDP attribute possibly absent. */
export function drawCandidateCase(random: SeededRandom) {
  const present = Object.fromEntries(
    OPTIONAL_FIELDS.map((field) => [field, random.chance(0.5)]),
  ) as Record<(typeof OPTIONAL_FIELDS)[number], boolean>;
  const tcptype = present.tcptype ? random.pick(TCP_TYPES) : undefined;
  const candidate = new Candidate(
    randomToken(random),
    random.int(0, 256),
    random.pick(TRANSPORTS),
    random.int(1, 2_147_483_648),
    random.pick(HOSTS),
    random.int(0, 65536),
    random.pick(CANDIDATE_TYPES),
    present.relatedAddress ? random.pick(HOSTS) : undefined,
    present.relatedPort ? random.int(0, 65536) : undefined,
    tcptype,
    present.generation ? random.int(0, 1000) : undefined,
    present.ufrag ? randomToken(random) : undefined,
  );
  return { candidate, present, tcptype };
}

const ATTRIBUTE_SPECS = [
  { key: "raddr", field: "relatedAddress", kind: "string" },
  { key: "rport", field: "relatedPort", kind: "number" },
  { key: "tcptype", field: "tcptype", kind: "string" },
  { key: "generation", field: "generation", kind: "number" },
  { key: "ufrag", field: "ufrag", kind: "string" },
] as const;

const UNKNOWN_KEYS = ["network-id", "network-cost", "x-unknown", "other"];
const INVALID_NUMBERS = ["abc", "1.5", "NaN", "0x10", "1e3", "--1"];

const drawNumberToken = (random: SeededRandom) =>
  random.chance(0.4)
    ? random.pick(INVALID_NUMBERS)
    : String(random.int(0, 1000));

/** Draws a syntactically complete SDP line plus extra attribute pairs. */
export function drawMalformedCase(random: SeededRandom) {
  const base = {
    foundation: randomToken(random),
    component: String(random.int(0, 256)),
    transport: random.pick(TRANSPORTS),
    priority: String(random.int(1, 2_147_483_648)),
    host: random.pick(HOSTS),
    port: String(random.int(0, 65536)),
    type: random.pick(CANDIDATE_TYPES),
  };
  const tokens = [
    base.foundation,
    base.component,
    base.transport,
    base.priority,
    base.host,
    base.port,
    "typ",
    base.type,
  ];
  const tags: string[] = [];
  const setFields = new Set<string>();
  const fields: {
    relatedAddress?: string;
    relatedPort?: number;
    tcptype?: string;
    generation?: number;
    ufrag?: string;
  } = {};

  const pairCount = random.int(0, 7);
  for (let i = 0; i < pairCount; i++) {
    const useUnknown = random.chance(0.3);
    if (useUnknown) {
      const key = random.pick(UNKNOWN_KEYS);
      tokens.push(key, randomToken(random));
      tags.push("unknownKey");
      continue;
    }
    const spec = random.pick(ATTRIBUTE_SPECS);
    const value =
      spec.kind === "number" ? drawNumberToken(random) : randomToken(random);
    tokens.push(spec.key, value);
    tags.push(`key:${spec.key}`);
    if (setFields.has(spec.field)) tags.push("duplicate");
    setFields.add(spec.field);
    if (spec.key === "rport") {
      fields.relatedPort = Number(value);
      if (
        Number.isNaN(fields.relatedPort) ||
        !Number.isFinite(fields.relatedPort)
      ) {
        tags.push("invalidNumber");
      }
    } else if (spec.key === "generation") {
      fields.generation = Number(value);
      if (
        Number.isNaN(fields.generation) ||
        !Number.isFinite(fields.generation)
      ) {
        tags.push("invalidNumber");
      }
    } else if (spec.key === "raddr") {
      fields.relatedAddress = value;
    } else if (spec.key === "tcptype") {
      fields.tcptype = value;
    } else {
      fields.ufrag = value;
    }
  }
  if (random.chance(0.25)) {
    const key = random.chance(0.5)
      ? random.pick(ATTRIBUTE_SPECS).key
      : random.pick(UNKNOWN_KEYS);
    tokens.push(key);
    tags.push("missingValue");
  }

  const expected = new Candidate(
    base.foundation,
    Number(base.component),
    base.transport,
    Number(base.priority),
    base.host,
    Number(base.port),
    base.type,
    fields.relatedAddress,
    fields.relatedPort,
    fields.tcptype,
    fields.generation,
    fields.ufrag,
  );
  return { sdp: tokens.join(" "), expected, tags };
}
