/*
  # Add opt-in receive_ldar_reminders preference to notification_preferences

  Adds a dedicated `receive_ldar_reminders` boolean column (defaulting to false)
  so any user on an account can opt in to LDAR email and in-app reminders
  (survey windows, leak FAAR/final repair/confirmation/DOR deadlines, and
  expiring OGI cameras or certifications) without automatically enabling them
  for existing users.
*/

ALTER TABLE public.notification_preferences
  ADD COLUMN IF NOT EXISTS receive_ldar_reminders boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.notification_preferences.receive_ldar_reminders IS
  'Opt-in flag for LDAR compliance reminders (survey windows, leak repair/confirmation/DOR deadlines, expiring OGI cameras/certs). Defaults to false.';
