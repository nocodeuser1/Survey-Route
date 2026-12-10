import { useState, useEffect } from 'react';
import { supabase } from '../lib/supabase';
import {
  X,
  Filter,
  Download,
  ChevronDown,
  ChevronUp,
  User,
  Activity,
  Calendar,
  CheckCircle,
  Upload,
  Route as RouteIcon,
  Settings,
  Users,
  Eye,
  AlertCircle,
} from 'lucide-react';

interface ActivityLog {
  id: string;
  user_id: string;
  action_type: string;
  tab_viewed: string | null;
  metadata: Record<string, any>;
  created_at: string;
  user_email: string;
  user_full_name: string;
}

interface ActivityLogsModalProps {
  accountId: string;
  accountName: string;
  onClose: () => void;
}

const ACTION_TYPE_LABELS: Record<string, string> = {
  user_login: 'User Login',
  tab_viewed: 'Tab Viewed',
  facility_uploaded: 'Facilities Uploaded',
  route_generated: 'Route Generated',
  route_saved: 'Route Saved',
  inspection_completed: 'Inspection Completed',
  settings_updated: 'Settings Updated',
  team_member_added: 'Team Member Added',
};

const ACTION_ICONS: Record<string, any> = {
  user_login: User,
  tab_viewed: Eye,
  facility_uploaded: Upload,
  route_generated: Activity,
  route_saved: RouteIcon,
  inspection_completed: CheckCircle,
  settings_updated: Settings,
  team_member_added: Users,
};

