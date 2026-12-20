import { useState, useEffect, useMemo } from 'react';
import {
  Bell,
  Mail,
  Clock,
  Users,
  Save,
  AlertCircle,
  CheckCircle,
  AlertTriangle,
  Wind,
  ShieldCheck,
  ExternalLink,
} from 'lucide-react';
import {
  supabase,
  type NotificationPreferences,
  type Facility,
  type LDARLeak,
  type LDAREquipmentCertification,
} from '../lib/supabase';
import { useAccount } from '../contexts/AccountContext';
import {
  getFacilityLdarCompliance,
  getAccountAnnualLdarReportDeadlines,
  diffDaysFromToday,
  addDaysToIso,
  getTodayInAccountTimeZone,
  LDAR_FREQUENCY_DAYS,
} from '../utils/ldar';
import { formatDate } from '../utils/dateUtils';

interface NotificationSettingsProps {
  userId: string;
  accountId: string;
  facilities?: Facility[];
  onOpenLdarFacility?: (
    facility: Facility,
    tab: 'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory',
  ) => void;
  onOpenLdarHub?: (
    hub: 'ldar_overview' | 'ldar_reports',
    tab?: 'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications',
  ) => void;
}

interface MissingQaSurveyRow {
  id: string;
  facility_id: string;
  survey_date: string;
  survey_method: string;
  inspector_name: string | null;
}

const DEFAULT_REMINDER_DAYS = [30, 14, 7, 1];

