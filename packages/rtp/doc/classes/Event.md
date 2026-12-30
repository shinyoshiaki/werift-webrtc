[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Event

# Class: Event\<T\>

## Type Parameters

### T

`T` *extends* `any`[]

## Constructors

### Constructor

> **new Event**\<`T`\>(`options?`): `Event`\<`T`\>

#### Parameters

##### options?

###### onListenerError?

(`e`) => `void`

When given, a throwing subscriber is
reported to it and the remaining subscribers still run. Without it the
first exception propagates out of `execute` (default).

#### Returns

`Event`\<`T`\>

## Properties

### ended

> **ended**: `boolean` = `false`

***

### onended?

> `optional` **onended?**: () => `void`

#### Returns

`void`

## Accessors

### length

#### Get Signature

> **get** **length**(): `number`

##### Returns

`number`

***

### returnListener

#### Get Signature

> **get** **returnListener**(): `object`

##### Returns

`object`

###### asPromise

> **asPromise**: (`timeLimit?`) => `Promise`\<`T`\>

###### Parameters

###### timeLimit?

`number`

###### Returns

`Promise`\<`T`\>

###### once

> **once**: (`execute`, `complete?`, `error?`) => `void`

###### Parameters

###### execute

`EventExecute`\<`T`\>

###### complete?

`EventComplete`

###### error?

`EventError`

###### Returns

`void`

###### subscribe

> **subscribe**: (`execute`, `complete?`, `error?`) => `object`

###### Parameters

###### execute

`EventExecute`\<`T`\>

###### complete?

`EventComplete`

###### error?

`EventError`

###### Returns

`object`

###### disposer

> **disposer**: (`disposer`) => `void`

###### Parameters

###### disposer

[`EventDisposer`](EventDisposer.md)

###### Returns

`void`

###### unSubscribe

> **unSubscribe**: () => `void`

###### Returns

`void`

***

### returnTrigger

#### Get Signature

> **get** **returnTrigger**(): `object`

##### Returns

`object`

###### complete

> **complete**: () => `void`

###### Returns

`void`

###### error

> **error**: (`e`) => `void`

###### Parameters

###### e

`any`

###### Returns

`void`

###### execute

> **execute**: (...`args`) => `void`

###### Parameters

###### args

...`T`

###### Returns

`void`

## Methods

### allUnsubscribe()

> **allUnsubscribe**(): `void`

#### Returns

`void`

***

### asPromise()

> **asPromise**(`timeLimit?`): `Promise`\<`T`\>

#### Parameters

##### timeLimit?

`number`

#### Returns

`Promise`\<`T`\>

***

### complete()

> **complete**(): `void`

#### Returns

`void`

***

### error()

> **error**(`e`): `void`

#### Parameters

##### e

`any`

#### Returns

`void`

***

### execute()

> **execute**(...`args`): `void`

#### Parameters

##### args

...`T`

#### Returns

`void`

***

### executeIsolated()

> **executeIsolated**(`onError`, ...`args`): `void`

Like [execute](#execute), but every synchronous subscriber runs even if an
earlier one throws: each exception is passed to `onError` instead of
ending the iteration. For events whose later subscribers carry internal
work (state propagation, cleanup) that an application subscriber
registered before them must not be able to skip.

#### Parameters

##### onError

(`error`) => `void`

##### args

...`T`

#### Returns

`void`

***

### executeUntil()

> **executeUntil**(`shouldStop`, `onError`, ...`args`): `void`

Like [executeIsolated](#executeisolated), but `shouldStop` is checked before each
subscriber: once it returns true, the remaining subscribers are not
called (a DOM-like `stopImmediatePropagation`). A subscriber that
throws is reported to `onError` and the next one still runs. One added
during the call is not called; one removed during it is skipped. The
promise subscribers (`queuingSubscribe`) are not run when stopped.

#### Parameters

##### shouldStop

() => `boolean`

##### onError

(`error`) => `void`

##### args

...`T`

#### Returns

`void`

***

### once()

> **once**(`execute`, `complete?`, `error?`): `void`

#### Parameters

##### execute

`EventExecute`\<`T`\>

##### complete?

`EventComplete`

##### error?

`EventError`

#### Returns

`void`

***

### onerror()

> **onerror**(`e`): `void`

#### Parameters

##### e

`any`

#### Returns

`void`

***

### pipe()

> **pipe**(`e`): `void`

#### Parameters

##### e

`Event`\<`T`\>

#### Returns

`void`

***

### queuingSubscribe()

> **queuingSubscribe**(`execute`, `complete?`, `error?`): `object`

#### Parameters

##### execute

`PromiseEventExecute`\<`T`\>

##### complete?

`EventComplete`

##### error?

`EventError`

#### Returns

`object`

##### disposer

> **disposer**: (`disposer`) => `void`

###### Parameters

###### disposer

[`EventDisposer`](EventDisposer.md)

###### Returns

`void`

##### unSubscribe

> **unSubscribe**: () => `void`

###### Returns

`void`

***

### subscribe()

> **subscribe**(`execute`, `complete?`, `error?`): `object`

#### Parameters

##### execute

`EventExecute`\<`T`\>

##### complete?

`EventComplete`

##### error?

`EventError`

#### Returns

`object`

##### disposer

> **disposer**: (`disposer`) => `void`

###### Parameters

###### disposer

[`EventDisposer`](EventDisposer.md)

###### Returns

`void`

##### unSubscribe

> **unSubscribe**: () => `void`

###### Returns

`void`

***

### watch()

> **watch**(`cb`, `timeLimit?`): `Promise`\<`T`\>

#### Parameters

##### cb

(...`args`) => `boolean`

##### timeLimit?

`number`

#### Returns

`Promise`\<`T`\>
