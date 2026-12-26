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
- `src/socket.ts` has `SCTP`, the public class: the `Transport`, the timers, the event subscribers and the Promises around one `SctpAssociation`. No protocol decision belongs here.

# reference

-
- RFC4960
- RFC6083
- RFC6525
- RFC8261
- aiortc https://github.com/aiortc/aiortc
- pion/sctp https://github.com/pion/sctp
