# BoringSSL DTLS 1.3 interop harness

P0 interop peer for Epic 1 (RFC 9147 DTLS 1.3).

The stock `bssl s_server` / `s_client` tools are TCP TLS only. Interop uses a
small native helper `dtls13_echo` linked against the **pinned BoringSSL**
libraries (`DTLS_method` + `DTLS1_3_VERSION`).

## Revision pin

| Item          | Value                                                                      |
| ------------- | -------------------------------------------------------------------------- |
| Repository    | https://boringssl.googlesource.com/boringssl                               |
| Git revision  | `a204be272595867e7069221050f19697a0cf66ad` (pin; do not use floating HEAD) |
| Helper source | `packages/dtls/tools/boringssl-dtls13/native/dtls13_echo.c` (canonical)    |
| Helper binary | `tests/e2e/boringssl/dtls13_echo` (built from the tools source)            |
| Pin file      | `packages/dtls/tools/boringssl-dtls13/BORINGSSL_REVISION`                  |
| Optional tool | `bssl` (not required for DTLS interop)                                     |

Environment overrides:

```bash
export WERIFT_BORINGSSL_INCLUDE=/path/to/boringssl/include   # default /usr/local/include
export WERIFT_BORINGSSL_LIB=/path/to/boringssl/build         # libssl.a / libcrypto.a
export WERIFT_BORINGSSL_DTLS_ECHO=/path/to/dtls13_echo
export WERIFT_BORINGSSL_BSSL=/path/to/bssl                   # optional
```

## Docker (recommended when host git is wrapped)

Clone, pin checkout, `dtls13_echo` build, and interop tests all run **inside**
the image with stock git. The host git wrapper is not used.

From `packages/dtls`:

```bash
npm run test:boringssl:docker
```

Or from the repository root:

```bash
docker build -f packages/dtls/tests/e2e/boringssl/Dockerfile -t werift-dtls-boringssl-e2e .
docker run --rm werift-dtls-boringssl-e2e
```

Do not bind-mount `/workspace` into this container for the clone step. The
Dockerfile copies sources and clones BoringSSL under `/opt/boringssl`.

## Reproducible pin build (recommended / CI)

From `packages/dtls/tests/e2e/boringssl`:

```bash
# Clones packages/dtls/third_party/boringssl @ BORINGSSL_REVISION,
# builds libssl/libcrypto, builds dtls13_echo, writes .built-revision
./fetch-and-build-boringssl.sh
```

This is the path used by GitHub Actions job `dtls13-boringssl`. It does **not**
depend on preinstalled `/usr/local` libraries. On hosts where `git clone` of
BoringSSL is blocked, use the Docker path above instead.

## Manual BoringSSL build (optional)

```bash
git clone https://github.com/google/boringssl.git
cd boringssl
git checkout "$(cat packages/dtls/tools/boringssl-dtls13/BORINGSSL_REVISION)"
mkdir -p build && cd build
cmake -GNinja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF ..
ninja ssl crypto bssl
export WERIFT_BORINGSSL_INCLUDE=.../boringssl/include
export WERIFT_BORINGSSL_LIB=.../boringssl/build  # dir with libssl.a + libcrypto.a
./build-bssl-echo.sh
```

## Run interop tests

From `packages/dtls`:

```bash
# Local without harness: tests skip with a clear reason
npm test -- ./tests/e2e/boringssl

# With harness built from pin
./tests/e2e/boringssl/fetch-and-build-boringssl.sh
npm test -- ./tests/e2e/boringssl
```

**CI policy:** job `dtls13-boringssl` always runs `fetch-and-build-boringssl.sh`
and fails if pin mismatch or harness missing (`WERIFT_REQUIRE_BORINGSSL=1`).
The main `build` job does **not** require the harness (`CI=true` alone does not
fail). Local developer runs skip when the harness binary is absent.

## Harness options

`dtls13_echo` takes options before the role. Each option except the last two
can also come from the environment; the flag wins.

