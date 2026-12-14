# pion/dtls DTLS 1.2 interop harness

werift's dual-stack client (`protocolVersions: [V1_3, V1_2]`) on raw UDP
(`peerIdentityMode: "datagram-address"`) against pion/dtls DTLS 1.2 servers,
which accept a cookie ClientHello only with `message_seq` 1 (RFC 6347 §4.2.2).

| Item    | Value                                                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Servers | `server/cmd/v3` (pion/dtls v3.1.16), `server/cmd/v2` (pion/dtls v2.2.12): echo servers on `127.0.0.1`, one association each, `ExtendedMasterSecret: Require` |
| Pins    | `server/go.mod` / `server/go.sum`                                                                                                                            |
| Test    | `interop.test.ts`                                                                                                                                            |

## Run

```bash
npm run test:pion:docker      # builds the Go servers and runs the test in Docker (host: Docker only)
WERIFT_PION_DTLS_BIN_DIR=/path/to/bin npm run test:pion   # with pion-dtls-echo-v3 / -v2 built elsewhere
```

Without the binaries `npm test` skips the suite; `WERIFT_REQUIRE_PION_DTLS=1`
(set by `test:pion`) makes it fail instead.

## What pion/dtls does with the dual-stack cookie ClientHello

From the sources of the pinned versions and the test runs:
- The first HelloVerifyRequest has `message_seq` 0, the cookie the server drew
  once per association (`flight0Generate`), and a record number from the
  server's own epoch-0 counter (0, 1, 2, …), not an echo of the ClientHello's.
- **v3.1.16**: a cookie ClientHello with `message_seq` 0 is dropped (the
  handshake cache keeps one message per `message_seq`, and it is not a
  byte-identical copy of the first ClientHello, so no HelloVerifyRequest is
  resent). Each byte-identical retransmission of the first ClientHello (CH-A)
  gets the same HelloVerifyRequest again, with the next record number.
- **v2.2.12**: a cookie ClientHello with `message_seq` 0 falls back to
  `flight0Parse` and is answered with the same HelloVerifyRequest (same
  cookie, `message_seq` 0, next record number), as is every CH-A copy.
- Both handshake once a cookie ClientHello with `message_seq` 1 arrives.

werift therefore promotes its cookie ClientHello to `message_seq` 1 on a
HelloVerifyRequest whose record number is none of its ClientHello records,
after the promotion wait (see `DualCookieMessageSeqPromotion` in
`src/flight/client/dualCookieMessageSeq.ts`).
