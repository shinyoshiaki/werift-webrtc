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
The default is `max(500, 20 × load, 2 × RTT + 200)`; the load term is a
lower bound not reduced by `maxMs` and kept exactly for every real
checklist load up to the Node timer safety bound (107,374,182 pairs;
2,147,483,640 ms), while the RTT term is capped at `maxMs`. Finite
values are clamped to 10_000 ms; values below 500 are allowed for tests
and unusual environments.

***

### maxMs?

> `optional` **maxMs?**: `number`

Upper bound in milliseconds of the doubled response timeout (RFC 8489
Rm equivalent). Defaults to 2000. Caps the RTT term and an explicit
`initialMs`; the effective RTO cap is raised to the initial value when
the RFC load floor requires a larger initial RTO. Finite values are
clamped to 10_000 ms.

***

### retransmissions?

> `optional` **retransmissions?**: `number`

Retransmissions after the initial send; integer 0..8, defaults to 4.
Out-of-range or non-integer values keep the default.
