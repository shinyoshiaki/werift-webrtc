[**werift**](../README.md)

***

[werift](../globals.md) / RtpHeaderExtensionMode

# Type Alias: RtpHeaderExtensionMode

> **RtpHeaderExtensionMode** = `"standard"` \| `"passthrough"`

How an [RTCRtpSender](../classes/RTCRtpSender.md) treats the header extensions of a packet given
to `sendRtp()` or received on its track. See
[PeerConfig.rtpHeaderExtensionMode](../interfaces/PeerConfig.md#rtpheaderextensionmode).
- `"standard"` (default): for WebRTC peers, also when forwarding a received
  track. Elements this connection negotiated are sent under its IDs
  (matched by URI when the source's IDs are known); every other element and
  a generic RFC 3550 profile block are dropped. One RFC 8285 form per
  stream unless `a=extmap-allow-mixed` was negotiated.
- `"passthrough"`: for a receiver of your own that reads data the SDP does
  not describe. Negotiated elements are handled as in `"standard"`;
  unnegotiated ones keep their ID unless this connection uses that ID. A
  generic RFC 3550 profile block is sent unchanged, without werift's
  extensions on that packet. An RFC 8285 element that does not fit one-byte
  switches its packet to two-byte, also without `a=extmap-allow-mixed`.
