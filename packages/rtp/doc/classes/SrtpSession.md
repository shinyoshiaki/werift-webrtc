[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / SrtpSession

# Class: SrtpSession

## Extends

- `Session`\<`SrtpContext`\>

## Constructors

### Constructor

> **new SrtpSession**(`config`): `SrtpSession`

#### Parameters

##### config

`Config`

#### Returns

`SrtpSession`

#### Overrides

`Session<SrtpContext>.constructor`

## Properties

### config

> **config**: `Config`

***

### localContext

> **localContext**: `SrtpContext`

#### Inherited from

`Session.localContext`

***

### onData?

> `optional` **onData?**: (`buf`) => `void`

#### Parameters

##### buf

`Buffer`

#### Returns

`void`

#### Inherited from

`Session.onData`

***

### remoteContext

> **remoteContext**: `SrtpContext`

#### Inherited from

`Session.remoteContext`

## Methods

### decrypt()

> **decrypt**(`buf`): `Buffer`\<`ArrayBufferLike`\>

#### Parameters

##### buf

`Buffer`

#### Returns

`Buffer`\<`ArrayBufferLike`\>

***

### encrypt()

> **encrypt**(`payload`, `header`): `Buffer`\<`ArrayBuffer`\>

#### Parameters

##### payload

`Buffer`

##### header

[`RtpHeader`](RtpHeader.md)

#### Returns

`Buffer`\<`ArrayBuffer`\>

***

### start()

> **start**(`localMasterKey`, `localMasterSalt`, `remoteMasterKey`, `remoteMasterSalt`, `profile`): `void`

#### Parameters

##### localMasterKey

`Buffer`

##### localMasterSalt

`Buffer`

##### remoteMasterKey

`Buffer`

##### remoteMasterSalt

`Buffer`

##### profile

`number`

#### Returns

`void`
