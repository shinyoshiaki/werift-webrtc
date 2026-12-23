[**werift**](../README.md)

***

[werift](../globals.md) / DtlsTransportConfig

# Interface: DtlsTransportConfig

## Properties

### cipherSuites?

> `optional` **cipherSuites?**: readonly [`CipherSuites`](../type-aliases/CipherSuites.md)[]

PeerConfig.dtls.cipherSuites (DTLS 1.2 cipher suites in preference order).

***

### debug?

> `optional` **debug?**: `Partial`\<\{ `disableRecvRetransmit`: `boolean`; `disableSendNack`: `boolean`; `inboundPacketLoss`: `number`; `outboundPacketLoss`: `number`; `receiverReportDelay`: `number`; \}\>

***

### handshakeValidation?

> `optional` **handshakeValidation?**: [`HandshakeValidation`](../enumerations/HandshakeValidation.md)

PeerConfig.dtlsHandshakeValidation (DTLS 1.2 handshake validation).

***

### helloRetryRequest?

> `optional` **helloRetryRequest?**: `boolean`

***

### hybridKeyShares?

> `optional` **hybridKeyShares?**: [`DtlsHybridKeyShares`](../type-aliases/DtlsHybridKeyShares.md)

PeerConfig.dtls.hybridKeyShares (first-ClientHello shares of "hybrid-preferred"). Default `"auto"`.

***

### keyExchange?

> `optional` **keyExchange?**: [`DtlsKeyExchange`](../type-aliases/DtlsKeyExchange.md)

PeerConfig.dtls.keyExchange (DTLS 1.3 key_share groups). Default `"classic"`.

***

### maxEarlyAppDataBytes?

> `optional` **maxEarlyAppDataBytes?**: `number`

PeerConfig.dtls.maxEarlyAppDataBytes (pre-authentication app data).

***

### maxEarlyAppDataRecords?

> `optional` **maxEarlyAppDataRecords?**: `number`

PeerConfig.dtls.maxEarlyAppDataRecords (pre-authentication app data).

***

### peerAuthentication?

> `optional` **peerAuthentication?**: [`DtlsPeerAuthentication`](../type-aliases/DtlsPeerAuthentication.md)

**`Experimental`**

PeerConfig.dtls.peerAuthentication. Default `"classic"`.

***

### protocolVersions?

> `optional` **protocolVersions?**: readonly [`DtlsVersion`](../enumerations/DtlsVersion.md)[]

***

### warp?

> `optional` **warp?**: `object`

#### allowEarlyServerData?

> `optional` **allowEarlyServerData?**: `boolean`

#### earlyMediaPolicy?

> `optional` **earlyMediaPolicy?**: `"buffer"` \| `"drop"`

#### sendBeforeNomination?

> `optional` **sendBeforeNomination?**: `boolean`
