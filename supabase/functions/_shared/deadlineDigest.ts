/**
 * Deadline digest engine (pure, no I/O) shared by the `send-deadline-digest`
 * edge function and the unit tests in tests/deadlineDigest.test.mjs.
 *
 * Two bulk emails, both skipped when they would be empty:
 *  - Every other Monday: everything due from today through the same date
 *    next month (plus anything already past due).
 *  - The 1st of every month: this month's deadlines on top, next month's
 *    deadlines below (plus anything already past due).
 * When the 1st lands on a digest Monday only the monthly email goes out,
 * because it already covers the bi-weekly window.
 *
 * Deadline rules mirror the app's own status helpers so the email and the
 * screens never disagree:
 *  - LDAR survey: src/utils/ldar.ts getFacilityLdarCompliance (next due from
 *    the last survey + frequency; initial survey = IP date + 90 days when no
 *    survey has been logged and the IP date is after 12/6/2022).
 *  - LDAR leak milestones: same stage logic as check-compliance-due-dates.
 *  - SPCC plan: src/utils/spccStatus.ts getSPCCPlanStatus (initial plan =
 *    IP + 6 months, recertification = PE stamp or recert date + 5 years).
 *  - SPCC inspection: src/utils/inspectionUtils.ts getFacilityInspectionExpiry
 *    (newest evidence + 1 year, or IP + 1 year when never inspected).
 *
 * All dates are calendar dates ("YYYY-MM-DD") in the business time zone.
 */

export const DIGEST_TIME_ZONE = "America/Chicago";
export const APP_BASE_URL = "https://survey-route.com";

/** A Monday that is a digest Monday. Every 14 days from here is one too. */
export const BIWEEKLY_ANCHOR_MONDAY = "2026-12-07";

const LDAR_CUTOFF_ISO = "2022-12-06";
const LDAR_INITIAL_SURVEY_DAYS = 90;

const LDAR_FREQUENCY_DUE_DAYS: Record<string, number> = {
  weekly: 7,
  monthly: 30,
  bi_monthly: 60,
  quarterly: 90,
  semi_annual: 180,
  annual: 365,
};

// ---------------------------------------------------------------------------
// Calendar-date helpers (UTC arithmetic on date-only values, no DST drift)
// ---------------------------------------------------------------------------

function parts(iso: string): [number, number, number] | null {
  const m = String(iso ?? "").slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
}

function fromUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function toIsoDate(value: string | null | undefined): string | null {
  const p = value ? parts(value) : null;
  return p ? fromUtcMs(Date.UTC(p[0], p[1], p[2])) : null;
}

export function addDays(iso: string, days: number): string {
  const p = parts(iso)!;
  return fromUtcMs(Date.UTC(p[0], p[1], p[2] + days));
}

/** Same overflow behaviour as JS Date#setMonth (Aug 31 + 6 months = Mar 3). */
export function addMonths(iso: string, months: number): string {
  const p = parts(iso)!;
  return fromUtcMs(Date.UTC(p[0], p[1] + months, p[2]));
}

export function addYears(iso: string, years: number): string {
  const p = parts(iso)!;
  return fromUtcMs(Date.UTC(p[0] + years, p[1], p[2]));
}

export function diffDays(fromIso: string, toIso: string): number {
  const a = parts(fromIso)!;
  const b = parts(toIso)!;
  return Math.round((Date.UTC(b[0], b[1], b[2]) - Date.UTC(a[0], a[1], a[2])) / 86_400_000);
}

export function startOfMonth(iso: string): string {
  const p = parts(iso)!;
  return fromUtcMs(Date.UTC(p[0], p[1], 1));
}

export function endOfMonth(iso: string): string {
  const p = parts(iso)!;
  return fromUtcMs(Date.UTC(p[0], p[1] + 1, 0));
}

