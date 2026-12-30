// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { RawAttribute } from "./attributes";

/**
 * Look up a comprehension-optional raw STUN attribute by type.
 * Package-private: not re-exported from ice-server / ice barrels.
 *
 * `message` is structural (any `Message` fits): an `import type`d class as a
 * parameter type is SC2009 in the Sans-I/O scriptc build.
 */
export function getRawAttributeValue(
  message: { readonly rawAttributes: readonly RawAttribute[] },
  type: number,
): Buffer | undefined {
  const attribute = message.rawAttributes.find((entry) => entry.type === type);
  return attribute?.value;
}
