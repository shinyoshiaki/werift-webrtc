import { describe, expect, test } from "vitest";

import { MediaStreamTrack, RTCPeerConnection } from "../../src";
import { Event } from "../../src/imports/common";
import type { DtlsSocket } from "../../src/imports/dtls";
import { TransportReadiness } from "../../src/transport/dtls-readiness";
import { SrtpAccess } from "../../src/transport/dtls-srtp";
import {
  createConnectedPair,
  dtlsTransportsOf,
  fingerprintOf,
  handoverConfig,
  remoteCertificateFingerprints,
} from "./927.helpers";

// https://github.com/shinyoshiaki/werift-webrtc/issues/927
// The pieces RTCDtlsTransport.beginNewAssociation resets or exposes.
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

  test("a new DTLS association resets every readiness milestone and keeps the waiters registered", async () => {
    // Arrange: 3 つの milestone に達した TransportReadiness と、writeReady を待つ waiter
    const onAttemptChanged = new Event<[]>();
    const readiness = new TransportReadiness({
      onAttemptChanged,
      onStateChange: new Event(),
      isTerminated: () => false,
      lastError: () => undefined,
    });
    readiness.startHandshake(1);
    readiness.reachWriteReady();
    readiness.authenticatePeer(2);
    readiness.reachHandshakeComplete();
    expect(readiness.snapshot()).toEqual({
      writeReady: true,
      peerAuthenticated: true,
      handshakeComplete: true,
    });

    // Act: 新しい association で全て巻き戻し、待ち始める
    readiness.resetForNewAssociation();
    let released = false;
    const waiter = readiness.waitFor("writeReady").then(() => {
      released = true;
    });
    const snapshotAfterReset = readiness.snapshot();
    await Promise.resolve();
    const releasedBeforeNewMilestone = released;
    readiness.reachWriteReady();
    await waiter;

    // Assert: 3 つとも未到達 + 計測時刻も消え、待っていた waiter は新しい association の
    // milestone で解放される
    expect(snapshotAfterReset).toEqual({
      writeReady: false,
      peerAuthenticated: false,
      handshakeComplete: false,
    });
    expect(readiness.handshakeStartedAt).toBeUndefined();
    expect(readiness.peerAuthenticatedAt).toBeUndefined();
    expect(releasedBeforeNewMilestone).toBe(false);
    expect(released).toBe(true);
  });

  test("a new DTLS association drops the SRTP keys and both permissions", () => {
    // Arrange: 鍵を導出済みで、読み書きが許可された SrtpAccess
    const access = new SrtpAccess();
    const dtls = {
      srtp: { srtpProfile: 0x0001 },
      extractSessionKeys: (keyLength: number, saltLength: number) => ({
        localKey: Buffer.alloc(keyLength, 1),
        localSalt: Buffer.alloc(saltLength, 2),
        remoteKey: Buffer.alloc(keyLength, 3),
        remoteSalt: Buffer.alloc(saltLength, 4),
      }),
    } as unknown as DtlsSocket;
    const oldSessions = access.installKeys(dtls);
    access.update({ peerAuthenticated: true, earlyServerWriteAllowed: false });
    expect(access.canRead && access.canWrite).toBe(true);

    // Act: 新しい association で reset する
    access.reset();

    // Assert: 鍵も権限も無く、次の installKeys は新しい session を導出する
    expect(access.keysInstalled).toBe(false);
    expect(access.canRead).toBe(false);
    expect(access.canWrite).toBe(false);
    expect(access.installKeys(dtls).srtp).not.toBe(oldSessions.srtp);
  });
});
