#!/usr/bin/env bash
# Installs airthings-relay on the Raspberry Pi that runs the Home Screens hub.
#
#   sudo ./install-relay.sh
#
# Writes /etc/airthings-relay.env (no secrets in it) and starts the service.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "Node.js not found. Home Screens normally installs Node 22; check 'node -v'." >&2
  exit 1
fi
if ! "$NODE" -e 'process.exit(typeof fetch === "function" ? 0 : 1)'; then
  echo "Node.js 18 or newer is needed (found $("$NODE" -v))." >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
install -d -m 0755 /opt/airthings-relay
install -m 0644 "$HERE/airthings-relay.mjs" /opt/airthings-relay/airthings-relay.mjs

if [[ ! -f /etc/airthings-relay.env ]]; then
  cat > /etc/airthings-relay.env <<ENV
LISTEN_HOST=127.0.0.1
LISTEN_PORT=8788
SENSOR_CACHE_SECONDS=60
ENV
  chmod 0644 /etc/airthings-relay.env   # contains no secrets
fi

install -m 0644 "$HERE/airthings-relay.service" /etc/systemd/system/airthings-relay.service
systemctl daemon-reload
systemctl enable airthings-relay.service
systemctl restart airthings-relay.service
sleep 1

if command -v curl >/dev/null; then
  echo
  echo "Health check:"
  curl -fsS http://127.0.0.1:8788/health && echo
fi

echo
echo "Done. Test with your Airthings client ID and secret:"
echo "  curl -s -H 'X-Airthings-Client-Id: ID' -H 'X-Airthings-Client-Secret: SECRET' http://127.0.0.1:8788/v1/snapshot"
echo "Logs: journalctl -u airthings-relay -f"
