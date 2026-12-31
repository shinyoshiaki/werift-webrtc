[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Av1FrameHeader

# Type Alias: Av1FrameHeader

> **Av1FrameHeader** = `object`

## Properties

### frameType

> **frameType**: [`Av1FrameType`](Av1FrameType.md)

***

### hasSequenceHeader

> **hasSequenceHeader**: `boolean`

Whether the same temporal unit contains a Sequence Header OBU.

***

### showFrame

> **showFrame**: `boolean`

false for a frame that is only decoded for now (e.g. a forward key frame).
