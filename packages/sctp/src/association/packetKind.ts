// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * What an outgoing packet is for ({@link SctpAssociation.polledPacketKind}).
 * Only `transmission` packets wait for each other: the next one is built after
 * {@link SctpAssociation.packetSent}. The others go out whenever they are ready.
 * @internal
 */
export const SctpPacketKind = {
  transmission: 0,
  init: 1,
  initAck: 2,
  cookieEcho: 3,
  timer1: 4,
  timer2: 5,
  sack: 6,
  heartbeat: 7,
  heartbeatAck: 8,
  shutdownAck: 9,
  error: 10,
  reconfig: 11,
  abort: 12,
} as const;

export function sendFailureText(kind: number): string {
  switch (kind) {
    case SctpPacketKind.init:
      return "send init failed; T1 retransmits";
    case SctpPacketKind.initAck:
      return "send initAck failed";
    case SctpPacketKind.cookieEcho:
      return "send echo failed; T1 retransmits";
    case SctpPacketKind.timer1:
      return "send timer1 chunk failed";
    case SctpPacketKind.timer2:
      return "send timer2Chunk failed";
    case SctpPacketKind.sack:
      return "send sack failed";
    case SctpPacketKind.heartbeat:
      return "send heartbeat failed";
    case SctpPacketKind.heartbeatAck:
      return "send heartbeat ack failed";
    case SctpPacketKind.shutdownAck:
      return "send shutdown ack failed";
    case SctpPacketKind.error:
      return "send errorChunk failed";
    case SctpPacketKind.reconfig:
      return "send reconfig failed";
    case SctpPacketKind.abort:
      return "send abort failed";
    default:
      return "send packet failed";
  }
}
