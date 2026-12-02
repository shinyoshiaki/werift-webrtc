[**werift**](../README.md)

***

[werift](../globals.md) / DtlsTransportConfig

# Interface: DtlsTransportConfig

## Properties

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

### maxEarlyAppDataBytes?

> `optional` **maxEarlyAppDataBytes?**: `number`

PeerConfig.dtls.maxEarlyAppDataBytes (pre-authentication app data).

***

### maxEarlyAppDataRecords?

> `optional` **maxEarlyAppDataRecords?**: `number`

PeerConfig.dtls.maxEarlyAppDataRecords (pre-authentication app data).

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
