#!/usr/bin/env bash
# Start coturn (UDP and TCP on one port) in Docker, run a command with its
# connection env, and always remove the container afterwards.
#
# Usage:
#   ./packages/ice/scripts/run-coturn.sh -- npm test --workspace packages/ice -- coturn
#
# Environment overrides: COTURN_IMAGE, COTURN_USERNAME, COTURN_PASSWORD,
# COTURN_REALM, COTURN_PORT (default: a free port).
set -euo pipefail

if [[ "${1:-}" == "--" ]]; then
  shift
fi
if [[ $# -eq 0 ]]; then
  echo "usage: run-coturn.sh -- <command...>" >&2
  exit 2
fi

IMAGE="${COTURN_IMAGE:-coturn/coturn:4.19.2}"
export COTURN_HOST=127.0.0.1
export COTURN_USERNAME="${COTURN_USERNAME:-username}"
export COTURN_PASSWORD="${COTURN_PASSWORD:-password}"
export COTURN_REALM="${COTURN_REALM:-coturn.test}"
# A port free for both UDP and TCP.
export COTURN_PORT="${COTURN_PORT:-$(python3 - <<'PY'
import socket
while True:
    tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    tcp.bind(("127.0.0.1", 0))
    port = tcp.getsockname()[1]
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        udp.bind(("127.0.0.1", port))
    except OSError:
        tcp.close()
        continue
    udp.close()
    tcp.close()
    print(port)
    break
PY
)}"
# Unique per run, so parallel runs never remove each other's container.
CONTAINER="werift-coturn-${COTURN_PORT}-$$"

cleanup() {
  local code=$?
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  exit "${code}"
}
trap cleanup EXIT INT TERM

# Host networking (inside the Docker host) so relayed loopback ports are reachable.
docker run -d --name "${CONTAINER}" --network host "${IMAGE}" \
  -n --log-file=stdout --no-tls --no-cli --fingerprint --lt-cred-mech \
  --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 \
  --listening-port="${COTURN_PORT}" --allow-loopback-peers \
  --realm="${COTURN_REALM}" --user="${COTURN_USERNAME}:${COTURN_PASSWORD}" \
  >/dev/null

# Ready once a STUN Binding request gets a success response.
for _ in $(seq 1 60); do
  if python3 - "${COTURN_PORT}" <<'PY'
import os, socket, struct, sys
port = int(sys.argv[1])
txn = os.urandom(12)
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(0.5)
try:
    sock.sendto(struct.pack("!HHI", 0x0001, 0, 0x2112A442) + txn, ("127.0.0.1", port))
    data, _ = sock.recvfrom(2048)
except Exception:
    sys.exit(1)
sys.exit(0 if data[:2] == b"\x01\x01" and data[8:20] == txn else 1)
PY
  then
    echo "coturn ($(docker inspect -f '{{.Config.Image}}' "${CONTAINER}")) is up on 127.0.0.1:${COTURN_PORT}" >&2
    "$@"
    exit $?
  fi
  sleep 0.5
done
echo "Timed out waiting for coturn on 127.0.0.1:${COTURN_PORT}" >&2
docker logs "${CONTAINER}" >&2 || true
exit 1
