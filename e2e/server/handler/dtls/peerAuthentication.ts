import type { AcceptFn } from "protoo-server";
import type { PeerConfig } from "../..";
import { RTCPeerConnection } from "../..";
import { peerConfigWithDtls } from "../../fixture";
import { collectWeriftDtlsDiagnostics } from "./diagnostics";

type PeerAuthentication = NonNullable<
  NonNullable<PeerConfig["dtls"]>["experimentalPeerAuthentication"]
>;

/**
 * werift with an experimental `dtls.experimentalPeerAuthentication`, as offerer (`init`
 * without a description) or answerer. An error of applying or creating a
 * description is returned as `error`: the test checks that werift refuses.
 */
export class dtls_peer_authentication {
  private pc?: RTCPeerConnection;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        accept(await reportError(() => this.init(payload)));
        break;
      case "candidate":
        accept(await reportError(() => this.pc!.addIceCandidate(payload)));
        break;
      case "answer":
        accept(await reportError(() => this.pc!.setRemoteDescription(payload)));
        break;
      case "stats":
        accept(await collectWeriftDtlsDiagnostics(this.pc));
        break;
      case "close":
        await this.pc?.close();
        accept({});
        break;
    }
  }

  private async init(payload: {
    peerAuthentication: PeerAuthentication;
    description?: { type: "offer"; sdp: string };
  }) {
    await this.pc?.close();
    const config = await peerConfigWithDtls({
      protocolVersions: ["1.3"],
      keyExchange: "hybrid-preferred",
    });
    // The harness' shared ECDSA key is not a certificate of these modes
    const { keys: _ecdsa, ...dtls } = config.dtls!;
    const { peerAuthentication, description } = payload;
    this.pc = new RTCPeerConnection({
      ...config,
      dtls: { ...dtls, experimentalPeerAuthentication: peerAuthentication },
    });
    if (description) {
      this.pc.onDataChannel.subscribe((dc) => {
        dc.onMessage.subscribe((msg) => dc.send(msg + "pong"));
      });
      await this.pc.setRemoteDescription(description);
      await this.pc.setLocalDescription(await this.pc.createAnswer());
    } else {
      const dc = this.pc.createDataChannel("dc");
      dc.onMessage.subscribe((msg) => dc.send(msg + "pong"));
      await this.pc.setLocalDescription(await this.pc.createOffer());
    }
    return { description: this.pc.localDescription };
  }
}

async function reportError(run: () => Promise<unknown>) {
  try {
    return (await run()) ?? {};
  } catch (error) {
    return { error: String(error) };
  }
}
