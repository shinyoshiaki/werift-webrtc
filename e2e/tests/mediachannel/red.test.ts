/* eslint-disable @typescript-eslint/ban-ts-comment */
import "buffer";
import { Red } from "werift-rtp";
import { firefoxUnsupported, itSkipOnFirefox, peer, sleep } from "../fixture";

describe("mediachannel_red", () => {
  const itRed = itSkipOnFirefox(firefoxUnsupported.encodedStreams);

  const receiverTransform = (
    receiver: RTCRtpReceiver,
    expectPT: number,
    done: () => void,
  ) => {
    const receiverStreams = (receiver as any).createEncodedStreams();
    const readableStream = receiverStreams.readable;
    const writableStream = receiverStreams.writable;
    let fullRedundancyFrames = 0;
    let finished = false;
    const transformStream = new TransformStream({
      transform: (encodedFrame, controller) => {
        // Assert: 各 RED パケットは 1〜3 ブロック（冗長 0〜2）で、全ブロックが期待する PT を持つ
        // 到着順は再送で前のパケットが再来することがあるため、連番のブロック数は前提にしない
        const data = encodedFrame.data;
        const red = Red.deSerialize(Buffer.from(data));
        expect(red.blocks.length).toBeGreaterThanOrEqual(1);
        expect(red.blocks.length).toBeLessThanOrEqual(3);
        for (const payload of red.blocks) {
          expect(payload.blockPT).toBe(expectPT);
        }
        // Act: 冗長 2（3 ブロック）のパケットを 2 つ受け取ったら完了する
        if (red.blocks.length === 3) {
          fullRedundancyFrames++;
          if (fullRedundancyFrames === 2 && !finished) {
            finished = true;
            done();
          }
        }
        controller.enqueue(encodedFrame);
      },
    });
    readableStream.pipeThrough(transformStream).pipeTo(writableStream);
  };

  const mediachannel_red_client_answer = "mediachannel_red_client_answer";
  itRed(
    mediachannel_red_client_answer,
    async () =>
      new Promise<void>(async (done) => {
        if (!peer.connected) await new Promise<void>((r) => peer.on("open", r));
        await sleep(100);

        const pc = new RTCPeerConnection({
          //@ts-expect-error
          encodedInsertableStreams: true,
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        pc.onicecandidate = ({ candidate }) => {
          peer
            .request(mediachannel_red_client_answer, {
              type: "candidate",
              payload: candidate,
            })
            .catch(() => {});
        };
        pc.ontrack = async (ev) => {
          const receiver = ev.receiver;
          receiverTransform(receiver, 97, async () => {
            await peer
              .request(mediachannel_red_client_answer, { type: "done" })
              .catch(() => {});
            pc.close();
            done();
          });
        };

        const offer = await peer.request(mediachannel_red_client_answer, {
          type: "init",
        });
        await pc.setRemoteDescription(offer);
        await pc.setLocalDescription(await pc.createAnswer());

        peer
          .request(mediachannel_red_client_answer, {
            type: "answer",
            payload: pc.localDescription,
          })
          .catch(() => {});
      }),
  );

  const mediachannel_red_client_offer = "mediachannel_red_client_offer";
  itRed(
    mediachannel_red_client_offer,
    async () =>
      new Promise<void>(async (done) => {
        if (!peer.connected) await new Promise<void>((r) => peer.on("open", r));
        await sleep(100);

        await peer.request(mediachannel_red_client_offer, { type: "init" });

        const pc = new RTCPeerConnection({
          //@ts-expect-error
          encodedInsertableStreams: true,
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        pc.ontrack = async (ev) => {
          const receiver = ev.receiver;
          receiverTransform(receiver, 111, async () => {
            await peer
              .request(mediachannel_red_client_offer, { type: "done" })
              .catch(() => {});
            pc.close();
            done();
          });
        };
        pc.onicecandidate = ({ candidate }) => {
          peer
            .request(mediachannel_red_client_offer, {
              type: "candidate",
              payload: candidate,
            })
            .catch(() => {});
        };

        const transceiver = pc.addTransceiver("audio", {
          direction: "recvonly",
        });

        const { codecs } = RTCRtpSender.getCapabilities("audio")!;
        (transceiver as any).setCodecPreferences([
          codecs.find((c) => c.mimeType.includes("red")),
          ...codecs,
        ]);

        await pc.setLocalDescription(await pc.createOffer());
        const answer = await peer.request(mediachannel_red_client_offer, {
          type: "offer",
          payload: pc.localDescription,
        });
        await pc.setRemoteDescription(answer);
      }),
  );
});
