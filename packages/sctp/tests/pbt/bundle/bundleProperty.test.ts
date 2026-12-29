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
 * - every packet stays within the capacity, except a packet of one oversized
 *   chunk (control chunks that each fit are never packed over it);
 * - no packet is empty;
 * - every input chunk appears exactly once: each control chunk in the first
 *   packet or in `deferredControl`, both in the order COOKIE ECHO / COOKIE
 *   ACK, SACK, FORWARD-TSN, RE-CONFIG; the DATA chunks in input order across
 *   the packets and then `rest`;
 * - a control chunk is deferred only when it does not fit next to the
 *   control chunks taken before it, and the first one is always taken;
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
    deferredControl: 0,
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
      const { packets, rest, deferredControl } = bundleChunks(input);

      // Assert: 制御チャンクは先頭パケットの先頭か deferredControl にちょうど 1 回ずつ、
      // どちらも決まった順で現れる
      const controlIds = new Set(controls.map((item) => item.id));
      const firstControls = (packets[0] ?? []).filter((item) =>
        controlIds.has(item.id),
      );
      expect(
        [...firstControls, ...deferredControl]
          .map((item) => item.id)
          .sort((x, y) => x - y),
        message,
      ).toEqual(controls.map((item) => item.id).sort((x, y) => x - y));
      const order = (item: Item) => controls.indexOf(item);
      for (const list of [firstControls, deferredControl]) {
        expect(
          list.every((item, i) => i === 0 || order(list[i - 1]) < order(item)),
          message,
        ).toBe(true);
      }
      if (firstControls.length > 0) {
        expect(
          packets[0].slice(0, firstControls.length).map((item) => item.id),
          message,
        ).toEqual(firstControls.map((item) => item.id));
      }
      // Assert: 先頭の制御チャンクは必ず入り、後回しになるのは、それより前に入った
      // 制御チャンクの隣に収まらなかったものだけ
      if (controls.length > 0) {
        expect(firstControls[0], message).toBe(controls[0]);
      }
      for (const deferred of deferredControl) {
        const before = firstControls
          .filter((item) => order(item) < order(deferred))
          .reduce((sum, item) => sum + item.size, 0);
        expect(before + deferred.size, message).toBeGreaterThan(input.capacity);
      }
      // Assert: DATA が packets → rest の順にちょうど 1 回ずつ、入力順で現れる
      const dataIds = [...packets.flat(), ...rest]
        .filter((item) => !controlIds.has(item.id))
        .map((item) => item.id);
      expect(dataIds, message).toEqual(input.data.map((item) => item.id));
      // Assert: 空のパケットはない
      expect(
        packets.every((packet) => packet.length > 0),
        message,
      ).toBe(true);
      // Assert: 上限を超えるのは 1 チャンクだけのパケットに限る（個別に収まる複数の
      // 制御チャンクで上限を超えない）
      packets.forEach((packet) => {
        const size = packet.reduce((sum, item) => sum + item.size, 0);
        if (size <= input.capacity) return;
        expect(packet.length, message).toBe(1);
      });
      // Assert: 制御チャンクは先頭パケットにだけ入る
      packets.slice(1).forEach((packet) => {
        expect(
          packet.some((item) => controlIds.has(item.id)),
          message,
        ).toBe(false);
      });
      // Assert: COOKIE チャンクは入っていれば先頭パケットの先頭
      if (input.control?.cookie) {
        expect(packets[0][0], message).toBe(input.control.cookie);
        expect(deferredControl, message).not.toContain(input.control.cookie);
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
        expect(deferredControl, message).toEqual([]);
      }
      // Assert: 次のパケットを始めた DATA は、前のパケットに入らなかったもの
      for (let i = 1; i < packets.length; i++) {
        const previous = packets[i - 1];
        const head = packets[i][0];
        const previousSize = previous.reduce((sum, item) => sum + item.size, 0);
        const wouldFit =
          !isUnbundledChunkType(head.type) &&
          !previous.some((item) => isUnbundledChunkType(item.type)) &&
          previousSize + head.size <= input.capacity;
        expect(wouldFit, message).toBe(false);
      }

      // 網羅の記録
      if (packets.length > 1) coverage.multiPacket++;
      if (rest.length > 0) coverage.rest++;
      if (all.some((item: Item) => isUnbundledChunkType(item.type))) {
        coverage.unbundled++;
      }
      const controlSize = controls.reduce((sum, item) => sum + item.size, 0);
      if (controlSize > input.capacity) coverage.oversizedControls++;
      if (deferredControl.length > 0) coverage.deferredControl++;
      if (all.length === 1) coverage.single++;
    },
  );

  test.skipIf(seedSelected)(
    "the seeds cover several packets, rest, unbundled chunks, oversized and deferred controls and single chunks",
    () => {
      // Assert: 既定のシードで各性質の前提が少なくとも 1 回は成り立つ
      expect(coverage.multiPacket).toBeGreaterThan(0);
      expect(coverage.rest).toBeGreaterThan(0);
      expect(coverage.unbundled).toBeGreaterThan(0);
      expect(coverage.oversizedControls).toBeGreaterThan(0);
      expect(coverage.deferredControl).toBeGreaterThan(0);
      expect(coverage.single).toBeGreaterThan(0);
    },
  );
});
