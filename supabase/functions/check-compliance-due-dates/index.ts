import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

type LdarAlertType =
  | "ldar_leak_overdue"
  | "ldar_leak_due"
  | "ldar_survey_due"
  | "ldar_cert_expiring";

interface LdarAlertItem {
  dedupeKey: string;
  ldarAlertType: LdarAlertType;
  isOverdue: boolean;
  facilityId: string | null;
  facilityName: string;
  teamAssignment: string | null;
  subject: string;
  message: string;
  badgeLabel: string;
  dueDate: string;
  daysUntilDue: number;
  detailRows: Array<{ label: string; value: string; accent?: "danger" | "teal" }>;
  metadata: Record<string, unknown>;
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

function formatDueRelative(days: number): string {
  if (days < 0) {
    const abs = Math.abs(days);
    return abs === 1 ? "1 day overdue" : `${abs} days overdue`;
  }
  if (days === 0) return "Due today";
  if (days === 1) return "1 day remaining";
  return `${days} days remaining`;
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

async function buildLdarAlertsForAccount(
  supabase: ReturnType<typeof createClient>,
  accountId: string
): Promise<LdarAlertItem[]> {
  const alerts: LdarAlertItem[] = [];

  // 1. Facilities (for LDAR survey due dates + team/name lookup)
  const { data: facilities, error: facErr } = await supabase
    .from("facilities")
    .select("id, name, status, team_assignment, ldar_next_survey_due, ldar_survey_frequency")
    .eq("account_id", accountId);

  if (facErr) {
    console.warn(`[LDAR] Skipping LDAR facility check for ${accountId}:`, facErr.message);
    return alerts;
  }

  const facilityMap = new Map<
    string,
    { id: string; name: string; status: string | null; team_assignment: string | null }
  >();

  for (const fac of facilities || []) {
    facilityMap.set(fac.id, {
      id: fac.id,
      name: fac.name || "Facility",
      status: fac.status ?? null,
      team_assignment: fac.team_assignment ?? null,
    });

    if (
      fac.status === "sold" ||
      fac.status === "shut_in" ||
      fac.ldar_survey_frequency === "exempt" ||
      !fac.ldar_next_survey_due
    ) {
      continue;
    }
    const days = diffDaysFromTodayUtc(fac.ldar_next_survey_due);
    if (days === null) continue;

    const shouldNotify =
      [30, 14, 7, 1, 0].includes(days) ||
      (days < 0 && (Math.abs(days) === 1 || Math.abs(days) % 7 === 0));

    if (!shouldNotify) continue;

    const isOverdue = days < 0;
    const dueStr = new Date(`${fac.ldar_next_survey_due.slice(0, 10)}T12:00:00Z`).toLocaleDateString();
    const rel = formatDueRelative(days);
    alerts.push({
      dedupeKey: `ldar_survey:${fac.id}:${fac.ldar_next_survey_due.slice(0, 10)}:${days}`,
      ldarAlertType: "ldar_survey_due",
      isOverdue,
      facilityId: fac.id,
      facilityName: fac.name || "Facility",
      teamAssignment: fac.team_assignment ?? null,
      badgeLabel: isOverdue ? "LDAR Survey Overdue" : "LDAR Survey Due",
      subject: isOverdue
        ? `LDAR Survey Overdue (${Math.abs(days)}d) - ${fac.name}`
        : `LDAR Survey Reminder (${rel}) - ${fac.name}`,
      message: isOverdue
        ? `The scheduled LDAR survey for ${fac.name} is ${rel} (was due ${dueStr}).`
        : `The scheduled LDAR survey for ${fac.name} is due on ${dueStr} (${rel}).`,
      dueDate: fac.ldar_next_survey_due.slice(0, 10),
      daysUntilDue: days,
      detailRows: [
        { label: "Facility", value: fac.name || "Facility" },
        { label: "Frequency", value: fac.ldar_survey_frequency || "quarterly" },
        { label: "Survey Due Date", value: dueStr },
        { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
      ],
      metadata: {
        category: "ldar",
        ldar_alert_type: "ldar_survey_due",
        facility_name: fac.name,
        due_date: fac.ldar_next_survey_due.slice(0, 10),
        days_until_due: days,
      },
    });
  }

  // 2. Open LDAR Leaks (FAAR, 30d Repair, 15d Confirmation, DOR Shutdown)
  const { data: openLeaks, error: leaksErr } = await supabase
    .from("ldar_leaks")
    .select(
      "id, facility_id, leak_tag_id, component_type, equipment_unit, status, first_attempt_date, faar_due_date, final_repair_due_date, confirmation_due_date, dor_extended_due_date"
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

      if (leak.status === "dor_approved" && leak.dor_extended_due_date) {
        stage = "DOR Shutdown Repair";
        dueDate = leak.dor_extended_due_date;
        reminderDays = [14, 7, 1, 0];
      } else if (leak.status === "pending_confirmation" && leak.confirmation_due_date) {
        stage = "Re-Monitor Confirmation (15d)";
        dueDate = leak.confirmation_due_date;
        reminderDays = [3, 1, 0];
      } else if (leak.status === "detected" && !leak.first_attempt_date && leak.faar_due_date) {
        stage = "First Attempt at Repair (FAAR)";
        dueDate = leak.faar_due_date;
        reminderDays = [5, 3, 1, 0];
        dailyOverdue = true;
      } else if (leak.final_repair_due_date) {
        stage = "Final Repair Deadline";
        dueDate = leak.final_repair_due_date;
        reminderDays = [5, 3, 1, 0];
      }

      if (!dueDate) continue;
      const days = diffDaysFromTodayUtc(dueDate);
      if (days === null) continue;

      const isOverdue = days < 0;
      const shouldNotify =
        reminderDays.includes(days) ||
        (isOverdue &&
          (dailyOverdue || Math.abs(days) <= 3 || Math.abs(days) % 7 === 0));

      if (!shouldNotify) continue;

      const facInfo = facilityMap.get(leak.facility_id);
      const facName = facInfo?.name || "Facility";
      const dueStr = new Date(`${dueDate.slice(0, 10)}T12:00:00Z`).toLocaleDateString();
      const rel = formatDueRelative(days);
      const alertType: LdarAlertType = isOverdue ? "ldar_leak_overdue" : "ldar_leak_due";

      alerts.push({
        dedupeKey: `ldar_leak:${leak.id}:${stage}:${dueDate.slice(0, 10)}:${days}`,
        ldarAlertType: alertType,
        isOverdue,
        facilityId: leak.facility_id,
        facilityName: facName,
        teamAssignment: facInfo?.team_assignment ?? null,
        badgeLabel: isOverdue ? "LDAR Leak Overdue" : "LDAR Leak Deadline",
        subject: isOverdue
          ? `OVERDUE ${stage}: Leak ${leak.leak_tag_id} at ${facName}`
          : `${stage} (${rel}): Leak ${leak.leak_tag_id} at ${facName}`,
        message: `Leak ${leak.leak_tag_id} (${leak.component_type}${leak.equipment_unit ? ` · ${leak.equipment_unit}` : ""}) at ${facName} has a ${stage} date of ${dueStr} (${rel}).`,
        dueDate: dueDate.slice(0, 10),
        daysUntilDue: days,
        detailRows: [
          { label: "Facility", value: facName },
          { label: "Leak Tag", value: `${leak.leak_tag_id} (${leak.component_type})` },
          { label: "Milestone", value: stage },
          { label: "Due Date", value: dueStr },
          { label: "Status", value: rel, accent: isOverdue ? "danger" : "teal" },
        ],
        metadata: {
          category: "ldar",
          ldar_alert_type: alertType,
          facility_name: facName,
          leak_id: leak.id,
          leak_tag_id: leak.leak_tag_id,
          stage,
          due_date: dueDate.slice(0, 10),
          days_until_due: days,
        },
      });
    }
  }

  // 3. OGI Cameras, Calibration Gas & Inspector Certifications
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
        [30, 14, 7, 1, 0].includes(days) ||
        (isOverdue && (Math.abs(days) === 1 || Math.abs(days) % 7 === 0));

      if (!shouldNotify) continue;

      const dueStr = new Date(`${cert.expiration_date.slice(0, 10)}T12:00:00Z`).toLocaleDateString();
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

  return alerts;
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
    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is not configured");
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    console.log("Starting compliance due dates check (SPCC + LDAR)...");

    const { data: accounts, error: accountsError } = await supabase
      .from("accounts")
      .select("id, account_name")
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

      // Pre-resolve team assignments for team-scoped users once per account.
      // Note: notification_preferences.user_id references auth.users(id), whereas
      // account_users.user_id references public.users(id).
      const teamAuthUserIds = Array.from(
        new Set(preferences.filter((p) => p.notify_for_team_only && p.user_id).map((p) => String(p.user_id)))
      );
      const userTeamMap = new Map<string, string | null>();
      if (teamAuthUserIds.length > 0) {
        const { data: profileRows } = await supabase
          .from("users")
          .select("id, auth_user_id")
          .in("auth_user_id", teamAuthUserIds);

        const profileIdToAuthId = new Map<string, string>();
        for (const pr of profileRows || []) {
          if (pr.id && pr.auth_user_id) {
            profileIdToAuthId.set(pr.id, pr.auth_user_id);
          }
        }

        if (profileIdToAuthId.size > 0) {
          const { data: teamRows } = await supabase
            .from("account_users")
            .select("user_id, team_assignment")
            .eq("account_id", account.id)
            .in("user_id", Array.from(profileIdToAuthId.keys()));

          for (const tr of teamRows || []) {
            const authId = profileIdToAuthId.get(tr.user_id);
            if (authId) {
              userTeamMap.set(authId, tr.team_assignment != null ? String(tr.team_assignment) : null);
            }
          }
        }
      }

      // Fetch Company Notification Settings
      const { data: companySettings } = await supabase
        .from("company_notification_settings")
        .select("*")
        .eq("account_id", account.id)
        .maybeSingle();

      // Default intervals if not set (fallback)
      const spccCreationReminders = companySettings?.spcc_plan_creation_reminders || [90, 60, 30, 15, 1];
      const spccRenewalReminders = companySettings?.spcc_plan_renewal_reminders || [90, 60, 30, 15, 1];
      const inspectionReminders = companySettings?.spcc_annual_inspection_reminders || [30, 14, 7, 1];

      const maxLookahead = Math.max(
        ...spccCreationReminders,
        ...spccRenewalReminders,
        ...inspectionReminders
      );

      // --- Part 1: SPCC Plans & Annual Inspections (existing behavior preserved) ---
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
        console.log(`Found ${upcomingDue.length} facilities with upcoming SPCC/inspection due dates`);

        // Defensive check: never send SPCC/inspection reminders for sold or shut-in facilities
        const upcomingFacilityIds = Array.from(new Set(upcomingDue.map((f: { facility_id: string }) => f.facility_id)));
        const { data: upcomingFacStatuses } = await supabase
          .from("facilities")
          .select("id, status")
          .in("id", upcomingFacilityIds);
        const inactiveFacilityIds = new Set(
          (upcomingFacStatuses || [])
            .filter((row: { status: string | null }) => row.status === "sold" || row.status === "shut_in")
            .map((row: { id: string }) => row.id)
        );

        for (const facility of upcomingDue) {
          if (inactiveFacilityIds.has(facility.facility_id)) continue;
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
          const shouldSendReminder = reminderDays.includes(effectiveDays);
          if (!shouldSendReminder) continue;

          let cachedFacilityTeam: string | null | undefined = undefined;

          for (const pref of preferences) {
            const shouldNotify =
              (facility.notification_type === "spcc" && pref.receive_spcc_reminders) ||
              (facility.notification_type === "inspection" && pref.receive_inspection_reminders);

            if (!shouldNotify) continue;

            if (pref.notify_for_team_only) {
              if (cachedFacilityTeam === undefined) {
                const { data: facilityData } = await supabase
                  .from("facilities")
                  .select("team_assignment")
                  .eq("id", facility.facility_id)
                  .maybeSingle();
                cachedFacilityTeam =
                  facilityData?.team_assignment != null ? String(facilityData.team_assignment) : null;
              }
              const userTeam = userTeamMap.get(String(pref.user_id)) ?? null;
              if (userTeam !== cachedFacilityTeam) {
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
                console.log(`Sending email to ${userData.user.email}: ${subject}`);

                const res = await fetch("https://api.resend.com/emails", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${RESEND_API_KEY}`,
                  },
                  body: JSON.stringify({
                    from: "Survey-Route <notifications@mail.survey-route.com>",
                    to: [userData.user.email],
                    subject: subject,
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

      // --- Part 2: Automated LDAR Deadlines (Leaks, Surveys, Camera/Operator Certs) ---
      const ldarAlerts = await buildLdarAlertsForAccount(supabase, account.id);
      if (ldarAlerts.length > 0) {
        console.log(`Found ${ldarAlerts.length} LDAR alerts for account ${account.id}`);

        // Fetch last 24h notification_history for deduplication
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

        // Cache user email lookups per account
        const userEmailCache = new Map<string, string | null>();

        for (const alert of ldarAlerts) {
          const emailHtml = renderLdarEmailHtml(alert, account.id);

          for (const pref of preferences) {
            // Opt-in only: users must explicitly enable LDAR Compliance Reminders
            // in Notification Settings (defaults to false).
            if (!pref.receive_ldar_reminders) {
              continue;
            }
            if (!pref.in_app_enabled && (!pref.email_enabled || pref.email_unsubscribed)) {
              continue;
            }
            if (pref.notify_for_team_only && alert.facilityId) {
              const userTeam = userTeamMap.get(String(pref.user_id)) ?? null;
              const alertTeam = alert.teamAssignment != null ? String(alert.teamAssignment) : null;
              if (userTeam !== alertTeam) {
                continue;
              }
            }

            const dedupePair = `${pref.user_id}|${alert.dedupeKey}`;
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
              let email = userEmailCache.get(pref.user_id);
              if (email === undefined) {
                const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);
                email = userData?.user?.email ?? null;
                if (!email) {
                  const { data: profileRow } = await supabase
                    .from("users")
                    .select("email")
                    .or(`auth_user_id.eq.${pref.user_id},id.eq.${pref.user_id}`)
                    .maybeSingle();
                  email = profileRow?.email ?? null;
                }
                userEmailCache.set(pref.user_id, email);
              }

              if (email) {
                console.log(`[LDAR] Sending email to ${email}: ${alert.subject}`);
                const res = await fetch("https://api.resend.com/emails", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${RESEND_API_KEY}`,
                  },
                  body: JSON.stringify({
                    from: "Survey-Route <notifications@mail.survey-route.com>",
                    to: [email],
                    subject: alert.subject,
                    html: emailHtml,
                  }),
                });
                if (!res.ok) {
                  const err = await res.json();
                  console.error("[LDAR] Failed to send email via Resend:", err);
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
