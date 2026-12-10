import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase, SurveyType, SurveyField, FacilitySurveyData } from '../lib/supabase';
import { fetchAllPages } from '../lib/fetchAllPages';
import { useOnlineStatus } from './useOnlineStatus';
import { useAccount } from '../contexts/AccountContext';
import { canUserAccessLdarMode } from '../utils/ldar';
import {
  cacheAccountSurveyTypes,
  getCachedAccountSurveyTypes,
  mergeSurveyDataWithOfflineQueue,
  onOfflineSyncChange,
  onOfflineSyncCompleted,
} from '../lib/offlineSyncEngine';

interface UseSurveyTypesResult {
  surveyTypes: SurveyType[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  getFieldsForType: (surveyTypeId: string) => SurveyField[];
  getSurveyData: (facilityId: string, surveyTypeId: string) => FacilitySurveyData[];
  getCompletionStatus: (facilityId: string, surveyTypeId: string) => { completed: number; total: number; percent: number };
  allFields: Map<string, SurveyField[]>;
  allSurveyData: FacilitySurveyData[];
  refreshSurveyData: () => Promise<void>;
}

export function useSurveyTypes(accountId: string): UseSurveyTypesResult {
  const { isOnline } = useOnlineStatus();
  const { allowedModes, isAgencyAdmin, accountRole } = useAccount();
  const isAdminOrOwner = isAgencyAdmin || accountRole === 'account_admin';
  const canAccessLdarMode = canUserAccessLdarMode(allowedModes, isAdminOrOwner);
  const [rawSurveyTypes, setSurveyTypes] = useState<SurveyType[]>([]);
  const surveyTypes = useMemo(
    () =>
      rawSurveyTypes.filter((t) => {
        if (t.system_kind === 'ldar' && !canAccessLdarMode) return false;
        if (isAdminOrOwner || allowedModes == null) return true;
        const key = t.system_kind || t.id;
        return allowedModes.includes(key) || allowedModes.includes(t.id);
      }),
    [rawSurveyTypes, canAccessLdarMode, isAdminOrOwner, allowedModes],
  );
  const [allFields, setAllFields] = useState<Map<string, SurveyField[]>>(new Map());
  const [allSurveyData, setAllSurveyData] = useState<FacilitySurveyData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest loadSurveyData call may apply its result.
  const surveyDataLoadSeqRef = useRef(0);
  const rawSurveyTypesRef = useRef<SurveyType[]>([]);
  const allFieldsRef = useRef<Map<string, SurveyField[]>>(new Map());
  const allSurveyDataRef = useRef<FacilitySurveyData[]>([]);
  useEffect(() => { rawSurveyTypesRef.current = rawSurveyTypes; }, [rawSurveyTypes]);
  useEffect(() => { allFieldsRef.current = allFields; }, [allFields]);
  useEffect(() => { allSurveyDataRef.current = allSurveyData; }, [allSurveyData]);

  const loadSurveyTypes = useCallback(async () => {
    if (!accountId) {
      setLoading(false);
      return;
    }

    // Hydrate from IndexedDB cache first so custom survey modes and fields work offline.
    try {
      const cached = await getCachedAccountSurveyTypes(accountId);
      if (cached) {
        setSurveyTypes(cached.surveyTypes || []);
        const map = new Map<string, SurveyField[]>();
        for (const [typeId, fields] of Object.entries(cached.fieldsByType || {})) {
          map.set(typeId, fields);
        }
        setAllFields(map);
        const mergedData = await mergeSurveyDataWithOfflineQueue(accountId, cached.surveyData || []);
        setAllSurveyData(mergedData);
      }
    } catch {
      // ignore cache errors
    }

    if (!isOnline) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(null);

      // Load enabled survey types
      const { data: types, error: typesError } = await supabase
        .from('survey_types')
        .select('*')
        .eq('account_id', accountId)
        .eq('enabled', true)
        .order('sort_order', { ascending: true });

      if (typesError) throw typesError;
      const loadedTypes = types || [];
      setSurveyTypes(loadedTypes);

      // Load fields for all enabled types
      const fieldsMap = new Map<string, SurveyField[]>();
      const fieldsRecord: Record<string, SurveyField[]> = {};
      if (loadedTypes.length > 0) {
        const typeIds = loadedTypes.map(t => t.id);
        const { data: fields, error: fieldsError } = await supabase
          .from('survey_fields')
          .select('*')
          .in('survey_type_id', typeIds)
          .order('sort_order', { ascending: true });

        if (fieldsError) throw fieldsError;

        for (const typeId of typeIds) {
          const list = (fields || []).filter(f => f.survey_type_id === typeId);
          fieldsMap.set(typeId, list);
          fieldsRecord[typeId] = list;
        }
      }
      setAllFields(fieldsMap);

      const existingCached = await getCachedAccountSurveyTypes(accountId);
      void cacheAccountSurveyTypes(accountId, {
        surveyTypes: loadedTypes,
        fieldsByType: fieldsRecord,
        surveyData: existingCached?.surveyData?.length ? existingCached.surveyData : allSurveyDataRef.current,
      });
    } catch (err: any) {
      console.error('[useSurveyTypes] Error loading survey types:', err);
      setError(err.message || 'Failed to load survey types');
    } finally {
      setLoading(false);
    }
  }, [accountId, isOnline]);

