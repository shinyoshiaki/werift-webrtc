# RTP test vector source

**Mixed**: GStreamer where plugins succeeded (9: PCMU, PCMA, G722, AAC, H265, VP8, VP9, H264, Opus);
package packetizer synthetic for the rest (including telephone-event / AV1 without payloader).

Regenerate:

```bash
cd packages/rtp
node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ../../tools/node-ts/register.mjs tools/generateVectors/generate.ts
```

Docker (if host has no GStreamer):

```bash
docker run --rm --network host -v "$(pwd)/../..":/workspace -w /workspace/packages/rtp \
  node:20-bookworm bash -c \
  "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
   gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
   gstreamer1.0-plugins-ugly gstreamer1.0-libav gstreamer1.0-plugins-bad && \
   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ../../tools/node-ts/register.mjs tools/generateVectors/generate.ts"
```

| File                   | Source (when GST available)                            |
| ---------------------- | ------------------------------------------------------ |
| vector_pcmu / pcma     | mulawenc/alawenc + rtppay                              |
| vector_g722            | avenc_g722 + rtpg722pay                                |
| vector_aac             | avenc_aac + rtpmp4gpay                                 |
| vector_h265            | x265enc + rtph265pay                                   |
| vector_h264            | x264enc + rtph264pay                                   |
| vector_vp8             | vp8enc + rtpvp8pay                                     |
| vector_vp9             | vp9enc + rtpvp9pay                                     |
| vector_opus            | opusenc + rtpopuspay                                   |
| vector_av1             | synthetic Av1Packetizer (no rtpav1pay on most distros) |
| vector_telephone_event | synthetic RFC 4733                                     |
| vector_*_expected.bin  | depacketized / concatenated media for tests            |

## Raw frames (not RTP)

`frames_*.bin` hold encoder output for the frame header tests, as
`[u16be length][frame]` records. They are not touched by the generators above.
Regenerate (verified with ffmpeg 6.1.1, libvpx-vp9, libaom-av1 and libsvtav1 1.7.0):

```bash
cd packages/rtp
node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ../../tools/node-ts/register.mjs tools/generateVectors/generateFrameVectors.ts
```

| File                                              | Contents                                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| frames_vp9_profile0.bin – frames_vp9_profile3.bin | VP9 key frame + inter frame, 64x64 (yuv420p, yuv444p, yuv420p10le, yuv444p10le)    |
| frames_av1.bin                                    | AV1 temporal units, 64x64, 20 frames, GOP 15, with hidden and show-existing frames |
| frames_av1_opengop.bin                            | SVT-AV1 open GOP (irefresh-type=1), 64x64, 40 frames, with hidden intra-only frames|
| frames_av1_still.bin                              | libaom still picture (reduced_still_picture_header=1), 64x64                       |
