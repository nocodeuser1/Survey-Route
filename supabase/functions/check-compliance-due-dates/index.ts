import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export type LdarAlertType =
  | "ldar_initial_survey_due"
  | "ldar_survey_due"
  | "ldar_avo_due"
  | "ldar_leak_overdue"
  | "ldar_leak_due"
  | "ldar_dor_pending"
  | "ldar_site_plan_needed"
  | "ldar_daily_qa_missing"
  | "ldar_cert_expiring"
  | "ldar_annual_report_due";

interface LdarAlertItem {
  dedupeKey: string;
  ldarAlertType: LdarAlertType;
  isOverdue: boolean;
  facilityId: string | null;
  facilityName: string;
  stateCode: string | null;
  teamAssignment: string | null;
  subject: string;
  message: string;
  badgeLabel: string;
  dueDate: string;
  daysUntilDue: number;
  detailRows: Array<{ label: string; value: string; accent?: "danger" | "teal" }>;
  metadata: Record<string, unknown>;
}

interface SubFacilityEntry {
  id?: string;
  name?: string;
  frequency?: string;
  method?: string;
  last_survey_date?: string | null;
  next_survey_due?: string | null;
}

const FREQ_DUE_DAYS: Record<string, number> = {
  weekly: 7,
  monthly: 30,
  bi_monthly: 60,
  quarterly: 90,
  semi_annual: 180,
  annual: 365,
};

function addDaysIsoUtc(isoDate: string, days: number): string {
  const m = isoDate.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate.slice(0, 10);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return dt.toISOString().slice(0, 10);
}

function diffDaysFromTodayUtc(isoDate: string): number | null {
  if (!isoDate) return null;
  const datePart = isoDate.slice(0, 10);
  const match = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const targetMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const now = new Date();
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((targetMs - todayMs) / 86_400_000);
}

function getTodayIsoUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDayOfYearUtc(): number {
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), 0, 0);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((today - start) / 86_400_000);
}

function formatDueRelative(days: number): string {
  if (days < 0) {
    const abs = Math.abs(days);
    return abs === 1 ? "1 day overdue" : `${abs} days overdue`;
  }
  if (days === 0) return "Due today";
  if (days === 1) return "1 day remaining";
  return `${days} days remaining`;
}

