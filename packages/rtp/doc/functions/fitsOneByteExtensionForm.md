[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / fitsOneByteExtensionForm

# Function: fitsOneByteExtensionForm()

> **fitsOneByteExtensionForm**(`__namedParameters`): `boolean`

Whether an element can be written in the one-byte form (RFC 8285 §4.2):
ID 1-14 and 1-16 octets.

## Parameters

### \_\_namedParameters

[`Extension`](../type-aliases/Extension.md)

## Returns

`boolean`

## See

tests/rtp/sendPath.test.ts "fitsOneByteExtensionForm / fitsTwoByteExtensionForm は RFC 8285 の ID と長さの境界で判定する"
