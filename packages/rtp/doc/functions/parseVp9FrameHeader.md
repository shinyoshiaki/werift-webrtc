[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / parseVp9FrameHeader

# Function: parseVp9FrameHeader()

> **parseVp9FrameHeader**(`frame`): [`Vp9FrameHeader`](../type-aliases/Vp9FrameHeader.md) \| `undefined`

Read profile and frame type from a raw VP9 frame (no RTP payload
descriptor). Returns undefined when they cannot be determined (too short,
broken or encrypted data); never throws.

Only the uncompressed header of the first frame is read, also when `frame`
is a superframe.

The frame type is not the P bit of the RTP payload descriptor.
[Vp9Packetizer](../classes/Vp9Packetizer.md) sends P=0 for `"key"` and P=1 for all others,
`"intra-only"` included: receivers take P=0 for a position where decoding
can start.

SVC: the header does not tell inter-layer prediction (same picture) from
inter-picture prediction, so an upper spatial layer of a key picture passed
on its own is reported as `"inter"`.

## Parameters

### frame

`Uint8Array`

## Returns

[`Vp9FrameHeader`](../type-aliases/Vp9FrameHeader.md) \| `undefined`
