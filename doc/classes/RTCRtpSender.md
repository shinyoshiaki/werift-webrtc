[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpSender

# Class: RTCRtpSender

## Constructors

### Constructor

> **new RTCRtpSender**(`trackOrKind`, `options?`): `RTCRtpSender`

#### Parameters

##### trackOrKind

[`Kind`](../type-aliases/Kind.md) \| [`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>

##### options?

[`RTCRtpSenderOptions`](../type-aliases/RTCRtpSenderOptions.md) = `{}`

#### Returns

`RTCRtpSender`

## Properties

### codec?

> `optional` **codec?**: [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)

***

### dtlsTransport

> **dtlsTransport**: [`RTCDtlsTransport`](RTCDtlsTransport.md)

***

### kind

> `readonly` **kind**: [`Kind`](../type-aliases/Kind.md)

***

### onAvailableBitrate

> `readonly` **onAvailableBitrate**: [`Event`](Event.md)\<\[`number`\]\>

Stable recommended send bitrate event (**bps**, change-only).
Bridged from the active [BandwidthEstimator](../interfaces/BandwidthEstimator.md); subscriptions survive
[setBandwidthEstimator](#setbandwidthestimator) without re-subscribing.

Prefer this over `senderBWE.onAvailableBitrate` for application adaptation.
It is the capacity of the path (e.g. to choose a simulcast layer); set the
bitrate of an encoder from [onTargetBitrate](#ontargetbitrate).

***

### onFullIntraRequest

> `readonly` **onFullIntraRequest**: [`Event`](Event.md)\<\[[`FullIntraRequest`](FullIntraRequest.md)\]\>

Fires for a FIR addressed to this sender with a new sequence number (RFC 5104 4.3.1).

***

### onGenericNack

> `readonly` **onGenericNack**: [`Event`](Event.md)\<\[[`GenericNack`](GenericNack.md)\]\>

***

### onKeyFrameRequest

> `readonly` **onKeyFrameRequest**: [`Event`](Event.md)\<\[`"fir"` \| `"pli"`\]\>

Fires for every key frame request addressed to this sender: each PLI, and each FIR
that is not a retransmission. Fires in addition to onPictureLossIndication / onFullIntraRequest.

***

### onPictureLossIndication

> `readonly` **onPictureLossIndication**: [`Event`](Event.md)\<\[\]\>

***

### onProbeClusterConfig

> `readonly` **onProbeClusterConfig**: [`Event`](Event.md)\<\[[`ProbeClusterConfig`](../interfaces/ProbeClusterConfig.md)\]\>

Probe cluster configs (target bps / min packets). Bridged from the active
[BandwidthEstimator](../interfaces/BandwidthEstimator.md); GCC fires this, lightweight / disabled never do.

***

### onReady

> `readonly` **onReady**: [`Event`](Event.md)\<`any`[]\>

***

### onRtcp

> `readonly` **onRtcp**: [`Event`](Event.md)\<\[[`RtcpPacket`](../type-aliases/RtcpPacket.md)\]\>

***

### onSendQueueOverflow

> `readonly` **onSendQueueOverflow**: [`Event`](Event.md)\<\[[`SendQueueOverflow`](../type-aliases/SendQueueOverflow.md)\]\>

Werift extension: the paced (GCC) send queue reached its memory guard and
everything waiting was dropped (writing stalled, or far more is sent than
the path carries). Lower the bitrate and send a key frame: the dropped
packets cannot be retransmitted. A throwing listener is logged.

#### See

tests/media/sendQueue.test.ts

***

### onTargetBitrate

> `readonly` **onTargetBitrate**: [`Event`](Event.md)\<\[`number`\]\>

Werift extension: the bitrate (**bps**, change-only) an encoder should
produce now. It equals the estimate ([onAvailableBitrate](#onavailablebitrate)) unless
packets pile up in the paced (GCC) send queue: when the queue needs more
than 300 ms, the target falls at once, to as low as half of the estimate,
before the sender has to exceed the estimate to keep the delay bounded.
Not fired while there is no estimate. A throwing listener is logged.

#### See

tests/media/sendQueue.test.ts

***

### receiverEstimatedMaxBitrate

> **receiverEstimatedMaxBitrate**: `bigint` = `0n`

***

### redEncoder

> **redEncoder**: [`RedEncoder`](RedEncoder.md)

***

### redRedundantPayloadType?

> `optional` **redRedundantPayloadType?**: `number`

***

### rtcpRunning

> **rtcpRunning**: `boolean` = `false`

***

### rtxSsrc

> `readonly` **rtxSsrc**: `number`

***

### ssrc

> `readonly` **ssrc**: `number`

***

### stopped

> **stopped**: `boolean` = `false`

***

### streamIds

> **streamIds**: `string`[] = `[]`

***

### track

> **track**: [`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\> \| `null` = `null`

***

### trackId

> `readonly` **trackId**: `string`

The track ID of this sender in SDP (`a=msid:<stream id> <trackId>`) and in
the IDs of its RTP stats. It stays the same when the track is replaced
(RFC 9429 §5.2.2) and is not the `id` of the attached track, which
attaching does not change ([MediaStreamTrack.id](MediaStreamTrack.md#id)).

#### See

tests/integrate/getStats.test.ts "replaceTrack keeps the a=msid of the offer"

***

### trackOrKind

> **trackOrKind**: [`Kind`](../type-aliases/Kind.md) \| [`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>

***

### type

> `readonly` **type**: `"sender"` = `"sender"`

## Accessors

### pacingBitrateBps

#### Get Signature

> **get** **pacingBitrateBps**(): `number`

Effective send pacing rate (bps): estimator estimate, raised to the active
probe target while probing. 0 when unknown. Lightweight returns 0 from
[BandwidthEstimator.getPacingBitrateBps](../interfaces/BandwidthEstimator.md#getpacingbitratebps) so media is unpaced.

##### Returns

`number`

***

### redDistance

#### Get Signature

> **get** **redDistance**(): `number`

##### Returns

`number`

#### Set Signature

> **set** **redDistance**(`n`): `void`

##### Parameters

###### n

`number`

##### Returns

`void`

***

### rtpHeaderExtensionMode

#### Get Signature

> **get** **rtpHeaderExtensionMode**(): [`RtpHeaderExtensionMode`](../type-aliases/RtpHeaderExtensionMode.md)

How the header extensions of given packets are sent (see
[RtpHeaderExtensionMode](../type-aliases/RtpHeaderExtensionMode.md)). Applies from the next `sendRtp()`. Any
other value throws a `TypeError` and keeps the current mode.

##### See

 - tests/media/rtpSender.test.ts "passthrough モードでは extmap-allow-mixed 未交渉でも one-byte に収まらない転送要素を残し、そのパケットだけ two-byte にする"
 - tests/media/rtpSender.test.ts "rtpHeaderExtensionMode の不正値は PeerConfig・sender options・setter のどこでも同じ TypeError になり、値は変わらない"

##### Returns

[`RtpHeaderExtensionMode`](../type-aliases/RtpHeaderExtensionMode.md)

#### Set Signature

> **set** **rtpHeaderExtensionMode**(`mode`): `void`

##### Parameters

###### mode

[`RtpHeaderExtensionMode`](../type-aliases/RtpHeaderExtensionMode.md)

##### Returns

`void`

***

### senderBWE

#### Get Signature

> **get** **senderBWE**(): [`BandwidthEstimator`](../interfaces/BandwidthEstimator.md) & [`CongestionEventsCompatibility`](../type-aliases/CongestionEventsCompatibility.md)

Active send-side bandwidth estimator (TWCC-driven).

Default is [LightweightBandwidthEstimator](LightweightBandwidthEstimator.md) (lightweight cumulative algorithm).
Replace only with [setBandwidthEstimator](#setbandwidthestimator) (e.g. `new GccBandwidthEstimator()`).

Prefer [onAvailableBitrate](#onavailablebitrate) on this sender for bitrate notifications that
survive estimator swaps. Algorithm-specific events remain on concrete instances.

**TypeScript compatibility:** [CongestionEventsCompatibility](../type-aliases/CongestionEventsCompatibility.md) fields
(`onCongestion` / `onCongestionScore`) are present on every estimator so
existing `sender.senderBWE.onCongestion.subscribe(...)` still type-checks.
They fire only on [LightweightBandwidthEstimator](LightweightBandwidthEstimator.md); GCC / disabled are no-ops.
Prefer `sender.senderBWE as LightweightBandwidthEstimator` (or
[isLightweightBandwidthEstimator](../functions/isLightweightBandwidthEstimator.md)) for lightweight-only APIs.

##### Returns

[`BandwidthEstimator`](../interfaces/BandwidthEstimator.md) & [`CongestionEventsCompatibility`](../type-aliases/CongestionEventsCompatibility.md)

***

### streamId

#### Get Signature

> **get** **streamId**(): `string` \| `undefined`

##### Returns

`string` \| `undefined`

#### Set Signature

> **set** **streamId**(`value`): `void`

##### Parameters

###### value

`string` \| `undefined`

##### Returns

`void`

***

### targetBitrate

#### Get Signature

> **get** **targetBitrate**(): `number`

Werift extension: the last value of [onTargetBitrate](#ontargetbitrate); 0 without an estimate or after stop.

##### Returns

`number`

***

### transport

#### Get Signature

> **get** **transport**(): [`RTCDtlsTransport`](RTCDtlsTransport.md)

##### Returns

[`RTCDtlsTransport`](RTCDtlsTransport.md)

## Methods

### collectStats()

> **collectStats**(`timestamp`): [`RTCStats`](../interfaces/RTCStats.md)[]

#### Parameters

##### timestamp

`number`

#### Returns

[`RTCStats`](../interfaces/RTCStats.md)[]

***

### detachTrack()

> **detachTrack**(): `void`

Detach the current track without stopping the sender (`removeTrack`).
The same sender can resume sending after `replaceTrack(track)`.

#### Returns

`void`

***

### getDroppedHeaderExtensionStats()

> **getDroppedHeaderExtensionStats**(): [`DroppedHeaderExtensionStats`](../type-aliases/DroppedHeaderExtensionStats.md)

Werift extension: header extension data of given packets this sender did
not send, by reason (see [RtpHeaderExtensionMode](../type-aliases/RtpHeaderExtensionMode.md)).

#### Returns

[`DroppedHeaderExtensionStats`](../type-aliases/DroppedHeaderExtensionStats.md)

#### See

tests/media/headerExtensionForwarding.test.ts "落とした拡張は理由ごとに数え、再送では数えない"

***

### getParameters()

> **getParameters**(): [`RTCRtpSenderParameters`](../interfaces/RTCRtpSenderParameters.md)

The sender's current parameters (W3C webrtc-pc `getParameters()`), as a
new object on every call.

- `encodings`: copies of the send encodings.
- `codecs`: `[[SendCodecs]]`, the codecs the applied answer / pranswer
  negotiated for sending, in that description's priority order (the
  remote answer's order on the offerer, the local answer's order on the
  answerer; RTX and RED included), as W3C `RTCRtpCodecParameters`
  dictionaries (`sdpFmtpLine` is the `a=fmtp` line). Empty before an
  answer or pranswer is applied (also after `createOffer()`, an applied
  offer and `createAnswer()`); a rollback restores the earlier value.

`transactionId`, `headerExtensions` and `rtcp` are not returned yet.

#### Returns

[`RTCRtpSenderParameters`](../interfaces/RTCRtpSenderParameters.md)

***

### getRetransmissionBudgetStats()

> **getRetransmissionBudgetStats**(): [`RetransmissionBudgetStats`](../type-aliases/RetransmissionBudgetStats.md)

Werift extension: counters and current limit of the retransmission budget.

#### Returns

[`RetransmissionBudgetStats`](../type-aliases/RetransmissionBudgetStats.md)

***

### getRetransmissionHistoryStats()

> **getRetransmissionHistoryStats**(): [`RetransmissionHistoryStats`](../type-aliases/RetransmissionHistoryStats.md)

Werift extension: counters of the NACK retransmission history.

#### Returns

[`RetransmissionHistoryStats`](../type-aliases/RetransmissionHistoryStats.md)

***

### getSendQueueStats()

> **getSendQueueStats**(): [`SendQueueStats`](../type-aliases/SendQueueStats.md)

Werift extension: state and counters of the paced (GCC) send queue.

#### Returns

[`SendQueueStats`](../type-aliases/SendQueueStats.md)

***

### getStats()

> **getStats**(): `Promise`\<[`RTCStatsReport`](RTCStatsReport.md)\>

#### Returns

`Promise`\<[`RTCStatsReport`](RTCStatsReport.md)\>

***

### getStatsRootIds()

> **getStatsRootIds**(): `string`[]

#### Returns

`string`[]

***

### handleRtcpPacket()

> **handleRtcpPacket**(`rtcpPacket`, `firEntries?`): `void`

#### Parameters

##### rtcpPacket

[`RtcpPacket`](../type-aliases/RtcpPacket.md)

##### firEntries?

`firEntry`[]

Internal: the FCI entries of a FIR the router resolved to
this sender (see `KeyFrameRequestRouting`). Defaults to the entries for
the own SSRC.

#### Returns

`void`

***

### maybeInjectLossPadding()

> **maybeInjectLossPadding**(): `Promise`\<`number`\>

pin padding_rate while LossBased is `kIncreaseUsingPadding`.
Regular RTP padding (not probe/probation). Probe padding takes priority.

#### Returns

`Promise`\<`number`\>

***

### maybeInjectProbePadding()

> **maybeInjectProbePadding**(): `Promise`\<`number`\>

Inject RTP padding packets while a GCC probe cluster is active and media
alone has not yet filled min packets / min bitrate×duration.

Responsibility split:
- Estimator (`ProbeController` / `pendingProbePaddingPackets`) decides need
- Sender generates padding-only RTP on the RTX SSRC with a TWCC seq +
  `isProbation` and paces them

#### Returns

`Promise`\<`number`\>

***

### prepareSend()

> **prepareSend**(`params`): `void`

#### Parameters

##### params

[`RTCRtpParameters`](../interfaces/RTCRtpParameters.md)

#### Returns

`void`

***

### proposeSend()

> **proposeSend**(`codecs`): `void`

Internal: a pending remote offer proposes `codecs` for the answer while
the committed codec keeps sending until the final answer.

#### Parameters

##### codecs

[`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

#### Returns

`void`

***

### registerTrack()

> **registerTrack**(`track`): `void`

#### Parameters

##### track

[`MediaStreamTrack`](MediaStreamTrack.md)

#### Returns

`void`

***

### replaceRTP()

> **replaceRTP**(`header`, `discontinuity?`, `timestampStep?`): `void`

Schedule RTP continuity rewrite for the next packet that is actually sent.
The header argument is kept for API compatibility and is not used to compute
offsets. `discontinuity` does not change sequence or timestamp mapping.
`timestampStep` (default 1) is the only way to choose the timestamp increment
at the source-switch boundary.

Use this (or `MediaStreamTrack.notifySourceChanged`) when the RTP written
into this sender's track switches to another upstream source: the next
packet continues from the last sent one (`seq + 1`, `timestamp + step`)
and queued packets of the old source are dropped. Apps that send RTP
without `RTCRtpSender` (for example through `SrtpSession`) can use
`RtpTimelineRewriter` from werift-rtp instead.

#### Parameters

##### header

`Pick`\<[`RtpHeader`](RtpHeader.md), `"sequenceNumber"` \| `"timestamp"`\>

##### discontinuity?

`boolean` = `false`

##### timestampStep?

`number` = `1`

#### Returns

`void`

***

### replaceTrack()

> **replaceTrack**(`track`): `Promise`\<`void`\>

#### Parameters

##### track

[`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\> \| `null`

#### Returns

`Promise`\<`void`\>

***

### runRtcp()

> **runRtcp**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

***

### sendRtp()

> **sendRtp**(`rtp`, `options?`): `Promise`\<`void`\>

Send immediately by default or queue until DTLS is ready when pending RTP
is enabled. Each call settles only after its own packet is sent or dropped.

#### Parameters

##### rtp

`Buffer`\<`ArrayBufferLike`\> \| [`RtpPacket`](RtpPacket.md)

##### options?

[`SendRtpOptions`](../type-aliases/SendRtpOptions.md) = `{}`

#### Returns

`Promise`\<`void`\>

***

### setBandwidthEstimator()

> **setBandwidthEstimator**(`impl`): `void`

Replace the send-side bandwidth estimator used for TWCC-driven BWE.

Default is the lightweight [LightweightBandwidthEstimator](LightweightBandwidthEstimator.md). Pass e.g.
`new GccBandwidthEstimator()` to use Google Congestion Control.

Behavior on swap:
1. Bumps the estimator generation so in-flight sends discard
   `rtpPacketSent` delivery and in-flight [maybeInjectProbePadding](#maybeinjectprobepadding)
   loops exit (cancelled — no packets to disposed / previous estimator).
2. Stops delivering `rtpPacketSent` / `receiveTWCC` to the previous instance.
3. Unbinds the stable [onAvailableBitrate](#onavailablebitrate) bridge, then `dispose()`/`reset()` the old instance.
4. **Always** `reset()` the injected `impl` so a previously used instance
   starts clean (no implicit state merge), then rebinds the bridge.
5. Clears pendingUntrackedBytes and pacing credit so the next
   estimator's first `SentInfo.priorUnackedBytes` is 0.

Subscriptions to [onAvailableBitrate](#onavailablebitrate) on this sender are preserved.
Re-subscribe algorithm-specific events on the new concrete instance.

#### Parameters

##### impl

[`BandwidthEstimator`](../interfaces/BandwidthEstimator.md)

#### Returns

`void`

***

### setDtlsTransport()

> **setDtlsTransport**(`dtlsTransport`): `void`

#### Parameters

##### dtlsTransport

[`RTCDtlsTransport`](RTCDtlsTransport.md)

#### Returns

`void`

***

### setParameters()

> **setParameters**(`params`): `void`

#### Parameters

##### params

###### encodings?

`Record`\<`string`, `unknown`\>[]

#### Returns

`void`

***

### setSendEncodings()

> **setSendEncodings**(`encodings?`): `void`

#### Parameters

##### encodings?

`Record`\<`string`, `unknown`\>[] = `[]`

#### Returns

`void`

***

### setStreams()

> **setStreams**(`streams?`): `void`

#### Parameters

##### streams?

[`MediaStream`](MediaStream.md)[] = `[]`

#### Returns

`void`

***

### stop()

> **stop**(`__namedParameters?`): `void`

#### Parameters

##### \_\_namedParameters?

###### keepTrack?

`boolean` = `false`

#### Returns

`void`
