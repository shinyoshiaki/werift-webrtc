import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { MediaStreamTrack } from "../../../src";
import {
  createAudioCodec,
  createConnectedRtpSender,
  createVideoCodec,
  sentRtpHeaders,
} from "../../fixture";
import { ext } from "../../issue/googleMeetInterop.helpers";
import {
  connectUpstream,
  packetWith,
  redAudioCodecs,
  redPayload,
} from "../../media/headerExtensionForwarding.helpers";
import { waitUntil } from "../../utils";
import {
  drawDownstream,
  drawPayload,
  PER_CONNECTION,
  UpstreamExtmaps,
  URIS,
} from "./generator";

/**
 * Header extensions of a received packet forwarded to another connection, for
 * any upstream (with BUNDLE or not, IDs per m-line, changed by renegotiation,
 * audio as RED or not)
 * and any downstream IDs, through `replaceTrack`, `sendRtp` and
 * `MediaStreamTrack.writeRtp` with `sourceHeaderExtensions`:
 *
 * - an element arrives under the ID the downstream negotiated for the URI the
 *   element has on the m-line it was received on, with its value unchanged;
 * - no value of a URI both sides negotiated is lost, and nothing else arrives
 *   but what the downstream sender writes itself;
 * - the elements not sent are those `getDroppedHeaderExtensionStats` counts;
 * - `extensions` and `info.headerExtensions` of `onReceiveRtp` name the same
 *   URIs.
 *
 * CI runs `WERIFT_HEADER_EXTENSION_FORWARDING_SEEDS` (default 100) seeds from
 * `WERIFT_HEADER_EXTENSION_FORWARDING_SEED` (default 1), each with
 * `WERIFT_HEADER_EXTENSION_FORWARDING_STEPS` (default 6) rounds of one packet
 * per m-line. Deterministic, so no retry.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_HEADER_EXTENSION_FORWARDING",
  { seeds: 100, steps: 6 },
);

const PATHS = ["replaceTrack", "sendRtp", "writeRtp"] as const;

const exercised = {
  bundled: 0,
  separate: 0,
  sameIdOtherUri: 0,
  renegotiated: 0,
  remapped: 0,
  unnegotiatedDownstream: 0,
  unknownUpstream: 0,
  audioRed: 0,
  replaceTrack: 0,
  sendRtp: 0,
  writeRtp: 0,
};

describe("header extension forwarding property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "転送した要素は受けた m-line の URI と下流の URI が一致し、両側が交渉した値は失われず、落とした数は統計と同じになる",
    ),
    async ({ seed }) => {
      // Arrange: 上流 (BUNDLE の有無、m-line ごとの ID) と、m-line ごとの下流の sender
      const rng = seededRandom(seed);
      const bundle = rng.chance(0.4);
      exercised[bundle ? "bundled" : "separate"]++;
      const kinds = Array.from({ length: rng.int(2, 4) }, () =>
        rng.pick(["audio", "video"] as const),
      );
      const audioRed = kinds.includes("audio") && rng.chance(0.4);
      if (audioRed) exercised.audioRed++;
      const codecs = audioRed
        ? { audio: redAudioCodecs(), video: [createVideoCodec()] }
        : undefined;
      const extmaps = new UpstreamExtmaps(rng, kinds.length, bundle);
      const upstream = await connectUpstream(
        kinds.map((kind, i) => ({ kind, extmap: extmaps.lines[i]! })),
        { bundle, uris: URIS, codecs },
      );
      const downstreams = await Promise.all(
        kinds.map(async (kind, line) => {
          const negotiated = drawDownstream(rng);
          const path = rng.pick(PATHS);
          exercised[path]++;
          const codec =
            kind === "audio" ? createAudioCodec() : createVideoCodec();
          const { sender, sendRtp } = createConnectedRtpSender({ kind, codec });
          sender.prepareSend({
            codecs: [codec],
            muxId: "down",
            headerExtensions: negotiated.map(({ id, uri }) => ext(uri, id)),
          });
          const source = upstream.trackOf(line);
          const local = new MediaStreamTrack({ kind });
          if (path === "replaceTrack") await sender.replaceTrack(source);
          if (path === "writeRtp") await sender.replaceTrack(local);
          source.onReceiveRtp.subscribe((rtp, _extensions, info) => {
            const options = { sourceHeaderExtensions: info?.headerExtensions };
            if (path === "sendRtp") void sender.sendRtp(rtp, options);
            if (path === "writeRtp") local.writeRtp(rtp, options);
          });
          return { negotiated, sender, sendRtp, notNegotiated: 0 };
        }),
      );
      // その m-line で一度でも交渉した ID (外した後も途中のパケットとして読める)
      const history = kinds.map(() => new Set<number>());

      try {
        for (let round = 0; round < steps; round++) {
          if (round > 0 && rng.chance(0.4)) {
            // Act: 上流が ID を変えて offer し直す
            extmaps.change();
            await upstream.negotiate(extmaps.lines);
            exercised.renegotiated++;
          }
          extmaps.lines.forEach((extmap, line) => {
            for (const { id } of extmap) history[line]!.add(id);
          });
          for (let line = 0; line < kinds.length; line++) {
            const extmap = extmaps.lines[line]!;
            const down = downstreams[line]!;
            const mid = upstream.pc.getTransceivers()[line]!.mid!;
            const elements = extmap.map(({ id, uri }) => ({
              id,
              uri: uri as string | undefined,
              payload: drawPayload(rng, uri, mid),
            }));
            // BUNDLE では他の m-line の ID も同じ接続で意味を持つので、どこにもない ID だけを使う
            const known = bundle ? history : [history[line]!];
            const unknown = [...Array(14)]
              .map((_, i) => i + 1)
              .filter((id) => !known.some((ids) => ids.has(id)));
            if (unknown.length > 0 && rng.chance(0.4)) {
              elements.push({
                id: rng.pick(unknown),
                uri: undefined,
                payload: Buffer.from([round]),
              });
              exercised.unknownUpstream++;
            }

            // Act: この m-line に 1 パケット流し、下流へ中継する
            const packet = packetWith(
              round + 1,
              elements.map(({ id, payload }) => ({ id, payload })),
            );
            if (audioRed && kinds[line] === "audio") {
              // 前の round のパケットは届いているので、冗長 block は重複として捨てられる
              const [, opus] = upstream.pc.getTransceivers()[line]!.codecs;
              packet.payload = redPayload(
                opus!.payloadType,
                round > 0
                  ? [Buffer.from("previous"), packet.payload]
                  : [packet.payload],
              );
            }
            upstream.inject(line, packet);
            await waitUntil(
              () => down.sendRtp.mock.calls.length > round,
              "the packet was not forwarded",
            );

            // Assert: 受信側の解析と対応の一覧は、この m-line の URI を指す
            const { extensions, info } = upstream.received.at(-1)!;
            for (const { id, uri } of elements) {
              const listed = info!.headerExtensions!.find((e) => e.id === id);
              expect({ id, uri: listed?.uri }).toEqual({ id, uri });
              if (uri) expect(Object.keys(extensions!)).toContain(uri);
            }
            // Assert: 両側が交渉した URI の値が、下流の ID でそのまま届き、ほかは届かない
            const ownIds = down.negotiated
              .filter(({ uri }) => PER_CONNECTION.includes(uri))
              .map(({ id }) => id);
            const expected: Record<number, string> = {};
            for (const { id, uri, payload } of elements) {
              if (uri && PER_CONNECTION.includes(uri)) continue;
              const target = down.negotiated.find((e) => e.uri === uri);
              if (!target) {
                down.notNegotiated++;
                if (uri) exercised.unnegotiatedDownstream++;
                continue;
              }
              expected[target.id] = payload.toString("hex");
              if (target.id !== id) exercised.remapped++;
            }
            const header = sentRtpHeaders(down.sendRtp).at(-1)!;
            expect(
              Object.fromEntries(
                header.extensions
                  .filter(({ id }) => !ownIds.includes(id))
                  .map(({ id, payload }) => [id, payload.toString("hex")]),
              ),
            ).toEqual(expected);
            // Assert: MID は下流の値のまま
            const midId = down.negotiated.find(
              ({ uri }) => uri === PER_CONNECTION[0],
            )?.id;
            if (midId !== undefined) {
              expect(
                header.extensions
                  .find(({ id }) => id === midId)
                  ?.payload.toString(),
              ).toBe("down");
            }
            // Assert: 落とした数は統計と同じ
            expect(down.sender.getDroppedHeaderExtensionStats()).toEqual({
              notNegotiated: down.notNegotiated,
              idCollision: 0,
              unsupportedForm: 0,
              genericProfile: 0,
            });
            if (
              extmaps.lines.some(
                (other, i) =>
                  i !== line &&
                  other.some((o) =>
                    extmap.some((e) => e.id === o.id && e.uri !== o.uri),
                  ),
              )
            ) {
              exercised.sameIdOtherUri++;
            }
          }
        }
      } finally {
        for (const { sender } of downstreams) sender.stop();
        await upstream.close();
      }
    },
  );

  test.skipIf(seedSelected)("各分岐を seed が通っている", () => {
    // Assert: BUNDLE / 非 BUNDLE、同じ ID の別の URI、再交渉、付け替え、下流・上流で未交渉の要素、audio の RED、3 つの転送方法を通っている
    for (const [name, count] of Object.entries(exercised)) {
      expect({ name, count: count > 0 }).toEqual({ name, count: true });
    }
  });
});
