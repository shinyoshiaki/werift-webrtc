[**werift**](../README.md)

***

[werift](../globals.md) / RTCDataChannelEvent

# Class: RTCDataChannelEvent

`datachannel` (W3C WebRTC §6.3): the peer created `channel`.

## Extends

- `Event`

## Constructors

### Constructor

> **new RTCDataChannelEvent**(`type`, `init`): `RTCDataChannelEvent`

#### Parameters

##### type

`string`

##### init

[`RTCDataChannelEventInit`](../interfaces/RTCDataChannelEventInit.md)

#### Returns

`RTCDataChannelEvent`

#### Overrides

`Event.constructor`

## Properties

### bubbles

> `readonly` **bubbles**: `boolean`

#### Inherited from

`Event.bubbles`

***

### cancelable

> `readonly` **cancelable**: `boolean`

#### Inherited from

`Event.cancelable`

***

### cancelBubble

> **cancelBubble**: `boolean`

#### Inherited from

`Event.cancelBubble`

***

### channel

> `readonly` **channel**: [`RTCDataChannel`](RTCDataChannel.md)

***

### composed

> `readonly` **composed**: `boolean`

#### Inherited from

`Event.composed`

***

### currentTarget

> `readonly` **currentTarget**: `EventTarget` \| `null`

#### Inherited from

`Event.currentTarget`

***

### defaultPrevented

> `readonly` **defaultPrevented**: `boolean`

#### Inherited from

`Event.defaultPrevented`

***

### eventPhase

> `readonly` **eventPhase**: `0` \| `2`

#### Inherited from

`Event.eventPhase`

***

### isTrusted

> `readonly` **isTrusted**: `boolean`

#### Inherited from

`Event.isTrusted`

***

### returnValue

> **returnValue**: `boolean`

#### Inherited from

`Event.returnValue`

***

### srcElement

> `readonly` **srcElement**: `EventTarget` \| `null`

#### Inherited from

`Event.srcElement`

***

### target

> `readonly` **target**: `EventTarget` \| `null`

#### Inherited from

`Event.target`

***

### timeStamp

> `readonly` **timeStamp**: `number`

#### Inherited from

`Event.timeStamp`

***

### type

> `readonly` **type**: `string`

#### Inherited from

`Event.type`

## Methods

### composedPath()

> **composedPath**(): \[`EventTarget`?\]

#### Returns

\[`EventTarget`?\]

#### Inherited from

`Event.composedPath`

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

`Event.initEvent`

***

### preventDefault()

> **preventDefault**(): `void`

#### Returns

`void`

#### Inherited from

`Event.preventDefault`

***

### stopImmediatePropagation()

> **stopImmediatePropagation**(): `void`

#### Returns

`void`

#### Inherited from

`Event.stopImmediatePropagation`

***

### stopPropagation()

> **stopPropagation**(): `void`

#### Returns

`void`

#### Inherited from

`Event.stopPropagation`
