import { expect } from "vitest";
import type {
  RTCDataChannel,
  RTCDtlsTransport,
  RTCIceTransport,
  RTCPeerConnection,
  RTCRtpReceiver,
  RTCRtpTransceiver,
} from "../../../src";
import { SessionDescription } from "../../../src";
import {
  type CandidatePair,
  compareCandidatePairPriority,
  type IceConnection,
} from "../../../src/imports/ice";
import { isCodecCompatible } from "../../../src/media/codecCompatibility";
import { getTrackSourceCodecs } from "../../../src/media/track";
import { canSendCodec } from "../../../src/negotiation/answerCodecs";
import type {
  AppliedStep,
  NegotiationCase,
  Observer,
} from "../../negotiation/harness/negotiationCase";
import {
  type NegotiationEvents,
  negotiationSnapshot,
  recordNegotiationEvents,
  registeredDataChannels,
  waitUntil,
} from "../../negotiation/harness/negotiationTransactionUtils";

/**
 * The oracles of the model property: claims of the negotiation transaction
 * that hold after every description operation of any scene, so a scene needs
 * no expectations of its own. The case harness runs them through
 * `c.observe()` next to the invariants of both peers and the traffic
 * property (`c.expectTraffic()`).
 *
 * - jsep: an accepted operation moves the peer to the JSEP state of its type
 *   (offer / pranswer / answer / rollback), sets the pending or current
 *   description it applied and keeps the other ones; the other peer is
 *   untouched.
 * - rollback: an explicit rollback returns the peer to the state the
 *   transaction started from (descriptions, ICE credentials, MIDs and
 *   m-line indexes, router tables); a transceiver the application added
 *   meanwhile stays, without a MID.
 * - events: a state change fires `signalingstatechange` ending in the new
 *   state, no change fires none; rollback and an idempotent re-application
 *   fire no track, transceiver or DataChannel event.
 * - idempotent: re-applying the pending description, or creating an offer or
 *   answer, changes nothing.
 * - trickle: a trickled candidate is in the remote description at most once.
 * - commit: once both peers have the same current session, the
 *   `currentDirection` of every m-line mirrors the other peer's and every
 *   sending codec is in the other peer's receive table.
 * - channels: a DataChannel open on a committed session stays open; a
 *   remote channel is announced once.
 * - streamIds (#815): the stream ID of an in-band channel the application
 *   created follows its own peer's DTLS role (client even, server odd, none
 *   while `auto`), never ICE; after a final answer that negotiates the
 *   application m-line every such channel has one.
 * - feedback: after a packet of payload type P reached a receiver, a PLI
 *   request leaves it exactly when P's effective `a=rtcp-fb` has `nack pli`,
 *   and transport-cc feedback runs when it has `transport-cc`. The effective
 *   feedback of P is the receiver's current remote description's when the
 *   current session has P on that m-line (a pending change is staged until
 *   the final answer), else the pending remote description's (an added
 *   payload type applies at once). An operation that commits nothing never
 *   starts transport-cc feedback for a packet whose codec lacks it, and
 *   rollback returns it to the start of the transaction.
 * - ice: an operation that commits nothing keeps the selected pair of every
 *   connected ICE transport (a restart checks its new generation beside it).
 * - pairing (#816, `transceiverPairing: "standard"`): a remote offer never gives
 *   a MID to an unassociated transceiver that `addTransceiver()` created (JSEP
 *   5.10); it keeps its direction and gets a MID only from its own peer's
 *   local offer. What created a transceiver changes only when a rollback
 *   keeps a remote one that `addTrack()` reused (it becomes `addTrack`).
 * - continuity: at a commit, an m-line of the previous and the new current
 *   session that keeps its BUNDLE transport (same tag, or unbundled in
 *   both) keeps its DTLS transport object (no new handshake, RFC 8843).
 * - candidates: with `bundleCandidates: "compatible"` (Chrome's shape,
 *   issue #269), no local description (pending or current, also after a
 *   refresh with gathered candidates) repeats a candidate of a BUNDLE tag on
 *   another m-line of its group, and every bundled m-line keeps
 *   `a=ice-ufrag`, `a=fingerprint` and `a=setup`.
 * - connection: every m-line of a local description (pending or current),
 *   a rejected (port 0) one included, has a `c=` line unless the session
 *   level has one (RFC 8866 §5.7; Firefox refuses a description without it,
 *   ticket 21a27c92).
 * - offer capability: an offer created on a stable negotiated session lists,
 *   for each live negotiated m-line, every configured primary codec that the
 *   codec preferences and a fixed track source allow, whatever the last
 *   answer kept (RFC 8829 5.2.2, issue 818), and keeps the negotiated
 *   codecs they allow whatever the direction (`direction`, `removeTrack()`)
 *   in their negotiated form (payload type, fmtp, rtcp-fb);
 *   `transceiver.codecs` of a negotiated transceiver is part of the state
 *   createOffer / rollback keep.
 * - addTrack reuse (W3C addTrack): `pc.addTrack()` returns a new transceiver
 *   or one whose `currentDirection` was never `sendrecv` / `sendonly` after
 *   any operation (a pranswer or a rolled-back one included), whatever its
 *   track and `direction` did since.
 * - iceState: `iceConnectionState` is connected / completed only while every
 *   transport the answer in force negotiated has a selected pair
 *   (checked at each event and after each operation); and while no
 *   negotiation is pending and all of them are connected, it is connected /
 *   completed (a rejected m-line, or a transceiver / DataChannel no answer
 *   has yet, does not hold it back).
 *   No gathering `complete` is announced without a local description, and a
 *   rollback to no session returns the gathering state to new.
 * - announced: the first local description of a peer without one (also after
 *   a rollback) announces, once applied, every candidate it carries, and the
 *   end of the candidates when gathering is complete.
 * (A rejected operation changing nothing is checked by the harness.)
 */
type World = ReturnType<typeof world>;

const bare = (sdp?: string | null) =>
  sdp?.replace(/^a=(candidate:|end-of-candidates).*\r?\n/gm, "");
/** An applied SDP as the peer stores it (parsed and written again), without candidates. */
const stored = (sdp?: string) =>
  sdp === undefined ? undefined : bare(SessionDescription.parse(sdp).string);

function world(pc: RTCPeerConnection) {
  const snapshot = negotiationSnapshot(pc);
  return {
    ...snapshot,
    currentLocal: bare(snapshot.currentLocal),
    currentRemote: bare(snapshot.currentRemote),
    pendingLocal: bare(snapshot.pendingLocal),
    pendingRemote: bare(snapshot.pendingRemote),
    objects: [...pc.getTransceivers()],
    pairing: pc.getTransceivers().map((t) => ({
      t,
      mid: t.mid,
      createdBy: t.createdBy,
      direction: t.direction,
    })),
    sendParams: pc.getTransceivers().map((t) => liveSendParams(t)),
    receiveTables: pc
      .getTransceivers()
      .map((t) => t.receiver.snapshotReceiveTables()),
    iceObjects: [...pc.iceTransports],
    routes: routes(pc, pc.getTransceivers()),
    twcc: pc.getTransceivers().map((t) => !!t.receiver.receiverTWCC),
    // 交渉済み transceiver の codecs (offer 用の解決結果は書き戻さない, issue 818)。
    negotiatedCodecs: pc
      .getTransceivers()
      .map((t) =>
        t.currentDirection && t.currentDirection !== "stopped"
          ? t.codecs.map((c) => `${c.payloadType} ${c.mimeType.toLowerCase()}`)
          : undefined,
      ),
    transports: transportsByMid(pc),
  };
}

/**
 * The send parameters a negotiation decides. The codec a pending remote
 * offer proposes for the answer (`proposedPrimaryCodec`) is not live (a
 * createOffer while the offer is pending may resolve it again, 2.5-17), and
 * the track is the application's (a rollback keeps a replaced track).
 */
