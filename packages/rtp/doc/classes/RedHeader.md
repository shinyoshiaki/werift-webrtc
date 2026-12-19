[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / RedHeader

# Class: RedHeader

## Constructors

### Constructor

> **new RedHeader**(): `RedHeader`

#### Returns

`RedHeader`

## Properties

### fields

> **fields**: `RedHeaderField`[] = `[]`

## Methods

### serialize()

> **serialize**(`log?`): `Buffer`\<`ArrayBuffer`\>

#### Parameters

##### log?

`Log`

#### Returns

`Buffer`\<`ArrayBuffer`\>

***

### deSerialize()

> `static` **deSerialize**(`buf`): readonly \[`RedHeader`, `number`\]

#### Parameters

##### buf

`Buffer`

#### Returns

readonly \[`RedHeader`, `number`\]
