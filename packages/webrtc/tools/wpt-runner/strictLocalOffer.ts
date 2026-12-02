/**
 * The W3C `[[LastCreatedOffer]]` check of `setLocalDescription()`, for the
 * upstream WPT run only. werift accepts a modified ("munged") local offer on
 * purpose (src/negotiation/offerMunging.ts, an intentional deviation from
 * W3C, see docs/browser-api-compatibility.md), so the WPT wrapper restores
 * the strict behavior the upstream tests expect (root AGENTS.md Do 5): an
 * offer whose SDP is not the one the connection's last `createOffer()`
 * returned is rejected with `InvalidModificationError`.
 *
 * One instance per connection (a field of the WPT `RTCPeerConnection`
 * wrapper): it compares with the SDP that connection's last `createOffer()`
 * returned, as werift did before the deviation. An offer without SDP (the
 * implicit `setLocalDescription()`) is not checked.
 */
export class StrictLocalOfferCheck {
  private lastCreatedOfferSdp?: string;

  /** Records the SDP `createOffer()` returned. */
  recordCreatedOffer(sdp: string) {
    this.lastCreatedOfferSdp = sdp;
  }

  /**
   * The rejection W3C gives `setLocalDescription(description)`, or
   * `undefined` when werift may apply it.
   */
  rejection(description: unknown): DOMException | undefined {
    if (description == null || typeof description !== "object") {
      return undefined;
    }
    const { type, sdp } = description as { type?: unknown; sdp?: unknown };
    if (type !== "offer" || typeof sdp !== "string" || sdp === "") {
      return undefined;
    }
    if (sdp === this.lastCreatedOfferSdp) {
      return undefined;
    }
    return new DOMException(
      "setLocalDescription must use the latest created offer",
      "InvalidModificationError",
    );
  }
}
