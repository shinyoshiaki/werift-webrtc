[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / StunIntegrityKey

# Class: StunIntegrityKey

A STUN short-term (or long-term) credential key for MESSAGE-INTEGRITY and
MESSAGE-INTEGRITY-SHA256. It prepares the HMAC key once, so signing or
verifying a message does not convert the key bytes again. Anywhere a key
`Buffer` is accepted, a `StunIntegrityKey` can be passed instead; keep one
per credential and make a new one when the credential changes (an ICE
restart changes the passwords).

## Constructors

### Constructor

> **new StunIntegrityKey**(`bytes`): `StunIntegrityKey`

#### Parameters

##### bytes

`Buffer`

#### Returns

`StunIntegrityKey`

## Properties

### bytes

> `readonly` **bytes**: `Buffer`

The key bytes (a copy of the input).

## Methods

### hmac()

> **hmac**(`algorithm`, `data`): `NonSharedBuffer`

HMAC of `data` with this key.

#### Parameters

##### algorithm

[`MessageIntegrityAlgorithm`](../type-aliases/MessageIntegrityAlgorithm.md)

##### data

`Buffer`

#### Returns

`NonSharedBuffer`

***

### fromPassword()

> `static` **fromPassword**(`password`): `StunIntegrityKey`

The ICE short-term credential key: the UTF-8 bytes of `password`.

#### Parameters

##### password

`string`

#### Returns

`StunIntegrityKey`
