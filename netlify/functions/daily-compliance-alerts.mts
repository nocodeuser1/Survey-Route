declare const Netlify: {
  env: {
    get(key: string): string | undefined;
  };
};

export default async (req: Request) => {
  const supabaseUrl = (
    Netlify.env.get("SUPABASE_URL") ||
    Netlify.env.get("VITE_SUPABASE_URL") ||
    ""
  ).replace(/\/+$/, "");

  const supabaseKey =
    Netlify.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
    Netlify.env.get("VITE_SUPABASE_ANON_KEY") ||
    "";

  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      "Missing Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY)."
    );
  }

  let nextRun = "unknown";
  try {
    const body = (await req.json()) as { next_run?: string };
    if (body?.next_run) nextRun = body.next_run;
  } catch {
    // Manual invocation or empty body
  }

  const endpoint = `${supabaseUrl}/functions/v1/check-compliance-due-dates`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 25_000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${supabaseKey}`,
        apikey: supabaseKey,
      },
      body: JSON.stringify({ trigger: "netlify-scheduled", next_run: nextRun }),
      signal: controller.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `check-compliance-due-dates returned HTTP ${response.status}: ${text.slice(0, 500)}`
      );
    }

    console.log(
      `[daily-compliance-alerts] Completed successfully (next_run=${nextRun}): ${text}`
    );
  } finally {
    clearTimeout(timeoutId);
  }
};

// Runs daily at 13:00 UTC (7:00 AM CST / 8:00 AM CDT)
export const config = {
  schedule: "0 13 * * *",
};
