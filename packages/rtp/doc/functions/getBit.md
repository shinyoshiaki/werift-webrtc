[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / getBit

# Function: getBit()

> **getBit**(`bits`, `startIndex`, `length?`): `number`

Reads `length` bits of the octet `bits` from `startIndex` (0 is the most
significant bit), cut at the end of the octet. Parsers rely on an exception
when a truncated payload supplies `undefined` or a start index is outside
the byte.

## Parameters

### bits

`number`

### startIndex

`number`

### length?

`number` = `1`

## Returns

`number`

## Throws

`bits` is not an octet or `startIndex` is outside it
