[**werift**](../README.md)

***

[werift](../globals.md) / TurnClientOptions

# Interface: TurnClientOptions

## Properties

### connectTimeoutMs?

> `optional` **connectTimeoutMs?**: `number`

Maximum time to wait for TCP/TLS connection establishment, in milliseconds.

***

### interfaceAddresses?

> `optional` **interfaceAddresses?**: [`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md)

***

### lifetime?

> `optional` **lifetime?**: `number`

***

### portRange?

> `optional` **portRange?**: \[`number`, `number`\]

***

### signal?

> `optional` **signal?**: `AbortSignal`

Aborting it while the TCP/TLS connection is established or the
allocation runs closes the client (its socket and transactions) and
rejects with `TransactionCancelled`, without waiting for
`connectTimeoutMs`.

***

### ssl?

> `optional` **ssl?**: `boolean`

***

### tlsOptions?

> `optional` **tlsOptions?**: [`TlsConnectionOptions`](../type-aliases/TlsConnectionOptions.md)

***

### transport?

> `optional` **transport?**: `"tcp"` \| `"tls"` \| `"udp"`

***

### udpFamily?

> `optional` **udpFamily?**: `4` \| `6`

Preferred IP family of the UDP socket, applied only when the server
address is a hostname. Ignored for an IP literal server address, whose
own family always selects the socket. Defaults to 4.

***

### udpRecvBufferSize?

> `optional` **udpRecvBufferSize?**: `number`

Requested OS receive buffer size (`SO_RCVBUF`) of the UDP socket, in
bytes (an integer from 1 to 2147483647, else a `RangeError`). Applied only
with `transport: "udp"`. Unset keeps the OS default; the OS may clamp or
refuse the value (see `UdpTransportOptions.recvBufferSize`).

***

### udpSendBufferSize?

> `optional` **udpSendBufferSize?**: `number`

As `udpRecvBufferSize`, for the send buffer (`SO_SNDBUF`).
