import type { seededRandom } from "../../../../pbt/src";

type Rng = ReturnType<typeof seededRandom>;

/** The four message forms of RFC 8831 (text, binary and their empty forms). */
export const PAYLOAD_KINDS = [
  "text",
  "binary",
  "empty string",
  "empty Buffer",
] as const;
export type PayloadKind = (typeof PAYLOAD_KINDS)[number];

/** The message of `kind` with index `i`, and its byte count in `bytesReceived`. */
export function payload(kind: PayloadKind, i: number) {
  switch (kind) {
    case "text":
      return { value: `t${i}` as string | Buffer, bytes: `t${i}`.length };
    case "binary":
      return { value: Buffer.from([i, 1, 2]), bytes: 3 };
    case "empty string":
      return { value: "", bytes: 0 };
    case "empty Buffer":
      return { value: Buffer.alloc(0), bytes: 0 };
  }
}

/** A received message in a comparable form. */
export const normalize = (data: unknown) =>
  typeof data === "string"
    ? `s:${data}`
    : `b:${Buffer.from(data as Buffer).toString("hex")}`;

export interface ChannelOptions {
  ordered?: boolean;
  maxRetransmits?: number;
  maxPacketLifeTime?: number;
}

/** One step of the handshake property (E1). */
export type HandshakeAction =
  /** The peer sends a message (it may overtake the held ACK). */
  | { kind: "peer"; payload: PayloadKind }
  /** werift sends a message on its channel. */
  | { kind: "local" }
  /** The held DATA_CHANNEL_ACK is delivered. */
  | { kind: "ack" }
  /** A message werift must ignore arrives. */
  | { kind: "invalid"; target: "unknown stream" | "unknown PPID" };

export interface HandshakeScript {
  options: ChannelOptions;
  actions: HandshakeAction[];
}

export function drawHandshakeScript(rng: Rng, steps: number): HandshakeScript {
  const ordered = rng.pick([false, false, true]);
  const options: ChannelOptions = rng.pick([
    () => ({ ordered }),
    () => ({ ordered, maxRetransmits: rng.int(0, 4) }),
    () => ({ ordered, maxPacketLifeTime: rng.int(100, 2000) }),
  ])();
  const actions: HandshakeAction[] = [];
  for (let i = 0; i < steps; i++) {
    actions.push(
      rng.pick<() => HandshakeAction>([
        () => ({ kind: "peer", payload: rng.pick(PAYLOAD_KINDS) }),
        () => ({ kind: "peer", payload: rng.pick(PAYLOAD_KINDS) }),
        () => ({ kind: "local" }),
        () => ({ kind: "local" }),
        () => ({ kind: "ack" }),
        () => ({
          kind: "invalid",
          target: rng.pick(["unknown stream", "unknown PPID"] as const),
        }),
      ])(),
    );
  }
  return { options, actions };
}

export const OPEN_LISTENERS = [
  "onopen",
  'addEventListener("open")',
  "stateChange",
] as const;
export const CLOSERS = [
  "none",
  "channel.close()",
  "pc.close()",
  "resetAssociation()",
] as const;

/** The re-entrance property (E2): what an open listener does, and how the messages arrive. */
export interface ReentranceScript {
  listener: (typeof OPEN_LISTENERS)[number];
  closer: (typeof CLOSERS)[number];
  /** "raw": the SCTP receive callback directly; "send": the peer's send(). */
  inject: "raw" | "send";
  payloads: PayloadKind[];
}

export function drawReentranceScript(rng: Rng): ReentranceScript {
  return {
    listener: rng.pick(OPEN_LISTENERS),
    closer: rng.pick(CLOSERS),
    inject: rng.pick(["raw", "send"] as const),
    payloads: [...Array(rng.int(1, 4))].map(() => rng.pick(PAYLOAD_KINDS)),
  };
}

export const OPERATIONS = [
  "keep: local rollback in the listener",
  "keep: remote rollback in the listener",
  "keep: local rollback already in progress",
  "keep: remote rollback already in progress",
  "keep: rollback rejected behind a final answer",
  "discard: setLocalDescription rollback",
  "discard: setRemoteDescription rollback",
  "discard: new local offer over the remote pranswer",
] as const;
export type Operation = (typeof OPERATIONS)[number];

/** The description operation property (E3). */
export interface OperationScript {
  operation: Operation;
  ordered: boolean;
  payloads: PayloadKind[];
}

export function drawOperationScript(rng: Rng): OperationScript {
  return {
    operation: rng.pick(OPERATIONS),
    ordered: rng.chance(0.5),
    payloads: [...Array(rng.int(1, 4))].map(() => rng.pick(PAYLOAD_KINDS)),
  };
}
