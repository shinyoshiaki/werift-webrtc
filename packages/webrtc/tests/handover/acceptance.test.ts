import { describe, expect, test } from "vitest";

import {
  createHandoverPeers,
  directNegotiation,
  dtlsTransportsOf,
  expectClosed,
  fingerprintOf,
  handover,
  openChannelFromNewPeer,
  remoteCertificateFingerprints,
  trackReceiving,
  waitForConnected,
} from "../issue/927.helpers";
import {
  sendAndExpectData,
  sendAndExpectRtp,
} from "../negotiation/harness/negotiationTransactionUtils";

/**
 * Acceptance test of ticket f84de029 (#927): a handover from `old` to `b`
 * (a description with another certificate's fingerprint and new ICE
 * credentials) used to be rejected with InvalidModificationError; now the same
 * RTCDtlsTransport connects a new DTLS / SCTP / SRTP association with `b` and
 * `old`'s DataChannel closes. Three real werift peers over local ICE.
 */
const TIMEOUT = { timeout: 20_000 };

describe("acceptance: a handover to a peer with another certificate connects a new association on the same transport", () => {
  test.each(["caller", "callee"] as const)(
    "(%s) 5章 機能: 同じ RTCDtlsTransport が b の証明書で connected になり、b と DataChannel・RTP が届き、old の DataChannel は closed になる",
    TIMEOUT,
    async (direction) => {
      const peers = await createHandoverPeers();
      const { a, b, old, aAudio, aTransceiver, aChannel, oldChannel } = peers;

      try {
        // Assert: a は old の証明書で接続している (前提)。
        const [transport] = dtlsTransportsOf(a);
        expect(remoteCertificateFingerprints(transport)).toEqual([
          fingerprintOf(old.localDescription!.sdp),
        ]);
        const oldChannelsClosed = Promise.all([
          expectClosed(aChannel),
          expectClosed(oldChannel),
        ]);

        // Act: b へ handover する (fingerprint と ICE 資格情報が両方変わる)。old は閉じない。
        const { bAudio, bTransceiver } = await handover(
          directNegotiation,
          peers,
          {
            direction,
            role: "server",
          },
        );

        // Assert: 同じ transport のまま connected になり、b の証明書だけを返す。
        await waitForConnected(a);
        expect(dtlsTransportsOf(a)).toEqual([transport]);
        expect(remoteCertificateFingerprints(transport)).toEqual([
          fingerprintOf(b.localDescription!.sdp),
        ]);

        // Assert: 旧 association の DataChannel は a と old の両方で closed になる。
        await oldChannelsClosed;

        // Assert: b との新しい DataChannel でデータが往復し、新しい SRTP 鍵で RTP が届く。
        const channels = await openChannelFromNewPeer(a, b, "after handover");
        await sendAndExpectData(channels.bChannel, channels.aChannel, "b to a");
        await sendAndExpectData(channels.aChannel, channels.bChannel, "a to b");
        await sendAndExpectRtp(
          aAudio,
          bTransceiver.receiver.track,
          "rtp a to b",
        );
        await sendAndExpectRtp(
          bAudio,
          await trackReceiving(aTransceiver, bTransceiver),
          "rtp b to a",
        );
      } finally {
        await peers.close();
      }
    },
  );
});
