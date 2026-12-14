import type { AcceptFn } from "protoo-server";
import { RTCPeerConnection } from "../..";
import { peerConfig } from "../../fixture";

export class datachannel_answer {
  pc!: RTCPeerConnection;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        {
          this.pc = new RTCPeerConnection(await peerConfig);
          const dc = this.pc.createDataChannel("dc");
          dc.onMessage.subscribe((msg) => {
            dc.send(msg + "pong");
          });
          await this.pc.setLocalDescription(await this.pc.createOffer());
          accept(this.pc.localDescription);
        }
        break;
      case "candidate":
        {
          await this.pc.addIceCandidate(payload);
          accept({});
        }
        break;
      case "answer":
        {
          await this.pc.setRemoteDescription(payload);
          accept({});
        }
        break;
    }
  }
}

export class datachannel_offer {
  pc!: RTCPeerConnection;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        {
          this.pc = new RTCPeerConnection(await peerConfig);
          await this.pc.setRemoteDescription(payload);
          await this.pc.setLocalDescription(await this.pc.createAnswer());

          this.pc.onDataChannel.subscribe((dc) => {
            dc.onMessage.subscribe((msg) => {
              dc.send(msg + "pong");
            });
          });

          accept(this.pc.localDescription);
        }
        break;
      case "candidate":
        {
          await this.pc.addIceCandidate(payload);
          accept({});
        }
        break;
    }
  }
}

export class datachannel_binary_echo {
  pc!: RTCPeerConnection;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init": {
        this.pc = new RTCPeerConnection(await peerConfig);
        await this.pc.setRemoteDescription(payload);
        await this.pc.setLocalDescription(await this.pc.createAnswer());

        this.pc.onDataChannel.subscribe((dc) => {
          dc.onMessage.subscribe((message) => dc.send(message));
        });

        accept(this.pc.localDescription);
        break;
      }
      case "candidate": {
        await this.pc.addIceCandidate(payload);
        accept({});
        break;
      }
    }
  }
}

/**
 * RFC 8832 section 6: werift creates (and announces) an unordered channel;
 * the browser sends a burst from `ondatachannel`, which may overtake werift's
 * DATA_CHANNEL_ACK. werift records its notifications and, once every message
 * arrived, reports them on the channel.
 */
export class datachannel_early_message {
  pc!: RTCPeerConnection;

  async exec(type: string, payload: any, accept: AcceptFn) {
    switch (type) {
      case "init":
        {
          const { count } = payload as { count: number };
          this.pc = new RTCPeerConnection(await peerConfig);
          const dc = this.pc.createDataChannel("early", { ordered: false });
          const events: string[] = [];
          dc.stateChange.subscribe((state) => events.push(`state:${state}`));
          dc.addEventListener("open", () => events.push("open"));
          dc.onMessage.subscribe(() => {
            events.push(`message:${dc.readyState}`);
            if (dc.messagesReceived < count) return;
            dc.send(
              JSON.stringify({ events, messagesReceived: dc.messagesReceived }),
            );
          });
          await this.pc.setLocalDescription(await this.pc.createOffer());
          accept(this.pc.localDescription);
        }
        break;
      case "candidate":
        {
          await this.pc.addIceCandidate(payload);
          accept({});
        }
        break;
      case "answer":
        {
          await this.pc.setRemoteDescription(payload);
          accept({});
        }
        break;
      case "done":
        {
          await this.pc?.close();
          accept({});
        }
        break;
    }
  }
}
