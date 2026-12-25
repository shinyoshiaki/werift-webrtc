import type { SeededRandom } from "../../../../pbt/src";
import { ExtensionProfiles, RtpHeader } from "../../../src/rtp/rtp";
import type { SrtpSsrcState } from "../../../src/srtp/context/context";

export const SSRCS = [0x1234, 0xfffffffe] as const;

/** Where a stream starts: around the 16-bit wrap, and around the last ROC. */
export function randomStreamStart(rng: SeededRandom, ssrc: number) {
  const state: SrtpSsrcState | undefined = rng.chance(0.5)
    ? undefined
    : {
        ssrc,
        rolloverCounter: rng.pick([0, 1, 0x7fffffff, 0xfffffffe, 0xffffffff]),
        lastSequenceNumber: rng.pick([0, 100, 32767, 32768, 65500, 65535]),
        rolloverHasProcessed: true,
      };
  return {
    state,
    sequenceNumber: state?.lastSequenceNumber ?? rng.pick([0, 32760, 65500]),
  };
}

/** A header (new object per call: serializing one changes it) and its payload. */
export function randomRtp(
  rng: SeededRandom,
  ssrc: number,
  sequenceNumber: number,
) {
  const csrc = Array.from({ length: rng.pick([0, 0, 1, 15]) }, () =>
    rng.int(0, 2 ** 32),
  );
  const extensions = Array.from({ length: rng.pick([0, 0, 1, 3]) }, (_, i) => ({
    id: i + 1,
    payload: Buffer.alloc(rng.int(1, 17), i),
  }));
  const padding = rng.chance(0.2);
  const payload = Buffer.from(
    Array.from({ length: rng.pick([0, 1, 20, 160]) }, () => rng.int(0, 256)),
  );
  if (padding && payload.length > 0 && rng.chance(0.7)) {
    // Mostly a valid padding length; the random octet is mostly invalid.
    payload[payload.length - 1] = rng.int(1, payload.length + 1);
  }
  const fields = {
    marker: rng.chance(0.5),
    payloadType: 96,
    timestamp: rng.int(0, 2 ** 32),
  };
  const createHeader = () =>
    new RtpHeader({
      ...fields,
      ssrc,
      sequenceNumber,
      padding,
      csrc: [...csrc],
      extensionProfile: ExtensionProfiles.OneByte,
      extensions: extensions.map((e) => ({ ...e })),
    });
  return { createHeader, payload };
}

/** Moves the sequence number: mostly by 1, sometimes back or far ahead. */
export function nextSequenceNumber(rng: SeededRandom, current: number) {
  const step = rng.chance(0.85)
    ? 1
    : rng.pick([-1, -40, 2, 31, 32, 33, 1023, 1024, 1025, 20000, 40000]);
  return (current + step + 0x10000) % 0x10000;
}

/** The packet as an attacker or a broken path may deliver it. */
export function damage(rng: SeededRandom, packet: Buffer): Buffer {
  if (rng.chance(0.3)) return packet.subarray(0, rng.int(0, packet.length));
  const out = Buffer.from(packet);
  // Header, body, or the tag / index at the end.
  const at = rng.pick([
    rng.int(0, Math.min(12, out.length)),
    rng.int(0, out.length),
    out.length - 1 - rng.int(0, Math.min(20, out.length)),
  ]);
  out[at] ^= 1 << rng.int(0, 8);
  return out;
}

/** A receive order with loss, duplicates, late packets and damaged copies. */
export function createDeliveries(rng: SeededRandom, packets: Buffer[]) {
  const deliveries: { at: number; packet: Buffer }[] = [];
  packets.forEach((packet, i) => {
    if (rng.chance(0.2)) {
      deliveries.push({ at: i - 0.5, packet: damage(rng, packet) });
    }
    if (rng.chance(0.05)) return;
    const late = () => (rng.chance(0.8) ? 0 : rng.between(0, 30));
    deliveries.push({ at: i + late(), packet });
    if (rng.chance(0.1)) deliveries.push({ at: i + late(), packet });
  });
  return deliveries.sort((a, b) => a.at - b.at).map(({ packet }) => packet);
}
