# pion/dtls DTLS 1.2 server interop for werift's dual-stack client (raw UDP).
# Build context: repository root (see run-docker.sh). The pion/dtls versions
# are pinned in server/go.mod / go.sum.
FROM golang:1.24-bookworm AS pion

ENV GOFLAGS=-mod=readonly
WORKDIR /src
COPY packages/dtls/tests/e2e/pion/server /src
RUN go mod download \
  && go vet ./... \
  && go build -o /opt/pion-dtls-echo-v3 ./cmd/v3 \
  && go build -o /opt/pion-dtls-echo-v2 ./cmd/v2

FROM node:24-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /workspace

COPY package.json package-lock.json ./
COPY packages ./packages
COPY examples ./examples
COPY import-test ./import-test
RUN npm ci

COPY --from=pion /opt/pion-dtls-echo-v3 /opt/pion-dtls-echo-v2 /workspace/packages/dtls/tests/e2e/pion/bin/

# packages/dtls/vitest.config.mts imports it.
COPY scripts/vitest-cache-path.mjs ./scripts/vitest-cache-path.mjs

WORKDIR /workspace/packages/dtls
ENV WERIFT_REQUIRE_PION_DTLS=1
ENV WERIFT_PION_DTLS_BIN_DIR=/workspace/packages/dtls/tests/e2e/pion/bin

CMD ["npm", "run", "test:pion"]
