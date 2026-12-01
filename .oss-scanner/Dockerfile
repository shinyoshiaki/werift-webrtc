# Anthropic OSS Scanner uses the project checkout as the build context.
FROM node:24-bookworm
ENV DEBIAN_FRONTEND=noninteractive \
    CI=true \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git python3 build-essential pkg-config cmake ninja-build \
    openssl ffmpeg libavdevice-dev libavfilter-dev libopus-dev libvpx-dev \
    libsrtp2-dev libasound2-dev libgstreamer1.0-0 gstreamer1.0-tools \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global npm@11.16.0 --no-audit --no-fund
COPY . /src
WORKDIR /src
RUN npm ci --no-audit --no-fund && npm run build
RUN npm ci --prefix e2e --no-audit --no-fund \
    && cd e2e && npm exec -- playwright install --with-deps chromium firefox
# A failing test should remain visible without preventing the audit.
RUN timeout 600s npm run test --workspace packages/dtls \
    || echo "WARNING: DTLS tests failed or timed out"
