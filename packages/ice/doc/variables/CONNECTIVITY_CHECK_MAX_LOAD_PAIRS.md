[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS

# Variable: CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS

> `const` **CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS**: `4096` = `4096`

Maximum checklist load (Waiting + In-Progress pairs) supported by the RTO
formula. Practical werift checklists stay well below this; inputs above
this supported maximum are clamped to it so extreme / Infinity numeric
input stays finite. Up to this bound the RFC load floor is kept exactly.