function liveSendParams(t: RTCRtpTransceiver) {
  const {
    proposedPrimaryCodec: _proposed,
    track: _track,
    trackCodec: _trackCodec,
    ...live
  } = t.sender.snapshotSendParams();
  return live;
}

/** The DTLS transport each MID of `pc` uses (transceivers and SCTP). */
function transportsByMid(pc: RTCPeerConnection) {
  const map = new Map<string, RTCDtlsTransport>();
  for (const t of pc.getTransceivers()) {
    if (t.mid != undefined && !t.stopped) map.set(t.mid, t.dtlsTransport);
  }
  if (pc.sctpTransport?.mid != undefined) {
    map.set(pc.sctpTransport.mid, pc.sctpTransport.dtlsTransport);
  }
  return map;
}

/** The m-sections of `sdp` by MID. */
function reverseDirection(direction: string) {
  return direction === "sendonly"
    ? "recvonly"
    : direction === "recvonly"
      ? "sendonly"
      : direction;
}

function sectionsByMid(sdp: string) {
  return new Map(
    sdp
      .split(/(?=^m=)/m)
      .slice(1)
      .map((section) => [section.match(/^a=mid:(\S+)/m)?.[1], section]),
  );
}

/** The transport key of `mid` in `sdp`: its BUNDLE tag, or itself when unbundled. */
function transportKey(sdp: string | undefined, mid: string) {
  const sections = sdp?.split(/(?=^m=)/m) ?? [];
  const section = sections.find((s) => s.includes(`a=mid:${mid}\r`));
  if (!section || /^m=\S+ 0 /.test(section)) return undefined;
  for (const [, group] of sdp!.matchAll(/^a=group:BUNDLE ([^\r\n]+)/gm)) {
    const mids = group.trim().split(" ");
    if (mids.includes(mid)) return `bundle:${mids[0]}`;
  }
  return `own:${mid}`;
}

/** The `a=rtcp-fb` values of payload type `pt` in an m-section. */
function feedbackOf(section: string, pt: number) {
  return section
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.startsWith(`a=rtcp-fb:${pt} `) || line.startsWith("a=rtcp-fb:* "),
    )
    .map((line) => line.slice(line.indexOf(" ") + 1));
}

/**
 * The effective `a=rtcp-fb` of payload type `pt` for the receiver of `mid`:
 * the current remote description's if the current session has `pt` on that
 * m-line, else the pending remote description's (undefined: neither has it).
 */
function effectiveFeedback(
  pc: RTCPeerConnection,
  mid: string,
  pt: number,
  { committed = false } = {},
) {
  const section = (sdp?: string) =>
    sdp
      ?.split(/(?=^m=)/m)
      .find((s) => s.includes(`a=mid:${mid}\r`) && !/^m=\S+ 0 /.test(s));
  const hasPt = (s?: string) =>
    !!s && s.split(/\r?\n/)[0].split(" ").slice(3).includes(String(pt));
  const current = section(pc.currentRemoteDescription?.sdp);
  if (hasPt(current)) return feedbackOf(current!, pt);
  if (committed) return undefined;
  const pending = section(pc.pendingRemoteDescription?.sdp);
  if (hasPt(pending)) return feedbackOf(pending!, pt);
  return undefined;
}

/** Whether `action` makes `receiver` send an RTCP packet of `type` / `count` (FMT). */
async function rtcpSent(
  receiver: RTCRtpReceiver,
  type: number,
  count: number,
  action: () => Promise<unknown>,
) {
  const transport = receiver.dtlsTransport;
  const original = transport.sendRtcp;
  let sent = false;
  transport.sendRtcp = (packets) => {
    for (const packet of packets as {
      type: number;
      feedback?: { count: number };
    }[]) {
      if (packet.type === type && packet.feedback?.count === count) sent = true;
    }
    return original.call(transport, packets);
  };
  try {
    await action();
  } finally {
    transport.sendRtcp = original;
  }
  return sent;
}

/**
 * The descriptions and ICE credentials an explicit rollback restores: the
 * credentials of the transports that existed when the transaction started,
 * except a restart only a created offer staged (rollback drops it); a
 * transport created meanwhile for an object the application keeps stays.
 */
const restored = (w: World, baseline: World, after: World) => ({
  signalingState: w.signalingState,
  currentLocal: w.currentLocal,
  currentRemote: w.currentRemote,
  ice: baseline.iceObjects
    .filter(
      (transport, i) =>
        !baseline.ice[i].staged && after.iceObjects.includes(transport),
    )
    .map((transport) => w.ice[w.iceObjects.indexOf(transport)].ufrag),
});
/**
 * Router entries that point at `objects` (by position), for comparing routes.
 * Only description state: SSRC routes of a description or a local sender
 * (`RtpRouter.routeEntries` of origin `sdp` / `sender`) and RID routes.
 * Routes packets taught (origin `learned`) are live state a rollback keeps
 * as they are (a RID's media SSRC may change while a description is
 * pending); `assertLearnedRoutes` checks them after every operation.
 */
function routes(pc: RTCPeerConnection, objects: RTCRtpTransceiver[]) {
  const router = (
    pc as unknown as {
      router: {
        routeEntries: { ssrc: number; endpoint: unknown; origin: string }[];
        ridTable: Record<string, unknown>;
      };
    }
  ).router;
  const endpoints = objects.flatMap((t) => [t.sender, t.receiver]) as unknown[];
  const table = (entries: [string, unknown][]) =>
    Object.fromEntries(
      entries
        .map(([key, value]) => [key, endpoints.indexOf(value)] as const)
        .filter(([, index]) => index >= 0),
    );
  const described = router.routeEntries
    .filter((r) => r.origin !== "learned")
    .map((r) => [`${r.ssrc}:${r.origin}`, r.endpoint] as [string, unknown]);
  return {
    ssrc: table(described),
    rid: table(Object.entries(router.ridTable)),
  };
}
/** The m-line structure of an SDP (kind and MID per m-line), for local descriptions. */
const structure = (sdp?: string | null) =>
  sdp
    ?.split(/(?=^m=)/m)
    .slice(1)
    .map((s) => `${s.split(" ")[0]} ${s.match(/^a=mid:(\S+)/m)?.[1]}`);
const described = (w: World) => ({
  signalingState: w.signalingState,
  currentLocal: w.currentLocal,
  currentRemote: w.currentRemote,
  pendingLocal: w.pendingLocal,
  pendingRemote: w.pendingRemote,
  sendParams: w.sendParams,
  receiveTables: w.receiveTables,
});

const STATE: Record<string, Record<string, string>> = {
  setLocal: {
    offer: "have-local-offer",
    pranswer: "have-local-pranswer",
    answer: "stable",
    rollback: "stable",
  },
  setRemote: {
    offer: "have-remote-offer",
    pranswer: "have-remote-pranswer",
    answer: "stable",
    rollback: "stable",
  },
};
const MIRROR: Record<string, string> = {
  sendrecv: "sendrecv",
  sendonly: "recvonly",
  recvonly: "sendonly",
  inactive: "inactive",
};

type Before = {
  self: World;
  other?: World;
  counts: number[];
  signaling: number;
  /** Receivers whose transport-cc feedback ran (both peers). */
  twcc: Set<RTCRtpReceiver>;
  /** The selected pair of every connected ICE transport (both peers). */
  pairs: Map<RTCIceTransport, unknown>;
  /** Candidate events so far, when the peer has no local description yet. */
  candidatesBeforeFirst?: number;
};

export class ModelOracles implements Observer {
  private readonly c: NegotiationCase;

