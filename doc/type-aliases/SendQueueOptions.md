[**werift**](../README.md)

***

[werift](../globals.md) / SendQueueOptions

# Type Alias: SendQueueOptions

> **SendQueueOptions** = `object`

Limits of the paced (GCC) send queue of each sender (werift extension).

## Properties

### maxQueueTimeMs?

> `optional` **maxQueueTimeMs?**: `number`

Average time (ms) packets may wait. Nothing is dropped for its age: when
the pacing rate is too low to keep this, the queue is sent faster, above
the bandwidth estimate. Shorter means less delay and more bursts. Default
2000 for video; audio uses the smaller of this and 200. An invalid value
(NaN, ±Infinity, 0, negative, not a number) counts as omitted.
