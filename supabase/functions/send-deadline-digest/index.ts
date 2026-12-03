/**
 * send-deadline-digest
 *
 * Bulk deadline emails (see ../_shared/deadlineDigest.ts for the rules):
 *  - every other Monday: the next month of deadlines
 *  - the 1st of each month: this month on top, next month below
 * Nothing is sent to a person whose list would be empty.
 *
 * Called once a day by the Netlify scheduled function
 * netlify/functions/deadline-digest.mts. On days that are not digest days it
 * returns without doing anything. Each person gets each digest at most once
 * (tracked in notification_history.metadata.dedupe_key), so extra calls are
 * harmless.
 *
 * Manual runs (service-role key required), JSON body or query string:
 *   { "dry_run": true }                 build everything, send nothing, return a preview
 *   { "force": "monthly" | "biweekly" } run that digest today even if it isn't the day
 *   { "date": "2027-01-01" }            pretend today is this date
 *   { "account_id": "...", "user_id": "..." }  limit to one account / one person
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import {
  APP_BASE_URL,
  DIGEST_TIME_ZONE,
  buildSections,
  collectDeadlines,
  dateInZone,
  filterForRecipient,
  planDigest,
  renderDigestHtml,
  renderDigestSubject,
  renderDigestText,
  type DigestCert,
  type DigestFacility,
  type DigestKind,
  type DigestLeak,
} from "../_shared/deadlineDigest.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const FROM = "Survey-Route <notifications@mail.survey-route.com>";
const PAGE = 1000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// deno-lint-ignore no-explicit-any
type Supa = ReturnType<typeof createClient<any>>;

/** Reads every row of a query, 1,000 at a time (PostgREST caps each page). */
async function selectAll<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}

const FACILITY_COLUMNS = [
  "id", "name", "status", "team_assignment", "first_prod_date",
  "ldar_survey_frequency", "ldar_primary_method", "ldar_last_survey_date", "ldar_next_survey_due",
  "spcc_plan_url", "spcc_pe_stamp_date", "recertified_date", "spcc_workflow_status",
  "spcc_completion_type", "spcc_inspection_date",
].join(", ");

