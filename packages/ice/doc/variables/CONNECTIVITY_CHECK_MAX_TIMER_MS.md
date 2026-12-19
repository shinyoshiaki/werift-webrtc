[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS

# Variable: CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS

> `const` **CONNECTIVITY\_CHECK\_MAX\_TIMER\_MS**: `10000` = `10_000`

Practical upper bound of configured RTO timer values (`initialMs` /
`maxMs`) and the RTT term in ms. Larger finite values are clamped to this.
The RFC 8445 §14.3 load floor is handled separately below and is not
reduced by this configured timer bound.
