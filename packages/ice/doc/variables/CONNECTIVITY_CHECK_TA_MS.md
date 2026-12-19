[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_TA\_MS

# Variable: CONNECTIVITY\_CHECK\_TA\_MS

> `const` **CONNECTIVITY\_CHECK\_TA\_MS**: `20` = `20`

Pacing interval (Ta) werift actually uses for connectivity checks: the
scheduling loop sends at most one check per 20 ms (`ice.ts` and
`failover.ts`). RFC 8445 §14.2 defaults Ta to 50 ms, but its §14.3 RTO
formula uses the agent's own Ta.
