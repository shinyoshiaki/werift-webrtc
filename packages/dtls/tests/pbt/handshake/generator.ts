import type { SeededRandom } from "../../../../pbt/src";
import type { PairedTransport } from "../../utils";

/** Impairment of one direction while it is active. */
export type PathImpairment = {
  /** Indexes (in send order) of datagrams dropped on their first send. */
  dropAt: number[];
  loss: number;
  duplicate: number;
  /** Each copy is delivered after a random delay in `[0, reorderMs)`. */
  reorderMs: number;
  delayMs: number;
};

export type HandshakeScenario = {
  certificate: "rsa" | "ec";
  extendedMasterSecret: boolean;
  certificateRequest: boolean;
  dualStackClient: boolean;
  clientToServer: PathImpairment;
  serverToClient: PathImpairment;
};

const drawPath = (random: SeededRandom): PathImpairment => ({
  dropAt: [...Array(random.int(0, 3))].map(() => random.int(0, 8)),
  loss: random.chance(0.75) ? random.between(0, 0.15) : 0,
  duplicate: random.chance(0.5) ? random.between(0, 0.15) : 0,
  reorderMs: random.chance(0.5) ? random.int(1, 30) : 0,
  delayMs: random.chance(0.3) ? random.int(1, 300) : 0,
});

export const drawHandshakeScenario = (
  random: SeededRandom,
): HandshakeScenario => {
  const clientToServer = drawPath(random);
  const serverToClient = drawPath(random);
  // 一部だけ失われる複数 datagram のフライト: server の Flight4 の最初の
  // datagram（HelloVerifyRequest の次）を初回だけ落とし、残りは届ける
  if (random.chance(0.35)) {
    serverToClient.dropAt = [1];
    serverToClient.loss = 0;
  }
  return {
    clientToServer,
    serverToClient,
    certificate: random.pick(["rsa", "ec"] as const),
    extendedMasterSecret: random.chance(0.7),
    certificateRequest: random.chance(0.7),
    dualStackClient: random.chance(0.25),
  };
};

/**
 * Impair what `transport` sends until `activeUntil()` is false; afterwards
 * every datagram is delivered once, in order.
 */
export const impairPath = (
  transport: PairedTransport,
  path: PathImpairment,
  random: SeededRandom,
  activeUntil: () => boolean,
) => {
  const counts = { lost: 0, duplicated: 0, reordered: 0 };
  let index = 0;
  transport.send = async (data: Buffer) => {
    transport.sent.push(data);
    const sentIndex = index++;
    const peer = transport.peer;
    if (!peer || transport.closed || peer.closed) return;
    const deliver = (delay: number) =>
      setTimeout(() => {
        if (!peer.closed) peer.onData(data, transport.address);
      }, delay);
    if (!activeUntil()) {
      deliver(path.delayMs);
      return;
    }
    if (path.dropAt.includes(sentIndex) || random.chance(path.loss)) {
      counts.lost++;
      return;
    }
    const copies = random.chance(path.duplicate) ? 2 : 1;
    if (copies === 2) counts.duplicated++;
    for (let i = 0; i < copies; i++) {
      const jitter = path.reorderMs > 0 ? random.int(0, path.reorderMs) : 0;
      if (jitter > 0) counts.reordered++;
      deliver(path.delayMs + jitter);
    }
  };
  return counts;
};
