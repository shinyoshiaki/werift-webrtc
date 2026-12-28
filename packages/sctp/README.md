# werift-sctp

SCTP Implementation for TypeScript  
based on aiortc/sctp

# Example

```typescript
import { createSocket } from "dgram";
import { SCTP, WEBRTC_PPID, createUdpTransport } from "werift-sctp";

const port = 5555;

const socket = createSocket("udp4");
socket.bind(port);

const server = SCTP.server(createUdpTransport(socket));
server.onReceive.subscribe((streamId, ppId, data) => {
  console.log(data.toString());
  server.send(0, WEBRTC_PPID.STRING, Buffer.from("pong"));
});

const client = SCTP.client(
  createUdpTransport(createSocket("udp4"), {
    port,
    address: "127.0.0.1",
  }),
  5000,
  { mtu: 1052 },
);
client.onReceive.subscribe((streamId, ppId, data) => {
  console.log(data.toString());
});

await Promise.all([client.start(5000), server.start(5000)]);
await Promise.all([
  client.stateChanged.connected.asPromise(),
  server.stateChanged.connected.asPromise(),
]);

client.send(0, WEBRTC_PPID.STRING, Buffer.from("ping"));
```

`SCTP.stop()` stops the SCTP association only. It does not close the underlying transport automatically, so close your UDP socket (or transport) explicitly when your application is done with it.
`onReceive` is an `Event<[streamId, ppId, data]>`; use `subscribe`, `once`, or `asPromise` (not assignment).

The optional `mtu` is the maximum outbound SCTP packet size, including SCTP and DATA chunk headers and padding. It defaults to 1191 bytes, which yields a maximum DATA payload of 1160 bytes per fragment.

# Structure

- `src/sctp.ts` has `SctpAssociation`, the whole protocol without I/O: packets, sends and the time go in; packets, events and the next timeout come out. It has the `// werift:sans-io` marker, and the native library (`native/`) runs the same code. It is internal; use `SCTP`.
  This file has the inputs and outputs, the receive loop, the handshake and the T1 / T2 / heartbeat timers. The rest is in `src/association/`, one file per state it works on. References go one way: each part knows only the ones listed above it.
  - `wire.ts`: TSNs, header fields, DATA flags and sizes. `output.ts`: the events and errors a host gets. `handshake.ts`: the state cookie and the extensions of INIT / INIT ACK.
  - `context.ts`: the state all parts share, the clocks, the events and packets that wait for the host. `congestion.ts`: the congestion window, RTT and RTO.
  - `receiver.ts`: received TSNs, SACKs and delivery (`inboundStream.ts`: reassembly of one stream).
  - `outboundData.ts`: the send queue, the outstanding DATA and message lifetimes (`sendWaiters.ts`: the results of `send()`).
  - `sender.ts`: SACK processing, retransmission, FORWARD-TSN and which DATA is sent next.
  - `streamReset.ts`: RE-CONFIG.
  - `transmission.ts`: what goes into the next packet.
- `src/socket.ts` has `SCTP`, the public class: the `Transport`, the timers, the event subscribers and the Promises around one `SctpAssociation`. No protocol decision belongs here.

# reference

-
- RFC4960
- RFC6083
- RFC6525
- RFC8261
- aiortc https://github.com/aiortc/aiortc
- pion/sctp https://github.com/pion/sctp
