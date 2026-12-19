[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / ConnectivityCheckPolicyInput

# Interface: ConnectivityCheckPolicyInput

Inputs of [connectivityCheckTransactionOptions](../functions/connectivityCheckTransactionOptions.md).

## Properties

### config?

> `optional` **config?**: [`ConnectivityCheckRtoOptions`](ConnectivityCheckRtoOptions.md)

`IceOptions.connectivityCheckRto`.

***

### load

> **load**: `number`

Number of pairs of the checklist in Waiting or In-Progress.

***

### pairRtt?

> `optional` **pairRtt?**: `number`

Pair RTT in seconds (`CandidatePair.rtt`), when a previous check measured it.

***

### transport

> **transport**: `string`

Candidate transport, e.g. `"udp"` or `"tcp"` (case-insensitive).
