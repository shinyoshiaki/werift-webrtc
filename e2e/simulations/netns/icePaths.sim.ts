/**
 * ICE with a fixed port range (`icePortRange`) across NATs and hosts with
 * several routes (#940): werift in namespace `a`, the peer in `b`, a
 * DataChannel round trip as the result. Not part of CI.
 *
 * Run: `cd e2e && npm run test:sim:netns:ice` (Docker, privileged container).
 * Settings, to compare revisions and policies:
 * - ICE_PATHS_WERIFT: entry file of the werift under test (default: this repo)
 * - ICE_PATHS_POLICY: `iceWildcardStunSocket` of the werift under test
 * - ICE_PATHS_NO_RANGE: set to run without `icePortRange`
 * - ICE_PATHS_PEERS: comma separated peers (default `werift,chromium`)
 * - ICE_PATHS_PEER_COMMAND: JSON array, the command of the peer `custom`
 * - ICE_PATHS_ONLY: run only the scenarios whose name contains it
 * - ICE_PATHS_REPEAT: attempts per scenario (default 1)
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  createNetwork,
  type Network,
  type Peer,
  type PeerPlace,
  peerScript,
  startPeer,
  startStunServer,
  startTurnServer,
  TURN_SERVER,
} from "./icePathsNet";

const repoWerift = fileURLToPath(
  new URL("../../../packages/webrtc/src/index.ts", import.meta.url),
);
const env = process.env;
const underTest = env.ICE_PATHS_WERIFT ?? repoWerift;
const repeat = Number(env.ICE_PATHS_REPEAT ?? 1);
const peers = (env.ICE_PATHS_PEERS ?? "werift,chromium").split(",");

const noRange = !!env.ICE_PATHS_NO_RANGE;
/** The wildcard STUN socket is gathered from the start ("auto" without a range, too). */
const always =
  env.ICE_PATHS_POLICY === "always" ||
  (noRange && env.ICE_PATHS_POLICY !== "fallback");

type Scenario = {
  name: string;
  /** Name of the second NIC of `a`. `veth*` is not gathered by werift. */
  second?: string;
  peer?: PeerPlace;
  /** Changes the routes before the connection. */
  arrange?: (network: Network) => void;
  /** Changes the routes of the connected peers, which then restart ICE. */
  move?: (network: Network) => void;
  /** The second NIC goes out through another NAT than eth0. */
  secondNat?: boolean;
  /** `a` also uses the TURN server, reached through eth0. */
  turn?: boolean;
  /** The first attempt is expected to fail; the result is that of an ICE restart. */
  restartAfterFailure?: boolean;
  /** The peer offers, so `a` knows its candidates before gathering. */
  peerOffers?: boolean;
  transports?: number;
  range?: [number, number];
  connects: boolean;
};
const viaSecond = (network: Network) => {
  network.routeDefault("second");
  network.cutEth0();
};
const splitRoute = (network: Network) => network.routePeerThroughSecond();

const scenarios: Scenario[] = [
  { name: "NAT, one NIC", connects: true },
  {
    name: "3 transports in 3 ports",
    second: "eth1",
    transports: 3,
    range: [50000, 50002],
    connects: true,
  },
  {
    // The configuration of #940.
    name: "3 transports in 6 ports",
    second: "eth1",
    transports: 3,
    range: [50000, 50005],
    connects: true,
  },
  {
    name: "the only way out is an excluded NIC",
    second: "vethx",
    arrange: viaSecond,
    connects: true,
  },
  {
    name: "ICE restart after moving to an excluded NIC",
    second: "vethx",
    move: viaSecond,
    connects: true,
  },
  ...[false, true].map(
    (peerOffers): Scenario => ({
      // One host socket and one wildcard socket per transport: no port is
      // left over.
      name: `split route with 3 transports in 6 ports, ${peerOffers ? "answering" : "offering"}`,
      second: "vethx",
      peer: "internet",
      arrange: splitRoute,
      transports: 3,
      range: [50000, 50005],
      peerOffers,
      connects: true,
    }),
  ),
  // The late socket is kept and advertised by the restart.
  ...(always
    ? []
    : [
        {
          name: "split route, ICE restart after the failure: peer behind a port-restricted NAT",
          second: "vethx",
          arrange: splitRoute,
          restartAfterFailure: true,
          connects: true,
        },
      ]),
  ...[false, true].flatMap((peerOffers): Scenario[] => {
    const role = peerOffers ? "answering" : "offering";
    return [
      {
        name: `split route, ${role}: peer on the LAN of an excluded NIC`,
        second: "vethx",
        peer: "second-lan",
        peerOffers,
        connects: true,
      },
      {
        name: `split route, ${role}: peer on the internet without a NAT`,
        second: "vethx",
        peer: "internet",
        arrange: splitRoute,
        peerOffers,
        connects: true,
      },
      {
        // Offering, the socket opened for the peer is not advertised, so
        // the peer's NAT drops its checks: needs "always" or an ICE restart.
        name: `split route, ${role}: peer behind a port-restricted NAT`,
        second: "vethx",
        arrange: splitRoute,
        peerOffers,
        connects: peerOffers || always,
      },
      {
        // The server-reflexive address is that of the NAT towards the STUN
        // server, not the one the peer sees: no policy helps.
        name: `separate NATs, ${role}: peer behind a port-restricted NAT`,
        second: "vethx",
        secondNat: true,
        arrange: splitRoute,
        peerOffers,
        connects: false,
      },
      {
        name: `separate NATs with TURN, ${role}: peer behind a port-restricted NAT`,
        second: "vethx",
        secondNat: true,
        turn: true,
        arrange: splitRoute,
        peerOffers,
        connects: true,
      },
    ];
  }),
];

