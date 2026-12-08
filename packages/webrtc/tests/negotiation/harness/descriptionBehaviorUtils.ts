import {
  MediaStreamTrack,
  type RTCPeerConnection,
  useSdesMid,
  useSdesRTPStreamId,
} from "../../../src";
import { createLocalPeerConnection } from "../../utils";

/**
 * Shared Arrange of the offer munging and track event order cases: werift's
 * default configuration and `compatibility: "standard"` (the preset
 * `werift/polyfill` uses), so each case runs under both. The cases exchange
 * complete descriptions without trickling, so the preset runs with
 * `iceGatheringCompletion: "blocking"`: this is not the polyfill default
 * itself (which gathers in `"standard"` mode), only its other options.
 */
export const CONFIGURATIONS = [
  { name: "default", config: {} },
  {
    name: 'compatibility: "standard"',
    config: { compatibility: "standard", iceGatheringCompletion: "blocking" },
  },
] as const;

export type CaseConfiguration = (typeof CONFIGURATIONS)[number];

export function createPeers(configuration: CaseConfiguration) {
  const a = createLocalPeerConnection({ ...configuration.config });
  const b = createLocalPeerConnection({ ...configuration.config });
  return {
    a,
    b,
    close() {
      a.close();
      b.close();
    },
  };
}

/** The lines of the m-line whose `a=mid` is `mid`, and where they are. */
function mediaSection(sdp: string, mid: string) {
  const lines = sdp.split("\r\n");
  const starts = lines
    .map((line, index) => (line.startsWith("m=") ? index : -1))
    .filter((index) => index >= 0);
  for (const [i, start] of starts.entries()) {
    const end = starts[i + 1] ?? lines.length;
    if (lines.slice(start, end).includes(`a=mid:${mid}`)) {
      return { lines, start, end };
    }
  }
  throw new Error(`no m-line with mid ${mid}`);
}

/** Rewrites the m-line of `mid` (the `m=` line and its attribute lines). */
export function rewriteMedia(
  sdp: string,
  mid: string,
  rewrite: (section: string[]) => string[],
) {
  const { lines, start, end } = mediaSection(sdp, mid);
  return [
    ...lines.slice(0, start),
    ...rewrite(lines.slice(start, end)),
    ...lines.slice(end),
  ].join("\r\n");
}

/** Lists the payload types of the m-line of `mid` in `order`. */
export function reorderCodecs(sdp: string, mid: string, order: number[]) {
  return rewriteMedia(sdp, mid, (section) => {
    const [mLine, ...rest] = section;
    const fields = mLine.split(" ");
    return [[...fields.slice(0, 3), ...order].join(" "), ...rest];
  });
}

/** Removes a payload type from the m-line of `mid`. */
export function removeCodec(sdp: string, mid: string, payloadType: number) {
  return rewriteMedia(sdp, mid, (section) => {
    const [mLine, ...rest] = section;
    const fields = mLine.split(" ");
    return [
      [
        ...fields.slice(0, 3),
        ...fields.slice(3).filter((pt) => pt !== String(payloadType)),
      ].join(" "),
      ...rest.filter(
        (line) =>
          !new RegExp(`^a=(rtpmap|fmtp|rtcp-fb):${payloadType}( |$)`).test(
            line,
          ),
      ),
    ];
  });
}

/** Sets (replaces) the fmtp of a payload type in the m-line of `mid`. */
export function setFmtp(
  sdp: string,
  mid: string,
  payloadType: number,
  parameters: string,
) {
  return rewriteMedia(sdp, mid, (section) => {
    const rest = section.filter(
      (line) => !line.startsWith(`a=fmtp:${payloadType} `),
    );
    const rtpmap = rest.findIndex((line) =>
      line.startsWith(`a=rtpmap:${payloadType} `),
    );
    return [
      ...rest.slice(0, rtpmap + 1),
      `a=fmtp:${payloadType} ${parameters}`,
      ...rest.slice(rtpmap + 1),
    ];
  });
}

/** The payload types of the m-line of `mid`, in SDP order. */
export function payloadTypes(sdp: string, mid: string) {
  const { lines, start } = mediaSection(sdp, mid);
  return lines[start].split(" ").slice(3).map(Number);
}

/** The codec the sender of `mid` sends with (payload type and fmtp). */
export function sendingCodec(pc: RTCPeerConnection, mid: string) {
  const transceiver = pc.getTransceivers().find((t) => t.mid === mid)!;
  return transceiver.sender.codec;
}