  private readonly events = new Map<RTCPeerConnection, NegotiationEvents>();
  /** The world a peer's open transaction started from. */
  private readonly baselines = new Map<RTCPeerConnection, World>();
  /**
   * Receivers a packet of a committed transport-cc codec reached since the
   * baseline: the committed session started their feedback, however late its
   * transport connected.
   */
  private readonly committedTwcc = new Map<
    RTCPeerConnection,
    Set<RTCRtpReceiver>
  >();
  /** DataChannel pairs open on a committed session. */
  private readonly committed = new Set<[RTCDataChannel, RTCDataChannel]>();
  /** The next operation must change nothing (an idempotent re-application). */
  idempotent = false;
  /** Transceivers and DataChannels the application created. */
  private readonly applicationTransceivers = new Set<RTCRtpTransceiver>();
  /** DataChannels the application created, with the peer that created them. */
  private readonly applicationChannels = new Map<
    RTCDataChannel,
    RTCPeerConnection
  >();
  /** The streams of the last track event per receiver. */
  private readonly lastStreams = new Map<unknown, string>();
  /** Receivers that stopped receiving (or were rolled back) since their last track event. */
  private readonly receivingReset = new Set<unknown>();
  /** ICE connection / gathering state events that broke the iceState oracle. */
  private readonly iceStateViolations: string[] = [];
  /** Transceivers whose `currentDirection` was `sendrecv` / `sendonly` after an operation. */
  private readonly negotiatedSending = new Set<RTCRtpTransceiver>();

  /** Arrange: a transceiver the application created (it must survive negotiation). */
  application(object: RTCRtpTransceiver) {
    this.applicationTransceivers.add(object);
  }

  /**
   * Assert (addTrack reuse): `t`, what `pc.addTrack()` returned, is not in
   * `existing` (the transceivers before the call) or never negotiated a
   * sending direction.
   */
  addedTrack(t: RTCRtpTransceiver, existing: ReadonlySet<RTCRtpTransceiver>) {
    if (!existing.has(t)) return;
    expect(
      this.negotiatedSending.has(t),
      `addTrack reused transceiver ${t.mid} that negotiated a sending direction`,
    ).toBe(false);
  }

  /** Arrange: a DataChannel the application created on `pc` (it never closes). */
  channel(channel: RTCDataChannel, pc: RTCPeerConnection) {
    this.applicationChannels.set(channel, pc);
  }

  constructor(c: NegotiationCase) {
    this.c = c;
  }

  /** Arrange: observe the two peers of the scene from now on. */
  watch(a: RTCPeerConnection, b: RTCPeerConnection) {
    for (const pc of [a, b]) {
      this.events.set(pc, recordNegotiationEvents(pc));
      pc.iceConnectionStateChange.subscribe((state) => {
        const without = connectedWithoutPair(pc);
        if (without.length) {
          this.iceStateViolations.push(`${state} without a pair: ${without}`);
        }
      });
      // 収集の完了は、送るべき localDescription があるときだけ通知される。
      pc.iceGatheringStateChange.subscribe((state) => {
        if (state === "complete" && !pc.localDescription) {
          this.iceStateViolations.push("gathering complete without an SDP");
        }
      });
    }
    this.c.observe(this);
  }

  before(pc: RTCPeerConnection): Before {
    const other = this.other(pc);
    const peers = [...this.events.keys()];
    const twcc = new Set<RTCRtpReceiver>();
    const pairs = new Map<RTCIceTransport, unknown>();
    for (const peer of peers) {
      for (const t of peer.getTransceivers()) {
        if (t.receiver.receiverTWCC) twcc.add(t.receiver);
      }
      for (const transport of peer.iceTransports) {
        const nominated = transport.connection?.nominated;
        if (
          transport.state === "connected" ||
          transport.state === "completed"
        ) {
          if (nominated) pairs.set(transport, nominated);
        }
      }
    }
    return {
      self: world(pc),
      other: other && world(other),
      counts: this.counts(pc),
      signaling: this.events.get(pc)!.signaling.length,
      twcc,
      pairs,
      candidatesBeforeFirst: pc.localDescription
        ? undefined
        : this.events.get(pc)!.candidates.length,
    };
  }

  /**
   * The WARP policy `setConfiguration` set reaches every transport that is
   * created and not closed: live, prepared for a pending description, or
   * held by a rollback baseline.
   */
  private warpConfigReachesOpenTransports(
    pc: RTCPeerConnection,
    label: string,
  ) {
    const normalize = (warp?: {
      allowEarlyServerData?: boolean;
      earlyMediaPolicy?: string;
    }) => ({
      allowEarlyServerData: warp?.allowEarlyServerData === true,
      earlyMediaPolicy: warp?.earlyMediaPolicy ?? "drop",
    });
    const expected = normalize(pc.getConfiguration().warp);
    const open = (
      pc as unknown as {
        secureManager: {
          openDtlsTransports: { id: string; config: { warp?: never } }[];
        };
      }
    ).secureManager.openDtlsTransports;
    for (const transport of open) {
      expect(
        normalize(transport.config.warp),
        `${label}: WARP policy of transport ${transport.id}`,
      ).toEqual(expected);
    }
  }

  async after(step: AppliedStep, raw: unknown) {
    const { pc } = step;
    const before = raw as Before;
    if (pc.signalingState === "closed") return;
    for (const t of pc.getTransceivers()) {
      if (
        t.currentDirection === "sendrecv" ||
        t.currentDirection === "sendonly"
      )
        this.negotiatedSending.add(t);
    }
    const now = world(pc);
    const label = `${step.kind}(${step.type ?? "candidate"})`;
    this.warpConfigReachesOpenTransports(pc, label);
    const other = this.other(pc);
    // jsep: 相手の peer は変わらない (自分の操作だけが自分の状態を変える)。
    if (other && before.other && other.signalingState !== "closed") {
      expect(
        described(world(other)),
        `${label}: the other peer changed`,
      ).toEqual(described(before.other));
    }
    this.answerCodecAdmission(step, label);
    if (step.error) return;
    if (step.kind === "addCandidate") {
      this.trickled(step);
    } else {
      this.transition(step, before.self, now, label);
      this.rollback(step, before.self, now, label);
    }
    this.signalingEvents(pc, before, label);
    this.trackEvents(pc, before, step, label);
    this.pairing(pc, step, before.self, label);
    for (const [channel, owner] of this.applicationChannels) {
      // アプリが作った DataChannel は交渉で閉じない (SCTP transport が替わっても)。
      if (owner === pc) {
        expect(
          channel.readyState,
          `${label}: channel ${channel.label}`,
        ).not.toBe("closed");
        // その channel は peer の SCTP transport の上にある (rollback で外れない)。
        expect(pc.sctpTransport, `${label}: SCTP of ${channel.label}`).toBe(
          channel.sctp,
        );
      }
    }
    this.announcedOnce(pc, label);
    this.answerCodecSets(pc, label);
    this.streamIds(step, label);
    for (const t of pc.getTransceivers()) {
      // m-line のない transceiver は (停止したものを除き) currentDirection を持たない。
      if (t.mid == undefined && !t.stopped) {
        expect(
          t.currentDirection ?? null,
          `${label}: a transceiver without an m-line has a direction`,
        ).toBe(null);
      }
    }
    for (const peer of this.events.keys()) {
      this.bundleCandidates(peer, label);
      this.connectionLines(peer, label);
    }
    await this.feedback(step, before, label);
    this.selectedPairs(step, before, label);
    this.announced(step, before, label);
    await this.negotiatedTransportsConnected();
    for (const peer of this.events.keys()) this.iceState(peer, label);
    if (this.idempotent || step.type === "rollback") {
      // rollback と同じ description の再適用は track・transceiver・channel を通知しない。
      expect(this.counts(pc), `${label}: new events`).toEqual(before.counts);
    }
    if (this.idempotent) {
      expect(
        described(now),
        `${label}: a re-application changed state`,
      ).toEqual(described(before.self));
      this.idempotent = false;
    }
    this.commit(label);
  }

