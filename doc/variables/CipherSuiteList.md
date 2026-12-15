[**werift**](../README.md)

***

[werift](../globals.md) / CipherSuiteList

# Variable: CipherSuiteList

> `const` **CipherSuiteList**: [`CipherSuites`](../type-aliases/CipherSuites.md)[]

DTLS 1.2 cipher suites only (default negotiation list), in the order a
client offers them: AES-128-GCM first, ChaCha20-Poly1305 after it. Every
DTLS 1.2 ClientHello (1.2-only, dual-version and the DTLS 1.3 engine's
dual-version first ClientHello) offers this list.