async function loadAccountDeadlineInputs(supabase: Supa, accountId: string) {
  const facilities = await selectAll<DigestFacility>((a, b) =>
    supabase.from("facilities").select(FACILITY_COLUMNS).eq("account_id", accountId).order("id").range(a, b)
  );

  const inspections = await selectAll<{ facility_id: string; conducted_at: string }>((a, b) =>
    supabase
      .from("inspections")
      .select("facility_id, conducted_at")
      .eq("account_id", accountId)
      .eq("status", "completed")
      .order("id")
      .range(a, b)
  );
  const latestInspectionAt = new Map<string, string>();
  for (const row of inspections) {
    if (!row.facility_id || !row.conducted_at) continue;
    const prev = latestInspectionAt.get(row.facility_id);
    if (!prev || new Date(row.conducted_at) > new Date(prev)) latestInspectionAt.set(row.facility_id, row.conducted_at);
  }

  let leaks: DigestLeak[] = [];
  let certs: DigestCert[] = [];
  let ldarEnabled = facilities.some((f) => !!f.ldar_last_survey_date);
  try {
    leaks = await selectAll<DigestLeak>((a, b) =>
      supabase
        .from("ldar_leaks")
        .select("id, facility_id, leak_tag_id, component_type, status, first_attempt_date, faar_due_date, final_repair_due_date, confirmation_due_date, dor_extended_due_date")
        .eq("account_id", accountId)
        .neq("status", "repaired")
        .order("id")
        .range(a, b)
    );
    certs = await selectAll<DigestCert>((a, b) =>
      supabase
        .from("ldar_equipment_certifications")
        .select("id, name, model, serial_number, assigned_to, expiration_date")
        .eq("account_id", accountId)
        .neq("status", "maintenance")
        .not("expiration_date", "is", null)
        .order("id")
        .range(a, b)
    );
    if (leaks.length > 0 || certs.length > 0) ldarEnabled = true;
  } catch (err) {
    console.warn(`[digest] LDAR tables unavailable for ${accountId}:`, err instanceof Error ? err.message : err);
  }

  return { facilities, latestInspectionAt, leaks, certs, ldarEnabled };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const supabase = createClient(supabaseUrl, serviceKey);

    const url = new URL(req.url);
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        body = (await req.json()) ?? {};
      } catch {
        body = {};
      }
    }
    const opt = (k: string) => (body[k] ?? url.searchParams.get(k) ?? undefined) as string | boolean | undefined;

    const dryRun = opt("dry_run") === true || opt("dry_run") === "true" || opt("dry_run") === "1";
    const forceRaw = opt("force");
    const force = forceRaw === "monthly" || forceRaw === "biweekly" ? (forceRaw as DigestKind) : null;
    const dateOverride = typeof opt("date") === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(opt("date"))) ? String(opt("date")) : null;
    const onlyAccount = typeof opt("account_id") === "string" ? String(opt("account_id")) : null;
    const onlyUser = typeof opt("user_id") === "string" ? String(opt("user_id")) : null;

    // Overrides can force sends or reveal data, so only the service role may use them.
    if (dryRun || force || dateOverride || onlyAccount || onlyUser) {
      const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!serviceKey || bearer !== serviceKey) {
        return json({ error: "dry_run, force, date, account_id and user_id need the service-role key" }, 403);
      }
    }

    const today = dateOverride ?? dateInZone(new Date(), DIGEST_TIME_ZONE);
    const plan = planDigest(today, force);
    if (!plan) return json({ today, sent: 0, message: "Not a digest day" });
    if (!dryRun && !resendKey) throw new Error("RESEND_API_KEY is not configured");

    let accountsQuery = supabase.from("accounts").select("id, account_name").eq("status", "active");
    if (onlyAccount) accountsQuery = accountsQuery.eq("id", onlyAccount);
    const { data: accounts, error: accountsError } = await accountsQuery;
    if (accountsError) throw accountsError;

    const results: Array<Record<string, unknown>> = [];
    let sent = 0;

    for (const account of accounts ?? []) {
      let prefsQuery = supabase.from("notification_preferences").select("*").eq("account_id", account.id);
      if (onlyUser) prefsQuery = prefsQuery.eq("user_id", onlyUser);
      const { data: prefs, error: prefsError } = await prefsQuery;
      if (prefsError) {
        console.error(`[digest] preferences for ${account.id}:`, prefsError.message);
        continue;
      }
      const recipients = (prefs ?? []).filter(
        // deadline_digest_enabled is added by a migration; until it runs, treat it as on.
        (p) => p.email_enabled !== false && !p.email_unsubscribed && p.deadline_digest_enabled !== false,
      );
      if (recipients.length === 0) continue;

      const inputs = await loadAccountDeadlineInputs(supabase, account.id);
      const allItems = collectDeadlines(inputs);

      const teamByUser = new Map<string, string | null>();
      const { data: teamRows } = await supabase
        .from("account_users")
        .select("user_id, team_assignment")
        .eq("account_id", account.id);
      for (const row of teamRows ?? []) {
        teamByUser.set(row.user_id, row.team_assignment == null ? null : String(row.team_assignment));
      }

      for (const pref of recipients) {
        const items = filterForRecipient(allItems, pref, teamByUser.get(pref.user_id) ?? null);
        const sections = buildSections(plan, items);
        const itemCount = sections.reduce((n, s) => n + s.items.length, 0);
        const summary: Record<string, unknown> = {
          account: account.account_name,
          user_id: pref.user_id,
          items: itemCount,
          sections: sections.map((s) => ({ title: s.title, count: s.items.length })),
        };

        if (itemCount === 0) {
          results.push({ ...summary, status: "skipped_empty" });
          continue;
        }

        const { data: already } = await supabase
          .from("notification_history")
          .select("id")
          .eq("user_id", pref.user_id)
          .eq("account_id", account.id)
          .contains("metadata", { dedupe_key: plan.dedupeKey })
          .limit(1);
        if (already && already.length > 0 && !dryRun) {
          results.push({ ...summary, status: "already_sent" });
          continue;
        }

        const { data: userData } = await supabase.auth.admin.getUserById(pref.user_id);
        const email = userData?.user?.email ?? null;
        if (!email) {
          results.push({ ...summary, status: "no_email" });
          continue;
        }

        const renderInput = {
          plan,
          sections,
          accountId: account.id,
          accountName: account.account_name ?? "your account",
          unsubscribeUrl: pref.unsubscribe_token ? `${APP_BASE_URL}/unsubscribe?token=${pref.unsubscribe_token}` : null,
        };
        const subject = renderDigestSubject(plan, sections);
        const html = renderDigestHtml(renderInput);
        const text = renderDigestText(renderInput);

        if (dryRun) {
          results.push({ ...summary, status: "dry_run", email, subject, text, ...(onlyUser ? { html } : {}) });
          continue;
        }

        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${resendKey}` },
          body: JSON.stringify({ from: FROM, to: [email], subject, html, text }),
        });
        if (!res.ok) {
          const err = await res.text();
          console.error(`[digest] Resend failed for ${email}:`, err);
          results.push({ ...summary, status: "send_failed", error: err.slice(0, 300) });
          continue;
        }

        sent++;
        // Records the send (dedupe) and puts a matching entry in the in-app feed.
        const { error: histErr } = await supabase.from("notification_history").insert({
          account_id: account.id,
          user_id: pref.user_id,
          facility_id: null,
          notification_type: "daily_digest",
          subject,
          message: `${itemCount} deadline${itemCount === 1 ? "" : "s"} emailed to ${email}.`,
          sent_at: new Date().toISOString(),
          dismissed_at: pref.in_app_enabled === false ? new Date().toISOString() : null,
          metadata: { category: "deadline_digest", digest_kind: plan.kind, dedupe_key: plan.dedupeKey, item_count: itemCount },
        });
        if (histErr) console.error("[digest] notification_history insert failed:", histErr.message);
        results.push({ ...summary, status: "sent", email });
      }
    }

    return json({ today, kind: plan.kind, dryRun, sent, results });
  } catch (error) {
    console.error("[digest] failed:", error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
