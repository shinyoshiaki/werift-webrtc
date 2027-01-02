# AGENTS.md

## Purpose

Instructions for coding agents working in `packages/dtls`.

## Scope

* Applies to `src`, `tests`, and package-local docs.
* Pure TypeScript DTLS 1.2 / 1.3 for Node.js. Protocol flow in this package is `record → handshake flights`.
* Public API is `DtlsClient` / `DtlsServer`. The DTLS 1.3 engine lives under `src/engine/v1_3/`.

## Do

1. Prefer package-local validation (`npm run type`, `npm test`) before workspace-wide commands.
2. Read `src/engine/v1_3/AGENTS.md` before editing the DTLS 1.3 engine.
3. Add Japanese comments in Act / Assert phases when operation order or expectations are not obvious.
4. When adding package scripts, update this guide's Commands table in the same change.
5. Files whose line 1 starts with `// werift:sans-io` follow root `AGENTS.md` Do 14 (Sans-I/O modules); the marker is the list of such files.

## Don't

* Do not export association internals (`selectVersion`, carriers) from `src/index.ts`.
* Do not add multi-level class inheritance under `src/engine/v1_3/` (see that directory's guide).

## Commands

| Task | Command |
| --- | --- |
| type-check package | `npm run type` |
| test package | `npm test` |
| format package | `npm run format` |
| package CI | `npm run ci` |
| BoringSSL DTLS 1.3 interop | `npm run test:boringssl` |
| BoringSSL interop in Docker | `npm run test:boringssl:docker` |
| pion/dtls DTLS 1.2 interop (raw UDP dual-stack client; `WERIFT_PION_DTLS_BIN_DIR` with the built servers) | `npm run test:pion` |
| pion/dtls interop in Docker (builds the pinned Go servers; host needs Docker only) | `npm run test:pion:docker` |
| deep property search (DTLS 1.2 handshake under impairment, tampering, HelloVerifyRequest, record packing / numbering, AEAD record protection of every DTLS 1.2 suite; DTLS 1.3 hybrid key exchange handshake under impairment, key_share parser, ML-DSA-44 / external PSK handshake under impairment and its rejections, options, HPKE export, pre_shared_key codec; options in `packages/pbt/README.md`) | `npm run pbt:deep` |

## Validation

* Logic changes in `src`: `npm run type` and `npm test`.
* DTLS 1.2 handshake, record or HelloVerifyRequest changes, DTLS 1.3 key exchange / key_share / certificate / PSK changes, or `tests/pbt`: also `npm run pbt:deep` before review (`-- --baseline <develop worktree>` leaves failures develop repeats out of the exit code); property tests follow `packages/pbt/README.md` and are listed in `tests/pbt/suites.ts`.
* DTLS 1.2 HelloVerifyRequest / dual-stack cookie path changes: also `npm run test:pion:docker` (pion/dtls servers that require message_seq 1 on the cookie ClientHello).
* DTLS 1.3 interop: `npm run test:boringssl` when handshake/record/crypto paths change and the harness is available. When host git cannot clone BoringSSL (wrapper / insteadOf), use `npm run test:boringssl:docker`.

## Maintenance

* Keep this guide aligned with `package.json` scripts.
* Engine layout and inheritance rules: `src/engine/v1_3/AGENTS.md` and `src/engine/v1_3/README.md`.
