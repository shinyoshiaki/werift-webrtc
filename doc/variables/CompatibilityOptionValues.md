[**werift**](../README.md)

***

[werift](../globals.md) / CompatibilityOptionValues

# Variable: CompatibilityOptionValues

> `const` **CompatibilityOptionValues**: `object`

The constructor options of `PeerConfig` that choose between the behavior the
specifications (W3C WebRTC, JSEP, the RTP RFCs) define and browsers
implement, and werift's own behavior kept for existing applications. Each
one takes `"standard"` and the values naming other behaviors:
- `"standard"`: the specification / browser behavior, in every option.
- a value naming werift's own behavior in that option:
  - `certificateScope: "process"`: one default DTLS certificate shared by
    the process (`"standard"`: one per `RTCPeerConnection`).
  - `mLineReuse: "aggressive"`: an accepted `inactive` m-line is also
    written with port 0, so its position is reused (`"standard"`: it keeps
    its port).
  - `transceiverPairing: "byKind"`: a remote offer's m-section takes any
    unassociated transceiver of its kind (`"standard"`: JSEP 5.10).
  - `keyFrameRequestRouting: "fallback"`: a PLI / FIR for an unknown SSRC
    falls back to the RTX owner or the only video sender of the transport
    it arrived on (`"standard"`: not delivered).
  - `dtlsHandshakeValidation: "lenient"`: the DTLS 1.2 handshake ignores a
    malformed `supported_versions`, accepts duplicate extensions and reads
    `use_srtp` without length checks (`"standard"`: RFC-strict, these fail
    the handshake).
  - `dataChannelBinaryType: "nodebuffer"`: a new data channel's
    `binaryType` delivers binary messages as Node.js `Buffer`s
    (`"standard"`: the W3C default, `"arraybuffer"`). It also takes
    `"arraybuffer"` and `"blob"`, the `binaryType` values they name.
  - `iceGatheringCompletion: "blocking"`: `setLocalDescription()` resolves
    once ICE gathering is done, with every candidate in the description
    (`"standard"`: it resolves once the description is applied and the
    candidates trickle, W3C / RFC 8838).

Each option documents its default and whether `setConfiguration()` may
change it. Any other value is a `TypeError`; the names used up to v0.27.0
are still accepted (see `DeprecatedCompatibilityValues` in
`api/peerConfig.ts`).

## Type Declaration

### certificateScope

> `readonly` **certificateScope**: readonly \[`"standard"`, `"process"`\]

### dataChannelBinaryType

> `readonly` **dataChannelBinaryType**: readonly \[`"standard"`, `"nodebuffer"`, `"arraybuffer"`, `"blob"`\]

### dtlsHandshakeValidation

> `readonly` **dtlsHandshakeValidation**: readonly \[`"standard"`, `"lenient"`\]

### iceGatheringCompletion

> `readonly` **iceGatheringCompletion**: readonly \[`"standard"`, `"blocking"`\]

### keyFrameRequestRouting

> `readonly` **keyFrameRequestRouting**: readonly \[`"standard"`, `"fallback"`\]

### mLineReuse

> `readonly` **mLineReuse**: readonly \[`"standard"`, `"aggressive"`\]

### transceiverPairing

> `readonly` **transceiverPairing**: readonly \[`"standard"`, `"byKind"`\]
