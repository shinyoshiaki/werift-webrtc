import { createHash } from "node:crypto";
import type { AcceptFn } from "protoo-server";
import { type RTCDataChannel, RTCPeerConnection } from "../../";
import { peerConfig } from "../../fixture";

/**
 * Handover to a peer with another certificate (issue #927, RFC 8842
 * section 3.1): werift `a` replaces the DTLS association on the same
 * transport when an answer changes the fingerprint and the ICE credentials.
 *
 * `datachannel_handover_from_browser` (the browser is the old peer):
 * - `init` / `candidate` / `answer`: `a` offers a DataChannel to the browser.
 * - `handover`: `a` restarts ICE and takes the answer of an in-process werift
 *   `b` with its own certificate; resolves once a new DataChannel carries a
 *   message from `a` to `b`. The browser checks what the old association's
 *   SCTP ABORT and close_notify did on its side.
 *
 * `datachannel_handover_to_browser` (the browser is the new peer):
 * - `init`: `a` connects to an in-process werift `old` with its own
 *   certificate, then returns its ICE restart offer for the browser.
 * - `candidate`: browser candidates, held until the browser's answer is set
 *   (before it `a` still knows only `old`'s ICE credentials).
 * - `answer`: `a` takes the browser's answer, then opens DataChannel
 *   "after" and sends "hello from a" once it is open.
 * - `result`: the old peer's and `a`'s states after the handover.
 */
export class datachannel_handover {
  private a?: RTCPeerConnection;
  /** `a`'s DataChannel of the first association (browser = old peer). */
  private aChannel?: RTCDataChannel;
  private others: RTCPeerConnection[] = [];
  private oldChannel?: RTCDataChannel;
  private oldPeer?: RTCPeerConnection;
  private browserFingerprint?: string;
  private answerApplied = false;
  private pendingCandidates: unknown[] = [];

  private readonly browserIs: "old" | "new";

  constructor(browserIs: "old" | "new") {
    this.browserIs = browserIs;
  }

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        // A retried test reuses this handler: start from a clean state.
        await this.close();
        this.answerApplied = false;
        this.pendingCandidates = [];
        if (this.browserIs === "old") {
          this.a = new RTCPeerConnection(await peerConfig);
          this.aChannel = this.a.createDataChannel("dc");
          await this.a.setLocalDescription(await this.a.createOffer());
          this.answerApplied = true;
          accept(this.a.localDescription);
        } else {
          accept(await this.connectToOldPeerAndOfferHandover());
        }
        break;
      case "candidate":
        if (!payload) {
          accept({});
          break;
        }
        if (this.answerApplied) {
          await this.a!.addIceCandidate(payload).catch(() => {});
        } else {
          this.pendingCandidates.push(payload);
        }
        accept({});
        break;
      case "answer":
        if (this.browserIs === "old") {
          await this.a!.setRemoteDescription(payload);
          accept({});
        } else {
          await this.takeBrowserAnswer(payload);
          accept({});
        }
        break;
      case "handover":
        accept(await this.handoverToWeriftPeer());
        break;
      case "result":
        accept(await this.handoverResult());
        break;
      case "done":
        await this.close();
        accept({});
        break;
    }
  }

  /** `a` hands over from the browser to an in-process werift `b`. */
  private async handoverToWeriftPeer() {
    const a = this.a!;
    const oldChannel = this.aChannel;
    const b = new RTCPeerConnection(await configWithOwnCertificate());
    this.others.push(b);
    const bChannel = new Promise<RTCDataChannel>((resolve) =>
      b.onDataChannel.subscribe((channel) => {
        if (channel.label === "after") resolve(channel);
      }),
    );

    a.restartIce();
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);

    const after = a.createDataChannel("after");
    await after.stateChanged.watch((state) => state === "open");
    const received = (await bChannel).onMessage.watch(() => true);
    after.send("hello from a");
    const [message] = await received;
    return {
      aDtlsState: a.sctpTransport!.dtlsTransport.state,
      oldChannelState: oldChannel?.readyState,
      message: message.toString(),
      remoteCertificateIsB:
        fingerprintOfRemoteCertificate(a) ===
        fingerprintOfSdp(b.localDescription!.sdp),
    };
  }

  /** Arrange of `datachannel_handover_to_browser`: `a` ↔ `old`, then the handover offer. */
  private async connectToOldPeerAndOfferHandover() {
    const a = new RTCPeerConnection(await peerConfig);
    const old = new RTCPeerConnection(await configWithOwnCertificate());
    this.a = a;
    this.oldPeer = old;
    this.others.push(old);
    const aChannel = a.createDataChannel("dc");
    const oldChannel = new Promise<RTCDataChannel>((resolve) =>
      old.onDataChannel.subscribe(resolve),
    );
    await a.setLocalDescription(await a.createOffer());
    await old.setRemoteDescription(a.localDescription!);
    await old.setLocalDescription(await old.createAnswer());
    await a.setRemoteDescription(old.localDescription!);
    this.oldChannel = await oldChannel;
    await aChannel.stateChanged.watch((state) => state === "open");
    if (this.oldChannel.readyState !== "open") {
      await this.oldChannel.stateChanged.watch((state) => state === "open");
    }

    a.restartIce();
    await a.setLocalDescription(await a.createOffer());
    return a.localDescription;
  }

  private async takeBrowserAnswer(answer: { type: "answer"; sdp: string }) {
    const a = this.a!;
    this.browserFingerprint = fingerprintOfSdp(answer.sdp);
    await a.setRemoteDescription(answer);
    this.answerApplied = true;
    for (const candidate of this.pendingCandidates.splice(0)) {
      await a.addIceCandidate(candidate as any).catch(() => {});
    }
    const after = a.createDataChannel("after");
    after.stateChanged
      .watch((state) => state === "open")
      .then(() => after.send("hello from a"))
      .catch(() => {});
  }

  private async handoverResult() {
    const a = this.a!;
    const oldDtls = this.oldPeer!.sctpTransport!.dtlsTransport;
    await waitFor(() => this.oldChannel!.readyState === "closed");
    await waitFor(() => oldDtls.state === "closed");
    await waitFor(() => a.sctpTransport!.dtlsTransport.state === "connected");
    return {
      oldChannelState: this.oldChannel!.readyState,
      oldDtlsState: oldDtls.state,
      aDtlsState: a.sctpTransport!.dtlsTransport.state,
      remoteCertificateIsBrowser:
        fingerprintOfRemoteCertificate(a) === this.browserFingerprint,
    };
  }

  private async close() {
    await Promise.all(
      [this.a, ...this.others].map((pc) => pc?.close().catch(() => {})),
    );
    this.a = undefined;
    this.others = [];
  }
}

/** The fixture's config with a certificate of this peer only (handover needs another fingerprint). */
async function configWithOwnCertificate() {
  const { dtls: _shared, ...config } = await peerConfig;
  return config;
}

/** SHA-256 fingerprint of the certificate `pc`'s DTLS transport authenticated. */
function fingerprintOfRemoteCertificate(pc: RTCPeerConnection) {
  const [certificate] = pc.sctpTransport!.dtlsTransport.getRemoteCertificates();
  if (!certificate) return undefined;
  return createHash("sha256")
    .update(Buffer.from(certificate))
    .digest("hex")
    .toUpperCase()
    .match(/../g)!
    .join(":");
}

/** The SHA-256 `a=fingerprint` of an SDP. */
function fingerprintOfSdp(sdp: string) {
  return /a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/i.exec(sdp)?.[1].toUpperCase();
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
