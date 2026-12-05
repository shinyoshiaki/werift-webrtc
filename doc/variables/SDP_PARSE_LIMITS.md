[**werift**](../README.md)

***

[werift](../globals.md) / SDP\_PARSE\_LIMITS

# Variable: SDP\_PARSE\_LIMITS

> `const` **SDP\_PARSE\_LIMITS**: `object`

Bounds [SessionDescription.parse](../classes/SessionDescription.md#parse) enforces on every description it
reads: remote offers / answers, and local ones passed to
`setLocalDescription()` (also a munged SDP). A description outside them
makes `parse()` throw an `OperationError` `DOMException` naming the limit, so
`setRemoteDescription()` / `setLocalDescription()` reject and the
negotiation stays where it was.

Without them one offer of a few hundred KiB (N `a=rtpmap` lines with the
same payload type and N `a=rtcp-fb:*` lines) made the parser build N²
feedback objects synchronously until the process aborted out of heap
(security audit 2026-12, SEC-05), and session-level `a=fingerprint` lines
copied into every m-line did the same with session fingerprints × m-lines.

The rules follow RFC 8866 / RFC 3550 / RFC 5761 and libwebrtc's SDP parser
(`api/webrtc_sdp.cc`, `pc/sdp_offer_answer.cc`):

- Payload types are 7 bit (RFC 8866 §6.6, RFC 3550 §5.1): on an RTP `m=`
  line, every format of the fmt list and the payload type of every
  `a=rtpmap`, `a=fmtp` and `a=rtcp-fb` (other than `*`) must be an integer
  in 0–127, or the description is rejected (libwebrtc
  `GetPayloadTypeFromString`). An m-line therefore has at most 128 codecs.
- On an m-line with `a=rtcp-mux` (not rejected with port 0), a codec with a
  payload type in 64–95 is rejected: those values collide with RTCP packet
  types (RFC 5761 §4 "MUST NOT be used", libwebrtc `ValidatePayloadTypes`).
- An `a=rtpmap` whose payload type is not in the fmt list of its `m=` line
  is ignored (libwebrtc `ParseRtpmapAttribute`).
- RFC 8866 §6.6 allows one `a=rtpmap` per format. A repeated one is handled
  as libwebrtc does: an encoding name that differs (ASCII case-insensitive),
  or on video a clock rate that differs, is rejected; otherwise the later
  line updates the codec (clock rate and channels on audio).
- An `a=fmtp` / `a=rtcp-fb` naming a payload type that has no `a=rtpmap`
  rejects the description (libwebrtc: "Failed to parse codecs correctly"),
  except a static audio payload type (0–18, RFC 3551 §6) listed in the fmt
  list: libwebrtc creates that codec from the static table, werift has no
  codec for it, so the line is ignored.
- `a=rtcp-fb` entries repeating a (type, parameter) the codec already has,
  compared ASCII case-insensitively, are dropped and the first spelling is
  kept (`a=rtcp-fb:*` and `a=rtcp-fb:<pt>` alike), as libwebrtc's
  `FeedbackParams::Add` does. Distinct entries are all kept.
- `a=fingerprint` lines past [SDP\_PARSE\_LIMITS.maxFingerprints](#maxfingerprints) at the
  session level or in one m-line are rejected.

The numeric limits in this object are werift's own: neither RFC 8866 nor
libwebrtc bounds the SDP size, the number of `a=rtcp-fb` entries or the
number of `a=fingerprint` lines. Each is set well above what browsers and
RFC-conformant peers send.

Scope: these limits bound what the attributes above make the parser
allocate per line of SDP. They do not bound the number of m-lines, nor the
time of the BUNDLE lookup an m-line without ICE credentials makes over the
earlier m-lines; those (an SDP with many m-lines blocking the event loop)
are handled separately (security audit 2026-12, SEC-06).

## Type Declaration

### maxFingerprints

> `readonly` **maxFingerprints**: `16` = `16`

`a=fingerprint` lines at the session level, and in each m-line; a
description over it is rejected. Browsers send one. RFC 8122 §5.1 allows
several (one per hash function for each certificate the endpoint may
use) without an upper bound; libwebrtc keeps only one (a second one at
the session level is a parse error, in an m-line the last wins). werift
keeps all of them up to this bound. Every m-line copies the
session-level fingerprints, so without it session fingerprints × m-lines
(about 240 KiB of SDP for 8000 × 8000) filled the heap.

### maxRtcpFeedbackPerDescription

> `readonly` **maxRtcpFeedbackPerDescription**: `262144` = `262144`

Distinct `a=rtcp-fb` entries of the whole description (every codec of
every m-line); a description over it is rejected. RFC 4585 and libwebrtc
set no limit and keep every distinct entry, so werift bounds only the
total: a Chrome video m-line has about 100, so this allows more than
2000 such m-lines, and caps what `a=rtcp-fb:*` lines (each applied to up
to 128 codecs) repeated over many m-lines can allocate (about 20 MB of
feedback objects).

### maxSdpBytes

> `readonly` **maxSdpBytes**: `number`

UTF-8 bytes of the whole SDP, checked before parsing. Neither RFC 8866
nor libwebrtc sets a limit; a Chrome video m-line with every codec is
about 4 KiB, so this leaves room for offers of several hundred
transceivers (large SFUs) while bounding the input every other limit is
measured against.