function formatHumanDate(iso: string): string {
  const clean = iso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  return new Date(`${clean}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Deep link the app understands (see the deep-link effect in src/App.tsx). Signed-out users log in first. */
function appDeepLink(accountId: string, open: string, facilityId?: string | null): string {
  const url = new URL("https://survey-route.com/app");
  if (facilityId) url.searchParams.set("facility", facilityId);
  url.searchParams.set("open", open);
  url.searchParams.set("account", accountId);
  return url.toString();
}

function resolveEffectiveAvoFrequency(fac: {
  ldar_survey_frequency?: string | null;
  ldar_primary_method?: string | null;
  ldar_avo_frequency?: string | null;
  ldar_applicable_regulations?: string[] | null;
  ldar_regulation_schedule?: Array<{ survey_method?: string | null }> | null;
  first_prod_date?: string | null;
}): string | null {
  const freq = fac.ldar_survey_frequency || "quarterly";
  const primary = fac.ldar_primary_method || "OGI";
  if (freq === "exempt" || primary === "AVO") return null;

  const explicit = fac.ldar_avo_frequency;
  if (explicit === "none") return null;
  if (explicit && FREQ_DUE_DAYS[explicit]) return explicit;

  const regs = fac.ldar_applicable_regulations || [];
  if (regs.includes("NM OCD Rule 27")) return "monthly";

  const hasAvoInSchedule =
    Array.isArray(fac.ldar_regulation_schedule) &&
    fac.ldar_regulation_schedule.some(
      (item) => String(item?.survey_method || "").toUpperCase() === "AVO"
    );

  const isPostCutoff = Boolean(fac.first_prod_date && fac.first_prod_date.slice(0, 10) > "2022-12-06");
  if (
    regs.includes("EPA NSPS OOOOb") ||
    regs.includes("EPA EG OOOOc") ||
    (regs.length === 0 && isPostCutoff) ||
    hasAvoInSchedule
  ) {
    return "bi_monthly";
  }
  return null;
}

function renderLdarEmailHtml(alert: LdarAlertItem, accountId: string): string {
  const ctaUrl = alert.facilityId
    ? appDeepLink(accountId, alert.ldarAlertType.includes("leak") ? "ldar_leaks" : "ldar", alert.facilityId)
    : appDeepLink(accountId, "ldar_certs");
  const badgeBg = alert.isOverdue ? "#fee2e2" : "#ccfbf1";
  const badgeColor = alert.isOverdue ? "#991b1b" : "#0f766e";
  const ctaColor = alert.isOverdue ? "#dc2626" : "#0d9488";
  const rowsHtml = alert.detailRows
    .map(
      (r, idx) => `
      <tr>
        <td style="${idx < alert.detailRows.length - 1 ? "padding-bottom: 8px; " : ""}color: #6b7280; font-size: 14px;">${escapeHtml(r.label)}</td>
        <td style="${idx < alert.detailRows.length - 1 ? "padding-bottom: 8px; " : ""}color: ${
          r.accent === "danger" ? "#dc2626" : r.accent === "teal" ? "#0f766e" : "#111827"
        }; font-size: 14px; font-weight: ${r.accent ? "600" : "500"}; text-align: right;">${escapeHtml(r.value)}</td>
      </tr>`
    )
    .join("");

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(alert.subject)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f3f4f6;">
  <table role="presentation" style="width: 100%; border-collapse: collapse;">
    <tr>
      <td align="center" style="padding: 40px 0;">
        <table role="presentation" style="width: 600px; max-width: 100%; border-collapse: collapse; background-color: #ffffff; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06); overflow: hidden;">
          <tr>
            <td style="padding: 32px 40px; background-color: #0f172a; text-align: center;">
              <h1 style="margin: 0; color: #ffffff; font-size: 24px; font-weight: 600;">Survey-Route · LDAR</h1>
            </td>
          </tr>
          <tr>
            <td style="padding: 40px;">
              <div style="margin-bottom: 24px;">
                <span style="background-color: ${badgeBg}; color: ${badgeColor}; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em;">
                  ${escapeHtml(alert.badgeLabel)}
                </span>
              </div>
              <h2 style="margin: 0 0 16px; color: #111827; font-size: 20px; font-weight: 600; line-height: 1.4;">
                ${escapeHtml(alert.subject)}
              </h2>
              <p style="margin: 0 0 24px; color: #4b5563; font-size: 16px; line-height: 1.6;">
                ${escapeHtml(alert.message)}
              </p>
              <div style="background-color: #f9fafb; border-radius: 8px; padding: 24px; margin-bottom: 32px; border: 1px solid #e5e7eb;">
                <table style="width: 100%;">${rowsHtml}</table>
              </div>
              <a href="${escapeHtml(ctaUrl)}" style="display: block; width: 100%; background-color: ${ctaColor}; color: #ffffff; text-align: center; padding: 16px 0; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 16px;">
                ${alert.facilityId ? "Open This Facility" : "Open LDAR Certifications"}
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 40px; background-color: #f9fafb; border-top: 1px solid #e5e7eb; text-align: center;">
              <p style="margin: 0 0 8px; color: #6b7280; font-size: 12px;">
                You are receiving this LDAR compliance alert based on your Survey-Route notification preferences.
              </p>
              <p style="margin: 0 0 8px; color: #9ca3af; font-size: 11px;">
                Survey-Route is a scheduling and recordkeeping aid; operators remain responsible for verifying all EPA and state regulatory deadlines.
              </p>
              <p style="margin: 0; color: #9ca3af; font-size: 12px;">
                © ${new Date().getFullYear()} Survey-Route. All rights reserved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

function renderLdarDigestEmailHtml(accountName: string, items: LdarAlertItem[]): string {
  const overdueCount = items.filter((a) => a.isOverdue).length;
  const rows = items
    .map(
      (item) => `
      <tr>
        <td style="padding: 12px 10px; border-bottom: 1px solid #e5e7eb; font-size: 13px; color: #111827; font-weight: 600;">
          ${escapeHtml(item.facilityName)}
          <div style="font-weight: 400; color: #6b7280; font-size: 12px; margin-top: 2px;">${escapeHtml(item.badgeLabel)}</div>
        </td>
        <td style="padding: 12px 10px; border-bottom: 1px solid #e5e7eb; font-size: 13px; color: #374151;">
          ${escapeHtml(item.subject)}
        </td>
        <td style="padding: 12px 10px; border-bottom: 1px solid #e5e7eb; font-size: 13px; text-align: right; white-space: nowrap; font-weight: 600; color: ${
          item.isOverdue ? "#dc2626" : "#0f766e"
        };">
          ${escapeHtml(formatDueRelative(item.daysUntilDue))}
          <div style="font-weight: 400; color: #6b7280; font-size: 11px;">${escapeHtml(formatHumanDate(item.dueDate))}</div>
        </td>
      </tr>`
    )
    .join("");

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Daily LDAR Compliance Digest - ${escapeHtml(accountName)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f3f4f6;">
  <table role="presentation" style="width: 100%; border-collapse: collapse;">
    <tr>
      <td align="center" style="padding: 36px 12px;">
        <table role="presentation" style="width: 680px; max-width: 100%; border-collapse: collapse; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.08);">
          <tr>
            <td style="padding: 28px 36px; background-color: #0f172a; color: #ffffff;">
              <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #5eead4; font-weight: 700;">Daily LDAR Compliance Digest</div>
              <h1 style="margin: 6px 0 0; font-size: 22px; font-weight: 600;">${escapeHtml(accountName)} · ${items.length} Active Compliance Alert${items.length === 1 ? "" : "s"}</h1>
              ${overdueCount > 0 ? `<div style="margin-top: 6px; font-size: 13px; color: #fca5a5; font-weight: 600;">${overdueCount} overdue deadline${overdueCount === 1 ? "" : "s"} requiring immediate action</div>` : ""}
            </td>
          </tr>
          <tr>
            <td style="padding: 28px 36px;">
              <table style="width: 100%; border-collapse: collapse;">
                <thead>
                  <tr>
                    <th style="text-align: left; padding: 8px 10px; border-bottom: 2px solid #e5e7eb; font-size: 11px; text-transform: uppercase; color: #6b7280;">Facility / Scope</th>
                    <th style="text-align: left; padding: 8px 10px; border-bottom: 2px solid #e5e7eb; font-size: 11px; text-transform: uppercase; color: #6b7280;">Compliance Item</th>
                    <th style="text-align: right; padding: 8px 10px; border-bottom: 2px solid #e5e7eb; font-size: 11px; text-transform: uppercase; color: #6b7280;">Countdown</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
              <a href="https://survey-route.com" style="margin-top: 28px; display: block; width: 100%; background-color: ${overdueCount > 0 ? "#dc2626" : "#0d9488"}; color: #ffffff; text-align: center; padding: 14px 0; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px;">
                Open Survey-Route LDAR Workspace
              </a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

async function buildLdarAlertsForAccount(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  accountName: string,
  options?: { includePreviewUpcoming?: boolean }
): Promise<LdarAlertItem[]> {
  const alerts: LdarAlertItem[] = [];
  const includePreview = Boolean(options?.includePreviewUpcoming);
  const todayIso = getTodayIsoUtc();
  const dayOfYear = getDayOfYearUtc();

  // 1. Facilities (Primary OGI/Instrument clock, 90-day Initial Startup, Secondary 60d/30d AVO, Sub-facilities, and Quad O-b Site Plans)
  const { data: facilities, error: facErr } = await supabase
    .from("facilities")
    .select(
      "id, name, status, state_code, team_assignment, first_prod_date, ldar_startup_date, ldar_last_survey_date, ldar_next_survey_due, ldar_survey_frequency, ldar_primary_method, ldar_avo_frequency, ldar_last_avo_date, ldar_next_avo_due, ldar_applicable_regulations, ldar_regulation_schedule, ldar_site_plan_completed, ldar_site_plan_url, ldar_observation_path_completed, ldar_observation_path_data, ldar_planned_shutdown_date, ldar_equipment_inventory"
    )
    .eq("account_id", accountId);

  if (facErr) {
    console.warn(`[LDAR] Skipping LDAR facility check for ${accountId}:`, facErr.message);
    return alerts;
  }

  const facilityMap = new Map<
    string,
    {
      id: string;
      name: string;
      status: string | null;
      state_code: string | null;
      team_assignment: string | null;
      planned_shutdown_date: string | null;
    }
  >();

  let oooobReportCount = 0;
  let ooooaReportCount = 0;
  let subpartWReportCount = 0;

  for (const fac of facilities || []) {
    const facName = fac.name || "Facility";
    const stateCode = fac.state_code ? String(fac.state_code).toUpperCase() : null;
    const teamStr = fac.team_assignment != null ? String(fac.team_assignment) : null;

    facilityMap.set(fac.id, {
      id: fac.id,
      name: facName,
      status: fac.status ?? null,
      state_code: stateCode,
      team_assignment: teamStr,
      planned_shutdown_date: fac.ldar_planned_shutdown_date ?? null,
    });

    const regs: string[] = Array.isArray(fac.ldar_applicable_regulations)
      ? fac.ldar_applicable_regulations
      : [];
    const isPostCutoff = Boolean(fac.first_prod_date && String(fac.first_prod_date).slice(0, 10) > "2022-12-06");
    const isOooob = regs.includes("EPA NSPS OOOOb") || (regs.length === 0 && isPostCutoff);
    const isOoooa = regs.includes("EPA NSPS OOOOa");

    // Sold facilities that conducted surveys remain in annual EPA report counts
    if (fac.status !== "sold" || Boolean(fac.ldar_last_survey_date)) {
      if (isOooob) oooobReportCount++;
      if (isOoooa) ooooaReportCount++;
      if (regs.includes("EPA Subpart W") || isOooob || isOoooa || Boolean(fac.ldar_last_survey_date)) {
        subpartWReportCount++;
      }
    }

    if (fac.status === "sold" || fac.status === "shut_in") {
      continue;
    }

    const freq = fac.ldar_survey_frequency || "quarterly";
    const primaryMethod = fac.ldar_primary_method || "OGI";

    if (freq !== "exempt") {
      // A) 90-Day Initial Startup Survey vs Routine Primary Survey
      const startupAnchor: string | null =
        fac.ldar_startup_date || (isPostCutoff ? fac.first_prod_date : null);
      const isInitialWindow = !fac.ldar_last_survey_date && Boolean(startupAnchor);

      let primaryDue: string | null = fac.ldar_next_survey_due ?? null;
      if (!primaryDue && fac.ldar_last_survey_date && FREQ_DUE_DAYS[freq]) {
        primaryDue = addDaysIsoUtc(fac.ldar_last_survey_date, FREQ_DUE_DAYS[freq]);
      } else if (!primaryDue && isInitialWindow && startupAnchor) {
        primaryDue = addDaysIsoUtc(startupAnchor, 90);
      }

      if (primaryDue) {
        const days = diffDaysFromTodayUtc(primaryDue);
        if (days !== null) {
          const isOverdue = days < 0;
          const milestones = isInitialWindow ? [45, 30, 14, 7, 3, 1, 0] : [30, 14, 7, 1, 0];
          const shouldNotify =
            (includePreview && days <= 45) ||
            milestones.includes(days) ||
            (isOverdue && (Math.abs(days) === 1 || Math.abs(days) % 7 === 0));

          if (shouldNotify) {
            const dueStr = formatHumanDate(primaryDue);
            const rel = formatDueRelative(days);
            const alertType: LdarAlertType = isInitialWindow
              ? "ldar_initial_survey_due"
              : "ldar_survey_due";

            alerts.push({
              dedupeKey: `${alertType}:${fac.id}:${primaryDue.slice(0, 10)}:${days}`,
              ldarAlertType: alertType,
              isOverdue,
              facilityId: fac.id,
              facilityName: facName,
              stateCode,
              teamAssignment: teamStr,
              badgeLabel: isInitialWindow
                ? isOverdue
                  ? "Initial 90d Survey Overdue"
                  : "Initial 90d Startup Survey"
                : isOverdue
                  ? `LDAR ${primaryMethod} Overdue`
                  : `LDAR ${primaryMethod} Due`,
              subject: isInitialWindow
                ? isOverdue
                  ? `OVERDUE Initial 90-Day Startup Survey (${Math.abs(days)}d) - ${facName}`
                  : `Initial 90-Day Startup Survey (${rel}) - ${facName}`
                : isOverdue
                  ? `LDAR ${primaryMethod} Survey Overdue (${Math.abs(days)}d) - ${facName}`
                  : `LDAR ${primaryMethod} Survey Reminder (${rel}) - ${facName}`,
              message: isInitialWindow
                ? `New facility ${facName} (startup ${formatHumanDate(startupAnchor!)}) requires its initial 90-day ${primaryMethod} leak survey by ${dueStr} (${rel}) under 40 CFR 60.5397b.`
                : `The scheduled ${freq.replace("_", "-")} ${primaryMethod} survey for ${facName} is ${isOverdue ? `${rel} (was due ${dueStr})` : `due on ${dueStr} (${rel})`}.`,
              dueDate: primaryDue.slice(0, 10),
              daysUntilDue: days,
              detailRows: [
                { label: "Facility", value: facName },
                ...(stateCode ? [{ label: "State", value: stateCode }] : []),
                {
                  label: "Requirement",
                  value: isInitialWindow
                    ? `Initial 90-Day Startup (${primaryMethod})`
                    : `${freq.replace("_", "-")} ${primaryMethod}`,
                },
                { label: "Hard Due Date", value: dueStr },
                { label: "Countdown", value: rel, accent: isOverdue ? "danger" : "teal" },
              ],
              metadata: {
                category: "ldar",
                ldar_alert_type: alertType,
                facility_name: facName,
                state_code: stateCode,
                survey_method: primaryMethod,
                due_date: primaryDue.slice(0, 10),
                days_until_due: days,
              },
            });
          }
        }
      }

      // B) Secondary Bi-Monthly (60d) / Monthly (30d) AVO Walk-Around Clock
      const effAvoFreq = resolveEffectiveAvoFrequency(fac);
      if (effAvoFreq && FREQ_DUE_DAYS[effAvoFreq]) {
        const avoAnchor =
          fac.ldar_last_avo_date && fac.ldar_last_survey_date
            ? fac.ldar_last_avo_date > fac.ldar_last_survey_date
              ? fac.ldar_last_avo_date
              : fac.ldar_last_survey_date
            : fac.ldar_last_avo_date || fac.ldar_last_survey_date || null;
        const avoDue: string | null =
          fac.ldar_next_avo_due ||
          (avoAnchor ? addDaysIsoUtc(avoAnchor, FREQ_DUE_DAYS[effAvoFreq]) : null);

        if (avoDue) {
          const avoDays = diffDaysFromTodayUtc(avoDue);
          if (avoDays !== null) {
            const isOverdue = avoDays < 0;
            const shouldNotify =
              (includePreview && avoDays <= 30) ||
              [14, 7, 3, 1, 0].includes(avoDays) ||
              (isOverdue && (Math.abs(avoDays) === 1 || Math.abs(avoDays) % 7 === 0));

            if (shouldNotify) {
              const dueStr = formatHumanDate(avoDue);
              const rel = formatDueRelative(avoDays);
              const freqDaysLabel = `${FREQ_DUE_DAYS[effAvoFreq]}-Day AVO`;
              alerts.push({
                dedupeKey: `ldar_avo:${fac.id}:${avoDue.slice(0, 10)}:${avoDays}`,
                ldarAlertType: "ldar_avo_due",
                isOverdue,
                facilityId: fac.id,
                facilityName: facName,
                stateCode,
                teamAssignment: teamStr,
                badgeLabel: isOverdue ? `${freqDaysLabel} Overdue` : `${freqDaysLabel} Due`,
                subject: isOverdue
                  ? `${freqDaysLabel} Walk-Around Overdue (${Math.abs(avoDays)}d) - ${facName}`
                  : `${freqDaysLabel} Walk-Around Reminder (${rel}) - ${facName}`,
                message: `The ${effAvoFreq.replace("_", "-")} AVO walk-around inspection (thief hatches, seals, audible/visual/olfactory check) for ${facName} is ${
                  isOverdue ? `${rel} (was due ${dueStr})` : `due on ${dueStr} (${rel})`
                }.`,
                dueDate: avoDue.slice(0, 10),
                daysUntilDue: avoDays,
                detailRows: [
                  { label: "Facility", value: facName },
                  ...(stateCode ? [{ label: "State", value: stateCode }] : []),
                  { label: "Inspection Type", value: `${freqDaysLabel} Walk-Around` },
                  { label: "Due Date", value: dueStr },
                  { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
                ],
                metadata: {
                  category: "ldar",
                  ldar_alert_type: "ldar_avo_due",
                  facility_name: facName,
                  state_code: stateCode,
                  survey_method: "AVO",
                  due_date: avoDue.slice(0, 10),
                  days_until_due: avoDays,
                },
              });
            }
          }
        }
      }

      // C) Sub-Facility Split Schedules (e.g. Monthly Compressors / Closed Vent Systems)
      const inv = fac.ldar_equipment_inventory as { sub_facilities?: SubFacilityEntry[] } | null;
      if (inv && !Array.isArray(inv) && Array.isArray(inv.sub_facilities)) {
        for (const sub of inv.sub_facilities) {
          const subFreq = sub.frequency || freq;
          if (!sub.name || subFreq === "exempt") continue;
          const subMethod = sub.method || primaryMethod;
          const subDue =
            sub.next_survey_due ||
            (sub.last_survey_date && FREQ_DUE_DAYS[subFreq]
              ? addDaysIsoUtc(sub.last_survey_date, FREQ_DUE_DAYS[subFreq])
              : null);
          if (!subDue) continue;
          const subDays = diffDaysFromTodayUtc(subDue);
          if (subDays === null) continue;
          const isOverdue = subDays < 0;
          const shouldNotify =
            (includePreview && subDays <= 30) ||
            [14, 7, 3, 1, 0].includes(subDays) ||
            (isOverdue && (Math.abs(subDays) === 1 || Math.abs(subDays) % 7 === 0));
          if (!shouldNotify) continue;

          const dueStr = formatHumanDate(subDue);
          const rel = formatDueRelative(subDays);
          const subKey = sub.id || sub.name.trim().toLowerCase();
          alerts.push({
            dedupeKey: `ldar_sub:${fac.id}:${subKey}:${subDue.slice(0, 10)}:${subDays}`,
            ldarAlertType: "ldar_survey_due",
            isOverdue,
            facilityId: fac.id,
            facilityName: `${facName} · ${sub.name}`,
            stateCode,
            teamAssignment: teamStr,
            badgeLabel: isOverdue ? "Sub-Facility Survey Overdue" : "Sub-Facility Survey Due",
            subject: isOverdue
              ? `OVERDUE ${sub.name} (${subMethod}) at ${facName} (${Math.abs(subDays)}d)`
              : `${sub.name} (${subMethod}) Due (${rel}) - ${facName}`,
            message: `Sub-facility "${sub.name}" (${subFreq.replace("_", "-")} ${subMethod}) at ${facName} is ${
              isOverdue ? `${rel} (was due ${dueStr})` : `due on ${dueStr} (${rel})`
            }.`,
            dueDate: subDue.slice(0, 10),
            daysUntilDue: subDays,
            detailRows: [
              { label: "Facility", value: facName },
              { label: "Sub-Facility", value: `${sub.name} (${subMethod})` },
              { label: "Due Date", value: dueStr },
              { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
            ],
            metadata: {
              category: "ldar",
              ldar_alert_type: "ldar_survey_due",
              facility_name: facName,
              sub_facility_name: sub.name,
              state_code: stateCode,
              due_date: subDue.slice(0, 10),
              days_until_due: subDays,
            },
          });
        }
      }

      // D) Required Quad O-b LDAR Site Plan & Observation Path Check (40 CFR 60.5397b(b)-(d))
      const requiresSitePlan =
        (isPostCutoff || regs.includes("EPA NSPS OOOOb")) &&
        Boolean(fac.first_prod_date || fac.ldar_startup_date || fac.ldar_last_survey_date);
      const hasSitePlan = Boolean(fac.ldar_site_plan_completed || fac.ldar_site_plan_url);
      const pathData = fac.ldar_observation_path_data as { annotated_pdf_url?: string | null } | null;
      const hasObsPath = Boolean(
        fac.ldar_observation_path_completed ||
          pathData?.annotated_pdf_url ||
          fac.ldar_site_plan_completed
      );

      if (requiresSitePlan && (!hasSitePlan || !hasObsPath)) {
        const planDeadline =
          primaryDue ||
          (startupAnchor ? addDaysIsoUtc(startupAnchor, 90) : todayIso);
        const planDays = diffDaysFromTodayUtc(planDeadline) ?? 0;
        const missingWhat = !hasSitePlan
          ? "LDAR Site Plan & Observation Path"
          : "Annotated Observation Walking Path";
        const shouldNotify =
          includePreview ||
          [30, 14, 7, 1, 0].includes(planDays) ||
          (planDays < 0 && dayOfYear % 14 === 0);

        if (shouldNotify) {
          const isOverdue = Boolean(fac.ldar_last_survey_date) || planDays < 0;
          alerts.push({
            dedupeKey: `ldar_plan:${fac.id}:${todayIso}`,
            ldarAlertType: "ldar_site_plan_needed",
            isOverdue,
            facilityId: fac.id,
            facilityName: facName,
            stateCode,
            teamAssignment: teamStr,
            badgeLabel: "Quad O-b Site Plan Needed",
            subject: `Missing Quad O-b ${missingWhat} - ${facName}`,
            message: `${facName} is subject to EPA NSPS OOOOb (40 CFR 60.5397b) and does not yet have a completed ${missingWhat} on file in Survey-Route.`,
            dueDate: planDeadline.slice(0, 10),
            daysUntilDue: planDays,
            detailRows: [
              { label: "Facility", value: facName },
              ...(stateCode ? [{ label: "State", value: stateCode }] : []),
              { label: "Missing Record", value: missingWhat, accent: "danger" },
              { label: "Regulation", value: "40 CFR 60.5397b(b)–(d)" },
            ],
            metadata: {
              category: "ldar",
              ldar_alert_type: "ldar_site_plan_needed",
              facility_name: facName,
              state_code: stateCode,
              due_date: planDeadline.slice(0, 10),
              days_until_due: planDays,
            },
          });
        }
      }
    }
  }

  // 2. Open LDAR Leaks (FAAR, Final Repair, Re-Monitor Confirmation, Pending DOR Sign-Off, Extended DOR Shutdown)
  const { data: openLeaks, error: leaksErr } = await supabase
    .from("ldar_leaks")
    .select(
      "id, facility_id, leak_tag_id, component_type, equipment_unit, status, dor_status, first_attempt_date, faar_due_date, final_repair_due_date, confirmation_due_date, dor_extended_due_date"
    )
    .eq("account_id", accountId)
    .neq("status", "repaired");

  if (leaksErr) {
    console.warn(`[LDAR] Skipping LDAR leaks check for ${accountId}:`, leaksErr.message);
  } else {
    for (const leak of openLeaks || []) {
      const parentFac = facilityMap.get(leak.facility_id);
      if (parentFac?.status === "sold" || parentFac?.status === "shut_in") {
        continue;
      }

      let stage = "";
      let dueDate: string | null = null;
      let reminderDays: number[] = [];
      let dailyOverdue = false;
      let explicitAlertType: LdarAlertType | null = null;

      if (leak.status === "dor_pending" || leak.dor_status === "pending") {
        stage = "DOR Admin Sign-Off Needed Before Repair Deadline";
        dueDate = leak.final_repair_due_date || leak.faar_due_date;
        reminderDays = [7, 5, 3, 1, 0];
        dailyOverdue = true;
        explicitAlertType = "ldar_dor_pending";
      } else if (leak.status === "dor_approved" && (leak.dor_extended_due_date || parentFac?.planned_shutdown_date)) {
        stage = "Delay of Repair (DOR) Shutdown Deadline";
        const ext = leak.dor_extended_due_date;
        const fsd = parentFac?.planned_shutdown_date;
        dueDate = ext && fsd ? (fsd < ext ? fsd : ext) : ext || fsd || null;
        reminderDays = [30, 14, 7, 1, 0];
      } else if (leak.status === "pending_confirmation" && leak.confirmation_due_date) {
        stage = "Re-Monitor Repair Verification";
        dueDate = leak.confirmation_due_date;
        reminderDays = [5, 3, 1, 0];
      } else if (leak.status === "detected" && !leak.first_attempt_date && leak.faar_due_date) {
        stage = "First Attempt at Repair (FAAR)";
        dueDate = leak.faar_due_date;
        reminderDays = [5, 3, 1, 0];
        dailyOverdue = true;
      } else if (leak.final_repair_due_date) {
        stage = "Final Repair Deadline";
        dueDate = leak.final_repair_due_date;
        reminderDays = [7, 5, 3, 1, 0];
      }

      if (!dueDate) continue;
      const days = diffDaysFromTodayUtc(dueDate);
      if (days === null) continue;

      const isOverdue = days < 0;
      const shouldNotify =
        includePreview ||
        reminderDays.includes(days) ||
        (isOverdue && (dailyOverdue || Math.abs(days) <= 3 || Math.abs(days) % 7 === 0));

      if (!shouldNotify) continue;

      const facName = parentFac?.name || "Facility";
      const stateCode = parentFac?.state_code ?? null;
      const dueStr = formatHumanDate(dueDate);
      const rel = formatDueRelative(days);
      const alertType: LdarAlertType =
        explicitAlertType ?? (isOverdue ? "ldar_leak_overdue" : "ldar_leak_due");

      alerts.push({
        dedupeKey: `ldar_leak:${leak.id}:${stage}:${dueDate.slice(0, 10)}:${days}`,
        ldarAlertType: alertType,
        isOverdue,
        facilityId: leak.facility_id,
        facilityName: facName,
        stateCode,
        teamAssignment: parentFac?.team_assignment ?? null,
        badgeLabel:
          explicitAlertType === "ldar_dor_pending"
            ? "DOR Approval Required"
            : isOverdue
              ? "LDAR Leak Overdue"
              : "LDAR Leak Deadline",
        subject: isOverdue
          ? `OVERDUE ${stage}: Leak ${leak.leak_tag_id} at ${facName}`
          : `${stage} (${rel}): Leak ${leak.leak_tag_id} at ${facName}`,
        message: `Leak ${leak.leak_tag_id} (${leak.component_type}${leak.equipment_unit ? ` · ${leak.equipment_unit}` : ""}) at ${facName} has a ${stage} date of ${dueStr} (${rel}).`,
        dueDate: dueDate.slice(0, 10),
        daysUntilDue: days,
        detailRows: [
          { label: "Facility", value: facName },
          ...(stateCode ? [{ label: "State", value: stateCode }] : []),
          { label: "Leak Tag", value: `${leak.leak_tag_id} (${leak.component_type})` },
          { label: "Milestone", value: stage },
          { label: "Due Date", value: dueStr },
          { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
        ],
        metadata: {
          category: "ldar",
          ldar_alert_type: alertType,
          facility_name: facName,
          state_code: stateCode,
          leak_id: leak.id,
          leak_tag_id: leak.leak_tag_id,
          stage,
          due_date: dueDate.slice(0, 10),
          days_until_due: days,
        },
      });
    }
  }

  // 3. Recent OGI / Appendix K Surveys Missing Daily Camera QA Verification (40 CFR 60.5397b / Appendix K)
  const sevenDaysAgoIso = addDaysIsoUtc(todayIso, -7);
  const { data: missingQaSurveys, error: qaErr } = await supabase
    .from("ldar_surveys")
    .select("id, facility_id, survey_date, survey_method, inspector_name, camera_model")
    .eq("account_id", accountId)
    .eq("status", "completed")
    .eq("daily_qa_completed", false)
    .in("survey_method", ["OGI", "Appendix K OGI"])
    .gte("survey_date", sevenDaysAgoIso);

  if (!qaErr && missingQaSurveys) {
    for (const sv of missingQaSurveys) {
      const parentFac = facilityMap.get(sv.facility_id);
      if (parentFac?.status === "sold") continue;
      const daysSince = Math.abs(diffDaysFromTodayUtc(sv.survey_date) ?? 0);
      const shouldNotify = includePreview || [0, 1, 3, 7].includes(daysSince);
      if (!shouldNotify) continue;

      const facName = parentFac?.name || "Facility";
      const stateCode = parentFac?.state_code ?? null;
      const svDateStr = formatHumanDate(sv.survey_date);

      alerts.push({
        dedupeKey: `ldar_qa:${sv.id}:${daysSince}`,
        ldarAlertType: "ldar_daily_qa_missing",
        isOverdue: true,
        facilityId: sv.facility_id,
        facilityName: facName,
        stateCode,
        teamAssignment: parentFac?.team_assignment ?? null,
        badgeLabel: "Daily Camera QA Missing",
        subject: `Daily OGI Camera QA Unverified - ${facName} (${svDateStr})`,
        message: `A completed ${sv.survey_method} survey at ${facName} on ${svDateStr} (Inspector: ${sv.inspector_name || "Unlisted"}) was saved without Daily OGI Camera QA verification checked.`,
        dueDate: sv.survey_date.slice(0, 10),
        daysUntilDue: -daysSince,
        detailRows: [
          { label: "Facility", value: facName },
          { label: "Survey Date", value: svDateStr },
          { label: "Inspector", value: sv.inspector_name || "Unlisted" },
          { label: "Camera", value: sv.camera_model || sv.survey_method },
          { label: "Action Needed", value: "Verify Daily Camera QA Check", accent: "danger" },
        ],
        metadata: {
          category: "ldar",
          ldar_alert_type: "ldar_daily_qa_missing",
          facility_name: facName,
          state_code: stateCode,
          survey_id: sv.id,
          due_date: sv.survey_date.slice(0, 10),
          days_until_due: -daysSince,
        },
      });
    }
  }

  // 4. OGI Cameras, Method 21 Analyzers, Calibration Gas & Inspector Certifications
  const { data: certs, error: certsErr } = await supabase
    .from("ldar_equipment_certifications")
    .select("id, item_category, name, model, serial_number, assigned_to, expiration_date, status")
    .eq("account_id", accountId)
    .neq("status", "maintenance")
    .not("expiration_date", "is", null);

  if (certsErr) {
    console.warn(`[LDAR] Skipping equipment cert check for ${accountId}:`, certsErr.message);
  } else {
    for (const cert of certs || []) {
      if (!cert.expiration_date) continue;
      const days = diffDaysFromTodayUtc(cert.expiration_date);
      if (days === null) continue;

      const isOverdue = days < 0;
      const shouldNotify =
        (includePreview && days <= 45) ||
        [30, 14, 7, 1, 0].includes(days) ||
        (isOverdue && (Math.abs(days) === 1 || Math.abs(days) % 7 === 0));

      if (!shouldNotify) continue;

      const dueStr = formatHumanDate(cert.expiration_date);
      const rel = formatDueRelative(days);
      const label = [cert.name, cert.model, cert.serial_number ? `#${cert.serial_number}` : ""]
        .filter(Boolean)
        .join(" ");

      alerts.push({
        dedupeKey: `ldar_cert:${cert.id}:${cert.expiration_date.slice(0, 10)}:${days}`,
        ldarAlertType: "ldar_cert_expiring",
        isOverdue,
        facilityId: null,
        facilityName: label,
        stateCode: null,
        teamAssignment: null,
        badgeLabel: isOverdue ? "LDAR Certification Expired" : "LDAR Certification Expiring",
        subject: isOverdue
          ? `Expired LDAR Equipment/Cert: ${label}`
          : `LDAR Equipment/Cert Expiring (${rel}): ${label}`,
        message: `${label}${cert.assigned_to ? ` (assigned to ${cert.assigned_to})` : ""} ${
          isOverdue ? `expired on ${dueStr}` : `expires on ${dueStr}`
        } (${rel}).`,
        dueDate: cert.expiration_date.slice(0, 10),
        daysUntilDue: days,
        detailRows: [
          { label: "Item", value: label },
          { label: "Category", value: cert.item_category || "certification" },
          ...(cert.assigned_to ? [{ label: "Assigned To", value: cert.assigned_to }] : []),
          { label: "Expiration Date", value: dueStr },
          { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
        ],
        metadata: {
          category: "ldar",
          ldar_alert_type: "ldar_cert_expiring",
          equipment_id: cert.id,
          equipment_name: label,
          due_date: cert.expiration_date.slice(0, 10),
          days_until_due: days,
        },
      });
    }
  }

  // 5. Annual EPA Regulatory Filing Deadlines (Subpart W Mar 31 · NSPS OOOOb Aug 4 · NSPS OOOOa Oct 30)
  const currentYear = Number(todayIso.slice(0, 4)) || new Date().getUTCFullYear();
  const resolveAnnualWindow = (mmdd: string) => {
    let dueIso = `${currentYear}-${mmdd}`;
    let days = diffDaysFromTodayUtc(dueIso) ?? 0;
    let dueYear = currentYear;
    if (days < -14) {
      dueYear = currentYear + 1;
      dueIso = `${dueYear}-${mmdd}`;
      days = diffDaysFromTodayUtc(dueIso) ?? 0;
    }
    return { dueIso, days, dueYear };
  };

  const subW = resolveAnnualWindow("03-31");
  const oooobFiling = resolveAnnualWindow("08-04");
  const ooooaFiling = resolveAnnualWindow("10-30");

  const annualCandidates = [
    {
      key: "subpart_w",
      applies: subpartWReportCount > 0,
      count: subpartWReportCount,
      title: "EPA Subpart W Annual GHG Report",
      portal: "EPA e-GGRT (40 CFR 98 Subpart W)",
      period: `Jan 1 – Dec 31, ${subW.dueYear - 1}`,
      ...subW,
    },
    {
      key: "cedri_oooob",
      applies: oooobReportCount > 0,
      count: oooobReportCount,
      title: "EPA NSPS OOOOb Annual CEDRI Report",
      portal: "EPA CDX / CEDRI (40 CFR 60.5420b)",
      period: `May 7, ${oooobFiling.dueYear - 1} – May 6, ${oooobFiling.dueYear}`,
      ...oooobFiling,
    },
    {
      key: "cedri_ooooa",
      applies: ooooaReportCount > 0,
      count: ooooaReportCount,
      title: "EPA NSPS OOOOa Annual CEDRI Report",
      portal: "EPA CDX / CEDRI (40 CFR 60.5420a)",
      period: `Aug 2, ${ooooaFiling.dueYear - 1} – Aug 1, ${ooooaFiling.dueYear}`,
      ...ooooaFiling,
    },
  ];

  for (const filing of annualCandidates) {
    if (!filing.applies) continue;
    const isOverdue = filing.days < 0;
    const shouldNotify =
      (includePreview && filing.days <= 60) ||
      [60, 30, 14, 7, 3, 1, 0].includes(filing.days) ||
      (isOverdue && [1, 7, 14].includes(Math.abs(filing.days)));
    if (!shouldNotify) continue;

    const dueStr = formatHumanDate(filing.dueIso);
    const rel = formatDueRelative(filing.days);
    alerts.push({
      dedupeKey: `ldar_filing:${accountId}:${filing.key}:${filing.dueIso}:${filing.days}`,
      ldarAlertType: "ldar_annual_report_due",
      isOverdue,
      facilityId: null,
      facilityName: `${accountName} · ${filing.title}`,
      stateCode: null,
      teamAssignment: null,
      badgeLabel: isOverdue ? "EPA Annual Filing Overdue" : "EPA Annual Filing Reminder",
      subject: isOverdue
        ? `OVERDUE ${filing.title} (${Math.abs(filing.days)}d) - ${accountName}`
        : `${filing.title} Due ${dueStr} (${rel})`,
      message: `${filing.title} covering ${filing.period} (${filing.count} applicable facilities, including any divested pads with period history) is due via ${filing.portal} on ${dueStr}. Export the pre-formatted workbook directly from Survey-Route → LDAR Reports.`,
      dueDate: filing.dueIso,
      daysUntilDue: filing.days,
      detailRows: [
        { label: "Filing", value: filing.title },
        { label: "Portal & Rule", value: filing.portal },
        { label: "Reporting Period", value: filing.period },
        { label: "Facilities in Scope", value: String(filing.count) },
        { label: "Filing Deadline", value: `${dueStr} (${rel})`, accent: isOverdue ? "danger" : "teal" },
      ],
      metadata: {
        category: "ldar",
        ldar_alert_type: "ldar_annual_report_due",
        filing_key: filing.key,
        reporting_period: filing.period,
        due_date: filing.dueIso,
        days_until_due: filing.days,
      },
    });
  }

  alerts.sort((a, b) => a.daysUntilDue - b.daysUntilDue);
  return alerts;
}

