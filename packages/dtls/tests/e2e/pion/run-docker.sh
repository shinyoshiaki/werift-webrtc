#!/usr/bin/env bash
# Build the pion/dtls interop image and run tests/e2e/pion inside it.
# The host needs Docker only (no Go toolchain).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HERE}"
while [ "${ROOT}" != "/" ]; do
  if [ -f "${ROOT}/package.json" ] && grep -q '"name": "werift"' "${ROOT}/package.json"; then
    break
  fi
  ROOT="$(cd "${ROOT}/.." && pwd)"
done
if [ ! -f "${ROOT}/package.json" ]; then
  echo "ERROR: could not find werift repository root from ${HERE}" >&2
  exit 1
fi

IMAGE="${WERIFT_PION_DTLS_DOCKER_IMAGE:-werift-dtls-pion-e2e:latest}"

echo "Building ${IMAGE} (context ${ROOT})"
docker build -f "${HERE}/Dockerfile" -t "${IMAGE}" "${ROOT}"
echo "Running pion/dtls interop tests in ${IMAGE}"
docker run --rm "${IMAGE}"
