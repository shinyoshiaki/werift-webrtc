[**werift**](../README.md)

***

[werift](../globals.md) / DtlsClient

# Class: DtlsClient

## Extends

- [`DtlsSocket`](DtlsSocket.md)

## Constructors

### Constructor

> **new DtlsClient**(`options`): `DtlsClient`

Public constructor — accepts stable [Options](../interfaces/Options.md) only.

#### Parameters

##### options

[`Options`](../interfaces/Options.md)

#### Returns

`DtlsClient`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`constructor`](DtlsSocket.md#constructor)

## Properties

### associationAbort

> `protected` **associationAbort**: `AbortController`

Cancels pending [waitForReady](DtlsSocket.md#waitforready) association sleeps on terminal teardown.
Replaced only if a future multi-HS redesign needs a fresh controller mid-life.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`associationAbort`](DtlsSocket.md#associationabort)

***

### associationTornDown

> `protected` **associationTornDown**: `boolean` = `false`

True after association hard/graceful/fatal teardown so Public APIs stay
disabled for pure 1.2, pure 1.3, and dual paths alike (even if transport
close is still racing or engine13 has already been cleared).
Dual client also flips dualPhase=closed; this flag is the base guard.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`associationTornDown`](DtlsSocket.md#associationtorndown)

***

### cipher

> **cipher**: [`CipherContext`](CipherContext.md)

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`cipher`](DtlsSocket.md#cipher)

***

### dtls

> **dtls**: `DtlsContext`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`dtls`](DtlsSocket.md#dtls)

***

### engine13?

> `protected` `optional` **engine13?**: `Dtls13Connection`

When set, DTLS 1.3 engine owns the transport and crypto state.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`engine13`](DtlsSocket.md#engine13)

***

### extensions

> **extensions**: `Extension`[] = `[]`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`extensions`](DtlsSocket.md#extensions)

***

### onAlert

> `readonly` **onAlert**: [`Event`](Event.md)\<\[[`DtlsAlert`](../interfaces/DtlsAlert.md)\]\>

Fires for every alert received from the peer (before onClose / onError).

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onAlert`](DtlsSocket.md#onalert)

***

### onClose

> `readonly` **onClose**: [`Event`](Event.md)\<`any`[]\>

Fires once when the peer closed the connection with close_notify.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onClose`](DtlsSocket.md#onclose)

***

### onConnect

> `readonly` **onConnect**: [`Event`](Event.md)\<`any`[]\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onConnect`](DtlsSocket.md#onconnect)

***

### onData

> `readonly` **onData**: [`Event`](Event.md)\<\[`Buffer`\<`ArrayBufferLike`\>\]\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onData`](DtlsSocket.md#ondata)

***

### onError

> `readonly` **onError**: [`Event`](Event.md)\<\[`Error`\]\>

Fires with a [DtlsAlertError](DtlsAlertError.md) when the connection ends with a fatal
alert (received from the peer, or sent by this side when it rejected the
peer certificate), and with other errors raised by the handshake.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onError`](DtlsSocket.md#onerror)

***

### onHandleHandshakes

> **onHandleHandshakes**: (`assembled`, `peer?`, `meta?`) => `Promise`\<`void`\>

Assembled handshake handler. `peer` is the source of the datagram that
produced these messages (explicit UDP/inject addr) — async handlers must
reply to this address rather than reading mutable transport.rinfo.

#### Parameters

##### assembled

`FragmentedHandshake`[]

##### peer?

readonly \[`string`, `number`\]

##### meta?

[`DatagramRxMeta`](../interfaces/DatagramRxMeta.md)

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`onHandleHandshakes`](DtlsSocket.md#onhandlehandshakes)

***

### options

> **options**: [`Options`](../interfaces/Options.md)

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`options`](DtlsSocket.md#options)

***

### protocolVersions

> `readonly` **protocolVersions**: [`DtlsVersion`](../enumerations/DtlsVersion.md)[]

Negotiated / configured protocol versions (priority order).

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`protocolVersions`](DtlsSocket.md#protocolversions)

***

### sessionType

> **sessionType**: `SessionTypes`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`sessionType`](DtlsSocket.md#sessiontype)

***

### srtp

> **srtp**: [`SrtpContext`](SrtpContext.md)

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`srtp`](DtlsSocket.md#srtp)

***

### transport

> `readonly` **transport**: `TransportContext`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`transport`](DtlsSocket.md#transport)

***

### AlertSendTimeoutMs

> `static` **AlertSendTimeoutMs**: `number` = `200`

Default upper bound (ms) for waiting until an alert has been sent.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`AlertSendTimeoutMs`](DtlsSocket.md#alertsendtimeoutms)

***

### MaxHeldFinishedFragments

> `readonly` `static` **MaxHeldFinishedFragments**: `16` = `16`

Max fragments of one Finished held before its CCS.

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`MaxHeldFinishedFragments`](DtlsSocket.md#maxheldfinishedfragments)

***

### MaxHeldFinishedLength

> `readonly` `static` **MaxHeldFinishedLength**: `64` = `64`

Max `length` of a Finished held before its CCS (verify_data is 12 bytes).

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`MaxHeldFinishedLength`](DtlsSocket.md#maxheldfinishedlength)

## Accessors

### connected

#### Get Signature

> **get** **connected**(): `boolean`

##### Returns

`boolean`

#### Set Signature

> **set** **connected**(`value`): `void`

##### Parameters

###### value

`boolean`

##### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`connected`](DtlsSocket.md#connected)

***

### handshakeStopped

#### Get Signature

> **get** `protected` **handshakeStopped**(): `boolean`

Whether this handshake must stop after a terminal alert or close.

##### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`handshakeStopped`](DtlsSocket.md#handshakestopped)

***

### isDtls13

#### Get Signature

> **get** **isDtls13**(): `boolean`

True when this socket is operating on the DTLS 1.3 engine.

##### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`isDtls13`](DtlsSocket.md#isdtls13)

***

### peerIdentityMode

#### Get Signature

> **get** **peerIdentityMode**(): [`PeerIdentityMode`](../type-aliases/PeerIdentityMode.md)

Resolved peer-identity policy for this association.
Prefer explicit [Options.peerIdentityMode](../interfaces/Options.md#peeridentitymode); otherwise infer from
transport.peerAuthenticated / addressValidation for backward compatibility.

##### Returns

[`PeerIdentityMode`](../type-aliases/PeerIdentityMode.md)

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`peerIdentityMode`](DtlsSocket.md#peeridentitymode)

***

### remoteCertificate

#### Get Signature

> **get** **remoteCertificate**(): `Buffer`\<`ArrayBufferLike`\> \| `undefined`

##### Returns

`Buffer`\<`ArrayBufferLike`\> \| `undefined`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`remoteCertificate`](DtlsSocket.md#remotecertificate)

***

### terminated

#### Get Signature

> **get** **terminated**(): `boolean`

Whether the connection ended (alert, or close()).

##### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`terminated`](DtlsSocket.md#terminated)

## Methods

### abortAssociationWaits()

> `protected` **abortAssociationWaits**(): `void`

Aborts association-owned async waits ([waitForReady](DtlsSocket.md#waitforready) sleeps).
Invoked on every terminal transition so pending timers/promises cancel
immediately (not only "wake later and check torn-down").

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`abortAssociationWaits`](DtlsSocket.md#abortassociationwaits)

***

### abortLegacy12Flight()

> `protected` **abortLegacy12Flight**(`error?`): `void`

Abort legacy DTLS 1.2 flight: optional fatalError, flight=99, cancel timers.
Use on close / fatal alert / version commit away from 1.2 — not on
successful handshake complete (that only needs cancelLegacy12FlightTimers).

#### Parameters

##### error?

`Error`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`abortLegacy12Flight`](DtlsSocket.md#abortlegacy12flight)

***

### abortWithFatalAlert()

> `protected` **abortWithFatalAlert**(`description`, `reason?`): `void`

Abort the handshake (or the connection) because this side detected a
fatal error: see endWithFatalAlert.

#### Parameters

##### description

[`AlertDesc`](../enumerations/AlertDesc.md)

##### reason?

`unknown`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`abortWithFatalAlert`](DtlsSocket.md#abortwithfatalalert)

***

### alertFlushed()

> **alertFlushed**(): `Promise`\<`void`\>

Resolves once an in-flight alert has been handed to the transport.

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`alertFlushed`](DtlsSocket.md#alertflushed)

***

### assertReadyForApplicationApi()

> `protected` **assertReadyForApplicationApi**(`op`): `void`

Reject Public data / re-connect APIs while dual is probing or after hard close.
Active committed12 / committed13 / pure 1.2 (none) are allowed.

#### Parameters

##### op

`string`

#### Returns

`void`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`assertReadyForApplicationApi`](DtlsSocket.md#assertreadyforapplicationapi)

***

### bridgeEngine13()

> `protected` **bridgeEngine13**(`engine`, `options?`): `void`

Wire DTLS 1.3 engine events onto this socket.

#### Parameters

##### engine

`Dtls13Connection`

DTLS 1.3 connection to bridge.

##### options?

Optional bridge options. When `options.filterError` returns
  true, swallow the error (e.g. dual-stack version mismatch handled by
  transparent fallback without public onError).

###### filterError?

(`e`) => `boolean`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`bridgeEngine13`](DtlsSocket.md#bridgeengine13)

***

### cancelLegacy12FlightTimers()

> `protected` **cancelLegacy12FlightTimers**(): `void`

Cancel pending DTLS 1.2 flight retransmit sleeps only (leave flight number).
Use on successful handshake complete so Flight4/Flight5 sleep does not
linger until the next RTO after onConnect.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`cancelLegacy12FlightTimers`](DtlsSocket.md#cancellegacy12flighttimers)

***

### clearLegacy12EarlyAppData()

> `protected` **clearLegacy12EarlyAppData**(): `void`

Drop held pre-authentication 1.2 records: application data and a
Finished waiting for its ChangeCipherSpec.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`clearLegacy12EarlyAppData`](DtlsSocket.md#clearlegacy12earlyappdata)

***

### clearSendPeerPin()

> `protected` **clearSendPeerPin**(): `void`

Clear TX pin on association terminal teardown.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`clearSendPeerPin`](DtlsSocket.md#clearsendpeerpin)

***

### close()

> **close**(`options?`): `Promise`\<`void`\>

Public close: tear down all dual candidates, association carrier, and
1.2 flight timers. Phase becomes permanently `closed`.
Fires public onClose once (bridge is disposed before eng.close).

#### Parameters

##### options?

###### notify?

`boolean`

###### timeoutMs?

`number`

#### Returns

`Promise`\<`void`\>

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`close`](DtlsSocket.md#close)

***

### closeLegacy12Association()

> `protected` **closeLegacy12Association**(`firePublicOnClose?`, `closeTransport?`): `void`

Local close for pure DTLS 1.2 (server and non-overridden paths).
Terminal transition + optional single public onClose (client dual uses
closeAssociationHard instead).

#### Parameters

##### firePublicOnClose?

`boolean` = `true`

##### closeTransport?

`boolean` = `true`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`closeLegacy12Association`](DtlsSocket.md#closelegacy12association)

***

### connect()

> **connect**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

***

### exportKeyingMaterial()

> **exportKeyingMaterial**(`label`, `length`): `Buffer`\<`ArrayBufferLike`\>

#### Parameters

##### label

`string`

##### length

`number`

#### Returns

`Buffer`\<`ArrayBufferLike`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`exportKeyingMaterial`](DtlsSocket.md#exportkeyingmaterial)

***

### extractSessionKeys()

> **extractSessionKeys**(`keyLength`, `saltLength`): `object`

#### Parameters

##### keyLength

`number`

##### saltLength

`number`

#### Returns

`object`

##### localKey

> **localKey**: `Buffer`\<`ArrayBufferLike`\> = `clientKey`

##### localSalt

> **localSalt**: `Buffer`\<`ArrayBufferLike`\> = `clientSalt`

##### remoteKey

> **remoteKey**: `Buffer`\<`ArrayBufferLike`\> = `serverKey`

##### remoteSalt

> **remoteSalt**: `Buffer`\<`ArrayBufferLike`\> = `serverSalt`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`extractSessionKeys`](DtlsSocket.md#extractsessionkeys)

***

### failAssociationFromEngine13()

> `protected` **failAssociationFromEngine13**(`err`): `boolean`

Dual association fatal teardown: phase → closed, all candidates + 1.2 flight
stopped, RX drops further inject. Invoked from bridge on non-soft 1.3 errors
(committed13 fatal alert, 1.3-only version mismatch, RTO exhaust, …).
HVR soft (DtlsVersionSelected) never reaches here (filterError).
The bridge fires public onError after this returns (a fatal error fires
no onClose).

#### Parameters

##### err

`Error`

#### Returns

`boolean`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`failAssociationFromEngine13`](DtlsSocket.md#failassociationfromengine13)

***

### failLegacy12Association()

> `protected` **failLegacy12Association**(`error`): `boolean`

DTLS 1.2 fatal alert / protocol_version on dual association (incl. committed12).
Same ownership as 1.3 fatal: phase closed, carrier/transport down, Public API off.
Caller fires onError (no onClose) when this returns true.

#### Parameters

##### error

`Error`

#### Returns

`boolean`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`failLegacy12Association`](DtlsSocket.md#faillegacy12association)

***

### failLegacy12HandshakeVerification()

> `protected` **failLegacy12HandshakeVerification**(`error`): `void`

DTLS 1.2 peer authentication failed (ServerKeyExchange / CertificateVerify
signature, Finished, required messages): stop the flight retransmits and
end the handshake with the matching fatal alert. onError receives one
local [DtlsAlertError](DtlsAlertError.md) whose `reason` is the verification error;
connected / onConnect are never reached.

#### Parameters

##### error

`unknown`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`failLegacy12HandshakeVerification`](DtlsSocket.md#faillegacy12handshakeverification)

***

### finishPeerCloseNotify()

> `protected` **finishPeerCloseNotify**(): `Promise`\<`void`\>

Peer close_notify on the DTLS 1.2 path (committed12 / pure dual 1.2),
after the reply was sent or timed out: hard-close the association
(dualPhase closed before onClose, so a close() from an onClose listener
is a no-op), fire onClose once, then close the transport.

#### Returns

`Promise`\<`void`\>

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`finishPeerCloseNotify`](DtlsSocket.md#finishpeerclosenotify)

***

### flushLegacy12EarlyAppData()

> `protected` **flushLegacy12EarlyAppData**(): `void`

After the peer was authenticated and onConnect fired: deliver the held
1.2 application data in arrival order. Each record is delivered only
while its accept-time RX generation is still current (a record from an
older ICE generation is dropped), re-checked per record because an
onData listener may switch the generation.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`flushLegacy12EarlyAppData`](DtlsSocket.md#flushlegacy12earlyappdata)

***

### handleFragmentHandshake()

> **handleFragmentHandshake**(`messages`, `epoch?`): `FragmentedHandshake`[]

Returns the handshake messages that `messages` (received in a record of
`epoch`) complete. Spec: `tests/server.test.ts` › "handleFragmentHandshake
returns a message only once every byte was received"

#### Parameters

##### messages

`FragmentedHandshake`[]

##### epoch?

`number` = `0`

#### Returns

`FragmentedHandshake`[]

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`handleFragmentHandshake`](DtlsSocket.md#handlefragmenthandshake)

***

### handleUdpDatagram()

> `protected` **handleUdpDatagram**(`data`, `addr?`, `meta?`): `void`

Process one UDP datagram on the DTLS 1.2 record path.
Subclasses (dual client) may intercept before calling this.

RX ownership (when pin set): drop non-pin peers before parse/decrypt so
spoofed UDP / carrier inject cannot deliver app data or force terminal
via unauthenticated alerts.

#### Parameters

##### data

`Buffer`

##### addr?

readonly \[`string`, `number`\]

##### meta?

[`DatagramRxMeta`](../interfaces/DatagramRxMeta.md)

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`handleUdpDatagram`](DtlsSocket.md#handleudpdatagram)

***

### hasAssociationPeerAuth()

> `protected` **hasAssociationPeerAuth**(): `boolean`

Peer-auth boundary for DTLS 1.2 association lifecycle (alerts / HS errors).

- UDP pin after cookie / connect (classic return-routability / datagram-address)
- authenticated-single-peer transport (ICE peerAuthenticated / ice-authenticated):
  AEAD-protected records must not be treated as "pre-auth" merely because
  the transport does not expose a 5-tuple (WebRTC IceTransport).

These modes are not interchangeable for TX routing (pin still owns UDP TX),
but either is sufficient for association-lifecycle alert decisions.

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`hasAssociationPeerAuth`](DtlsSocket.md#hasassociationpeerauth)

***

### invalidateLegacy12HandshakeOwnership()

> `protected` **invalidateLegacy12HandshakeOwnership**(): `void`

Invalidate legacy handshake callbacks that no longer own the association.
Used by dual-version selection and renegotiation before replacing the
lower-level state while keeping the public socket alive.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`invalidateLegacy12HandshakeOwnership`](DtlsSocket.md#invalidatelegacy12handshakeownership)

***

### isAuthenticatedLegacy12Record()

> `protected` **isAuthenticatedLegacy12Record**(`epoch`, `contentType`): `boolean`

After keys exist (connected or write epoch advanced), only epoch>0 records
are cryptographically authenticated for lifecycle alerts. Epoch-0 fatal /
close_notify must not tear down a post-handshake association (unauth DoS).

#### Parameters

##### epoch

`number`

##### contentType

`"alert"` \| `"handshake"` \| `"applicationData"`

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`isAuthenticatedLegacy12Record`](DtlsSocket.md#isauthenticatedlegacy12record)

***

### isAuthenticatedSinglePeerTransport()

> `protected` **isAuthenticatedSinglePeerTransport**(): `boolean`

Transport path already authenticates a single peer (ICE / equivalent).
Distinct from TransportContext.pinnedPeer (UDP return-routability).
Driven by [peerIdentityMode](DtlsSocket.md#peeridentitymode) (public Options) when set.

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`isAuthenticatedSinglePeerTransport`](DtlsSocket.md#isauthenticatedsinglepeertransport)

***

### isCurrentRxGeneration()

> `protected` **isCurrentRxGeneration**(`rxGeneration?`): `boolean`

Check the carrier generation at every DTLS 1.2 receive boundary.

DTLS 1.3 performs this check again when its record queue resumes.  The
legacy path has asynchronous Flight handlers instead, so the association
must reject an old datagram both before parsing and after each await.  An
unset provider means this socket is being used by the standalone UDP API,
where no carrier generation exists and the check is intentionally disabled.

#### Parameters

##### rxGeneration?

`number`

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`isCurrentRxGeneration`](DtlsSocket.md#iscurrentrxgeneration)

***

### keyUpdate()

> **keyUpdate**(`requestUpdate?`): `Promise`\<`void`\>

Request KeyUpdate on DTLS 1.3 connections.

#### Parameters

##### requestUpdate?

`boolean` = `false`

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`keyUpdate`](DtlsSocket.md#keyupdate)

***

### legacy12EarlyDataStats()

> `protected` **legacy12EarlyDataStats**(): `EarlyDataBufferStats`

DTLS 1.2 held / dropped pre-authentication application data.

#### Returns

`EarlyDataBufferStats`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`legacy12EarlyDataStats`](DtlsSocket.md#legacy12earlydatastats)

***

### markEndedByLocalClose()

> `protected` **markEndedByLocalClose**(): `void`

A local close() ended the connection: received records are no longer
processed and no handshake flight is (re)sent.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`markEndedByLocalClose`](DtlsSocket.md#markendedbylocalclose)

***

### matchesPinnedPeer()

> `protected` **matchesPinnedPeer**(`addr?`): `boolean`

True when inbound source matches association TX/RX pin, or no pin yet
(pre-cookie server / pre-connect). After pin, unknown or non-pin peer
must not drive handshake / app / alert lifecycle (RX ownership).

Peer-authentication vs address pin are separate:
- UDP 5-tuple pin: require matching source address when present
- authenticated-single-peer transport (ICE / peerAuthenticated): the
  transport path is the identity; addressless RX is accepted even if a
  pin was set for TX convenience (WebRTC does not pass rinfo into DTLS)

#### Parameters

##### addr?

readonly \[`string`, `number`\]

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`matchesPinnedPeer`](DtlsSocket.md#matchespinnedpeer)

***

### notify()

> `protected` **notify**\<`T`\>(`event`, ...`args`): `void`

Run the listeners of an event this socket reports, each isolated
(`Event.executeIsolated`): a listener's exception is logged, so an
application listener can never interrupt the socket's own processing
(ending the connection, closing the transport, the receive loop) nor
skip a listener registered after it.

#### Type Parameters

##### T

`T` *extends* `any`[]

#### Parameters

##### event

[`Event`](Event.md)\<`T`\>

##### args

...`T`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`notify`](DtlsSocket.md#notify)

***

### notifyEngine13Selected()

> `protected` **notifyEngine13Selected**(): `void`

Notify association-level readiness waiters that DTLS 1.3 is active.

A dual-stack client can resume a parked candidate without rebuilding its
event bridge, so that path must share the same selection notification as a
freshly created engine.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`notifyEngine13Selected`](DtlsSocket.md#notifyengine13selected)

***

### onEngine13PeerOrLocalClose()

> `protected` **onEngine13PeerOrLocalClose**(): `void`

Peer close_notify / engine onClose: full association closed (phase, carrier,
transport, public API guards). Called after public onClose so handlers can
still inspect engine13, then hard-closes association ownership.
Does not re-fire onClose (already delivered by bridge; dualPhase already closed).

#### Returns

`void`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`onEngine13PeerOrLocalClose`](DtlsSocket.md#onengine13peerorlocalclose)

***

### ownsLegacy12Handshake()

> `protected` **ownsLegacy12Handshake**(`ownership`, `rxGeneration`, `peer?`): `boolean`

Check ownership before an asynchronous legacy handshake rejection is
allowed to change association state.

The receive path validates these conditions before starting the async
handler, but a later rejection resumes outside that synchronous boundary.
A DTLS 1.2 handler from an old ICE generation, a released dual candidate,
or a changed peer pin must be discarded instead of failing the current
association.

#### Parameters

##### ownership

`number`

##### rxGeneration

`number` \| `undefined`

##### peer?

readonly \[`string`, `number`\]

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`ownsLegacy12Handshake`](DtlsSocket.md#ownslegacy12handshake)

***

### pinSendPeer()

> `protected` **pinSendPeer**(`addr?`, `mode?`): `void`

Normalize and store association TX peer pin on TransportContext.

Why association-owned: UdpTransport.rinfo is overwritten by every inbound
datagram (including spoof). Flight retransmit and application send must not
follow last-rinfo alone (ticket peer-pinning / TX ownership).

#### Parameters

##### addr?

readonly \[`string`, `number`\]

##### mode?

`"replace"` \| `"set-if-empty"` = `"set-if-empty"`

`set-if-empty` keeps the first authenticated pin (server Flight4 /
  connect). `replace` is for dual association re-pin / client connect.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`pinSendPeer`](DtlsSocket.md#pinsendpeer)

***

### pinSendPeerFromTransportRinfo()

> `protected` **pinSendPeerFromTransportRinfo**(`mode?`): `void`

Pin from last transport rinfo when present.
Default mode is `set-if-empty` (keeps an existing authenticated pin).
Pass `replace` when the association deliberately re-pins (e.g. client connect).

#### Parameters

##### mode?

`"replace"` \| `"set-if-empty"` = `"set-if-empty"`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`pinSendPeerFromTransportRinfo`](DtlsSocket.md#pinsendpeerfromtransportrinfo)

***

### prepareAssociationClosedFromEngine()

> `protected` **prepareAssociationClosedFromEngine**(): `void`

Peer/engine onClose: mark dualPhase closed before public onClose so
re-entrant local close() inside handlers is idempotent (no second onClose).

#### Returns

`void`

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`prepareAssociationClosedFromEngine`](DtlsSocket.md#prepareassociationclosedfromengine)

***

### renegotiation()

> **renegotiation**(): `void`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`renegotiation`](DtlsSocket.md#renegotiation)

***

### reportLegacy12Fatal()

> `protected` **reportLegacy12Fatal**(`error`): `void`

Tear down the 1.2 association then fire onError once (no onClose: it is
reserved for close_notify and a local close()).
Used for fatal alerts, handshake failures, probing DOWNGRD / classify error,
and ProtocolVersionError paths. Idempotent: concurrent terminal paths must
not double-fire public events.

#### Parameters

##### error

`Error`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`reportLegacy12Fatal`](DtlsSocket.md#reportlegacy12fatal)

***

### resolveInboundPeer()

> `protected` **resolveInboundPeer**(`addr?`): readonly \[`string`, `number`\] \| `undefined`

Resolve inbound peer for RX ownership: explicit UDP/inject addr first,
else last transport rinfo (may be spoofed — always gate with pin).

#### Parameters

##### addr?

readonly \[`string`, `number`\]

#### Returns

readonly \[`string`, `number`\] \| `undefined`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`resolveInboundPeer`](DtlsSocket.md#resolveinboundpeer)

***

### restorePinnedRinfo()

> `protected` **restorePinnedRinfo**(): `void`

Restore transport.rinfo to pin so spoof sources do not stick for later TX fallbacks.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`restorePinnedRinfo`](DtlsSocket.md#restorepinnedrinfo)

***

### send()

> **send**(`buf`, `addr?`): `Promise`\<`void`\>

send application data

#### Parameters

##### buf

`Buffer`

##### addr?

readonly \[`string`, `number`\]

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`send`](DtlsSocket.md#send)

***

### sendAlert()

> **sendAlert**(`level`, `description`, `options?`): `Promise`\<`void`\>

Send an alert to the peer, protected with the current epoch (plaintext
before ChangeCipherSpec, encrypted after it).

Resolves once the transport has sent the record, or after `timeoutMs`
(default [DtlsSocket.AlertSendTimeoutMs](DtlsSocket.md#alertsendtimeoutms)). It never rejects: a
failed send is only logged. Nothing is sent once close_notify or a fatal
alert has been sent or the transport is closed. Sending close_notify or a
fatal alert also stops the handshake flights (no retransmission). The
record is handed to the transport synchronously, so closing the socket
right after calling this does not drop it.

A fatal alert ends the connection like a fatal error this side detected
itself: `onError` fires synchronously with a local [DtlsAlertError](DtlsAlertError.md),
and the transport is closed once the alert has been sent (the returned
promise resolves after that).

#### Parameters

##### level

[`AlertLevel`](../enumerations/AlertLevel.md)

##### description

[`AlertDesc`](../enumerations/AlertDesc.md)

##### options?

###### timeoutMs?

`number`

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`sendAlert`](DtlsSocket.md#sendalert)

***

### sendPlaintextAlert()

> `protected` **sendPlaintextAlert**(`description`, `dest?`): `Promise`\<`void`\>

Send a fatal DTLSPlaintext alert (used for protocol_version mismatch).

#### Parameters

##### description

`number`

Alert description code.

##### dest?

readonly \[`string`, `number`\]

Explicit peer for this reply. Required pre-cookie so a concurrent
  spoof cannot redirect via mutable transport.rinfo; post-pin falls back to
  TransportContext.pinnedPeer when omitted.

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`sendPlaintextAlert`](DtlsSocket.md#sendplaintextalert)

***

### setupExtensions()

> `protected` **setupExtensions**(): `void`

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`setupExtensions`](DtlsSocket.md#setupextensions)

***

### udpOnMessage()

> `protected` **udpOnMessage**(`data`, `addr?`, `meta?`): `void` \| `Promise`\<`void`\>

Association inbound dispatcher (UDP onData and carrier.inject).

- closed: drop everything (no reconnect, no timer restart)
- non-association peer: drop before version commit (anti-spoof)
- active engine13 (committed13 / pure 1.3 after dual resume): forward to 1.3
- probing + 1.3 SH/HRR from association peer: version commit to 1.3
- probing + epoch-0 illegal_parameter only: suppress (legacy_cookie vs 1.3)
- else: DTLS 1.2 record path (committed12 / dual cookie / pure 1.2)

#### Parameters

##### data

`Buffer`

##### addr?

readonly \[`string`, `number`\]

##### meta?

[`DatagramRxMeta`](../interfaces/DatagramRxMeta.md)

#### Returns

`void` \| `Promise`\<`void`\>

#### Overrides

[`DtlsSocket`](DtlsSocket.md).[`udpOnMessage`](DtlsSocket.md#udponmessage)

***

### unbridgeEngine13()

> `protected` **unbridgeEngine13**(): `void`

Drop bridge subscriptions for a disposed or replaced 1.3 candidate.

#### Returns

`void`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`unbridgeEngine13`](DtlsSocket.md#unbridgeengine13)

***

### verifyRemoteCertificate()

> `protected` **verifyRemoteCertificate**(): `boolean`

Call `options.verifyRemoteCertificate` with the received peer
certificate. When it returns false or throws, the handshake is aborted
with a fatal bad_certificate alert and false is returned.

#### Returns

`boolean`

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`verifyRemoteCertificate`](DtlsSocket.md#verifyremotecertificate)

***

### waitForReady()

> `protected` **waitForReady**(`condition`): `Promise`\<`void`\>

#### Parameters

##### condition

() => `boolean`

#### Returns

`Promise`\<`void`\>

#### Inherited from

[`DtlsSocket`](DtlsSocket.md).[`waitForReady`](DtlsSocket.md#waitforready)