interface UserAccountAccessScope {
  isAdminOrOwner: boolean;
  teamAssignment: string | null;
  allowedStatesUpper: Set<string> | null;
  allowedModes: Set<string> | null;
}

async function buildAccountUserAccessMap(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  agencyId: string | null
): Promise<Map<string, UserAccountAccessScope>> {
  const scopeByAuthId = new Map<string, UserAccountAccessScope>();

  // Resolve agency owner + co-owners (always unrestricted admins across all states/modes)
  const adminAuthIds = new Set<string>();
  if (agencyId) {
    const [{ data: agencyRow }, { data: coOwnerRows }] = await Promise.all([
      supabase.from("agencies").select("owner_email").eq("id", agencyId).maybeSingle(),
      supabase.from("agency_co_owners").select("user_id").eq("agency_id", agencyId),
    ]);

    if (agencyRow?.owner_email) {
      const { data: ownerUsers } = await supabase
        .from("users")
        .select("auth_user_id")
        .ilike("email", agencyRow.owner_email);
      for (const ou of ownerUsers || []) {
        if (ou.auth_user_id) adminAuthIds.add(String(ou.auth_user_id));
      }
    }

    const coOwnerProfileIds = (coOwnerRows || []).map((r) => r.user_id).filter(Boolean);
    if (coOwnerProfileIds.length > 0) {
      const { data: coProfiles } = await supabase
        .from("users")
        .select("auth_user_id")
        .in("id", coOwnerProfileIds);
      for (const cp of coProfiles || []) {
        if (cp.auth_user_id) adminAuthIds.add(String(cp.auth_user_id));
      }
    }
  }

  for (const adminId of adminAuthIds) {
    scopeByAuthId.set(adminId, {
      isAdminOrOwner: true,
      teamAssignment: null,
      allowedStatesUpper: null,
      allowedModes: null,
    });
  }

  // Load account_users memberships and map public.users.id -> auth_user_id
  const { data: memberships } = await supabase
    .from("account_users")
    .select("user_id, role, team_assignment, allowed_states, allowed_modes")
    .eq("account_id", accountId);

  const profileIds = Array.from(
    new Set((memberships || []).map((m) => m.user_id).filter(Boolean))
  );
  if (profileIds.length > 0) {
    const { data: profiles } = await supabase
      .from("users")
      .select("id, auth_user_id")
      .in("id", profileIds);
    const authByProfileId = new Map<string, string>();
    for (const p of profiles || []) {
      if (p.id && p.auth_user_id) {
        authByProfileId.set(String(p.id), String(p.auth_user_id));
      }
    }

    for (const m of memberships || []) {
      const authId = authByProfileId.get(String(m.user_id));
      if (!authId) continue;
      const isAdmin = adminAuthIds.has(authId) || m.role === "account_admin";
      const statesArr = Array.isArray(m.allowed_states) ? m.allowed_states : null;
      const modesArr = Array.isArray(m.allowed_modes) ? m.allowed_modes : null;

      scopeByAuthId.set(authId, {
        isAdminOrOwner: isAdmin,
        teamAssignment: m.team_assignment != null ? String(m.team_assignment) : null,
        allowedStatesUpper:
          !isAdmin && statesArr
            ? new Set(statesArr.map((s: string) => String(s).trim().toUpperCase()).filter(Boolean))
            : null,
        allowedModes:
          !isAdmin && modesArr
            ? new Set(modesArr.map((k: string) => String(k).trim()).filter(Boolean))
            : null,
      });
    }
  }

  return scopeByAuthId;
}

