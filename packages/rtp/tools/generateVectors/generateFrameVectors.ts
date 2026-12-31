/**
 * Generate raw (not packetized) VP9 frames and AV1 temporal units with ffmpeg
 * for the frame header tests, as [u16be length][frame] records:
 *
 *   tests/data/frames_vp9_profile{0..3}.bin  key frame, inter frame
 *   tests/data/frames_av1.bin                key, hidden/shown inter, show-existing
 *   tests/data/frames_av1_opengop.bin        also hidden intra-only frames
 *   tests/data/frames_av1_still.bin          reduced still picture header
 *
 * Needs ffmpeg with libvpx-vp9 (built with high bit depth), libaom-av1 and
 * libsvtav1.
 */
import { spawnSync } from "child_process";
import { writeFileSync } from "fs";
import { join } from "path";

const OUT_DIR = join(import.meta.dirname, "../../tests/data");

/** Section of tests/data/VECTOR_SOURCE.md, which the other generators write. */
export const frameVectorSourceDoc = `
## Raw frames (not RTP)

\`frames_*.bin\` hold encoder output for the frame header tests, as
\`[u16be length][frame]\` records. They are not touched by the generators above.
Regenerate (verified with ffmpeg 6.1.1, libvpx-vp9, libaom-av1 and libsvtav1 1.7.0):

\`\`\`bash
cd packages/rtp
node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ../../tools/node-ts/register.mjs tools/generateVectors/generateFrameVectors.ts
\`\`\`

| File | Contents |
| --- | --- |
| frames_vp9_profile0.bin – frames_vp9_profile3.bin | VP9 key frame + inter frame, 64x64 (yuv420p, yuv444p, yuv420p10le, yuv444p10le) |
| frames_av1.bin | AV1 temporal units, 64x64, 20 frames, GOP 15, with hidden and show-existing frames |
| frames_av1_opengop.bin | SVT-AV1 open GOP (irefresh-type=1), 64x64, 40 frames, with hidden intra-only frames |
| frames_av1_still.bin | libaom still picture (reduced_still_picture_header=1), 64x64 |
`;

/** Encode testsrc2 and return the frames of the IVF output. */
function encode(frames: number, args: string[]): Buffer[] {
  const { status, stdout, stderr } = spawnSync(
    "ffmpeg",
    [
      ..."-hide_banner -loglevel error -f lavfi -i".split(" "),
      "testsrc2=size=64x64:rate=30",
      ...["-frames:v", String(frames), "-threads", "1"],
      ...["-fflags", "+bitexact", "-flags:v", "+bitexact"],
      ...args,
      ...["-f", "ivf", "-"],
    ],
    { maxBuffer: 1 << 26 },
  );
  if (status !== 0) {
    throw new Error(`ffmpeg failed: ${stderr}`);
  }
  // IVF: 32-byte file header, then [u32le size][u64le pts][frame]
  const out: Buffer[] = [];
  let offset = stdout.readUInt16LE(6);
  while (offset < stdout.length) {
    const size = stdout.readUInt32LE(offset);
    offset += 12;
    out.push(stdout.subarray(offset, offset + size));
    offset += size;
  }
  return out;
}

function write(name: string, frames: Buffer[]) {
  const records = frames.flatMap((frame) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(frame.length);
    return [length, frame];
  });
  writeFileSync(join(OUT_DIR, name), Buffer.concat(records));
  console.log(`[frames] ${name}: ${frames.map((f) => f.length).join(", ")}`);
}

function generateFrameVectors() {
  const vp9PixelFormats = ["yuv420p", "yuv444p", "yuv420p10le", "yuv444p10le"];
  vp9PixelFormats.forEach((pixelFormat, profile) => {
    write(
      `frames_vp9_profile${profile}.bin`,
      encode(2, [
        ...["-c:v", "libvpx-vp9", "-pix_fmt", pixelFormat],
        ...["-profile:v", String(profile), "-lag-in-frames", "0"],
        ...["-crf", "50", "-b:v", "0"],
      ]),
    );
  });
  write(
    "frames_av1.bin",
    encode(20, [
      ...["-c:v", "libaom-av1", "-pix_fmt", "yuv420p", "-cpu-used", "6"],
      ...["-g", "15", "-lag-in-frames", "19", "-crf", "55", "-b:v", "0"],
    ]),
  );
  write(
    "frames_av1_opengop.bin",
    encode(40, [
      ...["-c:v", "libsvtav1", "-pix_fmt", "yuv420p", "-preset", "8"],
      ...["-g", "16", "-svtav1-params", "irefresh-type=1"],
    ]),
  );
  write(
    "frames_av1_still.bin",
    encode(1, [
      ...["-c:v", "libaom-av1", "-pix_fmt", "yuv420p", "-cpu-used", "6"],
      ...["-still-picture", "1", "-crf", "55", "-b:v", "0"],
    ]),
  );
}

if (process.argv[1]?.includes("generateFrameVectors")) {
  generateFrameVectors();
}
