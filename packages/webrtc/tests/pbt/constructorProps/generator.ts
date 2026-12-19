import type { SeededRandom } from "../../../../pbt/src";

const propValues: unknown[] = [
  undefined,
  null,
  0,
  1,
  -1,
  "value",
  Buffer.from([1, 2, 3]),
  [1, 2],
  { nested: 1 },
];

export type PropMode =
  | "absent"
  | "ownEnumerable"
  | "ownNonEnumerable"
  | "inheritedEnumerable"
  | "inheritedNonEnumerable";

export function randomConstructorProps(
  random: SeededRandom,
  keys: string[],
  stats?: Partial<Record<PropMode, number>>,
): Record<string, unknown> {
  const proto: Record<string, unknown> = {};
  const props: Record<string, unknown> = Object.create(proto);
  for (const key of keys) {
    const roll = random.int(0, 10);
    const value = random.pick(propValues);
    let mode: PropMode;
    if (roll === 0) {
      mode = "absent";
    } else if (roll === 1) {
      proto[key] = value;
      mode = "inheritedEnumerable";
    } else if (roll === 2) {
      Object.defineProperty(proto, key, {
        value,
        enumerable: false,
        writable: true,
        configurable: true,
      });
      mode = "inheritedNonEnumerable";
    } else if (roll === 3) {
      Object.defineProperty(props, key, {
        value,
        enumerable: false,
        writable: true,
        configurable: true,
      });
      mode = "ownNonEnumerable";
    } else {
      Object.defineProperty(props, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      mode = "ownEnumerable";
    }
    if (stats) stats[mode] = (stats[mode] ?? 0) + 1;
  }
  if (random.chance(0.5)) {
    props.__undeclared = random.pick(propValues);
  }
  return props;
}

export type AnyConstructor = new (props: never) => object;

/** Old constructor behavior: field initializers, then `Object.assign(this, props)`, then any post-assign logic. */
export function objectAssignBaseline(
  Constructor: AnyConstructor,
  props: Record<string, unknown>,
  after?: (instance: Record<string, unknown>) => void,
  before?: (instance: Record<string, unknown>) => void,
): Record<string, unknown> {
  const instance = new Constructor({} as never) as unknown as Record<
    string,
    unknown
  >;
  before?.(instance);
  Object.assign(instance, props);
  after?.(instance);
  return instance;
}
