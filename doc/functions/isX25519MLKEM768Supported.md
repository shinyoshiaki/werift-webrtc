[**werift**](../README.md)

***

[werift](../globals.md) / isX25519MLKEM768Supported

# Function: isX25519MLKEM768Supported()

> **isX25519MLKEM768Supported**(): `boolean`

True when this runtime can run the X25519MLKEM768 hybrid key exchange
(`node:crypto` has `encapsulate` / `decapsulate` and can generate an
ML-KEM-768 key pair). False on Node.js 22 and on Node.js linked to
OpenSSL < 3.5. Evaluated on every call (no process-wide cache).

## Returns

`boolean`

## See

tests/cipher/tls13/keyExchange.test.ts "isX25519MLKEM768Supported reports the ML-KEM-768 runtime support"
