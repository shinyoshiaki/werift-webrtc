[**werift**](../README.md)

***

[werift](../globals.md) / DtlsSendRtpResult

# Type Alias: DtlsSendRtpResult

> **DtlsSendRtpResult** = `object`

Result of encrypting and enqueueing one RTP packet on ICE.

## Properties

### sendingAtMs

> **sendingAtMs**: `number`

[milliTime](../functions/milliTime.md) immediately before ICE/UDP enqueue (RFC 8888 send time).

***

### size

> **size**: `number`

On-wire SRTP size in bytes.
