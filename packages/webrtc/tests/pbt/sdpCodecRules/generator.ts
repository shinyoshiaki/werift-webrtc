import type { SeededRandom } from "../../../../pbt/src";
import { buildOneMLineSdp } from "../../security/sdpLimitsUtils";

export type CodecRulesInput = {
  kind: "audio" | "video";
  rtcpMux: boolean;
  port: number;
  fmt: string[];
  attributes: string[];
};

const PAYLOAD_TYPES = [
  "0",
  "8",
  "18",
  "19",
  "35",
  "63",
  "64",
  "72",
  "95",
  "96",
  "97",
  "98",
  "100",
  "127",
];
const BROKEN_PAYLOAD_TYPES = ["128", "-1", "abc", "96x"];
const NAMES = ["VP8", "vp8", "VP9", "opus", "OPUS", "H264"];
const CLOCKS = ["90000", "48000", "45000"];
const FEEDBACK = [
  "nack",
  "NACK",
  "nack pli",
  "nack PLI",
  "Nack Pli",
  "ccm fir",
  "transport-cc",
  "goog-remb",
  "ccm tmmbr smaxpr=120",
];

/** A payload type token: mostly valid ones, sometimes a broken one. */
const payloadType = (rng: SeededRandom) =>
  rng.chance(0.1) ? rng.pick(BROKEN_PAYLOAD_TYPES) : rng.pick(PAYLOAD_TYPES);

function attribute(rng: SeededRandom, kind: "audio" | "video") {
  switch (rng.pick(["rtpmap", "rtpmap", "fmtp", "rtcp-fb", "rtcp-fb"])) {
    case "rtpmap": {
      const channels = kind === "audio" && rng.chance(0.5) ? "/2" : "";
      return `a=rtpmap:${payloadType(rng)} ${rng.pick(NAMES)}/${rng.pick(CLOCKS)}${channels}`;
    }
    case "fmtp":
      return `a=fmtp:${payloadType(rng)} x=${rng.int(0, 3)}`;
    default: {
      const target = rng.chance(0.3) ? "*" : payloadType(rng);
      return rng.chance(0.08)
        ? `a=rtcp-fb:${target}`
        : `a=rtcp-fb:${target} ${rng.pick(FEEDBACK)}`;
    }
  }
}

/**
 * Lines that keep every rule: one encoding name per payload type (repeated
 * in another case, or on audio with another clock rate), `a=fmtp` /
 * `a=rtcp-fb` only for payload types with an `a=rtpmap` or static audio ones.
 */
function conformingAttributes(
  rng: SeededRandom,
  kind: "audio" | "video",
  fmt: string[],
  rtcpMux: boolean,
  lines: number,
) {
  const mapped = fmt.filter(
    (pt) =>
      !(rtcpMux && Number(pt) >= 64 && Number(pt) <= 95) && rng.chance(0.7),
  );
  const names = new Map(mapped.map((pt) => [pt, rng.pick(NAMES)]));
  const clock = kind === "audio" ? "48000" : "90000";
  const targets = [
    ...mapped,
    ...(kind === "audio" ? fmt.filter((pt) => Number(pt) <= 18) : []),
  ];
  const attributes = mapped.map(
    (pt) => `a=rtpmap:${pt} ${names.get(pt)}/${clock}`,
  );
  while (attributes.length < lines) {
    const choice = rng.int(0, 4);
    if (choice === 0 && mapped.length > 0) {
      const pt = rng.pick(mapped);
      const name = names.get(pt)!;
      const repeated = rng.chance(0.5)
        ? name.toUpperCase()
        : name.toLowerCase();
      const repeatedClock = kind === "audio" ? rng.pick(CLOCKS) : clock;
      attributes.push(`a=rtpmap:${pt} ${repeated}/${repeatedClock}`);
    } else if (choice === 1 && targets.length > 0) {
      attributes.push(`a=fmtp:${rng.pick(targets)} x=${rng.int(0, 3)}`);
    } else {
      const target =
        targets.length === 0 || rng.chance(0.4) ? "*" : rng.pick(targets);
      attributes.push(`a=rtcp-fb:${target} ${rng.pick(FEEDBACK)}`);
    }
  }
  return attributes;
}