export default function ActivityLogsModal({
  accountId,
  accountName,
  onClose,
}: ActivityLogsModalProps) {
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [filteredLogs, setFilteredLogs] = useState<ActivityLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [sortAscending, setSortAscending] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);

  // Filter states
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [selectedActions, setSelectedActions] = useState<string[]>([]);

  // Available filter options
  const [availableUsers, setAvailableUsers] = useState<
    Array<{ id: string; email: string; name: string }>
  >([]);
  const [availableActions, setAvailableActions] = useState<string[]>([]);

  useEffect(() => {
    void loadLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  useEffect(() => {
    applyFilters();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, selectedUsers, selectedActions, sortAscending]);

  async function loadLogs() {
    try {
      setLoading(true);
      setLoadError('');

      const { data: logsData, error: logsError } = await supabase.rpc(
        'get_account_activity_logs',
        {
          target_account_id: accountId,
          row_limit: 500,
        },
      );

      if (logsError) throw logsError;

      const enrichedLogs: ActivityLog[] = (logsData || []).map((log: any) => ({
        id: log.id,
        user_id: log.user_id || 'system',
        action_type: log.action_type,
        tab_viewed: log.tab_viewed ?? null,
        metadata: log.metadata || {},
        created_at: log.created_at,
        user_email: log.user_email || 'Unknown',
        user_full_name: log.user_full_name || 'Unknown User',
      }));

      setLogs(enrichedLogs);

      const users = [...new Set(enrichedLogs.map((log) => log.user_id))]
        .map((id) => ({
          id,
          email: enrichedLogs.find((log) => log.user_id === id)?.user_email || 'Unknown',
          name:
            enrichedLogs.find((log) => log.user_id === id)?.user_full_name ||
            'Unknown User',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const actions = [...new Set(enrichedLogs.map((log) => log.action_type))].sort();

      setAvailableUsers(users);
      setAvailableActions(actions);
    } catch (error: any) {
      console.error('Error loading activity logs:', error);
      setLoadError(error?.message || 'Failed to load activity logs.');
    } finally {
      setLoading(false);
    }
  }

  function applyFilters() {
    let filtered = [...logs];

    if (selectedUsers.length > 0) {
      filtered = filtered.filter((log) => selectedUsers.includes(log.user_id));
    }

    if (selectedActions.length > 0) {
      filtered = filtered.filter((log) => selectedActions.includes(log.action_type));
    }

    filtered.sort((a, b) => {
      const aTime = new Date(a.created_at).getTime();
      const bTime = new Date(b.created_at).getTime();
      return sortAscending ? aTime - bTime : bTime - aTime;
    });

    setFilteredLogs(filtered);
  }

  function clearFilters() {
    setSelectedUsers([]);
    setSelectedActions([]);
  }

  function toggleUserFilter(userId: string) {
    setSelectedUsers((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  }

  function toggleActionFilter(action: string) {
    setSelectedActions((prev) =>
      prev.includes(action) ? prev.filter((a) => a !== action) : [...prev, action],
    );
  }

  function getActionIcon(actionType: string) {
    const Icon = ACTION_ICONS[actionType] || Activity;
    return <Icon className="w-4 h-4" />;
  }

  function formatTimestamp(timestamp: string) {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins} minute${diffMins !== 1 ? 's' : ''} ago`;
    if (diffHours < 24) return `${diffHours} hour${diffHours !== 1 ? 's' : ''} ago`;
    if (diffDays < 7) return `${diffDays} day${diffDays !== 1 ? 's' : ''} ago`;

    return date.toLocaleString();
  }

  function exportToCSV() {
    const headers = ['Timestamp', 'User', 'Email', 'Action', 'Tab', 'Details'];
    const rows = filteredLogs.map((log) => [
      new Date(log.created_at).toLocaleString(),
      log.user_full_name,
      log.user_email,
      ACTION_TYPE_LABELS[log.action_type] || log.action_type,
      log.tab_viewed || '',
      JSON.stringify(log.metadata || {}),
    ]);

    const csvContent = [
      headers.join(','),
      ...rows.map((row) =>
        row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','),
      ),
    ].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `activity-logs-${accountName}-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const activeFilterCount = selectedUsers.length + selectedActions.length;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-0 md:p-4 z-50">
      <div className="bg-white dark:bg-gray-800 md:rounded-xl shadow-xl max-w-6xl w-full h-full md:h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex-shrink-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex items-center justify-between z-10">
          <div>
            <h3 className="text-xl font-bold text-gray-900 dark:text-white">Activity Logs</h3>
            <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
              {accountName} • {filteredLogs.length} record
              {filteredLogs.length !== 1 ? 's' : ''}
              {activeFilterCount > 0 &&
                ` (${activeFilterCount} filter${activeFilterCount !== 1 ? 's' : ''} active)`}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              Activity logs are retained for 7 days
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Controls */}
        <div className="flex-shrink-0 px-6 py-4 bg-gray-50 dark:bg-gray-900/50 border-b border-gray-200 dark:border-gray-700 overflow-y-auto max-h-[40vh]">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setShowFilters(!showFilters)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                showFilters
                  ? 'bg-blue-600 text-white'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <Filter className="w-4 h-4" />
              <span>Filters</span>
              {activeFilterCount > 0 && (
                <span className="bg-white text-blue-600 px-2 py-0.5 rounded-full text-xs font-bold whitespace-nowrap">
                  {activeFilterCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setSortAscending(!sortAscending)}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
            >
              <Calendar className="w-4 h-4" />
              <span>{sortAscending ? 'Oldest First' : 'Newest First'}</span>
              {sortAscending ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </button>

            {activeFilterCount > 0 && (
              <button
                type="button"
                onClick={clearFilters}
                className="px-4 py-2 text-sm text-red-600 dark:text-red-400 hover:text-red-700 font-medium"
              >
                Clear Filters
              </button>
            )}

            <div className="ml-auto">
              <button
                type="button"
                onClick={exportToCSV}
                disabled={filteredLogs.length === 0}
                className="flex items-center gap-2 px-4 py-2 text-sm font-semibold bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download className="w-4 h-4" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {showFilters && (
            <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 p-4 bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
                  Filter by User ({selectedUsers.length} selected)
                </label>
                <div className="max-h-48 overflow-y-auto border border-gray-200 dark:border-gray-700 rounded-lg">
                  {availableUsers.map((u) => (
                    <label
                      key={u.id}
                      className="flex items-center gap-2 px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer border-b border-gray-100 dark:border-gray-700 last:border-b-0"
                    >
                      <input
                        type="checkbox"
                        checked={selectedUsers.includes(u.id)}
                        onChange={() => toggleUserFilter(u.id)}
                        className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-gray-900 dark:text-white truncate">
                          {u.name}
                        </div>
                        <div className="text-xs text-gray-500 dark:text-gray-400 truncate">
                          {u.email}
                        </div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
                  Filter by Action ({selectedActions.length} selected)
                </label>
                <div className="max-h-48 overflow-y-auto border border-gray-200 dark:border-gray-700 rounded-lg">
                  {availableActions.map((action) => (
                    <label
                      key={action}
                      className="flex items-center gap-2 px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer border-b border-gray-100 dark:border-gray-700 last:border-b-0"
                    >
                      <input
                        type="checkbox"
                        checked={selectedActions.includes(action)}
                        onChange={() => toggleActionFilter(action)}
                        className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="flex items-center gap-2 flex-1 text-gray-800 dark:text-gray-200">
                        {getActionIcon(action)}
                        <span className="text-sm">
                          {ACTION_TYPE_LABELS[action] || action}
                        </span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Logs List */}
        <div className="flex-1 overflow-y-auto p-6">
          {loading ? (
            <div className="text-center py-12">
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto" />
              <p className="mt-4 text-gray-600 dark:text-gray-300">Loading activity logs...</p>
            </div>
          ) : loadError ? (
            <div className="text-center py-12 space-y-3">
              <AlertCircle className="w-12 h-12 text-red-500 mx-auto" />
              <p className="text-base text-red-600 dark:text-red-400">{loadError}</p>
              <button
                type="button"
                onClick={() => void loadLogs()}
                className="px-4 py-2 text-sm font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700"
              >
                Retry
              </button>
            </div>
          ) : filteredLogs.length === 0 ? (
            <div className="text-center py-12">
              <AlertCircle className="w-16 h-16 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
              <p className="text-lg text-gray-600 dark:text-gray-300">
                {activeFilterCount > 0
                  ? 'No logs match your filters'
                  : 'No activity logs found in the past 7 days'}
              </p>
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-4 text-blue-600 dark:text-blue-400 hover:underline font-medium"
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {filteredLogs.map((log) => (
                <div
                  key={log.id}
                  className="bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg hover:border-blue-300 dark:hover:border-blue-600 transition-colors"
                >
                  <div
                    className="p-4 cursor-pointer"
                    onClick={() => setExpandedRow(expandedRow === log.id ? null : log.id)}
                  >
                    <div className="flex items-start gap-4">
                      <div
                        className={`flex items-center justify-center w-10 h-10 rounded-lg shrink-0 ${
                          log.action_type === 'user_login'
                            ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-300'
                            : log.action_type === 'tab_viewed'
                              ? 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200'
                              : log.action_type === 'inspection_completed'
                                ? 'bg-green-100 text-green-600 dark:bg-green-900/40 dark:text-green-300'
                                : 'bg-orange-100 text-orange-600 dark:bg-orange-900/40 dark:text-orange-300'
                        }`}
                      >
                        {getActionIcon(log.action_type)}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 mb-1">
                          <span className="font-semibold text-gray-900 dark:text-white">
                            {ACTION_TYPE_LABELS[log.action_type] || log.action_type}
                          </span>
                          {log.tab_viewed && (
                            <span className="px-2 py-0.5 bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 text-xs rounded">
                              {log.tab_viewed}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-4 text-sm text-gray-600 dark:text-gray-400">
                          <span className="flex items-center gap-1">
                            <User className="w-3.5 h-3.5" />
                            {log.user_full_name}
                          </span>
                          <span className="flex items-center gap-1">
                            <Calendar className="w-3.5 h-3.5" />
                            {formatTimestamp(log.created_at)}
                          </span>
                        </div>
                      </div>

                      <div className="text-gray-400">
                        {expandedRow === log.id ? (
                          <ChevronUp className="w-5 h-5" />
                        ) : (
                          <ChevronDown className="w-5 h-5" />
                        )}
                      </div>
                    </div>
                  </div>

                  {expandedRow === log.id && (
                    <div className="px-4 pb-4 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 rounded-b-lg">
                      <div className="pt-4 space-y-2 text-sm">
                        <div className="flex items-start gap-2">
                          <span className="font-medium text-gray-700 dark:text-gray-300 min-w-24">
                            Email:
                          </span>
                          <span className="text-gray-600 dark:text-gray-400">
                            {log.user_email}
                          </span>
                        </div>
                        <div className="flex items-start gap-2">
                          <span className="font-medium text-gray-700 dark:text-gray-300 min-w-24">
                            Timestamp:
                          </span>
                          <span className="text-gray-600 dark:text-gray-400">
                            {new Date(log.created_at).toLocaleString()}
                          </span>
                        </div>
                        {Object.keys(log.metadata || {}).length > 0 && (
                          <div className="flex items-start gap-2">
                            <span className="font-medium text-gray-700 dark:text-gray-300 min-w-24">
                              Details:
                            </span>
                            <pre className="text-gray-600 dark:text-gray-300 text-xs bg-gray-50 dark:bg-gray-900 p-2.5 rounded overflow-x-auto flex-1">
                              {JSON.stringify(log.metadata, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
