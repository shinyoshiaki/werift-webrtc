# AGENTS.md

## Purpose

Instructions for coding agents working in `packages/rtp`.

## Scope

* Owns RTP, RTCP, SRTP, SRTCP, codecs, and packet processing.
* `src/index.ts` is the public entrypoint and must remain browser-bundleable with the documented Node polyfills.

## Do

1. Read the root `AGENTS.md` before editing.
2. Keep browser-facing imports free of Node-only APIs unless the supported Vite polyfill provides them.
3. Write tests in Arrange / Act / Assert phases with Japanese Act / Assert comments.
4. Put property tests in `tests/pbt/<name>/` on the shared base `packages/pbt` (rules in its `README.md`) and list them in `tests/pbt/suites.ts`.
5. Files whose line 1 starts with `// werift:sans-io` follow root `AGENTS.md` Do 14 (Sans-I/O modules); the marker is the list of such files.

## Don't

* Do not remove the `buffer` dependency or `import "buffer"` from `src/index.ts`; the RTP entry relies on browser bundlers to provide `Buffer`.
* Do not claim browser support for `extra` or for direct use without Node polyfills.

## Commands

| Task | Command |
| --- | --- |
| package tests and types | `npm test` |
| `type:public` and unit tests, without `type` (what `npm run ci` runs after `type:all`) | `npm run test:ci` |
| browser entry smoke test | `npm run test:browser` |
| type-check | `npm run type` |
| public declaration check (`skipLibCheck: false`) | `npm run type:public` |
| deep property search (parallel, more seeds) | `npm run pbt:deep` |

## Validation

* RTP source changes: run `npm test` (includes `type:public`, which type-checks generated declarations with `skipLibCheck: false`).
* Public entry or browser compatibility changes: also run `npm run test:browser`. The entry re-exports all of `packages/common/src`, so changes there, and changes to `src/srtp`, count too. `npm run ci` does not run it (a separate step of `nodejs.yml` does); `tests/browserImports.test.ts` in `npm test` only catches missing polyfill exports and `process` / `global` references.

## Maintenance

* Update this guide when package scripts or validation expectations change.
