# Survey-Route Backup Assistant — Plain-English Runbook

## What This Is
This is a private, email-verified assistant hosted on the Hostinger VPS so **Scott and Sheila Baber** can:
1. Check on Survey-Route sites, SPCC/inspection/LDAR due dates, and system health anytime (read-only mode).
2. Request **Emergency Full Access** if Israel is ever unreachable, unlocking full editing, database, and deployment capabilities after a 72-hour hold (or automatically if Israel misses a 30-day check-in).

## How Scott & Sheila Use It
1. Open the bookmarked link (e.g. `https://ops.survey-route.com`).
2. Enter your email address and click **Send Login Code**.
3. Type the 6-digit code from your email inbox.
4. You'll land directly in the chat screen:
   - **Left sidebar:** Your saved conversation threads.
   - **Main area:** Chat with **Survey-Route Assistant** in plain English.
5. If Israel cannot be reached and you need the assistant to make a real change, visit `/emergency` (link at the top of the portal or ask the assistant) and click **Request Emergency Full Access**.

## How Israel Manages It
- **Monthly Check-in:** Click the link in the reminder email (or visit `/checkin` while signed in) to reset the 30-day timer.
- **Cancel an Emergency Request:** Click the Veto link in the alert email (or visit `/veto`).
- **Relock After an Emergency:** Visit `/relock` or run `sudo /root/sr-ops-vault/relock.sh` on the VPS.

## System Architecture (For Ops / Continuity)
- **Public Entry:** Caddy (automatic HTTPS) → `auth-proxy` (`127.0.0.1:8080`)
- **Chat UI:** Open WebUI (`127.0.0.1:3000`, Docker) with `WEBUI_AUTH_TRUSTED_EMAIL_HEADER=X-Auth-Email`
- **AI Backend:** `agent-bridge` (`127.0.0.1:8001`, systemd `sr-ops-bridge.service` running as `sr-ops`)
- **Watchdog:** `/root/sr-ops-vault/watchdog.py` (root cron every 15 minutes; state in `/root/sr-ops-vault/state.json`)
- **Vault:** `/root/sr-ops-vault/admin.env` (`chmod 600`, `root:root` — unreachable by `sr-ops` until escalated)
