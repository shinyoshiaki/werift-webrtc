[**werift**](../README.md)

***

[werift](../globals.md) / RTCPeerConnection

# Class: RTCPeerConnection

W3C compatibility notes kept near the public RTCPeerConnection surface so the
reviewable diff does not depend on external PR text.

- `current/pending*Description`, `canTrickleIceCandidates`, `sctp`,
  `addIceCandidate(null)`, and `RTCConfiguration` round-trip behavior are
  implemented here and covered by `tests/wpt/peerConnectionApiCompatibility.test.ts`.
- `addIceCandidate()` also validates `sdpMid` / `sdpMLineIndex` /
  `usernameFragment` against the applied remote description and appends
  candidates or end-of-candidates markers to the corresponding m-section.
  An empty `sdpMid` with a numeric `sdpMLineIndex` (as Pion sends) is
  resolved by the index, as libwebrtc and Firefox do; the W3C steps reject it with
  OperationError. An empty `sdpMid` without an index is still rejected.
  The public API keeps werift's historical pre-SRD buffering behavior, while
  the WPT runner wraps the class to exercise strict spec rejection.
- `bundlePolicy: "balanced"` is accepted for input compatibility but is
  normalized to werift's `"max-compat"` behavior, so `getConfiguration()`
  returns the normalized value.
- `setLocalDescription()` keeps the historical `SessionDescription` return
  value for non-rollback calls, while `{ type: "rollback" }` resolves `void`
  to match the actual behavior without pretending to return a description.
- API reference markdown is regenerated with `cd packages/webrtc && npm run doc`.
  The generated output lives under `packages/webrtc/doc/`; compatibility
  notes remain here and in the package README so review context is visible
  even when generated docs are not committed in the same change.

## Extends

- `EventTarget`

## Constructors

### Constructor

> **new RTCPeerConnection**(`config?`): `RTCPeerConnection`

#### Parameters

##### config?

[`RTCPeerConnectionConfig`](../type-aliases/RTCPeerConnectionConfig.md) = `{}`

#### Returns

`RTCPeerConnection`

#### Overrides

`EventTarget.constructor`

## Properties

### cname

> `readonly` **cname**: `string`

***

### config

> **config**: `Required`\<[`PeerConfig`](../interfaces/PeerConfig.md)\>

***

### connectionStateChange

> `readonly` **connectionStateChange**: [`Event`](Event.md)\<\[`"closed"` \| `"connected"` \| `"disconnected"` \| `"new"` \| `"failed"` \| `"connecting"`\]\>

***

### iceConnectionStateChange

> `readonly` **iceConnectionStateChange**: [`Event`](Event.md)\<\[`"closed"` \| `"connected"` \| `"disconnected"` \| `"completed"` \| `"new"` \| `"failed"` \| `"checking"`\]\>

***

### iceGatheringStateChange

> `readonly` **iceGatheringStateChange**: [`Event`](Event.md)\<\[`"complete"` \| `"new"` \| `"gathering"`\]\>

***

### id

> `readonly` **id**: `string`

***

### onDataChannel

> `readonly` **onDataChannel**: [`Event`](Event.md)\<\[[`RTCDataChannel`](RTCDataChannel.md)\]\>

***

### onIceCandidate

> `readonly` **onIceCandidate**: [`Event`](Event.md)\<\[[`RTCIceCandidate`](RTCIceCandidate.md) \| `undefined`\]\>

***

### onIceCandidateError

> `readonly` **onIceCandidateError**: [`Event`](Event.md)\<\[[`RTCPeerConnectionIceErrorEvent`](RTCPeerConnectionIceErrorEvent.md)\]\>

`icecandidateerror` (see [RTCPeerConnectionIceErrorEvent](RTCPeerConnectionIceErrorEvent.md)): the
same event object is passed here, to `onicecandidateerror` and to the
`icecandidateerror` listeners.

***

### onIceGatheringError

> `readonly` **onIceGatheringError**: [`Event`](Event.md)\<\[[`RTCIceGatheringErrorEvent`](../type-aliases/RTCIceGatheringErrorEvent.md)\]\>

The gathering of one ICE transport reported an error (werift extension,
not W3C, so there is no `on<event>` property or `addEventListener` type;
see [RTCIceGatheringErrorEvent](../type-aliases/RTCIceGatheringErrorEvent.md)). New reasons may be added.

#### See

 - packages/webrtc/tests/transport/iceGatheringError.test.ts「without STUN / TURN: gathering completes with end-of-candidates and both reasons are reported」
 - packages/webrtc/tests/transport/iceGatheringError.test.ts「an unreachable STUN server still gives only its 701 as icecandidateerror」
 - packages/webrtc/tests/transport/iceGatheringError.test.ts「without BUNDLE each transport reports its own errors」
 - packages/webrtc/tests/transport/iceGatheringError.test.ts「nothing is reported after close」
 - packages/webrtc/tests/transport/iceGatheringError.test.ts「a transport a rollback discards (pending only) reports nothing」

***

### onNegotiationneeded

> `readonly` **onNegotiationneeded**: [`Event`](Event.md)\<\[\]\>

***

### onRemoteTransceiverAdded

> `readonly` **onRemoteTransceiverAdded**: [`Event`](Event.md)\<\[[`RTCRtpTransceiver`](RTCRtpTransceiver.md)\]\>

***

### onTrack

