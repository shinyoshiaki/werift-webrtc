[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / unwrapRtx

# Function: unwrapRtx()

> **unwrapRtx**(`rtx`, `payloadType`, `ssrc`): [`RtpPacket`](../classes/RtpPacket.md)

The original packet of an RTX packet (RFC 4588). Its header extensions are
those the RTX packet carries: a sender copies the original's onto it (§4).

## Parameters

### rtx

[`RtpPacket`](../classes/RtpPacket.md)

### payloadType

`number`

### ssrc

`number`

## Returns

[`RtpPacket`](../classes/RtpPacket.md)

## See

tests/rtp/rtx.test.ts "unwrapRtx は RTX パケットの extension profile と拡張を復元パケットへ引き継ぐ"
