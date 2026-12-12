import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";

import {
  createThirdPartySocket,
  forgedBindingRequest,
} from "../../../ice/tests/utils";
import {
  collectChannelMessages,
  connectLoopbackDataChannelPeers,
  firstIceTransport,
} from "../utils";

/**
 * SEC-01: a third party that knows only the offerer's host candidate port
 * sends one Binding Request without credentials and relays the STUN that
 * follows. The ICE agent drops the unauthenticated check (RFC 8445 §7.3), so
 * the selected pair stays on the peer and the DataChannel keeps delivering.
 */
describe("認証なしの Binding Request による経路の乗っ取り", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  test("offer 側へ認証なしの要求を送って STUN を中継しても、選択中のペアは変わらず DataChannel のメッセージはすべて届く", async () => {
    // Arrange: ループバックで接続した 2 つの RTCPeerConnection と、offer 側のポートだけを知る第三者
    const { offerer, answerer, offererChannel, answererChannel } =
      await connectLoopbackDataChannelPeers();
    cleanups.push(() => Promise.all([offerer.close(), answerer.close()]));
    const victim = firstIceTransport(offerer).connection;
    const peer = firstIceTransport(answerer).connection;
    const selectedBefore = victim.nominated!.remoteAddr;
    const attacker = await createThirdPartySocket(victim, { relayTo: peer });
    cleanups.push(attacker.close);

    // Act: USERNAME="x"、PRIORITY=0xffffffff、MESSAGE-INTEGRITY なしの要求を 1 個送り、
    // 中継が進む時間を置いてから 20 通送る
    await attacker.send(forgedBindingRequest());
    await setTimeout(3000);
    const received = collectChannelMessages(answererChannel, 20);
    for (let i = 0; i < 20; i++) offererChannel.send(`message-${i}`);

    // Assert: 20 通すべて届き、選択中のペアは元のまま、offer 側は第三者へ何も送らない
    expect(await received).toHaveLength(20);
    expect(victim.nominated!.remoteAddr).toEqual(selectedBefore);
    expect(victim.nominated!.remoteCandidate.type).toBe("host");
    expect(attacker.fromVictim).toHaveLength(0);
  });
});
