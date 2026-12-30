#!/bin/sh
# Runs inside the privileged container started by run-netns-sim.js. The
# scenarios build their own network namespaces (icePathsNet.ts).
set -eu

exec node --disable-warning=ExperimentalWarning \
  --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
  --import ../tools/node-ts/register.mjs \
  --test --test-concurrency=1 \
  simulations/netns/icePaths.sim.ts