export default function NotificationSettings({
  userId,
  accountId,
  facilities: facilitiesProp,
  onOpenLdarFacility,
  onOpenLdarHub,
}: NotificationSettingsProps) {
  const { canAccessMode } = useAccount();
  const canAccessLdar = canAccessMode('ldar');

  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Live LDAR account telemetry for the Compliance Alerts & Coverage Matrix
  const [fallbackFacilities, setFallbackFacilities] = useState<Facility[]>([]);
  const [openLeaks, setOpenLeaks] = useState<LDARLeak[]>([]);
  const [missingQaSurveys, setMissingQaSurveys] = useState<MissingQaSurveyRow[]>([]);
  const [equipmentCerts, setEquipmentCerts] = useState<LDAREquipmentCertification[]>([]);
  const [loadingMatrix, setLoadingMatrix] = useState(false);

  const effectiveFacilities = facilitiesProp ?? fallbackFacilities;

  useEffect(() => {
    void loadPreferences();
  }, [userId, accountId]);

  useEffect(() => {
    if (!canAccessLdar || !accountId) return;
    let active = true;
    const loadLdarMatrixData = async () => {
      setLoadingMatrix(true);
      try {
        const sevenDaysAgo = addDaysToIso(getTodayInAccountTimeZone(), -7);
        const [facRes, leaksRes, qaRes, certsRes] = await Promise.all([
          facilitiesProp
            ? Promise.resolve({ data: null })
            : supabase.from('facilities').select('*').eq('account_id', accountId),
          supabase
            .from('ldar_leaks')
            .select('*')
            .eq('account_id', accountId)
            .neq('status', 'repaired'),
          supabase
            .from('ldar_surveys')
            .select('id, facility_id, survey_date, survey_method, inspector_name')
            .eq('account_id', accountId)
            .eq('status', 'completed')
            .eq('daily_qa_completed', false)
            .in('survey_method', ['OGI', 'Appendix K OGI'])
            .gte('survey_date', sevenDaysAgo),
          supabase
            .from('ldar_equipment_certifications')
            .select('*')
            .eq('account_id', accountId)
            .neq('status', 'maintenance')
            .not('expiration_date', 'is', null),
        ]);
        if (!active) return;
        if (!facilitiesProp && facRes.data) {
          setFallbackFacilities(facRes.data as Facility[]);
        }
        setOpenLeaks((leaksRes.data as LDARLeak[]) || []);
        setMissingQaSurveys((qaRes.data as MissingQaSurveyRow[]) || []);
        setEquipmentCerts((certsRes.data as LDAREquipmentCertification[]) || []);
      } catch (err) {
        console.warn('Unable to load LDAR compliance alert snapshot:', err);
      } finally {
        if (active) setLoadingMatrix(false);
      }
    };
    void loadLdarMatrixData();
    return () => {
      active = false;
    };
  }, [accountId, canAccessLdar, facilitiesProp]);

  const loadPreferences = async () => {
    try {
      setLoading(true);
      const { data, error } = await supabase
        .from('notification_preferences')
        .select('*')
        .eq('user_id', userId)
        .eq('account_id', accountId)
        .maybeSingle();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      if (data) {
        setPreferences({
          ...data,
          receive_ldar_reminders: Boolean(data.receive_ldar_reminders),
          deadline_digest_enabled: data.deadline_digest_enabled ?? true,
        });
      } else {
        const defaultPrefs: Partial<NotificationPreferences> = {
          user_id: userId,
          account_id: accountId,
          receive_spcc_reminders: true,
          receive_inspection_reminders: true,
          receive_ldar_reminders: false,
          reminder_days_before: DEFAULT_REMINDER_DAYS,
          email_enabled: true,
          in_app_enabled: true,
          daily_digest_enabled: false,
          daily_digest_time: '08:00:00',
          notify_for_team_only: false,
          deadline_digest_enabled: true,
        };
        setPreferences(defaultPrefs as NotificationPreferences);
      }
    } catch (error) {
      console.error('Error loading preferences:', error);
      setMessage({ type: 'error', text: 'Failed to load notification preferences' });
    } finally {
      setLoading(false);
    }
  };

  const savePreferences = async (overrideLdarOptIn?: boolean) => {
    if (!preferences) return;

    try {
      setSaving(true);
      setMessage(null);

      const receiveLdar =
        overrideLdarOptIn !== undefined
          ? overrideLdarOptIn
          : Boolean(preferences.receive_ldar_reminders);

      const updateData: Record<string, unknown> = {
        user_id: userId,
        account_id: accountId,
        receive_spcc_reminders: preferences.receive_spcc_reminders,
        receive_inspection_reminders: preferences.receive_inspection_reminders,
        receive_ldar_reminders: receiveLdar,
        reminder_days_before: preferences.reminder_days_before,
        email_enabled: preferences.email_enabled,
        in_app_enabled: preferences.in_app_enabled,
        daily_digest_enabled: preferences.daily_digest_enabled,
        daily_digest_time: preferences.daily_digest_time,
        notify_for_team_only: preferences.notify_for_team_only,
      };
      updateData.deadline_digest_enabled = preferences.deadline_digest_enabled ?? true;

      if (preferences.email_enabled && (preferences as unknown as { email_unsubscribed?: boolean }).email_unsubscribed) {
        updateData.email_unsubscribed = false;
        updateData.unsubscribed_at = null;
      }

      let { error } = await supabase
        .from('notification_preferences')
        .upsert(updateData, {
          onConflict: 'user_id,account_id',
        });

      // The digest switch needs its database column. If that migration
      // hasn't been applied yet, save everything else rather than failing.
      if (error && /deadline_digest_enabled/.test(error.message || '')) {
        delete updateData.deadline_digest_enabled;
        ({ error } = await supabase
          .from('notification_preferences')
          .upsert(updateData, { onConflict: 'user_id,account_id' }));
      }

      if (error) throw error;

      setMessage({ type: 'success', text: 'Notification preferences saved successfully' });
      setTimeout(() => setMessage(null), 3000);

      await loadPreferences();
    } catch (error) {
      console.error('Error saving preferences:', error);
      setMessage({ type: 'error', text: 'Failed to save preferences' });
    } finally {
      setSaving(false);
    }
  };

  const ldarMatrixRows = useMemo(() => {
    if (!canAccessLdar) return [];

    const activeFacs = effectiveFacilities.filter(
      f => f.status !== 'sold' && f.status !== 'shut_in',
    );
    const facById = new Map(effectiveFacilities.map(f => [f.id, f]));

    // 1. Initial 90-day startup surveys
    const initialWindowFacs: Array<{ fac: Facility; dueIso: string; days: number }> = [];
    // 2. Routine primary OGI / Method 21 + sub-facilities
    let routineOverdue = 0;
    let routineDue30 = 0;
    let earliestRoutineFac: Facility | null = null;
    let earliestRoutineDays = Infinity;
    // 3. Secondary 60d/30d AVO walk-arounds
    let avoTrackedCount = 0;
    let avoOverdue = 0;
    let avoDue30 = 0;
    let earliestAvoFac: Facility | null = null;
    let earliestAvoDays = Infinity;
    // 8. Missing Quad O-b Site Plans / Observation Paths
    const missingPlanFacs: Facility[] = [];

    for (const fac of activeFacs) {
      const comp = getFacilityLdarCompliance(fac);
      if (comp.frequency === 'exempt') continue;

      if (comp.isInitialStartupWindow && comp.nextDueDate && comp.daysUntilDue !== null) {
        initialWindowFacs.push({
          fac,
          dueIso: comp.nextDueDate,
          days: comp.daysUntilDue,
        });
      } else if (comp.daysUntilDue !== null) {
        if (comp.daysUntilDue < 0) routineOverdue++;
        else if (comp.daysUntilDue <= 30) routineDue30++;
        if (comp.daysUntilDue < earliestRoutineDays) {
          earliestRoutineDays = comp.daysUntilDue;
          earliestRoutineFac = fac;
        }
      }

      // Include sub-facility split schedules in routine count
      const subs = fac.ldar_equipment_inventory?.sub_facilities || [];
      for (const sub of subs) {
        if (!sub.name || sub.frequency === 'exempt') continue;
        const subFreq = sub.frequency || comp.frequency;
        const subDue =
          sub.next_survey_due ||
          (sub.last_survey_date && subFreq !== 'exempt'
            ? addDaysToIso(sub.last_survey_date, (LDAR_FREQUENCY_DAYS[subFreq] || LDAR_FREQUENCY_DAYS.quarterly).dueDays)
            : null);
        const subDays = diffDaysFromToday(subDue);
        if (subDays !== null) {
          if (subDays < 0) routineOverdue++;
          else if (subDays <= 30) routineDue30++;
          if (subDays < earliestRoutineDays) {
            earliestRoutineDays = subDays;
            earliestRoutineFac = fac;
          }
        }
      }

      if (comp.avoFrequency) {
        avoTrackedCount++;
        if (comp.avoDaysUntilDue !== null) {
          if (comp.avoDaysUntilDue < 0) avoOverdue++;
          else if (comp.avoDaysUntilDue <= 30) avoDue30++;
          if (comp.avoDaysUntilDue < earliestAvoDays) {
            earliestAvoDays = comp.avoDaysUntilDue;
            earliestAvoFac = fac;
          }
        }
      }

      const requiresQuadObPlan =
        (comp.sitePlanState === 'needed' || comp.applicableRegulations.includes('EPA NSPS OOOOb')) &&
        Boolean(fac.first_prod_date || fac.ldar_startup_date || fac.ldar_last_survey_date);
      const hasPlan = Boolean(fac.ldar_site_plan_completed || fac.ldar_site_plan_url);
      const hasPath = Boolean(
        fac.ldar_observation_path_completed ||
          fac.ldar_observation_path_data?.annotated_pdf_url ||
          fac.ldar_site_plan_completed,
      );
      if (requiresQuadObPlan && (!hasPlan || !hasPath)) {
        missingPlanFacs.push(fac);
      }
    }

    initialWindowFacs.sort((a, b) => a.days - b.days);

    // Active leaks on non-sold, non-shut-in facilities
    const activeOpenLeaks = openLeaks.filter(l => {
      const pf = facById.get(l.facility_id);
      return pf?.status !== 'sold' && pf?.status !== 'shut_in';
    });

    const faarLeaks = activeOpenLeaks.filter(l => l.status === 'detected' && !l.first_attempt_date);
    const faarOverdue = faarLeaks.filter(l => (diffDaysFromToday(l.faar_due_date) ?? 1) < 0).length;

    const finalRepairLeaks = activeOpenLeaks.filter(
      l => (l.status === 'detected' && Boolean(l.first_attempt_date)) || l.status === 'repair_attempted',
    );
    const finalRepairOverdue = finalRepairLeaks.filter(
      l => (diffDaysFromToday(l.final_repair_due_date) ?? 1) < 0,
    ).length;

    const confirmLeaks = activeOpenLeaks.filter(l => l.status === 'pending_confirmation');
    const confirmOverdue = confirmLeaks.filter(
      l => (diffDaysFromToday(l.confirmation_due_date) ?? 1) < 0,
    ).length;

    const dorPendingLeaks = activeOpenLeaks.filter(
      l => l.status === 'dor_pending' || l.dor_status === 'pending',
    );
    const dorApprovedLeaks = activeOpenLeaks.filter(l => l.status === 'dor_approved');
    const dorOverdue = dorApprovedLeaks.filter(
      l => (diffDaysFromToday(l.dor_extended_due_date) ?? 1) < 0,
    ).length;

    // Certifications
    let certExpired = 0;
    let certDue30 = 0;
    for (const c of equipmentCerts) {
      const d = diffDaysFromToday(c.expiration_date);
      if (d === null) continue;
      if (d < 0) certExpired++;
      else if (d <= 30) certDue30++;
    }

    // Annual EPA reports
    const annualFilings = getAccountAnnualLdarReportDeadlines(effectiveFacilities);
    const nextApplicableFiling = annualFilings.find(f => f.appliesToAccount) || annualFilings[0];

    type MatrixRow = {
      id: string;
      title: string;
      citation: string;
      schedule: string;
      liveSummary: string;
      tone: 'ok' | 'warn' | 'danger' | 'info';
      actionLabel?: string;
      onAction?: () => void;
    };

    const rows: MatrixRow[] = [
      {
        id: 'initial_startup',
        title: '1. Initial 90-Day Startup Survey (New / Modified Pads)',
        citation: '40 CFR 60.5397b(f)(1) / 60.5397a(f)(1)',
        schedule: '45, 30, 14, 7, 3, 1, 0d before + 1d & weekly overdue',
        liveSummary:
          initialWindowFacs.length === 0
            ? '0 new pads in 90-day startup window'
            : `${initialWindowFacs.length} in 90d startup window (next: ${initialWindowFacs[0].fac.name} · ${formatDate(initialWindowFacs[0].dueIso)})`,
        tone:
          initialWindowFacs.some(x => x.days < 0)
            ? 'danger'
            : initialWindowFacs.some(x => x.days <= 30)
              ? 'warn'
              : initialWindowFacs.length > 0
                ? 'info'
                : 'ok',
        actionLabel: initialWindowFacs.length > 0 && onOpenLdarFacility ? 'View Pad' : undefined,
        onAction:
          initialWindowFacs.length > 0 && onOpenLdarFacility
            ? () => onOpenLdarFacility(initialWindowFacs[0].fac, 'schedule')
            : undefined,
      },
      {
        id: 'routine_ogi',
        title: '2. Routine OGI / Method 21 & Sub-Facility Surveys',
        citation: '40 CFR 60.5397b(g) (90d) · 60.5397a (180d) · State Rules',
        schedule: '30, 14, 7, 1, 0d before + 1d & weekly overdue',
        liveSummary:
          routineOverdue > 0
            ? `${routineOverdue} overdue · ${routineDue30} due within 30d`
            : routineDue30 > 0
              ? `0 overdue · ${routineDue30} due within 30d`
              : 'All routine OGI & sub-facility schedules > 30d out',
        tone: routineOverdue > 0 ? 'danger' : routineDue30 > 0 ? 'warn' : 'ok',
        actionLabel: onOpenLdarHub
          ? 'Open Schedule'
          : earliestRoutineFac && onOpenLdarFacility
            ? 'View Next'
            : undefined,
        onAction: onOpenLdarHub
          ? () => onOpenLdarHub('ldar_overview', 'insights')
          : earliestRoutineFac && onOpenLdarFacility
            ? () => onOpenLdarFacility(earliestRoutineFac!, 'schedule')
            : undefined,
      },
      {
        id: 'avo_walkaround',
        title: '3. Bi-Monthly (60d) & Monthly (30d) AVO Walk-Arounds',
        citation: '40 CFR 60.5397b(g)(1)(iv) · NM OCD 19.15.27',
        schedule: '14, 7, 3, 1, 0d before + 1d & weekly overdue (independent of OGI timer)',
        liveSummary:
          avoTrackedCount === 0
            ? 'No pads currently require secondary AVO schedule'
            : avoOverdue > 0
              ? `${avoOverdue} AVO overdue · ${avoDue30} due within 30d (${avoTrackedCount} pads tracked)`
              : avoDue30 > 0
                ? `${avoDue30} AVO due within 30d (${avoTrackedCount} pads tracked)`
                : `${avoTrackedCount} Quad O-b / AVO pads tracked · 0 due within 30d`,
        tone: avoOverdue > 0 ? 'danger' : avoDue30 > 0 ? 'warn' : 'ok',
        actionLabel: earliestAvoFac && onOpenLdarFacility ? 'View Next AVO' : undefined,
        onAction:
          earliestAvoFac && onOpenLdarFacility
            ? () => onOpenLdarFacility(earliestAvoFac!, 'schedule')
            : undefined,
      },
      {
        id: 'leak_faar',
        title: '4. Leak — First Attempt at Repair (FAAR)',
        citation: '5d (TX/CO/NM/PA/UT) · 15d (OOOOb/OK/WY) · 30d (OOOOa)',
        schedule: '5, 3, 1, 0d before + daily while overdue',
        liveSummary:
          faarLeaks.length === 0
            ? '0 open leaks awaiting first repair attempt'
            : `${faarLeaks.length} awaiting FAAR${faarOverdue > 0 ? ` (${faarOverdue} overdue)` : ''}`,
        tone: faarOverdue > 0 ? 'danger' : faarLeaks.length > 0 ? 'warn' : 'ok',
        actionLabel: faarLeaks.length > 0 && onOpenLdarHub ? 'Open Leaks' : undefined,
        onAction:
          faarLeaks.length > 0 && onOpenLdarHub
            ? () => onOpenLdarHub('ldar_overview', 'leaks')
            : undefined,
      },
      {
        id: 'leak_final_repair',
        title: '5. Leak — Final Repair Completion',
        citation: '15d (TX/NM/PA/UT) · 30d (OOOOb/OOOOa/OK/CO/WY)',
        schedule: '7, 5, 3, 1, 0d before + daily (first 3d) & weekly overdue',
        liveSummary:
          finalRepairLeaks.length === 0
            ? '0 open leaks pending final repair'
            : `${finalRepairLeaks.length} pending final repair${finalRepairOverdue > 0 ? ` (${finalRepairOverdue} overdue)` : ''}`,
        tone: finalRepairOverdue > 0 ? 'danger' : finalRepairLeaks.length > 0 ? 'warn' : 'ok',
        actionLabel: finalRepairLeaks.length > 0 && onOpenLdarHub ? 'Open Leaks' : undefined,
        onAction:
          finalRepairLeaks.length > 0 && onOpenLdarHub
            ? () => onOpenLdarHub('ldar_overview', 'leaks')
            : undefined,
      },
      {
        id: 'leak_confirmation',
        title: '6. Leak — Re-Monitor / Repair Verification',
        citation: '40 CFR 60.5397b(h)(4) (15d OOOOb/State · 30d OOOOa/WY)',
        schedule: '5, 3, 1, 0d before + daily (first 3d) & weekly overdue',
        liveSummary:
          confirmLeaks.length === 0
            ? '0 repaired leaks awaiting verification re-survey'
            : `${confirmLeaks.length} awaiting re-monitor${confirmOverdue > 0 ? ` (${confirmOverdue} overdue)` : ''}`,
        tone: confirmOverdue > 0 ? 'danger' : confirmLeaks.length > 0 ? 'warn' : 'ok',
        actionLabel: confirmLeaks.length > 0 && onOpenLdarHub ? 'Open Leaks' : undefined,
        onAction:
          confirmLeaks.length > 0 && onOpenLdarHub
            ? () => onOpenLdarHub('ldar_overview', 'leaks')
            : undefined,
      },
      {
        id: 'leak_dor',
        title: '7. Delay of Repair (DOR) Sign-Off & Shutdown Cap',
        citation: '40 CFR 60.5397b(h)(3) (Next Shutdown or 2-Yr Max)',
        schedule: 'Pending approval: 7, 5, 3, 1, 0d · Approved shutdown: 30, 14, 7, 1, 0d',
        liveSummary:
          dorPendingLeaks.length === 0 && dorApprovedLeaks.length === 0
            ? '0 leaks on Delay of Repair'
            : `${dorPendingLeaks.length} awaiting sign-off · ${dorApprovedLeaks.length} approved DOR${dorOverdue > 0 ? ` (${dorOverdue} overdue)` : ''}`,
        tone:
          dorOverdue > 0
            ? 'danger'
            : dorPendingLeaks.length > 0
              ? 'warn'
              : dorApprovedLeaks.length > 0
                ? 'info'
                : 'ok',
        actionLabel:
          (dorPendingLeaks.length > 0 || dorApprovedLeaks.length > 0) && onOpenLdarHub
            ? 'Open DOR Queue'
            : undefined,
        onAction:
          (dorPendingLeaks.length > 0 || dorApprovedLeaks.length > 0) && onOpenLdarHub
            ? () => onOpenLdarHub('ldar_overview', 'dor')
            : undefined,
      },
      {
        id: 'site_plan',
        title: '8. Quad O-b Site Plan & Observation Walking Path',
        citation: '40 CFR 60.5397b(b)–(d) (Pads Post-12/6/2022)',
        schedule: '30, 14, 7, 1, 0d before initial due + bi-weekly until uploaded/completed',
        liveSummary:
          missingPlanFacs.length === 0
            ? 'All active Quad O-b pads have Site Plan & Observation Path'
            : `${missingPlanFacs.length} Quad O-b pad${missingPlanFacs.length === 1 ? '' : 's'} need Site Plan / Path (${missingPlanFacs.slice(0, 2).map(f => f.name).join(', ')}${missingPlanFacs.length > 2 ? '…' : ''})`,
        tone: missingPlanFacs.length > 0 ? 'warn' : 'ok',
        actionLabel: missingPlanFacs.length > 0 && onOpenLdarFacility ? 'Open First Pad' : undefined,
        onAction:
          missingPlanFacs.length > 0 && onOpenLdarFacility
            ? () => onOpenLdarFacility(missingPlanFacs[0], 'site_plan')
            : undefined,
      },
      {
        id: 'daily_qa',
        title: '9. Daily OGI Camera QA Verification Check',
        citation: '40 CFR 60.5397b(c)(7) / EPA Appendix K',
        schedule: 'Days 0, 1, 3, 7 if an OGI survey is logged without Daily QA checked',
        liveSummary:
          missingQaSurveys.length === 0
            ? '0 unverified OGI surveys in past 7 days'
            : `${missingQaSurveys.length} recent OGI survey${missingQaSurveys.length === 1 ? '' : 's'} missing Daily QA check`,
        tone: missingQaSurveys.length > 0 ? 'danger' : 'ok',
        actionLabel:
          missingQaSurveys.length > 0 &&
          onOpenLdarFacility &&
          facById.has(missingQaSurveys[0].facility_id)
            ? 'Verify Survey'
            : undefined,
        onAction:
          missingQaSurveys.length > 0 &&
          onOpenLdarFacility &&
          facById.has(missingQaSurveys[0].facility_id)
            ? () => onOpenLdarFacility(facById.get(missingQaSurveys[0].facility_id)!, 'surveys')
            : undefined,
      },
      {
        id: 'equipment_certs',
        title: '10. OGI Cameras, Cal Gas & Inspector Certifications',
        citation: '40 CFR 60.5397b / EPA Method 21 Calibration',
        schedule: '30, 14, 7, 1, 0d before expiration + 1d & weekly expired',
        liveSummary:
          equipmentCerts.length === 0
            ? '0 expiring cameras or certifications registered'
            : certExpired > 0
              ? `${certExpired} expired · ${certDue30} expiring within 30d (${equipmentCerts.length} tracked)`
              : certDue30 > 0
                ? `${certDue30} expiring within 30d (${equipmentCerts.length} tracked)`
                : `${equipmentCerts.length} tracked · all current (> 30d)`,
        tone: certExpired > 0 ? 'danger' : certDue30 > 0 ? 'warn' : 'ok',
        actionLabel: onOpenLdarHub ? 'Certifications' : undefined,
        onAction: onOpenLdarHub
          ? () => onOpenLdarHub('ldar_overview', 'certifications')
          : undefined,
      },
      {
        id: 'annual_epa_filings',
        title: '11. Annual EPA Filings (Subpart W · OOOOb & OOOOa CEDRI)',
        citation: '40 CFR 98.236 (Mar 31) · 60.5420b (Aug 4) · 60.5420a (Oct 30)',
        schedule: '60, 30, 14, 7, 3, 1, 0d before each applicable EPA filing deadline',
        liveSummary: nextApplicableFiling
          ? `Next: ${nextApplicableFiling.title.replace('EPA ', '')} due ${formatDate(nextApplicableFiling.dueDateIso)} (${nextApplicableFiling.daysUntilDue}d · ${nextApplicableFiling.matchingFacilityCount} pads)`
          : 'Mar 31 Subpart W · Aug 4 Quad O-b · Oct 30 Quad O-a',
        tone:
          nextApplicableFiling && nextApplicableFiling.daysUntilDue < 0
            ? 'danger'
            : nextApplicableFiling && nextApplicableFiling.daysUntilDue <= 30
              ? 'warn'
              : 'info',
        actionLabel: onOpenLdarHub ? 'LDAR Reports' : undefined,
        onAction: onOpenLdarHub ? () => onOpenLdarHub('ldar_reports') : undefined,
      },
    ];

    return rows;
  }, [
    canAccessLdar,
    effectiveFacilities,
    equipmentCerts,
    missingQaSurveys,
    onOpenLdarFacility,
    onOpenLdarHub,
    openLeaks,
  ]);

  if (loading) {
    return (
      <div className="flex items-center justify-center p-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500"></div>
      </div>
    );
  }

  if (!preferences) {
    return (
      <div className="p-4 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 rounded-lg">
        Failed to load notification preferences
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {message && (
        <div
          className={`p-4 rounded-lg flex items-center gap-2 ${
            message.type === 'success'
              ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300'
              : 'bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300'
          }`}
        >
          {message.type === 'success' ? (
            <CheckCircle className="w-5 h-5" />
          ) : (
            <AlertCircle className="w-5 h-5" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Bell className="w-5 h-5 text-blue-500" />
          Notification Types
        </h3>

        <div className="space-y-4">
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.receive_spcc_reminders}
              onChange={e =>
                setPreferences({ ...preferences, receive_spcc_reminders: e.target.checked })
              }
              className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <div className="font-medium text-gray-900 dark:text-white">
                SPCC Compliance Reminders
              </div>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Receive notifications for SPCC plan due dates and recertifications
              </div>
            </div>
          </label>

          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.receive_inspection_reminders}
              onChange={e =>
                setPreferences({ ...preferences, receive_inspection_reminders: e.target.checked })
              }
              className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <div className="font-medium text-gray-900 dark:text-white">
                Annual SPCC Inspection Reminders
              </div>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Receive notifications for annual SPCC inspection due dates and overdue inspections
              </div>
            </div>
          </label>

          {canAccessLdar && (
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(preferences.receive_ldar_reminders)}
                onChange={e =>
                  setPreferences({ ...preferences, receive_ldar_reminders: e.target.checked })
                }
                className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <div>
                <div className="font-medium text-gray-900 dark:text-white">
                  LDAR Compliance Reminders (All 11 Regulatory Clocks)
                </div>
                <div className="text-sm text-gray-500 dark:text-gray-400">
                  Opt in to automated alerts for 90-day startup surveys, routine OGI &amp; 60-day AVO
                  windows, leak FAAR/repair/confirmation/DOR deadlines, Quad O-b Site Plans, Daily
                  Camera QA checks, certifications, and annual EPA CEDRI / Subpart W filings
                </div>
              </div>
            </label>
          )}
        </div>
      </div>

      {canAccessLdar && (
        <div data-tour="ldar-notifications-matrix" className="bg-white dark:bg-gray-800 rounded-lg border border-teal-200 dark:border-teal-800/60 p-6">
          <div className="flex flex-wrap items-start justify-between gap-3 mb-4 pb-4 border-b border-gray-200 dark:border-gray-700">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Wind className="w-5 h-5 text-teal-600 dark:text-teal-400" />
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
                  LDAR Compliance Notifications &amp; Live Coverage Matrix
                </h3>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/35 dark:text-emerald-300">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  11 / 11 Rules Tracked
                </span>
              </div>
              <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                Every EPA &amp; State LDAR compliance deadline tracked by Survey Route, its automated
                reminder schedule, and live posture across this account right now. Alerts automatically
                honor each user&apos;s assigned states, mode permissions, and paused shut-in/sold pads.
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {preferences.receive_ldar_reminders ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200 dark:bg-teal-900/30 dark:text-teal-200 dark:border-teal-700">
                  <CheckCircle className="w-3.5 h-3.5" />
                  Your LDAR Alerts: Enabled
                </span>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setPreferences(prev =>
                      prev ? { ...prev, receive_ldar_reminders: true } : prev,
                    );
                    void savePreferences(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-100 text-amber-900 border border-amber-300 hover:bg-amber-200 dark:bg-amber-900/35 dark:text-amber-200 dark:border-amber-700 transition-colors"
                >
                  <Bell className="w-3.5 h-3.5" />
                  Opted Out — Click to Enable LDAR Alerts
                </button>
              )}
            </div>
          </div>

          {loadingMatrix ? (
            <div className="py-6 text-center text-sm text-gray-500 dark:text-gray-400">
              Checking live LDAR compliance posture...
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-gray-200 dark:border-gray-700 text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    <th className="py-2.5 pr-3 font-semibold">LDAR Notification &amp; Rule</th>
                    <th className="py-2.5 px-3 font-semibold">Coverage</th>
                    <th className="py-2.5 px-3 font-semibold">Automated Trigger Schedule</th>
                    <th className="py-2.5 pl-3 font-semibold">Live Account Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/70">
                  {ldarMatrixRows.map(row => {
                    const statusBadge =
                      row.tone === 'danger'
                        ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/25 dark:text-red-300 dark:border-red-800'
                        : row.tone === 'warn'
                          ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-900/25 dark:text-amber-300 dark:border-amber-800'
                          : row.tone === 'info'
                            ? 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/25 dark:text-blue-300 dark:border-blue-800'
                            : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-300 dark:border-emerald-800/70';

                    return (
                      <tr key={row.id} className="align-top">
                        <td className="py-3 pr-3">
                          <div className="font-semibold text-gray-900 dark:text-white">
                            {row.title}
                          </div>
                          <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                            {row.citation}
                          </div>
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/35 dark:text-emerald-300">
                            <CheckCircle className="w-3 h-3" />
                            Covered
                          </span>
                        </td>
                        <td className="py-3 px-3 text-xs text-gray-600 dark:text-gray-300">
                          {row.schedule}
                        </td>
                        <td className="py-3 pl-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium border ${statusBadge}`}
                            >
                              {row.liveSummary}
                            </span>
                            {row.actionLabel && row.onAction && (
                              <button
                                type="button"
                                onClick={row.onAction}
                                className="inline-flex items-center gap-1 text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline whitespace-nowrap"
                              >
                                {row.actionLabel}
                                <ExternalLink className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Clock className="w-5 h-5 text-blue-500" />
          Reminder Schedule
        </h3>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Automated compliance checks run daily at{' '}
          <strong className="text-gray-900 dark:text-white">7:00 AM CST (8:00 AM CDT)</strong> and
          deliver in-app and email alerts for any approaching or overdue deadlines enabled above.
        </p>
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Mail className="w-5 h-5 text-blue-500" />
          Delivery Methods
        </h3>

        <div className="space-y-4">
          {(preferences as unknown as { email_unsubscribed?: boolean; unsubscribed_at?: string }).email_unsubscribed && (
            <div className="p-4 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-yellow-600 dark:text-yellow-400 mt-0.5" />
                <div className="flex-1">
                  <div className="font-medium text-yellow-800 dark:text-yellow-200 mb-1">
                    Email Notifications Disabled
                  </div>
                  <div className="text-sm text-yellow-700 dark:text-yellow-300 mb-2">
                    You previously unsubscribed from all email notifications.
                    {(preferences as unknown as { unsubscribed_at?: string }).unsubscribed_at && (
                      <span className="block mt-1">
                        Unsubscribed on:{' '}
                        {new Date(
                          (preferences as unknown as { unsubscribed_at: string }).unsubscribed_at,
                        ).toLocaleDateString('en-US', { timeZone: 'America/Chicago' })}
                      </span>
                    )}
                  </div>
                  <div className="text-sm text-yellow-700 dark:text-yellow-300 mb-3">
                    To receive email notifications again, enable &quot;Email Notifications&quot;
                    below and save your preferences.
                  </div>
                </div>
              </div>
            </div>
          )}

          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.email_enabled}
              onChange={e => setPreferences({ ...preferences, email_enabled: e.target.checked })}
              className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <div className="font-medium text-gray-900 dark:text-white">Email Notifications</div>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                {(preferences as unknown as { email_unsubscribed?: boolean }).email_unsubscribed
                  ? 'Re-enable email notifications (you will need to save to confirm)'
                  : 'Send reminders to your email address'}
              </div>
            </div>
          </label>

          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.in_app_enabled}
              onChange={e => setPreferences({ ...preferences, in_app_enabled: e.target.checked })}
              className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <div className="font-medium text-gray-900 dark:text-white">In-App Notifications</div>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Show notifications in the application bell menu
              </div>
            </div>
          </label>

          <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={preferences.deadline_digest_enabled ?? true}
                onChange={(e) => setPreferences({ ...preferences, deadline_digest_enabled: e.target.checked })}
                className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <div>
                <div className="font-medium">Upcoming Deadline Emails</div>
                <div className="text-sm text-gray-500 dark:text-gray-400">
                  Every other Monday: the next month of deadlines. On the 1st: this month and next month.
                  Each facility links straight to it. Skipped when there is nothing due.
                </div>
              </div>
          </label>

          <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={preferences.daily_digest_enabled}
                onChange={e =>
                  setPreferences({ ...preferences, daily_digest_enabled: e.target.checked })
                }
                className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <div className="flex-1">
                <div className="font-medium text-gray-900 dark:text-white">
                  Consolidate Into One Daily Digest Email
                </div>
                <div className="text-sm text-gray-500 dark:text-gray-400">
                  Bundle multiple morning LDAR alerts into a single consolidated summary email
                  instead of individual emails per item
                </div>
              </div>
            </label>
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Users className="w-5 h-5 text-blue-500" />
          Notification Scope
        </h3>

        <div className="space-y-4">
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={preferences.notify_for_team_only}
              onChange={e =>
                setPreferences({ ...preferences, notify_for_team_only: e.target.checked })
              }
              className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <div className="font-medium text-gray-900 dark:text-white">
                Only notify for my team&apos;s facilities
              </div>
              <div className="text-sm text-gray-500 dark:text-gray-400">
                Only receive notifications for facilities assigned to your team (state and mode
                access permissions are always enforced automatically)
              </div>
            </div>
          </label>
        </div>
      </div>

      <div className="flex justify-end">
        <button
          onClick={() => void savePreferences()}
          disabled={saving}
          className="flex items-center gap-2 px-6 py-2.5 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Save className="w-4 h-4" />
          {saving ? 'Saving...' : 'Save Preferences'}
        </button>
      </div>
    </div>
  );
}