  /**
   * Assert (offer capability): `offer`, created by `pc` on a stable
   * negotiated session, lists for each live negotiated m-line every
   * configured primary codec its preferences and fixed track source allow,
   * and every negotiated primary codec they allow, whatever the direction.
   */
  offerCapability(pc: RTCPeerConnection, offer: { sdp: string }) {
    if (pc.signalingState !== "stable" || !pc.currentLocalDescription) return;
    const primary = (mimeType: string) =>
      !/\/(rtx|red|ulpfec|flexfec-03)$/i.test(mimeType);
    const media = SessionDescription.parse(offer.sdp).media;
    for (const t of pc.getTransceivers()) {
      if (!t.currentDirection || t.currentDirection === "stopped") continue;
      if (t.stopping || t.stopped || t.mid == undefined) continue;
      const configured = pc.config.codecs[t.kind] ?? [];
      const preferences = t.codecPreferences?.map((c) =>
        c.mimeType.toLowerCase(),
      );
      // 固定 source は addTrack / replaceTrack 時に捕捉した codec (送信中に track.codec は変わる)。
      const source = getTrackSourceCodecs(t.sender.track)?.map((c) =>
        c.mimeType.toLowerCase(),
      );
      const allowed = (codecs: readonly { mimeType: string }[]) =>
        [
          ...new Set(
            codecs
              .map((c) => c.mimeType.toLowerCase())
              .filter(primary)
              .filter((m) => !preferences || preferences.includes(m))
              .filter((m) => !source || source.includes(m)),
          ),
        ].sort();
      const m = media.find((m) => m.rtp.muxId === t.mid);
      const offered = [
        ...new Set(
          (m?.rtp.codecs ?? [])
            .map((c) => c.mimeType.toLowerCase())
            .filter(primary),
        ),
      ].sort();
      // 交渉済み codec は、preferences / 固定 source で外れない限り direction に
      // よらず offer に残る (answer だけが外す)。createOffer が throw すれば step が失敗する。
      expect(offered, `offer keeps negotiated codecs of ${t.mid}`).toEqual(
        expect.arrayContaining(allowed(t.codecs)),
      );
      // 交渉済み primary codec は交渉済みの形式 (PT・fmtp・rtcp-fb) のまま offer に載る
      // (RFC 3264 8.3.2。相手の形式でも設定の形式に書き換えない)。
      const form = (c: {
        payloadType: number;
        mimeType: string;
        parameters?: string;
        rtcpFeedback: readonly { type: string; parameter?: string }[];
      }) => ({
        payloadType: c.payloadType,
        mimeType: c.mimeType.toLowerCase(),
        parameters: c.parameters ?? "",
        rtcpFeedback: c.rtcpFeedback
          .map((f) => `${f.type} ${f.parameter ?? ""}`.trim())
          .sort(),
      });
      const keptNegotiated = t.codecs.filter((c) => allowed([c]).length > 0);
      expect(
        (m?.rtp.codecs ?? []).map(form),
        `offer keeps the negotiated form of ${t.mid}`,
      ).toEqual(expect.arrayContaining(keptNegotiated.map(form)));
      // direction 付きの codec 設定は能力の一致を見ない (方向の規則は個別テストで検証する)。
      if (configured.some((c) => c.direction !== "all")) continue;
      expect(offered, `offer capability of ${t.mid}`).toEqual(
        allowed(configured),
      );
    }
  }

  /** Assert (idempotent): `action` (createOffer / createAnswer) changes nothing on `pc`. */
  async unchanged(pc: RTCPeerConnection, action: () => Promise<unknown>) {
    const before = world(pc);
    const counts = this.counts(pc);
    await action();
    expect(described(world(pc)), "create changed state").toEqual(
      described(before),
    );
    expect(this.counts(pc), "create fired events").toEqual(counts);
  }

  /**
   * events: a track event fires for a receiver only once until it stops
   * receiving (its remote m-line no longer sends, or a rollback, also an
   * implicit one), unless its streams change.
   */
  private trackEvents(
    pc: RTCPeerConnection,
    before: Before,
    step: AppliedStep,
    label: string,
  ) {
    // 暗黙の rollback (操作の途中で stable を通知した) の後は、rollback と同じく
    // 同じ offer を適用し直せば track をまた通知してよい (W3C)。
    const implicitRollback =
      pc.signalingState !== "stable" &&
      this.events.get(pc)!.signaling.slice(before.signaling).includes("stable");
    if (implicitRollback) {
      for (const t of pc.getTransceivers()) this.receivingReset.add(t.receiver);
    }
    const fired = this.events.get(pc)!.tracks.slice(before.counts[0]);
    for (const event of fired) {
      const streams = event.streams.map((stream) => stream.id).join(",");
      const last = this.lastStreams.get(event.receiver);
      expect(
        last === undefined ||
          this.receivingReset.has(event.receiver) ||
          last !== streams,
        `${label}: track event repeated for ${event.transceiver.mid}`,
      ).toBe(true);
      this.lastStreams.set(event.receiver, streams);
      this.receivingReset.delete(event.receiver);
    }
    const remote = pc.remoteDescription?.sdp.split(/(?=^m=)/m) ?? [];
    for (const t of pc.getTransceivers()) {
      const section = remote.find((s) => s.includes(`a=mid:${t.mid}\r`));
      if (
        step.type === "rollback" ||
        !section ||
        /^m=\S+ 0 /.test(section) ||
        /^a=(recvonly|inactive)\r?$/m.test(section)
      ) {
        this.receivingReset.add(t.receiver);
      }
    }
  }

  /** pairing: see the class comment (#816). */
  private pairing(
    pc: RTCPeerConnection,
    step: AppliedStep,
    before: World,
    label: string,
  ) {
    const standard =
      (Reflect.get(pc, "config") as { transceiverPairing: string })
        .transceiverPairing === "standard";
    for (const { t, mid, createdBy, direction } of before.pairing) {
      if (t.createdBy !== createdBy) {
        // 生成元が変わるのは、addTrack() で再利用した remote transceiver を rollback が残すときだけ。
        // remote offer の暗黙の rollback で昇格した場合は、その offer が続けて関連付けてよい。
        const remoteOffer = step.kind === "setRemote" && step.type === "offer";
        expect(
          createdBy === "remote" &&
            t.createdBy === "addTrack" &&
            t.reusedForAddTrack &&
            (t.mid == null || remoteOffer),
          `${label}: the origin of ${t.kind} changed from ${createdBy}`,
        ).toBe(true);
      }
      // description の適用は app が選んだ方向を変えない。
      expect(t.direction, `${label}: direction of ${t.kind}`).toBe(direction);
      if (!standard || createdBy !== "addTransceiver" || mid != null) continue;
      const ownOffer = step.kind === "setLocal" && step.type === "offer";
      expect(
        t.mid == null || ownOffer,
        `${label}: a remote description paired an addTransceiver() ${t.kind} (MID ${t.mid})`,
      ).toBe(true);
    }
  }

  /**
   * channels: at the end of a scene, every DataChannel the application
   * created on a negotiated association opens and has its remote channel.
   */
  async finish() {
    const [a, b] = [...this.events.keys()];
    for (const [channel, pc] of this.applicationChannels) {
      const other = pc === a ? b : a;
      const negotiated =
        pc.signalingState === "stable" &&
        other.signalingState === "stable" &&
        pc.sctpTransport?.mid != undefined &&
        !!pc.currentRemoteDescription?.sdp.includes(
          `a=mid:${pc.sctpTransport.mid}\r`,
        ) &&
        !/^m=application 0 /m.test(pc.currentRemoteDescription.sdp);
      if (!negotiated) continue;
      await waitUntil(
        () =>
          channel.readyState === "open" &&
          registeredDataChannels(other).some(
            (c) => c.id === channel.id && c.readyState === "open",
          ),
        `channel ${channel.label} did not open on both peers`,
        10_000,
      );
    }
  }

  /** connection: every m-line of a local description has `c=` (or the session level has it). */
  private connectionLines(pc: RTCPeerConnection, label: string) {
    if (pc.signalingState === "closed") return;
    const side = [...this.events.keys()][0] === pc ? "a" : "b";
    for (const description of [
      pc.pendingLocalDescription,
      pc.currentLocalDescription,
    ]) {
      if (!description) continue;
      const [session, ...media] = description.sdp.split(/(?=^m=)/m);
      if (/^c=/m.test(session)) continue;
      for (const section of media) {
        // 拒否 (port 0) の m-line も c= を持つ。
        expect(
          /^c=/m.test(section),
          `${label}: ${description.type} of ${side} ${section.split(/\r?\n/)[0]} has no c=`,
        ).toBe(true);
      }
    }
  }

