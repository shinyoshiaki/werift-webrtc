import type { SeededRandom } from "../../../../pbt/src";
import type { BundleControl, BundleInput } from "../../../src/bundle";

/** A chunk as the bundler sees it, with an id to follow it through. */
export type Item = { type: number; size: number; id: number };

/** Chunk types of the control kinds (COOKIE ECHO / ACK, SACK, FORWARD-TSN, RE-CONFIG). */
export const CONTROL_TYPES = {
  cookie: [10, 11],
  sack: [3],
  forwardTsn: [192],
  reconfig: [130],
} as const;

const DATA_TYPE = 0;
/** INIT, INIT ACK, SHUTDOWN COMPLETE. */
const UNBUNDLED_TYPES = [1, 2, 14];

const padded = (n: number) => n + ((4 - (n % 4)) % 4);

/**
 * One transmission for `bundleChunks`: a capacity of a small or a real MTU,
 * some of the control chunks, mostly small DATA chunks with a few large or
 * oversized ones and rarely an unbundled chunk, sometimes `firstPacketOnly`.
 * One draw in ten is a single chunk.
 */
export function drawBundleInput(random: SeededRandom): BundleInput<Item> {
  let id = 0;
  const capacity = random.chance(0.3)
    ? random.int(20, 200)
    : random.int(200, 1180);
  const item = (type: number, size: number): Item => ({
    type,
    size: padded(Math.max(4, size)),
    id: id++,
  });

  if (random.chance(0.1)) {
    // 1 チャンクだけの送信。
    const single = random.chance(0.5)
      ? { control: { sack: item(3, 16 + 4 * random.int(0, 4)) }, data: [] }
      : { data: [item(DATA_TYPE, 16 + random.int(0, capacity))] };
    return { capacity, firstPacketOnly: random.chance(0.3), ...single };
  }

  const control: {
    cookie?: Item;
    sack?: Item;
    forwardTsn?: Item;
    reconfig?: Item;
  } = {};
  if (random.chance(0.3)) {
    control.cookie = item(random.pick([...CONTROL_TYPES.cookie]), 4 + random.int(0, 300));
  }
  if (random.chance(0.5)) control.sack = item(3, 16 + 4 * random.int(0, 20));
  if (random.chance(0.3)) control.forwardTsn = item(192, 8 + 4 * random.int(0, 10));
  if (random.chance(0.3)) control.reconfig = item(130, 20 + 2 * random.int(0, 30));

  const data: Item[] = [];
  const count = random.int(0, 30);
  for (let i = 0; i < count; i++) {
    if (random.chance(0.05)) {
      data.push(item(random.pick(UNBUNDLED_TYPES), 20 + random.int(0, 80)));
    } else if (random.chance(0.1)) {
      // MTU 近くまで埋まる断片、まれに上限を超えるもの。
      data.push(item(DATA_TYPE, capacity - random.int(-40, 40)));
    } else {
      data.push(item(DATA_TYPE, 16 + random.int(0, 200)));
    }
  }
  return {
    capacity,
    control: control as BundleControl<Item>,
    data,
    firstPacketOnly: random.chance(0.3),
  };
}
