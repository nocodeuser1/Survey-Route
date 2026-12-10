/*
  # Add gate lock and gate code tracking to facilities

  Adds two columns to `public.facilities`:
    - `has_gate_lock` (boolean, NOT NULL, DEFAULT false): whether the facility
      has a locked gate.
    - `gate_code` (text, NULL): optional gate code when `has_gate_lock` is true
      (stored as text to preserve leading zeros and keypad characters like `#`
      or `*`).
*/

ALTER TABLE public.facilities
  ADD COLUMN IF NOT EXISTS has_gate_lock boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS gate_code text;

COMMENT ON COLUMN public.facilities.has_gate_lock IS
  'Whether the facility has a locked gate. Defaults to false.';

COMMENT ON COLUMN public.facilities.gate_code IS
  'Optional gate access code (stored as text to preserve leading zeros and #/* characters).';
