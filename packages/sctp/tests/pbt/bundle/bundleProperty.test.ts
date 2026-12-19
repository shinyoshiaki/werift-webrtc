import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  bundleChunks,
  isUnbundledChunkType,
  orderedControlChunks,
} from "../../../src/bundle";
import { CONTROL_TYPES, drawBundleInput, type Item } from "./generator";

/**
 * SCTP bundling property (`bundleChunks`, RFC 9260 §6.10 / §5.1): for random
 * transmissions (capacity, control chunks, DATA chunks, `firstPacketOnly`)
 *
 * - every packet stays within the capacity, except a first packet whose
 *   control chunks alone exceed it and a packet of one oversized chunk;
 * - no packet is empty;
 * - every input chunk appears exactly once, in input order (controls in the
 *   order COOKIE ECHO / COOKIE ACK, SACK, FORWARD-TSN, RE-CONFIG, then DATA),
 *   across the packets and then `rest`;
 * - control chunks are only in the first packet, and a COOKIE chunk is its
 *   first chunk;
 * - with `firstPacketOnly` there is exactly one packet;
 * - INIT / INIT ACK / SHUTDOWN COMPLETE are alone in their packet;
 * - a single chunk is a single packet of that chunk (as without bundling);
 * - a DATA chunk only starts a new packet when it would not fit the previous
 *   one (packets are filled greedily).
 *
 * CI runs `WERIFT_SCTP_BUNDLE_SEEDS` (default 500) seeds from
 * `WERIFT_SCTP_BUNDLE_SEED` (default 1). A failing title prints the replay
 * environment.
 */
describe("sctp chunk bundling (property)", propertyOptions(), () => {
  const { cases, replay, title, seedSelected } = propertySeeds(
    "WERIFT_SCTP_BUNDLE",
    { seeds: 500 },
  );
  const coverage = {
    multiPacket: 0,
    rest: 0,
    unbundled: 0,
    oversizedControls: 0,
    single: 0,
  };

  test.each(cases)(
    title("packs every chunk once, in order, within the packet limit"),
    ({ seed }) => {
      // Arrange: 乱数で 1 回分の送信（上限、制御チャンク、DATA）を作る
      const input = drawBundleInput(seededRandom(seed));
      const controls = orderedControlChunks(input.control);
      const all = [...controls, ...input.data];
      const message = `${replay(seed)} input=${JSON.stringify(input)}`;

      // Act: パケットに分ける
      const { packets, rest } = bundleChunks(input);

      // Assert: 入力のチャンクが packets → rest の順にちょうど 1 回ずつ現れる
      const ids = [...packets.flat(), ...rest].map((item) => item.id);
      expect(ids, message).toEqual(all.map((item) => item.id));
      // Assert: 空のパケットはない
      expect(
        packets.every((packet) => packet.length > 0),
        message,
      ).toBe(true);
      // Assert: 上限を超えるのは、制御チャンクだけで超える先頭パケットか、
      // 1 チャンクだけのパケットに限る
      const controlSize = controls.reduce((sum, item) => sum + item.size, 0);
      packets.forEach((packet, index) => {
        const size = packet.reduce((sum, item) => sum + item.size, 0);
        if (size <= input.capacity) return;
        const onlyControls =
          index === 0 &&
          controlSize > input.capacity &&
          packet.length === controls.length;
        expect(onlyControls || packet.length === 1, message).toBe(true);
      });
      // Assert: 制御チャンクは先頭パケットにだけ、決まった順で入る
      const controlIds = new Set(controls.map((item) => item.id));
      packets.slice(1).forEach((packet) => {
        expect(
          packet.some((item) => controlIds.has(item.id)),
          message,
        ).toBe(false);
      });
      if (controls.length > 0) {
        expect(
          packets[0].slice(0, controls.length).map((item) => item.id),
          message,
        ).toEqual(controls.map((item) => item.id));
      }
      // Assert: COOKIE チャンクは入っていれば先頭パケットの先頭
      if (input.control?.cookie) {
        expect(packets[0][0], message).toBe(input.control.cookie);
        expect(CONTROL_TYPES.cookie as readonly number[]).toContain(
          packets[0][0].type,
        );
      }
      // Assert: firstPacketOnly ならパケットは 1 つ（入力があれば）
      if (input.firstPacketOnly) {
        expect(packets.length, message).toBe(all.length > 0 ? 1 : 0);
      } else {
        expect(rest, message).toEqual([]);
      }
      // Assert: INIT / INIT ACK / SHUTDOWN COMPLETE は単独のパケット
      for (const packet of packets) {
        if (packet.some((item) => isUnbundledChunkType(item.type))) {
          expect(packet.length, message).toBe(1);
        }
      }
      // Assert: 1 チャンクなら変更前と同じく 1 チャンク 1 パケット
      if (all.length === 1) {
        expect(packets, message).toEqual([[all[0]]]);
      }
      // Assert: 次のパケットを始めた DATA は、前のパケットに入らなかったもの
      for (let i = 1; i < packets.length; i++) {
        const previous = packets[i - 1];
        const head = packets[i][0];
        const previousSize = previous.reduce((sum, item) => sum + item.size, 0);
        const wouldFit =
          !isUnbundledChunkType(head.type) &&
          !previous.some((item) => isUnbundledChunkType(item.type)) &&
          !(i === 1 && controlSize > input.capacity) &&
          previousSize + head.size <= input.capacity;
        expect(wouldFit, message).toBe(false);
      }

      // 網羅の記録
      if (packets.length > 1) coverage.multiPacket++;
      if (rest.length > 0) coverage.rest++;
      if (all.some((item: Item) => isUnbundledChunkType(item.type))) {
        coverage.unbundled++;
      }
      if (controlSize > input.capacity) coverage.oversizedControls++;
      if (all.length === 1) coverage.single++;
    },
  );

  test.skipIf(seedSelected)(
    "the seeds cover several packets, rest, unbundled chunks, oversized controls and single chunks",
    () => {
      // Assert: 既定のシードで各性質の前提が少なくとも 1 回は成り立つ
      expect(coverage.multiPacket).toBeGreaterThan(0);
      expect(coverage.rest).toBeGreaterThan(0);
      expect(coverage.unbundled).toBeGreaterThan(0);
      expect(coverage.oversizedControls).toBeGreaterThan(0);
      expect(coverage.single).toBeGreaterThan(0);
    },
  );
});
