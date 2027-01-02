[**werift**](../README.md)

***

[werift](../globals.md) / SDP\_PARSE\_LIMITS

# Variable: SDP\_PARSE\_LIMITS

> `const` **SDP\_PARSE\_LIMITS**: `object`

Bounds [SessionDescription.parse](../classes/SessionDescription.md#parse) enforces on every description it
reads, local or remote; a description outside them makes `parse()` throw an
`OperationError` `DOMException` naming the limit (security audit 2026-12,
SEC-05). Codec rules follow RFC 8866 / RFC 3550 / RFC 5761 and libwebrtc's
SDP parser; the numeric limits below are werift's own (neither bounds them).
The number of m-lines is not bounded here (SEC-06).

## Type Declaration

### maxFingerprints

> `readonly` **maxFingerprints**: `16` = `16`

`a=fingerprint` lines at the session level, and in each m-line. RFC 8122
§5.1 allows several; libwebrtc keeps one.

#### See

 - tests/sdp.test.ts "a=fingerprint は session と m-line それぞれ上限まで受け付け、超えると拒否する"
 - tests/sdp.test.ts "session の fingerprint × m-line の増幅形 (8000 × 8000) を小さいヒープで拒否する"

### maxHpkeLines

> `readonly` **maxHpkeLines**: `16` = `16`

Session-level `a=hpke` lines kept (experimental SDP HPKE). More lines, or
a longer value, reject the description only where SDP HPKE is enabled.

#### See

tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts "a changed description never gives an unauthenticated connection"

### maxHpkeValueLength

> `readonly` **maxHpkeValueLength**: `4096` = `4096`

Characters of one `a=hpke` value; a `MLKEM768-X25519` key takes about 1.7 K.

### maxRtcpFeedbackPerDescription

> `readonly` **maxRtcpFeedbackPerDescription**: `262144` = `262144`

Distinct `a=rtcp-fb` entries of the whole description.

#### See

tests/sdp.test.ts "rtcp-fb:* を繰り返した m-line を並べても description 全体の feedback 数の上限で例外になる"

### maxSdpBytes

> `readonly` **maxSdpBytes**: `number`

UTF-8 bytes of the whole SDP, checked before parsing.

#### See

tests/sdp.test.ts "バイト数の上限を超える SDP を解析前に拒否し、上限ちょうどは受け付ける"

## See

 - tests/security/acceptance.test.ts "6章: 攻撃 offer を reject した同じ RTCPeerConnection で、そのあと offer / answer して DataChannel で通信できる"
 - tests/pbt/sdpCodecRules/sdpCodecRulesProperty.test.ts "規則に反する行を足した local offer の setLocalDescription は reject し、状態は変わらない"
 - tests/sdp.test.ts "監査の PoC (同じ rtpmap 12,000 行 × rtcp-fb:* 12,000 行) を短時間・小さいヒープで上限内に正規化する"
