import type { SeededRandom } from "../../../../pbt/src";
import { RTP_EXTENSION_URI } from "../../../src";
import type { Extmap } from "../../media/headerExtensionForwarding.helpers";

/** Extensions whose value goes end to end. */
export const END_TO_END = [
  RTP_EXTENSION_URI.audioLevelIndication,
  RTP_EXTENSION_URI.videoOrientation,
  RTP_EXTENSION_URI.dependencyDescriptor,
  "urn:pbt:a",
  "urn:pbt:b",
  "urn:pbt:c",
];
/** Extensions every connection writes itself. */
export const PER_CONNECTION: readonly string[] = [
  RTP_EXTENSION_URI.sdesMid,
  RTP_EXTENSION_URI.transportWideCC,
  RTP_EXTENSION_URI.absSendTime,
];
export const URIS = [...END_TO_END, ...PER_CONNECTION];

const ONE_BYTE_IDS = [...Array(14)].map((_, i) => i + 1);

const pickSome = <T>(rng: SeededRandom, from: readonly T[], chance: number) =>
  from.filter(() => rng.chance(chance));

function takeId(rng: SeededRandom, used: ReadonlySet<number>) {
  // Low IDs first, so that m-lines without BUNDLE often share one.
  const free = ONE_BYTE_IDS.filter((id) => !used.has(id));
  return free.length > 0 ? rng.pick(free.slice(0, 4)) : undefined;
}

/**
 * The upstream's `a=extmap` lists, one per m-line, and how a later offer
 * changes them. An ID names one URI per RTP session: over all m-lines with
 * BUNDLE, per m-line without. A change adds a URI, moves one to another ID or
 * drops one; an ID it frees may name another URI from the next offer on.
 */
export class UpstreamExtmaps {
  readonly lines: Extmap[][];
  private readonly rng: SeededRandom;
  private readonly bundle: boolean;

  constructor(rng: SeededRandom, count: number, bundle: boolean) {
    this.rng = rng;
    this.bundle = bundle;
    this.lines = Array.from({ length: count }, () => []);
    for (let line = 0; line < count; line++) {
      for (const uri of pickSome(rng, URIS, 0.5)) this.add(line, uri, []);
    }
  }

  private add(line: number, uri: string, active: readonly Extmap[][]) {
    const session = (lines: readonly Extmap[][]) =>
      this.bundle ? lines.flat() : (lines[line] ?? []);
    const used = new Set(
      [...session(this.lines), ...session(active)].map(({ id }) => id),
    );
    const id = takeId(this.rng, used);
    if (id !== undefined) this.lines[line]!.push({ id, uri });
  }

  /** Change some lines for the next offer; IDs in use now keep their URI in it. */
  change() {
    const active = this.lines.map((line) => [...line]);
    this.lines.forEach((extmap, line) => {
      const { rng } = this;
      if (extmap.length > 0 && rng.chance(0.5)) {
        const [removed] = extmap.splice(rng.int(0, extmap.length), 1);
        if (rng.chance(0.5)) this.add(line, removed!.uri, active);
      }
      const uri = rng.pick(URIS);
      if (rng.chance(0.5) && !extmap.some((e) => e.uri === uri)) {
        this.add(line, uri, active);
      }
    });
  }
}

/** The downstream's negotiated extensions: some URIs on IDs of its own. */
export function drawDownstream(rng: SeededRandom): Extmap[] {
  const used = new Set<number>();
  return pickSome(rng, URIS, 0.6).map((uri) => {
    const id = rng.pick(ONE_BYTE_IDS.filter((i) => !used.has(i)));
    used.add(id);
    return { id, uri };
  });
}

/** Payload of an element, in the size its URI has where werift parses it. */
export function drawPayload(rng: SeededRandom, uri: string, mid: string) {
  const bytes = (length: number) =>
    Buffer.from(Array.from({ length }, () => rng.int(0, 256)));
  switch (uri) {
    case RTP_EXTENSION_URI.sdesMid:
      return Buffer.from(mid);
    case RTP_EXTENSION_URI.transportWideCC:
      return bytes(2);
    case RTP_EXTENSION_URI.absSendTime:
      return bytes(3);
    case RTP_EXTENSION_URI.audioLevelIndication:
    case RTP_EXTENSION_URI.videoOrientation:
      return bytes(1);
    default:
      return bytes(rng.int(1, 9));
  }
}
