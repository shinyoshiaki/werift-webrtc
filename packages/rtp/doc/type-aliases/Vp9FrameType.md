[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Vp9FrameType

# Type Alias: Vp9FrameType

> **Vp9FrameType** = `"key"` \| `"intra-only"` \| `"inter"` \| `"show-existing"`

Kind of a VP9 frame, from its uncompressed header.
- `"key"`: key frame. Decoding can start here.
- `"intra-only"`: uses no reference frame itself, but does not reset the
  decoder: later frames may still refer to pictures before it.
- `"inter"`: predicted from reference frames.
- `"show-existing"`: `show_existing_frame=1`, displays an already decoded
  frame again.
