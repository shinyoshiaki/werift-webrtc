/**
 * Issue #985 (未対応 media kind の m-line の拒否) テストの Arrange 用ユーティリティ。
 * remote SDP の組み立てと接続の補助は 705.helpers.ts を使う。
 */
import type {
  RTCIceTransport,
  RTCPeerConnection,
  RTCSessionDescriptionInit,
} from "../../src";
import {
  buildRemoteSdp,
  createPeer,
  createTrack,
  exchangeIceCandidates,
  type RemoteSection,
} from "./705.helpers";

export const audio: RemoteSection = { kind: "audio", mid: "0" };
export const video: RemoteSection = { kind: "video", mid: "v", codec: "VP8" };
export const unknown: RemoteSection = { kind: "unicorns", mid: "x" };

/** `sections` 全体を 1 つの BUNDLE group に入れた remote SDP */
export function bundled(
  sections: RemoteSection[],
  setup?: "actpass" | "active" | "passive",
) {
  return buildRemoteSdp({
    sections,
    bundle: sections.map(({ mid }) => mid),
    setup,
  });
}

/** 指定 kind の m-line の kind (と proto) を書き換える */
export function renameKind(
  sdp: string,
  from: string,
  to: string,
  proto?: string,
) {
  return sdp.replace(
    new RegExp(`^m=${from} (\\d+) (\\S+)`, "gm"),
    (_, port: string, original: string) =>
      `m=${to} ${port} ${proto ?? original}`,
  );
}

/** 有効な host 候補。番号ごとに port が違う */
export const hostCandidate = (index: number) =>
  `${index} 1 udp 2130706431 127.0.0.1 ${40000 + index} typ host`;

export const remotePorts = (transport: RTCIceTransport) =>
  transport
    .getRemoteCandidates()
    .map(({ port }) => port)
    .sort();

/** transport に属する状態のうち、再交渉で変わってはいけないもの */
export const transportState = (pc: RTCPeerConnection) => ({
  transports: pc.iceTransports.map(({ id }) => id),
  ufrags: pc.iceTransports.map(
    ({ localParameters }) => localParameters.usernameFragment,
  ),
  connectionState: pc.connectionState,
});

/** 拒否された description が何も変えないことの比較対象 */
export const negotiationState = (pc: RTCPeerConnection) => ({
  signalingState: pc.signalingState,
  local: pc.localDescription?.sdp,
  remote: pc.remoteDescription?.sdp,
  transceivers: pc.getTransceivers().map(({ mid, stopped }) => [mid, stopped]),
  ...transportState(pc),
});

/** setRemoteDescription / setLocalDescription の例外名。成功なら undefined */
export const errorNameOf = (operation: Promise<unknown>) =>
  operation.then(
    () => undefined,
    (error: Error) => error.name,
  );

/**
 * offerer は video を提案し、answerer には同じ m-line が未対応 kind に見える経路。
 * wire 上で `video` と `unicorns` を相互に書き換える (WPT の asymmetric シナリオ)。
 */
export async function negotiateRenamed(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  toAnswerer: [from: string, to: string] = ["video", "unicorns"],
) {
  const relay = (
    description: RTCSessionDescriptionInit,
    [from, to]: string[],
  ) => ({
    type: description.type,
    sdp: renameKind(description.sdp!, from, to),
  });
  await offerer.setLocalDescription(await offerer.createOffer());
  const offer = offerer.localDescription!.sdp;
  await answerer.setRemoteDescription(
    relay(offerer.localDescription!, toAnswerer),
  );
  await answerer.setLocalDescription(await answerer.createAnswer());
  const answer = answerer.localDescription!.sdp;
  await offerer.setRemoteDescription(
    relay(answerer.localDescription!, [toAnswerer[1], toAnswerer[0]]),
  );
  return { offer, answer };
}

/** video を `position` に置いて提案する offerer と、それを未対応 kind として受ける answerer */
export function createRenamedPair({
  bundlePolicy,
  position,
}: {
  bundlePolicy?: "max-bundle" | "disable";
  position: "first" | "second";
}) {
  const offerer = createPeer({ bundlePolicy });
  const answerer = createPeer({ bundlePolicy });
  exchangeIceCandidates(offerer, answerer);
  if (position === "first") offerer.addTransceiver("video");
  const track = createTrack("audio");
  offerer.addTransceiver(track);
  if (position === "second") offerer.addTransceiver("video");
  const channel = offerer.createDataChannel("dc");
  return { offerer, answerer, track, channel };
}