/** One connection attempt; resolves whether data passed (after `move`, if any). */
async function attempt(scenario: Scenario, peerKind: string) {
  const { transports = 1, range = [50000, 50011] } = scenario;
  const network = createNetwork(scenario);
  // One per attempt: the ports of `a` repeat, and a server refuses a new
  // allocation while it keeps that of an earlier process on the same port.
  const turn = scenario.turn ? await startTurnServer() : undefined;
  let a: Peer | undefined;
  let b: Peer | undefined;
  try {
    scenario.arrange?.(network);
    const config = {
      transports,
      ...(noRange ? {} : { icePortRange: range }),
      ...(scenario.turn ? { turn: TURN_SERVER } : {}),
      ...(env.ICE_PATHS_POLICY
        ? { iceWildcardStunSocket: env.ICE_PATHS_POLICY }
        : {}),
    };
    const early: object[] = [];
    let accepted = false;
    const toPeer = (cand: object) => {
      if (accepted) b!.send({ cmd: "cand", cand });
      else early.push({ cmd: "cand", cand });
    };
    a = startPeer(
      "a",
      [
        ...peerScript("./icePathsPeer.ts"),
        "werift",
        underTest,
        JSON.stringify(config),
      ],
      toPeer,
    );
    const command =
      peerKind === "custom"
        ? (JSON.parse(env.ICE_PATHS_PEER_COMMAND!) as string[])
        : peerKind === "chromium"
          ? [...peerScript("./icePathsPeer.ts"), "chromium"]
          : [
              ...peerScript("./icePathsPeer.ts"),
              "werift",
              repoWerift,
              JSON.stringify({ transports }),
            ];
    b = startPeer("b", command, (cand) => a!.send({ cmd: "cand", cand }));
    await Promise.all([a.ready, b.ready]);

    const connect = async (offerer: Peer, answerer: Peer, restart = false) => {
      const offer = await offerer.request({ cmd: "offer", restart });
      const answer = await answerer.request({ cmd: "answer", sdp: offer.sdp });
      accepted = true;
      for (const message of early.splice(0)) b!.send(message);
      await offerer.request({ cmd: "accept", sdp: answer.sdp });
    };
    if (scenario.peerOffers) await connect(b, a);
    else await connect(a, b);
    let result = await a.request({ cmd: "ping", timeoutMs: 8_000 });
    if (scenario.restartAfterFailure) {
      assert.ok(!result.ok, "connected without an ICE restart");
      await connect(a, b, true);
      result = await a.request({ cmd: "ping", timeoutMs: 10_000 });
    }
    if (scenario.move) {
      assert.ok(result.ok, "the connection before the move failed");
      scenario.move(network);
      await connect(a, b, true);
      // Data of the old path is no longer possible: it was cut.
      result = await a.request({ cmd: "ping", timeoutMs: 10_000 });
    }
    return !!result.ok;
  } finally {
    await Promise.all([a?.stop(), b?.stop()]);
    await turn?.close();
    network.remove();
    await setTimeout(50);
  }
}

describe("e2e/simulations/netns: 固定ポート範囲の ICE 接続", () => {
  let stun: Awaited<ReturnType<typeof startStunServer>>;
  before(async () => {
    stun = await startStunServer();
  });
  after(() => stun.close());

  for (const scenario of scenarios) {
    if (!scenario.name.includes(env.ICE_PATHS_ONLY ?? "")) continue;
    for (const peer of peers) {
      test(`${scenario.name} (${peer}): connects = ${scenario.connects}`, async () => {
        // Arrange / Act: 専用の network namespace で接続し、データを往復させる。
        let connected = 0;
        for (let i = 0; i < repeat; i++) {
          if (await attempt(scenario, peer)) connected++;
        }
        console.log(
          `[ice-paths] ${scenario.name} | ${peer} | ${connected}/${repeat}`,
        );

        // Assert: 期待どおりに接続する (またはしない)。
        assert.equal(connected, scenario.connects ? repeat : 0);
      });
    }
  }
});