export function dayOfWeek(iso: string): number {
  const p = parts(iso)!;
  return new Date(Date.UTC(p[0], p[1], p[2])).getUTCDay();
}

/** Calendar date of an instant in the business time zone. */
export function dateInZone(instant: Date | string, timeZone = DIGEST_TIME_ZONE): string {
  const d = typeof instant === "string" ? new Date(instant) : instant;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function monthLabel(iso: string): string {
  const p = parts(iso)!;
  return `${MONTHS[p[1]]} ${p[0]}`;
}

export function usDate(iso: string): string {
  const p = parts(iso)!;
  return `${p[1] + 1}/${p[2]}/${p[0]}`;
}

export function formatShortDate(iso: string): string {
  const p = parts(iso)!;
  return `${WEEKDAYS[dayOfWeek(iso)]} ${p[1] + 1}/${p[2]}/${p[0]}`;
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

export type DigestKind = "monthly" | "biweekly";

export interface DigestSection {
  key: string;
  title: string;
  start: string | null; // inclusive; null = open-ended past
  end: string; // inclusive
}

export interface DigestPlan {
  kind: DigestKind;
  today: string;
  dedupeKey: string;
  subjectLabel: string;
  sections: DigestSection[];
  /** True when this digest is being sent late to make up a missed run. */
  catchUp?: boolean;
}

export function isBiweeklyMonday(today: string, anchor = BIWEEKLY_ANCHOR_MONDAY): boolean {
  if (dayOfWeek(today) !== 1) return false;
  const diff = diffDays(anchor, today);
  return ((diff % 14) + 14) % 14 === 0;
}

/** Which digest (if any) goes out today. `force` is for manual/test runs. */
export function planDigest(
  today: string,
  force?: DigestKind | null,
  anchor = BIWEEKLY_ANCHOR_MONDAY,
): DigestPlan | null {
  const isFirst = today.slice(8, 10) === "01";
  const kind: DigestKind | null =
    force ?? (isFirst ? "monthly" : isBiweeklyMonday(today, anchor) ? "biweekly" : null);
  if (!kind) return null;

  const pastDue: DigestSection = {
    key: "past_due",
    title: "Past due",
    start: null,
    end: addDays(today, -1),
  };

  if (kind === "monthly") {
    const thisStart = startOfMonth(today);
    const nextStart = addMonths(thisStart, 1);
    return {
      kind,
      today,
      dedupeKey: `deadline_digest:monthly:${thisStart.slice(0, 7)}`,
      subjectLabel: `${MONTHS[parts(today)![1]]} and ${MONTHS[parts(nextStart)![1]]} deadlines`,
      sections: [
        { ...pastDue, end: addDays(thisStart, -1) },
        { key: "this_month", title: `This month: ${monthLabel(thisStart)}`, start: thisStart, end: endOfMonth(thisStart) },
        { key: "next_month", title: `Next month: ${monthLabel(nextStart)}`, start: nextStart, end: endOfMonth(nextStart) },
      ],
    };
  }

  const end = addDays(addMonths(today, 1), -1);
  return {
    kind,
    today,
    dedupeKey: `deadline_digest:biweekly:${today}`,
    subjectLabel: `Deadlines through ${formatShortDate(end).slice(4)}`,
    sections: [
      pastDue,
      { key: "upcoming", title: `Due ${formatShortDate(today).slice(4)} to ${formatShortDate(end).slice(4)}`, start: today, end },
    ],
  };
}

/**
 * Today's digest, or the most recent one from the last `lookbackDays` days
 * so a missed run (outage, failed deploy) is made up the next morning. The
 * per-person dedupe key stops anyone getting the same digest twice. A
 * made-up digest keeps its original windows but counts days from today.
 */
export function planDigestWithCatchUp(
  today: string,
  lookbackDays = 2,
  anchor = BIWEEKLY_ANCHOR_MONDAY,
): DigestPlan | null {
  for (let back = 0; back <= lookbackDays; back++) {
    const plan = planDigest(addDays(today, -back), null, anchor);
    if (plan) return { ...plan, today, catchUp: back > 0 };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Deadline collection
// ---------------------------------------------------------------------------

export type DeadlineCategory = "ldar" | "spcc_plan" | "spcc_inspection" | "equipment";

/** What the deep link should open inside the app. */
export type DeadlineOpenTarget = "ldar" | "ldar_leaks" | "ldar_certs" | "spcc_plan" | "facility";

export interface DeadlineItem {
  key: string;
  category: DeadlineCategory;
  facilityId: string | null;
  facilityName: string;
  teamAssignment: string | null;
  /** Upper-case 2-letter state of the facility, when known. */
  stateCode?: string | null;
  title: string;
  detail: string;
  dueDate: string;
  open: DeadlineOpenTarget;
}

export interface DigestFacility {
  id: string;
  name: string | null;
  status?: string | null;
  team_assignment?: string | number | null;
  state_code?: string | null;
  first_prod_date?: string | null;
  ldar_survey_frequency?: string | null;
  ldar_primary_method?: string | null;
  ldar_last_survey_date?: string | null;
  ldar_next_survey_due?: string | null;
  spcc_plan_url?: string | null;
  spcc_pe_stamp_date?: string | null;
  recertified_date?: string | null;
  spcc_workflow_status?: string | null;
  spcc_completion_type?: string | null;
  spcc_inspection_date?: string | null;
}

export interface DigestLeak {
  id: string;
  facility_id: string;
  leak_tag_id?: string | null;
  component_type?: string | null;
  status?: string | null;
  first_attempt_date?: string | null;
  faar_due_date?: string | null;
  final_repair_due_date?: string | null;
  confirmation_due_date?: string | null;
  dor_extended_due_date?: string | null;
}

export interface DigestCert {
  id: string;
  name?: string | null;
  model?: string | null;
  serial_number?: string | null;
  assigned_to?: string | null;
  expiration_date?: string | null;
}

export interface CollectInput {
  facilities: DigestFacility[];
  /** facility id -> newest completed inspection conducted_at (ISO instant). */
  latestInspectionAt?: Map<string, string>;
  leaks?: DigestLeak[];
  certs?: DigestCert[];
  /** Turn on LDAR survey deadlines (accounts that actually run LDAR). */
  ldarEnabled: boolean;
  timeZone?: string;
}

function ldarSurveyDeadline(f: DigestFacility): { due: string; initial: boolean } | null {
  const freq = f.ldar_survey_frequency || "quarterly";
  if (freq === "exempt") return null;
  const last = toIsoDate(f.ldar_last_survey_date);
  let due = toIsoDate(f.ldar_next_survey_due);
  if (!due && last) due = addDays(last, LDAR_FREQUENCY_DUE_DAYS[freq] ?? 90);
  if (due) return { due, initial: false };
  const ip = toIsoDate(f.first_prod_date);
  if (!last && ip && ip > LDAR_CUTOFF_ISO) {
    return { due: addDays(ip, LDAR_INITIAL_SURVEY_DAYS), initial: true };
  }
  return null;
}

function spccPlanDeadline(f: DigestFacility): { due: string; label: string } | null {
  const hasPlan = !!(f.spcc_plan_url && f.spcc_pe_stamp_date);
  if (f.spcc_workflow_status === "awaiting_pe_stamp" && !hasPlan) return null; // no date to track
  const recert = toIsoDate(f.recertified_date);
  if (recert) return { due: addYears(recert, 5), label: "SPCC plan 5-year recertification" };
  const pe = toIsoDate(f.spcc_pe_stamp_date);
  if (pe) return { due: addYears(pe, 5), label: "SPCC plan 5-year recertification" };
  const ip = toIsoDate(f.first_prod_date);
  if (ip) return { due: addMonths(ip, 6), label: "Initial SPCC plan (6 months after IP)" };
  return null;
}

function spccInspectionDeadline(
  f: DigestFacility,
  latestInspectionAt: string | undefined,
  timeZone: string,
): { due: string; label: string } | null {
  const inspectionDate = latestInspectionAt ? dateInZone(latestInspectionAt, timeZone) : null;
  const manualDate = f.spcc_completion_type ? toIsoDate(f.spcc_inspection_date) : null;
  // Newer evidence wins; ties go to the inspection record (as in the app).
  const evidence =
    inspectionDate && manualDate
      ? (manualDate > inspectionDate ? manualDate : inspectionDate)
      : inspectionDate ?? manualDate;
  if (evidence) return { due: addYears(evidence, 1), label: "Annual SPCC inspection" };
  const ip = toIsoDate(f.first_prod_date);
  if (ip) return { due: addYears(ip, 1), label: "Initial SPCC inspection (1 year after IP)" };
  return null;
}

function leakDeadline(leak: DigestLeak): { due: string; stage: string } | null {
  if (leak.status === "repaired") return null;
  if (leak.status === "dor_approved" && leak.dor_extended_due_date) {
    return { due: leak.dor_extended_due_date, stage: "DOR shutdown repair" };
  }
  if (leak.status === "pending_confirmation" && leak.confirmation_due_date) {
    return { due: leak.confirmation_due_date, stage: "Repair confirmation re-monitor" };
  }
  if (!leak.first_attempt_date && leak.faar_due_date) {
    return { due: leak.faar_due_date, stage: "First attempt at repair" };
  }
  if (leak.final_repair_due_date) {
    return { due: leak.final_repair_due_date, stage: "Final repair" };
  }
  return null;
}

export function collectDeadlines(input: CollectInput): DeadlineItem[] {
  const tz = input.timeZone ?? DIGEST_TIME_ZONE;
  const items: DeadlineItem[] = [];
  const byId = new Map<string, DigestFacility>();

  for (const f of input.facilities) {
    byId.set(f.id, f);
    if (f.status === "sold" || f.status === "shut_in") continue;
    const name = f.name || "Facility";
    const team = f.team_assignment == null ? null : String(f.team_assignment);
    const state = f.state_code ? String(f.state_code).trim().toUpperCase() : null;

    if (input.ldarEnabled) {
      const s = ldarSurveyDeadline(f);
      if (s) {
        const method = f.ldar_primary_method || "OGI";
        items.push({
          key: `ldar_survey:${f.id}`,
          category: "ldar",
          facilityId: f.id,
          facilityName: name,
          teamAssignment: team,
          stateCode: state,
          title: s.initial ? `Initial LDAR survey (${method})` : `LDAR survey (${method})`,
          detail: s.initial
            ? `No survey logged yet; due 90 days after IP date ${usDate(toIsoDate(f.first_prod_date)!)}`
            : `${(f.ldar_survey_frequency || "quarterly").replace("_", "-")} schedule${f.ldar_last_survey_date ? `, last surveyed ${usDate(toIsoDate(f.ldar_last_survey_date)!)}` : ""}`,
          dueDate: s.due,
          open: "ldar",
        });
      }
    }

    const plan = spccPlanDeadline(f);
    if (plan) {
      items.push({
        key: `spcc_plan:${f.id}`,
        category: "spcc_plan",
        facilityId: f.id,
        facilityName: name,
        teamAssignment: team,
        stateCode: state,
        title: plan.label,
        detail: "",
        dueDate: plan.due,
        open: "spcc_plan",
      });
    }

    const insp = spccInspectionDeadline(f, input.latestInspectionAt?.get(f.id), tz);
    if (insp) {
      items.push({
        key: `spcc_inspection:${f.id}`,
        category: "spcc_inspection",
        facilityId: f.id,
        facilityName: name,
        teamAssignment: team,
        stateCode: state,
        title: insp.label,
        detail: "",
        dueDate: insp.due,
        open: "facility",
      });
    }
  }

  for (const leak of input.leaks ?? []) {
    const f = byId.get(leak.facility_id);
    if (!f || f.status === "sold" || f.status === "shut_in") continue;
    const d = leakDeadline(leak);
    const due = d ? toIsoDate(d.due) : null;
    if (!d || !due) continue;
    items.push({
      key: `ldar_leak:${leak.id}`,
      category: "ldar",
      facilityId: f.id,
      facilityName: f.name || "Facility",
      teamAssignment: f.team_assignment == null ? null : String(f.team_assignment),
      stateCode: f.state_code ? String(f.state_code).trim().toUpperCase() : null,
      title: `Leak ${leak.leak_tag_id ?? ""}: ${d.stage}`.replace("Leak : ", "Leak: "),
      detail: leak.component_type ? String(leak.component_type) : "",
      dueDate: due,
      open: "ldar_leaks",
    });
  }

  for (const cert of input.certs ?? []) {
    const due = toIsoDate(cert.expiration_date);
    if (!due) continue;
    const label = [cert.name, cert.model, cert.serial_number ? `#${cert.serial_number}` : ""]
      .filter(Boolean)
      .join(" ") || "Equipment";
    items.push({
      key: `ldar_cert:${cert.id}`,
      category: "equipment",
      facilityId: null,
      facilityName: label,
      teamAssignment: null,
      title: "Certification / calibration expires",
      detail: cert.assigned_to ? `Assigned to ${cert.assigned_to}` : "",
      dueDate: due,
      open: "ldar_certs",
    });
  }

  return items.sort(
    (a, b) => a.dueDate.localeCompare(b.dueDate) || a.facilityName.localeCompare(b.facilityName),
  );
}

// ---------------------------------------------------------------------------
// Per-recipient filtering and grouping
// ---------------------------------------------------------------------------

export interface RecipientPrefs {
  receive_spcc_reminders?: boolean | null;
  receive_inspection_reminders?: boolean | null;
  /** LDAR reminders are opt-in app-wide (migration 20261209193000). */
  receive_ldar_reminders?: boolean | null;
  notify_for_team_only?: boolean | null;
}

/**
 * Per-user access limits set by admins (account_users.allowed_states /
 * allowed_modes). null = no limit. Admins and owners are never limited.
 */
export interface RecipientScope {
  isAdmin: boolean;
  allowedStates: string[] | null;
  allowedModes: string[] | null;
}

const CATEGORY_MODE: Record<DeadlineCategory, string> = {
  ldar: "ldar",
  equipment: "ldar",
  spcc_plan: "spcc_plan",
  spcc_inspection: "spcc_inspection",
};

export function filterForRecipient(
  items: DeadlineItem[],
  prefs: RecipientPrefs,
  userTeam: string | null,
  scope?: RecipientScope | null,
): DeadlineItem[] {
  const limited = scope && !scope.isAdmin ? scope : null;
  const states = limited?.allowedStates ? new Set(limited.allowedStates.map((v) => v.trim().toUpperCase())) : null;
  const modes = limited?.allowedModes ? new Set(limited.allowedModes) : null;
  const spcc = prefs.receive_spcc_reminders !== false;
  const inspections = prefs.receive_inspection_reminders !== false;
  return items.filter((item) => {
    if (item.category === "spcc_plan" && !spcc) return false;
    if (item.category === "spcc_inspection" && !inspections) return false;
    if ((item.category === "ldar" || item.category === "equipment") && prefs.receive_ldar_reminders !== true) return false;
    if (prefs.notify_for_team_only && item.facilityId && item.teamAssignment !== userTeam) return false;
    if (modes && !modes.has(CATEGORY_MODE[item.category])) return false;
    if (states && item.stateCode && !states.has(item.stateCode)) return false;
    return true;
  });
}

export interface BuiltSection extends DigestSection {
  items: DeadlineItem[];
}

/** Buckets items into the plan's sections; empty sections are dropped. */
export function buildSections(plan: DigestPlan, items: DeadlineItem[]): BuiltSection[] {
  return plan.sections
    .map((section) => ({
      ...section,
      items: items.filter(
        (i) => (section.start === null || i.dueDate >= section.start) && i.dueDate <= section.end,
      ),
    }))
    .filter((s) => s.items.length > 0);
}

export function facilityLink(item: DeadlineItem, accountId: string, base = APP_BASE_URL): string {
  const url = new URL("/app", base);
  if (item.facilityId) url.searchParams.set("facility", item.facilityId);
  url.searchParams.set("open", item.open);
  url.searchParams.set("account", accountId);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function esc(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const CATEGORY_LABEL: Record<DeadlineCategory, string> = {
  ldar: "LDAR",
  spcc_plan: "SPCC Plan",
  spcc_inspection: "SPCC Inspection",
  equipment: "Equipment",
};

function relative(today: string, due: string): string {
  const d = diffDays(today, due);
  if (d === 0) return "due today";
  if (d === 1) return "due tomorrow";
  if (d > 1) return `in ${d} days`;
  return d === -1 ? "1 day late" : `${-d} days late`;
}

/**
 * Gmail clips messages over ~102 KB, which would hide the footer and the
 * unsubscribe link. Each section shows at most this many rows (soonest
 * first) and then points to the app for the rest.
 */
export const MAX_ROWS_PER_SECTION = 35;

export interface RenderInput {
  plan: DigestPlan;
  sections: BuiltSection[];
  accountId: string;
  accountName: string;
  unsubscribeUrl?: string | null;
  baseUrl?: string;
}

export function renderDigestSubject(plan: DigestPlan, sections: BuiltSection[]): string {
  const total = sections.reduce((n, s) => n + s.items.length, 0);
  const late = sections.find((s) => s.key === "past_due")?.items.length ?? 0;
  const lateText = late > 0 ? ` (${late} past due)` : "";
  return `Survey-Route: ${plan.subjectLabel} · ${total} item${total === 1 ? "" : "s"}${lateText}`;
}

export function renderDigestHtml(input: RenderInput): string {
  const { plan, sections, accountId, accountName } = input;
  const base = input.baseUrl ?? APP_BASE_URL;
  const intro =
    plan.kind === "monthly"
      ? `Here are this month's and next month's compliance deadlines for ${esc(accountName)}.`
      : `Here is everything due over the next month for ${esc(accountName)}.`;

  const sectionHtml = sections
    .map((section) => {
      const late = section.key === "past_due";
      const hidden = Math.max(0, section.items.length - MAX_ROWS_PER_SECTION);
      // Past due: keep the most recent misses; otherwise the soonest deadlines.
      const shown = hidden === 0
        ? section.items
        : late
          ? section.items.slice(-MAX_ROWS_PER_SECTION)
          : section.items.slice(0, MAX_ROWS_PER_SECTION);
      const more = hidden > 0
        ? `
              <tr><td colspan="3" style="padding:10px 8px;font-size:13px;color:#6b7280;">${hidden} more not shown. <a href="${esc(`${base}/app?account=${accountId}`)}" style="color:#0f766e;">Open Survey-Route</a> to see them all.</td></tr>`
        : "";
      const rows = shown
        .map((item) => {
          const link = facilityLink(item, accountId, base);
          const name = `<a href="${esc(link)}" style="color:#0f766e;font-size:14px"><b>${esc(item.facilityName)}</b></a>`;
          const c = late ? "#b91c1c" : "#6b7280";
          const b = "padding:9px 6px;border-bottom:1px solid #e5e7eb;vertical-align:top";
          return `<tr><td style="${b};white-space:nowrap;font-size:13px"><b${late ? ` style="color:${c}"` : ""}>${esc(formatShortDate(item.dueDate))}</b><br><span style="color:${c};font-size:12px">${esc(relative(plan.today, item.dueDate))}</span></td><td style="${b};font-size:13px;color:#374151">${name}<br>${esc(item.title)}${
            item.detail ? `<br><span style="color:#6b7280;font-size:12px">${esc(item.detail)}</span>` : ""
          }</td><td style="${b};text-align:right;white-space:nowrap;font-size:11px;color:#334155"><b>${esc(CATEGORY_LABEL[item.category])}</b></td></tr>`;
        })
        .join("") + more;
      return `
          <h3 style="margin:28px 0 8px;font-size:16px;color:${late ? "#b91c1c" : "#0f172a"};">${esc(section.title)} <span style="font-weight:400;color:#6b7280;">(${section.items.length})</span></h3>
          <table role="presentation" style="width:100%;border-collapse:collapse;">${rows}
          </table>`;
    })
    .join("");

  const manageUrl = `${base}/app?open=notifications&account=${accountId}`;
  const unsub = `<p style="margin:8px 0 0;color:#6b7280;font-size:12px;"><a href="${esc(manageUrl)}" style="color:#6b7280;">Manage these emails</a>${
    input.unsubscribeUrl
      ? ` &nbsp;·&nbsp; <a href="${esc(input.unsubscribeUrl)}" style="color:#6b7280;">Unsubscribe from all Survey-Route emails</a>`
      : ""
  }</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${esc(renderDigestSubject(plan, sections))}</title></head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f3f4f6;">
  <table role="presentation" style="width:100%;border-collapse:collapse;"><tr><td align="center" style="padding:32px 8px;">
    <table role="presentation" style="width:640px;max-width:100%;border-collapse:collapse;background:#ffffff;border-radius:12px;overflow:hidden;">
      <tr><td style="padding:28px 32px;background:#0f172a;text-align:center;">
        <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:600;">Survey-Route · Upcoming Deadlines</h1>
      </td></tr>
      <tr><td style="padding:28px 32px;">
        <p style="margin:0;color:#374151;font-size:15px;line-height:1.6;">${intro} Tap a facility to open it in Survey-Route. You'll be asked to sign in first if you aren't already.</p>
        ${sectionHtml}
        <a href="${esc(`${base}/app`)}" style="display:block;margin-top:32px;background:#0d9488;color:#ffffff;text-align:center;padding:14px 0;text-decoration:none;border-radius:6px;font-weight:600;font-size:15px;">Open Survey-Route</a>
      </td></tr>
      <tr><td style="padding:20px 32px;background:#f9fafb;border-top:1px solid #e5e7eb;text-align:center;">
        <p style="margin:0;color:#6b7280;font-size:12px;">${
          plan.kind === "monthly"
            ? "Sent on the 1st of each month when there are deadlines to show."
            : "Sent every other Monday when there are deadlines to show."
        }</p>${unsub}
      </td></tr>
    </table>
  </td></tr></table>
</body>
</html>`;
}

export function renderDigestText(input: RenderInput): string {
  const base = input.baseUrl ?? APP_BASE_URL;
  const lines = [renderDigestSubject(input.plan, input.sections), ""];
  for (const section of input.sections) {
    lines.push(`${section.title} (${section.items.length})`);
    for (const item of section.items) {
      lines.push(
        `- ${formatShortDate(item.dueDate)} (${relative(input.plan.today, item.dueDate)}): ${item.facilityName}: ${item.title}`,
      );
      lines.push(`  ${facilityLink(item, input.accountId, base)}`);
    }
    lines.push("");
  }
  lines.push(`Open Survey-Route: ${base}/app`);
  lines.push(`Manage these emails: ${base}/app?open=notifications&account=${input.accountId}`);
  if (input.unsubscribeUrl) lines.push(`Unsubscribe: ${input.unsubscribeUrl}`);
  return lines.join("\n");
}
