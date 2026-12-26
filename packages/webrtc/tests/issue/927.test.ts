import { expect, vi } from "vitest";

import { RTCDtlsTransport, RTCPeerConnection } from "../../src";
import { DtlsClient } from "../../src/imports/dtls";
import {
  describeCases,
  negotiationCase,
} from "../negotiation/harness/negotiationCase";
import {
  exemptFromContinuation,
  reverseSetupRole,
  sendAndExpectRtp,
  waitForChannelState,
} from "../negotiation/harness/negotiationTransactionUtils";
import {
  allCandidatesOf,
  createConnectedPair,
  createHandoverPeers,
  deferredRemoteSctpOf,
  dtlsTransportsOf,
  expectClosed,
  fingerprintOf,
  HANDOVER_MATRIX,
  handover,
  handoverConfig,
  newPeerAnswer,
  openChannelFromNewPeer,
  prepareNewPeerMedia,
  rawMediaSenderOf,
  recordStates,
  remoteCertificateFingerprints,
  remoteCertificateOf,
  SPED_CONFIG,
  sctpRemotePortOf,
  trackReceiving,
  waitForConnected,
  withFingerprintsOf,
  withMidSplitOut,
  withNewIceCredentials,
  withoutAllCandidates,
  withoutFingerprints,
  withSetup,
} from "./927.helpers";
import { internalsOf } from "../../../sctp/tests/internals";

