[**werift**](../README.md)

***

[werift](../globals.md) / RTCErrorEvent

# Class: RTCErrorEvent

The `error` event of [RTCDataChannel](RTCDataChannel.md) (W3C `RTCErrorEvent`).

## See

tests/datachannel/peerAbort.test.ts "the peer's pc.close() fires error (sctp-failure) before close on every channel"

## Extends

- `Event`

## Constructors

### Constructor

> **new RTCErrorEvent**(`type`, `init`): `RTCErrorEvent`

#### Parameters

##### type

`string`

##### init

###### error

`any`

#### Returns

`RTCErrorEvent`

#### Overrides

`globalThis.Event.constructor`

## Properties

### bubbles

> `readonly` **bubbles**: `boolean`

#### Inherited from

`globalThis.Event.bubbles`

***

### cancelable

> `readonly` **cancelable**: `boolean`

#### Inherited from

`globalThis.Event.cancelable`

***

### cancelBubble

> **cancelBubble**: `boolean`

#### Inherited from

`globalThis.Event.cancelBubble`

***

### composed

> `readonly` **composed**: `boolean`

#### Inherited from

`globalThis.Event.composed`

***

### currentTarget

> `readonly` **currentTarget**: `EventTarget` \| `null`

#### Inherited from

`globalThis.Event.currentTarget`

***

### defaultPrevented

> `readonly` **defaultPrevented**: `boolean`

#### Inherited from

`globalThis.Event.defaultPrevented`

***

### error

> `readonly` **error**: `any`

***

### eventPhase

> `readonly` **eventPhase**: `0` \| `2`

#### Inherited from

`globalThis.Event.eventPhase`

***

### isTrusted

> `readonly` **isTrusted**: `boolean`

#### Inherited from

`globalThis.Event.isTrusted`

***

### returnValue

> **returnValue**: `boolean`

#### Inherited from

`globalThis.Event.returnValue`

***

### srcElement

> `readonly` **srcElement**: `EventTarget` \| `null`

#### Inherited from

`globalThis.Event.srcElement`

***

### target

> `readonly` **target**: `EventTarget` \| `null`

#### Inherited from

`globalThis.Event.target`

***

### timeStamp

> `readonly` **timeStamp**: `number`

#### Inherited from

`globalThis.Event.timeStamp`

***

### type

> `readonly` **type**: `string`

#### Inherited from

`globalThis.Event.type`

## Methods

### composedPath()

> **composedPath**(): \[`EventTarget`?\]

#### Returns

\[`EventTarget`?\]

#### Inherited from

`globalThis.Event.composedPath`

***

### initEvent()

> **initEvent**(`type`, `bubbles?`, `cancelable?`): `void`

#### Parameters

##### type

`string`

##### bubbles?

`boolean`

##### cancelable?

`boolean`

#### Returns

`void`

#### Inherited from

`globalThis.Event.initEvent`

***

### preventDefault()

> **preventDefault**(): `void`

#### Returns

`void`

#### Inherited from

`globalThis.Event.preventDefault`

***

### stopImmediatePropagation()

> **stopImmediatePropagation**(): `void`

#### Returns

`void`

#### Inherited from

`globalThis.Event.stopImmediatePropagation`

***

### stopPropagation()

> **stopPropagation**(): `void`

#### Returns

`void`

#### Inherited from

`globalThis.Event.stopPropagation`
