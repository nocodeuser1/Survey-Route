declare const Netlify: {
  env: {
    get(key: string): string | undefined;
  };
};

/**
 * Daily trigger for the bulk deadline emails. The Supabase function decides
 * whether today is a digest day (1st of the month, or every other Monday)
 * and sends nothing otherwise, so running it daily is safe.
 */
export default async () => {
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
    throw new Error("Missing Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).");
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/send-deadline-digest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${supabaseKey}`,
        apikey: supabaseKey,
      },
      body: JSON.stringify({ trigger: "netlify-scheduled" }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`send-deadline-digest returned HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    console.log(`[deadline-digest] ${text.slice(0, 2000)}`);
  } finally {
    clearTimeout(timeoutId);
  }
};

// Daily at 13:15 UTC (7:15 AM CST / 8:15 AM CDT), just after the daily alerts.
export const config = {
  schedule: "15 13 * * *",
};