// https://github.com/shinyoshiaki/werift-webrtc/issues/927
// RFC 8842 section 3.1
describeCases(
  "issue 927: a handover to a peer with another certificate",
  () => {
    negotiationCase.for(HANDOVER_MATRIX)(
      "$direction handover, a takes DTLS $role, bundlePolicy $bundlePolicy: a new association connects on the same transports",
      { ref: "origin: issue 927" },
      async (c, { direction, role, bundlePolicy }) => {
        // Arrange: a と old を音声と DataChannel で接続し、新しい相手 b を用意する。
        const peers = await c.given(createHandoverPeers({ bundlePolicy }));
        const { a, b, aAudio, aTransceiver, aChannel, oldChannel } = peers;
        const before = recordStates(a);
        const oldCertificates = await Promise.all(
          before.transports.map(remoteCertificateOf),
        );
        expect(before.transports).toHaveLength(
          bundlePolicy === "disable" ? 2 : 1,
        );
        const oldFingerprint = fingerprintOf(peers.old.localDescription!.sdp);
        for (const transport of before.transports) {
          expect(remoteCertificateFingerprints(transport)).toEqual([
            oldFingerprint,
          ]);
        }
        const aClosed = expectClosed(aChannel);
        const oldClosed = expectClosed(oldChannel);
        const oldTransports = dtlsTransportsOf(peers.old);

        // Act: b へ handover する (fingerprint と ICE 資格情報が両方変わる)。
        // old は閉じない: 旧 association の終了通知だけが old に届く。
        const { bAudio, bTransceiver } = await handover(c, peers, {
          direction,
          role,
        });

        // Assert: 同じ RTCDtlsTransport が connecting を経て新しい association で
        // connected になり、connectionState も connecting → connected と進む。
        await waitForConnected(a);
        expect(dtlsTransportsOf(a)).toEqual(before.transports);
        for (const transport of before.transports) {
          expect(before.dtls.get(transport)).toEqual([
            "connecting",
            "connected",
          ]);
          expect(transport.role).toBe(role);
        }
        expect(before.connection).toEqual(["connecting", "connected"]);

        // Assert: getRemoteCertificates() は切替中 (connecting) は空で、
        // connected 以降は b の証明書だけを返す。
        const bFingerprint = fingerprintOf(b.localDescription!.sdp);
        expect(bFingerprint).not.toBe(oldFingerprint);
        for (const transport of before.transports) {
          expect(before.certificates.get(transport)).toEqual([
            [],
            [bFingerprint],
          ]);
          expect(remoteCertificateFingerprints(transport)).toEqual([
            bFingerprint,
          ]);
        }

        // Assert: stats の remote 証明書は b のもので、旧証明書とは異なる。
        for (const [index, transport] of before.transports.entries()) {
          const certificate = await remoteCertificateOf(transport);
          expect(
            `${(certificate as { fingerprint: string }).fingerprint}`,
          ).toBe(bFingerprint.split(" ")[1]);
          expect(certificate?.base64Certificate).not.toBe(
            oldCertificates[index]?.base64Certificate,
          );
        }

        // Assert: 旧 association の DataChannel は a でも old でも close イベントで
        // closed になり (SCTP ABORT が old に届く)、old の DTLS transport は
        // close_notify で closed になる。
        await aClosed;
        await oldClosed;
        await c.waitFor(() =>
          oldTransports.every((transport) => transport.state === "closed"),
        );

        // Assert: b の DataChannel が a で開き、データが往復する。
        const channels = await openChannelFromNewPeer(a, b, "after handover");
        await c.data(channels.bChannel, channels.aChannel);
        await c.data(channels.aChannel, channels.bChannel);

        // Assert: 新しい SRTP 鍵で RTP が双方向に届く。
        await sendAndExpectRtp(
          aAudio,
          bTransceiver.receiver.track,
          "927-rtp-a-to-b",
        );
        await sendAndExpectRtp(
          bAudio,
          await trackReceiving(aTransceiver, bTransceiver),
          "927-rtp-b-to-a",
        );
      },
    );

    negotiationCase.for(
      (["caller", "callee"] as const).map((direction) => ({ direction })),
    )(
      "$direction handover with SPED: a new SPED association connects, both DataChannels close, and the old peer gets close_notify",
      { ref: "origin: issue 927" },
      async (c, { direction }) => {
        // Arrange: SPED (DTLS 1.3) で a と old を接続し、新しい相手 b を用意する。
        const peers = await c.given(
          createHandoverPeers({ extraConfig: SPED_CONFIG }),
        );
        const { a, b, aChannel, oldChannel } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;
        expect(transport.sped).toBe(true);
        const oldCertificate = await remoteCertificateOf(transport);
        const aClosed = expectClosed(aChannel);
        const oldClosed = expectClosed(oldChannel);
        const oldTransports = dtlsTransportsOf(peers.old);

        // Act: b へ handover する。old は閉じない。
        await handover(c, peers, { direction, role: "server" });

        // Assert: 同じ transport が connecting を経て新しい SPED association で
        // connected になり、b の証明書で認証される。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).toEqual(["connecting", "connected"]);
        const certificate = await remoteCertificateOf(transport);
        expect(`${(certificate as { fingerprint: string }).fingerprint}`).toBe(
          fingerprintOf(b.localDescription!.sdp).split(" ")[1],
        );
        expect(certificate?.base64Certificate).not.toBe(
          oldCertificate?.base64Certificate,
        );

        // Assert: 旧 association の DataChannel は両側で closed、old の DTLS は closed。
        await aClosed;
        await oldClosed;
        await c.waitFor(() => oldTransports.every((t) => t.state === "closed"));

        // Assert: b の DataChannel が a で開き、データが往復する。
        const channels = await openChannelFromNewPeer(a, b, "sped handover");
        await c.data(channels.bChannel, channels.aChannel);
        await c.data(channels.aChannel, channels.bChannel);
      },
    );

    negotiationCase(
      "with SPED a new association whose certificate does not match the description fails with fingerprint-failure",
      {
        ref: "origin: issue 927",
        exempt: "the new association failed on purpose",
      },
      async (c) => {
        // Arrange: SPED で a と old を接続し、別の証明書を持つ第三者を用意する。
        const peers = await c.given(
          createHandoverPeers({ extraConfig: SPED_CONFIG }),
        );
        const { a, aChannel } = peers;
        const third = c.peer(new RTCPeerConnection(handoverConfig()), "third");
        third.addTransceiver("audio");
        await third.setLocalDescription(await third.createOffer());
        const states = recordStates(a);
        const [transport] = states.transports;
        const errors: { errorDetail: string }[] = [];
        transport.onerror = ({ error }) => errors.push(error);

        // Act: b の answer の fingerprint を第三者のものに替えて a に適用する。
        await handover(c, peers, {
          direction: "caller",
          role: "server",
          rewriteForA: (sdp) =>
            withFingerprintsOf(sdp, third.localDescription!.sdp),
        });
        await c.waitFor(() => transport.state === "failed", 10_000);

        // Assert: fingerprint-failure で失敗し、旧 association へは戻らない。
        expect(errors.map((error) => error.errorDetail)).toEqual([
          "fingerprint-failure",
        ]);
        await c.waitFor(() => a.connectionState === "failed");
        expect(states.dtls.get(transport)).toEqual(["connecting", "failed"]);
        expect(states.certificates.get(transport)).toEqual([[], []]);
        expect(transport.getRemoteCertificates()).toEqual([]);
        expect(aChannel.readyState).toBe("closed");
      },
    );

    negotiationCase.for(
      (["caller", "callee"] as const).map((direction) => ({ direction })),
    )(
      "$direction handover to a peer with another sctp-port: the old SCTP association ends on the old port, the new one uses the new port",
      { ref: "origin: issue 927" },
      async (c, { direction }) => {
        // Arrange: a と old を接続し (sctp-port 5000)、sctp-port 5001 の b を用意する。
        const peers = await c.given(createHandoverPeers());
        const { a, b, aChannel, oldChannel } = peers;
        const aClosed = expectClosed(aChannel);
        const oldClosed = expectClosed(oldChannel);

        // Act: b へ handover する。old は閉じない。
        await handover(c, peers, {
          direction,
          role: "server",
          newPeerSctpPort: 5001,
        });
        await waitForConnected(a);

        // Assert: 旧 association の ABORT は旧 port のまま old に届き、両側の channel が closed になる。
        await aClosed;
        await oldClosed;
        expect(
          internalsOf(a.sctp!.sctp).remotePort,
        ).toBe(5001);

        // Assert: 新しい port で b と DataChannel が往復する。
        const channels = await openChannelFromNewPeer(a, b, "new port");
        await c.data(channels.bChannel, channels.aChannel);
        await c.data(channels.aChannel, channels.bChannel);
      },
    );

    negotiationCase(
      "an ICE restart with the same peer keeps the DTLS association",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a と old を接続する (old を b として継続まで確かめる)。
        const { a, old, aChannel, oldChannel } = await c.given(
          createHandoverPeers(),
        );
        c.peer(old, "b");
        const states = recordStates(a);
        const [transport] = states.transports;
        const certificate = await remoteCertificateOf(transport);

        // Act: 同じ相手と ICE restart する (fingerprint は変わらない)。
        await c.setLocal(a, await a.createOffer({ iceRestart: true }));
        await c.setRemote(old, a.localDescription);
        await c.setLocal(old, await old.createAnswer());
        await c.setRemote(a, old.localDescription);
        await c.waitFor(
          () =>
            transport.iceTransport.connection.nominated?.localCandidate
              .ufrag === transport.iceTransport.connection.localUsername,
        );

        // Assert: association は保たれ、再 handshake も DTLS の状態変化もない。
        expect(states.dtls.get(transport)).toEqual([]);
        expect(transport.state).toBe("connected");
        expect((await remoteCertificateOf(transport))?.base64Certificate).toBe(
          certificate?.base64Certificate,
        );
        expect(aChannel.readyState).toBe("open");
        await c.data(aChannel, oldChannel);
        await c.data(oldChannel, aChannel);
      },
    );

    negotiationCase(
      "after a handover, an ICE restart with the new peer keeps receiving its DTLS on the previous selected pair",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a を b へ handover し、b との DataChannel を開く。
        const peers = await c.given(createHandoverPeers());
        const { a, b } = peers;
        await handover(c, peers, { direction: "caller", role: "server" });
        await waitForConnected(a);
        const channels = await openChannelFromNewPeer(a, b, "before restart");
        const states = recordStates(a);
        const [transport] = states.transports;
        const connection = transport.iceTransport.connection;
        const generation = connection.generation;

        // Act: b が ICE restart を offer し、a だけが先に新しい世代へ移る。b は
        // answer を適用するまで直前の selected pair で送り続ける
        // (RFC 8445 section 9)。
        // b の候補は渡さないので、a の新しい pair は検査されない。
        await c.setLocal(b, await b.createOffer({ iceRestart: true }));
        await c.setRemote(a, {
          type: "offer",
          sdp: withoutAllCandidates(b.localDescription!.sdp),
        });
        await c.setLocal(a, await a.createAnswer());

        // Assert: a の ICE は新しい世代で、新しい pair はまだ選ばれていない。
        expect(connection.generation).toBeGreaterThan(generation);
        expect(connection.nominated).toBeUndefined();

        // Assert: b が直前の selected pair で送った DataChannel データが a に届く
        // (handover 後の association の経路なので、旧 association の経路として
        // 捨てない)。
        await c.data(channels.bChannel, channels.aChannel);

        // Act: b が answer を適用し、a に b の候補を渡して restart を完了する。
        await c.setRemote(b, a.localDescription);
        for (const candidate of allCandidatesOf(b.localDescription!.sdp)) {
          await c.addCandidate(a, candidate);
        }
        await c.waitFor(
          () =>
            connection.nominated?.localCandidate.ufrag ===
            connection.localUsername,
        );

        // Assert: association は保たれ (再 handshake も DTLS の状態変化もない)、
        // 新しい pair でデータが往復する。
        expect(states.dtls.get(transport)).toEqual([]);
        expect(transport.state).toBe("connected");
        await c.data(channels.bChannel, channels.aChannel);
        await c.data(channels.aChannel, channels.bChannel);
      },
    );

    negotiationCase(
      "after a handover with a DataChannel-only new peer and an ICE restart, RTP the new peer sends on the previous selected pair reaches a",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a を b へ handover し、b とは DataChannel だけをやり取りする
        // (b は media を送らないので、a は b の DTLS / SCTP だけを現 pair で受ける)。
        const peers = await c.given(createHandoverPeers());
        const { a, b } = peers;
        await handover(c, peers, { direction: "caller", role: "server" });
        await waitForConnected(a);
        const channels = await openChannelFromNewPeer(a, b, "data only");
        await c.data(channels.bChannel, channels.aChannel);
        const [transport] = dtlsTransportsOf(a);
        const connection = transport.iceTransport.connection;
        const sendFromB = rawMediaSenderOf(b);

        // Act: b が ICE restart を offer し、a だけが先に新しい世代へ移る。
        // b の候補は渡さないので、a の新しい pair は選ばれない。
        await c.setLocal(b, await b.createOffer({ iceRestart: true }));
        await c.setRemote(a, {
          type: "offer",
          sdp: withoutAllCandidates(b.localDescription!.sdp),
        });
        await c.setLocal(a, await a.createAnswer());
        expect(connection.nominated).toBeUndefined();
        const bytesBefore = transport.bytesReceived;

        // Act: b が直前の selected pair で RTP を送る (RFC 8445 section 9)。
        for (let sequence = 0; sequence < 5; sequence++) {
          await sendFromB(sequence);
        }

        // Assert: b の RTP は handover 後の association のものとして a で
        // 受信される (旧 association の経路として捨てない)。
        await c.waitFor(() => transport.bytesReceived > bytesBefore);
        expect(transport.bytesReceived - bytesBefore).toBe(5 * 32);
      },
    );

    negotiationCase(
      "after a handover, media the old peer still sends on the previous selected pair does not reach the new association",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a と old を接続し、old の selected pair から送る手段を用意する。
        const peers = await c.given(createHandoverPeers());
        const { a, b, aTransceiver } = peers;
        const sendFromOld = rawMediaSenderOf(peers.old);
        const [transport] = dtlsTransportsOf(a);
        const connection = transport.iceTransport.connection;

        // Act: a から b へ handover する。候補は互いに渡さないので、新しい pair は
        // まだ検査されず、ICE は旧 selected pair (old の経路) を保持している。
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(b, {
          type: "offer",
          sdp: withoutAllCandidates(a.localDescription!.sdp),
        });
        const { bTransceiver, bAudio } = await prepareNewPeerMedia(b);
        const answer = await b.createAnswer();
        await c.setRemote(a, {
          type: "answer",
          sdp: withoutAllCandidates(answer.sdp),
        });
        await c.setLocal(b, answer);
        expect(transport.state).toBe("connecting");
        expect(connection.nominated).toBeUndefined();
        const bytesBefore = transport.bytesReceived;

        // Act: old が旧 selected pair で media を送り続ける。
        for (let sequence = 0; sequence < 5; sequence++) {
          await sendFromOld(sequence);
        }
        await c.sleep(200);

        // Assert: old の media は新しい association に受信されない (計上も
        // 認証前 buffer への保持もない)。
        expect(transport.bytesReceived).toBe(bytesBefore);

        // Act: 候補を交換して b との新しい association を接続する。
        for (const candidate of allCandidatesOf(b.localDescription!.sdp)) {
          await c.addCandidate(a, candidate);
        }
        for (const candidate of allCandidatesOf(a.localDescription!.sdp)) {
          await c.addCandidate(b, candidate);
        }
        await waitForConnected(a);

        // Assert: b の RTP は新しい SRTP 鍵で a に届く。
        await sendAndExpectRtp(
          bAudio,
          await trackReceiving(aTransceiver, bTransceiver),
          "927-rtp-after-old-media",
        );
      },
    );

    negotiationCase(
      "a peer with the same certificate cannot be told from an ICE restart (no tls-id): the association is kept",
      {
        ref: "origin: issue 927",
        exempt: "the new peer never connects: the documented limitation",
      },
      async (c) => {
        // Arrange: 既定の certificateScope: "process" では old と b が同じ証明書を持つ。
        const peers = await c.given(
          createHandoverPeers({ certificateScope: "process" }),
        );
        const { a, b, aChannel } = peers;
        expect(
          fingerprintOf(
            b.localDescription?.sdp ?? peers.old.localDescription!.sdp,
          ),
        ).toBe(fingerprintOf(peers.old.localDescription!.sdp));
        const states = recordStates(a);
        const [transport] = states.transports;

        // Act: b へ handover する (ICE 資格情報だけが変わる)。
        await handover(c, peers, { direction: "caller", role: "server" });
        await c.sleep(500);

        // Assert: 通常の ICE restart と同じく旧 association を保ち、新しい
        // handshake は始めない (旧 association の認証を新しい相手に当てはめない)。
        expect(states.dtls.get(transport)).toEqual([]);
        expect(transport.state).toBe("connected");
        expect(aChannel.readyState).toBe("open");
      },
    );

    negotiationCase.for([
      { direction: "caller" as const, rewriteForA: (sdp: string) => sdp },
      {
        direction: "callee" as const,
        rewriteForA: (sdp: string) => withSetup(sdp, "passive"),
      },
    ])(
      "$direction handover to a peer with the same certificate that changes the setup role establishes a new association (RFC 8842 section 3.1)",
      { ref: "origin: review of issue 927" },
      async (c, { direction, rewriteForA }) => {
        // Arrange: certificateScope: "process" で old と b が同じ証明書を持つ。
        // a は old との association で server (old の answer が active)。
        const peers = await c.given(
          createHandoverPeers({ certificateScope: "process" }),
        );
        const { a, b, aChannel, oldChannel } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;
        expect(transport.role).toBe("server");
        const aClosed = expectClosed(aChannel);
        const oldClosed = expectClosed(oldChannel);

        // Act: fingerprint は同じまま、ICE 資格情報と setup role (a が client) が
        // 変わる b へ handover する。old は閉じない。
        await handover(c, peers, {
          direction,
          role: "client",
          rewriteForA,
        });

        // Assert: 新しい association が client として張られ、b と通信できる。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).toEqual(["connecting", "connected"]);
        expect(transport.role).toBe("client");
        await aClosed;
        await oldClosed;
        const channels = await openChannelFromNewPeer(a, b, "new role");
        await c.data(channels.bChannel, channels.aChannel);
        await c.data(channels.aChannel, channels.bChannel);
      },
    );

    negotiationCase.for(
      (["offer", "answer"] as const).flatMap((type) =>
        (["max-bundle", "disable"] as const).flatMap((bundlePolicy) =>
          [true, false].flatMap((dataChannel) =>
            [true, false].map((restart) => ({
              type,
              bundlePolicy,
              dataChannel,
              restart,
            })),
          ),
        ),
      ),
    )(
      "a remote $type without a=fingerprint (bundlePolicy $bundlePolicy, DataChannel $dataChannel, ICE restart $restart) is rejected and the running association stays connected",
      {
        ref: "origin: review of issue 927",
        exempt: "a and old are checked explicitly after the rejection",
      },
      async (c, { type, bundlePolicy, dataChannel, restart }) => {
        // Arrange: a と old を接続する。old から a への description
        // (old の offer、または a の offer への old の answer) を用意する。
        const { a, old, aChannel, oldChannel } = await c.given(
          createConnectedPair({ bundlePolicy, dataChannel }),
        );
        const transports = dtlsTransportsOf(a);
        let description: string;
        if (type === "offer") {
          await c.setLocal(old, await old.createOffer({ iceRestart: restart }));
          description = old.localDescription!.sdp;
        } else {
          await c.setLocal(a, await a.createOffer({ iceRestart: restart }));
          await c.setRemote(old, a.localDescription);
          await c.setLocal(old, await old.createAnswer());
          description = old.localDescription!.sdp;
        }

        // Act: fingerprint を取り除いた description を a に適用する。
        await c.setRemote(
          a,
          { type, sdp: withoutFingerprints(description) },
          { rejects: "InvalidModificationError" },
        );

        // Assert: 拒否され、DTLS・SCTP・connectionState は connected のまま。
        for (const transport of transports) {
          expect(transport.state).toBe("connected");
        }
        expect(a.connectionState).toBe("connected");
        if (dataChannel) {
          expect(a.sctp!.state).toBe("connected");
          expect(aChannel!.readyState).toBe("open");
        }

        // Act: 元の description で交渉を終える。
        if (type === "offer") {
          await c.setLocal(old, "rollback");
        } else {
          await c.setRemote(a, old.localDescription);
        }

        // Assert: 既存の association で通信が続く。
        if (restart && type === "answer") {
          await c.waitFor(() => a.connectionState === "connected");
        }
        for (const transport of transports) {
          expect(transport.state).toBe("connected");
        }
        if (dataChannel) {
          await c.data(aChannel!, oldChannel!);
          await c.data(oldChannel!, aChannel!);
        }
      },
    );

    negotiationCase.for([
      { change: "another fingerprint" as const },
      { change: "the other setup role" as const },
    ])(
      "a remote re-offer splitting an m-line out of BUNDLE with new ICE credentials and $change keeps the shared transport's association",
      {
        ref: "origin: review of issue 927",
        exempt:
          "old never splits: a and the shared transport are checked explicitly",
      },
      async (c, { change }) => {
        // Arrange: a と old を接続する (audio 2 本と DataChannel を 1 つの BUNDLE で)。
        // old の再 offer から audio の MID 1 を BUNDLE の外へ出し、その m-line だけ
        // 新しい ICE 資格情報と、別の証明書の fingerprint (または逆の setup) にする。
        const { a, old, aChannel, oldChannel } = await c.given(
          createConnectedPair({ audioCount: 2 }),
        );
        const [shared] = dtlsTransportsOf(a);
        expect(dtlsTransportsOf(a)).toEqual([shared]);
        const association = shared.association;
        const other = c.peer(new RTCPeerConnection(handoverConfig()), "other");
        other.addTransceiver("audio");
        await other.setLocalDescription(await other.createOffer());
        await c.setLocal(old, await old.createOffer());
        const offer = withMidSplitOut(
          old.localDescription!.sdp,
          "1",
          (section) =>
            change === "another fingerprint"
              ? withFingerprintsOf(
                  withNewIceCredentials(section, "split1"),
                  other.localDescription!.sdp,
                )
              : reverseSetupRole(withNewIceCredentials(section, "split1")),
        );
        expect(offer).toMatch(/^a=group:BUNDLE 0 2\r?$/m);

        // Act: 分割した offer を a に適用し、answer で確定する。
        await c.setRemote(a, { type: "offer", sdp: offer });
        await c.setLocal(a, await a.createAnswer());

        // Assert: 共有 transport の association は置き換わらず connected のまま。
        // 分割した MID 1 は別の transport に移る。
        expect(shared.association).toBe(association);
        expect(shared.state).toBe("connected");
        expect(a.getTransceivers()[0].dtlsTransport).toBe(shared);
        expect(a.getTransceivers()[1].dtlsTransport).not.toBe(shared);
        expect(a.sctp!.transport).toBe(shared);

        // Assert: 共有 transport 上の DataChannel と MID 0 の音声は old と続く。
        expect(aChannel!.readyState).toBe("open");
        await c.data(aChannel!, oldChannel!);
        await c.data(oldChannel!, aChannel!);
      },
    );

    negotiationCase(
      "a BUNDLE member whose fingerprint differs from its tag's is rejected and the running association stays connected",
      {
        ref: "origin: review of issue 927",
        exempt: "a and old are checked explicitly after the rejection",
      },
      async (c) => {
        // Arrange: a と old を接続し (audio と DataChannel を 1 つの BUNDLE で)、
        // ICE restart の offer への old の answer を用意する。
        const { a, old, aChannel, oldChannel } = await c.given(
          createConnectedPair(),
        );
        const [transport] = dtlsTransportsOf(a);
        await c.setLocal(a, await a.createOffer({ iceRestart: true }));
        await c.setRemote(old, a.localDescription);
        await c.setLocal(old, await old.createAnswer());
        const answer = old.localDescription!.sdp;
        const [, member] = answer.split(/(?=^m=)/m).slice(1);
        expect(member).toMatch(/^m=application/);
        const edited = answer.replace(
          member,
          member.replace(
            /^a=fingerprint:(\S+) [0-9A-Fa-f:]+/m,
            `a=fingerprint:$1 ${Array(32).fill("AB").join(":")}`,
          ),
        );

        // Act: BUNDLE member (m=application) の fingerprint だけ変えた answer を適用する。
        await c.setRemote(
          a,
          { type: "answer", sdp: edited },
          { rejects: "InvalidModificationError" },
        );

        // Assert: 拒否され、元の answer で ICE restart を終えても association は続く。
        expect(transport.state).toBe("connected");
        await c.setRemote(a, old.localDescription);
        await c.waitFor(() => a.connectionState === "connected");
        await c.data(aChannel!, oldChannel!);
        await c.data(oldChannel!, aChannel!);
      },
    );

    negotiationCase(
      "a rollback of the new peer's offer leaves the current association, SCTP and SRTP untouched",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a と old を接続し、b に a の現在の m-line を取り込ませる。
        const peers = await c.given(createHandoverPeers());
        const { a, b, old, aAudio, aTransceiver, aChannel, oldChannel } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;
        await c.setRemote(b, a.currentLocalDescription);
        await c.setLocal(b, await b.createAnswer());
        const offer = await b.createOffer();
        await c.setLocal(b, offer);

        // Act: b の offer (新しい fingerprint と ICE 資格情報) を適用してから戻す。
        await c.setRemote(a, offer);
        await c.setRemote(a, "rollback");

        // Assert: 現行の association は何も変わらず、old との通信が続く。
        expect(states.dtls.get(transport)).toEqual([]);
        expect(transport.state).toBe("connected");
        expect(a.connectionState).toBe("connected");
        expect(aChannel.readyState).toBe("open");
        await c.data(aChannel, oldChannel);
        await c.data(oldChannel, aChannel);
        await sendAndExpectRtp(
          aAudio,
          peers.oldTransceiver.receiver.track,
          "927-rollback-rtp",
        );

        // Act: 同じ offer をもう一度適用して handover を完了する。
        await c.setRemote(a, offer);
        const answer = await a.createAnswer();
        await c.setRemote(b, answer);
        await c.setLocal(a, answer);
        old.close();

        // Assert: 新しい association で b と接続する。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).toEqual(["connecting", "connected"]);
        const channels = await openChannelFromNewPeer(a, b, "after rollback");
        await c.data(channels.bChannel, channels.aChannel);
        await sendAndExpectRtp(
          aAudio,
          b.getTransceivers()[0].receiver.track,
          "927-after-rollback-rtp",
        );
        expect(aTransceiver.dtlsTransport).toBe(transport);
      },
    );

    negotiationCase(
      "a new association whose certificate does not match the description fails without returning to the old one",
      {
        ref: "origin: issue 927",
        exempt: "the new association failed on purpose",
      },
      async (c) => {
        // Arrange: a と old を接続し、別の証明書を持つ第三の PeerConnection を用意する。
        const peers = await c.given(createHandoverPeers());
        const { a, aChannel } = peers;
        const third = c.peer(new RTCPeerConnection(handoverConfig()), "third");
        third.addTransceiver("audio");
        await third.setLocalDescription(await third.createOffer());
        const states = recordStates(a);
        const [transport] = states.transports;
        const errors: { errorDetail: string }[] = [];
        transport.onerror = ({ error }) => errors.push(error);

        // Act: b の answer の fingerprint を第三者のものに替えて a に適用する
        // (ICE 資格情報は b のもので変わる)。
        await handover(c, peers, {
          direction: "caller",
          role: "server",
          rewriteForA: (sdp) =>
            withFingerprintsOf(sdp, third.localDescription!.sdp),
        });
        await c.waitFor(() => transport.state === "failed", 10_000);

        // Assert: 新しい association は fingerprint-failure で失敗し、接続状態も
        // failed になる。旧 association へは戻らない。
        expect(errors.map((error) => error.errorDetail)).toEqual([
          "fingerprint-failure",
        ]);
        await c.waitFor(() => a.connectionState === "failed");
        expect(states.dtls.get(transport)).toEqual(["connecting", "failed"]);
        expect(states.certificates.get(transport)).toEqual([[], []]);
        expect(transport.getRemoteCertificates()).toEqual([]);
        expect(aChannel.readyState).toBe("closed");
      },
    );

    negotiationCase(
      "a pranswer from the new peer is rejected; its final answer establishes the new association",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a と old を接続し、a の再 offer を b に渡す。
        const peers = await c.given(createHandoverPeers());
        const { a, b, old } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(b, a.localDescription);
        const answer = await b.createAnswer();

        // Act: b の answer を pranswer として a に適用する。
        await c.setRemote(
          a,
          { type: "pranswer", sdp: answer.sdp },
          { rejects: "InvalidModificationError" },
        );

        // Assert: 拒否され、現行の association は変わらない。
        expect(a.signalingState).toBe("have-local-offer");
        expect(states.dtls.get(transport)).toEqual([]);

        // Act: 同じ answer を最終 answer として適用する。
        await c.setRemote(a, answer);
        await c.setLocal(b, answer);
        old.close();

        // Assert: 新しい association で接続する。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).toEqual(["connecting", "connected"]);
      },
    );

    negotiationCase(
      "a fingerprint change with the same ICE credentials is rejected while the first handshake is still connecting",
      {
        ref: "origin: issue 927",
        exempt: "the peer never answers: the handshake stays connecting",
      },
      async (c) => {
        // Arrange: b の DTLS を始めないので、a の最初の handshake は connecting のまま続く。
        const a = c.peer(new RTCPeerConnection(handoverConfig()), "a");
        const b = c.peer(new RTCPeerConnection(handoverConfig()), "b");
        const third = c.peer(new RTCPeerConnection(handoverConfig()), "third");
        a.addTransceiver("audio");
        a.createDataChannel("first");
        third.addTransceiver("audio");
        await third.setLocalDescription(await third.createOffer());
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(b, a.localDescription);
        for (const transport of dtlsTransportsOf(b)) {
          vi.spyOn(transport, "start").mockImplementation(
            () => new Promise<void>(() => {}),
          );
        }
        const answer = await b.createAnswer();
        await c.setLocal(b, answer);
        await c.setRemote(a, answer);
        const [transport] = dtlsTransportsOf(a);
        await c.waitFor(() => transport.state === "connecting");
        const states = recordStates(a);
        const authenticatedAgainst = transport.remoteDtlsParameters;

        // Act: ICE 資格情報は同じまま fingerprint だけを第三者のものにした answer を、
        // a の 2 回目の offer に適用する。
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(
          a,
          {
            type: "answer",
            sdp: withFingerprintsOf(answer.sdp, third.localDescription!.sdp),
          },
          { rejects: "InvalidModificationError" },
        );

        // Assert: 拒否され、a の signalingState と進行中の association の認証対象は変わらない。
        expect(a.signalingState).toBe("have-local-offer");
        expect(transport.state).toBe("connecting");
        expect(transport.remoteDtlsParameters).toBe(authenticatedAgainst);
        expect(states.dtls.get(transport)).toEqual([]);
        expect(transport.role).not.toBe("auto");
      },
    );

    negotiationCase(
      "a pranswer that changes the fingerprint and the ICE credentials is rejected while the first handshake is still connecting",
      {
        ref: "origin: issue 927",
        exempt: "the peer never answers: the handshake stays connecting",
      },
      async (c) => {
        // Arrange: b の DTLS を始めないので、a の最初の handshake は connecting のまま続く。
        const a = c.peer(new RTCPeerConnection(handoverConfig()), "a");
        const b = c.peer(new RTCPeerConnection(handoverConfig()), "b");
        const other = c.peer(new RTCPeerConnection(handoverConfig()), "other");
        a.addTransceiver("audio");
        a.createDataChannel("first");
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(b, a.localDescription);
        for (const transport of dtlsTransportsOf(b)) {
          vi.spyOn(transport, "start").mockImplementation(
            () => new Promise<void>(() => {}),
          );
        }
        const answer = await b.createAnswer();
        await c.setLocal(b, answer);
        await c.setRemote(a, answer);
        const [transport] = dtlsTransportsOf(a);
        await c.waitFor(() => transport.state === "connecting");
        const states = recordStates(a);
        const authenticatedAgainst = transport.remoteDtlsParameters;
        const iceParameters = {
          ...transport.iceTransport.getRemoteParameters(),
        };
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(other, a.localDescription);
        const otherAnswer = await other.createAnswer();

        // Act: 別の証明書と ICE 資格情報を持つ other の answer を pranswer として適用する。
        await c.setRemote(
          a,
          { type: "pranswer", sdp: otherAnswer.sdp },
          { rejects: "InvalidModificationError" },
        );

        // Assert: 拒否され、signalingState・transport の状態・認証対象・ICE 世代は変わらない。
        expect(a.signalingState).toBe("have-local-offer");
        expect(transport.state).toBe("connecting");
        expect(transport.remoteDtlsParameters).toBe(authenticatedAgainst);
        expect({ ...transport.iceTransport.getRemoteParameters() }).toEqual(
          iceParameters,
        );
        expect(states.dtls.get(transport)).toEqual([]);
      },
    );

    negotiationCase.for(
      (["caller", "callee"] as const).flatMap((direction) =>
        (["restart", "renegotiate"] as const).map((interrupt) => ({
          direction,
          interrupt,
        })),
      ),
    )(
      "$direction handover interrupted by $interrupt before the new association connected: it connects once",
      { ref: "origin: issue 927" },
      async (c, { direction, interrupt }) => {
        // Arrange: a と old を接続する。
        const peers = await c.given(createHandoverPeers());
        const { a, b, old } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;

        // Act: b へ handover し、新しい association の接続を待たずに a から再交渉
        // (ICE restart あり / なし) する。
        await handover(c, peers, { direction, role: "server" });
        old.close();
        expect(transport.state).toBe("connecting");
        await c.setLocal(
          a,
          await a.createOffer({ iceRestart: interrupt === "restart" }),
        );
        await c.setRemote(b, a.localDescription);
        await c.setLocal(b, await b.createAnswer());
        await c.setRemote(a, b.localDescription);

        // Assert: 新しい association は一度だけ connected になり、データが届く。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).toEqual(["connecting", "connected"]);
        const channels = await openChannelFromNewPeer(
          a,
          b,
          `after ${interrupt}`,
        );
        await c.data(channels.aChannel, channels.bChannel);
      },
    );

    negotiationCase.for([
      { direction: "caller" },
      { direction: "callee" },
    ] as const)(
      "$direction handover interrupted by close() before the new association connected: it never connects",
      {
        ref: "origin: issue 927",
        exempt: "the connection is closed on purpose",
      },
      async (c, { direction }) => {
        // Arrange: a と old を接続する。
        const peers = await c.given(createHandoverPeers());
        const { a } = peers;
        const states = recordStates(a);
        const [transport] = states.transports;

        // Act: b へ handover し、新しい association の接続前に a を閉じる。
        await handover(c, peers, { direction, role: "server" });
        await a.close();
        await c.sleep(500);

        // Assert: 旧 / 新どちらの association の完了でも connected に戻らない。
        expect(transport.state).toBe("closed");
        expect(states.dtls.get(transport)).toEqual(["connecting", "closed"]);
        expect(a.connectionState).toBe("closed");
        expect(states.connection).not.toContain("connected");
      },
    );

    negotiationCase(
      "a SPED handover while the first handshake runs: the replaced client's late connect() failure does not fail the new association",
      {
        ref: "origin: review of issue 927",
        exempt: "old never completes its handshake",
      },
      async (c) => {
        // Arrange: SPED で a を old の client (old の answer が passive) にし、a の
        // DtlsClient.connect() を止めて最初の handshake を connecting のままにする。
        const config = handoverConfig(SPED_CONFIG);
        const a = c.peer(new RTCPeerConnection(config), "a");
        const old = c.peer(new RTCPeerConnection(config), "old");
        const b = c.peer(new RTCPeerConnection(config), "b");
        let failOldConnect!: (error: Error) => void;
        vi.spyOn(DtlsClient.prototype, "connect").mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              failOldConnect = reject;
            }),
        );
        a.addTransceiver("audio");
        a.createDataChannel("first");
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(old, a.localDescription);
        const answer = withSetup((await old.createAnswer()).sdp, "passive");
        await c.setLocal(old, { type: "answer", sdp: answer });
        await c.setRemote(a, { type: "answer", sdp: answer });
        const [transport] = dtlsTransportsOf(a);
        await c.waitFor(() => !!failOldConnect);
        expect(transport.state).toBe("connecting");
        expect(transport.role).toBe("client");
        const states = recordStates(a);

        // Act: b へ handover し (a は新しい association で server)、その後で置き換わった
        // client の connect() を失敗させる。
        await handover(c, { a, b }, { direction: "caller", role: "server" });
        failOldConnect(new Error("the replaced socket was closed"));

        // Assert: 新しい association は failed にならず、b と接続する。
        await waitForConnected(a);
        expect(states.dtls.get(transport)).not.toContain("failed");
        expect(transport.state).toBe("connected");
        const channels = await openChannelFromNewPeer(
          a,
          b,
          "after SPED handover",
        );
        await c.data(channels.bChannel, channels.aChannel);
      },
    );

    negotiationCase(
      "a handover while the first handshake is in flight: only the new association connects",
      { ref: "origin: issue 927" },
      async (c) => {
        // Arrange: a と old の初回交渉を適用し、DTLS の接続を待たない。
        const config = handoverConfig();
        const a = c.peer(new RTCPeerConnection(config), "a");
        const old = c.peer(new RTCPeerConnection(config), "old");
        const b = c.peer(new RTCPeerConnection(config), "b");
        exemptFromContinuation(old, "the handover replaces this peer");
        const aChannel = a.createDataChannel("initial");
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(old, a.localDescription);
        await c.setLocal(old, await old.createAnswer());
        await c.setRemote(a, old.localDescription);
        const transport = a.sctp!.transport;

        // Act: old との DTLS handshake が始まったら (connected になる前に) b へ
        // handover する。
        await c.waitFor(() => transport.state !== "new");
        await handover(c, { a, b }, { direction: "caller", role: "server" });
        old.close();
        const states = recordStates(a);

        // Assert: b との新しい association で一度だけ connected になり (旧
        // handshake の遅延完了で connected にならない)、b の証明書で認証される。
        await waitForConnected(a);
        expect(a.sctp!.transport).toBe(transport);
        expect(
          states.dtls.get(transport)!.filter((state) => state === "connected"),
        ).toEqual(["connected"]);
        expect(states.dtls.get(transport)).not.toContain("failed");
        expect((await remoteCertificateOf(transport))?.fingerprint).toBe(
          fingerprintOf(b.localDescription!.sdp).split(" ")[1],
        );
        const channels = await openChannelFromNewPeer(a, b, "after handover");
        await c.data(channels.aChannel, channels.bChannel);
        void aChannel;
      },
    );

    negotiationCase(
      "a deferred remote sctp-port of a failed handover answer does not reach the next description",
      {
        ref: "origin: review of issue 927",
        exempt: "a stays with old: the session continuing is old's",
      },
      async (c) => {
        // Arrange: a と old を接続し (sctp-port 5000)、sctp-port 5001 の b の answer を用意する。
        // answer の m-line 適用後 (sctp-port の保留後)、transport 更新の前に想定外の例外を起こす。
        const peers = await c.given(createHandoverPeers());
        const { a, old, aChannel, oldChannel } = peers;
        const answer = await newPeerAnswer(c, peers, 5001);
        const [transport] = dtlsTransportsOf(a);
        vi.spyOn(
          a as unknown as { commitIceRestartIfAnyStaged(): Promise<void> },
          "commitIceRestartIfAnyStaged",
        ).mockRejectedValueOnce(new Error("injected commit failure"));

        // Act: b の answer を a に適用する (切替の前に失敗する)。
        await c.setRemote(a, answer, { rejects: "injected commit failure" });

        // Assert: 保留した b の sctp-port は破棄され、旧 association は旧 port のまま。
        expect(deferredRemoteSctpOf(a)).toBeUndefined();
        expect(sctpRemotePortOf(a)).toBe(5000);

        // Act: 同じ offer に old が答える。
        await c.setRemote(old, a.localDescription);
        await c.setLocal(old, await old.createAnswer());
        await c.setRemote(a, old.localDescription);

        // Assert: old との association は旧 port のまま続き、DataChannel が往復する。
        expect(sctpRemotePortOf(a)).toBe(5000);
        expect(transport.state).toBe("connected");
        await c.data(aChannel, oldChannel);
        await c.data(oldChannel, aChannel);
      },
    );

    negotiationCase(
      "an unexpected failure after the switch to the new association rejects the answer and does not restore the replaced association",
      {
        ref: "origin: review of issue 927",
        exempt: "the answer is rejected after a left old",
      },
      async (c) => {
        // Arrange: a と old を接続し、b の answer を用意する。
        // 切替 (旧 association の終了と新 association の開始) の後に想定外の例外を起こす。
        const peers = await c.given(createHandoverPeers());
        const { a } = peers;
        const answer = await newPeerAnswer(c, peers);
        const [transport] = dtlsTransportsOf(a);
        const association = transport.association;
        vi.spyOn(
          (a as unknown as { sctpManager: { applyDeferredRemoteSctp(): void } })
            .sctpManager,
          "applyDeferredRemoteSctp",
        ).mockImplementationOnce(() => {
          throw new Error("injected failure after the switch");
        });

        // Act: b の answer を a に適用する。
        const rejection = await a.setRemoteDescription(answer).then(
          () => undefined,
          (error: Error) => error,
        );

        // Assert: answer は拒否されるが、置き換えた old との association には戻らず、
        // transport は b の fingerprint で新しい association を待つ。
        expect(rejection?.message).toBe("injected failure after the switch");
        expect(transport.association).toBe(association + 1);
        expect(
          transport.remoteDtlsParameters?.fingerprints.map(
            ({ value }) => value,
          ),
        ).toEqual([fingerprintOf(answer.sdp).split(" ")[1]]);
      },
    );

    negotiationCase(
      "a new association that closed before its handshake started ends connect() without starting it again",
      {
        ref: "origin: review of issue 927",
        exempt: "the new association closes before its handshake",
      },
      async (c) => {
        // Arrange: a と old を接続し、b の answer を用意する。新しい association を
        // 始めた直後 (start() の前) に transport を閉じる。
        const peers = await c.given(createHandoverPeers());
        const { a } = peers;
        const answer = await newPeerAnswer(c, peers);
        const [transport] = dtlsTransportsOf(a);
        const begin = transport.beginNewAssociation.bind(transport);
        vi.spyOn(transport, "beginNewAssociation").mockImplementationOnce(
          (parameters) => {
            begin(parameters);
            void transport.stop();
          },
        );
        const start = vi.spyOn(transport, "start");
        const connect = vi.spyOn(
          a as unknown as { connect(): Promise<void> },
          "connect",
        );

        // Act: b の answer を a に適用する。
        await a.setRemoteDescription(answer);
        await c.waitFor(() => connect.mock.results.length > 0);

        // Assert: connect() は閉じた transport の start() を呼ばずに終わる。
        await expect(connect.mock.results[0].value).resolves.toBeUndefined();
        expect(transport.state).toBe("closed");
        expect(transport.awaitsAssociationStart).toBe(false);
        expect(start).not.toHaveBeenCalled();
      },
    );

    negotiationCase.for(
      (["caller", "callee"] as const).map((direction) => ({ direction })),
    )(
      "$direction handover: the old SCTP association failing to stop still binds the new association, which connects with the new peer",
      {
        ref: "origin: review of issue 927",
        exempt: "old misses the ABORT: its association is left to time out",
      },
      async (c, { direction }) => {
        // Arrange: a と old を接続する。旧 SCTP association の停止 (ABORT 送信) を
        // 失敗させる (停止しないまま例外になる)。
        const peers = await c.given(createHandoverPeers());
        const { a, b, aChannel } = peers;
        const [transport] = dtlsTransportsOf(a);
        const oldAssociation = a.sctp!.sctp;
        const stopOld = oldAssociation.stop.bind(oldAssociation);
        vi.spyOn(oldAssociation, "stop").mockRejectedValueOnce(
          new Error("injected SCTP stop failure"),
        );

        // Act: b へ handover する (適用は成功する)。
        await handover(c, peers, { direction, role: "server" });
        await waitForConnected(a);

        // Assert: a の旧 channel は閉じ、SCTP は新しい association に bind し直されている。
        expect(aChannel.readyState).toBe("closed");
        expect(a.sctp!.sctp).not.toBe(oldAssociation);
        expect(a.sctp!.transport).toBe(transport);

        // Assert: 停止できなかった旧 association の送信は新しい association に届かない。
        const sendData = vi.spyOn(transport, "sendData");
        await (
          oldAssociation as unknown as {
            transport: { send(data: Buffer): Promise<void> };
          }
        ).transport.send(Buffer.from([0]));
        expect(sendData).not.toHaveBeenCalled();
        sendData.mockRestore();

        // Assert: 新しい association で b と DataChannel が往復し、次の再交渉も成功する。
        const channels = await openChannelFromNewPeer(a, b, "after failure");
        await c.data(channels.bChannel, channels.aChannel);
        await c.setLocal(a, await a.createOffer());
        await c.setRemote(b, a.localDescription);
        await c.setLocal(b, await b.createAnswer());
        await c.setRemote(a, b.localDescription);
        await c.data(channels.aChannel, channels.bChannel);

        await stopOld();
      },
    );
  },
);
