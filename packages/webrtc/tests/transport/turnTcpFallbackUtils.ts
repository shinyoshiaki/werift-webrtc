import type { Connection } from "../../../ice/src";
import {
  bothSelected,
  createTurnGate,
  type GateUdp,
} from "../../../ice/tests/ice/turnTcpFallbackUtils";
import {
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
} from "../../../ice/tests/utils";
import {
  type PeerConfig,
  type RTCDataChannel,
  RTCPeerConnection,
} from "../../src";

/** 127.0.0.2 needs no setup on Linux only. */
const PEER_ADDRESS = process.platform === "linux" ? "127.0.0.2" : "127.0.0.1";

/** A host candidate nothing answers from, ranked above every real one. */
const unreachableHost = (index: number) =>
  `candidate:dead${index} 1 udp ${2_147_483_647 - index * 256} 127.0.1.${index + 1} 9 typ host`;

/**
 * Shared Arrange: a relay-only peer whose only ICE server is one `turn:`
 * (UDP) URL, and a host-only peer on another IP address. The TURN server is
 * real; its UDP passes, is dropped or is refused as `gate.setUdp()` says,
 * while its TCP always works.
 */
export async function createRelayAndHostPeers({
  relayAnswers = false,
  config = {},
}: {
  /** The relay-only peer answers (ICE-controlled) instead of offering. */
  relayAnswers?: boolean;
  config?: Partial<PeerConfig>;
} = {}) {
  const udp: GateUdp = { mode: "silent" };
  const gate = await createTurnGate({ udp, tcp: { mode: "pass" } });
  const relay = new RTCPeerConnection({
    iceServers: [
      {
        urls: `turn:127.0.0.1:${gate.address[1]}`,
        username: TURN_TEST_USERNAME,
        credential: TURN_TEST_PASSWORD,
      },
    ],
    iceTransportPolicy: "relay",
    ...config,
  });
  const host = new RTCPeerConnection({
    iceServers: [],
    iceInterfaceAddresses: { udp4: PEER_ADDRESS },
    iceUseIpv6: false,
  });
  const [offerer, answerer] = relayAnswers ? [host, relay] : [relay, host];
  const channels = new Map<RTCPeerConnection, RTCDataChannel>();
  const sent = { relay: [] as string[], host: [] as string[] };
  const received = { relay: [] as string[], host: [] as string[] };
  const use = (pc: RTCPeerConnection, channel: RTCDataChannel) => {
    channels.set(pc, channel);
    channel.onMessage.subscribe((data) => {
      received[pc === relay ? "relay" : "host"].push(data.toString());
    });
  };
  use(offerer, offerer.createDataChannel("acceptance"));
  answerer.onDataChannel.subscribe((channel) => use(answerer, channel));

  /** Candidates of each side wait until the other has its description. */
  const forward = (from: RTCPeerConnection, to: RTCPeerConnection) => {
    const waiting: Parameters<typeof to.addIceCandidate>[0][] = [];
    let ready = false;
    from.onIceCandidate.subscribe((candidate) => {
      if (!candidate) return;
      if (ready) void to.addIceCandidate(candidate);
      else waiting.push(candidate);
    });
    return async () => {
      ready = true;
      for (const candidate of waiting) await to.addIceCandidate(candidate);
    };
  };
  const release = [forward(offerer, answerer), forward(answerer, offerer)];
  const agents = () =>
    [relay, host].map((pc) => pc.iceTransports[0].connection) as [
      Connection,
      Connection,
    ];

  /** Exchange the descriptions; resolves with the relay peer's SDP and the time it took to gather. */
  const negotiate = async ({ unreachable = 0 } = {}) => {
    let relayMs = 0;
    const describe = async (pc: RTCPeerConnection) => {
      const startedAt = Date.now();
      await pc.setLocalDescription(
        await (pc === offerer ? pc.createOffer() : pc.createAnswer()),
      );
      if (pc === relay) relayMs = Date.now() - startedAt;
      return pc.localDescription!;
    };
    /** The host peer's SDP ends its candidates, so more of them go into it. */
    const hear = async (to: RTCPeerConnection, from: RTCPeerConnection) => {
      const { type, sdp } = await describe(from);
      const dead = Array.from({ length: to === relay ? unreachable : 0 });
      const lines = dead.map((_, i) => `a=${unreachableHost(i)}\r\n`).join("");
      await to.setRemoteDescription({
        type,
        sdp: sdp.replace("a=candidate:", `${lines}a=candidate:`),
      });
    };
    await hear(answerer, offerer);
    await release[0]();
    await hear(offerer, answerer);
    await release[1]();
    if (
      relay.iceTransports[0].connection.remoteCandidates.length <= unreachable
    )
      throw new Error("the relay peer did not take the unreachable candidates");
    return { relayMs, sdp: relay.localDescription!.sdp };
  };

  return {
    gate,
    negotiate,
    received,
    sent,
    /** Send one numbered message each way (once both channels are open). */
    exchange: () => {
      for (const [pc, name] of [
        [relay, "relay"],
        [host, "host"],
      ] as const) {
        const channel = channels.get(pc);
        if (channel?.readyState !== "open") throw new Error("not open yet");
        const text = `${name}-${sent[name].length}`;
        sent[name].push(text);
        channel.send(text);
      }
    },
    /** Whether both peers use the path through the relay over `transport`. */
    bothUse: (transport: "udp" | "tcp") => {
      const [a, b] = agents();
      return bothSelected(a, b, transport);
    },
    /** From the first UDP datagram to the first TCP connection at the server. */
    tcpDelayMs: () => gate.tcpConnections[0] - gate.datagrams[0].at,
    close: async () => {
      await Promise.all([relay.close(), host.close()]);
      await gate.close();
    },
  };
}
