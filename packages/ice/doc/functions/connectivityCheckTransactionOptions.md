[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / connectivityCheckTransactionOptions

# Function: connectivityCheckTransactionOptions()

> **connectivityCheckTransactionOptions**(`__namedParameters`): [`ConnectivityCheckTransactionOptions`](../interfaces/ConnectivityCheckTransactionOptions.md)

Pure policy of the response timeout and retransmissions of a connectivity
check, shared by the live checklist and the provisional checklist (RFC 8445
§14.3). TCP sends once with the TCP response timeout; UDP starts at
`MAX(500ms, Ta × load, min(maxMs, 2 × RTT + 200ms))` (the load floor is not
reduced by maxMs and is kept exactly up to the Node timer safety bound),
and doubles the wait up to the effective max for each configured
retransmission. All inputs are bounded and every loop over retransmissions
is at most 8 iterations. Above MAX_LOAD_PAIRS (an unreachable pair count
for any real process) or for Infinity, the load term saturates at the
timer safety maximum so extreme numeric input stays finite.

## Parameters

### \_\_namedParameters

[`ConnectivityCheckPolicyInput`](../interfaces/ConnectivityCheckPolicyInput.md)

## Returns

[`ConnectivityCheckTransactionOptions`](../interfaces/ConnectivityCheckTransactionOptions.md)
