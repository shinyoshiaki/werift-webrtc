import type { SeededRandom } from "../../../../pbt/src";

/** Long per-message lifetime (the engine's authenticated-epoch lifetime). */
export const LONG_LIFETIME_MS = 400_000;
/** `entryLifetimeMs` of the reassembler under test. */
export const DEFAULT_LIFETIME_MS = 30_000;

/**
 * One partial-message key of the reassembler: messages of one shape share
 * epoch, type, message_seq and length and differ only in `scope`.
 */
export interface Slot {
  epoch: number;
  messageSeq: number;
  length: number;
  scope?: string;
  /** `HandshakeFragmentSource.lifetimeMs` (undefined: the default). */
  lifetimeMs?: number;
  /** `HandshakeFragmentSource.restartOnConflict` (the engine: scoped only). */
  restartOnConflict: boolean;
}

/** 1–2 shapes, each with 1–3 scopes (none, "A", "B"). */
export const drawSlots = (random: SeededRandom): Slot[] => {
  const slots: Slot[] = [];
  const shapes = random.int(1, 3);
  for (let shape = 0; shape < shapes; shape++) {
    const epoch = random.pick([0, 2]);
    const length = random.int(1, 300);
    const lifetimeMs = random.pick([undefined, LONG_LIFETIME_MS]);
    const scopes = [undefined, "A", "B"].filter(
      (_, i) => i === 0 || random.chance(0.6),
    );
    // 少なくとも 1 つの scope を持つ
    if (scopes.length === 1 && random.chance(0.5)) scopes[0] = "A";
    for (const scope of scopes) {
      slots.push({
        epoch,
        messageSeq: shape,
        length,
        scope,
        lifetimeMs,
        restartOnConflict: scope !== undefined,
      });
    }
  }
  return slots;
};

export const randomBody = (random: SeededRandom, length: number) =>
  Buffer.from(Array.from({ length }, () => random.int(0, 256)));

/** Clock step: mostly short, sometimes across the default lifetime. */
export const drawClockStep = (random: SeededRandom) =>
  random.chance(0.08)
    ? random.int(DEFAULT_LIFETIME_MS - 5_000, DEFAULT_LIFETIME_MS + 5_000)
    : random.int(0, 1_000);

/** `[start, end)` of a fragment: the whole message, a short or a long cut. */
export const drawRange = (
  random: SeededRandom,
  length: number,
): [number, number] => {
  if (random.chance(0.1)) return [0, length];
  const start = random.int(0, length);
  const end = random.int(start + 1, Math.min(length, start + 80) + 1);
  return [start, end];
};