  /** candidates: no local description of a `"compatible"` peer repeats its BUNDLE tags' candidates. */
  private bundleCandidates(pc: RTCPeerConnection, label: string) {
    if (
      pc.signalingState === "closed" ||
      pc.getConfiguration().bundleCandidates !== "compatible"
    ) {
      return;
    }
    const side = [...this.events.keys()][0] === pc ? "a" : "b";
    for (const description of [
      pc.pendingLocalDescription,
      pc.currentLocalDescription,
    ]) {
      if (!description) continue;
      const sections = sectionsByMid(description.sdp);
      const candidatesOf = (section: string) =>
        [...section.matchAll(/^a=(candidate:[^\r\n]+)/gm)].map(
          ([, candidate]) => candidate,
        );
      for (const [, group] of description.sdp.matchAll(
        /^a=group:BUNDLE ([^\r\n]+)/gm,
      )) {
        const [tagMid, ...members] = group.trim().split(" ");
        const tagCandidates = new Set(candidatesOf(sections.get(tagMid)!));
        for (const mid of members) {
          const section = sections.get(mid)!;
          if (/^m=\S+ 0 /.test(section)) continue;
          const where = `${label}: ${description.type} of ${side} mid ${mid}`;
          // tag の候補を他の m-line で繰り返さない (transport ごとに 1 回だけ書く)。
          expect(
            candidatesOf(section).filter((c) => tagCandidates.has(c)),
            `${where} repeats the tag's candidates`,
          ).toEqual([]);
          // ICE / DTLS の識別子は残す。
          expect(/^a=ice-ufrag:/m.test(section), where).toBe(true);
          expect(/^a=fingerprint:/m.test(section), where).toBe(true);
          expect(/^a=setup:/m.test(section), where).toBe(true);
        }
      }
    }
  }

  private other(pc: RTCPeerConnection) {
    return [...this.events.keys()].find((p) => p !== pc);
  }

  /** Track and remote-transceiver events (a DataChannel arrives asynchronously by DCEP). */
  private counts(pc: RTCPeerConnection) {
    const e = this.events.get(pc)!;
    return [e.tracks.length, e.remoteTransceivers.length];
  }

  /** jsep: the state of the applied type, with the description it set. */
  private transition(
    step: AppliedStep,
    before: World,
    now: World,
    label: string,
  ) {
    const local = step.kind === "setLocal";
    // バイト単位で同じ remote offer の再適用は何も変えない (idempotent で検査する)。
    if (this.idempotent) return;
    expect(now.signalingState, `${label}: signaling state`).toBe(
      STATE[step.kind][step.type!],
    );
    if (step.type === "answer") {
      expect(
        [now.pendingLocal, now.pendingRemote],
        `${label}: pending`,
      ).toEqual([undefined, undefined]);
      if (local) {
        expect(structure(now.currentLocal), label).toEqual(structure(step.sdp));
      } else expect(now.currentRemote, label).toBe(stored(step.sdp));
      return;
    }
    // offer / pranswer / rollback は current を変えない。
    expect([now.currentLocal, now.currentRemote], `${label}: current`).toEqual([
      before.currentLocal,
      before.currentRemote,
    ]);
    if (step.type === "rollback") {
      expect(
        [now.pendingLocal, now.pendingRemote],
        `${label}: pending`,
      ).toEqual([undefined, undefined]);
    } else if (local) {
      // local の offer は分割した m-line の資格情報などが書き直されうる (m-line の構成は同じ)。
      expect(structure(now.pendingLocal), label).toEqual(structure(step.sdp));
    } else {
      expect(now.pendingRemote, label).toBe(stored(step.sdp));
    }
  }

  /** rollback: back to the world the transaction started from. */
  private rollback(
    step: AppliedStep,
    before: World,
    now: World,
    label: string,
  ) {
    const { pc } = step;
    if (before.signalingState === "stable" && now.signalingState !== "stable") {
      this.baselines.set(pc, before);
      this.committedTwcc.set(pc, new Set());
    }
    for (const { to, receiver, payloadType } of this.c.delivered) {
      if (payloadType == undefined || receiver.mid == undefined) continue;
      const fb = effectiveFeedback(to, receiver.mid, payloadType, {
        committed: true,
      });
      if (fb?.includes("transport-cc")) {
        this.committedTwcc.get(to)?.add(receiver.receiver);
      }
    }
    if (now.signalingState !== "stable") return;
    const baseline = this.baselines.get(pc);
    this.baselines.delete(pc);
    if (step.type === "answer" && baseline)
      this.continuity(baseline, now, label);
    if (step.type !== "rollback" || !baseline) return;
    expect(
      restored(now, baseline, now),
      `${label}: rollback did not restore`,
    ).toEqual(restored(baseline, baseline, now));
    for (const t of this.applicationTransceivers) {
      // アプリが足した transceiver は rollback で消えない。
      if (before.objects.includes(t)) {
        expect(
          now.objects,
          `${label}: a ${t.kind} transceiver removed`,
        ).toContain(t);
      }
    }
    // 交渉前からある transceiver の送信パラメータと受信表は交渉前に戻る。
    expect(
      baseline.objects.map((t) => now.sendParams[now.objects.indexOf(t)]),
      `${label}: send parameters`,
    ).toEqual(baseline.sendParams);
    expect(
      baseline.objects.map((t) => now.receiveTables[now.objects.indexOf(t)]),
      `${label}: receive tables`,
    ).toEqual(baseline.receiveTables);
    // 交渉前からある transceiver の経路 (SSRC / RID) は交渉前に戻る。
    expect(
      routes(pc, baseline.objects),
      `${label}: rollback did not restore the routes`,
    ).toEqual(baseline.routes);
    const committed = `${baseline.currentLocal ?? ""}${baseline.currentRemote ?? ""}`;
    for (const [index, t] of baseline.objects.entries()) {
      // 交渉前からある transceiver は残る。確定済みの MID は同じ MID と m-line に戻る
      // (createOffer が予約しただけの MID は外れてよい)。
      const { mid, index: mLineIndex } = baseline.transceivers[index];
      expect(now.objects, `${label}: transceiver ${index} removed`).toContain(
        t,
      );
      if (mid == undefined || !committed.includes(`a=mid:${mid}\r`)) continue;
      expect([t.mid, t.mLineIndex], `${label}: transceiver ${index}`).toEqual([
        mid,
        mLineIndex,
      ]);
    }
    for (const t of now.objects) {
      if (baseline.objects.includes(t)) continue;
      // remote offer が作っただけの transceiver は rollback で消える (W3C)。
      expect(
        this.applicationTransceivers.has(t),
        `${label}: a transceiver the remote offer created stayed`,
      ).toBe(true);
      // pending 中にアプリが足した (または track を付けて残した) transceiver は
      // MID を持たず、作成時の状態 (方向・受信表・受信経路なし) で残る。送信側の
      // SSRC 経路はアプリの状態なので残る (Routing keys)。
      const { ssrc, rid } = routes(pc, [t]);
      const receiving = [...Object.values(ssrc), ...Object.values(rid)].filter(
        (endpoint) => endpoint === 1,
      );
      expect(t.mid, `${label}: a transceiver added meanwhile kept a MID`).toBe(
        null,
      );
      expect(
        [
          t.currentDirection ?? null,
          t.receiver.snapshotReceiveTables().codecs,
          receiving.length,
        ],
        `${label}: a kept transceiver kept negotiated state`,
      ).toEqual([null, {}, 0]);
    }
    if (!pc.currentRemoteDescription) {
      // 確定した session がなければ、接続状態も収集状態も最初の new に戻る。
      expect(
        [pc.connectionState, pc.iceConnectionState, pc.iceGatheringState],
        `${label}: connection states without a session`,
      ).toEqual(["new", "new", "new"]);
    }
    // pending 中に始まった transport-cc feedback は止まり、交渉前のものは残る。
    // 確定済みの codec の packet が pending 中に届いて始まったものも、確定した
    // session の feedback なので動いていてよい (接続が offer より遅いと起きる)。
    expect(
      baseline.objects.map((t) => now.twcc[now.objects.indexOf(t)]),
      `${label}: transport-cc feedback`,
    ).toEqual(
      baseline.objects.map(
        (t, index) =>
          baseline.twcc[index] ||
          (now.twcc[now.objects.indexOf(t)] &&
            !!this.committedTwcc.get(pc)?.has(t.receiver)),
      ),
    );
  }

