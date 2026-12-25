[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / ConnectivityCheckTimingOptions

# Interface: ConnectivityCheckTimingOptions

Timing of UDP connectivity checks (`IceOptions.connectivityCheckTiming`).
Every field is optional; an unset or invalid value (not a positive finite
number) keeps the default, and values above 60_000 are clamped to it.

## Properties

### intervalMs?

> `optional` **intervalMs?**: `number`

Milliseconds between two checks of one pair. Defaults to 200. The
interval is never shorter than 20 ms × the pairs still being checked, so
a checklist repeats about one check per 20 ms, however many pairs it has.

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Milliseconds a pair is checked without an answer before it fails.
Defaults to 7500. An answer to any of the checks sent in that time is
accepted, so it is also the largest RTT a pair can have.
