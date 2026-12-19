[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpTransceiver

# Class: RTCRtpTransceiver

## Constructors

### Constructor

> **new RTCRtpTransceiver**(`kind`, `dtlsTransport`, `receiver`, `sender`, `_direction`): `RTCRtpTransceiver`

#### Parameters

##### kind

[`Kind`](../type-aliases/Kind.md)

##### dtlsTransport

[`RTCDtlsTransport`](RTCDtlsTransport.md) \| `undefined`

##### receiver

[`RTCRtpReceiver`](RTCRtpReceiver.md)

##### sender

[`RTCRtpSender`](RTCRtpSender.md)

##### \_direction

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

#### Returns

`RTCRtpTransceiver`

## Properties

### \_codecs

> **\_codecs**: [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] = `[]`

***

### codecPreferencesNeedResolution

> **codecPreferencesNeedResolution**: `boolean` = `false`

***

### headerExtensions

> **headerExtensions**: [`RTCRtpHeaderExtensionParameters`](RTCRtpHeaderExtensionParameters.md)[] = `[]`

***

### id

> `readonly` **id**: `string`

***

### kind

> `readonly` **kind**: [`Kind`](../type-aliases/Kind.md)

***

### mid

> **mid**: `string` \| `null` = `null`

***

### mLineIndex?

> `optional` **mLineIndex?**: `number`

***

### negotiatedCodecsStale

> **negotiatedCodecsStale**: `boolean` = `false`

Internal: an application change (`markCodecsForResolution`) made the
negotiated `codecs`, kept live, stale for the next answer: it resolves
them again, as for empty codecs. The next write of `codecs` clears it.

***

### offerDirection

> **offerDirection**: `"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

***

### onCodecPreferencesChanged

> `readonly` **onCodecPreferencesChanged**: [`Event`](Event.md)\<\[\]\>

***

### onTrack

> `readonly` **onTrack**: [`Event`](Event.md)\<\[[`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>, `RTCRtpTransceiver`\]\>

***

### options

> **options**: `Partial`\<[`TransceiverOptions`](../interfaces/TransceiverOptions.md)\> = `{}`

***

### pendingLocalOfferCodecs?

