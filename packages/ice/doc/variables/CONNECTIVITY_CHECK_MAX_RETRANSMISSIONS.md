[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_MAX\_RETRANSMISSIONS

# Variable: CONNECTIVITY\_CHECK\_MAX\_RETRANSMISSIONS

> `const` **CONNECTIVITY\_CHECK\_MAX\_RETRANSMISSIONS**: `8` = `8`

Practical upper bound of configured retransmissions. Values outside the
integer range 0..8 keep the default of 4, so the lifetime loops stay
bounded and constant-time even for Number.MAX_SAFE_INTEGER / 2^53 inputs.