/**
 * Half the seeds write lines that keep every rule, a third of those with one
 * rule-breaking line inserted; the other half write lines at random.
 */
export function drawCodecRulesInput(
  rng: SeededRandom,
  lines: number,
): CodecRulesInput {
  const kind = rng.pick(["audio", "video"] as const);
  const fmt = PAYLOAD_TYPES.filter(() => rng.chance(0.6));
  if (fmt.length === 0) fmt.push("96");
  const rtcpMux = rng.chance(0.6);
  const port = rng.chance(0.15) ? 0 : 9;
  if (rng.chance(0.5)) {
    const attributes = conformingAttributes(rng, kind, fmt, rtcpMux, lines);
    if (rng.chance(0.3)) {
      attributes.splice(
        rng.int(0, attributes.length + 1),
        0,
        attribute(rng, kind),
      );
    }
    return { kind, rtcpMux, port, fmt, attributes };
  }
  if (rng.chance(0.04)) fmt.push(rng.pick(BROKEN_PAYLOAD_TYPES));
  return {
    kind,
    rtcpMux,
    port,
    fmt,
    attributes: [...Array(lines)].map(() => attribute(rng, kind)),
  };
}

export const toSdp = (input: CodecRulesInput) => buildOneMLineSdp(input);

export type ExpectedCodec = {
  payloadType: number;
  mimeType: string;
  clockRate: number;
  channels?: number;
  parameters?: string;
  feedback: string[];
};

/** The violated rule a rejected description is reported with (the error message). */
export const RULE_MESSAGES = {
  fmt: /Invalid m=(audio|video) format/,
  rtpmapPayloadType: /Invalid a=rtpmap payload type/,
  rtpmapConflict: /Duplicate a=rtpmap/,
  rtcpMux: /on an m-line with a=rtcp-mux/,
  fmtpPayloadType: /Invalid a=fmtp payload type/,
  fmtpWithoutRtpmap: /a=fmtp for payload type \d+ without a=rtpmap/,
  feedbackWithoutType: /a=rtcp-fb without a feedback type/,
  feedbackPayloadType: /Invalid a=rtcp-fb payload type/,
  feedbackWithoutRtpmap: /a=rtcp-fb for payload type \d+ without a=rtpmap/,
} as const;
export type Rule = keyof typeof RULE_MESSAGES;

export type ModelOutcome =
  | { rejected: Rule }
  | {
      codecs: ExpectedCodec[];
      ignoredStaticLines: number;
      updatedRtpmaps: number;
      droppedDuplicateFeedback: number;
    };

const toPayloadType = (token: string | undefined) =>
  token !== undefined && /^\d{1,3}$/.test(token) && Number(token) <= 127
    ? Number(token)
    : undefined;

/**
 * The rules of RFC 8866 / RFC 3550 / RFC 5761 and libwebrtc's SDP parser,
 * applied in the parser's order: the fmt list, every `a=rtpmap`, the rtcp-mux
 * check, then `a=fmtp` / `a=rtcp-fb` in SDP order.
 */
