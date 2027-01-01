[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Vp9PacketizeOptions

# Type Alias: Vp9PacketizeOptions

> **Vp9PacketizeOptions** = `object`

P bit of one frame (RFC 9628). Precedence: `frameType`, `isKeyframe`,
Vp9PacketizerOptions.isKeyframe, then the frame header.
An explicit value wins even when it contradicts the frame header.

## Properties

### frameType?

> `optional` **frameType?**: `"key"` \| `"delta"`

Same as isKeyframe true / false: "key" | "delta". Wins over isKeyframe.

***

### isKeyframe?

> `optional` **isKeyframe?**: `boolean`

true → P=0 (key), false → P=1 (delta). undefined counts as omitted.
