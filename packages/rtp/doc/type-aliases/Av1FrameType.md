[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Av1FrameType

# Type Alias: Av1FrameType

> **Av1FrameType** = `"key"` \| `"inter"` \| `"intra-only"` \| `"switch"` \| `"show-existing"`

Kind of an AV1 frame, from its frame header.
`"show-existing"` is `show_existing_frame=1`: it displays an already decoded
frame again.
