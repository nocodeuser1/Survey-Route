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
 * Who gets it: account admins only (Israel's choice, 2026-12-03), which
 * includes the agency owner, unless they turned email or the digest off or
 * unsubscribed. Set the DEADLINE_DIGEST_AUDIENCE secret to "members"
 * (everyone in the account) or "opted_in" (only people with saved
 * notification settings) to change that.
 *
 * A digest missed on its day is made up on the next run (up to 2 days late).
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
  planDigestWithCatchUp,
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
  const loadFacilities = (columns: string) =>
    selectAll<DigestFacility>((a, b) =>
      supabase.from("facilities").select(columns).eq("account_id", accountId).order("id").range(a, b)
    );
  let facilities: DigestFacility[];
  try {
    facilities = await loadFacilities(`${FACILITY_COLUMNS}, state_code`);
  } catch {
    // state_code is a newer column; carry on without it if its migration has not run.
    facilities = await loadFacilities(FACILITY_COLUMNS);
  }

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


interface Recipient {
  /** public.users.id */
  profileId: string | null;
  /** auth.users.id */
  authId: string | null;
  email: string | null;
  role: string | null;
  team: string | null;
  allowedStates: string[] | null;
  allowedModes: string[] | null;
  // deno-lint-ignore no-explicit-any
  pref: Record<string, any> | null;
}

/**
 * Account members joined with their saved preferences. Preference and
 * history rows have been written with either the profile id or the auth id,
 * so both are matched.
 */
async function loadRecipients(supabase: Supa, accountId: string, agencyId: string | null): Promise<Recipient[]> {
  const { data: members, error: memErr } = await supabase
    .from("account_users")
    // "*" so this keeps working whether or not the allowed_states / allowed_modes migration has run.
    .select("*")
    .eq("account_id", accountId);
  if (memErr) throw new Error(memErr.message);
  const { data: prefs, error: prefErr } = await supabase
    .from("notification_preferences")
    .select("*")
    .eq("account_id", accountId);
  if (prefErr) throw new Error(prefErr.message);

  // The agency owner administers every account in the agency, often without
  // an account_users row, so count them as an admin here.
  let ownerProfileId: string | null = null;
  if (agencyId) {
    const { data: agency } = await supabase.from("agencies").select("owner_email").eq("id", agencyId).maybeSingle();
    if (agency?.owner_email) {
      const { data: owner } = await supabase.from("users").select("id").ilike("email", agency.owner_email).maybeSingle();
      ownerProfileId = owner?.id ?? null;
    }
  }

  const ids = new Set<string>();
  if (ownerProfileId) ids.add(ownerProfileId);
  for (const m of members ?? []) ids.add(m.user_id);
  for (const p of prefs ?? []) ids.add(p.user_id);
  const idList = [...ids];
  // deno-lint-ignore no-explicit-any
  const profiles: any[] = [];
  if (idList.length > 0) {
    for (const col of ["id", "auth_user_id"]) {
      const { data, error } = await supabase.from("users").select("id, auth_user_id, email").in(col, idList);
      if (error) throw new Error(error.message);
      for (const row of data ?? []) if (!profiles.some((p) => p.id === row.id)) profiles.push(row);
    }
  }

  const out = new Map<string, Recipient>();
  const keyFor = (anyId: string) => {
    const prof = profiles.find((p) => p.id === anyId || p.auth_user_id === anyId);
    return { key: prof?.id ?? anyId, prof };
  };
  const ensure = (anyId: string): Recipient => {
    const { key, prof } = keyFor(anyId);
    let r = out.get(key);
    if (!r) {
      r = {
        profileId: prof?.id ?? null,
        authId: prof?.auth_user_id ?? (prof ? null : anyId),
        email: prof?.email ?? null,
        role: null,
        team: null,
        allowedStates: null,
        allowedModes: null,
        pref: null,
      };
      out.set(key, r);
    }
    return r;
  };
  for (const m of members ?? []) {
    const r = ensure(m.user_id);
    r.role = m.role ?? null;
    r.team = m.team_assignment == null ? null : String(m.team_assignment);
    r.allowedStates = Array.isArray(m.allowed_states) ? m.allowed_states.map(String) : null;
    r.allowedModes = Array.isArray(m.allowed_modes) ? m.allowed_modes.map(String) : null;
  }
  for (const p of prefs ?? []) ensure(p.user_id).pref = p;
  if (ownerProfileId) ensure(ownerProfileId).role = "account_admin";

  for (const r of out.values()) {
    if (!r.email && r.authId) {
      const { data } = await supabase.auth.admin.getUserById(r.authId);
      r.email = data?.user?.email ?? null;
    }
  }
  return [...out.values()];
}

function recipientIds(r: Recipient): string[] {
  return [r.pref?.user_id, r.profileId, r.authId].filter((v, i, a): v is string => !!v && a.indexOf(v) === i);
}

/** Resend allows a couple of requests per second; back off and retry on 429/5xx. */
async function sendEmail(resendKey: string, payload: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 700 * 2 ** (attempt - 1)));
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${resendKey}` },
        body: JSON.stringify(payload),
      });
      if (res.ok) return { ok: true };
      last = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      if (res.status !== 429 && res.status < 500) break;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, error: last };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const audience = (Deno.env.get("DEADLINE_DIGEST_AUDIENCE") ?? "admins").toLowerCase();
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
    const onlyEmail = typeof opt("email") === "string" ? String(opt("email")).toLowerCase() : null;

    // Overrides can force sends or reveal data, so only the service role may use them.
    if (dryRun || force || dateOverride || onlyAccount || onlyUser || onlyEmail) {
      const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!serviceKey || bearer !== serviceKey) {
        return json({ error: "dry_run, force, date, account_id, user_id and email need the service-role key" }, 403);
      }
    }

    const today = dateOverride ?? dateInZone(new Date(), DIGEST_TIME_ZONE);
    const plan = force || dateOverride ? planDigest(today, force) : planDigestWithCatchUp(today);
    if (!plan) return json({ today, sent: 0, message: "Not a digest day" });
    if (!dryRun && !resendKey) throw new Error("RESEND_API_KEY is not configured");

    let accountsQuery = supabase.from("accounts").select("id, account_name, agency_id").eq("status", "active");
    if (onlyAccount) accountsQuery = accountsQuery.eq("id", onlyAccount);
    const { data: accounts, error: accountsError } = await accountsQuery;
    if (accountsError) throw accountsError;

    const results: Array<Record<string, unknown>> = [];
    let sent = 0;
    let failed = 0;

    for (const account of accounts ?? []) {
      // One account's bad data must not stop the others.
      try {
        const everyone = await loadRecipients(supabase, account.id, account.agency_id ?? null);
        const recipients = everyone.filter((r) => {
          if (onlyUser && !recipientIds(r).includes(onlyUser)) return false;
          if (onlyEmail && (r.email ?? "").toLowerCase() !== onlyEmail) return false;
          if (audience === "opted_in" && !r.pref) return false;
          if (audience === "admins" && r.role !== "account_admin") return false;
          const p = r.pref;
          // deadline_digest_enabled is added by a migration; until it runs, treat it as on.
          return !p || (p.email_enabled !== false && !p.email_unsubscribed && p.deadline_digest_enabled !== false);
        });
        if (recipients.length === 0) continue;

        const inputs = await loadAccountDeadlineInputs(supabase, account.id);
        const allItems = collectDeadlines(inputs);

        for (const r of recipients) {
          const ids = recipientIds(r);
          const items = filterForRecipient(allItems, r.pref ?? {}, r.team, {
            isAdmin: r.role === "account_admin",
            allowedStates: r.allowedStates,
            allowedModes: r.allowedModes,
          });
          const sections = buildSections(plan, items);
          const itemCount = sections.reduce((n, s) => n + s.items.length, 0);
          const summary: Record<string, unknown> = {
            account: account.account_name,
            email: r.email,
            items: itemCount,
            sections: sections.map((s) => ({ title: s.title, count: s.items.length })),
          };

          if (itemCount === 0) {
            results.push({ ...summary, status: "skipped_empty" });
            continue;
          }
          if (!r.email) {
            results.push({ ...summary, status: "no_email" });
            continue;
          }

          const { data: already } = await supabase
            .from("notification_history")
            .select("id")
            .in("user_id", ids)
            .eq("account_id", account.id)
            .contains("metadata", { dedupe_key: plan.dedupeKey })
            .limit(1);
          if (already && already.length > 0 && !dryRun) {
            results.push({ ...summary, status: "already_sent" });
            continue;
          }

          // No preference row means no unsubscribe token. A row is deliberately not
          // created here: the daily alert job emails everyone who has one. The
          // email's "Manage these emails" link covers those people instead.
          const token: string | null = r.pref?.unsubscribe_token ?? null;
          const unsubscribeUrl = token ? `${APP_BASE_URL}/unsubscribe?token=${token}` : null;

          const renderInput = {
            plan,
            sections,
            accountId: account.id,
            accountName: account.account_name ?? "your account",
            unsubscribeUrl,
          };
          const subject = renderDigestSubject(plan, sections);
          const html = renderDigestHtml(renderInput);
          const text = renderDigestText(renderInput);

          if (dryRun) {
            results.push({ ...summary, status: "dry_run", subject, text, ...(onlyUser || onlyEmail ? { html } : {}) });
            continue;
          }

          const outcome = await sendEmail(resendKey!, {
            from: FROM,
            to: [r.email],
            subject,
            html,
            text,
            ...(unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` } } : {}),
          });
          if (!outcome.ok) {
            failed++;
            console.error(`[digest] Resend failed for ${r.email}:`, outcome.error);
            results.push({ ...summary, status: "send_failed", error: outcome.error });
            continue;
          }

          sent++;
          // Records the send (so nobody gets it twice) and adds it to the in-app feed.
          let recorded = false;
          for (const id of ids) {
            const { error: histErr } = await supabase.from("notification_history").insert({
              account_id: account.id,
              user_id: id,
              facility_id: null,
              notification_type: "daily_digest",
              subject,
              message: `${itemCount} deadline${itemCount === 1 ? "" : "s"} emailed to ${r.email}.`,
              sent_at: new Date().toISOString(),
              dismissed_at: r.pref?.in_app_enabled === false ? new Date().toISOString() : null,
              metadata: { category: "deadline_digest", digest_kind: plan.kind, dedupe_key: plan.dedupeKey, item_count: itemCount },
            });
            if (!histErr) {
              recorded = true;
              break;
            }
            console.warn(`[digest] history insert with id ${id} failed:`, histErr.message);
          }
          if (!recorded) console.error(`[digest] could not record send for ${r.email}; a re-run may resend`);
          results.push({ ...summary, status: "sent" });
        }
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[digest] account ${account.id} failed:`, message);
        results.push({ account: account.account_name, status: "account_failed", error: message });
      }
    }

    return json({ today, kind: plan.kind, catchUp: plan.catchUp === true, audience, dryRun, sent, failed, results });
  } catch (error) {
    console.error("[digest] failed:", error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
