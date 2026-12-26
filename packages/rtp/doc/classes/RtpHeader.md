[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / RtpHeader

# Class: RtpHeader

## Constructors

### Constructor

> **new RtpHeader**(`props?`): `RtpHeader`

#### Parameters

##### props?

`Partial`\<`RtpHeader`\> \| `undefined` = `undefined`

#### Returns

`RtpHeader`

## Properties

### csrc

> **csrc**: `number`[] = `[]`

***

### csrcLength

> **csrcLength**: `number` = `0`

***

### extension

> **extension**: `boolean` = `false`

***

### extensionLength?

> `optional` **extensionLength?**: `number`

deserialize only

***

### extensionProfile

> **extensionProfile**: [`ExtensionProfile`](../type-aliases/ExtensionProfile.md) = `ExtensionProfiles.OneByte`

***

### extensions

> **extensions**: [`Extension`](../type-aliases/Extension.md)[] = `[]`

***

### marker

> **marker**: `boolean` = `false`

***

### padding

> **padding**: `boolean` = `false`

***

### paddingSize

> **paddingSize**: `number` = `0`

***

### payloadOffset

> **payloadOffset**: `number` = `0`

***

### payloadType

> **payloadType**: `number` = `0`

***

### sequenceNumber

> **sequenceNumber**: `number` = `0`

16bit, 初期値はランダムである必要があります

***

### ssrc

> **ssrc**: `number` = `0`

***

### timestamp

> **timestamp**: `number` = `0`

32bit microsec (milli/1000), 初期値はランダムである必要があります

***

### version

> **version**: `number` = `2`

## Accessors

### serializeSize

#### Get Signature

> **get** **serializeSize**(): `number`

##### Returns

`number`

## Methods

### serialize()

> **serialize**(`size`): `Buffer`\<`ArrayBuffer`\>

#### Parameters

##### size

`number`

#### Returns

`Buffer`\<`ArrayBuffer`\>

***

### deSerialize()

> `static` **deSerialize**(`rawPacket`, `options?`): `RtpHeader`

#### Parameters

##### rawPacket

`Buffer`

##### options?

[`RtpHeaderDeSerializeOptions`](../type-aliases/RtpHeaderDeSerializeOptions.md) = `{}`

#### Returns

`RtpHeader`
