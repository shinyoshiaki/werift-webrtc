[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / isTwoByteExtensionProfile

# Function: isTwoByteExtensionProfile()

> **isTwoByteExtensionProfile**(`profile`): `boolean`

Whether `profile` is the RFC 8285 two-byte form: `0x100` followed by the
4-bit "appbits" (§4.3), so 0x1000-0x100F.

## Parameters

### profile

`number`

## Returns

`boolean`

## See

tests/rtp/packet.test.ts "two-byte header の appbits (0x1001) も two-byte として読み書きする"
