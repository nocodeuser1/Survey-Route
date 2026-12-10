#!/usr/bin/env python3
"""
Survey-Route Ops Assistant — Root Dead-Man's Switch Watchdog

Runs every 15 minutes as root via cron. Enforces OS-level separation between
normal read-only mode and escalated emergency full-access mode.

- Normal mode: /opt/survey-route-ops/env/active-admin.env does NOT exist.
  The `sr-ops` user cannot read /root/sr-ops-vault/admin.env (chmod 700/600).
- Escalated mode (ONLY if 30-day check-in expires OR 72-hour emergency request
  goes unvetoed): copies admin.env -> active-admin.env (owned by sr-ops, 0600),
  restarts sr-ops-bridge.service, and emails Scott & Sheila.

Use `--dry-run` to simulate transitions safely without copying real secrets.
"""

import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import urllib.request
from pathlib import Path

VAULT_DIR = Path(os.environ.get("SR_VAULT_DIR", "/root/sr-ops-vault"))
OPS_DIR = Path(os.environ.get("SR_OPS_DIR", "/opt/survey-route-ops"))
STATE_FILE = VAULT_DIR / "state.json"
ADMIN_ENV = VAULT_DIR / "admin.env"
READONLY_ENV = OPS_DIR / "env" / "readonly.env"
ACTIVE_ADMIN_ENV = OPS_DIR / "env" / "active-admin.env"
SIGNALS_DIR = OPS_DIR / "signals"

CHECKIN_INTERVAL_DAYS = int(os.environ.get("SR_CHECKIN_DAYS", "30"))
EMERGENCY_HOLD_HOURS = int(os.environ.get("SR_EMERGENCY_HOLD_HOURS", "72"))
WARNING_THRESHOLDS_DAYS = [7, 3, 1]


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def parse_iso(val: str | None) -> dt.datetime | None:
    if not val:
        return None
    return dt.datetime.fromisoformat(val.replace("Z", "+00:00"))


def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    return {
        "mode": "readonly",
        "last_checkin_utc": utc_now().isoformat(),
        "emergency_request_utc": None,
        "emergency_requested_by": None,
        "warnings_sent": [],
    }


def save_state(state: dict, dry_run: bool) -> None:
    if dry_run:
        print("[dry-run] Would save state:", json.dumps(state, indent=2))
        return
    VAULT_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(STATE_FILE)


