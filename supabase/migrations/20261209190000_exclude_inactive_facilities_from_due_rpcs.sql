/*
  # Exclude sold and shut-in facilities from upcoming/overdue compliance RPCs

  Updates `get_upcoming_due_facilities` and `get_overdue_facilities` so that
  facilities whose operational status is `'sold'` or `'shut_in'` are never
  returned as due or overdue for SPCC plans or annual inspections.
*/

CREATE OR REPLACE FUNCTION public.get_upcoming_due_facilities(
  p_account_id uuid,
  p_days_ahead integer DEFAULT 30,
  p_notification_type text DEFAULT NULL
)
RETURNS TABLE (
  facility_id uuid,
  facility_name text,
  notification_type text,
  due_date date,
  days_until_due integer,
  status text,
  metadata jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY

  -- Get SPCC compliance due dates (active facilities only)
  SELECT
    f.id as facility_id,
    f.name as facility_name,
    'spcc'::text as notification_type,
    sct.current_renewal_due_date as due_date,
    sct.days_until_due,
    sct.compliance_status as status,
    jsonb_build_object(
      'initial_production_date', sct.initial_production_date,
      'renewal_cycle_number', sct.renewal_cycle_number,
      'is_initial_plan', (sct.renewal_cycle_number = 0),
      'last_notification_sent', sct.notification_sent_at
    ) as metadata
  FROM public.facilities f
  INNER JOIN public.spcc_compliance_tracking sct ON f.id = sct.facility_id
  WHERE sct.account_id = p_account_id
    AND COALESCE(f.status, 'active') = 'active'
    AND sct.current_renewal_due_date IS NOT NULL
    AND sct.days_until_due <= p_days_ahead
    AND sct.days_until_due >= 0
    AND sct.is_compliant = false
    AND (p_notification_type IS NULL OR p_notification_type = 'spcc')
    AND (sct.notification_sent_at IS NULL OR sct.notification_sent_at < now() - interval '24 hours')

  UNION ALL

  -- Get inspection due dates (active facilities only)
  SELECT
    f.id as facility_id,
    f.name as facility_name,
    'inspection'::text as notification_type,
    f.next_inspection_due as due_date,
    (f.next_inspection_due - CURRENT_DATE) as days_until_due,
    CASE
      WHEN f.next_inspection_due < CURRENT_DATE THEN 'overdue'
      WHEN f.next_inspection_due <= CURRENT_DATE + 7 THEN 'due_soon'
      ELSE 'upcoming'
    END as status,
    jsonb_build_object(
      'last_inspection_date', f.last_inspection_date,
      'inspection_frequency_days', f.inspection_frequency_days,
      'last_notification_sent', f.inspection_due_notification_sent_at
    ) as metadata
  FROM public.facilities f
  WHERE f.account_id = p_account_id
    AND COALESCE(f.status, 'active') = 'active'
    AND f.next_inspection_due IS NOT NULL
    AND f.next_inspection_due <= CURRENT_DATE + p_days_ahead
    AND f.next_inspection_due >= CURRENT_DATE
    AND (p_notification_type IS NULL OR p_notification_type = 'inspection')
    AND (f.inspection_due_notification_sent_at IS NULL OR f.inspection_due_notification_sent_at < now() - interval '24 hours')

  ORDER BY due_date ASC, facility_name ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_overdue_facilities(p_account_id uuid)
RETURNS TABLE (
  facility_id uuid,
  facility_name text,
  notification_type text,
  due_date date,
  days_overdue integer,
  status text,
  metadata jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY

  -- Get overdue SPCC compliance (active facilities only)
  SELECT
    f.id as facility_id,
    f.name as facility_name,
    'spcc'::text as notification_type,
    sct.current_renewal_due_date as due_date,
    ABS(sct.days_until_due) as days_overdue,
    'overdue'::text as status,
    jsonb_build_object(
      'initial_production_date', sct.initial_production_date,
      'renewal_cycle_number', sct.renewal_cycle_number,
      'is_initial_plan', (sct.renewal_cycle_number = 0)
    ) as metadata
  FROM public.facilities f
  INNER JOIN public.spcc_compliance_tracking sct ON f.id = sct.facility_id
  WHERE sct.account_id = p_account_id
    AND COALESCE(f.status, 'active') = 'active'
    AND sct.current_renewal_due_date IS NOT NULL
    AND sct.days_until_due < 0
    AND sct.compliance_status = 'overdue'

  UNION ALL

  -- Get overdue inspections (active facilities only)
  SELECT
    f.id as facility_id,
    f.name as facility_name,
    'inspection'::text as notification_type,
    f.next_inspection_due as due_date,
    (CURRENT_DATE - f.next_inspection_due) as days_overdue,
    'overdue'::text as status,
    jsonb_build_object(
      'last_inspection_date', f.last_inspection_date,
      'inspection_frequency_days', f.inspection_frequency_days
    ) as metadata
  FROM public.facilities f
  WHERE f.account_id = p_account_id
    AND COALESCE(f.status, 'active') = 'active'
    AND f.next_inspection_due IS NOT NULL
    AND f.next_inspection_due < CURRENT_DATE

  ORDER BY days_overdue DESC, facility_name ASC;
END;
$$;

COMMENT ON FUNCTION public.get_upcoming_due_facilities IS
  'Returns active facilities (excluding sold and shut_in) with SPCC or inspection due dates within specified days ahead';
COMMENT ON FUNCTION public.get_overdue_facilities IS
  'Returns active facilities (excluding sold and shut_in) with overdue SPCC plans or inspections';
