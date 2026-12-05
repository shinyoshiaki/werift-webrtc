[**werift**](../README.md)

***

[werift](../globals.md) / SessionDescription

# Class: SessionDescription

## Constructors

### Constructor

> **new SessionDescription**(): `SessionDescription`

#### Returns

`SessionDescription`

## Properties

### dtlsFingerprints

> **dtlsFingerprints**: [`RTCDtlsFingerprint`](RTCDtlsFingerprint.md)[] = `[]`

***

### dtlsRole

> **dtlsRole**: [`DtlsRole`](../type-aliases/DtlsRole.md)

***

### extMapAllowMixed

> **extMapAllowMixed**: `boolean` = `true`

***

### group

> **group**: [`GroupDescription`](GroupDescription.md)[] = `[]`

***

### host?

> `optional` **host?**: `string`

***

### iceLite

> **iceLite**: `boolean`

***

### iceOptions

> **iceOptions**: `string`

***

### icePassword

> **icePassword**: `string`

***

### iceUsernameFragment

> **iceUsernameFragment**: `string`

***

### media

> **media**: [`MediaDescription`](MediaDescription.md)[] = `[]`

***

### msidSemantic

> **msidSemantic**: [`GroupDescription`](GroupDescription.md)[] = `[]`

***

### name

> **name**: `string` = `"-"`

***

### origin?

> `optional` **origin?**: `string`

***

### time

> **time**: `string` = `"0 0"`

***

### type

> **type**: `"offer"` \| `"answer"` \| `"pranswer"`

***

### version

> **version**: `number` = `0`

## Accessors

### string

#### Get Signature

> **get** **string**(): `string`

##### Returns

`string`

## Methods

### toJSON()

> **toJSON**(): [`RTCSessionDescription`](RTCSessionDescription.md)

#### Returns

[`RTCSessionDescription`](RTCSessionDescription.md)

***

### toSdp()

> **toSdp**(): `object`

#### Returns

`object`

##### sdp

> **sdp**: `string`

##### type

> **type**: `"offer"` \| `"answer"` \| `"pranswer"`

***

### webrtcTrackId()

> **webrtcTrackId**(`media`): `string` \| `undefined`

#### Parameters

##### media

[`MediaDescription`](MediaDescription.md)

#### Returns

`string` \| `undefined`

***

### parse()

> `static` **parse**(`sdp`): `SessionDescription`

Parse an SDP. Throws an `OperationError` `DOMException` when the
description is outside [SDP\_PARSE\_LIMITS](../variables/SDP_PARSE_LIMITS.md).

#### Parameters

##### sdp

`string`

#### Returns

`SessionDescription`
