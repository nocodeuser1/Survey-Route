#!/usr/bin/env bash
# Survey-Route Ops Assistant — Idempotent VPS Bootstrap Script
# Run as root on your Hostinger VPS:
#   sudo bash /opt/survey-route-ops/repo/ops-assistant/setup.sh
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash setup.sh)."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPS_DIR="/opt/survey-route-ops"
VAULT_DIR="/root/sr-ops-vault"

echo "[1/6] Creating isolated non-sudo user sr-ops..."
if ! id -u sr-ops >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash sr-ops
fi

echo "[2/6] Setting up directory permissions..."
mkdir -p "$OPS_DIR/env" "$OPS_DIR/signals"
chown -R sr-ops:sr-ops "$OPS_DIR"
chmod 750 "$OPS_DIR" "$OPS_DIR/env" "$OPS_DIR/signals"

mkdir -p "$VAULT_DIR"
chown root:root "$VAULT_DIR"
chmod 700 "$VAULT_DIR"

if [[ ! -f "$OPS_DIR/env/readonly.env" ]]; then
  cp "$SCRIPT_DIR/env/readonly.env.example" "$OPS_DIR/env/readonly.env"
  chown sr-ops:sr-ops "$OPS_DIR/env/readonly.env"
  chmod 600 "$OPS_DIR/env/readonly.env"
  echo "  -> Created $OPS_DIR/env/readonly.env (fill in real values!)"
fi

if [[ ! -f "$VAULT_DIR/admin.env" ]]; then
  cp "$SCRIPT_DIR/env/admin.env.example" "$VAULT_DIR/admin.env"
  chown root:root "$VAULT_DIR/admin.env"
  chmod 600 "$VAULT_DIR/admin.env"
  echo "  -> Created $VAULT_DIR/admin.env (root-only; fill in real values!)"
fi

echo "[3/6] Installing root watchdog & relock scripts..."
install -m 700 -o root -g root "$SCRIPT_DIR/watchdog/watchdog.py" "$VAULT_DIR/watchdog.py"
install -m 700 -o root -g root "$SCRIPT_DIR/watchdog/relock.sh" "$VAULT_DIR/relock.sh"

echo "[4/6] Installing agent-bridge Node dependencies..."
sudo -u sr-ops bash -lc "cd '$SCRIPT_DIR/agent-bridge' && npm install --omit=dev"

echo "[5/6] Writing systemd services (sr-ops-auth-proxy & sr-ops-bridge)..."
cat >/etc/systemd/system/sr-ops-auth-proxy.service <<EOF
[Unit]
Description=Survey-Route Ops Email-OTP Auth Proxy
After=network.target

[Service]
Type=simple
User=sr-ops
Group=sr-ops
WorkingDirectory=$SCRIPT_DIR/auth-proxy
ExecStart=/usr/bin/env node server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/sr-ops-bridge.service <<EOF
[Unit]
Description=Survey-Route Ops OpenAI-Compatible Agent Bridge
After=network.target

[Service]
Type=simple
User=sr-ops
Group=sr-ops
WorkingDirectory=$SCRIPT_DIR/agent-bridge
ExecStart=/usr/bin/env node server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable sr-ops-auth-proxy.service sr-ops-bridge.service

echo "[6/6] Installing 15-minute root watchdog cron..."
cat >/etc/cron.d/sr-ops-watchdog <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin
*/15 * * * * root /usr/bin/python3 $VAULT_DIR/watchdog.py >> /var/log/sr-ops-watchdog.log 2>&1
EOF
chmod 644 /etc/cron.d/sr-ops-watchdog

echo ""
echo "Setup complete! Next steps:"
echo "  1. Fill in $OPS_DIR/env/readonly.env and $VAULT_DIR/admin.env"
echo "  2. Start Open WebUI:  cd $SCRIPT_DIR && docker compose --env-file $OPS_DIR/env/readonly.env up -d"
echo "  3. Start services:    systemctl restart sr-ops-bridge sr-ops-auth-proxy"
echo "  4. Point Caddy/Nginx for your subdomain to 127.0.0.1:8080"
echo "  5. Verify isolation:  sudo -u sr-ops cat $VAULT_DIR/admin.env  (must say Permission denied)"
echo "  6. Dry-run watchdog:  python3 $VAULT_DIR/watchdog.py --dry-run"
