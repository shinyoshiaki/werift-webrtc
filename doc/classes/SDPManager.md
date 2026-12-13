[**werift**](../README.md)

***

[werift](../globals.md) / SDPManager

# Class: SDPManager

## Constructors

### Constructor

> **new SDPManager**(`__namedParameters`): `SDPManager`

#### Parameters

##### \_\_namedParameters

###### bundleCandidates?

[`BundleCandidates`](../type-aliases/BundleCandidates.md)

###### bundlePolicy?

[`BundlePolicy`](../type-aliases/BundlePolicy.md)

###### cname

`string`

###### iceOptionIce2?

`boolean`

Add `ice2` (RFC 8445 §10) to the local ice-options.

###### iceOptionSped?

() => `boolean`

Add `sped` while it returns true (`PeerConfig.sped`, which may change
until a DTLS transport exists).

###### iceRenomination?

`boolean`

###### midSuffix?

`boolean`

###### mLineReuse?

`"standard"` \| `"aggressive"`

#### Returns

`SDPManager`

## Properties

### bundleCandidates

> `readonly` **bundleCandidates**: [`BundleCandidates`](../type-aliases/BundleCandidates.md)

***

### bundlePolicy?

> `readonly` `optional` **bundlePolicy?**: [`BundlePolicy`](../type-aliases/BundlePolicy.md)

***

### cname

> `readonly` **cname**: `string`

***

### currentLocalDescription?

> `optional` **currentLocalDescription?**: [`SessionDescription`](SessionDescription.md)

***

### currentRemoteDescription?

> `optional` **currentRemoteDescription?**: [`SessionDescription`](SessionDescription.md)

***

### iceRenomination

> `readonly` **iceRenomination**: `boolean`

`PeerConfig.iceRenomination`: descriptions advertise `a=ice-options:renomination`.

***

### midSuffix

> `readonly` **midSuffix**: `boolean`

***

### mLineReuse

> `readonly` **mLineReuse**: `"standard"` \| `"aggressive"`

***

### pendingLocalDescription?

> `optional` **pendingLocalDescription?**: [`SessionDescription`](SessionDescription.md)

***

### pendingRemoteDescription?

> `optional` **pendingRemoteDescription?**: [`SessionDescription`](SessionDescription.md)

## Accessors

### iceOptions

#### Get Signature

> **get** **iceOptions**(): `string`

Local `a=ice-options` tokens written on every m-line. With SPED this
includes `sped`: draft-hancke-webrtc-sped-00 negotiates SPED in band, but
Chromium (`WebRTC-IceHandshakeDtls`) and Pion only keep it when the offer
advertises `sped`, so a werift offer without it turns SPED off on them
(`e2e/tests/sped`, `npm run sped:ci` in `e2e/`).

##### See

tests/integrate/iceOptions.test.ts "sped: true の offer / answer は全 m-line に a=ice-options:trickle sped を出力し、sped なしでは出さない"

##### Returns

`string`

***

### inactiveRemoteMedia

#### Get Signature

> **get** **inactiveRemoteMedia**(): [`MediaDescription`](MediaDescription.md) \| `undefined`

##### Returns

[`MediaDescription`](MediaDescription.md) \| `undefined`

***

### localDescription

#### Get Signature

> **get** **localDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `undefined`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `undefined`

***

### negotiatedBundleTags

#### Get Signature

> **get** **negotiatedBundleTags**(): `string`[]

確定済み answer の BUNDLE tag (各 group の先頭 MID)

##### Returns

`string`[]

***

### remoteDescription

#### Get Signature

> **get** **remoteDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `undefined`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `undefined`

***

### remoteIsBundled

#### Get Signature

> **get** **remoteIsBundled**(): [`GroupDescription`](GroupDescription.md) \| `undefined`

##### Returns

[`GroupDescription`](GroupDescription.md) \| `undefined`

## Methods

### addTransportDescription()

> **addTransportDescription**(`media`, `dtlsTransport`, `__namedParameters?`): `void`

トランスポートの情報をMediaDescriptionに追加

#### Parameters

##### media

[`MediaDescription`](MediaDescription.md)

##### dtlsTransport

[`RTCDtlsTransport`](RTCDtlsTransport.md)

##### \_\_namedParameters?

###### applied?

`boolean` = `false`

#### Returns

`void`

***

### allocateMid()

> **allocateMid**(`type?`): `string`

一意のMIDを割り当て

#### Parameters

##### type?

`""` \| `"dc"` \| `"av"` = `""`

#### Returns

`string`

***

### applyRemoteDescription()

> **applyRemoteDescription**(`remoteSdp`): `void`

#### Parameters

##### remoteSdp

[`SessionDescription`](SessionDescription.md)

#### Returns

`void`

***

### buildAnswerSdp()

> **buildAnswerSdp**(`__namedParameters`): [`SessionDescription`](SessionDescription.md)

アンサーSDPを構築

#### Parameters

##### \_\_namedParameters

###### sctpTransport

[`RTCSctpTransport`](RTCSctpTransport.md) \| `undefined`

###### signalingState

`string`

