import type { SeededRandom } from "../../../../pbt/src";
import { RTCRtpHeaderExtensionParameters } from "../../../src";

/** URIs a draw picks from (a few, so the same URI recurs across kinds and steps). */
export const URIS = [...Array(12)].map((_, i) => `urn:pbt:ext:${i}`);
/** Explicit IDs outside 1-255 (RFC 8285 §5, §7). */
export const INVALID_IDS = [0, -1, 1.5, 256, 4096, 4351];

export type Kind = "audio" | "video";
export const KINDS: readonly Kind[] = ["audio", "video"];

export type ExtensionDraw = { uri: string; id?: number };
export type ConfigDraw = Partial<Record<Kind, ExtensionDraw[]>>;

/**
 * One `headerExtensions` input: per kind (sometimes left out) a list of URIs,
 * mostly without `id`, sometimes with an ID in 1-20 or 15-255 (which may
 * collide with another URI), rarely an invalid one; a URI may repeat in a
 * kind and recur in the other kind.
 */
export function drawConfig(rng: SeededRandom): ConfigDraw {
  const config: ConfigDraw = {};
  for (const kind of KINDS) {
    if (rng.chance(0.15)) continue;
    const extensions: ExtensionDraw[] = [];
    for (let i = rng.int(0, 7); i > 0; i--) {
      const uri = rng.pick(URIS);
      const roll = rng.next();
      const id =
        roll < 0.6
          ? undefined
          : roll < 0.85
            ? rng.int(1, 21)
            : roll < 0.95
              ? rng.int(15, 256)
              : rng.pick(INVALID_IDS);
      extensions.push(id === undefined ? { uri } : { uri, id });
    }
    config[kind] = extensions;
  }
  return config;
}

export const toParameters = (config: ConfigDraw) =>
  Object.fromEntries(
    KINDS.filter((kind) => config[kind]).map((kind) => [
      kind,
      config[kind]!.map((e) => new RTCRtpHeaderExtensionParameters({ ...e })),
    ]),
  ) as Partial<Record<Kind, RTCRtpHeaderExtensionParameters[]>>;

/**
 * Whether `assignHeaderExtensionIds` must reject the input: an explicit ID
 * that is not an integer in 1-255, or one explicit ID on two different URIs
 * (in one kind or across kinds).
 */
export function mustReject(config: ConfigDraw) {
  const owner = new Map<number, string>();
  for (const kind of KINDS) {
    for (const { id, uri } of config[kind] ?? []) {
      if (id === undefined) continue;
      if (!Number.isInteger(id) || id < 1 || id > 255) return true;
      const other = owner.get(id);
      if (other !== undefined && other !== uri) return true;
      owner.set(id, uri);
    }
  }
  return false;
}

/** A session m-line for `fitHeaderExtensionsToSession`. */
export type SessionDraw = {
  kind: Kind;
  headerExtensions: { id: number; uri: string }[];
};

/**
 * The m-lines of a session: IDs mostly in 1-20, sometimes up to 255 or out of
 * range (a remote 4096, 0, 256), each valid ID naming one URI across the
 * session (the BUNDLE rule the peer keeps). With `full`, IDs 1-255 are all
 * used by other URIs (`urn:pbt:peer:<id>`), so nothing is free.
 */
export function drawSession(rng: SeededRandom, full: boolean): SessionDraw[] {
  const owner = new Map<number, string>();
  const lines: SessionDraw[] = [];
  for (let m = rng.int(0, 4); m > 0; m--) {
    const headerExtensions: { id: number; uri: string }[] = [];
    for (let i = rng.int(0, 6); i > 0; i--) {
      const uri = rng.pick(URIS);
      const roll = rng.next();
      const id =
        roll < 0.75
          ? rng.int(1, 21)
          : roll < 0.9
            ? rng.int(15, 256)
            : rng.pick(INVALID_IDS);
      const valid = Number.isInteger(id) && id >= 1 && id <= 255;
      if (valid && owner.has(id) && owner.get(id) !== uri) continue;
      if (headerExtensions.some((e) => e.uri === uri || e.id === id)) continue;
      if (valid) owner.set(id, uri);
      headerExtensions.push({ id, uri });
    }
    lines.push({ kind: rng.pick(KINDS), headerExtensions });
  }
  if (full) {
    const headerExtensions = [...Array(255)]
      .map((_, i) => i + 1)
      .filter((id) => !owner.has(id))
      .map((id) => ({ id, uri: `urn:pbt:peer:${id}` }));
    lines.push({ kind: rng.pick(KINDS), headerExtensions });
  }
  return lines;
}

export type OfferExtensionDraw = { uri: string; id: number };

const INVALID_SDP_IDS = [0, 256, 4096, 4351];

/**
 * The header extensions of an offer m-line: 0-4 distinct URIs, each with a
 * unique ID in 1-255 or, for some seeds (and sometimes for every extension),
 * an ID outside 1-255 as a remote description may carry.
 */
export function drawOfferHeaderExtensions(
  rng: SeededRandom,
): OfferExtensionDraw[] {
  const pool = [...URIS];
  const count = rng.int(0, 5);
  const allInvalid = rng.chance(0.25);
  const used = new Set<number>();
  return Array.from({ length: count }, () => {
    const uri = pool.splice(rng.int(0, pool.length), 1)[0];
    if (allInvalid || rng.chance(0.35)) {
      return { uri, id: rng.pick(INVALID_SDP_IDS) };
    }
    let id: number;
    do {
      id = rng.int(1, 256);
    } while (used.has(id));
    used.add(id);
    return { uri, id };
  });
}

/** Replace each `a=extmap:<id> <uri>` ID of `sdp` with the one `ids` gives its URI. */
export function replaceExtmapIds(
  sdp: string,
  ids: ReadonlyMap<string, number>,
): string {
  return sdp
    .split("\r\n")
    .map((line) => {
      const match = /^a=extmap:(\d+) (\S+)$/.exec(line);
      const id = match ? ids.get(match[2]) : undefined;
      return id === undefined ? line : `a=extmap:${id} ${match![2]}`;
    })
    .join("\r\n");
}

/**
 * A configured list of one kind as `assignHeaderExtensionIds` leaves it:
 * distinct URIs, each with an ID in 1-255, no ID on two URIs.
 */
export function drawConfigured(
  rng: SeededRandom,
): RTCRtpHeaderExtensionParameters[] {
  const used = new Set<number>();
  const uris = [...URIS].filter(() => rng.chance(0.4));
  return uris.flatMap((uri) => {
    const id = rng.chance(0.8) ? rng.int(1, 21) : rng.int(15, 256);
    if (used.has(id)) return [];
    used.add(id);
    return [new RTCRtpHeaderExtensionParameters({ uri, id })];
  });
}

/** The `a=extmap` lines of each m-line of `sdp` (none for a rejected one, port 0). */
export const mediaExtmaps = (sdp: string) =>
  sdp
    .split(/\r\n(?=m=)/)
    .slice(1)
    .map((section) => (/^m=\w+ 0 /.test(section) ? "" : section))
    .map((section) =>
      [...section.matchAll(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/gm)].map(
        ([, id, uri]) => ({ id: Number(id), uri }),
      ),
    );
