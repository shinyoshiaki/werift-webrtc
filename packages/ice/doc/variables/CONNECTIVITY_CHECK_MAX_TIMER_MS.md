[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS

# Variable: CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS

> `const` **CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS**: `10000` = `10_000`

Practical upper bound of the RTO timer values (initial / max RTO) in ms.
Larger finite values are clamped to this; the RFC load floor saturates at
this value too (load >= 500 pairs, since 500 × 20 ms = 10 s).
