[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Vp9PacketizerOptions

# Type Alias: Vp9PacketizerOptions

> **Vp9PacketizerOptions** = [`PacketizerBaseOptions`](PacketizerBaseOptions.md) & `object`

## Type Declaration

### isKeyframe?

> `optional` **isKeyframe?**: `boolean`

Default for frames packetized without `frameType` / `isKeyframe`.
true: always P=0 (key). false: always P=1 (delta).
Omitted: P=0 only for frames whose header says key frame
(see [parseVp9FrameHeader](../functions/parseVp9FrameHeader.md)), P=1 for all others.
