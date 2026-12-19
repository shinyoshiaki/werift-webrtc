[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / ConnectivityCheckRtoOptions

# Interface: ConnectivityCheckRtoOptions

Tuning of UDP connectivity check RTOs (`IceOptions.connectivityCheckRto`).
Every field is optional; an unset or invalid value keeps the default.

## Properties

### initialMs?

> `optional` **initialMs?**: `number`

Initial response timeout in milliseconds. When set it replaces the
RFC 8445 §14.3 formula (and the RTT term), then is capped at `maxMs`.
The default is `max(500, 20 × load, 2 × RTT + 200)` capped at `maxMs`.
Values below 500 are allowed for tests and unusual environments; RFC
8445 §14.3 requires at least 500 ms for a normal ICE agent.

***

### maxMs?

> `optional` **maxMs?**: `number`

Upper bound in milliseconds of the doubled response timeout (RFC 8489
Rm equivalent). Defaults to 2000. Also caps the initial timeout.

***

### retransmissions?

> `optional` **retransmissions?**: `number`

Retransmissions after the initial send; defaults to 4.
