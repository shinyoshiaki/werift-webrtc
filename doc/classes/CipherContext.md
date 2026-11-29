[**werift**](../README.md)

***

[werift](../globals.md) / CipherContext

# Class: CipherContext

## Constructors

### Constructor

> **new CipherContext**(`sessionType`, `certPem?`, `keyPem?`, `signatureHashAlgorithm?`): `CipherContext`

#### Parameters

##### sessionType

`SessionTypes`

##### certPem?

`string`

##### keyPem?

`string`

##### signatureHashAlgorithm?

[`SignatureHash`](../type-aliases/SignatureHash.md)

#### Returns

`CipherContext`

## Properties

### certPem?

> `optional` **certPem?**: `string`

***

### cipher

> **cipher**: `AEADCipher`

***

### cipherSuite

> **cipherSuite**: [`CipherSuites`](../type-aliases/CipherSuites.md)

***

### keyPem?

> `optional` **keyPem?**: `string`

***

### localCert

> **localCert**: `Buffer`

***

### localKeyPair

> **localKeyPair**: `NamedCurveKeyPair`

***

### localPrivateKey

> **localPrivateKey**: `KeyObject`

***

### localRandom

> **localRandom**: `DtlsRandom`

***

### masterSecret

> **masterSecret**: `Buffer`

***

### namedCurve

> **namedCurve**: [`NamedCurveAlgorithms`](../type-aliases/NamedCurveAlgorithms.md)

***

### remoteCertificate?

> `optional` **remoteCertificate?**: `Buffer`\<`ArrayBufferLike`\>

***

### remoteKeyPair

> **remoteKeyPair**: `Partial`\<`NamedCurveKeyPair`\>

***

### remoteRandom

> **remoteRandom**: `DtlsRandom`

***

### sessionType

> **sessionType**: `SessionTypes`

***

### signatureHashAlgorithm?

> `optional` **signatureHashAlgorithm?**: [`SignatureHash`](../type-aliases/SignatureHash.md)

## Accessors

### signedSignatureHash

#### Get Signature

> **get** **signedSignatureHash**(): [`SignatureHash`](../type-aliases/SignatureHash.md) \| `undefined`

The (hash, signature) pair this side's DTLS 1.2 signatures (ServerKeyExchange,
CertificateVerify) are made with: always SHA-256 with the configured
signature algorithm, whatever hash `signatureHash` names. Negotiation and
the advertised algorithm use this pair so they match what is signed.
Test: tests/e2e/self12_peer_auth_signature.test.ts "a signatureHash naming sha384 signs and advertises sha256 (both roles)"

##### Returns

[`SignatureHash`](../type-aliases/SignatureHash.md) \| `undefined`

## Methods

### decryptPacket()

> **decryptPacket**(`pkt`): `NonSharedBuffer`

#### Parameters

##### pkt

`DtlsPlaintext`

#### Returns

`NonSharedBuffer`

***

### encryptPacket()

> **encryptPacket**(`pkt`): `DtlsPlaintext`

#### Parameters

##### pkt

`DtlsPlaintext`

#### Returns

`DtlsPlaintext`

***

### generateKeySignature()

> **generateKeySignature**(`hashAlgorithm`): `NonSharedBuffer`

#### Parameters

##### hashAlgorithm

`string`

#### Returns

`NonSharedBuffer`

***

### parseX509()

> **parseX509**(`certPem`, `keyPem`, `signatureHash`): `void`

#### Parameters

##### certPem

`string`

##### keyPem

`string`

##### signatureHash

[`SignatureHash`](../type-aliases/SignatureHash.md)

#### Returns

`void`

***

### remoteVerifyData()

> **remoteVerifyData**(`buf`): `Buffer`\<`ArrayBuffer`\>

verify_data the peer must send in its Finished (RFC 5246 §7.4.9): the
PRF with the peer role's label ("server finished" on the client,
"client finished" on the server) over the handshake messages before it.
[verifyData](#verifydata) computes this side's own Finished.

#### Parameters

##### buf

`Buffer`

#### Returns

`Buffer`\<`ArrayBuffer`\>

***

### signatureData()

> **signatureData**(`data`, `hash`): `NonSharedBuffer`

#### Parameters

##### data

`Buffer`

##### hash

`string`

#### Returns

`NonSharedBuffer`

***

### verifyData()

> **verifyData**(`buf`): `Buffer`\<`ArrayBuffer`\>

#### Parameters

##### buf

`Buffer`

#### Returns

`Buffer`\<`ArrayBuffer`\>

***

### createSelfSignedCertificateWithKey()

> `static` **createSelfSignedCertificateWithKey**(`signatureHash`, `namedCurveAlgorithm?`): `Promise`\<\{ `certPem`: `string`; `keyPem`: `string`; `signatureHash`: [`SignatureHash`](../type-aliases/SignatureHash.md); \}\>

#### Parameters

##### signatureHash

[`SignatureHash`](../type-aliases/SignatureHash.md)

##### namedCurveAlgorithm?

[`NamedCurveAlgorithms`](../type-aliases/NamedCurveAlgorithms.md)

kept for compatibility. ECDSA certificates always use P-256 (X25519 cannot sign).

#### Returns

`Promise`\<\{ `certPem`: `string`; `keyPem`: `string`; `signatureHash`: [`SignatureHash`](../type-aliases/SignatureHash.md); \}\>
