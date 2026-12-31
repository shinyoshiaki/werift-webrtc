[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / parseAv1FrameHeader

# Function: parseAv1FrameHeader()

> **parseAv1FrameHeader**(`temporalUnit`): [`Av1FrameHeader`](../type-aliases/Av1FrameHeader.md) \| `undefined`

Read the type of the first frame in a raw AV1 temporal unit (OBU sequence,
no RTP aggregation header). Returns undefined when it cannot be determined
(no frame, truncated or broken OBUs); never throws.

Only the first Frame Header OBU or Frame OBU is read. A Sequence Header kept
out of band (e.g. in av1C) is not seen: `hasSequenceHeader` is false then.

## Parameters

### temporalUnit

`Uint8Array`

## Returns

[`Av1FrameHeader`](../type-aliases/Av1FrameHeader.md) \| `undefined`
