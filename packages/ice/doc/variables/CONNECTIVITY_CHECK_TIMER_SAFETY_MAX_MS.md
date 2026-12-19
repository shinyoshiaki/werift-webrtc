[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_TIMER\_SAFETY\_MAX\_MS

# Variable: CONNECTIVITY\_CHECK\_TIMER\_SAFETY\_MAX\_MS

> `const` **CONNECTIVITY\_CHECK\_TIMER\_SAFETY\_MAX\_MS**: `number`

Node.js maximum delay of one setTimeout (2^31 - 1 ms, about 24.8 days).
A larger timer value would overflow and fire after 1 ms, so computed RTO
values are bounded by this numeric safety limit rather than by a checklist
pair-count cap.
