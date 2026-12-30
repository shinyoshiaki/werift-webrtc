[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / UdpTransportOptions

# Interface: UdpTransportOptions

## Properties

### bindAddress?

> `optional` **bindAddress?**: `string`

Address the socket is bound to. Takes precedence over
`interfaceAddresses`; without either the socket binds the wildcard
address. An IPv6 link-local address needs its zone (`fe80::1%eth0`).

***

### interfaceAddresses?

> `optional` **interfaceAddresses?**: [`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md)

***

### port?

> `optional` **port?**: `number`

***

### portRange?

> `optional` **portRange?**: \[`number`, `number`\]

***

### recvBufferSize?

> `optional` **recvBufferSize?**: `number`

Requested OS receive buffer size (`SO_RCVBUF`) of the socket, in bytes:
an integer from 1 to 2147483647, anything else rejects `init()` with a
`RangeError`. Unset keeps the OS default.

It is a request, not a guarantee: the OS may clamp or round it (Linux
clamps to `net.core.rmem_max` and reports twice the value), and when the
OS refuses it the socket keeps its current size and stays usable.

***

### sendBufferSize?

> `optional` **sendBufferSize?**: `number`

Requested OS send buffer size (`SO_SNDBUF`) of the socket, in bytes. Same
rules as `recvBufferSize` (on Linux the limit is `net.core.wmem_max`).