> `optional` **pendingLocalOfferCodecs?**: [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

***

### pendingRejection

> **pendingRejection**: `boolean` = `false`

remote offer の m-line を拒否予定 (answer 未確定)。
確定するまで既存の RTP pipeline / track は維持し、rollback で false に戻す。

***

### receiver

> **receiver**: [`RTCRtpReceiver`](RTCRtpReceiver.md)

***

### rejected

> **rejected**: `boolean` = `false`

共通 codec がない / remote port 0 のため answer で拒否することが確定した。
`inactive` や app の `stop()` とは区別し、確定後は `stopped` も true になる。

***

### sender

> **sender**: [`RTCRtpSender`](RTCRtpSender.md)

***

### stopped

> **stopped**: `boolean` = `false`

port 0 の交渉が確定し、m-line が停止した transceiver

***

### stopping

> **stopping**: `boolean` = `false`

stop() 済み、または停止が確定した transceiver

***

### usedForSender

> **usedForSender**: `boolean` = `false`

`currentDirection` has been `sendrecv` / `sendonly` (a pranswer's
included): `addTrack()` does not reuse this transceiver (W3C addTrack).
It never goes back to false, also not by a rollback.

#### See

 - tests/negotiation/cases/negotiationTransactionAddTrackReuse.test.ts "addTrack() does not reuse a transceiver negotiated to send whose track $detach took off"
 - tests/negotiation/cases/negotiationTransactionAddTrackReuse.test.ts "addTrack() does not reuse a transceiver a remote pranswer negotiated to send, after the $finish"

## Accessors

### associated

#### Get Signature

> **get** **associated**(): `boolean`

m-line (MID / index) と関連付け済みか

##### Returns

`boolean`

***

### codecPreferences

#### Get Signature

> **get** **codecPreferences**(): readonly [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] \| `undefined`

##### Returns

readonly [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] \| `undefined`

***

### codecs

#### Get Signature

> **get** **codecs**(): [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

##### Returns

[`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

#### Set Signature

> **set** **codecs**(`codecs`): `void`

The negotiated codecs this transceiver receives with (and, unless
`sendCodecs` differs, sends with): the codecs of the applied
description that the receiver, the router, the depacketizer, the next
offer (`TransceiverManager.resolveOfferCodecs`) and `getPayloadType()`
use. Writing it makes the send codecs the same again.

##### Parameters

###### codecs

[`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

##### Returns

`void`

***

### currentDirection

#### Get Signature

> **get** **currentDirection**(): [`CurrentDirection`](../type-aliases/CurrentDirection.md) \| `null`

RFC 8829 4.2.5. last negotiated direction

##### Returns

[`CurrentDirection`](../type-aliases/CurrentDirection.md) \| `null`

***

### direction

#### Get Signature

> **get** **direction**(): `"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

RFC 8829 4.2.4. setDirectionに渡された最後の値を示します

##### Returns

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

#### Set Signature

> **set** **direction**(`direction`): `void`

##### Parameters

###### direction

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

##### Returns

`void`

***

### dtlsTransport

#### Get Signature

> **get** **dtlsTransport**(): [`RTCDtlsTransport`](RTCDtlsTransport.md)

##### Returns

[`RTCDtlsTransport`](RTCDtlsTransport.md)

***

### heldByApplication

#### Get Signature

> **get** **heldByApplication**(): `boolean`

Internal: the application uses this transceiver, so a rollback keeps it
even if a remote offer created it. It is held once `addTrack()` attached a
track to it (W3C rollback: only a transceiver addTrack never touched is
removed), also after `replaceTrack(null)` / `removeTrack()` detached that
track, or while its sender has a track (werift keeps one given a track by
`replaceTrack()` alone). stop(), a direction or codec preferences set on a
remote-created transceiver do not keep it. Only a remote-created
transceiver can be removed, and `addTrack()` reusing one sets
`reusedForAddTrack`; one `addTrack()` created has `createdBy: "addTrack"`.
Both are instance state a rollback does not restore.

##### Returns

`boolean`

***

### msid

#### Get Signature

> **get** **msid**(): `string`

##### Returns

`string`

***

### msids

#### Get Signature

> **get** **msids**(): `string`[]

##### Returns

`string`[]

***

### needsCodecResolution

#### Get Signature

> **get** **needsCodecResolution**(): `boolean`

Internal: the next answer resolves this transceiver's codecs again.

##### Returns

`boolean`

## Methods

### addTrack()

> **addTrack**(`track`): `void`

#### Parameters

##### track

[`MediaStreamTrack`](MediaStreamTrack.md)

#### Returns

`void`

***

### collectCodecStats()

> **collectCodecStats**(`timestamp`): [`RTCStats`](../interfaces/RTCStats.md)[]

#### Parameters

##### timestamp

`number`

#### Returns

[`RTCStats`](../interfaces/RTCStats.md)[]

***

### forceStop()

> **forceStop**(): `void`

#### Returns

`void`

***

### getCodecStats()

> **getCodecStats**(): [`RTCStats`](../interfaces/RTCStats.md)[]

#### Returns

[`RTCStats`](../interfaces/RTCStats.md)[]

***

### getPayloadType()

> **getPayloadType**(`mimeType`): `number` \| `undefined`

#### Parameters

##### mimeType

`string`

#### Returns

`number` \| `undefined`

***

### markCodecsForResolution()

> **markCodecsForResolution**(): `void`

Internal: an application change makes the next offer / answer resolve
this transceiver's codecs again. The live sender and receiver keep the
committed codecs until a description is committed.

A negotiated transceiver keeps `codecs` (the negotiated codecs that
`getPayloadType()`, stats and the live tables use): its offers are
resolved again every time anyway, keeping these payload types
(`TransceiverManager.resolveOfferCodecs`).

#### Returns

`void`

***

### setCodecPreferences()

> **setCodecPreferences**(`codecs`): `void`

The codecs (and their order) this transceiver offers and receives with,
as `RTCRtpCodecParameters` or W3C `RTCRtpCodec` dictionaries
(`{ mimeType, clockRate, channels?, sdpFmtpLine? }`). An empty array
clears the preferences. They do not limit what this endpoint sends: a
remote answer may negotiate another configured codec for sending.

#### Parameters

##### codecs

([`RTCRtpCodecParameters`](RTCRtpCodecParameters.md) \| [`RTCRtpCodec`](../interfaces/RTCRtpCodec.md))[]

#### Returns

`void`

***

### setCurrentDirection()

> **setCurrentDirection**(`direction`): `void`

#### Parameters

##### direction

[`CurrentDirection`](../type-aliases/CurrentDirection.md) \| `undefined`

#### Returns

`void`

***

### setDirection()

> **setDirection**(`direction`): `void`

#### Parameters

##### direction

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

#### Returns

`void`

***

### setDtlsTransport()

> **setDtlsTransport**(`dtls`): `void`

#### Parameters

##### dtls

[`RTCDtlsTransport`](RTCDtlsTransport.md)

#### Returns

`void`

***

### stop()

> **stop**(): `void`

https://www.w3.org/TR/webrtc/#dom-rtcrtptransceiver-stop
送受信をただちに止めて資源を解放し、次の自分の offer で port 0 を交渉する。
冪等で、2 回目以降は何もしない。

#### Returns

`void`
