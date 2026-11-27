## Problem / downstream evidence

[Sansad Showdown Bot commit 7fff388 (2026-11-21)](https://github.com/badman99dev/sansadshowdown-bot/commit/7fff388c2001a3514375d2429b2e39bdfd88a3ab) reports **13–25 seconds** spent waiting for `setLocalDescription()` against the game's ICE servers, although usable ICE candidates reportedly appeared in under a second. The downstream application:
- Tunes `iceStunGatherTimeout: 1` and `iceTurnConnectTimeout: 3`;
- Calls `pc.setLocalDescription(offer).catch(...)` **without awaiting**;
- Polls collected `onicecandidate` events, then sends an early SDP to signaling.

This achieves faster first-offer publication but relies on timing/polling and can hide errors. Shortening global gathering/connect timeouts may also discard TURN fallback candidates that arrive later.

## Verified on current `develop`

`packages/webrtc/src/peerConnection.ts` applies a local description, calls `markDescriptionApplied()`, then **awaits `this.gatherCandidates()`** before `setLocalDescription()` resolves. The gathered candidates/events exist, but the public operation's Promise is tied to complete gathering.

Current configuration already exposes `iceStunGatherTimeout` (default ~5 seconds; PR #670) and `iceTurnConnectTimeout` (default ~8 seconds; PR #703). These are valid ways to cap particular waits, **not a way to let a Trickle ICE caller await local SDP application without awaiting all optional server candidates**.

Related earlier #215 (“trickle candidates”) was closed in 2022, with a comment recommending that callers do **not await** `setLocalDescription()` to trickle. This proposal is specifically for a robust, explicit non-blocking API that lets callers await applied state and handle failures; it does **not** ask to reimplement `onicecandidate` or re-open #215.

## Proposed improvement

Provide an explicit, backward-compatible opt-in policy for Trickle ICE, for example `iceGatheringCompletion: "blocking" | "background"` (name/API TBD; preserve existing default):

- In **background/trickle mode**, resolve `setLocalDescription()` once the description is valid, locally applied and signaling state/ICE credentials are usable. Continue STUN/TURN candidate gathering asynchronously; emit `onicecandidate` and final end-of-candidates in order.
- Allow a caller to **await** `setLocalDescription()`, then send the initial SDP immediately and trickle later candidates to the remote peer via the usual signaling path. Ensure the returned/local SDP has stable ICE ufrag/pwd, fingerprint, m-lines, and usable initially available host candidates according to the chosen semantics; define behavior when there are no candidates yet.
- Keep a clear, separately awaitable **gathering completion** mechanism for non-trickle peers (existing `iceGatheringStateChange` or a helper); keep the existing blocking behavior by default for code assuming a fully gathered SDP.
- Do not cancel or prematurely time out slow TURN relay gathering merely because the early SDP was sent. Late TURN candidates must be paired with remote candidates (see fixed #717 / PR #765).
- Correctly manage operation queue, error propagation (`icecandidateerror`), close, rollback, ICE restart and generation scoping; avoid late candidates leaking into a replaced/closed description.
- Consider whether the W3C-style behavior should become the long-term default, but treat that as a separate compatibility decision.

## Regression / acceptance tests

1. Deterministic slow/unresponsive STUN/TURN (13–25 s simulated): in opt-in mode, `await setLocalDescription(offer)` resolves after SDP application, without waiting for those servers; the gathering continues and terminates normally.
2. Host candidates, delayed srflx/relay candidates and end-of-candidates emit in a valid order; the remote browser/Pion peer can connect via a **late relay** candidate.
3. Blocking (legacy/non-trickle) mode retains fully gathered SDP semantics.
4. `setLocalDescription` validation errors propagate to awaiting callers; later asynchronous gathering failures surface through proper events, without unhandled rejections.
5. Close/rollback/ICE restart in mid-gathering neither leaks resources nor emits stale-generation candidates.
6. Confirm no duplicate offer/answer SDP mutations, no negotiation/description-operation queue deadlock.

## References
- Downstream implementation: https://github.com/badman99dev/sansadshowdown-bot/commit/7fff388c2001a3514375d2429b2e39bdfd88a3ab
- Source: https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/webrtc/src/peerConnection.ts
- Prior mitigations: #215 (closed), #717 / PR #765, PR #670, PR #703.