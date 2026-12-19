[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / connectivityCheckReplayCacheTtlMs

# Function: connectivityCheckReplayCacheTtlMs()

> **connectivityCheckReplayCacheTtlMs**(): `number`

Fixed TTL (ms) of the SPED Binding Response replay cache, independent of
the receiving agent's own RTO config: the longest schedule any valid peer
configuration can produce (9 sends × the 2,147,483,640 ms timer safety
bound) plus a margin for network delay and different peer schedules. It is
derived from the policy bounds only, so a receiver with a short schedule
still keeps the exact response bytes for a peer that retransmits on the
default or a heavily loaded schedule.

## Returns

`number`
