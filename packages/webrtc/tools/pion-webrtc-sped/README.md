# pion-webrtc-sped

A Pion PeerConnection with SPED on (pion/webrtc#3362, not released yet),
driven over JSON lines on stdin / stdout. werift's opt-in interop test
`tests/integrate/sped-pion-webrtc.test.ts` uses it to connect werift
`sped: true` to Pion SPED in both offer directions. The protocol is described
at the top of `main.go`.

Environment variables of the harness (read at start):

| Variable | Effect |
| --- | --- |
| `PION_SPED=0` | SPED off (Pion's DTLS server then sends a cookie HelloRetryRequest / HelloVerifyRequest) |
| `PION_DTLS_MAX_VERSION=1.2` | caps DTLS at 1.2 |
| `PION_CURVES=x25519` | X25519 only (default: pion/dtls v4's list, X25519MLKEM768 first) |

The same test file also runs a key exchange matrix against pion/dtls v4
(DTLS 1.3 with X25519MLKEM768): werift `keyExchange` (classic /
`hybrid-preferred` / `hybrid-required`) × SPED on / off × werift DTLS client /
server, a X25519-only Pion, and a DTLS 1.2-only Pion against a werift
`[1.3, 1.2]` dual-stack peer.

## Build

```sh
# from packages/webrtc/tools/pion-webrtc-sped (needs Docker; no local Go)
./build.sh                 # → ./pion-webrtc-sped
./build.sh /tmp/pion-webrtc-sped
```

`build.sh` clones `fippo/pion-webrtc` at the pinned commit of the
pion/webrtc#3362 branch (override with `PION_WEBRTC_SPED_SHA`), replaces
`github.com/pion/webrtc/v5` with it and builds in a `golang:1.24` container.

## Run the test

```sh
cd ../..   # packages/webrtc
WERIFT_PION_WEBRTC_SPED="$(pwd)/tools/pion-webrtc-sped/pion-webrtc-sped" npm run test:pion-webrtc-sped
```

Default `npm test` skips the test; `npm run test:pion-webrtc-sped` fails when
`WERIFT_PION_WEBRTC_SPED` is not set.
