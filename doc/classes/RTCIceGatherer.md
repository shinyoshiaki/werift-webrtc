[**werift**](../README.md)

***

[werift](../globals.md) / RTCIceGatherer

# Class: RTCIceGatherer

## Constructors

### Constructor

> **new RTCIceGatherer**(`options?`): `RTCIceGatherer`

#### Parameters

##### options?

`Partial`\<[`IceOptions`](../interfaces/IceOptions.md)\> = `{}`

#### Returns

`RTCIceGatherer`

## Properties

### connection

> `readonly` **connection**: [`IceConnection`](../interfaces/IceConnection.md)

***

### gatheringState

> **gatheringState**: `"complete"` \| `"new"` \| `"gathering"` = `"new"`

***

### onGatheringError

> **onGatheringError**: (`details`) => `void`

The current generation's gathering reported an error (see
[IceGatheringErrorDetails](../type-aliases/IceGatheringErrorDetails.md)).

#### Parameters

##### details

[`IceGatheringErrorDetails`](../type-aliases/IceGatheringErrorDetails.md)

#### Returns

`void`

#### See

 - packages/webrtc/tests/transport/iceGatheringError.test.ts「of an ICE agent without onGatheringError: gathering-failed is reported and the gathering completes」
 - packages/webrtc/tests/transport/iceGatheringError.test.ts「of an agent that reported gathering-failed itself: it is not reported twice」

***

### onGatheringStateChange

> `readonly` **onGatheringStateChange**: [`Event`](Event.md)\<\[`"complete"` \| `"new"` \| `"gathering"`\]\>

***

### onIceCandidate

> **onIceCandidate**: (`candidate`) => `void`

#### Parameters

##### candidate

[`IceCandidate`](IceCandidate.md) \| `undefined`

#### Returns

`void`

***

### onIceCandidateError

> **onIceCandidateError**: (`error`) => `void`

A server of the current generation's gathering failed: called once per
configured URL naming it (see iceCandidateErrorDetails).

#### Parameters

##### error

[`IceCandidateErrorDetails`](../type-aliases/IceCandidateErrorDetails.md)

#### Returns

`void`

***

### onIceServerReached

> **onIceServerReached**: (`urls`) => `void`

A server of the current generation's gathering answered (a candidate or
an error response): called with the URLs naming it.

#### Parameters

##### urls

`string`[]

#### Returns

`void`

## Accessors

### localCandidates

#### Get Signature

> **get** **localCandidates**(): [`IceCandidate`](IceCandidate.md)[]

##### Returns

[`IceCandidate`](IceCandidate.md)[]

***

### localParameters

#### Get Signature

> **get** **localParameters**(): [`RTCIceParameters`](RTCIceParameters.md)

##### Returns

[`RTCIceParameters`](RTCIceParameters.md)

## Methods

### gather()

> **gather**(`__namedParameters?`): `Promise`\<`void`\>

Start gathering the current generation's candidates (once; a later call
joins the running gathering).

- `until: "complete"` (default): resolves when the representative
  sockets' server-reflexive queries and the TURN allocations settled
  (the historical `setLocalDescription()` wait), and rejects when the
  gathering failed. A call while a gathering that a background call
  started still runs joins it (resolves when it settles, never rejects);
  otherwise it resolves at once.
- `until: "host"`: resolves once the host candidates are reported
  (`IceConnection.waitForHostCandidates`), without waiting for a
  server's answer (only for the default-route probe that sets the host
  candidates' priority, a hostname lookup bounded to 1 s); the rest keeps trickling and ends with end-of-candidates and
  `"complete"`. It never rejects: a failure is reported through
  `onGatheringError` / `onIceCandidateError`. A call while the gathering
  already runs waits for the same host candidates.

#### Parameters

##### \_\_namedParameters?

###### until?

[`GatherUntil`](../type-aliases/GatherUntil.md) = `"complete"`

#### Returns

`Promise`\<`void`\>

***

### setGatheringState()

> **setGatheringState**(`state`): `void`

Set gathering state and notify listeners.
ICE restart must use this instead of writing gatheringState directly so
SecureTransportManager can refresh its aggregate iceGatheringState.

#### Parameters

##### state

`"complete"` \| `"new"` \| `"gathering"`

#### Returns

`void`

***

### setIceServers()

> **setIceServers**(`options`): `void`

#### Parameters

##### options

`Partial`\<[`IceOptions`](../interfaces/IceOptions.md)\>

#### Returns

`void`