  const loadSurveyData = useCallback(async () => {
    if (!accountId) return;
    const seq = ++surveyDataLoadSeqRef.current;
    if (!isOnline) {
      try {
        const cached = await getCachedAccountSurveyTypes(accountId);
        const merged = await mergeSurveyDataWithOfflineQueue(accountId, cached?.surveyData || []);
        if (seq !== surveyDataLoadSeqRef.current) return;
        setAllSurveyData(merged);
      } catch {
        // ignore
      }
      return;
    }
    try {
      // Only this account's rows (via the survey type), explicit columns, and
      // paged with a stable order so PostgREST's 1,000-row cap can't silently
      // cut the list. `photos` is left out on purpose (legacy rows hold
      // multi-MB base64): saves add photos against the row as it is on the
      // server (online, and on offline replay), and no list view shows them.
      // Rows here therefore have `photos` undefined unless a queued offline
      // save adds some.
      const { data, error: dataError } = await fetchAllPages<FacilitySurveyData & { survey_types?: unknown }>(() =>
        supabase
          .from('facility_survey_data')
          .select('id, facility_id, survey_type_id, field_id, value, completed_by, completed_at, created_at, updated_at, survey_types!inner(account_id)')
          .eq('survey_types.account_id', accountId)
          .order('id') as unknown as { range(from: number, to: number): PromiseLike<{ data: (FacilitySurveyData & { survey_types?: unknown })[] | null; error: unknown }> },
      );

      // Never apply or cache a partial list.
      if (dataError) throw dataError;
      const rows = (data || []).map(row => {
        const { survey_types: _join, ...fields } = row; // eslint-disable-line @typescript-eslint/no-unused-vars
        return fields as FacilitySurveyData;
      });
      const merged = await mergeSurveyDataWithOfflineQueue(accountId, rows);
      if (seq !== surveyDataLoadSeqRef.current) return;
      setAllSurveyData(merged);

      const existingCached = await getCachedAccountSurveyTypes(accountId);
      const fallbackFieldsRecord: Record<string, SurveyField[]> = {};
      allFieldsRef.current.forEach((list, k) => {
        fallbackFieldsRecord[k] = list;
      });
      void cacheAccountSurveyTypes(accountId, {
        surveyTypes: existingCached?.surveyTypes || rawSurveyTypesRef.current,
        fieldsByType: existingCached?.fieldsByType || fallbackFieldsRecord,
        surveyData: merged,
      });
    } catch (err: any) {
      console.error('[useSurveyTypes] Error loading survey data:', err);
    }
  }, [accountId, isOnline]);

  useEffect(() => {
    loadSurveyTypes();
    loadSurveyData();
  }, [loadSurveyTypes, loadSurveyData]);

  useEffect(() => {
    // A single flush emits several change events; coalesce them into one reload.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleReload = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void loadSurveyData();
      }, 750);
    };
    const unsubChange = onOfflineSyncChange(scheduleReload);
    const unsubComplete = onOfflineSyncCompleted((res) => {
      if (res.syncedMutations > 0 && isOnline) {
        scheduleReload();
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubChange();
      unsubComplete();
    };
  }, [isOnline, loadSurveyData]);

  const getFieldsForType = useCallback((surveyTypeId: string): SurveyField[] => {
    return allFields.get(surveyTypeId) || [];
  }, [allFields]);

  const getSurveyData = useCallback((facilityId: string, surveyTypeId: string): FacilitySurveyData[] => {
    return allSurveyData.filter(d => d.facility_id === facilityId && d.survey_type_id === surveyTypeId);
  }, [allSurveyData]);

  const getCompletionStatus = useCallback((facilityId: string, surveyTypeId: string): { completed: number; total: number; percent: number } => {
    const fields = getFieldsForType(surveyTypeId);
    const data = getSurveyData(facilityId, surveyTypeId);
    const total = fields.length;
    if (total === 0) return { completed: 0, total: 0, percent: 0 };

    const fieldsById = new Map(fields.map(f => [f.id, f]));
    const filledFieldIds = new Set(
      data
        .filter(d => {
          if (Array.isArray(d.photos) && d.photos.length > 0) return true;
          if (d.value === null || d.value === undefined || d.value === '') return false;
          if (Array.isArray(d.value) && d.value.length === 0) return false;
          const field = fieldsById.get(d.field_id);
          if (d.value === false && field?.field_type === 'checkbox') return false;
          if (d.value === 0 && field?.field_type === 'rating') return false;
          return true;
        })
        .map(d => d.field_id),
    );
    const completed = fields.filter(f => filledFieldIds.has(f.id)).length;
    const percent = Math.round((completed / total) * 100);

    return { completed, total, percent };
  }, [getFieldsForType, getSurveyData]);

  return {
    surveyTypes,
    loading,
    error,
    refresh: loadSurveyTypes,
    getFieldsForType,
    getSurveyData,
    getCompletionStatus,
    allFields,
    allSurveyData,
    refreshSurveyData: loadSurveyData,
  };
}
