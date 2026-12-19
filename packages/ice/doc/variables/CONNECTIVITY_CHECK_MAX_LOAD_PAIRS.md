[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS

# Variable: CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS

> `const` **CONNECTIVITY\_CHECK\_MAX\_LOAD\_PAIRS**: `number`

Largest checklist load (Waiting + In-Progress pairs) whose `Ta × load`
RFC 8445 §14.3 load floor still fits in one Node timer. Every realistic
checklist is far below this number; up to this bound the load floor is
kept exactly (no arbitrary pair cap).
