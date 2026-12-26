import { seededRandom } from "../../../../pbt/src/random";

/**
 * The seeded generator behind the mocked `randomBytes`. A module of its own:
 * the mock of `crypto` loads it, so it must not import `crypto` itself.
 */
export const entropy = { random: seededRandom(1) };

export const randomBytesFromSeed = (size: number) => {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = entropy.random.int(0, 256);
  return bytes;
};
