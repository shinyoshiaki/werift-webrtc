[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / fitsTwoByteExtensionForm

# Function: fitsTwoByteExtensionForm()

> **fitsTwoByteExtensionForm**(`__namedParameters`): `boolean`

Whether an element can be written in the two-byte form (RFC 8285 §4.3):
ID 1-255 and 0-255 octets.

## Parameters

### \_\_namedParameters

[`Extension`](../type-aliases/Extension.md)

## Returns

`boolean`

## See

tests/rtp/sendPath.test.ts "fitsOneByteExtensionForm / fitsTwoByteExtensionForm は RFC 8285 の ID と長さの境界で判定する"