###### startsNewDtlsAssociation?

(`transport`) => `boolean` = `...`

The offer replaces the transport's DTLS association (RFC 8842 section
3.1): its role is chosen as for a new association.

###### transceivers

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

###### transportByMid?

`Map`\<`string`, [`RTCDtlsTransport`](RTCDtlsTransport.md)\>

#### Returns

[`SessionDescription`](SessionDescription.md)

***

### buildOfferSdp()

> **buildOfferSdp**(`transceivers`, `sctpTransport`, `offerCodecs?`): [`SessionDescription`](SessionDescription.md)

オファーSDPを構築

#### Parameters

##### transceivers

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

##### sctpTransport

[`RTCSctpTransport`](RTCSctpTransport.md) \| `undefined`

##### offerCodecs?

`ReadonlyMap`\<[`RTCRtpTransceiver`](RTCRtpTransceiver.md), [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]\>

offer codecs that differ from `transceiver.codecs` (resolveOfferCodecs)

#### Returns

[`SessionDescription`](SessionDescription.md)

***

### createMediaDescriptionForSctp()

> **createMediaDescriptionForSctp**(`sctp`): [`MediaDescription`](MediaDescription.md)

MediaDescriptionをSCTP用に作成

#### Parameters

##### sctp

[`RTCSctpTransport`](RTCSctpTransport.md)

#### Returns

[`MediaDescription`](MediaDescription.md)

***

### createMediaDescriptionForTransceiver()

> **createMediaDescriptionForTransceiver**(`transceiver`, `direction`, `codecs?`): [`MediaDescription`](MediaDescription.md)

MediaDescriptionをトランシーバー用に作成

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### direction

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

##### codecs?

[`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] = `transceiver.codecs`

codecs to describe; the transceiver's negotiated codecs by default

#### Returns

[`MediaDescription`](MediaDescription.md)

***

### createRejectedMediaDescription()

> **createRejectedMediaDescription**(`source`, `dtlsTransport?`): [`MediaDescription`](MediaDescription.md)

拒否 / 停止した m-line を作成する (RFC 3264 §6 / RFC 8829 §5.3.1)。
port は 0、proto と MID は元の m-line を保ち、fmt は少なくとも 1 token 残す。
拒否 m-line は RTP/RTCP を流さないので `a=rtcp` / `a=rtcp-mux` を載せない (#705 以降の出力形式を保つ)。

#### Parameters

##### source

###### codecs

[`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]

###### fmt

(`string` \| `number`)[]

###### kind

[`Kind`](../type-aliases/Kind.md)

###### mid?

`string`

###### profile

`string`

##### dtlsTransport?

[`RTCDtlsTransport`](RTCDtlsTransport.md)

#### Returns

[`MediaDescription`](MediaDescription.md)

***

### parseSdp()

> **parseSdp**(`__namedParameters`): [`SessionDescription`](SessionDescription.md)

#### Parameters

##### \_\_namedParameters

###### isLocal

`boolean`

###### sdp

`string`

###### signalingState

`string`

###### type

`"offer"` \| `"answer"` \| `"pranswer"`

#### Returns

[`SessionDescription`](SessionDescription.md)

***

### registerMid()

> **registerMid**(`mid`): `void`

#### Parameters

##### mid

`string`

#### Returns

`void`

***

### rollbackLocalDescription()

> **rollbackLocalDescription**(`signalingState`): `void`

#### Parameters

##### signalingState

`string`

#### Returns

`void`

***

### setLocal()

> **setLocal**(`description`, `transceivers`, `sctpTransport?`, `transportByMid?`): `void`

ローカルセッション記述を設定し、トランスポート情報を追加する

#### Parameters

##### description

[`SessionDescription`](SessionDescription.md)

##### transceivers

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

##### sctpTransport?

###### dtlsTransport

[`RTCDtlsTransport`](RTCDtlsTransport.md)

###### mid?

`string`

##### transportByMid?

`Map`\<`string`, [`RTCDtlsTransport`](RTCDtlsTransport.md)\>

#### Returns

`void`

***

### setLocalDescription()

> **setLocalDescription**(`description`): `void`

#### Parameters

##### description

[`SessionDescription`](SessionDescription.md)

#### Returns

`void`

***

### setRemoteDescription()

> **setRemoteDescription**(`sessionDescription`, `signalingState`): [`SessionDescription`](SessionDescription.md) \| `undefined`

#### Parameters

##### sessionDescription

[`RTCSessionDescriptionInit`](../interfaces/RTCSessionDescriptionInit.md)

##### signalingState

`string`

#### Returns

[`SessionDescription`](SessionDescription.md) \| `undefined`

***

### validateRemoteDescription()

> **validateRemoteDescription**(`remoteSdp`): `void`

状態を変更する前の remote description の検証。失敗時は signaling state /
descriptions を保つ。answer / pranswer は pending local offer と共通 codec を持つ。
(re-offer による BUNDLE の分割・統合は negotiation transaction が staged topology として扱う)

#### Parameters

##### remoteSdp

[`SessionDescription`](SessionDescription.md)

#### Returns

`void`
