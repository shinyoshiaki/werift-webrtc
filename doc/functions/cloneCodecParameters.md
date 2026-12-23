[**werift**](../README.md)

***

[werift](../globals.md) / cloneCodecParameters

# Function: cloneCodecParameters()

> **cloneCodecParameters**(`codec`): [`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)

A new [RTCRtpCodecParameters](../classes/RTCRtpCodecParameters.md) with the same values. A W3C
`RTCRtpCodec` dictionary (no `rtcpFeedback`, `sdpFmtpLine` instead of
`parameters`, as a browser application passes to `setCodecPreferences()`)
is converted: no RTCP feedback, `sdpFmtpLine` as `parameters`.

## Parameters

### codec

[`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md) \| [`RTCRtpCodec`](../interfaces/RTCRtpCodec.md)

## Returns

[`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)
