/*
  # Deadline digest emails: per-person on/off switch

  The send-deadline-digest function emails a bulk list of upcoming deadlines
  every other Monday (next month) and on the 1st (this month + next month).
  This column lets each person opt out of those digests without turning off
  all email. Defaults to on. The function treats a missing column as "on",
  so it works before this migration is applied.
*/
ALTER TABLE public.notification_preferences
  ADD COLUMN IF NOT EXISTS deadline_digest_enabled boolean NOT NULL DEFAULT true;