function userCanReceiveScopedAlert(
  accessMap: Map<string, UserAccountAccessScope>,
  authUserId: string,
  requiredMode: "ldar" | "spcc_plan" | "spcc_inspection",
  facilityStateCode: string | null
): boolean {
  const scope = accessMap.get(String(authUserId));
  // If user has no membership row and isn't an agency owner/co-owner, deny access
  if (!scope) return false;
  if (scope.isAdminOrOwner) return true;
  if (scope.allowedModes && !scope.allowedModes.has(requiredMode)) {
    return false;
  }
  if (scope.allowedStatesUpper && facilityStateCode) {
    if (!scope.allowedStatesUpper.has(facilityStateCode.trim().toUpperCase())) {
      return false;
    }
  }
  return true;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let reqBody: {
      dryRun?: boolean;
      includePreviewUpcoming?: boolean;
      accountId?: string;
    } = {};
    try {
      reqBody = await req.json();
    } catch {
      reqBody = {};
    }

    // Authenticated dry-run preview mode for a single account (zero emails or DB writes)
    if (reqBody?.dryRun && reqBody?.accountId) {
      const targetAccountId = String(reqBody.accountId);
      const authHeader = req.headers.get("Authorization") || "";
      const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();

      const { data: acctRow, error: acctErr } = await supabase
        .from("accounts")
        .select("id, account_name, agency_id")
        .eq("id", targetAccountId)
        .maybeSingle();

      if (acctErr || !acctRow) {
        return new Response(JSON.stringify({ error: "Account not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const accessMap = await buildAccountUserAccessMap(
        supabase,
        acctRow.id,
        acctRow.agency_id ?? null
      );

      let callerScope: UserAccountAccessScope | null = null;
      if (bearerToken === supabaseServiceKey) {
        callerScope = {
          isAdminOrOwner: true,
          teamAssignment: null,
          allowedStatesUpper: null,
          allowedModes: null,
        };
      } else {
        const { data: authData, error: callerErr } = await supabase.auth.getUser(bearerToken);
        if (callerErr || !authData?.user) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const scope = accessMap.get(authData.user.id);
        if (!scope || (!scope.isAdminOrOwner && scope.allowedModes && !scope.allowedModes.has("ldar"))) {
          return new Response(JSON.stringify({ error: "Forbidden" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        callerScope = scope;
      }

      const rawAlerts = await buildLdarAlertsForAccount(
        supabase,
        acctRow.id,
        acctRow.account_name || "Account",
        { includePreviewUpcoming: Boolean(reqBody.includePreviewUpcoming) }
      );
      const filteredAlerts = rawAlerts.filter((a) => {
        if (callerScope?.isAdminOrOwner) return true;
        if (callerScope?.allowedStatesUpper && a.stateCode) {
          return callerScope.allowedStatesUpper.has(a.stateCode.toUpperCase());
        }
        return true;
      });

      return new Response(
        JSON.stringify({
          success: true,
          dryRun: true,
          accountId: acctRow.id,
          alertsCount: filteredAlerts.length,
          alerts: filteredAlerts,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is not configured");
    }

    console.log("Starting compliance due dates check (SPCC + 10-Rule LDAR Engine)...");

    const { data: accounts, error: accountsError } = await supabase
      .from("accounts")
      .select("id, account_name, agency_id")
      .eq("status", "active");

    if (accountsError) throw accountsError;

    if (!accounts || accounts.length === 0) {
      return new Response(
        JSON.stringify({ message: "No active accounts found" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    let totalNotificationsSent = 0;
    let totalLdarNotificationsSent = 0;

    for (const account of accounts) {
      console.log(`Processing account: ${account.account_name} (${account.id})`);

      const { data: preferences, error: prefsError } = await supabase
        .from("notification_preferences")
        .select("*")
        .eq("account_id", account.id);

      if (prefsError) {
        console.error(`Error getting preferences for ${account.id}:`, prefsError);
        continue;
      }

      if (!preferences || preferences.length === 0) {
        continue;
      }

      // Build unified team, state, and mode access map for every member/admin of this account
      const accessMap = await buildAccountUserAccessMap(
        supabase,
        account.id,
        account.agency_id ?? null
      );

      // Optional company notification settings (gracefully falls back to defaults if table/row absent)
      const { data: companySettings } = await supabase
        .from("company_notification_settings")
        .select("*")
        .eq("account_id", account.id)
        .maybeSingle();

      const spccCreationReminders = companySettings?.spcc_plan_creation_reminders || [90, 60, 30, 15, 1];
      const spccRenewalReminders = companySettings?.spcc_plan_renewal_reminders || [90, 60, 30, 15, 1];
      const inspectionReminders = companySettings?.spcc_annual_inspection_reminders || [30, 14, 7, 1];

      const maxLookahead = Math.max(
        ...spccCreationReminders,
        ...spccRenewalReminders,
        ...inspectionReminders
      );

      // --- Part 1: SPCC Plans & Annual Inspections (now also enforcing per-user allowed_states & allowed_modes) ---
      const { data: upcomingDue, error: upcomingError } = await supabase.rpc(
        "get_upcoming_due_facilities",
        {
          p_account_id: account.id,
          p_days_ahead: maxLookahead + 1,
          p_notification_type: null,
        }
      );

      if (upcomingError) {
        console.error(`Error getting upcoming facilities for ${account.id}:`, upcomingError);
      } else if (upcomingDue && upcomingDue.length > 0) {
        const upcomingFacilityIds = Array.from(
          new Set(upcomingDue.map((f: { facility_id: string }) => f.facility_id))
        );
        const { data: upcomingFacMeta } = await supabase
          .from("facilities")
          .select("id, status, state_code, team_assignment")
          .in("id", upcomingFacilityIds);

        const facMetaMap = new Map<
          string,
          { status: string | null; state_code: string | null; team_assignment: string | null }
        >();
        for (const row of upcomingFacMeta || []) {
          facMetaMap.set(row.id, {
            status: row.status ?? null,
            state_code: row.state_code ? String(row.state_code).toUpperCase() : null,
            team_assignment: row.team_assignment != null ? String(row.team_assignment) : null,
          });
        }

        for (const facility of upcomingDue) {
          const meta = facMetaMap.get(facility.facility_id);
          if (meta?.status === "sold" || meta?.status === "shut_in") continue;

          let reminderDays: number[] = [];
          if (facility.notification_type === "spcc") {
            if (facility.status === "initial_due") reminderDays = spccCreationReminders;
            else if (facility.status === "overdue") reminderDays = [1, 7, 14, 30];
            else reminderDays = spccRenewalReminders;
          } else {
            reminderDays = facility.status === "overdue" ? [1, 7, 14, 30] : inspectionReminders;
          }

          const effectiveDays =
            facility.status === "overdue" ? Math.abs(facility.days_until_due) : facility.days_until_due;
          if (!reminderDays.includes(effectiveDays)) continue;

          const requiredMode: "spcc_plan" | "spcc_inspection" =
            facility.notification_type === "spcc" ? "spcc_plan" : "spcc_inspection";

          for (const pref of preferences) {
            const shouldNotify =
              (facility.notification_type === "spcc" && pref.receive_spcc_reminders) ||
              (facility.notification_type === "inspection" && pref.receive_inspection_reminders);
            if (!shouldNotify) continue;

            if (
              !userCanReceiveScopedAlert(
                accessMap,
                String(pref.user_id),
                requiredMode,
                meta?.state_code ?? null
              )
            ) {
              continue;
            }

            if (pref.notify_for_team_only) {
              const userTeam = accessMap.get(String(pref.user_id))?.teamAssignment ?? null;
              if (userTeam !== (meta?.team_assignment ?? null)) {
                continue;
              }
            }

            let subject = "";
            let message = "";

            const isOverdue = facility.status === "overdue" || facility.days_until_due < 0;
            const absDays = Math.abs(facility.days_until_due);
            const daysText = isOverdue
              ? absDays === 1
                ? "1 day overdue"
                : `${absDays} days overdue`
              : facility.days_until_due === 0
                ? "Due today"
                : absDays === 1
                  ? "1 day"
                  : `${absDays} days`;
            const dueDateStr = new Date(`${String(facility.due_date).slice(0, 10)}T12:00:00Z`).toLocaleDateString();

            if (facility.notification_type === "spcc") {
              if (isOverdue) {
                subject = `Overdue Alert: SPCC Plan (${daysText}) - ${facility.facility_name}`;
                message = `The SPCC plan for ${facility.facility_name} is ${daysText} (due date was ${dueDateStr}).`;
              } else if (facility.status === "initial_due") {
                subject =
                  facility.days_until_due === 0
                    ? `Action Required: SPCC Plan Due Today - ${facility.facility_name}`
                    : `Action Required: SPCC Plan Due in ${daysText} - ${facility.facility_name}`;
                message =
                  facility.days_until_due === 0
                    ? `The initial SPCC plan for ${facility.facility_name} is due today (${dueDateStr}).`
                    : `The initial SPCC plan for ${facility.facility_name} is due in ${daysText} (${dueDateStr}).`;
              } else {
                subject =
                  facility.days_until_due === 0
                    ? `Renewal Reminder: SPCC Plan Due Today - ${facility.facility_name}`
                    : `Renewal Reminder: SPCC Plan Due in ${daysText} - ${facility.facility_name}`;
                message =
                  facility.days_until_due === 0
                    ? `The SPCC plan renewal for ${facility.facility_name} is due today (${dueDateStr}).`
                    : `The SPCC plan renewal for ${facility.facility_name} is due in ${daysText} (${dueDateStr}).`;
              }
            } else {
              if (isOverdue) {
                subject = `Overdue Alert: Annual Inspection (${daysText}) - ${facility.facility_name}`;
                message = `An annual inspection for ${facility.facility_name} is ${daysText} (due date was ${dueDateStr}).`;
              } else {
                subject =
                  facility.days_until_due === 0
                    ? `Inspection Reminder: Due Today - ${facility.facility_name}`
                    : `Inspection Reminder: Due in ${daysText} - ${facility.facility_name}`;
                message =
                  facility.days_until_due === 0
                    ? `An annual inspection for ${facility.facility_name} is due today (${dueDateStr}).`
                    : `An annual inspection for ${facility.facility_name} is due in ${daysText} (${dueDateStr}).`;
              }
            }

            const emailHtml = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f3f4f6;">
  <table role="presentation" style="width: 100%; border-collapse: collapse;">
    <tr>
      <td align="center" style="padding: 40px 0;">
        <table role="presentation" style="width: 600px; max-width: 100%; border-collapse: collapse; background-color: #ffffff; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06); overflow: hidden;">
          <tr>
            <td style="padding: 32px 40px; background-color: #1e293b; text-align: center;">
              <h1 style="margin: 0; color: #ffffff; font-size: 24px; font-weight: 600;">Survey-Route</h1>
            </td>
          </tr>
          <tr>
            <td style="padding: 40px;">
              <div style="margin-bottom: 24px;">
                <span style="background-color: ${facility.notification_type === "spcc" ? "#fee2e2" : "#dbeafe"}; color: ${facility.notification_type === "spcc" ? "#991b1b" : "#1e40af"}; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em;">
                  ${facility.notification_type === "spcc" ? "Compliance Alert" : "Inspection Reminder"}
                </span>
              </div>
              <h2 style="margin: 0 0 16px; color: #111827; font-size: 20px; font-weight: 600; line-height: 1.4;">
                ${escapeHtml(subject)}
              </h2>
              <p style="margin: 0 0 24px; color: #4b5563; font-size: 16px; line-height: 1.6;">
                ${escapeHtml(message)}
              </p>
              <div style="background-color: #f9fafb; border-radius: 8px; padding: 24px; margin-bottom: 32px; border: 1px solid #e5e7eb;">
                <table style="width: 100%;">
                  <tr>
                    <td style="padding-bottom: 8px; color: #6b7280; font-size: 14px;">Facility</td>
                    <td style="padding-bottom: 8px; color: #111827; font-size: 14px; font-weight: 500; text-align: right;">${escapeHtml(facility.facility_name)}</td>
                  </tr>
                  <tr>
                    <td style="padding-bottom: 8px; color: #6b7280; font-size: 14px;">Due Date</td>
                    <td style="padding-bottom: 8px; color: #111827; font-size: 14px; font-weight: 500; text-align: right;">${dueDateStr}</td>
                  </tr>
                  <tr>
                    <td style="color: #6b7280; font-size: 14px;">Time Remaining</td>
                    <td style="color: #ef4444; font-size: 14px; font-weight: 600; text-align: right;">${daysText}</td>
                  </tr>
                </table>
              </div>
              <a href="${escapeHtml(appDeepLink(account.id, facility.notification_type === "spcc" ? "spcc_plan" : "facility", facility.facility_id))}" style="display: block; width: 100%; background-color: #2563eb; color: #ffffff; text-align: center; padding: 16px 0; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 16px;">
                View Facility Details
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 40px; background-color: #f9fafb; border-top: 1px solid #e5e7eb; text-align: center;">
              <p style="margin: 0 0 8px; color: #6b7280; font-size: 12px;">
                You are receiving this email because of your notification preferences in Survey-Route.
              </p>
              <p style="margin: 0; color: #9ca3af; font-size: 12px;">
                © ${new Date().getFullYear()} Survey-Route. All rights reserved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
            `;

            if (pref.in_app_enabled) {
              await supabase.from("notification_history").insert({
                account_id: account.id,
                user_id: pref.user_id,
                facility_id: facility.facility_id,
                notification_type:
                  facility.notification_type === "spcc"
                    ? facility.status === "initial_due"
                      ? "spcc_initial_due"
                      : facility.status === "renewal_due"
                        ? "spcc_renewal_due"
                        : "spcc_overdue"
                    : facility.status === "overdue"
                      ? "inspection_overdue"
                      : "inspection_due",
                subject,
                message,
                sent_at: new Date().toISOString(),
                metadata: {
                  facility_name: facility.facility_name,
                  due_date: facility.due_date,
                  days_until_due: facility.days_until_due,
                  status: facility.status,
                },
              });

              totalNotificationsSent++;
            }

            if (pref.email_enabled && !pref.email_unsubscribed) {
              const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);

              if (userData?.user?.email) {
                const res = await fetch("https://api.resend.com/emails", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${RESEND_API_KEY}`,
                  },
                  body: JSON.stringify({
                    from: "Survey-Route <notifications@mail.survey-route.com>",
                    to: [userData.user.email],
                    subject,
                    html: emailHtml,
                  }),
                });

                if (!res.ok) {
                  const err = await res.json();
                  console.error("Failed to send email via Resend:", err);
                } else {
                  totalNotificationsSent++;
                }
              }
            }

            if (facility.notification_type === "spcc") {
              await supabase
                .from("spcc_compliance_tracking")
                .update({ notification_sent_at: new Date().toISOString() })
                .eq("facility_id", facility.facility_id);
            } else if (facility.notification_type === "inspection") {
              await supabase
                .from("facilities")
                .update({ inspection_due_notification_sent_at: new Date().toISOString() })
                .eq("id", facility.facility_id);
            }
          }
        }
      }

      // --- Part 2: Automated 10-Rule LDAR Compliance Engine ---
      const ldarAlerts = await buildLdarAlertsForAccount(
        supabase,
        account.id,
        account.account_name || "Account"
      );

      if (ldarAlerts.length > 0) {
        console.log(`Found ${ldarAlerts.length} LDAR alerts for account ${account.id}`);

        const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: recentHistory } = await supabase
          .from("notification_history")
          .select("user_id, metadata")
          .eq("account_id", account.id)
          .gte("sent_at", since24h);

        const sentDedupeSet = new Set<string>();
        for (const row of recentHistory || []) {
          const dk = (row.metadata as Record<string, unknown> | null)?.dedupe_key;
          if (typeof dk === "string" && row.user_id) {
            sentDedupeSet.add(`${row.user_id}|${dk}`);
          }
        }

        const userEmailCache = new Map<string, string | null>();
        const resolveUserEmail = async (authUserId: string): Promise<string | null> => {
          if (userEmailCache.has(authUserId)) {
            return userEmailCache.get(authUserId) ?? null;
          }
          const { data: userData } = await supabase.auth.admin.getUserById(authUserId);
          let email = userData?.user?.email ?? null;
          if (!email) {
            const { data: profileRow } = await supabase
              .from("users")
              .select("email")
              .or(`auth_user_id.eq.${authUserId},id.eq.${authUserId}`)
              .maybeSingle();
            email = profileRow?.email ?? null;
          }
          userEmailCache.set(authUserId, email);
          return email;
        };

        for (const pref of preferences) {
          if (!pref.receive_ldar_reminders) continue;
          if (!pref.in_app_enabled && (!pref.email_enabled || pref.email_unsubscribed)) continue;

          const authUid = String(pref.user_id);
          const pendingEmailAlerts: LdarAlertItem[] = [];

          for (const alert of ldarAlerts) {
            if (!userCanReceiveScopedAlert(accessMap, authUid, "ldar", alert.stateCode)) {
              continue;
            }
            if (pref.notify_for_team_only && alert.facilityId) {
              const userTeam = accessMap.get(authUid)?.teamAssignment ?? null;
              if (userTeam !== alert.teamAssignment) {
                continue;
              }
            }

            const dedupePair = `${authUid}|${alert.dedupeKey}`;
            if (sentDedupeSet.has(dedupePair)) {
              continue;
            }
            sentDedupeSet.add(dedupePair);

            if (pref.in_app_enabled) {
              const { error: insErr } = await supabase.from("notification_history").insert({
                account_id: account.id,
                user_id: pref.user_id,
                facility_id: alert.facilityId,
                notification_type: alert.isOverdue ? "inspection_overdue" : "inspection_due",
                subject: alert.subject,
                message: alert.message,
                sent_at: new Date().toISOString(),
                metadata: {
                  ...alert.metadata,
                  dedupe_key: alert.dedupeKey,
                },
              });
              if (insErr) {
                console.error("[LDAR] Failed to insert notification_history:", insErr.message);
              } else {
                totalNotificationsSent++;
                totalLdarNotificationsSent++;
              }
            }

            if (pref.email_enabled && !pref.email_unsubscribed) {
              pendingEmailAlerts.push(alert);
            }
          }

          if (pendingEmailAlerts.length > 0) {
            const email = await resolveUserEmail(authUid);
            if (!email) continue;

            if (pref.daily_digest_enabled && pendingEmailAlerts.length > 1) {
              const overdueCnt = pendingEmailAlerts.filter((a) => a.isOverdue).length;
              const digestSubject =
                overdueCnt > 0
                  ? `LDAR Daily Digest (${overdueCnt} Overdue · ${pendingEmailAlerts.length} Total) - ${account.account_name}`
                  : `LDAR Daily Compliance Digest (${pendingEmailAlerts.length} Items) - ${account.account_name}`;
              const digestHtml = renderLdarDigestEmailHtml(
                account.account_name || "Survey-Route",
                pendingEmailAlerts
              );

              const res = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${RESEND_API_KEY}`,
                },
                body: JSON.stringify({
                  from: "Survey-Route <notifications@mail.survey-route.com>",
                  to: [email],
                  subject: digestSubject,
                  html: digestHtml,
                }),
              });
              if (!res.ok) {
                console.error("[LDAR] Failed to send daily digest email via Resend:", await res.text());
              } else {
                totalNotificationsSent++;
                totalLdarNotificationsSent++;
              }
            } else {
              for (const alert of pendingEmailAlerts) {
                const emailHtml = renderLdarEmailHtml(alert, account.id);
                const res = await fetch("https://api.resend.com/emails", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${RESEND_API_KEY}`,
                  },
                  body: JSON.stringify({
                    from: "Survey-Route <notifications@mail.survey-route.com>",
                    to: [email],
                    subject: alert.subject,
                    html: emailHtml,
                  }),
                });
                if (!res.ok) {
                  console.error("[LDAR] Failed to send email via Resend:", await res.text());
                } else {
                  totalNotificationsSent++;
                  totalLdarNotificationsSent++;
                }
              }
            }
          }
        }
      }
    }

    console.log(
      `Completed. Total notifications sent: ${totalNotificationsSent} (LDAR: ${totalLdarNotificationsSent})`
    );

    return new Response(
      JSON.stringify({
        success: true,
        accountsProcessed: accounts.length,
        notificationsSent: totalNotificationsSent,
        ldarNotificationsSent: totalLdarNotificationsSent,
        message: "Compliance check completed successfully",
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Error checking compliance due dates:", error);

    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
