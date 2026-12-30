import { createHash } from "node:crypto";
import type { AcceptFn } from "protoo-server";
import { type RTCDataChannel, RTCPeerConnection } from "../../";
import { peerConfig } from "../../fixture";

// Hands a werift peer over between a browser and another werift peer (issue #927).
// Test: e2e/tests/datachannel/handover.test.ts (issue #927)
export class datachannel_handover {
  private a?: RTCPeerConnection;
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

async function configWithOwnCertificate() {
  const { dtls: _shared, ...config } = await peerConfig;
  return config;
}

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
