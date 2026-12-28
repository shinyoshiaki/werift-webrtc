# AGENTS.md

## Purpose

Instructions for coding agents working in `native/` and `tools/native/`.

## Scope

* The library that scriptc builds from the marked Sans-I/O modules, and its Rust, Kotlin and Swift layers. The layout, the ABI contract and the list of what was never run are in `README.md`; the reasons and the measurements are in chapter 8 of `docs/design/sans-io-followup-plan.md`.

## Do

1. Put protocol logic in `packages/*/src` (marked) and call it from `slices/*.mts`. Rust holds the ciphers and the I/O; Kotlin and Swift stay thin.
2. Change the ABI in `profile.json` / `schema.json` and run `npm run native:generate`. Never edit a generated file.
3. Catch every exception inside an export and return a result code: one that leaves an export aborts the process.
4. Keep session tables and other module state only where the C ABI forces it, or a limit has to hold for the whole process (the default `WorkerPool`), with a comment that says so.
5. Finish each received SRTP packet (plan, cipher, commit) before the next one, also in a batch.
6. Keep `include/weriftrs.h`, `rust/ffi/src/capi.rs`, `jni.rs` and `NativeData.kt` in step; they are written by hand.
7. Pin Rust dependencies exactly, commit `Cargo.lock`, and list a new license in `README.md`.
8. Write tests as Arrange / Act / Assert with Japanese Act / Assert comments.
9. What `NodeTurnServer` adds around the protocol belongs in the slice when every host needs it (e.g. stream padding), else in `rust/src/server.rs`. Extend `tests/pbt/turnNodeHost`, which compares the two hosts, on IPv4 and IPv6. Addresses go through `TurnSession.address` in the slice, because the protocol compares them as text; `tests/pbt/turnAddress` covers the forms.
10. The SCTP slice runs the association of `packages/sctp/src/sctp.ts` (its parts are in `src/association/`), which `werift-sctp` uses too. Fix the protocol there; `slices/sctp.mts` maps types, IDs and errors only. `tests/pbt/sctpInterop` connects it to the JavaScript `SCTP`, `rust/tests/sctp.rs` two of them.
11. Run sessions that outlive a call on a worker of `rust/src/pool.rs`, never on a thread of their own: an ended thread leaves its instance behind. A new kind of session implements `Session` and `Hooks` (`rust/src/worker.rs`); it does a bounded amount of work per turn and never calls the library with a lock of the worker, the pool or its hooks held, because the trap handler takes them.
12. Tests that trap use a `WorkerPool` of their own: a trap in the default pool ends the sessions of other tests.

## Don't

* Don't pass a payload into the library to have it encrypted, or read one back: that costs more than the cipher.
* Don't let a panic or an exception cross a language boundary, and don't call the library from a callback.
* Don't print keys or decrypted payloads in logs or errors. Vectors and tests use test keys only.
* Don't add a check that needs Rust, a JDK or Docker to `test:small` or `npm run ci`; CI has none of them.
* Don't describe iOS or an Android device as working until it was run there; update the table in `README.md`.

## Commands

Run them from the repository root.

| Task | Command |
| --- | --- |
| regenerate the ABI code | `npm run native:generate` |
| record the C fixtures / the SRTP vectors again | `npm run native:fixtures` / `npm run native:vectors` |
| check generated files, fixtures, vectors and types, and run the property tests of the facade (Node.js only) | `npm run native:check` |
| those property tests with many seeds | `npm run native:pbt:deep` |
| build the archive (`-- --with-sctp`: with the SCTP slice) | `npm run native:build` |
| C, Rust and Kotlin/JVM smoke (`-- swift` in Docker) | `npm run native:smoke` |
| time per packet | `npm run native:bench` |
| the same against a baseline worktree, over many code layouts | `npm run native:bench:layouts -- <checkout> [example] [seconds]` |
| jar, AAR, Swift package | `npm run native:package -- jvm` / `android` / `ios` |

## Validation

* Every change: `npm run native:check` and `npm run native:smoke`; record the result in the PR.
* Rust: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets` and `cargo clippy -p werift --all-targets --features sctp` in `rust/`.
* Swift sources: `npm run native:smoke -- swift`. JNI, Rust or Kotlin packaging: `npm run native:package -- android`.
* `advertised_source` or `local_ips.rs`: the `ip_nonlocal_bind` test in `README.md` (Docker). The default sysctl hides a wrong answer.
* The path of a packet, the pool or the worker: `npm run native:bench` and the example `bench_sessions` (SCTP: `bench_sctp` and `native/tests/benchSctp.mts`, which must keep the same steps) before and after on the same host, taking turns, and update 8.2 of the plan. Judge a difference of a few percent with `npm run native:bench:layouts` (TURN on the calling thread: `… bench_turn 60 calling-thread`), because where the linker puts the functions makes one too.

## Maintenance

* A new slice or module constant grows what every ended thread leaves behind: measure it with the example `leak` and update the number in `README.md`, `library.rs` and `pool.rs`. It can slow down the other slices too, without sharing code: compare `bench_turn` and `bench_srtp` with the baseline (`native:bench:layouts`), and when it does, list it in `optional_slices` of `profile.json` with a Cargo feature, as SCTP is.
* When a command, an entry point or what was confirmed changes, update `README.md` and this file in the same change.
* Keep the section order of the root `AGENTS.md`.
