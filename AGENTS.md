# AGENTS.md

## Purpose

Repository-wide instructions for coding agents working in `werift-webrtc`.
Rules that apply to one package or directory belong in the nearest `AGENTS.md`.

## Scope

* Applies to the repository root and to changes that cross packages.
* `werift` is a pure TypeScript WebRTC implementation for Node.js. Supported runtimes are Linux, macOS, and other Unix-like systems; native Windows is not supported.
* Core packages: `common`, `ice`, `dtls`, `rtp`, `sctp`, `webrtc`. Protocol flow is `ICE -> DTLS -> SCTP/RTP`.
* `packages/webrtc` is the public API; the lower-level packages are reusable protocol layers.
* `packages/pbt` is the test-only property-based testing base every package's property tests use (private, never imported from `src`).

## Do

1. Read the nearest `AGENTS.md` before editing files in a directory.
2. Fix root causes. Failing tests, type errors, protocol validation, and interop failures point at real bugs, so don't silence them.
3. Follow existing patterns: manager-style orchestration in `packages/webrtc`, asynchronous notifications through the custom `Event` class, and package-local error handling instead of broad catch-and-ignore.
4. When you change public API, protocol behavior, examples, or WPT wiring, update the docs or examples that demonstrate it.
5. Keep upstream-WPT-only strict behavior inside the `packages/webrtc/tools/wpt-runner/*` wrappers, so the default `packages/webrtc/src` API keeps werift's convenience behavior.
6. Write tests as Arrange / Act / Assert. Put shared Arrange setup in one reusable utility file per test area instead of repeating it, and comment each Act / Assert step in Japanese so the intent and the checked outcome are clear.
   Property tests live in `<package>/tests/pbt/<name>/`, draw from `packages/pbt` (`seededRandom`, `propertySeeds`) and follow its `README.md` (seed variables, titles with the replay environment, retry, coverage checks); each package lists them in `tests/pbt/suites.ts` for `npm run pbt:deep`.
7. Compare against another revision in a temporary worktree (`git worktree add --detach <tmp-dir> <rev>`). Don't check out, reset, or stash the active worktree: external tooling may auto-commit it at any time.
8. Before a long-running verification, state the current revision, the uncommitted changes, and the intent, so interrupted work can be resumed.
9. Run `git submodule update --init --recursive` after checkout before WPT work.
10. Keep CI-facing nested dependency installs cache-friendly and non-auditing (`npm install --prefer-offline --no-audit --no-fund --no-update-notifier`).
11. Generated docs (`doc/`, `packages/*/doc`): resolve conflicts by regenerating with `npm run doc` from the final source, not by merging text. After a merge, check that public APIs match the generated docs, READMEs, and `changelog.md`.
12. When code and docs disagree, decide the correct behavior from history, requirements, specs, and compatibility, then fix the side that is wrong.
13. Choose a release version (`packages/webrtc/package.json`, the `changelog.md` heading, the `v<version>` tag) by impact: bump the patch version (`0.x.y` → `0.x.(y+1)`) unless the release contains a serious breaking change that affects many users; only then bump the minor version (`0.(x+1).0`). New features, bug fixes, security fixes and breaking changes that affect few users ship as a patch release.

## Don't

* Don't reintroduce third-party TypeScript runners such as `tsx`. Run TypeScript with `node --import <rel>/tools/node-ts/register.mjs` (Node.js type stripping, Node.js 22.18+, see `devEngines`). Node.js 26 removed the TypeScript transform mode, so don't add transform flags or loaders back and keep sources erasable: no `enum` (use an `as const` object plus a same-name union type tagged `@enum`) and no parameter properties. `erasableSyntaxOnly` in each tsconfig enforces this.
* Don't add multi-level class inheritance in `packages/dtls/src/engine/v1_3` (see that directory's `AGENTS.md`).
* Don't keep runtime state in module scope: no top-level `let`, and no module-level `Map` / `Set` / `WeakMap` / `WeakSet`, counter or cache that code writes after load; also no writable `static` field used as state. Put the state on the object whose lifetime it follows (a field of the transceiver, track, transport or manager, `private` or tagged `@internal` to stay out of the public API and the generated docs), and pass test seams such as socket factories in through options. A value that is process-wide by contract (the default certificate cache of `certificateScope: "process"`, the exported `navigator`, a public static tunable, a registry keyed by an application-owned object that must be shared) stays only with a comment at its declaration saying why; `packages/webrtc/tests/moduleState.test.ts` checks `packages/webrtc/src` against its allowlist.
* Don't monkey-patch in `packages/*/src`: no redefining or replacing properties / methods of an instance, prototype or exported object defined in another module (`Object.defineProperty(ies)`, `Object.assign`, `Object.setPrototypeOf`, `obj.method = …`, prototype edits). Give the owner a typed injection point instead (constructor option, injected function / interface, `@internal` method). Exceptions, each commented where declared: DOM / Web API event semantics (`type`, `isTrusted`, `preventDefault`, …) and the globals `packages/webrtc/src/polyfill/*` installs. Tests may patch (`vi.spyOn`), but use a production seam when one exists. `packages/webrtc/tests/monkeyPatch.test.ts` checks `packages/*/src`.
* Don't stop test servers or browsers with pattern-based kills (`pkill -f`, `killall`); they can match the agent's own shell. Stop them by PID or through the runner's stop path.
* Don't end a turn while a background test or build you started is still running, unless you report it as unfinished.
* Don't put credentials, secrets, or machine-specific setup in any `AGENTS.md`.

