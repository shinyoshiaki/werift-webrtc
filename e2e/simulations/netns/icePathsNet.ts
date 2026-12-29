/**
 * Shared Arrange utilities of `icePaths.sim.ts`: the network of one scenario
 * (namespaces `a`, `b` and their NATs) and the peer processes in it. Runs
 * only inside the container started by `run-netns-sim.js`.
 *
 *   a --eth0 (10.0.1.2)---- NAT na --\
 *   a --<second NIC> (10.0.2.2) -/    +-- internet 203.0.113.0/24 -- STUN .1
 *   b --------------------- NAT nb --/
 *
 * With `secondNat`, the second NIC goes out through its own NAT nc
 * (203.0.113.11) as a VPN does, in place of na.
 *
 * The NATs are port-restricted (only replies come in) and drop packets whose
 * source is not of the LAN they arrive from, as an ISP or VPN gateway does.
 */
import { type ChildProcess, execSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { NodeTurnServer } from "../../../packages/ice-server/src";

export const STUN_URL = "stun:203.0.113.1:3478";
export const TURN_SERVER = {
  urls: "turn:203.0.113.1:3479",
  username: "user",
  credential: "password",
};

const sh = (command: string) =>
  execSync(command, { stdio: ["ignore", "pipe", "inherit"] }).toString();
const inNs = (ns: string, command: string) =>
  sh(`ip netns exec ${ns} ${command}`);

/** Where `b` is: behind a NAT, on the internet, or on the second LAN of `a`. */
export type PeerPlace = "nat" | "internet" | "second-lan";

export type Network = {
  /** Default route of `a` through one of its NICs. */
  routeDefault: (nic: "eth0" | "second") => void;
  /** Route of `a` to `b` through its second NIC only. */
  routePeerThroughSecond: () => void;
  /** Packets of eth0 no longer leave the NAT. */
  cutEth0: () => void;
  remove: () => void;
};

export function createNetwork({
  second,
  peer = "nat",
  secondNat = false,
}: {
  second?: string;
  peer?: PeerPlace;
  secondNat?: boolean;
}): Network {
  const namespaces = ["a", "b", "na", "nb", "nc"];
  sh("ip link add br0 type bridge");
  sh("ip addr add 203.0.113.1/24 dev br0");
  sh("ip link set br0 up");
  for (const ns of namespaces) {
    sh(`ip netns add ${ns}`);
    inNs(ns, "ip link set lo up");
  }
  const connectInternet = (ns: string, address: string) => {
    sh(`ip link add w-${ns} type veth peer name wan netns ${ns}`);
    sh(`ip link set w-${ns} master br0 up`);
    inNs(ns, `ip addr add ${address}/24 dev wan`);
    inNs(ns, "ip link set wan up");
  };
  const nat = (ns: string, address: string) => {
    connectInternet(ns, address);
    inNs(ns, "sysctl -qw net.ipv4.ip_forward=1");
    inNs(ns, "iptables -t nat -A POSTROUTING -o wan -j MASQUERADE");
    inNs(
      ns,
      "iptables -A FORWARD -i wan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    );
    inNs(ns, "iptables -A FORWARD -i wan -j DROP");
    // Dropped before conntrack confirms it: a check that comes too early
    // must not take the port of the mapping.
    inNs(ns, "iptables -A INPUT -i wan -j DROP");
  };
  const lan = (router: string, host: string, nic: string, net: number) => {
    sh(
      `ip -n ${router} link add lan${net} type veth peer name ${nic} netns ${host}`,
    );
    inNs(router, `ip addr add 10.0.${net}.1/24 dev lan${net}`);
    inNs(router, `ip link set lan${net} up`);
    inNs(host, `ip addr add 10.0.${net}.2/24 dev ${nic}`);
    inNs(host, `ip link set ${nic} up`);
    inNs(
      router,
      `iptables -A FORWARD -i lan${net} ! -s 10.0.${net}.0/24 -j DROP`,
    );
  };

  nat("na", "203.0.113.10");
  lan("na", "a", "eth0", 1);
  if (peer === "second-lan") {
    // Connected directly, without a router: only this link reaches b.
    sh(`ip -n a link add ${second} type veth peer name eth0 netns b`);
    inNs("a", `ip addr add 10.0.2.2/24 dev ${second}`);
    inNs("a", `ip link set ${second} up`);
    inNs("b", "ip addr add 10.0.2.3/24 dev eth0");
    inNs("b", "ip link set eth0 up");
    // Chromium without a media permission gathers only the address of the
    // default route. Nobody has this gateway address: through `a`, b would
    // also reach the eth0 address of `a`.
    inNs("b", "ip route add default via 10.0.2.99");
  } else {
    if (secondNat) nat("nc", "203.0.113.11");
    if (second) lan(secondNat ? "nc" : "na", "a", second, 2);
    if (peer === "internet") {
      connectInternet("b", "203.0.113.20");
    } else {
      nat("nb", "203.0.113.20");
      lan("nb", "b", "eth0", 9);
      inNs("b", "ip route add default via 10.0.9.1");
    }
  }
  const routeDefault = (nic: "eth0" | "second") =>
    void inNs(
      "a",
      nic === "eth0"
        ? "ip route replace default via 10.0.1.1 dev eth0"
        : `ip route replace default via 10.0.2.1 dev ${second}`,
    );
  routeDefault("eth0");
  return {
    routeDefault,
    routePeerThroughSecond: () =>
      void inNs("a", "ip route add 203.0.113.20/32 via 10.0.2.1"),
    cutEth0: () => void inNs("na", "iptables -I FORWARD -i lan1 -j DROP"),
    remove: () => {
      for (const ns of namespaces) sh(`ip netns del ${ns}`);
      sh("ip link del br0");
    },
  };
}

/** A STUN server answering Binding Requests with XOR-MAPPED-ADDRESS (IPv4). */
export async function startStunServer() {
  const socket = dgram.createSocket("udp4");
  const cookie = [0x21, 0x12, 0xa4, 0x42];
  socket.on("message", (request, from) => {
    if (request.length < 20 || request.readUInt16BE(0) !== 0x0001) return;
    const response = Buffer.alloc(32);
    request.copy(response, 0, 0, 20);
    response.writeUInt16BE(0x0101, 0);
    response.writeUInt16BE(12, 2);
    response.writeUInt16BE(0x0020, 20);
    response.writeUInt16BE(8, 22);
    response[25] = 0x01;
    response.writeUInt16BE(from.port ^ 0x2112, 26);
    from.address.split(".").forEach((octet, i) => {
      response[28 + i] = Number(octet) ^ cookie[i]!;
    });
    socket.send(response, from.port, from.address);
  });
  await new Promise<void>((resolve) =>
    socket.bind(3478, "0.0.0.0", () => resolve()),
  );
  return { close: () => socket.close() };
}

/** A TURN server (`TURN_SERVER`) relaying from the same address. */
export async function startTurnServer() {
  const { username, credential } = TURN_SERVER;
  const server = new NodeTurnServer({
    port: 3479,
    relayAddress: "203.0.113.1",
    tcp: false,
    credentials: { [username]: credential },
  });
  await server.listen();
  return server;
}

export type PeerCandidate = {
  candidate: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
};
export type PeerAnswer = {
  sdp?: string;
  ok?: boolean;
  states?: string[];
};

/** A peer process (`icePathsPeer.ts`) in namespace `ns`, driven by JSON lines. */
export function startPeer(
  ns: string,
  args: string[],
  onCandidate: (candidate: PeerCandidate) => void,
) {
  const child: ChildProcess = spawn(
    "ip",
    ["netns", "exec", ns, ...args, STUN_URL],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines: PeerAnswer[] = [];
  const waiting: ((answer: PeerAnswer) => void)[] = [];
  createInterface({ input: child.stdout! }).on("line", (line) => {
    if (!line.startsWith("{")) return;
    const message = JSON.parse(line);
    if (message.cand) return onCandidate(message.cand);
    const next = waiting.shift();
    if (next) next(message);
    else lines.push(message);
  });
  const next = () =>
    new Promise<PeerAnswer>((resolve, reject) => {
      const line = lines.shift();
      if (line) return resolve(line);
      const timer = setTimeout(
        () => reject(new Error(`no answer from ${ns}`)),
        25_000,
      );
      waiting.push((answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
    });
  const send = (message: object) =>
    void child.stdin!.write(`${JSON.stringify(message)}\n`);
  return {
    ready: next(),
    send,
    request: (message: object) => {
      send(message);
      return next();
    },
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin!.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
      await exited;
      clearTimeout(timer);
    },
  };
}
export type Peer = ReturnType<typeof startPeer>;

export const peerScript = (file: string) => [
  process.execPath,
  "--disable-warning=ExperimentalWarning",
  "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  "--import",
  fileURLToPath(
    new URL("../../../tools/node-ts/register.mjs", import.meta.url),
  ),
  fileURLToPath(new URL(file, import.meta.url)),
];