def send_email(cfg: dict[str, str], to_list: list[str], subject: str, body_html: str, dry_run: bool) -> None:
    recipients = [e.strip() for e in to_list if e and e.strip()]
    if not recipients:
        return
    if dry_run:
        print(f"[dry-run] Would email {recipients}: {subject}")
        return
    api_key = cfg.get("RESEND_API_KEY", "")
    from_addr = cfg.get("RESEND_FROM", "Survey-Route Assistant <notifications@mail.survey-route.com>")
    if not api_key:
        print(f"[watchdog] WARNING: RESEND_API_KEY not set; skipping email: {subject}")
        return
    payload = json.dumps({
        "from": from_addr,
        "to": recipients,
        "subject": subject,
        "html": body_html,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.resend.com/emails",
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        if resp.status >= 300:
            raise RuntimeError(f"Resend returned HTTP {resp.status}")


def restart_bridge(dry_run: bool) -> None:
    if dry_run:
        print("[dry-run] Would restart sr-ops-bridge.service")
        return
    subprocess.run(["systemctl", "restart", "sr-ops-bridge.service"], check=False)


def escalate(cfg: dict[str, str], state: dict, reason: str, dry_run: bool) -> None:
    if state.get("mode") == "escalated" and ACTIVE_ADMIN_ENV.exists():
        return
    print(f"[watchdog] ESCALATING to full access: {reason}")
    if not dry_run:
        if not ADMIN_ENV.exists():
            raise FileNotFoundError(f"Missing vault file: {ADMIN_ENV}")
        shutil.copy2(ADMIN_ENV, ACTIVE_ADMIN_ENV)
        shutil.chown(ACTIVE_ADMIN_ENV, user="sr-ops", group="sr-ops")
        os.chmod(ACTIVE_ADMIN_ENV, 0o600)
    restart_bridge(dry_run)
    state["mode"] = "escalated"
    state["escalated_at_utc"] = utc_now().isoformat()
    state["escalation_reason"] = reason

    portal = cfg.get("PORTAL_URL", "https://ops.survey-route.com").rstrip("/")
    allowed = [e.strip().lower() for e in cfg.get("ALLOWED_EMAILS", "").split(",") if e.strip()]
    send_email(
        cfg,
        allowed,
        "Survey-Route Assistant: Full Emergency Access Is Now Active",
        f"<p>Full emergency access has been activated for Survey-Route Assistant ({reason}).</p>"
        f"<p>Scott and Sheila can now ask the assistant to make updates, fixes, or deployments at "
        f"<a href='{portal}'>{portal}</a>.</p>"
        f"<p>Israel can relock to read-only anytime at <a href='{portal}/relock'>{portal}/relock</a>.</p>",
        dry_run,
    )


def relock(cfg: dict[str, str], state: dict, dry_run: bool) -> None:
    print("[watchdog] RELOCKING to read-only mode.")
    if not dry_run and ACTIVE_ADMIN_ENV.exists():
        ACTIVE_ADMIN_ENV.unlink()
    restart_bridge(dry_run)
    state["mode"] = "readonly"
    state["last_checkin_utc"] = utc_now().isoformat()
    state["emergency_request_utc"] = None
    state["emergency_requested_by"] = None
    state["warnings_sent"] = []


def consume_signal(name: str, dry_run: bool) -> dict | None:
    path = SIGNALS_DIR / f"{name}.json"
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        data = {}
    if not dry_run:
        path.unlink(missing_ok=True)
    return data


def run(dry_run: bool = False) -> None:
    cfg = load_env(READONLY_ENV)
    israel_email = cfg.get("ISRAEL_EMAIL", "").strip().lower()
    allowed_emails = {e.strip().lower() for e in cfg.get("ALLOWED_EMAILS", "").split(",") if e.strip()}
    portal = cfg.get("PORTAL_URL", "https://ops.survey-route.com").rstrip("/")
    state = load_state()
    now = utc_now()

    # 1. Process Israel owner signals (relock, veto, checkin)
    sig_relock = consume_signal("relock", dry_run)
    if sig_relock and str(sig_relock.get("email", "")).lower() == israel_email:
        relock(cfg, state, dry_run)
        save_state(state, dry_run)
        return

    sig_veto = consume_signal("veto", dry_run)
    if sig_veto and str(sig_veto.get("email", "")).lower() == israel_email:
        print("[watchdog] Veto received from Israel — cancelling emergency countdown & resetting check-in.")
        state["emergency_request_utc"] = None
        state["emergency_requested_by"] = None
        state["last_checkin_utc"] = now.isoformat()
        state["warnings_sent"] = []
        save_state(state, dry_run)
        return

    sig_checkin = consume_signal("checkin", dry_run)
    if sig_checkin and str(sig_checkin.get("email", "")).lower() == israel_email:
        print("[watchdog] Check-in received from Israel — 30-day timer reset.")
        state["last_checkin_utc"] = now.isoformat()
        state["warnings_sent"] = []
        save_state(state, dry_run)
        return

    # 2. Process partner emergency request signal
    sig_emg = consume_signal("emergency-request", dry_run)
    if sig_emg:
        requester = str(sig_emg.get("email", "")).strip().lower()
        if requester in allowed_emails and not state.get("emergency_request_utc"):
            print(f"[watchdog] Emergency request received from {requester} — starting {EMERGENCY_HOLD_HOURS}h countdown.")
            state["emergency_request_utc"] = now.isoformat()
            state["emergency_requested_by"] = requester
            send_email(
                cfg,
                [israel_email],
                f"URGENT: Emergency Access Requested by {requester} ({EMERGENCY_HOLD_HOURS}h hold)",
                f"<p><strong>{requester}</strong> requested Emergency Full Access for Survey-Route Assistant.</p>"
                f"<p>If you do not cancel within <strong>{EMERGENCY_HOLD_HOURS} hours</strong>, full write/deploy "
                f"keys will automatically unlock.</p>"
                f"<p><a href='{portal}/veto' style='display:inline-block;padding:12px 20px;background:#dc2626;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;'>Cancel / Veto Emergency Request</a></p>",
                dry_run,
            )

    # 3. Evaluate timers if still in readonly mode
    if state.get("mode") != "escalated":
        emg_ts = parse_iso(state.get("emergency_request_utc"))
        if emg_ts and (now - emg_ts) >= dt.timedelta(hours=EMERGENCY_HOLD_HOURS):
            escalate(
                cfg,
                state,
                f"Unvetoed {EMERGENCY_HOLD_HOURS}h emergency request by {state.get('emergency_requested_by')}",
                dry_run,
            )
            save_state(state, dry_run)
            return

        last_checkin = parse_iso(state.get("last_checkin_utc")) or now
        deadline = last_checkin + dt.timedelta(days=CHECKIN_INTERVAL_DAYS)
        remaining = deadline - now
        if remaining <= dt.timedelta(0):
            escalate(cfg, state, f"Missed {CHECKIN_INTERVAL_DAYS}-day check-in deadline", dry_run)
            save_state(state, dry_run)
            return

        days_left = remaining.total_seconds() / 86400.0
        sent = set(state.get("warnings_sent") or [])
        for threshold in WARNING_THRESHOLDS_DAYS:
            if days_left <= threshold and threshold not in sent:
                label = "24 hours" if threshold == 1 else f"{threshold} days"
                send_email(
                    cfg,
                    [israel_email],
                    f"Survey-Route Assistant Check-In Reminder ({label} left)",
                    f"<p>Your monthly check-in for Survey-Route Assistant expires in <strong>{label}</strong>.</p>"
                    f"<p>Click below to confirm you're active and keep the assistant in read-only mode:</p>"
                    f"<p><a href='{portal}/checkin' style='display:inline-block;padding:12px 20px;background:#0d9488;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;'>Check In Now (Reset 30-Day Timer)</a></p>",
                    dry_run,
                )
                sent.add(threshold)
        state["warnings_sent"] = sorted(sent)

    save_state(state, dry_run)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Survey-Route Ops Dead-Man's Switch Watchdog")
    parser.add_argument("--dry-run", action="store_true", help="Simulate without modifying files or sending emails")
    args = parser.parse_args()
    run(dry_run=args.dry_run)
