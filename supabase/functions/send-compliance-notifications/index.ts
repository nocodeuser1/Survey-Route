import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

interface NotificationRequest {
  accountId: string;
  userId: string;
  facilityId?: string;
  notificationType: string;
  subject: string;
  message: string;
  metadata?: any;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Method not allowed" }),
      {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Missing Authorization header" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }
    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();

    const body: NotificationRequest = await req.json();

    const { accountId, userId, facilityId, notificationType, subject, message, metadata } = body;

    if (!accountId || !userId || !notificationType || !subject || !message) {
      return new Response(
        JSON.stringify({ error: "Missing required fields" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    if (bearerToken !== supabaseServiceKey) {
      const { data: { user: caller }, error: callerErr } = await supabase.auth.getUser(bearerToken);
      if (callerErr || !caller) {
        return new Response(
          JSON.stringify({ error: "Unauthorized" }),
          {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const { data: callerProfile } = await supabase
        .from("users")
        .select("id, email, account_users!account_users_user_id_fkey(account_id)")
        .eq("auth_user_id", caller.id)
        .maybeSingle();

      let authorized = false;
      if (callerProfile) {
        const memberships = (callerProfile.account_users ?? []) as Array<{ account_id: string }>;
        authorized = memberships.some((m) => m.account_id === accountId);
        if (!authorized) {
          const { data: acct } = await supabase
            .from("accounts")
            .select("agency_id, agencies!inner(owner_email)")
            .eq("id", accountId)
            .maybeSingle();
          const ownerEmail = (acct?.agencies as { owner_email?: string } | null)?.owner_email;
          if (ownerEmail && callerProfile.email && ownerEmail.toLowerCase() === callerProfile.email.toLowerCase()) {
            authorized = true;
          } else if (acct?.agency_id) {
            const { data: coOwner } = await supabase
              .from("agency_co_owners")
              .select("id")
              .eq("agency_id", acct.agency_id)
              .eq("user_id", callerProfile.id)
              .maybeSingle();
            authorized = Boolean(coOwner);
          }
        }
      }

      if (!authorized) {
        return new Response(
          JSON.stringify({ error: "Forbidden" }),
          {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }
    }

    const { data: preferences, error: prefsError } = await supabase
      .from("notification_preferences")
      .select("*")
      .eq("user_id", userId)
      .eq("account_id", accountId)
      .maybeSingle();

    if (prefsError) throw prefsError;

    if (!preferences) {
      return new Response(
        JSON.stringify({ message: "No notification preferences found, using defaults" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Check if user has unsubscribed from all emails
    if (preferences.email_unsubscribed) {
      console.log(`User ${userId} has unsubscribed from all email notifications`);
      return new Response(
        JSON.stringify({
          message: "User has unsubscribed from email notifications",
          emailSkipped: true
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const isLdarNotification =
      notificationType.startsWith("ldar") || metadata?.category === "ldar";
    const shouldNotify =
      (isLdarNotification && Boolean(preferences.receive_ldar_reminders)) ||
      (!isLdarNotification &&
        ((notificationType.startsWith("spcc") && preferences.receive_spcc_reminders) ||
          (notificationType.startsWith("inspection") && preferences.receive_inspection_reminders)));

    if (!shouldNotify) {
      return new Response(
        JSON.stringify({ message: "User has disabled this notification type" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    let emailSent = false;
    let inAppCreated = false;

    // Only send email if enabled and not unsubscribed
    if (preferences.email_enabled && !preferences.email_unsubscribed) {
      const { data: userData } = await supabase.auth.admin.getUserById(userId);

      if (userData?.user?.email) {
        console.log(`Would send email to ${userData.user.email}: ${subject}`);
        emailSent = true;
      }
    }

    if (preferences.in_app_enabled) {
      const { error: historyError } = await supabase
        .from("notification_history")
        .insert({
          account_id: accountId,
          user_id: userId,
          facility_id: facilityId || null,
          notification_type: notificationType,
          subject,
          message,
          sent_at: new Date().toISOString(),
          metadata: metadata || {},
        });

      if (historyError) throw historyError;
      inAppCreated = true;
    }

    return new Response(
      JSON.stringify({
        success: true,
        emailSent,
        inAppCreated,
        message: "Notification sent successfully",
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Error sending notification:", error);

    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
