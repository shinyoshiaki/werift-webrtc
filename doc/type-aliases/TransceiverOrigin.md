[**werift**](../README.md)

***

[werift](../globals.md) / TransceiverOrigin

# Type Alias: TransceiverOrigin

> **TransceiverOrigin** = `"addTrack"` \| `"addTransceiver"` \| `"remote"`

The operation that created a transceiver. Under
`transceiverPairing: "standard"` only an `"addTrack"` one may be associated
with a remote offer m-section whose MID it does not have (RFC 8829 5.10).
Declared publicly because `TransceiverManager.addTransceiver` takes it.
