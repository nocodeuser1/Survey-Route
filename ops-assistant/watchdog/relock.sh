#!/usr/bin/env bash
# Immediately relocks Survey-Route Ops Assistant back to read-only mode.
# Must be run as root: sudo /root/sr-ops-vault/relock.sh
set -euo pipefail

ACTIVE_ADMIN_ENV="/opt/survey-route-ops/env/active-admin.env"
STATE_FILE="/root/sr-ops-vault/state.json"

if [[ -f "$ACTIVE_ADMIN_ENV" ]]; then
  rm -f "$ACTIVE_ADMIN_ENV"
  echo "[relock] Removed $ACTIVE_ADMIN_ENV"
fi

python3 - <<'PY'
import datetime as dt, json, os
from pathlib import Path

p = Path("/root/sr-ops-vault/state.json")
p.parent.mkdir(parents=True, exist_ok=True)
state = {
    "mode": "readonly",
    "last_checkin_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
    "emergency_request_utc": None,
    "emergency_requested_by": None,
    "warnings_sent": [],
}
p.write_text(json.dumps(state, indent=2), encoding="utf-8")
os.chmod(p, 0o600)
PY

systemctl restart sr-ops-bridge.service || true
echo "[relock] Survey-Route Assistant is now back in READ-ONLY mode."
