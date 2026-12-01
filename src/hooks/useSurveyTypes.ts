import { useState, useEffect, useCallback, useMemo } from 'react';
import { supabase, SurveyType, SurveyField, FacilitySurveyData } from '../lib/supabase';
import { useOnlineStatus } from './useOnlineStatus';
import { useAuth } from '../contexts/AuthContext';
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
  const { user, supabaseUser } = useAuth();
  const canAccessLdarMode = canUserAccessLdarMode(user?.email || supabaseUser?.email);
  const [rawSurveyTypes, setSurveyTypes] = useState<SurveyType[]>([]);
  const surveyTypes = useMemo(
    () => rawSurveyTypes.filter(t => t.system_kind !== 'ldar' || canAccessLdarMode),
    [rawSurveyTypes, canAccessLdarMode],
  );
  const [allFields, setAllFields] = useState<Map<string, SurveyField[]>>(new Map());
  const [allSurveyData, setAllSurveyData] = useState<FacilitySurveyData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
        surveyData: existingCached?.surveyData || [],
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
    if (!isOnline) {
      try {
        const cached = await getCachedAccountSurveyTypes(accountId);
        const merged = await mergeSurveyDataWithOfflineQueue(accountId, cached?.surveyData || []);
        setAllSurveyData(merged);
      } catch {
        // ignore
      }
      return;
    }
    try {
      const { data, error: dataError } = await supabase
        .from('facility_survey_data')
        .select('*');

      if (dataError) throw dataError;
      const merged = await mergeSurveyDataWithOfflineQueue(accountId, (data || []) as FacilitySurveyData[]);
      setAllSurveyData(merged);

      const existingCached = await getCachedAccountSurveyTypes(accountId);
      if (existingCached) {
        void cacheAccountSurveyTypes(accountId, {
          ...existingCached,
          surveyData: merged,
        });
      }
    } catch (err: any) {
      console.error('[useSurveyTypes] Error loading survey data:', err);
    }
  }, [accountId, isOnline]);

  useEffect(() => {
    loadSurveyTypes();
    loadSurveyData();
  }, [loadSurveyTypes, loadSurveyData]);

  useEffect(() => {
    const unsubChange = onOfflineSyncChange(() => {
      void loadSurveyData();
    });
    const unsubComplete = onOfflineSyncCompleted((res) => {
      if (res.syncedMutations > 0 && isOnline) {
        void loadSurveyData();
      }
    });
    return () => {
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

    const filledFieldIds = new Set(
      data.filter(d => d.value !== null && d.value !== undefined && d.value !== '').map(d => d.field_id)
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
