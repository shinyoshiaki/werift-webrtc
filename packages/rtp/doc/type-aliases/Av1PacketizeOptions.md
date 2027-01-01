[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Av1PacketizeOptions

# Type Alias: Av1PacketizeOptions

> **Av1PacketizeOptions** = `object`

Keyframe precedence: `frameType`, `isKeyframe`,
Av1PacketizerOptions.isKeyframe, then the frame header.
An explicit value wins even when it contradicts the frame header.

## Properties

### frameType?

> `optional` **frameType?**: `"key"` \| `"delta"`

Same as isKeyframe true / false: "key" | "delta". Wins over isKeyframe.

***

### isKeyframe?

> `optional` **isKeyframe?**: `boolean`

Keyframe flag; undefined counts as omitted. Does NOT by itself set the
N bit (see below).

***

### startsNewCodedVideoSequence?

> `optional` **startsNewCodedVideoSequence?**: `boolean`

N bit (AV1 RTP §4.4): first packet of a new coded video sequence.
When omitted, N is set only for a keyframe (given explicitly or detected)
whose temporal unit contains a Sequence Header OBU, since a new coded
video sequence cannot start without one. Pass `false` to force it off for
in-band repeated headers, and `true` to force it on when the sequence
header is carried out of band (e.g. only in av1C), which is not detected.
