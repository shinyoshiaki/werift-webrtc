[**werift**](../README.md)

***

[werift](../globals.md) / UseCodecOptions

# Type Alias: UseCodecOptions

> **UseCodecOptions** = `Partial`\<[`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)\>

Options common to the `use*` codec declarations: `PeerConfig.codecs`
parameters plus direction.

- `direction`: defaults to `"all"` (both sending and receiving).
  `"sendonly"` / `"recvonly"` limit the codec to a transceiver that can
  send / receive; `"sendrecv"` is the same as both. The transceiver's own
  direction still applies.

`use*` only declares negotiation and RTP packetization support. The core
`PeerConnection` does not encode or decode raw media: to send a declared
codec provide an encoder (or a built-in Player source), and to receive it
provide a decoder (or a built-in Recorder sink). See
`packages/webrtc/README.md` "Codecs (`use...`) and media sources/sinks".