## Commands

| Task | Command |
| --- | --- |
| build all packages | `npm run build` |
| type-check workspace | `npm run type` |
| package / unit tests | `npm run test:small` |
| deep property search of every package (`--workspace packages/<pkg>` for one; options in `packages/pbt/README.md`) | `npm run pbt:deep` |
| full suite including E2E | `npm run test` |
| install Playwright browsers | `npm run install:browsers` |
| E2E only (verbose: `e2e:verbose`) | `npm run e2e` |
| Firefox E2E locally, with a run record under `e2e/firefox-runs/` (CI runs it in the `firefox-e2e` job: `cd e2e && npm run firefox:ci`) | `cd e2e && npm run firefox:record` |
| prune / clear Firefox E2E run records (`--keep <n>`, `--dry-run`) | `cd e2e && npm run firefox:record:prune` |
| broad workspace validation (WPT は含まない。別ワークフロー `wpt.yml`). `scripts/ci.mjs` (scheduling in `scripts/ci-scheduler.mjs`, property-tested in `packages/pbt/tests/ciScheduler.test.ts`) runs the checks in parallel, then build and import-test, then the workspace tests and E2E in parallel lanes (`CI_LANES=<n>` caps them, `--list` prints the plan), and uses a workspace's `test:ci` script instead of `test` when it has one | `npm run ci` |
| examples smoke (Chromium + gst/ffmpeg) | `npm run examples:e2e` |
| install examples smoke Chromium | `npm run examples:e2e:install` |
| TypeScript resolve hook tests | `npm run test:node-ts` |
| upstream WPT, gated by `packages/webrtc/wpt/baseline.json` | `npm run wpt` |
| WPT coverage | `npm run wpt:coverage` |
| format code | `npm run format` |
| regenerate docs | `npm run doc` |
| verify docs match sources | `npm run doc:check` |
| type-check the `werift` and `werift-ice` npm tarballs' declarations with `skipLibCheck: false` (builds `werift-ice` itself; after `npm run build` in `packages/webrtc`; part of `import-test`'s `npm test`) | `npm run test:types --workspace import-test` |
| memory leak test (Node 24+, local only, not in CI) | `cd packages/webrtc && npm run memleak` |

Package builds don't run the formatter; run `npm run format` before review.
For targeted work, start with the package's own commands, for example `cd packages/webrtc && npm test`.

## Validation

Start with the narrowest package command, and widen to workspace commands only when a change crosses package boundaries.

* Docs-only edits: no code validation needed. Public API / Typedoc surface changes: `npm run doc:check` so committed `doc/` and `packages/*/doc` match sources (also part of `npm run ci`). Changes to `@internal` tags or exported types: `npm run test:types --workspace import-test`, because `stripInternal` can leave a published declaration naming a removed type that the source type-check does not see.
* Single-package logic: that package's test and/or type-check command.
* Cross-package, public API, or protocol changes: `npm run type` and `npm run test:small`; `npm run ci` when the change spans the full stack.
* Property tests or `packages/pbt`: the package's `npm test`, then `npm run pbt:deep` in the affected packages (`-- --dry-run` checks the shard plan; `-- --baseline <develop worktree>` leaves failures develop repeats out of the exit code).
* WPT runner, dummy media, or allowlist changes: `npm run wpt`; also `npm run wpt:coverage` when coverage or baseline wiring changes.
* Browser interop or signaling changes: run `npm run install:browsers` once from the repo root (covers `e2e`, `packages/ice-server/chrome-e2e`, and `examples/turn-loopback/chrome-e2e`), then the relevant example and/or `npm run e2e`. The CI `firefox-e2e` job runs the Firefox E2E suite on every PR; locally, run it through `npm run firefox:record` (record with the commit hash and per-test results in `e2e/firefox-runs/`), and commit that record when it backs a Firefox result you verified locally. For a failing E2E, reproduce with only the affected test file first, then run the full suite as final validation. Root `examples/` demos in the `examples/e2e` catalog also need `npm run examples:e2e`.
* Infrastructure-backed E2E: run the targeted scenario with its opt-in environment flag, so the real dependency path is exercised.
* `integration/werift-mediasoup-interop`: follow that directory's `AGENTS.md`.

## Maintenance

* Every guide uses this section order: Purpose, Scope, Do, Don't, Commands, Validation, Maintenance. Package guides differ mainly in responsibilities, validation, references, and cross-package cautions.
* Keep guides short and operational. List only commands that exist in the local `package.json`, and leave feature catalogs, example payloads, and other fast-changing details to READMEs.
* Update the nearest `AGENTS.md` in the same change when scripts, stable entrypoints, neighboring package dependencies, or validation expectations change. Update this root guide last, when the shared template, workspace commands, or package list change.
* When test conventions change, keep the Arrange / Act / Assert and shared-utility rules aligned between this guide and the package guides.
* A workspace that gains a `test` script must be added to a lane in `scripts/ci.mjs` (`npm run ci` fails otherwise). Its `test:ci` script, when present, is `test` minus what `npm run ci` already did (`type`, rebuilds); keep `test` calling `test:ci` so the two do not drift.
