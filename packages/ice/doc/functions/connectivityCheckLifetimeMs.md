[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / connectivityCheckLifetimeMs

# Function: connectivityCheckLifetimeMs()

> **connectivityCheckLifetimeMs**(`options`): `number`

Total wait (ms) of a transaction: the sum of the initial wait and every
retransmission wait. Inputs are bounded to the policy limits (including
the maximum supported load RTO), so the loop runs at most 9 times
regardless of the values passed.

## Parameters

### options

`Pick`\<[`ConnectivityCheckTransactionOptions`](../interfaces/ConnectivityCheckTransactionOptions.md), `"retransmissions"` \| `"responseTimeout"` \| `"maxResponseTimeout"`\>

## Returns

`number`