  /**
   * continuity: an m-line that keeps its BUNDLE transport across a commit
   * keeps its DTLS transport object.
   */
  private continuity(baseline: World, now: World, label: string) {
    for (const [mid, transport] of baseline.transports) {
      const before = transportKey(baseline.currentLocal, mid);
      const after = transportKey(now.currentLocal, mid);
      if (!before || before !== after || !now.transports.has(mid)) continue;
      // 同じ BUNDLE transport に残る m-line は DTLS をやり直さない。
      expect(
        now.transports.get(mid) === transport,
        `${label}: the DTLS transport of ${mid} was replaced`,
      ).toBe(true);
    }
  }

  /** streamIds: in-band IDs follow the DTLS role of their own peer (RFC 8832 section 6). */
  private streamIds(step: AppliedStep, label: string) {
    const answered =
      step.kind === "setLocal" || step.kind === "setRemote"
        ? step.type === "answer" && /^m=application [1-9]/m.test(step.sdp ?? "")
        : false;
    for (const [channel, owner] of this.applicationChannels) {
      // negotiated channel の ID はアプリが、相手が開いた channel の ID は相手が決める。
      if (
        owner !== step.pc ||
        channel.negotiated ||
        channel.isCreatedByRemote
      ) {
        continue;
      }
      const role = channel.sctp.dtlsTransport?.role;
      if (channel.id === undefined) {
        // 交渉済みの application m-line を持つ final answer の後は採番済み。
        expect(answered, `${label}: channel ${channel.label} has no ID`).toBe(
          false,
        );
        continue;
      }
      // ID は自分の DTLS role の偶奇 (client 偶数 / server 奇数) に従う。
      expect(
        [role, channel.id % 2],
        `${label}: ID ${channel.id} of ${channel.label}`,
      ).toEqual([role, role === "client" ? 0 : 1]);
    }
  }

  /**
   * Assert (answer codec admission): a remote answer / pranswer for a local
   * offer is accepted or rejected with the codec error `resolveAnswerCodecs`
   * defines from the configured codecs, the offered m-line, the fixed track
   * source and the negotiated direction: no common primary MIME type, nothing
   * to send with a fixed source in a sending direction, or neither send nor
   * receive codecs left. A rejected codec answer must not be accepted, and a
   * valid one must not be rejected with a codec error.
   */
  private answerCodecAdmission(step: AppliedStep, label: string) {
    if (
      step.kind !== "setRemote" ||
      (step.type !== "answer" && step.type !== "pranswer") ||
      !step.sdp
    ) {
      return;
    }
    const pc = step.pc;
    const local = pc.localDescription;
    if (local?.type !== "offer") return;
    const isAuxiliary = (codec: { mimeType: string }) =>
      /\/(rtx|red|ulpfec|flexfec(-03)?)$/i.test(codec.mimeType);
    const primary = (codec: { mimeType: string }) => !isAuxiliary(codec);
    const mime = (codec: { mimeType: string }) => codec.mimeType.toLowerCase();
    const offeredMediaByMid = new Map(
      SessionDescription.parse(local.sdp).media.map((media) => [
        media.rtp.muxId,
        media,
      ]),
    );
    const expectedErrors: { kind: string; name: string; message: string }[] =
      [];
    for (const media of SessionDescription.parse(step.sdp).media) {
      if (
        !["audio", "video"].includes(media.kind) ||
        media.port === 0 ||
        media.rtp.muxId == undefined
      ) {
        continue;
      }
      const t = pc
        .getTransceivers()
        .find((candidate) => candidate.mid === media.rtp.muxId);
      if (!t || t.stopping || t.stopped) continue;
      const offered = offeredMediaByMid.get(media.rtp.muxId);
      if (!offered) continue;
      const offeredCodecs = offered.rtp.codecs;
      const configured = pc.config.codecs[t.kind] ?? [];
      const source = getTrackSourceCodecs(t.sender.track);
      const direction = reverseDirection(media.direction ?? "inactive");
      const answer = media.rtp.codecs;
      const answerPrimaries = answer.filter(primary);
      const localPrimaries = [...configured, ...offeredCodecs].filter(primary);
      const commonMime = answerPrimaries.some((remote) =>
        localPrimaries.some(
          (offeredCodec) => mime(offeredCodec) === mime(remote),
        ),
      );
      if (!commonMime) {
        expectedErrors.push({
          kind: media.kind,
          name: "InvalidAccessError",
          message: `No supported ${media.kind} codec in answer`,
        });
        continue;
      }
      const sendable = configured.filter(
        (codec) =>
          canSendCodec(codec) &&
          (source == undefined ||
            source.some((sourceCodec) =>
              isCodecCompatible(sourceCodec, codec),
            )),
      );
      const sendPrimaries = answerPrimaries.filter((remote) => {
        const compatible = sendable.find((configuredCodec) =>
          isCodecCompatible(remote, configuredCodec),
        );
        if (!compatible) return false;
        return (
          source == undefined ||
          source.some((sourceCodec) => isCodecCompatible(sourceCodec, remote))
        );
      });
      const receives = offeredCodecs
        .filter(primary)
        .some((offeredCodec) =>
          answerPrimaries.some((remote) =>
            isCodecCompatible(remote, offeredCodec),
          ),
        );
      const sends = direction === "sendrecv" || direction === "sendonly";
      if (sendPrimaries.length === 0 && source != undefined && sends) {
        expectedErrors.push({
          kind: media.kind,
          name: "NotSupportedError",
          message: `No ${media.kind} codec of the answer can be sent from the track source.`,
        });
      } else if (sendPrimaries.length === 0 && !receives) {
        expectedErrors.push({
          kind: media.kind,
          name: "InvalidAccessError",
          message: "No supported codec in answer",
        });
      }
    }
    if (expectedErrors.length > 0) {
      expect(
        step.error?.name,
        `${label}: the codec answer should be rejected (${expectedErrors[0].message})`,
      ).toBe(expectedErrors[0].name);
      expect(step.error?.message, `${label}: the codec answer rejection`).toBe(
        expectedErrors[0].message,
      );
    } else if (
      step.error &&
      (step.error.name === "NotSupportedError" ||
        (step.error.name === "InvalidAccessError" &&
          /No supported (?:audio |video )?codec in answer/.test(
            step.error.message,
          )))
    ) {
      throw new Error(
        `${label}: a valid codec answer was rejected: ${step.error.name}: ${step.error.message}`,
      );
    }
  }

