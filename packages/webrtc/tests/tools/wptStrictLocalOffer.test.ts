import { describe, expect, test } from "vitest";

import { RTCPeerConnection } from "../../src";
import { StrictLocalOfferCheck } from "../../tools/wpt-runner/strictLocalOffer";
import { createLocalPeerConnection } from "../utils";

/**
 * The WPT wrapper's strict `[[LastCreatedOffer]]` check
 * (tools/wpt-runner/strictLocalOffer.ts): werift accepts a modified local
 * offer, upstream WPT expects W3C's InvalidModificationError.
 */
describe("WPT strict local offer check", () => {
  async function arrange() {
    const pc = createLocalPeerConnection();
    pc.addTransceiver("audio");
    const check = new StrictLocalOfferCheck();
    const offer = await pc.createOffer();
    check.recordCreatedOffer(offer.sdp);
    return { pc, check, offer };
  }

  test("the last created offer passes and a modified one is rejected", async () => {
    const { pc, check, offer } = await arrange();
    try {
      const modified = offer.sdp.replace(
        "a=sendrecv",
        "a=sendrecv\r\na=x-munged",
      );

      // Act: 作った offer と書き換えた offer を確かめる
      const created = check.rejection({ type: "offer", sdp: offer.sdp });
      const munged = check.rejection({ type: "offer", sdp: modified });

      // Assert: 作った offer は通り、書き換えた offer は W3C どおり InvalidModificationError
      expect(created).toBeUndefined();
      expect(munged).toBeInstanceOf(DOMException);
      expect(munged?.name).toBe("InvalidModificationError");
    } finally {
      await pc.close();
    }
  });

  test("an earlier created offer is rejected once a newer one exists", async () => {
    const { pc, check, offer } = await arrange();
    try {
      const newer = await pc.createOffer();
      check.recordCreatedOffer(newer.sdp);

      // Act: 前に作った offer を確かめる
      const rejection = check.rejection(offer);

      // Assert: 最新でない offer は拒否する
      expect(rejection?.name).toBe("InvalidModificationError");
    } finally {
      await pc.close();
    }
  });

  test.each([
    { name: "an implicit setLocalDescription()", description: undefined },
    { name: "an offer without SDP", description: { type: "offer" } },
    {
      name: "an offer with empty SDP",
      description: { type: "offer", sdp: "" },
    },
    { name: "an answer", description: { type: "answer", sdp: "v=0\r\n" } },
    { name: "a rollback", description: { type: "rollback" } },
  ])("$name is not checked", async ({ description }) => {
    const { pc, check } = await arrange();
    try {
      // Act: SDP を比べない setLocalDescription の引数を確かめる
      const rejection = check.rejection(description);

      // Assert: 拒否しない
      expect(rejection).toBeUndefined();
    } finally {
      await pc.close();
    }
  });

  test("a closed connection is not checked, so werift's InvalidStateError comes first", async () => {
    const { pc, check, offer } = await arrange();
    await pc.close();
    const modified = offer.sdp.replace(
      "a=sendrecv",
      "a=sendrecv\r\na=x-munged",
    );

    // Act: closed の接続で書き換えた offer を確かめ、werift に適用する
    const rejection = check.rejection(
      { type: "offer", sdp: modified },
      pc.signalingState,
    );
    const result = pc.setLocalDescription({ type: "offer", sdp: modified });

    // Assert: check は拒否せず、werift が W3C どおり InvalidStateError で拒否する
    expect(rejection).toBeUndefined();
    await expect(result).rejects.toMatchObject({ name: "InvalidStateError" });
  });

  test("werift itself applies the offer the check rejects", async () => {
    const { pc, check, offer } = await arrange();
    try {
      const modified = offer.sdp.replace(
        "a=sendrecv",
        "a=sendrecv\r\na=x-munged",
      );
      expect(check.rejection({ type: "offer", sdp: modified })).toBeDefined();

      // Act: 同じ offer を werift に直接適用する
      await pc.setLocalDescription({ type: "offer", sdp: modified });

      // Assert: werift は書き換えた offer を受け付ける (W3C からの意図的な逸脱)
      expect(pc.signalingState).toBe("have-local-offer");
      expect(pc).toBeInstanceOf(RTCPeerConnection);
    } finally {
      await pc.close();
    }
  });
});
