import { describe, expect, test } from "vitest";

import { MediaStreamTrack, RTCPeerConnection } from "../../src";
import {
  createConnectedPair,
  dtlsTransportsOf,
  fingerprintOf,
  handoverConfig,
  remoteCertificateFingerprints,
} from "./927.helpers";

// https://github.com/shinyoshiaki/werift-webrtc/issues/927
describe("issue 927: DTLS association state", () => {
  test("getRemoteCertificates is empty until the transport is connected", async () => {
    // Arrange: まだ相手の description を受け取っていない PeerConnection
    const pc = new RTCPeerConnection(handoverConfig());
    pc.addTransceiver(new MediaStreamTrack({ kind: "audio" }), {
      direction: "sendrecv",
    });
    await pc.setLocalDescription(await pc.createOffer());
    const [transport] = dtlsTransportsOf(pc);

    // Act: connected になる前に取得する
    const certificates = transport.getRemoteCertificates();

    // Assert: 相手の証明書はまだ無いので空配列
    expect(transport.state).toBe("new");
    expect(certificates).toEqual([]);
    await pc.close();
  });

  test("getRemoteCertificates returns the peer's end-entity certificate as one new copy per call", async () => {
    // Arrange: connected な 2 peer
    const pair = await createConnectedPair();
    const [transport] = dtlsTransportsOf(pair.a);

    // Act: 続けて 2 回取得し、1 回目の内容を書き換える
    const first = transport.getRemoteCertificates();
    const second = transport.getRemoteCertificates();
    new Uint8Array(first[0]).fill(0);

    // Assert: 1 件 (相手の end-entity 証明書、SDP の fingerprint と一致) で、
    // 呼び出しごとに別の ArrayBuffer なので書き換えが次の呼び出しに影響しない
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
    expect(remoteCertificateFingerprints(transport)).toEqual([
      fingerprintOf(pair.old.localDescription!.sdp),
    ]);
    await pair.close();
  });
});