> `readonly` **onTrack**: [`Event`](Event.md)\<\[[`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>\]\>

***

### onTransceiverAdded

> `readonly` **onTransceiverAdded**: [`Event`](Event.md)\<\[[`RTCRtpTransceiver`](RTCRtpTransceiver.md)\]\>

***

### signalingState

> **signalingState**: `"closed"` \| `"stable"` \| `"have-local-offer"` \| `"have-remote-offer"` \| `"have-local-pranswer"` \| `"have-remote-pranswer"` = `"stable"`

***

### signalingStateChange

> `readonly` **signalingStateChange**: [`Event`](Event.md)\<\[`"closed"` \| `"stable"` \| `"have-local-offer"` \| `"have-remote-offer"` \| `"have-local-pranswer"` \| `"have-remote-pranswer"`\]\>

***

### captureRejections

> `static` **captureRejections**: `boolean`

Value: [boolean](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Data_structures#Boolean_type)

Change the default `captureRejections` option on all new `EventEmitter` objects.

#### Since

v13.4.0, v12.16.0

#### Inherited from

`EventTarget.captureRejections`

***

### captureRejectionSymbol

> `readonly` `static` **captureRejectionSymbol**: *typeof* [`captureRejectionSymbol`](RTCDataChannel.md#capturerejectionsymbol)

Value: `Symbol.for('nodejs.rejection')`

See how to write a custom `rejection handler`.

#### Since

v13.4.0, v12.16.0

#### Inherited from

`EventTarget.captureRejectionSymbol`

***

### defaultMaxListeners

> `static` **defaultMaxListeners**: `number`

By default, a maximum of `10` listeners can be registered for any single
event. This limit can be changed for individual `EventEmitter` instances
using the `emitter.setMaxListeners(n)` method. To change the default
for _all_`EventEmitter` instances, the `events.defaultMaxListeners` property
can be used. If this value is not a positive number, a `RangeError` is thrown.

Take caution when setting the `events.defaultMaxListeners` because the
change affects _all_ `EventEmitter` instances, including those created before
the change is made. However, calling `emitter.setMaxListeners(n)` still has
precedence over `events.defaultMaxListeners`.

This is not a hard limit. The `EventEmitter` instance will allow
more listeners to be added but will output a trace warning to stderr indicating
that a "possible EventEmitter memory leak" has been detected. For any single
`EventEmitter`, the `emitter.getMaxListeners()` and `emitter.setMaxListeners()` methods can be used to
temporarily avoid this warning:

```js
import { EventEmitter } from 'node:events';
const emitter = new EventEmitter();
emitter.setMaxListeners(emitter.getMaxListeners() + 1);
emitter.once('event', () => {
  // do stuff
  emitter.setMaxListeners(Math.max(emitter.getMaxListeners() - 1, 0));
});
```

The `--trace-warnings` command-line flag can be used to display the
stack trace for such warnings.

The emitted warning can be inspected with `process.on('warning')` and will
have the additional `emitter`, `type`, and `count` properties, referring to
the event emitter instance, the event's name and the number of attached
listeners, respectively.
Its `name` property is set to `'MaxListenersExceededWarning'`.

#### Since

v0.11.2

#### Inherited from

`EventTarget.defaultMaxListeners`

***

### errorMonitor

> `readonly` `static` **errorMonitor**: *typeof* [`errorMonitor`](RTCDataChannel.md#errormonitor)

This symbol shall be used to install a listener for only monitoring `'error'` events. Listeners installed using this symbol are called before the regular `'error'` listeners are called.

Installing a listener using this symbol does not change the behavior once an `'error'` event is emitted. Therefore, the process will still crash if no
regular `'error'` listener is installed.

#### Since

v13.6.0, v12.17.0

#### Inherited from

`EventTarget.errorMonitor`

## Accessors

### canTrickleIceCandidates

#### Get Signature

> **get** **canTrickleIceCandidates**(): `boolean` \| `null`

##### Returns

`boolean` \| `null`

***

### connectionState

#### Get Signature

> **get** **connectionState**(): `"closed"` \| `"connected"` \| `"disconnected"` \| `"new"` \| `"failed"` \| `"connecting"`

##### Returns

`"closed"` \| `"connected"` \| `"disconnected"` \| `"new"` \| `"failed"` \| `"connecting"`

***

### currentLocalDescription

#### Get Signature

> **get** **currentLocalDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### currentRemoteDescription

#### Get Signature

> **get** **currentRemoteDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### dtlsTransports

#### Get Signature

> **get** **dtlsTransports**(): [`RTCDtlsTransport`](RTCDtlsTransport.md)[]

##### Returns

[`RTCDtlsTransport`](RTCDtlsTransport.md)[]

***

### extIdUriMap

#### Get Signature

> **get** **extIdUriMap**(): `object`

##### Returns

`object`

***

### iceConnectionState

#### Get Signature

> **get** **iceConnectionState**(): `"closed"` \| `"connected"` \| `"disconnected"` \| `"completed"` \| `"new"` \| `"failed"` \| `"checking"`

##### Returns

`"closed"` \| `"connected"` \| `"disconnected"` \| `"completed"` \| `"new"` \| `"failed"` \| `"checking"`

***

### iceGathererState

#### Get Signature

> **get** **iceGathererState**(): `"complete"` \| `"new"` \| `"gathering"`

##### Returns

`"complete"` \| `"new"` \| `"gathering"`

***

### iceGatheringState

#### Get Signature

> **get** **iceGatheringState**(): `"complete"` \| `"new"` \| `"gathering"`

##### Returns

`"complete"` \| `"new"` \| `"gathering"`

***

### iceGeneration

#### Get Signature

> **get** **iceGeneration**(): `number`

##### Returns

`number`

***

### iceTransports

#### Get Signature

> **get** **iceTransports**(): [`RTCIceTransport`](RTCIceTransport.md)[]

##### Returns

[`RTCIceTransport`](RTCIceTransport.md)[]

***

### localDescription

#### Get Signature

> **get** **localDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### needRestart

#### Get Signature

> **get** **needRestart**(): `boolean`

A `restartIce()` request that no committed negotiation satisfied yet.

##### Returns

`boolean`

#### Set Signature

> **set** **needRestart**(`value`): `void`

##### Parameters

###### value

`boolean`

##### Returns

`void`

***

### negotiationneeded

#### Get Signature

> **get** **negotiationneeded**(): `boolean`

W3C [[NegotiationNeeded]].

##### Returns

`boolean`

#### Set Signature

> **set** **negotiationneeded**(`value`): `void`

##### Parameters

###### value

`boolean`

##### Returns

`void`

***

### onconnectionstatechange

#### Get Signature

> **get** **onconnectionstatechange**(): `Callback`

##### Returns

`Callback`

#### Set Signature

> **set** **onconnectionstatechange**(`value`): `void`

##### Parameters

###### value

`Callback`

##### Returns

`void`

***

### ondatachannel

#### Get Signature

> **get** **ondatachannel**(): `CallbackWithValue`\<[`RTCDataChannelEvent`](RTCDataChannelEvent.md)\>

##### Returns

`CallbackWithValue`\<[`RTCDataChannelEvent`](RTCDataChannelEvent.md)\>

#### Set Signature

> **set** **ondatachannel**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<[`RTCDataChannelEvent`](RTCDataChannelEvent.md)\>

##### Returns

`void`

***

### onicecandidate

#### Get Signature

> **get** **onicecandidate**(): `CallbackWithValue`\<[`RTCPeerConnectionIceEvent`](../interfaces/RTCPeerConnectionIceEvent.md)\>

##### Returns

`CallbackWithValue`\<[`RTCPeerConnectionIceEvent`](../interfaces/RTCPeerConnectionIceEvent.md)\>

#### Set Signature

> **set** **onicecandidate**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<[`RTCPeerConnectionIceEvent`](../interfaces/RTCPeerConnectionIceEvent.md)\>

##### Returns

`void`

***

### onicecandidateerror

#### Get Signature

> **get** **onicecandidateerror**(): `CallbackWithValue`\<[`RTCPeerConnectionIceErrorEvent`](RTCPeerConnectionIceErrorEvent.md)\>

##### Returns

`CallbackWithValue`\<[`RTCPeerConnectionIceErrorEvent`](RTCPeerConnectionIceErrorEvent.md)\>

#### Set Signature

> **set** **onicecandidateerror**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<[`RTCPeerConnectionIceErrorEvent`](RTCPeerConnectionIceErrorEvent.md)\>

##### Returns

`void`

***

### oniceconnectionstatechange

#### Get Signature

> **get** **oniceconnectionstatechange**(): `Callback`

##### Returns

`Callback`

#### Set Signature

> **set** **oniceconnectionstatechange**(`value`): `void`

##### Parameters

###### value

`Callback`

##### Returns

`void`

***

### onicegatheringstatechange

#### Get Signature

> **get** **onicegatheringstatechange**(): `CallbackWithValue`\<`any`\>

##### Returns

`CallbackWithValue`\<`any`\>

#### Set Signature

> **set** **onicegatheringstatechange**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<`any`\>

##### Returns

`void`

***

### onnegotiationneeded

#### Get Signature

> **get** **onnegotiationneeded**(): `CallbackWithValue`\<`any`\>

##### Returns

`CallbackWithValue`\<`any`\>

#### Set Signature

> **set** **onnegotiationneeded**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<`any`\>

##### Returns

`void`

***

### onsignalingstatechange

#### Get Signature

> **get** **onsignalingstatechange**(): `CallbackWithValue`\<`any`\>

##### Returns

`CallbackWithValue`\<`any`\>

#### Set Signature

> **set** **onsignalingstatechange**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<`any`\>

##### Returns

`void`

***

### ontrack

#### Get Signature

> **get** **ontrack**(): `CallbackWithValue`\<[`RTCTrackEvent`](RTCTrackEvent.md)\>

##### Returns

`CallbackWithValue`\<[`RTCTrackEvent`](RTCTrackEvent.md)\>

#### Set Signature

> **set** **ontrack**(`value`): `void`

##### Parameters

###### value

`CallbackWithValue`\<[`RTCTrackEvent`](RTCTrackEvent.md)\>

##### Returns

`void`

***

### pendingLocalDescription

#### Get Signature

> **get** **pendingLocalDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### pendingRemoteDescription

#### Get Signature

> **get** **pendingRemoteDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### remoteDescription

#### Get Signature

> **get** **remoteDescription**(): [`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

##### Returns

[`RTCSessionDescription`](RTCSessionDescription.md) \| `null`

***

### remoteIceOptionIce2

#### Get Signature

> **get** **remoteIceOptionIce2**(): `boolean` \| `null`

Whether the remote description declares the `ice2` ice-option (an
RFC 8445 agent, RFC 8839 §5.6), or null without a remote description.
Informational: werift runs the RFC 8445 procedures either way.

##### Returns

`boolean` \| `null`

***

### remoteIsBundled

#### Get Signature

> **get** **remoteIsBundled**(): [`GroupDescription`](GroupDescription.md) \| `undefined`

##### Returns

[`GroupDescription`](GroupDescription.md) \| `undefined`

***

### sctp

#### Get Signature

> **get** **sctp**(): [`RTCSctpTransport`](RTCSctpTransport.md) \| `null`

##### Returns

[`RTCSctpTransport`](RTCSctpTransport.md) \| `null`

***

### sctpRemotePort

#### Get Signature

> **get** **sctpRemotePort**(): `number` \| `undefined`

##### Returns

`number` \| `undefined`

***

### sctpTransport

#### Get Signature

> **get** **sctpTransport**(): [`RTCSctpTransport`](RTCSctpTransport.md) \| `undefined`

##### Returns

[`RTCSctpTransport`](RTCSctpTransport.md) \| `undefined`

## Methods

### \[captureRejectionSymbol\]()?

> `optional` **\[captureRejectionSymbol\]**\<`K`\>(`error`, `event`, ...`args`): `void`

#### Type Parameters

##### K

`K`

#### Parameters

##### error

`Error`

##### event

`string` \| `symbol`

##### args

...`AnyRest`

#### Returns

`void`

#### Inherited from

`EventTarget.[captureRejectionSymbol]`

***

### addEventListener()

> **addEventListener**(`type`, `listener`, `options?`): `void`

#### Parameters

##### type

`string`

##### listener

(...`args`) => `void`

##### options?

`boolean` \| \{ `once?`: `boolean`; \}

#### Returns

`void`

#### Inherited from

`EventTarget.addEventListener`

***

### addIceCandidate()

> **addIceCandidate**(`candidateMessage?`): `Promise`\<`void`\>

#### Parameters

##### candidateMessage?

[`RTCIceCandidate`](RTCIceCandidate.md) \| [`RTCIceCandidateInit`](../interfaces/RTCIceCandidateInit.md) \| `null` = `{}`

#### Returns

`Promise`\<`void`\>

***

### addListener()

> **addListener**\<`K`\>(`eventName`, `listener`): `this`

Alias for `emitter.on(eventName, listener)`.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

##### listener

(...`args`) => `void`

#### Returns

`this`

#### Since

v0.1.26

#### Inherited from

`EventTarget.addListener`

***

### addTrack()

> **addTrack**(`track`, ...`streams`): [`RTCRtpSender`](RTCRtpSender.md)

#### Parameters

##### track

[`MediaStreamTrack`](MediaStreamTrack.md)

##### streams

...[`MediaStream`](MediaStream.md)[]

#### Returns

[`RTCRtpSender`](RTCRtpSender.md)

***

### addTransceiver()

> **addTransceiver**(`trackOrKind`, `options?`): [`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Parameters

##### trackOrKind

[`Kind`](../type-aliases/Kind.md) \| [`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>

##### options?

`Partial`\<[`TransceiverOptions`](../interfaces/TransceiverOptions.md)\> = `{}`

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

***

### close()

> **close**(): `Promise`\<`void`\>

`"closed"` is final: a description operation that close() overtook
rejects with InvalidStateError and changes nothing more, and every
transport only the negotiation holds (proposal, pending-only, prepared)
stops with the live ones.

#### Returns

`Promise`\<`void`\>

***

### createAnswer()

> **createAnswer**(): `Promise`\<[`RTCSessionDescription`](RTCSessionDescription.md)\>

W3C operations chain: createAnswer is ordered with SLD/SRD calls.

#### Returns

`Promise`\<[`RTCSessionDescription`](RTCSessionDescription.md)\>

***

### createDataChannel()

> **createDataChannel**(`label`, `options?`): [`RTCDataChannel`](RTCDataChannel.md)

#### Parameters

##### label

`string`

##### options?

`Partial`\<\{ `id?`: `number`; `maxPacketLifeTime?`: `number`; `maxRetransmits?`: `number`; `negotiated`: `boolean`; `ordered`: `boolean`; `protocol`: `string`; \}\> = `{}`

#### Returns

[`RTCDataChannel`](RTCDataChannel.md)

***

### createOffer()

> **createOffer**(`options?`): `Promise`\<[`RTCSessionDescription`](RTCSessionDescription.md)\>

W3C operations chain: createOffer runs after every earlier description
operation, so an offer it produces cannot invalidate a setLocalDescription
that was called before it.

#### Parameters

##### options?

###### iceRestart?

`boolean`

#### Returns

`Promise`\<[`RTCSessionDescription`](RTCSessionDescription.md)\>

***

### dispatchEvent()

> **dispatchEvent**(`event`): `boolean`

#### Parameters

##### event

`Event`

#### Returns

`boolean`

#### Inherited from

`EventTarget.dispatchEvent`

***

### emit()

> **emit**(`type`, ...`args`): `boolean`

Synchronously calls each of the listeners registered for the event named `eventName`, in the order they were registered, passing the supplied arguments
to each.

Returns `true` if the event had listeners, `false` otherwise.

```js
import { EventEmitter } from 'node:events';
const myEmitter = new EventEmitter();

// First listener
myEmitter.on('event', function firstListener() {
  console.log('Helloooo! first listener');
});
// Second listener
myEmitter.on('event', function secondListener(arg1, arg2) {
  console.log(`event with parameters ${arg1}, ${arg2} in second listener`);
});
// Third listener
myEmitter.on('event', function thirdListener(...args) {
  const parameters = args.join(', ');
  console.log(`event with parameters ${parameters} in third listener`);
});

console.log(myEmitter.listeners('event'));

myEmitter.emit('event', 1, 2, 3, 4, 5);

// Prints:
// [
//   [Function: firstListener],
//   [Function: secondListener],
//   [Function: thirdListener]
// ]
// Helloooo! first listener
// event with parameters 1, 2 in second listener
// event with parameters 1, 2, 3, 4, 5 in third listener
```

#### Parameters

##### type

`string` \| `symbol`

##### args

...`any`[]

#### Returns

`boolean`

#### Since

v0.1.26

#### Inherited from

`EventTarget.emit`

***

### eventNames()

> **eventNames**(): (`string` \| `symbol`)[]

Returns an array listing the events for which the emitter has registered
listeners. The values in the array are strings or `Symbol`s.

```js
import { EventEmitter } from 'node:events';

const myEE = new EventEmitter();
myEE.on('foo', () => {});
myEE.on('bar', () => {});

const sym = Symbol('symbol');
myEE.on(sym, () => {});

console.log(myEE.eventNames());
// Prints: [ 'foo', 'bar', Symbol(symbol) ]
```

#### Returns

(`string` \| `symbol`)[]

#### Since

v6.0.0

#### Inherited from

`EventTarget.eventNames`

***

### getConfiguration()

> **getConfiguration**(): `object`

#### Returns

##### bandwidthEstimator

> **bandwidthEstimator**: [`BandwidthEstimatorOption`](../type-aliases/BandwidthEstimatorOption.md)

Send-side estimator used by each new sender; defaults to `"lightweight"`.

##### bundleCandidates

> **bundleCandidates**: [`BundleCandidates`](../type-aliases/BundleCandidates.md)

Which m-lines of a BUNDLE group carry the local ICE candidates.
Cannot be changed after construction. See [BundleCandidates](../type-aliases/BundleCandidates.md).
- `"legacy"` (default): every m-line repeats its transport's candidates and
  `a=end-of-candidates` (werift's earlier output).
- `"compatible"`: as Chrome writes them, only the BUNDLE tag m-line carries
  them, so renegotiation with more m-lines no longer repeats the candidate list.

##### bundlePolicy

> **bundlePolicy**: [`BundlePolicy`](../type-aliases/BundlePolicy.md)

##### certificates

> **certificates**: [`RTCCertificate`](RTCCertificate.md)[]

##### certificateScope

> **certificateScope**: `"standard"` \| `"process"`

Which default DTLS certificate is used when neither `certificates` nor `dtls.keys` is given
(see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed after construction.
- `"standard"` (default): each RTCPeerConnection generates its own certificate, as browsers do.
  All DTLS transports of that connection share it. A peer that learns one connection's
  certificate cannot reuse it against another connection (see docs/security/post-quantum.md).
  Generating one costs about 0.2 ms of CPU per connection.
- `"process"` (the default up to v0.29.3): one certificate shared by every RTCPeerConnection
  in the process, so their `a=fingerprint` values are identical. Anyone who connects once
  gets that certificate, and its key protects every other connection of the process.

Also accepts the v0.27.0 name `"peerConnection"` (= `"standard"`).

##### codecs

> **codecs**: `object`

###### codecs.audio

> **audio**: [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] \| `undefined`

###### codecs.video

> **video**: [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[] \| `undefined`

##### compatibility

> **compatibility**: `"standard"` \| `undefined`

Sets every compatibility option (`certificateScope`, `mLineReuse`,
`transceiverPairing`, `keyFrameRequestRouting`,
`dtlsHandshakeValidation`, `dataChannelBinaryType`,
`iceGatheringCompletion`, see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)) to the specification / browser behavior
at once. Cannot be changed after construction.
- `undefined` (default): each option keeps its own default.
- `"standard"`: every compatibility option not given in the same
  configuration is `"standard"`.

An option given explicitly always takes precedence over `compatibility`:
a value given in the same configuration (an old name included) is kept,
and `setConfiguration()` treats the options as if `compatibility` were
not set (`keyFrameRequestRouting`, `dataChannelBinaryType` and
`iceGatheringCompletion` may change, the others cannot). An
option given as `undefined` counts as not given.

```ts
new RTCPeerConnection({ compatibility: "standard" });
// certificateScope, mLineReuse, transceiverPairing,
// keyFrameRequestRouting, dtlsHandshakeValidation,
// dataChannelBinaryType and iceGatheringCompletion are all "standard"
new RTCPeerConnection({ compatibility: "standard", certificateScope: "process" });
// certificateScope is "process", the others are "standard"
```

It does not change `iceServers` / `iceUseDefaultStunServer`, which are not
compatibility options.

###### See

tests/datachannel/binaryType.test.ts "compatibility: standard makes data channels deliver ArrayBuffer unless dataChannelBinaryType is given"

##### dataChannelBinaryType

> **dataChannelBinaryType**: `"standard"` \| `"nodebuffer"` \| `"arraybuffer"` \| `"blob"`

The initial `binaryType` of every data channel this connection creates,
by `createDataChannel()` or announced by the remote peer (a compatibility
option, see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md) and
[RTCDataChannelBinaryType](../enumerations/RTCDataChannelBinaryType.md)).
- `"nodebuffer"` (default, werift's own value): binary messages arrive as
  a Node.js `Buffer`, as before this option existed.
- `"standard"`: the browser default, `"arraybuffer"` (W3C); the channel's
  `binaryType` reads `"arraybuffer"`.
- `"arraybuffer"` / `"blob"`: binary messages arrive as an `ArrayBuffer`
  / a `Blob` (`werift/polyfill` uses `"arraybuffer"`).

Another value is a `TypeError`. `compatibility: "standard"` sets it to
`"standard"` when it is not given. `setConfiguration()` may change it; the
new value applies to channels created afterwards, and an existing
channel changes with its own `binaryType` setter.

###### See

tests/datachannel/binaryType.test.ts "dataChannelBinaryType: standard gives channels the W3C default arraybuffer"

##### debug

> **debug**: `object`

###### debug.disableRecvRetransmit?

> `optional` **disableRecvRetransmit?**: `boolean`

###### debug.disableSendNack?

> `optional` **disableSendNack?**: `boolean`

###### debug.inboundPacketLoss?

> `optional` **inboundPacketLoss?**: `number`

%

###### debug.outboundPacketLoss?

> `optional` **outboundPacketLoss?**: `number`

%

###### debug.receiverReportDelay?

> `optional` **receiverReportDelay?**: `number`

ms

##### deliverUnknownPayloadRtp

> **deliverUnknownPayloadRtp**: `boolean`

When true, an RTP packet whose payload type was not negotiated (or was
dropped by a renegotiation) is delivered on `onReceiveRtp` of the track it
already resolved to, as `{ type: "unknownPayload" }`, on the SSRC and the
RID route alike. For consumers that forward raw RTP. The packet is raw: not
in the receive statistics or NACK, it does not unmute the track or update
`track.header`, and padding-only packets are not delivered. Default false:
such packets are dropped.

##### dtls

> **dtls**: `object`

###### dtls.cipherSuites

> **cipherSuites**: [`CipherSuites`](../type-aliases/CipherSuites.md)[] \| `undefined`

###### dtls.experimentalPeerAuthentication?

> `optional` **experimentalPeerAuthentication?**: [`DtlsPeerAuthentication`](../type-aliases/DtlsPeerAuthentication.md)

**`Experimental`**

Experimental: how the DTLS peer is authenticated. The API, the wire
format and the certificates may change in any release, and no browser
supports the modes other than `"classic"`; the name loses its prefix
once the option is stable. See
docs/security/post-quantum-peer-authentication.md for the comparison.
- `"classic"` (default, same as omitting it): ECDSA / RSA certificate and
  `a=fingerprint`, unchanged.
- `"ml-dsa-44"`, `"ml-dsa-44-unsigned"`: post-quantum signature with an
  ML-DSA-44 certificate, self-signed or without a signature (RFC 9925).
  Both peers need it; an ECDSA / RSA peer fails the DTLS handshake. Needs
  `protocolVersions: [DtlsVersion.V1_3]` and ML-DSA in `node:crypto`
  (`isMlDsa44Supported()`); `certificates` / `dtls.keys`, when given, must
  be ML-DSA-44. `certificateScope: "process"` is not used.
- `"sdp-hpke-preferred"`, `"sdp-hpke-required"`: SRTP keys and a DTLS 1.3
  PSK from an ML-KEM-768 + X25519 key encapsulation in the offer and
  answer (`a=hpke`), no certificate; SRTP starts before DTLS completes.
  Media that arrives before the DTLS transport starts is held whatever
  `warp.earlyMediaPolicy` says; after a fallback to `"classic"` the
  policy applies from the start on.
  The first exchange decides for its transport: `preferred` continues
  with `"classic"` when the peer does not use `a=hpke`, `required` rejects
  its description. Afterwards nothing falls back, not even in the new
  exchange that follows when every m-line was stopped. Needs DTLS 1.3
  (`required`: only 1.3), `bundlePolicy: "max-bundle"`, no `sped`, and
  ML-KEM-768 in `node:crypto` (`isX25519MLKEM768Supported()`).

Every mode trusts the signaling path: whoever can rewrite the SDP can
replace the fingerprint or the `a=hpke` lines. Use with `keyExchange`
for a post-quantum key exchange in the certificate modes. Fixed once a
DTLS transport exists, and while an offer is pending.

###### See

 - tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts "a pair connects with the expected authentication, or not at all"
 - tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts "a configuration throws exactly when it cannot run the mode"

###### dtls.helloRetryRequest

> **helloRetryRequest**: `boolean` \| `undefined` = `config.dtls.helloRetryRequest`

###### dtls.hybridKeyShares?

> `optional` **hybridKeyShares?**: [`DtlsHybridKeyShares`](../type-aliases/DtlsHybridKeyShares.md)

Key shares of the first ClientHello with `keyExchange: "hybrid-preferred"`
when werift is the DTLS client (the DTLS server and the other modes do
not send a first ClientHello of their own choice).
- `"auto"` (default, same as omitting it): only X25519, so the first
  ClientHello fits one datagram and a server that rejects a fragmented
  first ClientHello still connects; a server that prefers the hybrid
  group asks for it with a HelloRetryRequest (one more round trip).
  With [PeerConfig.sped](../interfaces/PeerConfig.md#sped) and a peer that advertises SPED, both
  shares.
- `"hybrid-and-x25519"`: always X25519MLKEM768 + X25519, also without
  SPED. A hybrid-preferring server (werift, Chromium, Pion) picks
  X25519MLKEM768 without a HelloRetryRequest, and a classic server picks
  X25519 from the second share; the first ClientHello (~1.5 KB) is
  fragmented over two datagrams, which some servers (wolfSSL by default)
  reject. With DTLS 1.2 in `protocolVersions` the same shares go in the
  dual-stack ClientHello, which a DTLS 1.2 cookie server receives as one
  datagram larger than the MTU.

Any other `keyExchange` throws (constructor and `setConfiguration()`).
Fixed once a DTLS transport exists.

###### See

 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares %s without SPED: the DTLS client sends ClientHellos with message_seq %j and negotiates X25519MLKEM768"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares hybrid-and-x25519 × a classic DTLS server connects with X25519 from the second share without a HelloRetryRequest"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares other than auto without keyExchange hybrid-preferred throws from the constructor and setConfiguration (%s)"

###### dtls.keyExchange?

> `optional` **keyExchange?**: [`DtlsKeyExchange`](../type-aliases/DtlsKeyExchange.md)

DTLS 1.3 key exchange (the key_share groups the handshake offers and
accepts). DTLS 1.2 is not affected.
- `"classic"` (default, same as omitting it): X25519, then P-256.
- `"hybrid-preferred"`: the hybrid post-quantum group X25519MLKEM768
  (ML-KEM-768 + X25519, TLS NamedGroup 0x11EC) first, then X25519 and
  P-256. As DTLS client werift sends only an X25519 key share (both
  shares with [PeerConfig.sped](../interfaces/PeerConfig.md#sped) and a peer that advertises SPED, or
  always with `hybridKeyShares: "hybrid-and-x25519"`);
  a server that prefers the hybrid group asks for it with a
  HelloRetryRequest. Firefox as DTLS server stays on X25519; use
  `"hybrid-required"` when that direction must be post-quantum too.
- `"hybrid-required"`: X25519MLKEM768 only. A peer without hybrid
  support fails the DTLS handshake (`handshake_failure`, the transport
  and the connection become `"failed"`); it never falls back to ECDHE
  silently.

Only the key exchange is post-quantum. Certificates, CertificateVerify
signatures and the SDP fingerprint stay RSA / ECDSA, so the hybrid group
protects recorded traffic against later decryption
(harvest-now-decrypt-later) but authentication is not post-quantum.

The hybrid modes need DTLS 1.3 in `protocolVersions` (`"hybrid-required"` cannot be combined with DTLS 1.2: a DTLS 1.2 peer would connect with ECDHE) and ML-KEM-768 in
`node:crypto` (Node.js 24.7+ built with OpenSSL 3.5+; not Node.js 22);
otherwise the constructor and `setConfiguration()` throw. Check the
runtime with `isX25519MLKEM768Supported()`. The hybrid ClientHello and
ServerHello are fragmented over several datagrams.
`getStats()` reports the negotiated group in the transport stats
(`warpTlsGroup`, e.g. `"X25519MLKEM768"` or `"x25519"`). Fixed once a
DTLS transport exists.

###### See

 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-preferred peers negotiate X25519MLKEM768 and carry DataChannel and SRTP media"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "%s (offerer, DTLS server) × %s (answerer, DTLS client) falls back to x25519"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-required fails against a classic peer instead of falling back (%s offerer × %s answerer)"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "SPED with a peer that advertises SPED sends the hybrid and X25519 shares in the first ClientHello and negotiates X25519MLKEM768 without a HelloRetryRequest"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "SPED carries the HelloRetryRequest and the fragmented hybrid ClientHello / ServerHello in ICE Binding when the remote description does not advertise SPED"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "SPED peers on a relay-only path (TURN over %s) send the two-share first ClientHello directly through TURN in datagrams of at most 1200 bytes and negotiate X25519MLKEM768"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "keyExchange cannot be changed after a DTLS transport is created"

###### dtls.keys?

> `optional` **keys?**: [`DtlsKeys`](../type-aliases/DtlsKeys.md)

###### dtls.maxEarlyAppDataBytes?

> `optional` **maxEarlyAppDataBytes?**: `number`

Max bytes of that held data. Default 256 KiB; same rules as
`maxEarlyAppDataRecords`.

###### dtls.maxEarlyAppDataRecords?

> `optional` **maxEarlyAppDataRecords?**: `number`

Max application-data records held before the peer is authenticated
(DTLS 1.2 records that overtook the peer's Finished, DTLS 1.3 early
records, the SDP fingerprint gate). Default 256; a positive integer or
`EARLY_APP_DATA_UNLIMITED`. Fixed once a DTLS transport exists.

###### See

 - tests/integrate/dtlsEarlyAppDataLimits.test.ts "constructor limits reach the DTLS socket and the fingerprint gate of a connected transport"
 - tests/integrate/dtlsEarlyAppDataLimits.test.ts "an invalid %s (%s) throws from the constructor and setConfiguration"
 - tests/integrate/dtlsEarlyAppDataLimits.test.ts "the limits cannot be changed after a DTLS transport is created"

###### dtls.protocolVersions

> **protocolVersions**: [`DtlsVersion`](../enumerations/DtlsVersion.md)[] \| `undefined`

##### dtlsHandshakeValidation

> **dtlsHandshakeValidation**: `"standard"` \| `"lenient"`

How strictly the DTLS 1.2 handshake validates the peer's messages (see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed after construction.
- `"lenient"` (default): a malformed `supported_versions` is ignored and
  DTLS 1.2 negotiated, duplicate extensions are accepted and `use_srtp`
  is read without length checks, as before the strict checks.
- `"standard"`: RFC-strict; these fail the handshake (a malformed
  `supported_versions` with a `protocol_version` alert).

A `supported_versions` without an overlapping version fails either way,
and DTLS 1.3 always validates strictly.

##### filterProbePaddingOnReceiveRtp

> **filterProbePaddingOnReceiveRtp**: `boolean`

When true, padding-only RTP is omitted from onReceiveRtp and later media
sequence numbers are compacted. Default false preserves wire RTP events.

##### ~~forceTurnTCP~~

> **forceTurnTCP**: `boolean`

###### Deprecated

Prefer turn URL transport parameters or turnTransport.

##### headerExtensions

> **headerExtensions**: `object`

###### headerExtensions.audio

> **audio**: [`RTCRtpHeaderExtensionParameters`](RTCRtpHeaderExtensionParameters.md)[] \| `undefined`

###### headerExtensions.video

> **video**: [`RTCRtpHeaderExtensionParameters`](RTCRtpHeaderExtensionParameters.md)[] \| `undefined`

##### iceAdditionalHostAddresses

> **iceAdditionalHostAddresses**: `string`[] \| `undefined`

##### iceCandidatePoolSize

> **iceCandidatePoolSize**: `number`

##### iceConnectivityCheckTiming

> **iceConnectivityCheckTiming**: \{ `intervalMs?`: `number`; `timeoutMs?`: `number`; \} \| `undefined`

###### Union Members

###### Type Literal

\{ `intervalMs?`: `number`; `timeoutMs?`: `number`; \}

###### intervalMs?

> `optional` **intervalMs?**: `number`

Milliseconds between two checks of one pair. Defaults to 200. The
interval is never shorter than 20 ms × the pairs still being checked, so
a checklist repeats about one check per 20 ms, however many pairs it has.

###### timeoutMs?

> `optional` **timeoutMs?**: `number`

Milliseconds a pair is checked without an answer before it fails.
Defaults to 7500. An answer to any of the checks sent in that time is
accepted, so it is also the largest RTT a pair can have.

***

`undefined`

##### iceFailover

> **iceFailover**: [`IceFailoverOptions`](../interfaces/IceFailoverOptions.md) \| `undefined`

werift extension. Thresholds of the failover of the selected candidate
pair without an ICE restart (with semi-aggressive nomination or
renomination): how soon a pair is unwritable (`unwritableMinChecks`,
`unwritableTimeout`) and how soon a selected pair that stopped receiving
moves to a backup (`receivingTimeout`, `receivingSwitchingDelay`). Maps
to `IceOptions.failover`; each unset or invalid value keeps its default
(libwebrtc's: 5 checks, 5000 ms, 2500 ms, 1000 ms). The unwritable
thresholds also decide when `connectionState` becomes `disconnected`.

##### iceFilterCandidatePair

> **iceFilterCandidatePair**: ((`pair`) => `boolean`) \| `undefined`

##### iceFilterStunResponse

> **iceFilterStunResponse**: ((`message`, `addr`, `protocol`) => `boolean`) \| `undefined`

If provided, is called on eligible authenticated Binding Requests.
Return `true` if a STUN response should be sent, false if it should be skipped.

##### iceGatheringCompletion

> **iceGatheringCompletion**: `"standard"` \| `"blocking"`

Whether `setLocalDescription()` waits for ICE candidate gathering. A
compatibility option: `compatibility: "standard"` (and so
`werift/polyfill`) sets `"standard"` unless it is given;
`setConfiguration()` changes it from the next `setLocalDescription()`.

- `"blocking"` (default): resolves once the host candidates, every TURN
  allocation and the representative server-reflexive queries are done;
  the description carries them.
- `"standard"` (W3C webrtc-pc / RFC 8838, as browsers): resolves once
  the description is applied, before any candidate. Every candidate
  trickles through `icecandidate` and is added to the local
  description; the end-of-candidates `null` comes once, last. Gathering
  failures are events, never a rejection.

A peer that cannot trickle uses `"blocking"` or the wait in "Trickle
ICE" of the README.

###### See

 - tests/iceGatheringCompletion/acceptance.test.ts "(blocking, the default) 2.1: setLocalDescription() still waits for the TURN allocation"
 - tests/transport/iceGatheringCompletion.test.ts "resolves before any candidate while the TURN allocation and STUN query hang"
 - tests/transport/iceGatheringCompletion.test.ts "trickled candidates are added to localDescription"
 - tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate"
 - tests/transport/iceGatheringCompletion.test.ts "a TURN authentication failure is an icecandidateerror, not a rejection"
 - tests/transport/iceGatheringCompletion.test.ts "a change applies from the next setLocalDescription()"
 - tests/transport/iceGatheringCompletion.test.ts "compatibility: standard sets standard unless iceGatheringCompletion is given"
 - tests/transport/iceGatheringCompletion.test.ts "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s with an end-of-candidates held: the replaced gathering announces none"

##### iceIncomingCheckTimeout

> **iceIncomingCheckTimeout**: `number` \| `undefined`

Seconds ICE waits for a connectivity check from the peer when it has no
candidate pair of its own to check after both sides ended their
candidates (the peer offered only active TCP candidates, as Firefox does
for ICE-TCP, or none werift can reach). Without a check in that time the
ICE transport fails. With `iceLite`, which sends no checks, ICE waits the
same time whenever it has no candidate pair, also while it still
gathers. The deadline is fixed when the wait begins; once gathering ended
without a socket that could receive a check, ICE fails at once. It also
bounds, from the start of the checks, the wait for a late check after
every candidate pair failed (in the role of the RFC 8863 PAC timer).
Defaults to 30 when undefined; 0 fails at once.

##### iceInterfaceAddresses

> **iceInterfaceAddresses**: [`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md) \| `undefined`

Local addresses to bind the ICE UDP host sockets to, per family
(`udp4` / `udp6`).

The address given for a family is the only host address of that family:
its host candidate advertises the address the socket is actually bound
to, even when it is not an enumerated interface address (loopback, tun,
VPN, ...). If the bind fails, the family has no UDP host candidate.
A family left unspecified while the other one is set gathers no
enumerated addresses (only its `iceAdditionalHostAddresses`).

When unset, each enumerated interface address gets a UDP host socket
bound to that address, so connectivity checks leave from the advertised
candidate on multi-NIC hosts. An address whose bind fails is not
advertised. VPN / tunnel interfaces (`tun`, `utun`, `ipsec`, `tap`) are
gathered with a low priority and the default-route address with the
highest: the source address of the route to the configured STUN / TURN
server (without one, no address is preferred and nothing else is probed).
With a STUN server, one more socket per family (the IPv4 one may be
only a fallback, see `iceWildcardStunSocket`) is bound to the wildcard
address: it advertises no host candidate but maps the route the OS picks
(server-reflexive candidate with `raddr 0.0.0.0`).
`setLocalDescription()` waits only for that socket and the
default-route one (for every host socket when there is neither); the other interfaces' server-reflexive candidates
trickle through `onicecandidate` before the end-of-candidates `null`.
Set a family to `0.0.0.0` / `::` to gather its enumerated addresses over
wildcard sockets instead.

##### iceLite

> **iceLite**: `boolean`

Advertise local ICE lite and operate in the controlled role.

##### iceMessageIntegrity

> **iceMessageIntegrity**: [`MessageIntegrityMode`](../type-aliases/MessageIntegrityMode.md) \| `undefined`

Integrity attributes of the ICE connectivity checks and consent requests
werift sends (RFC 8489 short-term credentials). Applies to ICE transports
created after it is set.
- `undefined` / `"sha1"` (default): MESSAGE-INTEGRITY only. Browsers
  (libwebrtc, Firefox) accept this.
- `"sha256"`: MESSAGE-INTEGRITY-SHA256 only. Only for peers known to
  support it: a peer that does not know the attribute rejects the checks.
- `"both"`: MESSAGE-INTEGRITY followed by MESSAGE-INTEGRITY-SHA256.

Checks and responses from the peer are accepted with either algorithm,
and responses are always signed with the algorithm of the request.

##### iceNomination

> **iceNomination**: `"semi-aggressive"` \| `"regular"` \| `undefined`

werift extension. How the controlling ICE agent nominates toward a full
ICE peer (`IceOptions.nomination`). `"semi-aggressive"` (default when
undefined, as Chrome): the first pair whose check succeeds is selected at
once and a higher-priority pair that succeeds later replaces it.
`"regular"`: RFC 8445 regular nomination, one nomination after
`iceNominationDelayMs`. If its responses are lost it is retried on the
same pair for up to three transactions, then the ICE transport fails,
independently of `iceIncomingCheckTimeout`: about 22.5s after the first
nomination with the default `iceConnectivityCheckTiming`.

##### iceNominationDelayMs

> **iceNominationDelayMs**: `number` \| `undefined`

werift extension. With `iceNomination: "regular"`: milliseconds the
controlling ICE agent keeps checking before it nominates a candidate pair,
so a higher-priority candidate trickled shortly after a lower-priority one
succeeded can still be selected. Maps to `IceOptions.nominationDelayMs`:
300 when undefined, 0 nominates the first valid pair at once.

##### iceOptionIce2

> **iceOptionIce2**: `boolean`

Advertise the `ice2` ice-option (`a=ice-options:trickle ice2`, RFC 8445
§10 / RFC 8839) to declare an RFC 8445 agent. Defaults to false
(`a=ice-options:trickle`). It is only a declaration: werift runs the
RFC 8445 procedures either way. Cannot be changed after construction.

##### icePasswordPrefix

> **icePasswordPrefix**: `string` \| `undefined`

##### icePortRange

> **icePortRange**: \[`number`, `number`\] \| `undefined`

##### iceRenomination

> **iceRenomination**: `boolean`

werift extension. Enable ICE renomination
(draft-thatcher-ice-renomination, as libwebrtc implements it): every
description advertises `a=ice-options:trickle renomination`. When the
remote description advertises `renomination` too, the controlling agent
nominates with the NOMINATION STUN attribute and an increasing value, so
a later, better pair reliably replaces the selection on both sides
(`IceOptions.renomination`). Chrome advertises it only when its SDP is
modified before `setLocalDescription`; as the controlled side it honours
the attribute regardless. Defaults to false.

Even when false, a controlling agent that moved off a selected pair that
stopped working (`iceFailover`) sends NOMINATION next to USE-CANDIDATE
from then on, so that a peer such as Pion follows it to a lower-priority
pair. A selection, also the first one after an ICE restart, then takes one
more round trip.

##### iceServers

> **iceServers**: `object`[]

##### iceStunGatherTimeout

> **iceStunGatherTimeout**: `number` \| `undefined`

Seconds to wait for server-reflexive candidates while gathering.
Defaults to 5 when undefined. `setLocalDescription()` waits for it only
on the wildcard and default-route sockets (see `iceInterfaceAddresses`),
and only with `iceGatheringCompletion: "blocking"`.

##### iceTcpPassive

> **iceTcpPassive**: `boolean`

Gather passive (listening) TCP host candidates. Defaults to true.

##### iceTransportPolicy

> **iceTransportPolicy**: `"all"` \| `"relay"`

##### iceTurnConnectTimeout

> **iceTurnConnectTimeout**: `number` \| `undefined`

Seconds to wait for a TURN TCP/TLS connection to be established.
Defaults to 8 when undefined.

##### iceTurnTcpFallbackDelayMs

> **iceTurnTcpFallbackDelayMs**: `number` \| `false` \| `undefined`

werift extension. Milliseconds after the start of a `turn:` (UDP) URL's
allocation at which its TCP fallback starts while UDP has not completed
(`IceOptions.turnTcpFallbackDelayMs`). Defaults to 500 when undefined;
`0`: together with UDP; `false`: only once UDP failed, about 6.4 s where
UDP is blocked. With `iceNomination: "regular"`, which moves no selection
while werift is controlling (without negotiated renomination), undefined means `false`.
A negative or non-finite value, or one above 2147483647, counts as
`undefined`.

UDP succeeding first gives the server's only relay candidate. When TCP
succeeds first, its candidate is used at once and UDP goes on: a UDP
relay that succeeds later comes through `icecandidate` with a higher
priority and the connection moves to it, unless the controlling peer does
not replace its selection (`iceNomination: "regular"`, an ICE-lite peer).
The TURN server then holds two allocations per URL until the connection
closes or restarts ICE, the TCP one as a failover backup. Gathering
completes only once UDP succeeded or failed (about 6.4 s where UDP is
blocked); `setLocalDescription()` with
`iceGatheringCompletion: "blocking"` does not wait for that. With
`iceNomination: "regular"` here the first allocation is the only one.

The TURN server may keep the allocation of an attempt cancelled before
its Allocate response was processed until its lifetime ends. While TCP
starts early, a UDP URL gets no fallback when the same server and
credential are also configured with `?transport=tcp`; with `false` (also
undefined with `iceNomination: "regular"`) it still falls back once UDP
failed, a second TCP allocation. `setConfiguration()` changes it for the ICE transports
created afterwards.

##### iceUdpRecvBufferSize

> **iceUdpRecvBufferSize**: `number` \| `undefined`

werift extension. Requested OS receive buffer size (`SO_RCVBUF`), in
bytes, of each UDP socket ICE opens for this connection: the host
sockets, the wildcard sockets of server-reflexive gathering and the TURN
over UDP sockets. TCP / TLS sockets are not affected. Unset
(`undefined`, the default) keeps the OS default.

An integer from 1 to 2147483647; anything else makes the constructor and
`setConfiguration()` throw a `RangeError` and changes nothing.

It is a request, not a guarantee. Linux clamps it to `net.core.rmem_max`
(raise that sysctl to go beyond it), raises a very small value to its
minimum, and reports twice the value it set. macOS and BSD have other
limits and may refuse a value; a refusal is logged and the socket keeps
the OS value. The size is per socket, so the memory it may take grows
with the number of local addresses, TURN servers and ICE transports.

With `setConfiguration()`:
- a new value applies to the ICE transports created afterwards, never to
  an existing one;
- an ICE restart does not apply it either: the transport keeps its UDP
  sockets and the values it was created with;
- an explicit `undefined` does not unset a value given before.

##### iceUdpSendBufferSize

> **iceUdpSendBufferSize**: `number` \| `undefined`

werift extension. As `iceUdpRecvBufferSize`, for the send buffer
(`SO_SNDBUF`; the Linux limit is `net.core.wmem_max`). The two are
independent: either can be given or updated alone.

##### iceUseDefaultStunServer

> **iceUseDefaultStunServer**: `boolean`

Fall back to the built-in public STUN server (`stun.l.google.com:19302`)
when `iceServers` contains no STUN URL (empty or TURN-only).
Set to false to gather server-reflexive candidates only from the STUN
servers given in `iceServers`. Defaults to true.

##### iceUseIpv4

> **iceUseIpv4**: `boolean`

##### iceUseIpv6

> **iceUseIpv6**: `boolean`

##### iceUseLinkLocalAddress

> **iceUseLinkLocalAddress**: `boolean` \| `undefined`

such as google cloud run

##### iceUseTcp

> **iceUseTcp**: `boolean`

##### iceWildcardStunSocket

> **iceWildcardStunSocket**: `"auto"` \| `"always"` \| `"fallback"`

When an ICE transport opens the IPv4 wildcard STUN socket (see
`iceInterfaceAddresses`) in addition to its host sockets. It has no
effect on the IPv6 wildcard STUN socket.

- `"auto"` (default): as `"fallback"` with `icePortRange`, as `"always"`
  without it.
- `"always"`: always opened, taking a port of the `icePortRange`.
- `"fallback"`: only when no IPv4 host socket could be bound, or
  when the OS sends to the STUN / TURN servers from an address without a
  host socket (an excluded interface). This saves one socket (port)
  per ICE transport otherwise. A remote candidate routed from such an
  address opens it as well; when it arrives after gathering, no candidate
  is signaled for the socket, so a peer behind a NAT may need an ICE
  restart (it signals the candidate) or `"always"`. A DNAT to another
  local address needs `"always"`.

When the path to a peer behind a NAT leaves through another public
address than the path to the STUN server (a VPN), use a TURN server.

Like `icePortRange`, a change by `setConfiguration()` applies to the ICE
transports created afterwards, not to an ICE restart of an existing one.

##### keyFrameRequestRouting

> **keyFrameRequestRouting**: `"standard"` \| `"fallback"`

Where a PLI / FIR goes when no route has its target SSRC (see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md) and [KeyFrameRequestRouting](../type-aliases/KeyFrameRequestRouting.md)).
`setConfiguration()` may change it.
- `"fallback"` (default): the sender whose RTX SSRC it is, else the only video sender.
- `"standard"`: not delivered, as RFC 4585 / RFC 5104 define the target.

Also accepts the names up to v0.27.0: `"compatible"` (= `"fallback"`) and
`"strict"` (= `"standard"`).

##### maxMessageSize

> **maxMessageSize**: `number`

Advertised local SCTP max-message-size in SDP. Use 0 for unlimited.

##### midSuffix

> **midSuffix**: `boolean`

##### mLineReuse

> **mLineReuse**: `"standard"` \| `"aggressive"`

How local SDP marks inactive / stopped m-lines (see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)).
Cannot be changed after construction.
- `"standard"` (default): an accepted `inactive` m-line keeps a non-zero port, as JSEP
  and browsers do. Only rejected (no common codec / remote port 0) or stopped m-lines
  use port 0, and only those negotiated port 0 positions are reused by new transceivers.
- `"aggressive"`: behavior before v0.25.0. `inactive` m-lines are also written with
  port 0, so the remote side treats them as rejected and their positions are reused.

Also accepts the v0.27.0 name `"compatible"` (= `"standard"`).

##### pendingRtp

> **pendingRtp**: `boolean` \| \{ `enabled?`: `boolean`; `maxLength?`: `number`; \}

###### Union Members

`boolean`

***

###### Type Literal

\{ `enabled?`: `boolean`; `maxLength?`: `number`; \}

###### enabled?

> `optional` **enabled?**: `boolean`

Queue RTP until DTLS is connected and a codec is set. Default true when this object is passed.

###### maxLength?

> `optional` **maxLength?**: `number`

Max queued packets when enabled. Oldest packets are dropped. Default 256.

##### retransmissionBudget

> **retransmissionBudget**: `object`

###### retransmissionBudget.bitrateRatio?

> `optional` **bitrateRatio?**: `number`

Limit as a share of the estimator's `availableBitrate`, e.g. 0.2. While
there is no estimate (0) this value alone does not limit.

###### retransmissionBudget.maxBitrateBps?

> `optional` **maxBitrateBps?**: `number`

Absolute limit (bps), also in effect while there is no estimate. With
`bitrateRatio`, the smaller limit applies.

###### retransmissionBudget.maxPacketAgeMs?

> `optional` **maxPacketAgeMs?**: `number`

A retransmission is dropped once this many ms passed since its packet was
first sent, also while it waits in the send queue or for pacing. Alone it
does not change the send order.

###### retransmissionBudget.priority?

> `optional` **priority?**: `"media"` \| `"retransmission"`

What leaves the paced (GCC) send queue first when a bitrate limit is set;
without one the queue keeps the arrival order. Estimators without pacing
(lightweight, disabled) have no queue, so it has no effect there.
- `"retransmission"` (default): retransmissions, as libwebrtc does for
  video. Lost packets arrive sooner, so more frames can be decoded in time;
  new media waits for about the time the pacer needs for the burst of the
  limit (about 100 ms with `bitrateRatio: 0.2`). While the limit does not
  apply (`bitrateRatio` alone without an estimate) the queue keeps the
  arrival order.
- `"media"`: new media, for the lowest send delay. Retransmissions wait as
  long as media fills the pacer, and may expire there.

Another value counts as omitted.

##### retransmissionHistory

> **retransmissionHistory**: `object`

###### retransmissionHistory.durationMs?

> `optional` **durationMs?**: `number`

A packet sent longer ago than this (ms) is not retransmitted.
Default: no age limit (only the packet / byte caps apply).

###### retransmissionHistory.maxBytes?

> `optional` **maxBytes?**: `number`

Max logical bytes kept: RTP header + every payload buffer an entry
holds (with RED, the RED payload and the payload before RED encoding).
A payload shared with other senders is counted by every sender. Default
unlimited, or 8 MiB when `durationMs` is set.

###### retransmissionHistory.maxPackets?

> `optional` **maxPackets?**: `number`

Max packets kept. Default 128, or 4096 when `durationMs` is set.
Clamped to 1..32768 (half the 16-bit sequence space).

###### retransmissionHistory.minRetransmitIntervalMs?

> `optional` **minRetransmitIntervalMs?**: `number`

A packet whose last retransmission was written less than this many ms
ago, or whose retransmission is still waiting to be written, is not
retransmitted again for a repeated NACK. Default 0 (always retransmit,
except while one waits in the paced send queue of GCC).

###### retransmissionHistory.minRetransmitIntervalRtt?

> `optional` **minRetransmitIntervalRtt?**: `number`

The same interval as a multiple of the round-trip time, e.g. 1. With a
measured RTT the longer of the two intervals applies; until the RTT is
measured (and after a transport change, until it is measured again) only
`minRetransmitIntervalMs` does. Default 0 (off).

##### rtcpMuxPolicy

> **rtcpMuxPolicy**: `"require"`

##### rtpHeaderExtensionMode

> **rtpHeaderExtensionMode**: [`RtpHeaderExtensionMode`](../type-aliases/RtpHeaderExtensionMode.md)

How each new sender sends the header extensions of packets given to
`sendRtp()` or received on its track (werift extension,
[RtpHeaderExtensionMode](../type-aliases/RtpHeaderExtensionMode.md)). `setConfiguration()` may change it; the
new value applies to senders created afterwards
(`RTCRtpSender.rtpHeaderExtensionMode` changes one sender).
- `"standard"` (default): for WebRTC peers, also when an SFU forwards a
  received track. Every packet carries the sender's own MID / RID / TWCC /
  abs-send-time. Other extensions both connections negotiated are sent
  under this connection's ID for the same URI; those it did not negotiate
  and a generic RFC 3550 profile block are dropped. A stream keeps one
  RFC 8285 form unless `a=extmap-allow-mixed` was negotiated, so elements
  outside that form are dropped too.
- `"passthrough"`: for a receiver of your own that reads data the SDP does
  not describe. As `"standard"`, but unnegotiated elements keep their ID
  (dropped if this connection uses that ID), a generic RFC 3550 profile
  block is sent unchanged on a packet without werift's extensions (no TWCC
  sequence, so the bandwidth estimator does not see it), and an element
  that does not fit one-byte switches its packet to two-byte, also when the
  peer did not offer `a=extmap-allow-mixed` (RFC 8285 §6).

`RTCRtpSender.getDroppedHeaderExtensionStats()` counts what was dropped.

###### See

 - tests/media/rtpSender.test.ts "rtpHeaderExtensionMode は既定 standard で、指定した値が新しい sender に渡り、setConfiguration 後は以降の sender に使われる"
 - tests/media/headerExtensionForwarding.test.ts

##### sctp

> **sctp**: `object`

###### sctp.mtu

> **mtu**: `number`

##### sendQueue

> **sendQueue**: `object`

###### sendQueue.maxQueueTimeMs?

> `optional` **maxQueueTimeMs?**: `number`

Average time (ms) packets may wait. Nothing is dropped for its age: when
the pacing rate is too low to keep this, the queue is sent faster, above
the bandwidth estimate. Shorter means less delay and more bursts. Default
2000 for video; audio uses the smaller of this and 200. An invalid value
(NaN, ±Infinity, 0, negative, not a number) counts as omitted.

##### sped?

> `optional` **sped?**: `boolean`

Opt-in SPED (DTLS handshake embedded in ICE Binding).
Omit or false: ICE completes, then DTLS starts (current serial path).
true: this PeerConnection only overlaps ICE checks with DTLS 1.3 handshake.
Requires explicit DTLS 1.3 in `dtls.protocolVersions`
(`dtls.protocolVersions` defaults to empty / DTLS 1.2 only).
Cannot be combined with `dtls.helloRetryRequest: true`
(SPED uses ICE-authenticated address validation, not a DTLS cookie).
Both are validated by the constructor and `setConfiguration()`, which
throw synchronously and leave the configuration unchanged.

##### transceiverPairing

> **transceiverPairing**: `"standard"` \| `"byKind"`

How a remote offer's m-sections are paired with local transceivers that
have no MID yet (see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed
after construction.
- `"byKind"` (default): behavior up to v0.27.0. Any unassociated,
  non-stopped transceiver of the same kind is paired (the one at the same
  m-line index first), whatever created it. In glare (perfect negotiation)
  the remote offer can take over a transceiver created with
  `addTransceiver(kind, { direction: "sendonly" })` and its direction
  becomes `sendrecv`.
- `"standard"`: RFC 8829 (JSEP) section 5.10, as browsers do. An
  m-section whose MID no transceiver has is associated only with an
  unassociated, non-stopped transceiver of the same kind that
  `addTrack()` created (or one a rollback promoted to that, JSEP 4.1.8.2),
  and only when the m-section is `sendrecv` or `recvonly`. A transceiver
  created by `addTransceiver()` (with or without a track, also after
  `replaceTrack()` or a later `addTrack()` reusing it) is never paired:
  the offer gets a new transceiver, and the local one keeps its direction
  and `mid === null` until a local offer negotiates it. Use it for the
  perfect negotiation pattern and for code written for browsers.

##### turnTlsOptions

> **turnTlsOptions**: [`TlsConnectionOptions`](../type-aliases/TlsConnectionOptions.md) \| `undefined`

##### turnTransport

> **turnTransport**: `"tcp"` \| `"tls"` \| `"udp"` \| `undefined`

##### turnUdpFamily

> **turnUdpFamily**: `4` \| `6` \| `undefined`

Preferred IP family of the TURN/UDP socket, applied only when the TURN
server is a hostname. Ignored for an IP literal server, whose own family
always selects the socket. Defaults to 4 when undefined.

##### warp

> **warp**: \{ `allowEarlyServerData?`: `boolean`; `earlyMediaPolicy?`: `"buffer"` \| `"drop"`; `sendBeforeNomination?`: `boolean`; \} \| `undefined`

***

### getMaxListeners()

> **getMaxListeners**(): `number`

Returns the current max listener value for the `EventEmitter` which is either
set by `emitter.setMaxListeners(n)` or defaults to [EventEmitter.defaultMaxListeners](RTCDataChannel.md#defaultmaxlisteners).

#### Returns

`number`

#### Since

v1.0.0

#### Inherited from

`EventTarget.getMaxListeners`

***

### getReceivers()

> **getReceivers**(): [`RTCRtpReceiver`](RTCRtpReceiver.md)[]

#### Returns

[`RTCRtpReceiver`](RTCRtpReceiver.md)[]

***

### getSenders()

> **getSenders**(): [`RTCRtpSender`](RTCRtpSender.md)[]

#### Returns

[`RTCRtpSender`](RTCRtpSender.md)[]

***

### getStats()

> **getStats**(`selector?`): `Promise`\<[`RTCStatsReport`](RTCStatsReport.md)\>

#### Parameters

##### selector?

[`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\> \| `null`

#### Returns

`Promise`\<[`RTCStatsReport`](RTCStatsReport.md)\>

***

### getTransceivers()

> **getTransceivers**(): [`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

***

### listenerCount()

> **listenerCount**\<`K`\>(`eventName`, `listener?`): `number`

Returns the number of listeners listening for the event named `eventName`.
If `listener` is provided, it will return how many times the listener is found
in the list of the listeners of the event.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

The name of the event being listened for

##### listener?

`Function`

The event handler function

#### Returns

`number`

#### Since

v3.2.0

#### Inherited from

`EventTarget.listenerCount`

***

### listeners()

> **listeners**\<`K`\>(`eventName`): `Function`[]

Returns a copy of the array of listeners for the event named `eventName`.

```js
server.on('connection', (stream) => {
  console.log('someone connected!');
});
console.log(util.inspect(server.listeners('connection')));
// Prints: [ [Function] ]
```

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

#### Returns

`Function`[]

#### Since

v0.1.26

#### Inherited from

`EventTarget.listeners`

***

### off()

> **off**\<`K`\>(`eventName`, `listener`): `this`

Alias for `emitter.removeListener()`.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

##### listener

(...`args`) => `void`

#### Returns

`this`

#### Since

v10.0.0

#### Inherited from

`EventTarget.off`

***

### on()

> **on**\<`K`\>(`eventName`, `listener`): `this`

Adds the `listener` function to the end of the listeners array for the event
named `eventName`. No checks are made to see if the `listener` has already
been added. Multiple calls passing the same combination of `eventName` and
`listener` will result in the `listener` being added, and called, multiple times.

```js
server.on('connection', (stream) => {
  console.log('someone connected!');
});
```

Returns a reference to the `EventEmitter`, so that calls can be chained.

By default, event listeners are invoked in the order they are added. The `emitter.prependListener()` method can be used as an alternative to add the
event listener to the beginning of the listeners array.

```js
import { EventEmitter } from 'node:events';
const myEE = new EventEmitter();
myEE.on('foo', () => console.log('a'));
myEE.prependListener('foo', () => console.log('b'));
myEE.emit('foo');
// Prints:
//   b
//   a
```

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

The name of the event.

##### listener

(...`args`) => `void`

The callback function

#### Returns

`this`

#### Since

v0.1.101

#### Inherited from

`EventTarget.on`

***

### once()

> **once**\<`K`\>(`eventName`, `listener`): `this`

Adds a **one-time** `listener` function for the event named `eventName`. The
next time `eventName` is triggered, this listener is removed and then invoked.

```js
server.once('connection', (stream) => {
  console.log('Ah, we have our first user!');
});
```

Returns a reference to the `EventEmitter`, so that calls can be chained.

By default, event listeners are invoked in the order they are added. The `emitter.prependOnceListener()` method can be used as an alternative to add the
event listener to the beginning of the listeners array.

```js
import { EventEmitter } from 'node:events';
const myEE = new EventEmitter();
myEE.once('foo', () => console.log('a'));
myEE.prependOnceListener('foo', () => console.log('b'));
myEE.emit('foo');
// Prints:
//   b
//   a
```

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

The name of the event.

##### listener

(...`args`) => `void`

The callback function

#### Returns

`this`

#### Since

v0.3.0

#### Inherited from

`EventTarget.once`

***

### prependListener()

> **prependListener**\<`K`\>(`eventName`, `listener`): `this`

Adds the `listener` function to the _beginning_ of the listeners array for the
event named `eventName`. No checks are made to see if the `listener` has
already been added. Multiple calls passing the same combination of `eventName`
and `listener` will result in the `listener` being added, and called, multiple times.

```js
server.prependListener('connection', (stream) => {
  console.log('someone connected!');
});
```

Returns a reference to the `EventEmitter`, so that calls can be chained.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

The name of the event.

##### listener

(...`args`) => `void`

The callback function

#### Returns

`this`

#### Since

v6.0.0

#### Inherited from

`EventTarget.prependListener`

***

### prependOnceListener()

> **prependOnceListener**\<`K`\>(`eventName`, `listener`): `this`

Adds a **one-time**`listener` function for the event named `eventName` to the _beginning_ of the listeners array. The next time `eventName` is triggered, this
listener is removed, and then invoked.

```js
server.prependOnceListener('connection', (stream) => {
  console.log('Ah, we have our first user!');
});
```

Returns a reference to the `EventEmitter`, so that calls can be chained.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

The name of the event.

##### listener

(...`args`) => `void`

The callback function

#### Returns

`this`

#### Since

v6.0.0

#### Inherited from

`EventTarget.prependOnceListener`

***

### rawListeners()

> **rawListeners**\<`K`\>(`eventName`): `Function`[]

Returns a copy of the array of listeners for the event named `eventName`,
including any wrappers (such as those created by `.once()`).

```js
import { EventEmitter } from 'node:events';
const emitter = new EventEmitter();
emitter.once('log', () => console.log('log once'));

// Returns a new Array with a function `onceWrapper` which has a property
// `listener` which contains the original listener bound above
const listeners = emitter.rawListeners('log');
const logFnWrapper = listeners[0];

// Logs "log once" to the console and does not unbind the `once` event
logFnWrapper.listener();

// Logs "log once" to the console and removes the listener
logFnWrapper();

emitter.on('log', () => console.log('log persistently'));
// Will return a new Array with a single function bound by `.on()` above
const newListeners = emitter.rawListeners('log');

// Logs "log persistently" twice
newListeners[0]();
emitter.emit('log');
```

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

#### Returns

`Function`[]

#### Since

v9.4.0

#### Inherited from

`EventTarget.rawListeners`

***

### removeAllListeners()

> **removeAllListeners**(`eventName?`): `this`

Removes all listeners, or those of the specified `eventName`.

It is bad practice to remove listeners added elsewhere in the code,
particularly when the `EventEmitter` instance was created by some other
component or module (e.g. sockets or file streams).

Returns a reference to the `EventEmitter`, so that calls can be chained.

#### Parameters

##### eventName?

`string` \| `symbol`

#### Returns

`this`

#### Since

v0.1.26

#### Inherited from

`EventTarget.removeAllListeners`

***

### removeEventListener()

> **removeEventListener**(`type`, `listener`): `void`

#### Parameters

##### type

`string`

##### listener

(...`args`) => `void`

#### Returns

`void`

#### Inherited from

`EventTarget.removeEventListener`

***

### removeListener()

> **removeListener**\<`K`\>(`eventName`, `listener`): `this`

Removes the specified `listener` from the listener array for the event named `eventName`.

```js
const callback = (stream) => {
  console.log('someone connected!');
};
server.on('connection', callback);
// ...
server.removeListener('connection', callback);
```

`removeListener()` will remove, at most, one instance of a listener from the
listener array. If any single listener has been added multiple times to the
listener array for the specified `eventName`, then `removeListener()` must be
called multiple times to remove each instance.

Once an event is emitted, all listeners attached to it at the
time of emitting are called in order. This implies that any `removeListener()` or `removeAllListeners()` calls _after_ emitting and _before_ the last listener finishes execution
will not remove them from`emit()` in progress. Subsequent events behave as expected.

```js
import { EventEmitter } from 'node:events';
class MyEmitter extends EventEmitter {}
const myEmitter = new MyEmitter();

const callbackA = () => {
  console.log('A');
  myEmitter.removeListener('event', callbackB);
};

const callbackB = () => {
  console.log('B');
};

myEmitter.on('event', callbackA);

myEmitter.on('event', callbackB);

// callbackA removes listener callbackB but it will still be called.
// Internal listener array at time of emit [callbackA, callbackB]
myEmitter.emit('event');
// Prints:
//   A
//   B

// callbackB is now removed.
// Internal listener array [callbackA]
myEmitter.emit('event');
// Prints:
//   A
```

Because listeners are managed using an internal array, calling this will
change the position indices of any listener registered _after_ the listener
being removed. This will not impact the order in which listeners are called,
but it means that any copies of the listener array as returned by
the `emitter.listeners()` method will need to be recreated.

When a single function has been added as a handler multiple times for a single
event (as in the example below), `removeListener()` will remove the most
recently added instance. In the example the `once('ping')` listener is removed:

```js
import { EventEmitter } from 'node:events';
const ee = new EventEmitter();

function pong() {
  console.log('pong');
}

ee.on('ping', pong);
ee.once('ping', pong);
ee.removeListener('ping', pong);

ee.emit('ping');
ee.emit('ping');
```

Returns a reference to the `EventEmitter`, so that calls can be chained.

#### Type Parameters

##### K

`K`

#### Parameters

##### eventName

`string` \| `symbol`

##### listener

(...`args`) => `void`

#### Returns

`this`

#### Since

v0.1.26

#### Inherited from

`EventTarget.removeListener`

***

### removeTrack()

> **removeTrack**(`sender`): `void`

#### Parameters

##### sender

[`RTCRtpSender`](RTCRtpSender.md)

#### Returns

`void`

***

### restartIce()

> **restartIce**(): `void`

Request an ICE restart (W3C `restartIce`): the next `createOffer()`
carries new ICE credentials and fires `negotiationneeded`.

The restarted generation gathers with the current configuration, so
`setConfiguration({ iceServers })` followed by `restartIce()` rotates
STUN/TURN servers or credentials: the new TURN allocation authenticates
with the new credentials and the old allocation is released. Media keeps
flowing on the current pair until the restart is committed by the answer.

#### Returns

`void`

***

### setConfiguration()

> **setConfiguration**(`config`): `void`

Update the configuration (W3C `setConfiguration`).

STUN/TURN settings (`iceServers`, `iceTransportPolicy`, `turnUdpFamily`)
apply to the next ICE gathering phase (JSEP, RFC 9429 §4.1.18):

- A transport that has not gathered yet takes them at once, so servers
  learned after `createOffer()` (e.g. a WHIP Link header) are used by the
  following `setLocalDescription()`. No ICE restart is needed.
- Once gathering has started, the live ICE session is left untouched (its
  selected pair and TURN allocation keep working) and, if the settings
  actually changed, the next `createOffer()` performs an ICE restart. That
  restart gathers with the new settings and releases the TURN allocation
  made with the old ones; its relay candidates are not carried over.
  Setting the same servers again (e.g. `setConfiguration(getConfiguration())`)
  requests no restart. `negotiationneeded` does not fire for this, so call
  `restartIce()` (or renegotiate) to apply the change now.
- On the answering side the new settings are used when the remote peer
  restarts ICE.

Rotating expiring TURN credentials on a live connection:

```ts
pc.setConfiguration({ iceServers: freshIceServers });
pc.restartIce();
// in onnegotiationneeded:
await pc.setLocalDescription(await pc.createOffer());
```

#### Parameters

##### config

[`RTCPeerConnectionConfig`](../type-aliases/RTCPeerConnectionConfig.md)

#### Returns

`void`

***

### setLocalDescription()

#### Call Signature

> **setLocalDescription**(`sessionDescription`): `Promise`\<`void`\>

Applying a created description is built only from its SDP and its
generation record (`createdOffer`, the ICE generations registered on the
transports), never from state kept elsewhere, so a description may be
applied later or again (after other descriptions were created, after a
rollback, as a replacement). First the proposal: parse, plan the MID /
m-line assignments, validate every m-line's credentials against its
transport and stage the transports the topology needs. Only after all of
that passed are pending descriptions retired, assignments written and
each transport switched to the generation the SDP carries, so a failure
leaves the peer exactly as it was.

##### Parameters

###### sessionDescription

###### type

`"rollback"`

##### Returns

`Promise`\<`void`\>

#### Call Signature

> **setLocalDescription**(`sessionDescription?`): `Promise`\<[`SessionDescription`](SessionDescription.md)\>

Applying a created description is built only from its SDP and its
generation record (`createdOffer`, the ICE generations registered on the
transports), never from state kept elsewhere, so a description may be
applied later or again (after other descriptions were created, after a
rollback, as a replacement). First the proposal: parse, plan the MID /
m-line assignments, validate every m-line's credentials against its
transport and stage the transports the topology needs. Only after all of
that passed are pending descriptions retired, assignments written and
each transport switched to the generation the SDP carries, so a failure
leaves the peer exactly as it was.

##### Parameters

###### sessionDescription?

[`RTCLocalSessionDescriptionInit`](../interfaces/RTCLocalSessionDescriptionInit.md)

##### Returns

`Promise`\<[`SessionDescription`](SessionDescription.md)\>

***

### setMaxListeners()

> **setMaxListeners**(`n`): `this`

By default `EventEmitter`s will print a warning if more than `10` listeners are
added for a particular event. This is a useful default that helps finding
memory leaks. The `emitter.setMaxListeners()` method allows the limit to be
modified for this specific `EventEmitter` instance. The value can be set to `Infinity` (or `0`) to indicate an unlimited number of listeners.

Returns a reference to the `EventEmitter`, so that calls can be chained.

#### Parameters

##### n

`number`

#### Returns

`this`

#### Since

v0.3.5

#### Inherited from

`EventTarget.setMaxListeners`

***

### setRemoteDescription()

> **setRemoteDescription**(`sessionDescription`): `Promise`\<`void`\>

#### Parameters

##### sessionDescription

[`RTCSessionDescriptionInit`](../interfaces/RTCSessionDescriptionInit.md)

#### Returns

`Promise`\<`void`\>

***

### addAbortListener()

> `static` **addAbortListener**(`signal`, `resource`): `Disposable`

Listens once to the `abort` event on the provided `signal`.

Listening to the `abort` event on abort signals is unsafe and may
lead to resource leaks since another third party with the signal can
call `e.stopImmediatePropagation()`. Unfortunately Node.js cannot change
this since it would violate the web standard. Additionally, the original
API makes it easy to forget to remove listeners.

This API allows safely using `AbortSignal`s in Node.js APIs by solving these
two issues by listening to the event such that `stopImmediatePropagation` does
not prevent the listener from running.

Returns a disposable so that it may be unsubscribed from more easily.

```js
import { addAbortListener } from 'node:events';

function example(signal) {
  let disposable;
  try {
    signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
    disposable = addAbortListener(signal, (e) => {
      // Do something when signal is aborted.
    });
  } finally {
    disposable?.[Symbol.dispose]();
  }
}
```

#### Parameters

##### signal

`AbortSignal`

##### resource

(`event`) => `void`

#### Returns

`Disposable`

Disposable that removes the `abort` listener.

#### Since

v20.5.0

#### Inherited from

`EventTarget.addAbortListener`

***

### getEventListeners()

> `static` **getEventListeners**(`emitter`, `name`): `Function`[]

Returns a copy of the array of listeners for the event named `eventName`.

For `EventEmitter`s this behaves exactly the same as calling `.listeners` on
the emitter.

For `EventTarget`s this is the only way to get the event listeners for the
event target. This is useful for debugging and diagnostic purposes.

```js
import { getEventListeners, EventEmitter } from 'node:events';

{
  const ee = new EventEmitter();
  const listener = () => console.log('Events are fun');
  ee.on('foo', listener);
  console.log(getEventListeners(ee, 'foo')); // [ [Function: listener] ]
}
{
  const et = new EventTarget();
  const listener = () => console.log('Events are fun');
  et.addEventListener('foo', listener);
  console.log(getEventListeners(et, 'foo')); // [ [Function: listener] ]
}
```

#### Parameters

##### emitter

`EventEmitter`\<`DefaultEventMap`\> \| `EventTarget`

##### name

`string` \| `symbol`

#### Returns

`Function`[]

#### Since

v15.2.0, v14.17.0

#### Inherited from

`EventTarget.getEventListeners`

***

### getMaxListeners()

> `static` **getMaxListeners**(`emitter`): `number`

Returns the currently set max amount of listeners.

For `EventEmitter`s this behaves exactly the same as calling `.getMaxListeners` on
the emitter.

For `EventTarget`s this is the only way to get the max event listeners for the
event target. If the number of event handlers on a single EventTarget exceeds
the max set, the EventTarget will print a warning.

```js
import { getMaxListeners, setMaxListeners, EventEmitter } from 'node:events';

{
  const ee = new EventEmitter();
  console.log(getMaxListeners(ee)); // 10
  setMaxListeners(11, ee);
  console.log(getMaxListeners(ee)); // 11
}
{
  const et = new EventTarget();
  console.log(getMaxListeners(et)); // 10
  setMaxListeners(11, et);
  console.log(getMaxListeners(et)); // 11
}
```

#### Parameters

##### emitter

`EventEmitter`\<`DefaultEventMap`\> \| `EventTarget`

#### Returns

`number`

#### Since

v19.9.0

#### Inherited from

`EventTarget.getMaxListeners`

***

### ~~listenerCount()~~

> `static` **listenerCount**(`emitter`, `eventName`): `number`

A class method that returns the number of listeners for the given `eventName` registered on the given `emitter`.

```js
import { EventEmitter, listenerCount } from 'node:events';

const myEmitter = new EventEmitter();
myEmitter.on('event', () => {});
myEmitter.on('event', () => {});
console.log(listenerCount(myEmitter, 'event'));
// Prints: 2
```

#### Parameters

##### emitter

`EventEmitter`

The emitter to query

##### eventName

`string` \| `symbol`

The event name

#### Returns

`number`

#### Since

v0.9.12

#### Deprecated

Since v3.2.0 - Use `listenerCount` instead.

#### Inherited from

`EventTarget.listenerCount`

***

### on()

#### Call Signature

> `static` **on**(`emitter`, `eventName`, `options?`): `AsyncIterator`\<`any`[]\>

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

// Emit later on
process.nextTick(() => {
  ee.emit('foo', 'bar');
  ee.emit('foo', 42);
});

for await (const event of on(ee, 'foo')) {
  // The execution of this inner block is synchronous and it
  // processes one event at a time (even with await). Do not use
  // if concurrent execution is required.
  console.log(event); // prints ['bar'] [42]
}
// Unreachable here
```

Returns an `AsyncIterator` that iterates `eventName` events. It will throw
if the `EventEmitter` emits `'error'`. It removes all listeners when
exiting the loop. The `value` returned by each iteration is an array
composed of the emitted event arguments.

An `AbortSignal` can be used to cancel waiting on events:

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ac = new AbortController();

(async () => {
  const ee = new EventEmitter();

  // Emit later on
  process.nextTick(() => {
    ee.emit('foo', 'bar');
    ee.emit('foo', 42);
  });

  for await (const event of on(ee, 'foo', { signal: ac.signal })) {
    // The execution of this inner block is synchronous and it
    // processes one event at a time (even with await). Do not use
    // if concurrent execution is required.
    console.log(event); // prints ['bar'] [42]
  }
  // Unreachable here
})();

process.nextTick(() => ac.abort());
```

Use the `close` option to specify an array of event names that will end the iteration:

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

// Emit later on
process.nextTick(() => {
  ee.emit('foo', 'bar');
  ee.emit('foo', 42);
  ee.emit('close');
});

for await (const event of on(ee, 'foo', { close: ['close'] })) {
  console.log(event); // prints ['bar'] [42]
}
// the loop will exit after 'close' is emitted
console.log('done'); // prints 'done'
```

##### Parameters

###### emitter

`EventEmitter`

###### eventName

`string` \| `symbol`

###### options?

`StaticEventEmitterIteratorOptions`

##### Returns

`AsyncIterator`\<`any`[]\>

An `AsyncIterator` that iterates `eventName` events emitted by the `emitter`

##### Since

v13.6.0, v12.16.0

##### Inherited from

`EventTarget.on`

#### Call Signature

> `static` **on**(`emitter`, `eventName`, `options?`): `AsyncIterator`\<`any`[]\>

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

// Emit later on
process.nextTick(() => {
  ee.emit('foo', 'bar');
  ee.emit('foo', 42);
});

for await (const event of on(ee, 'foo')) {
  // The execution of this inner block is synchronous and it
  // processes one event at a time (even with await). Do not use
  // if concurrent execution is required.
  console.log(event); // prints ['bar'] [42]
}
// Unreachable here
```

Returns an `AsyncIterator` that iterates `eventName` events. It will throw
if the `EventEmitter` emits `'error'`. It removes all listeners when
exiting the loop. The `value` returned by each iteration is an array
composed of the emitted event arguments.

An `AbortSignal` can be used to cancel waiting on events:

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ac = new AbortController();

(async () => {
  const ee = new EventEmitter();

  // Emit later on
  process.nextTick(() => {
    ee.emit('foo', 'bar');
    ee.emit('foo', 42);
  });

  for await (const event of on(ee, 'foo', { signal: ac.signal })) {
    // The execution of this inner block is synchronous and it
    // processes one event at a time (even with await). Do not use
    // if concurrent execution is required.
    console.log(event); // prints ['bar'] [42]
  }
  // Unreachable here
})();

process.nextTick(() => ac.abort());
```

Use the `close` option to specify an array of event names that will end the iteration:

```js
import { on, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

// Emit later on
process.nextTick(() => {
  ee.emit('foo', 'bar');
  ee.emit('foo', 42);
  ee.emit('close');
});

for await (const event of on(ee, 'foo', { close: ['close'] })) {
  console.log(event); // prints ['bar'] [42]
}
// the loop will exit after 'close' is emitted
console.log('done'); // prints 'done'
```

##### Parameters

###### emitter

`EventTarget`

###### eventName

`string`

###### options?

`StaticEventEmitterIteratorOptions`

##### Returns

`AsyncIterator`\<`any`[]\>

An `AsyncIterator` that iterates `eventName` events emitted by the `emitter`

##### Since

v13.6.0, v12.16.0

##### Inherited from

`EventTarget.on`

***

### once()

#### Call Signature

> `static` **once**(`emitter`, `eventName`, `options?`): `Promise`\<`any`[]\>

Creates a `Promise` that is fulfilled when the `EventEmitter` emits the given
event or that is rejected if the `EventEmitter` emits `'error'` while waiting.
The `Promise` will resolve with an array of all the arguments emitted to the
given event.

This method is intentionally generic and works with the web platform [EventTarget](https://dom.spec.whatwg.org/#interface-eventtarget) interface, which has no special`'error'` event
semantics and does not listen to the `'error'` event.

```js
import { once, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

process.nextTick(() => {
  ee.emit('myevent', 42);
});

const [value] = await once(ee, 'myevent');
console.log(value);

const err = new Error('kaboom');
process.nextTick(() => {
  ee.emit('error', err);
});

try {
  await once(ee, 'myevent');
} catch (err) {
  console.error('error happened', err);
}
```

The special handling of the `'error'` event is only used when `events.once()` is used to wait for another event. If `events.once()` is used to wait for the
'`error'` event itself, then it is treated as any other kind of event without
special handling:

```js
import { EventEmitter, once } from 'node:events';

const ee = new EventEmitter();

once(ee, 'error')
  .then(([err]) => console.log('ok', err.message))
  .catch((err) => console.error('error', err.message));

ee.emit('error', new Error('boom'));

// Prints: ok boom
```

An `AbortSignal` can be used to cancel waiting for the event:

```js
import { EventEmitter, once } from 'node:events';

const ee = new EventEmitter();
const ac = new AbortController();

async function foo(emitter, event, signal) {
  try {
    await once(emitter, event, { signal });
    console.log('event emitted!');
  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('Waiting for the event was canceled!');
    } else {
      console.error('There was an error', error.message);
    }
  }
}

foo(ee, 'foo', ac.signal);
ac.abort(); // Abort waiting for the event
ee.emit('foo'); // Prints: Waiting for the event was canceled!
```

##### Parameters

###### emitter

`EventEmitter`

###### eventName

`string` \| `symbol`

###### options?

`StaticEventEmitterOptions`

##### Returns

`Promise`\<`any`[]\>

##### Since

v11.13.0, v10.16.0

##### Inherited from

`EventTarget.once`

#### Call Signature

> `static` **once**(`emitter`, `eventName`, `options?`): `Promise`\<`any`[]\>

Creates a `Promise` that is fulfilled when the `EventEmitter` emits the given
event or that is rejected if the `EventEmitter` emits `'error'` while waiting.
The `Promise` will resolve with an array of all the arguments emitted to the
given event.

This method is intentionally generic and works with the web platform [EventTarget](https://dom.spec.whatwg.org/#interface-eventtarget) interface, which has no special`'error'` event
semantics and does not listen to the `'error'` event.

```js
import { once, EventEmitter } from 'node:events';
import process from 'node:process';

const ee = new EventEmitter();

process.nextTick(() => {
  ee.emit('myevent', 42);
});

const [value] = await once(ee, 'myevent');
console.log(value);

const err = new Error('kaboom');
process.nextTick(() => {
  ee.emit('error', err);
});

try {
  await once(ee, 'myevent');
} catch (err) {
  console.error('error happened', err);
}
```

The special handling of the `'error'` event is only used when `events.once()` is used to wait for another event. If `events.once()` is used to wait for the
'`error'` event itself, then it is treated as any other kind of event without
special handling:

```js
import { EventEmitter, once } from 'node:events';

const ee = new EventEmitter();

once(ee, 'error')
  .then(([err]) => console.log('ok', err.message))
  .catch((err) => console.error('error', err.message));

ee.emit('error', new Error('boom'));

// Prints: ok boom
```

An `AbortSignal` can be used to cancel waiting for the event:

```js
import { EventEmitter, once } from 'node:events';

const ee = new EventEmitter();
const ac = new AbortController();

async function foo(emitter, event, signal) {
  try {
    await once(emitter, event, { signal });
    console.log('event emitted!');
  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('Waiting for the event was canceled!');
    } else {
      console.error('There was an error', error.message);
    }
  }
}

foo(ee, 'foo', ac.signal);
ac.abort(); // Abort waiting for the event
ee.emit('foo'); // Prints: Waiting for the event was canceled!
```

##### Parameters

###### emitter

`EventTarget`

###### eventName

`string`

###### options?

`StaticEventEmitterOptions`

##### Returns

`Promise`\<`any`[]\>

##### Since

v11.13.0, v10.16.0

##### Inherited from

`EventTarget.once`

***

### setMaxListeners()

> `static` **setMaxListeners**(`n?`, ...`eventTargets`): `void`

```js
import { setMaxListeners, EventEmitter } from 'node:events';

const target = new EventTarget();
const emitter = new EventEmitter();

setMaxListeners(5, target, emitter);
```

#### Parameters

##### n?

`number`

A non-negative number. The maximum number of listeners per `EventTarget` event.

##### eventTargets

...(`EventEmitter`\<`DefaultEventMap`\> \| `EventTarget`)[]

Zero or more {EventTarget} or {EventEmitter} instances. If none are specified, `n` is set as the default max for all newly created {EventTarget} and {EventEmitter}
objects.

#### Returns

`void`

#### Since

v15.4.0

#### Inherited from

`EventTarget.setMaxListeners`
