import { useState, useEffect } from 'react';
import { Save, FolderOpen, Edit2, Trash2, X, Check, Clock } from 'lucide-react';
import { supabase, RoutePlan } from '../lib/supabase';
import LoadingSpinner from './LoadingSpinner';
import {
  cacheAccountSavedRoutes,
  getCachedAccountSavedRoutes,
  isOfflineNow,
} from '../lib/offlineSyncEngine';

interface SavedRoutesManagerProps {
  accountId: string;
  currentRouteId?: string;
  onLoadRoute: (route: RoutePlan) => Promise<boolean | void> | boolean | void;
  onSaveCurrentRoute?: (name: string) => Promise<boolean | void> | boolean | void;
  onRouteRenamed?: (routeId: string, name: string) => void;
  autoOpen?: boolean;
  hideButtons?: boolean;
}

export default function SavedRoutesManager({
  accountId,
  currentRouteId,
  onLoadRoute,
  onSaveCurrentRoute,
  onRouteRenamed,
  autoOpen = false,
  hideButtons = false,
}: SavedRoutesManagerProps) {
  const [savedRoutes, setSavedRoutes] = useState<RoutePlan[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(autoOpen);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [saveName, setSaveName] = useState('');
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [loadingRouteId, setLoadingRouteId] = useState<string | null>(null);

  const calculateRouteMetrics = (route: RoutePlan) => {
    const planData = route.plan_data;

    let totalVisitMinutes = 0;
    let totalRouteMinutes = 0;
    let facilityCount = 0;

    if (planData && planData.routes) {
      planData.routes.forEach((dayRoute: any) => {
        const drive = dayRoute.totalDriveTime || 0;
        const visit = dayRoute.totalVisitTime || 0;
        totalVisitMinutes += visit;
        totalRouteMinutes += dayRoute.totalTime || (drive + visit);
        if (dayRoute.facilities) {
          facilityCount += dayRoute.facilities.length;
        }
      });
    }

    const totalMinutes = totalRouteMinutes;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = Math.round(totalMinutes % 60);

    const avgMinutesOnsite = facilityCount > 0 ? Math.round(totalVisitMinutes / facilityCount) : 0;

    return {
      totalHours: hours,
      totalMinutes: minutes,
      avgMinutesOnsite,
      // Live count derived from plan_data.routes — bypasses any stale
      // total_facilities column (e.g. routes saved before commit 89df0e8
      // got the wrong account-wide count baked in). Fall back to the
      // stored column only if plan_data is missing somehow.
      facilityCount,
    };
  };

  useEffect(() => {
    if (isOpen) {
      loadSavedRoutes();
    }
  }, [isOpen, accountId]);

  const loadSavedRoutes = async () => {
    // Track loading so the modal can show a spinner instead of a brief
    // "No saved routes yet" flash while the query is in flight.
    setIsLoading(true);
    try {
      const cached = await getCachedAccountSavedRoutes(accountId);
      if (cached.length > 0 || isOfflineNow()) {
        setSavedRoutes(cached);
      }
      if (isOfflineNow()) return;

      const { data, error } = await supabase
        .from('route_plans')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      const loaded = (data || []) as RoutePlan[];
      setSavedRoutes(loaded);
      void cacheAccountSavedRoutes(accountId, loaded);
    } catch (err) {
      console.error('Error loading saved routes:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSave = async () => {
    if (!onSaveCurrentRoute) return;

    const routeName = saveName.trim() || `Route ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}`;
    const saved = await onSaveCurrentRoute(routeName);
    if (saved === false) return;
    setSaveName('');
    setShowSaveDialog(false);
    loadSavedRoutes();
  };

  const handleRename = async (id: string) => {
    if (!editingName.trim()) return;

    try {
      const cleanName = editingName.trim();
      const { error } = await supabase.rpc('rename_saved_route', {
        target_account_id: accountId,
        target_route_plan_id: id,
        target_name: cleanName,
      });

      if (error) throw error;

      setSavedRoutes(routes =>
        routes.map(r => (r.id === id ? { ...r, name: cleanName } : r))
      );
      onRouteRenamed?.(id, cleanName);
      setEditingId(null);
      setEditingName('');
    } catch (err) {
      console.error('Error renaming route:', err);
    }
  };

  const handleDelete = async (id: string) => {
    if (id === currentRouteId) return;
    if (!confirm(
      'Delete this saved route? Any active outing for it will be archived. Photo history will be preserved.',
    )) return;

    try {
      const { error } = await supabase.rpc('delete_saved_route', {
        target_account_id: accountId,
        target_route_plan_id: id,
      });

      if (error) throw error;

      setSavedRoutes(routes => routes.filter(r => r.id !== id));
    } catch (err) {
      console.error('Error deleting route:', err);
      alert(err instanceof Error ? err.message : 'The saved route could not be deleted.');
    }
  };

  const handleLoad = async (route: RoutePlan) => {
    if (loadingRouteId) return;
    setLoadingRouteId(route.id);
    try {
      const loaded = await onLoadRoute(route);
      if (loaded === false) return;
      setIsOpen(false);
    } finally {
      setLoadingRouteId(null);
    }
  };

  return (
    <div className="relative">
      {!hideButtons && <div className="flex gap-2">
        {onSaveCurrentRoute && (
          <button
            onClick={() => setShowSaveDialog(true)}
            className="flex items-center gap-2 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors"
          >
            <Save className="w-4 h-4" />
            <span className="hidden sm:inline">Save Route</span>
          </button>
        )}
        <button
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
        >
          <FolderOpen className="w-4 h-4" />
          <span className="hidden sm:inline">Load Route</span>
        </button>
      </div>}

      {showSaveDialog && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md w-full">
            <h3 className="text-lg font-semibold mb-4 text-gray-900 dark:text-white">Save Current Route</h3>
            <input
              type="text"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="Enter route name (optional)"
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg mb-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSave();
                if (e.key === 'Escape') setShowSaveDialog(false);
              }}
            />
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">Leave empty to use a timestamped name</p>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setShowSaveDialog(false)}
                className="px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200"
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {isOpen && !hideButtons && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-2xl w-full max-h-[80vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xl font-semibold text-gray-900 dark:text-white">Saved Routes</h3>
              <button
                onClick={() => setIsOpen(false)}
                className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1">
              {isLoading ? (
                <div className="py-12">
                  <LoadingSpinner size="md" text="Loading saved routes..." />
                </div>
              ) : savedRoutes.length === 0 ? (
                <p className="text-gray-500 dark:text-gray-400 text-center py-8">No saved routes yet</p>
              ) : (
                <div className="space-y-2">
                  {savedRoutes.map((route) => (
                    <div
                      key={route.id}
                      className={`p-4 border rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors ${route.is_last_viewed ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30' : 'border-gray-200 dark:border-gray-600'
                        }`}
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex-1 min-w-0">
                          {editingId === route.id ? (
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={editingName}
                                onChange={(e) => setEditingName(e.target.value)}
                                className="flex-1 px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                                autoFocus
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleRename(route.id);
                                  if (e.key === 'Escape') {
                                    setEditingId(null);
                                    setEditingName('');
                                  }
                                }}
                              />
                              <button
                                onClick={() => handleRename(route.id)}
                                className="p-1 text-green-600 hover:bg-green-50 rounded"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => {
                                  setEditingId(null);
                                  setEditingName('');
                                }}
                                className="p-1 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </div>
                          ) : (
                            <div>
                              <div className="flex items-center gap-2">
                                <h4 className="font-semibold truncate text-gray-900 dark:text-white">{route.name || 'Unnamed Route'}</h4>
                                {route.is_last_viewed && (
                                  <span className="text-xs bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 px-2 py-0.5 rounded">
                                    Current
                                  </span>
                                )}
                              </div>
                              <div className="space-y-1 mt-2">
                                {(() => {
                                  const metrics = calculateRouteMetrics(route);
                                  // Prefer the live count from plan_data; fall back to
                                  // the stored column only when plan_data is missing.
                                  const facilityCount = metrics.facilityCount > 0
                                    ? metrics.facilityCount
                                    : route.total_facilities;
                                  return (
                                    <>
                                      <p className="text-sm text-gray-600 dark:text-gray-300">
                                        {route.total_days} days • {facilityCount} facilities • {route.total_miles.toFixed(1)} mi
                                      </p>
                                      <p className="text-sm text-gray-600 dark:text-gray-300 flex items-center gap-1">
                                        <Clock className="w-3.5 h-3.5" />
                                        {metrics.totalHours}h {metrics.totalMinutes}m total • {metrics.avgMinutesOnsite} min avg onsite
                                      </p>
                                    </>
                                  );
                                })()}
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                  {new Date(route.created_at).toLocaleString()}
                                </p>
                              </div>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => handleLoad(route)}
                            disabled={loadingRouteId !== null}
                            className="px-3 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {loadingRouteId === route.id ? 'Loading...' : 'Load'}
                          </button>
                          <button
                            onClick={() => {
                              setEditingId(route.id);
                              setEditingName(route.name || '');
                            }}
                            className="p-1.5 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDelete(route.id)}
                            disabled={route.id === currentRouteId || route.is_last_viewed}
                            title={route.id === currentRouteId || route.is_last_viewed ? 'Load a different route before deleting this one' : 'Delete saved route'}
                            className="p-1.5 text-red-600 hover:bg-red-50 rounded disabled:cursor-not-allowed disabled:opacity-35"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* When hideButtons is true, render the list directly without popup wrapper */}
      {hideButtons && isOpen && (
        <div className="overflow-y-auto max-h-[60vh]">
          {isLoading ? (
            // Same spinner the rest of the app uses, so loading states feel
            // consistent. Only shown while the supabase query is in flight —
            // prevents the "No saved routes yet" flash users were seeing.
            <div className="py-12">
              <LoadingSpinner size="md" text="Loading saved routes..." />
            </div>
          ) : savedRoutes.length === 0 ? (
            <p className="text-gray-500 dark:text-gray-400 text-center py-8">No saved routes yet</p>
          ) : (
            <div className="space-y-2">
              {savedRoutes.map((route) => {
                const metrics = calculateRouteMetrics(route);
                return (
                  <div
                    key={route.id}
                    className={`p-4 border rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700/60 transition-colors ${route.is_last_viewed ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30' : 'border-gray-200 dark:border-gray-700'
                      }`}
                  >
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        {editingId === route.id ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={editingName}
                              onChange={(e) => setEditingName(e.target.value)}
                              className="flex-1 px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                              autoFocus
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleRename(route.id);
                                if (e.key === 'Escape') setEditingId(null);
                              }}
                            />
                            <button
                              onClick={() => handleRename(route.id)}
                              className="p-1 text-green-600 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-900/30 rounded"
                            >
                              <Check className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => setEditingId(null)}
                              className="p-1 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="font-semibold text-gray-900 dark:text-white truncate">
                              {route.name || `Route ${new Date(route.created_at).toLocaleDateString()}`}
                            </div>
                            <div className="flex items-center gap-3 mt-1 text-xs text-gray-600 dark:text-gray-400">
                              <span className="flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                Created: {new Date(route.created_at).toLocaleDateString()}
                              </span>
                            </div>
                            <div className="flex items-center gap-3 mt-1 text-xs text-gray-600 dark:text-gray-400 flex-wrap">
                              <span>{route.total_days} days</span>
                              <span>•</span>
                              {/* Live count from plan_data — falls back to stored column
                                  only if plan_data is missing. Bypasses stale 148-style
                                  values from pre-89df0e8 saves. */}
                              <span>
                                {metrics.facilityCount > 0
                                  ? metrics.facilityCount
                                  : route.total_facilities}{' '}
                                facilities
                              </span>
                              <span>•</span>
                              <span>{route.total_miles.toFixed(1)} miles</span>
                              <span>•</span>
                              <span>{metrics.totalHours}h {metrics.totalMinutes}m total</span>
                              <span>•</span>
                              <span>{metrics.avgMinutesOnsite}min avg onsite</span>
                            </div>
                          </>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => handleLoad(route)}
                          disabled={loadingRouteId !== null}
                          className="px-3 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {loadingRouteId === route.id ? 'Loading...' : 'Load'}
                        </button>
                        <button
                          onClick={() => {
                            setEditingId(route.id);
                            setEditingName(route.name || '');
                          }}
                          className="p-1.5 text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                        >
                          <Edit2 className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => handleDelete(route.id)}
                          disabled={route.id === currentRouteId || route.is_last_viewed}
                          title={route.id === currentRouteId || route.is_last_viewed ? 'Load a different route before deleting this one' : 'Delete saved route'}
                          className="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
