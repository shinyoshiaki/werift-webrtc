[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Red

# Class: Red

## Constructors

### Constructor

> **new Red**(): `Red`

#### Returns

`Red`

## Properties

### blocks

> **blocks**: `object`[] = `[]`

#### block

> **block**: `Buffer`

#### blockPT

> **blockPT**: `number`

#### timestampOffset?

> `optional` **timestampOffset?**: `number`

14bit

***

### header

> **header**: [`RedHeader`](RedHeader.md)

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

#### Call Signature

> `static` **deSerialize**(`buffer`): `Red`

##### Parameters

###### buffer

`Buffer`

##### Returns

`Red`

#### Call Signature

> `static` **deSerialize**(`buffer`): `Red`

##### Parameters

###### buffer

`ArrayBuffer`

##### Returns

`Red`
