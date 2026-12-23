[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / HeaderExtensionLimits

# Variable: HeaderExtensionLimits

> `const` **HeaderExtensionLimits**: `object`

RFC 8285 limits of the two header extension forms: the one-byte form
(§4.2) carries IDs 1-14 (15 is reserved) and 1-16 data octets, the
two-byte form (§4.3) IDs 1-255 and 0-255 data octets. ID 0 is padding in
both.

## Type Declaration

### oneByteMaxId

> `readonly` **oneByteMaxId**: `14` = `14`

### oneByteMaxLength

> `readonly` **oneByteMaxLength**: `16` = `16`

### twoByteMaxId

> `readonly` **twoByteMaxId**: `255` = `255`

### twoByteMaxLength

> `readonly` **twoByteMaxLength**: `255` = `255`
