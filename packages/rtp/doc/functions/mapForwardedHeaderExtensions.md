[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / mapForwardedHeaderExtensions

# Function: mapForwardedHeaderExtensions()

> **mapForwardedHeaderExtensions**(`original`, `negotiated`, `source`, `keepUnnegotiated`): [`MappedHeaderExtensions`](../type-aliases/MappedHeaderExtensions.md)

Translate the RFC 8285 elements of a forwarded packet to the IDs the
outgoing side negotiated (`negotiated`). An ID only has a meaning on the
connection that negotiated it, so elements are matched by URI.

- `source` is the ID → URI list of the connection the packet came from. The
  MID / RID / repaired RID / TWCC / abs-send-time of that connection are
  not carried over (not counted as dropped: the sender writes its own).
  Without `source` the packet's IDs are read as IDs of `negotiated`, and
  its TWCC / abs-send-time are left out, as is a repaired RID: it names the
  stream an RTX packet repairs (RFC 8852 §3.2), so it must not follow a
  packet recovered from RTX (`unwrapRtx`) onto a media SSRC.
- An element whose URI is not negotiated is dropped, or with
  `keepUnnegotiated` keeps its ID unless `negotiated` uses that ID.

## Parameters

### original

[`Extension`](../type-aliases/Extension.md)[]

### negotiated

readonly [`NegotiatedHeaderExtension`](../type-aliases/NegotiatedHeaderExtension.md)[]

### source

readonly [`NegotiatedHeaderExtension`](../type-aliases/NegotiatedHeaderExtension.md)[] \| `undefined`

### keepUnnegotiated

`boolean`

## Returns

[`MappedHeaderExtensions`](../type-aliases/MappedHeaderExtensions.md)

## See

 - tests/rtp/sendPath.test.ts "mapForwardedHeaderExtensions: 対応を渡さなくても repaired RID は引き継がず、MID / RID は残す"
 - tests/rtp/sendPath.test.ts "mapForwardedHeaderExtensions: 上流の ID を URI で下流の ID に付け替え、上流の MID / RID / TWCC / abs-send-time は引き継がない"
