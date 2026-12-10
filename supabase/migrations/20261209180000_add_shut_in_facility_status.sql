/*
  # Add 'shut_in' to facilities.status

  Expands the `facilities.status` CHECK constraint from `('active', 'sold')`
  to `('active', 'shut_in', 'sold')`. Default remains `'active'`.
*/

ALTER TABLE public.facilities
  DROP CONSTRAINT IF EXISTS facilities_status_check;

ALTER TABLE public.facilities
  ADD CONSTRAINT facilities_status_check
  CHECK (status IN ('active', 'shut_in', 'sold'));

COMMENT ON COLUMN public.facilities.status IS
  'Facility operational status: active (default), shut_in, or sold.';