| Option                | Env                        | Default           | Meaning                                                                                                                               |
| --------------------- | -------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--groups <list>`     | `DTLS13_ECHO_GROUPS`       | `X25519`          | `SSL_CTX_set1_groups_list`, colon separated (`X25519MLKEM768:X25519`)                                                                 |
| `--expect-group <g>`  | `DTLS13_ECHO_EXPECT_GROUP` | `X25519`          | group `SSL_get_group_id` must return: name, number (`0x11ec`, `4588`) or `any`; exit 1 on mismatch                                    |
| `--key-shares <list>` |                            | BoringSSL default | client only: `SSL_set1_client_key_shares` (initial key_share groups)                                                                  |
| `--server-preference` |                            | off               | server only: `SSL_OP_CIPHER_SERVER_PREFERENCE` (the server picks the group by its own order, HRR when the client has no share for it) |
| `--ml-dsa-44`         |                            | off               | require a peer certificate and accept only `mldsa44` (0x0904) in CertificateVerify; the chain is not verified                         |

```bash
dtls13_echo --groups X25519MLKEM768:X25519 --expect-group X25519MLKEM768 server 4433 cert.pem key.pem
dtls13_echo --groups X25519MLKEM768:X25519 --key-shares X25519 --expect-group any client 127.0.0.1 4433 cert.pem key.pem
```

The harness runs its socket non-blocking and drives BoringSSL's DTLS timer
(`DTLSv1_get_timeout` / `DTLSv1_handle_timeout`) while it waits, so BoringSSL
retransmits lost flights and sends its pending ACKs the way Chromium's event
loop does. Without it a lost datagram would stall BoringSSL's side.

After the handshake the harness prints the negotiated values to stderr; the
tests parse this line (`parseBsslNegotiated` in `helpers.ts`):

```text
bssl-echo: negotiated cipher=TLS_AES_128_GCM_SHA256 group=X25519MLKEM768 group_id=0x11ec hrr=0 peer_sigalg=0x0804
```

## Scenarios

1. **werift client × BoringSSL server** — certificate full handshake,
   `TLS_AES_128_GCM_SHA256`, X25519, bidirectional application data.
2. **BoringSSL client × werift server** — same expectations.
3. **X25519MLKEM768 (hybrid) interop** — see the next section.
4. **Hybrid handshake under loss, duplication and a small mtu** — both
   directions, hybrid preferred on both sides, with a wire impairment on
   werift's UDP socket (`WireImpairment` in `helpers.ts`): every third werift
   handshake datagram lost, every third BoringSSL handshake datagram lost,
   every BoringSSL handshake datagram duplicated, and werift `mtu: 300` with
   every third werift datagram lost. These exercise werift's renumbered
   retransmissions and ACKs, its reassembly of BoringSSL's ACK-driven partial
   retransmissions, and re-ACKs of duplicates against Chromium's DTLS stack.
   The werift client resends its application data until the echo arrives
   (DTLS does not retransmit application data).
5. **Dual-stack client and a forged HelloVerifyRequest** — a werift
   `[1.3, 1.2]` client gets a forged HelloVerifyRequest before BoringSSL's
   ServerHello (`WireImpairment.inboundFirst` / `holdInboundMs`) and answers it
   on the DTLS 1.2 cookie path while BoringSSL continues DTLS 1.3. The cookie
   ClientHello has `message_seq` 1 on every path (RFC 6347 §4.2.2, needed by
   pion/dtls), so BoringSSL aborts with `EXCESS_HANDSHAKE_DATA`. The test pins
   this known raw-UDP risk (the HelloVerifyRequest is unauthenticated; see
   "Dual-stack cookie ClientHello `message_seq`" in `packages/dtls/README.md`).

6. **ML-DSA-44 certificates (experimental)** — mutual authentication with
   `mldsa44` (0x0904) in both roles, with a self-signed (RFC 9881) and an
   unsigned (RFC 9925) certificate on both sides, and that neither side
   accepts an RSA certificate instead. BoringSSL's default verification list
   does not contain ML-DSA, so the harness enables it (`--ml-dsa-44`).
   External PSKs are not interoperable: BoringSSL implements only the RFC 9258
   importer (`SSL_CREDENTIAL_new_pre_shared_key`), werift's experiment a plain
   RFC 8446 external PSK as the SDP HPKE draft describes it. See
   `docs/security/post-quantum-peer-authentication.md`.

Every scenario checks the group from both sides: `SSL_get_group_id` (harness
line) and werift's `negotiatedGroup` getter. Failures must surface alerts /
flight logs (no catch-and-ignore).

## X25519MLKEM768 hybrid key exchange

### Pin support

The pinned revision `a204be27…` (committed 2026-08-06) defines
`SSL_GROUP_X25519_MLKEM768 = 0x11ec` (`include/openssl/ssl.h`) and implements it
in `ssl/ssl_key_share.cc` (`X25519MLKEM768KeyShare`, group name
`X25519MLKEM768`). Post-quantum groups are only refused below TLS 1.3
(`is_post_quantum_group` checks in `ssl/extensions.cc` use the normalized
protocol version), so DTLS 1.3 negotiates them the same way TLS 1.3 does.
Verified by running the harness against itself and against werift (results
below). **No pin bump is needed.**

### Procedure

The hybrid tests run in the same file and job as the classic ones. They need
ML-KEM-768 in `node:crypto` (Node.js 24.7+ with OpenSSL 3.5+;
`isX25519MLKEM768Supported()`); with `WERIFT_REQUIRE_BORINGSSL=1` a runtime
without it fails the gate test instead of skipping. The Docker image therefore
runs the tests on `node:24-bookworm`.

```bash
cd packages/dtls
npm run test:boringssl          # needs tests/e2e/boringssl/dtls13_echo (pin build)
npm run test:boringssl:docker   # clone + build + test inside Docker
```

### Scenarios and results

werift `namedGroups`: hybrid preferred = `[0x11ec, 29, 23]`, hybrid required =
`[0x11ec]`, classic first = `[29, 0x11ec]`.

| #   | werift                                                      | BoringSSL (`dtls13_echo`)                                        | Expected                                                                            | Result |
| --- | ----------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------ |
| 1   | client, hybrid preferred (share X25519 only)                | server `--groups X25519MLKEM768:X25519`                          | HRR to 0x11ec (`hrr=1`)                                                             | pass   |
| 1b  | client, hybrid preferred, `keyShareGroups` [0x11ec, X25519] | server `--groups X25519MLKEM768:X25519`                          | 0x11ec, no HRR                                                                      | pass   |
| 2   | server, hybrid preferred                                    | client `--groups X25519MLKEM768:X25519` (shares 0x11ec + X25519) | 0x11ec, no HRR                                                                      | pass   |
| 3   | client, hybrid required (share 0x11ec only)                 | server `--groups X25519MLKEM768:X25519`                          | 0x11ec                                                                              | pass   |
| 4   | client, hybrid preferred                                    | server `--groups X25519`                                         | fallback to X25519 (29), no HRR                                                     | pass   |
| 5   | server, hybrid preferred                                    | client `--groups X25519`                                         | X25519 (29)                                                                         | pass   |
| 6   | client, classic first (share X25519 only)                   | server `--groups X25519MLKEM768:X25519 --server-preference`      | HRR to 0x11ec, CH2 with the 1216-byte share                                         | pass   |
| 7   | server, hybrid preferred                                    | client `--groups X25519MLKEM768:X25519 --key-shares X25519`      | werift HRR to 0x11ec                                                                | pass   |
| 8   | client, hybrid required                                     | server `--groups X25519`                                         | no downgrade: BoringSSL `NO_SHARED_GROUP`, werift gets alert 40 (handshake_failure) | pass   |

Every success case also round-trips application data in both directions.

Runs (2026-12-02, BoringSSL `a204be272595867e7069221050f19697a0cf66ad`):
- Local: pin built from the GitHub source tarball of that commit (host
  `git clone` is wrapped), Node.js 24.22.3 / OpenSSL 3.5.9,
  `WERIFT_REQUIRE_BORINGSSL=1 npm run test:boringssl` → 14 passed.
- Docker: `npm run test:boringssl:docker` (stock `git clone` of the pin inside
  the image, `node:24-bookworm`) → 14 passed.

Both were repeated after later `packages/dtls/src` changes (ServerHello
fragmented to the MTU, fatal alerts with confirm, anti-amplification budget over
all ClientHello fragments): local 5 × 14 passed, Docker 14 passed.

2026-12-04, after the hybrid-preferred client started sending only the X25519
share (scenario 1 now goes through a HelloRetryRequest, scenario 1b keeps the
two-share ClientHello with `keyShareGroups`) and DTLS 1.3 moved to the shared
handshake reassembler: Docker `npm run test:boringssl:docker` → 15 passed.

**wolfSSL** (not run): by default (without `WOLFSSL_DTLS_CH_FRAG`) it refuses a
fragmented first ClientHello, which the hybrid-preferred client no longer
sends. With `WOLFSSL_DTLS_CH_FRAG` it accepts a fragmented ClientHello after
a cookie HelloRetryRequest, but stays stateless until the cookie is verified,
so the cookie must be in the first fragment
([wolfSSL #11697](https://github.com/wolfSSL/wolfssl/issues/11697)). The
werift client puts the cookie right after supported_versions and before the
~1.2 KB hybrid key_share, so at the default `mtu` the first fragment of the
~1.5 KB second ClientHello holds both (it used to end inside key_share, with
the cookie at offset ~1,300). Whether wolfSSL without `WOLFSSL_DTLS_CH_FRAG`
accepts the fragmented second ClientHello at all is unverified. The self tests
model both rules (`tests/e2e/self13_hybrid.test.ts`, "a server that refuses a
fragmented first ClientHello" and "a stateless cookie server that verifies the
cookie from the first ClientHello fragment"); no real wolfSSL was run.

### Specification (checked 2026-12-02)

- IANA TLS Supported Groups
  ([registry](https://www.iana.org/assignments/tls-parameters/tls-parameters.xhtml#tls-parameters-8),
  updated 2026-11-05): `4588` (0x11EC) `X25519MLKEM768`, DTLS-OK **Y**,
  Recommended **Y**, reference RFC 10024. `4587` (0x11EB) `SecP256r1MLKEM768`
  is DTLS-OK Y, Recommended N.
- [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) (Standards Track,
  August 2026), "Post-Quantum Traditional (PQ/T) Hybrid Key Agreement
  Mechanisms for TLS 1.3", published from
  [draft-ietf-tls-ecdhe-mlkem](https://datatracker.ietf.org/doc/draft-ietf-tls-ecdhe-mlkem/)
  (last version -05).
  - §4.1 client share = ML-KEM-768 encapsulation key ‖ X25519 share, 1216 bytes
    (1184 + 32).
  - §4.2 server share = ML-KEM ciphertext ‖ X25519 share, 1120 bytes
    (1088 + 32).
  - §4.3 shared secret = ML-KEM shared secret ‖ X25519 shared secret, 64 bytes.
  - §4.1 note: X25519MLKEM768 reverses the usual order "for historical
    reasons"; `SecP256r1MLKEM768` and `SecP384r1MLKEM1024` put the ECDHE part
    first.
  - The RFC has no DTLS-specific text; DTLS use rests on the DTLS-OK = Y entry.
- BoringSSL implemented the group in
  [7fb4d3da](https://boringssl.googlesource.com/boringssl/+/7fb4d3da5082225c7180267e9daad291887ce982)
  (2024-08-27, "Implement X25519MLKEM768 for TLS", ML-KEM first).

### Browser status (checked 2026-12-02)

**Chromium / libwebrtc**
- DTLS 1.3 became the libwebrtc default in
  [CL 459520](https://webrtc-review.googlesource.com/c/src/+/459520)
  ("Default enable DTLS1.3", committed 2026-04-06): `ssl_max_version` defaults to
  DTLS 1.3. Branch 7778 (M148) still defaults to DTLS 1.2; branch 7827 (M149,
  stable 2026-06-02) defaults to DTLS 1.3. The earlier opt-in field trial
  `WebRTC-ForceDtls13` ([CL 372261](https://webrtc-review.googlesource.com/c/src/+/372261),
  2024-12-19) was removed as unused in
  [CL 509441](https://webrtc-review.googlesource.com/c/src/+/509441) (2026-10-19).
- The libwebrtc field trial `WebRTC-EnableDtlsPqc`
  ([CL 381681](https://webrtc-review.googlesource.com/c/src/+/381681),
  2025-04-02, first in M137) prepends `SSL_GROUP_X25519_MLKEM768` to the
  default groups (otherwise X25519, P-256, P-384). Embedders can also add it via
  `CryptoOptions::EphemeralKeyExchangeCipherGroups::AddFirst(kX25519_MLKEM768)`.
- Chrome adds it through the Blink feature `WebRtcPqcForDtls`
  ([CL 6651614](https://chromium-review.googlesource.com/c/chromium/src/+/6651614),
  2025-06-19, M139, off by default; chrome://flags entry in
  [CL 6652581](https://chromium-review.googlesource.com/c/chromium/src/+/6652581);
  enterprise policy `WebRtcPostQuantumKeyAgreement` from Chrome 140,
  [CL 6702383](https://chromium-review.googlesource.com/c/chromium/src/+/6702383)).
  [CL 7792688](https://chromium-review.googlesource.com/c/chromium/src/+/7792688)
  ("Enable WebRtcPqcForDtls by default", 2026-04-24) is in M149, not M148.
- Result: Chrome 149+ (stable 2026-06-02) offers X25519MLKEM768 first in WebRTC
  DTLS 1.3 by default. BoringSSL then sends the hybrid share plus one classic
  share in the first ClientHello (the default key-share selection in
  `ssl/extensions.cc`; this repository's harness reproduces that client
  behavior in scenario 2). No chromestatus entry exists for WebRTC DTLS 1.3 or
  WebRTC PQC.

**Firefox / NSS**
- DTLS 1.3 in WebRTC is on by default since Firefox 127
  ([bug 1884140](https://bugzilla.mozilla.org/show_bug.cgi?id=1884140);
  prefs `media.peerconnection.dtls.version.min` = 771 / `.max` = 772). A 2026
  NSS interop regression ([bug 2033783](https://bugzilla.mozilla.org/show_bug.cgi?id=2033783))
  led to a temporary DTLS 1.2 Nimbus rollout, ended by
  [bug 2034204](https://bugzilla.mozilla.org/show_bug.cgi?id=2034204)
  (2026-07-20).
- `dom/media/webrtc/transport/transportlayerdtls.cpp`
  ([searchfox](https://searchfox.org/firefox-main/source/dom/media/webrtc/transport/transportlayerdtls.cpp))
  adds `ssl_grp_kem_mlkem768x25519` only for DTLS 1.3 and when
  `media.webrtc.enable_pq_hybrid_kex` is true. With
  `media.webrtc.send_mlkem_keyshare` also true, the hybrid group goes first and
  both shares are sent; otherwise X25519 is first and the hybrid group is only
  listed in supported_groups.
- Defaults on main (`modules/libpref/init/StaticPrefList.yaml`, checked
  2026-12-02): `enable_pq_hybrid_kex = true`, `send_mlkem_keyshare = false`.
  History: [bug 1932591](https://bugzilla.mozilla.org/show_bug.cgi?id=1932591)
  enabled the group in release (Firefox 145);
  [bug 1992708](https://bugzilla.mozilla.org/show_bug.cgi?id=1992708) turned on
  sending the share in release (Firefox 146);
  [bug 2047968](https://bugzilla.mozilla.org/show_bug.cgi?id=2047968) turned
  sending the share off again (Firefox 158, 2026-10) because the larger
  ClientHello stalled handshakes on TURN relay-only paths.
- Result: Firefox 158+ advertises X25519MLKEM768 but sends only an X25519
  share. A werift server that prefers the hybrid group (`[0x11ec, 29, 23]`)
  sends a HelloRetryRequest for 0x11EC (scenario 7 covers this flow against
  BoringSSL; the Firefox E2E below against Firefox 159).
- As DTLS server, NSS uses a group the client sent a share for instead of
  asking for its preferred group with a HelloRetryRequest, and Firefox 158+
  (with `send_mlkem_keyshare` false) also ranks X25519 above the hybrid group.
  Measured 2026-12-04 with werift as DTLS client: Firefox 157 picked the
  hybrid group when the client sent both shares and X25519 when it sent only
  an X25519 share; Firefox 158's defaults and Firefox 159 pick X25519 in both
  cases. A hybrid-only werift client (`[0x11ec]`, one hybrid share) gets
  X25519MLKEM768 from every version.

**Browser E2E** (`e2e/`, checked 2026-12-04 with werift `PeerConfig.dtls.keyExchange`
and the werift `getStats()` field `warpTlsGroup`; the browsers do not report
the group in their own `getStats()`):
- `e2e/tests/dtls/hybridKeyExchange.test.ts` (DTLS suite, Playwright
  Chromium 159 without PQC flags): `"hybrid-preferred"` with `[1.3]` and
  `[1.3, 1.2]`, and `"hybrid-required"` with `[1.3]`, negotiate X25519MLKEM768
  with werift as DTLS client and as DTLS server (DataChannel; SRTP media in both
  directions for `"hybrid-required"`); `"classic"` still negotiates X25519
  against Chromium's hybrid offer.
- `e2e/tests/datachannel/hybridKeyExchange.test.ts` (Chrome suite and the
  Firefox job): `"hybrid-preferred"` / `"hybrid-required"` with `[1.3]`
  negotiate X25519MLKEM768 over DataChannel in both DTLS roles against Google
  Chrome 158. Against Playwright Firefox 159 (default prefs: X25519 share
  only) both negotiate X25519MLKEM768 with werift as DTLS server, through the
  HelloRetryRequest; with werift as DTLS client, `"hybrid-preferred"` ends with
  X25519 (Firefox's choice, see above) and `"hybrid-required"` with
  X25519MLKEM768.

**Unverified**: which NSS release first shipped `mlkem768x25519`, and whether
the Chrome rollout runs through Finch on top of the default-on feature.

**OpenSSL**: no 3.x release supports DTLS 1.3, so it remains out of scope here.
OpenSSL 4.1.0 (2026-10-23,
[NEWS](https://raw.githubusercontent.com/openssl/openssl/openssl-4.1.0/NEWS.md))
adds DTLS 1.3 (RFC 9147). Using it as a second DTLS 1.3 interop peer is future
work.

## Notes

- OpenSSL is used only for DTLS 1.2 regression, not DTLS 1.3 interop (no
  OpenSSL 3.x release has DTLS 1.3; see the OpenSSL note above).
- SPED / ICE are out of scope for this harness (Epic 2+).
  Wed Aug 12 10:22:39 UTC 2026