  /**
   * Assert (answer codecs, `resolveAnswerCodecs`): on the offerer of the
   * applied answer / pranswer, every live m-line receives only codecs of its
   * offer (a MIME type of the local offer's m-line; the payload type is the
   * answer's; a media codec must be compatible with an offered format,
   * `isCodecCompatible`, so another H264 profile of the same MIME type is not
   * received) and sends only codecs of the remote description that it can
   * send (configured with a `direction` that sends, `canSendCodec`, and
   * compatible with a fixed track source). An answer may add a codec the
   * offer did not list (wire mutation `codecAdded`); it is sent, never
   * received. On the answerer both sets are the same.
   */
  private answerCodecSets(pc: RTCPeerConnection, label: string) {
    const local = pc.localDescription;
    const remote = pc.remoteDescription;
    if (!local || !remote) return;
    if (!["stable", "have-remote-pranswer"].includes(pc.signalingState)) {
      return;
    }
    const key = (c: { payloadType: number; mimeType: string }) =>
      `${c.payloadType} ${c.mimeType.toLowerCase()}`;
    const liveCodecs = (sdp: string, mid: string) => {
      const media = SessionDescription.parse(sdp).media.find(
        (m) => m.rtp.muxId === mid,
      );
      // A rejected m-line (port 0) negotiates nothing: while the rejection is
      // pending (pranswer) the current session's codecs stay, and an answer
      // stops the transceiver.
      return media && media.port !== 0 ? media.rtp.codecs : undefined;
    };
    const keys = (sdp: string, mid: string) => {
      const codecs = liveCodecs(sdp, mid);
      return codecs ? new Set(codecs.map(key)) : undefined;
    };
    const isAuxiliary = (codec: { mimeType: string }) =>
      /\/(rtx|red|ulpfec|flexfec(-03)?)$/i.test(codec.mimeType);
    for (const t of pc.getTransceivers()) {
      if (t.mid == undefined || t.stopping || t.stopped) continue;
      if (local.type !== "offer") {
        expect(t.sendCodecs, `${label}: answerer send codecs of ${t.mid}`).toBe(
          t.codecs,
        );
        continue;
      }
      const offered = keys(local.sdp, t.mid);
      const answered = keys(remote.sdp, t.mid);
      if (!offered || !answered) continue;
      // 受け入れた answer / pranswer は、送信も受信もできる codec を 1 つ以上残す。
      expect(
        t.codecs.length > 0 || t.sendCodecs.length > 0,
        `${label}: ${t.mid} accepted an answer with no send or receive codec`,
      ).toBe(true);
      // 受信 codec は answer の codec オブジェクト (PT は answer のもの、配線上で
      // 付け替えられることもある) なので、offer との比較は MIME で行う。
      const offeredMimeTypes = new Set(
        [...offered].map((k) => k.split(" ")[1]),
      );
      const offeredCodecs = liveCodecs(local.sdp, t.mid) ?? [];
      for (const codec of t.codecs) {
        expect(
          offeredMimeTypes.has(codec.mimeType.toLowerCase()),
          `${label}: ${t.mid} receives ${key(codec)}, which its offer did not list`,
        ).toBe(true);
        if (isAuxiliary(codec)) continue;
        expect(
          offeredCodecs.some((offeredCodec) =>
            isCodecCompatible(codec, offeredCodec),
          ),
          `${label}: ${t.mid} receives ${key(codec)} (${codec.parameters ?? ""}), a format its offer did not list`,
        ).toBe(true);
      }
      const configured = pc.config.codecs[t.kind] ?? [];
      const source = getTrackSourceCodecs(t.sender.track);
      for (const codec of t.sendCodecs) {
        expect(
          answered.has(key(codec)),
          `${label}: ${t.mid} sends ${key(codec)}, which the answer did not list`,
        ).toBe(true);
        if (/\/(rtx|red)$/i.test(codec.mimeType)) continue;
        expect(
          configured.some(
            (c) => canSendCodec(c) && isCodecCompatible(codec, c),
          ) &&
            (source == undefined ||
              source.some((s) => isCodecCompatible(s, codec))),
          `${label}: ${t.mid} sends ${key(codec)}, which it cannot send`,
        ).toBe(true);
      }
    }
  }

  /** channels: each remote DataChannel is announced once while it is open. */
  private announcedOnce(pc: RTCPeerConnection, label: string) {
    const open = this.events
      .get(pc)!
      .dataChannels.filter((channel) => channel.readyState !== "closed");
    const ids = open.map((channel) => channel.id);
    expect(
      new Set(ids).size,
      `${label}: a DataChannel was announced twice (${ids})`,
    ).toBe(ids.length);
  }

  /**
   * feedback: PLI and transport-cc follow the effective `a=rtcp-fb` of the
   * payload type each delivered packet had.
   */
  private async feedback(step: AppliedStep, before: Before, label: string) {
    const commits = step.type === "answer" || step.type === "rollback";
    for (const d of this.c.delivered) {
      const { receiver, sender, payloadType } = d;
      if (payloadType == undefined || receiver.mid == undefined) continue;
      if (d.to.signalingState === "closed") continue;
      const fb = effectiveFeedback(d.to, receiver.mid, payloadType);
      if (!fb) continue;
      const what = `${label}: ${receiver.mid} PT ${payloadType} (${fb})`;
      // PLI の要求は、その payload type に nack pli があるときだけ送られる。
      const pli = await rtcpSent(receiver.receiver, 206, 1, () =>
        receiver.receiver.sendRtcpPLI(sender.sender.ssrc),
      );
      expect(pli, `${what}: PLI`).toBe(fb.includes("nack pli"));
      const running = !!receiver.receiver.receiverTWCC;
      if (fb.includes("transport-cc")) {
        // transport-cc を交渉した codec の packet を受けたら feedback が動く。
        expect(running, `${what}: transport-cc not running`).toBe(true);
      } else if (!commits && !before.twcc.has(receiver.receiver)) {
        // 何も確定しない操作は、transport-cc のない packet で feedback を始めない。
        expect(running, `${what}: transport-cc started`).toBe(false);
      }
    }
  }

  /**
   * ice: an operation that commits nothing keeps every selected pair. ICE may
   * still replace a selection by itself meanwhile (semi-aggressive
   * nomination, renomination, a controlled agent following a later
   * nomination): the new pair is then one of the same checklist that the
   * agent prefers (`iceReplaced`).
   */
  private selectedPairs(step: AppliedStep, before: Before, label: string) {
    if (step.type === "answer") return;
    for (const [transport, pair] of before.pairs) {
      if (transport.state === "closed") continue;
      const connection = transport.connection;
      // restart の pending 中も、確定済みの選択ペアで通信を続ける。
      expect(
        connection?.nominated === pair ||
          (!!connection &&
            iceReplaced(
              connection,
              pair as CandidatePair,
              connection.nominated,
            )),
        `${label}: the selected pair of a connected transport changed`,
      ).toBe(true);
    }
  }