/** Shared Arrange: an offerer with an audio and a video transceiver. */
export function addAudioAndVideo(pc: RTCPeerConnection) {
  pc.addTransceiver(new MediaStreamTrack({ kind: "audio" }), {
    direction: "sendrecv",
  });
  pc.addTransceiver(new MediaStreamTrack({ kind: "video" }), {
    direction: "sendrecv",
  });
}

/** What the description and signaling state were when an event fired. */
export type DescriptionEvent =
  | { event: "signalingstatechange"; state: string }
  | {
      event: "track";
      via: "ontrack" | "addEventListener" | "onTrack";
      mid: string | null | undefined;
      signalingState: string;
      remoteHasMid: boolean;
      trackIsReceiver: boolean;
      streams: number;
    };

/**
 * Records `signalingstatechange` and the `track` notifications of all three
 * kinds (`ontrack`, `addEventListener("track")`, werift's `onTrack`), each
 * with what the handler could see at that moment.
 */
export function recordDescriptionEvents(pc: RTCPeerConnection) {
  const events: DescriptionEvent[] = [];
  const hasMid = (mid: string | null | undefined) =>
    mid != undefined &&
    (pc.remoteDescription?.sdp ?? "").split("\r\n").includes(`a=mid:${mid}`);
  pc.addEventListener("signalingstatechange", () => {
    events.push({ event: "signalingstatechange", state: pc.signalingState });
  });
  const trackEvent = (
    via: "ontrack" | "addEventListener",
    event: {
      transceiver: { mid: string | null | undefined };
      track: unknown;
      receiver: { track: unknown };
      streams: unknown[];
    },
  ) => {
    events.push({
      event: "track",
      via,
      mid: event.transceiver.mid,
      signalingState: pc.signalingState,
      remoteHasMid: hasMid(event.transceiver.mid),
      trackIsReceiver: event.track === event.receiver.track,
      streams: event.streams.length,
    });
  };
  pc.ontrack = (event) => trackEvent("ontrack", event);
  pc.addEventListener("track", (event) =>
    trackEvent("addEventListener", event),
  );
  pc.onTrack.subscribe((track) => {
    const transceiver = pc
      .getTransceivers()
      .find((t) => t.receiver.track === track);
    events.push({
      event: "track",
      via: "onTrack",
      mid: transceiver?.mid,
      signalingState: pc.signalingState,
      remoteHasMid: hasMid(transceiver?.mid),
      trackIsReceiver: transceiver != undefined,
      streams: 0,
    });
  });
  return events;
}

/** The `track` notifications recorded since `from`. */
export function trackEventsSince(events: DescriptionEvent[], from: number) {
  return events
    .slice(from)
    .filter(
      (event): event is Extract<DescriptionEvent, { event: "track" }> =>
        event.event === "track",
    );
}

/** Index of the last `signalingstatechange` to `state` after `from`. */
export function signalingChangeIndex(
  events: DescriptionEvent[],
  state: string,
  from = 0,
) {
  return events.findIndex(
    (event, index) =>
      index >= from &&
      event.event === "signalingstatechange" &&
      event.state === state,
  );
}

/**
 * Shared Arrange: `a` sends simulcast video (RIDs "high" / "low") and the
 * first offer reaches `b` without its `a=ssrc` / `a=rid` / `a=simulcast`
 * lines (stripped on the wire), so `b` negotiates an m-line without SSRC and
 * RID. `reoffer()` delivers `a`'s next offer unchanged: `b` gets the RIDs
 * while it is pending and announces the RID track when its answer commits.
 */
export async function createDeferredRidTrackPeers(
  configuration: CaseConfiguration,
) {
  const config = {
    ...configuration.config,
    headerExtensions: { video: [useSdesMid(), useSdesRTPStreamId()] },
  };
  const a = createLocalPeerConnection(config);
  const b = createLocalPeerConnection(config);
  a.addTransceiver(new MediaStreamTrack({ kind: "video" }), {
    direction: "sendonly",
    sendEncodings: [{ rid: "high" }, { rid: "low" }],
  });
  const strip = (sdp: string) =>
    sdp
      .split("\r\n")
      .filter((line) => !/^a=(ssrc|ssrc-group|rid|simulcast):/.test(line))
      .join("\r\n");
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription({
    type: "offer",
    sdp: strip(a.localDescription!.sdp),
  });
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription!);
  return {
    a,
    b,
    close() {
      a.close();
      b.close();
    },
    /** Delivers `a`'s next offer to `b` (its answer is applied by the test). */
    async reoffer() {
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription!);
    },
  };
}
