[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / MappedHeaderExtensions

# Type Alias: MappedHeaderExtensions

> **MappedHeaderExtensions** = `object`

Result of [mapForwardedHeaderExtensions](../functions/mapForwardedHeaderExtensions.md).

## Properties

### extensions

> **extensions**: [`Extension`](Extension.md)[]

***

### idCollision

> **idCollision**: `number`

Unnegotiated elements dropped because their ID names another URI there.

***

### notNegotiated

> **notNegotiated**: `number`

Elements dropped because the outgoing side did not negotiate them.