  /**
   * Wait (at most 2 s) while the peers agree on a committed session until its
   * transports connect, so the iceState oracle judges the settled state.
   */
  private async negotiatedTransportsConnected() {
    const [a, b] = [...this.events.keys()];
    const peers = [a, b];
    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      peers.every((pc) => pc.signalingState === "stable") &&
      this.c.sameSession(a, b) &&
      peers.some((pc) =>
        answeredTransports(pc).some(
          (t) => !isIceConnected(t.iceTransport.state),
        ),
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** iceState: see the class comment. */
  private iceState(pc: RTCPeerConnection, label: string) {
    if (pc.signalingState === "closed") return;
    // 選択済みペアのない transport があるのに connected / completed を公開しない。
    expect(this.iceStateViolations, `${label}: iceConnectionState`).toEqual([]);
    expect(
      connectedWithoutPair(pc),
      `${label}: ${pc.iceConnectionState} without a selected pair`,
    ).toEqual([]);
    if (pc.signalingState !== "stable") return;
    const transports = answeredTransports(pc);
    if (
      !transports.length ||
      transports.some((t) => !isIceConnected(t.iceTransport.state))
    ) {
      return;
    }
    // 交渉した transport がすべて接続済みなら、公開状態も connected / completed になる
    // (アプリが足してまだ交渉していない transceiver / SCTP の transport は待たない)。
    expect(
      isIceConnected(pc.iceConnectionState),
      `${label}: iceConnectionState is ${pc.iceConnectionState} while every negotiated transport is connected`,
    ).toBe(true);
  }

  /** announced: see the class comment. */
  private announced(step: AppliedStep, before: Before, label: string) {
    const from = before.candidatesBeforeFirst;
    if (step.kind !== "setLocal" || step.type === "rollback") return;
    if (from === undefined) return;
    const { pc } = step;
    const events = this.events.get(pc)!.candidates.slice(from);
    const key = (candidate: string) =>
      candidate
        .replace(/^a?=?candidate:/, "")
        .split(" ")
        .slice(2, 6)
        .join(" ");
    const heard = new Set(
      events.flatMap((candidate) =>
        candidate?.candidate ? [key(candidate.candidate)] : [],
      ),
    );
    const described = [
      ...pc.localDescription!.sdp.matchAll(/^a=(candidate:[^\r\n]+)/gm),
    ].map(([, candidate]) => key(candidate));
    // description に載る候補は、その適用後にすべて通知されている。
    expect(
      described.filter((candidate) => !heard.has(candidate)),
      `${label}: candidates never announced`,
    ).toEqual([]);
    if (described.length && pc.iceGatheringState === "complete") {
      // 収集が終わっていれば、終わり (null) も通知されている。
      expect(
        events.includes(undefined),
        `${label}: the end of the candidates was not announced`,
      ).toBe(true);
    }
  }

  private signalingEvents(
    pc: RTCPeerConnection,
    before: Before,
    label: string,
  ) {
    const fired = this.events.get(pc)!.signaling.slice(before.signaling);
    if (pc.signalingState === before.self.signalingState) {
      // 状態が変わらない操作は signalingstatechange を出さない (implicit rollback を除く)。
      if (fired.length) expect(fired.at(-1), label).toBe(pc.signalingState);
    } else {
      expect(fired.at(-1), `${label}: signalingstatechange`).toBe(
        pc.signalingState,
      );
    }
  }

  /** trickle: each candidate line is in the remote description at most once. */
  private trickled(step: AppliedStep) {
    const { candidate, sdpMid } = (step.candidate ?? {}) as {
      candidate?: string;
      sdpMid?: string;
    };
    const section = step.pc.remoteDescription?.sdp
      .split(/(?=^m=)/m)
      .find((s) => s.includes(`a=mid:${sdpMid}\r`));
    if (!candidate || !section) return;
    const line = `a=${candidate.replace(/^a=/, "")}`;
    const count = section.split(/\r?\n/).filter((l) => l === line).length;
    expect(
      count,
      `trickle: ${line} appears ${count} times`,
    ).toBeLessThanOrEqual(1);
    // remote description に入った現在の generation の候補は、稼働中の checklist にも届く。
    const [, , , , host, port] = candidate.replace(/^a=/, "").split(" ");
    const ufrag =
      candidate.match(/ ufrag (\S+)/)?.[1] ??
      section.match(/^a=ice-ufrag:(\S+)/m)?.[1];
    const owner =
      step.pc.getTransceivers().find((t) => t.mid === sdpMid)?.dtlsTransport ??
      (step.pc.sctpTransport?.mid === sdpMid
        ? step.pc.sctpTransport!.dtlsTransport
        : undefined);
    const connection = owner?.iceTransport.connection;
    // end-of-candidates の後の候補は SDP にも checklist にも入らない (count 0)。
    if (connection && count === 1 && ufrag === connection.remoteUsername) {
      expect(
        connection.remoteCandidates.some(
          (c) => c.host === host && c.port === Number(port),
        ),
        `trickle: ${host}:${port} did not reach the live checklist`,
      ).toBe(true);
    }
  }

  /** commit + channels, checked while both peers have the same current session. */
  private commit(label: string) {
    const [a, b] = [...this.events.keys()];
    if (
      [a, b].some((pc) => pc.signalingState !== "stable") ||
      !this.c.sameSession(a, b)
    ) {
      return;
    }
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      for (const t of x.getTransceivers()) {
        const r = remoteOf(y, t);
        if (!r || !t.currentDirection || t.stopped || r.stopped) continue;
        if (t.currentDirection === "stopped" || !r.currentDirection) continue;
        // 両側の currentDirection は互いに鏡像になる。
        expect(r.currentDirection, `${label}: direction of ${t.mid}`).toBe(
          MIRROR[t.currentDirection],
        );
        const codec = t.sender.codec;
        if (!codec || !["sendrecv", "sendonly"].includes(t.currentDirection)) {
          continue;
        }
        // 送信 codec は相手の受信表にある。
        const received = Object.values(
          r.receiver.snapshotReceiveTables().codecs,
        ).map((c) => c.mimeType.toLowerCase());
        expect(received, `${label}: send codec of ${t.mid}`).toContain(
          codec.mimeType.toLowerCase(),
        );
      }
    }
    for (const [x, y] of this.committed) {
      // 確定した session の DataChannel は開いたまま。
      expect([x.readyState, y.readyState], `${label}: channel ${x.id}`).toEqual(
        ["open", "open"],
      );
    }
    for (const channel of registeredDataChannels(a)) {
      const remote = registeredDataChannels(b).find((c) => c.id === channel.id);
      if (channel.readyState === "open" && remote?.readyState === "open") {
        if (![...this.committed].some(([x]) => x === channel)) {
          this.committed.add([channel, remote]);
        }
      }
    }
  }
}

const isIceConnected = (state: string) =>
  state === "connected" || state === "completed";

/**
 * The answer the session of `pc` follows: the committed one, or the pranswer of
 * a first negotiation (the transports a renegotiation pranswer adds wait for
 * the final answer).
 */
const answerInForce = (pc: RTCPeerConnection) =>
  [
    pc.currentRemoteDescription,
    pc.currentLocalDescription,
    pc.pendingRemoteDescription,
    pc.pendingLocalDescription,
  ].find((d) => d && d.type !== "offer");

/** The transports of the m-lines the answer in force accepted. */
function answeredTransports(pc: RTCPeerConnection) {
  const answer = answerInForce(pc);
  const transports = transportsByMid(pc);
  const accepted = new Set<RTCDtlsTransport>();
  for (const [mid, section] of sectionsByMid(answer?.sdp ?? "")) {
    const transport = mid == undefined ? undefined : transports.get(mid);
    if (transport && !/^m=\S+ 0 /.test(section)) accepted.add(transport);
  }
  return [...accepted];
}

/** The negotiated transports without a selected pair while `pc` reports connected / completed. */
function connectedWithoutPair(pc: RTCPeerConnection) {
  if (!isIceConnected(pc.iceConnectionState)) return [];
  return answeredTransports(pc)
    .map((transport) => transport.iceTransport)
    .filter((ice) => ice.state !== "closed" && !ice.connection.nominated)
    .map((ice) => `${ice.id} (${ice.state})`);
}

const remoteOf = (pc: RTCPeerConnection, t: RTCRtpTransceiver) =>
  t.mid == undefined
    ? undefined
    : pc.getTransceivers().find((r) => r.mid === t.mid);

/**
 * `now` replaced `selected` as ICE does by itself: both are pairs of the
 * current checklist (no restart or reset dropped `selected`), and `now`
 * carries a larger nomination (sent while controlling, received while
 * controlled), or the same one and a higher priority. A controlled agent
 * also moves between nominated pairs of the same nomination to the one the
 * peer sends data on (as libwebrtc), whatever their priority.
 */
function iceReplaced(
  connection: IceConnection,
  selected: CandidatePair,
  now: CandidatePair | undefined,
) {
  if (
    !now ||
    !connection.checkList.includes(selected) ||
    !connection.checkList.includes(now)
  ) {
    return false;
  }
  const nomination = (pair: CandidatePair) =>
    connection.iceControlling ? pair.nomination : pair.remoteNomination;
  if (nomination(now) !== nomination(selected)) {
    return nomination(now) > nomination(selected);
  }
  if (!connection.iceControlling && now.nominated) return true;
  return (
    compareCandidatePairPriority(
      now.localCandidate,
      now.remoteCandidate,
      selected.localCandidate,
      selected.remoteCandidate,
      connection.iceControlling,
    ) > 0
  );
}