export function codecRulesModel(input: CodecRulesInput): ModelOutcome {
  if (input.fmt.some((token) => toPayloadType(token) === undefined)) {
    return { rejected: "fmt" };
  }
  const listed = new Set(input.fmt.map(Number));
  const codecs: ExpectedCodec[] = [];
  let updatedRtpmaps = 0;
  for (const line of input.attributes) {
    const m = /^a=rtpmap:(\S*) ([^/]*)\/([^/]*)(?:\/(.*))?$/.exec(line);
    if (!m) continue;
    const pt = toPayloadType(m[1]);
    if (pt === undefined) return { rejected: "rtpmapPayloadType" };
    if (!listed.has(pt)) continue;
    const mimeType = `${input.kind}/${m[2]}`;
    const clockRate = Number(m[3]);
    const channels =
      input.kind === "audio" ? (m[4] ? Number(m[4]) : 1) : undefined;
    const known = codecs.find((c) => c.payloadType === pt);
    if (!known) {
      codecs.push({
        payloadType: pt,
        mimeType,
        clockRate,
        channels,
        feedback: [],
      });
      continue;
    }
    const sameName = known.mimeType.toLowerCase() === mimeType.toLowerCase();
    const sameClock = input.kind === "audio" || known.clockRate === clockRate;
    if (!sameName || !sameClock) return { rejected: "rtpmapConflict" };
    Object.assign(known, { mimeType, clockRate, channels });
    updatedRtpmaps++;
  }
  if (
    input.rtcpMux &&
    input.port !== 0 &&
    codecs.some((c) => c.payloadType >= 64 && c.payloadType <= 95)
  ) {
    return { rejected: "rtcpMux" };
  }

  let ignoredStaticLines = 0;
  let droppedDuplicateFeedback = 0;
  const target = (token: string | undefined) => {
    const pt = toPayloadType(token);
    if (pt === undefined) return "badPayloadType" as const;
    const codec = codecs.find((c) => c.payloadType === pt);
    if (codec) return codec;
    if (input.kind === "audio" && pt <= 18 && listed.has(pt))
      return "static" as const;
    return "withoutRtpmap" as const;
  };
  const addFeedback = (codec: ExpectedCodec, feedback: string) => {
    if (
      codec.feedback.some((f) => f.toLowerCase() === feedback.toLowerCase())
    ) {
      droppedDuplicateFeedback++;
    } else {
      codec.feedback.push(feedback);
    }
  };
  for (const line of input.attributes) {
    if (line.startsWith("a=fmtp:")) {
      const [token, ...parameters] = line.slice(7).split(" ");
      const codec = target(token);
      if (codec === "badPayloadType") return { rejected: "fmtpPayloadType" };
      if (codec === "withoutRtpmap") return { rejected: "fmtpWithoutRtpmap" };
      if (codec === "static") ignoredStaticLines++;
      else codec.parameters = parameters.join(" ");
    } else if (line.startsWith("a=rtcp-fb:")) {
      const [token, ...feedback] = line.slice(10).split(" ");
      if (feedback.length === 0) return { rejected: "feedbackWithoutType" };
      if (token === "*") {
        for (const codec of codecs) addFeedback(codec, feedback.join(" "));
        continue;
      }
      const codec = target(token);
      if (codec === "badPayloadType")
        return { rejected: "feedbackPayloadType" };
      if (codec === "withoutRtpmap")
        return { rejected: "feedbackWithoutRtpmap" };
      if (codec === "static") ignoredStaticLines++;
      else addFeedback(codec, feedback.join(" "));
    }
  }
  return {
    codecs,
    ignoredStaticLines,
    updatedRtpmaps,
    droppedDuplicateFeedback,
  };
}

/** The parsed codecs of an m-line in the shape of {@link ExpectedCodec}. */
export function parsedCodecs(media: {
  rtp: {
    codecs: {
      payloadType: number;
      mimeType: string;
      clockRate: number;
      channels?: number;
      parameters?: string;
      rtcpFeedback: { type: string; parameter?: string }[];
    }[];
  };
}): ExpectedCodec[] {
  return media.rtp.codecs.map((c) => ({
    payloadType: c.payloadType,
    mimeType: c.mimeType,
    clockRate: c.clockRate,
    channels: c.channels,
    parameters: c.parameters,
    feedback: c.rtcpFeedback.map((f) =>
      f.parameter ? `${f.type} ${f.parameter}` : f.type,
    ),
  }));
}
