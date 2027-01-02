[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Av1PacketizerOptions

# Type Alias: Av1PacketizerOptions

> **Av1PacketizerOptions** = [`PacketizerBaseOptions`](PacketizerBaseOptions.md) & `object`

## Type Declaration

### isKeyframe?

> `optional` **isKeyframe?**: `boolean`

Default for temporal units packetized without `frameType` / `isKeyframe`.
Omitted: a temporal unit counts as keyframe when its first frame is a
shown key frame (see [parseAv1FrameHeader](../functions/parseAv1FrameHeader.md)); false: never.
Keyframe-ness alone does not set the N bit; see
[Av1PacketizeOptions.startsNewCodedVideoSequence](Av1PacketizeOptions.md#startsnewcodedvideosequence).
