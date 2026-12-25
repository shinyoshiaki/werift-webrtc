[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / getBit

# Function: getBit()

> **getBit**(`bits`, `startIndex`, `length?`): `number`

Reads `length` bits of a byte from `startIndex`, counted from the most
significant bit.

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

`bits` is not a byte, as when it was read past the end,
or `startIndex` is not in it
