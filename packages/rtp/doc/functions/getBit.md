[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / getBit

# Function: getBit()

> **getBit**(`bits`, `startIndex`, `length?`): `number`

`length` bits of the octet `bits` from `startIndex` (0 is the most
significant bit), cut at the end of the octet.

Throws unless `bits` is an octet: parsers read past the end of a truncated
payload as `undefined` and rely on the exception.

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

RangeError
