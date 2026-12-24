[**werift**](../README.md)

***

[werift](../globals.md) / StunProtocol

# Class: StunProtocol

## Implements

- [`Protocol`](../interfaces/Protocol.md)

## Constructors

### Constructor

> **new StunProtocol**(): `StunProtocol`

#### Returns

`StunProtocol`

## Properties

### localCandidate?

> `optional` **localCandidate?**: [`Candidate`](Candidate.md)

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`localCandidate`](../interfaces/Protocol.md#localcandidate)

***

### localIp?

> `optional` **localIp?**: `string`

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`localIp`](../interfaces/Protocol.md#localip)

***

### onDataReceived

> `readonly` **onDataReceived**: [`Event`](Event.md)\<\[`Buffer`\<`ArrayBufferLike`\>, readonly \[`string`, `number`\]\]\>

Application data (not STUN) and the remote address it came from.

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`onDataReceived`](../interfaces/Protocol.md#ondatareceived)

***

### onPathBroken

> `readonly` **onPathBroken**: [`Event`](Event.md)\<\[readonly \[`string`, `number`\] \| `undefined`, `Error`\]\>

See `Protocol.onPathBroken`: a datagram to that address could not be sent.

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`onPathBroken`](../interfaces/Protocol.md#onpathbroken)

***

### onRequestReceived

> `readonly` **onRequestReceived**: [`Event`](Event.md)\<\[[`Message`](Message.md), readonly \[`string`, `number`\], `Buffer`\<`ArrayBufferLike`\>\]\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`onRequestReceived`](../interfaces/Protocol.md#onrequestreceived)

***

### sentMessage?

> `optional` **sentMessage?**: [`Message`](Message.md)

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`sentMessage`](../interfaces/Protocol.md#sentmessage)

***

### transactions

> **transactions**: `object` = `{}`

#### Index Signature

\[`key`: `string`\]: `Transaction`

***

### transport

> **transport**: [`UdpTransport`](UdpTransport.md)

***

### type

> `readonly` **type**: `"stun"` = `StunProtocol.type`

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`type`](../interfaces/Protocol.md#type)

***

### type

> `readonly` `static` **type**: `"stun"` = `"stun"`

## Accessors

### transactionsKeys

#### Get Signature

> **get** **transactionsKeys**(): `string`[]

##### Returns

`string`[]

## Methods

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`close`](../interfaces/Protocol.md#close)

***

### connectionMade()

> **connectionMade**(`useIpv4`, `portRange?`, `interfaceAddresses?`, `__namedParameters?`): `Promise`\<`void`\>

Opens the UDP socket. `bindAddress` binds it to that address (an IPv6
link-local one with its zone, `fe80::1%eth0`) instead of the address of
`interfaceAddresses` or the wildcard address. `recvBufferSize` /
`sendBufferSize` request the OS buffer sizes of the socket in bytes (see
`UdpTransportOptions`).

#### Parameters

##### useIpv4

`boolean`

##### portRange?

\[`number`, `number`\]

##### interfaceAddresses?

[`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md)

##### \_\_namedParameters?

###### bindAddress?

`string`

###### recvBufferSize?

`number`

###### sendBufferSize?

`number`

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`connectionMade`](../interfaces/Protocol.md#connectionmade)

***

### getExtraInfo()

> **getExtraInfo**(): readonly \[`string`, `number`\]

#### Returns

readonly \[`string`, `number`\]

***

### request()

> **request**(`request`, `addr`, `integrityKey?`, `retransmissionsOrOptions?`, `onRequestSent?`): `Promise`\<\[[`Message`](Message.md), readonly \[`string`, `number`\]\]\>

#### Parameters

##### request

[`Message`](Message.md)

##### addr

readonly \[`string`, `number`\]

##### integrityKey?

`Buffer`\<`ArrayBufferLike`\>

##### retransmissionsOrOptions?

`number` \| [`TransactionRequestOptions`](../interfaces/TransactionRequestOptions.md)

##### onRequestSent?

(`attempt`) => `void`

#### Returns

`Promise`\<\[[`Message`](Message.md), readonly \[`string`, `number`\]\]\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`request`](../interfaces/Protocol.md#request)

***

### sendData()

> **sendData**(`data`, `addr`): `Promise`\<`void`\>

#### Parameters

##### data

`Buffer`

##### addr

readonly \[`string`, `number`\]

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`sendData`](../interfaces/Protocol.md#senddata)

***

### sendStun()

> **sendStun**(`message`, `addr`): `Promise`\<`void`\>

#### Parameters

##### message

[`Message`](Message.md)

##### addr

readonly \[`string`, `number`\]

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`Protocol`](../interfaces/Protocol.md).[`sendStun`](../interfaces/Protocol.md#sendstun)
