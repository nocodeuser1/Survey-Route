import { useState, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Building2,
  Users,
  AlertCircle,
  CheckCircle,
  Mail,
  UserPlus,
  X,
  RefreshCw,
  Shield,
  Trash2,
  ArrowRight,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

interface AgencySettingsProps {
  agency: {
    id: string;
    name: string;
    owner_email: string;
  };
  onClose: () => void;
  onUpdate: () => void;
}

interface CoOwner {
  user_id: string;
  email: string;
  full_name: string | null;
  granted_at: string;
  last_sign_in_at: string | null;
}

export default function AgencySettings({ agency, onClose, onUpdate }: AgencySettingsProps) {
  const { user: authUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const isPrimaryOwner =
    !!authUser?.email &&
    authUser.email.toLowerCase() === agency.owner_email.toLowerCase();

  const [activeTab, setActiveTab] = useState<'general' | 'coOwners'>('general');

  // Rename state
  const [newAgencyName, setNewAgencyName] = useState(agency.name);
  const [renameLoading, setRenameLoading] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [renameSuccess, setRenameSuccess] = useState('');

  // Co-owners state
  const [coOwners, setCoOwners] = useState<CoOwner[]>([]);
  const [coOwnersLoading, setCoOwnersLoading] = useState(false);
  const [coOwnersError, setCoOwnersError] = useState('');
  const [coOwnersSuccess, setCoOwnersSuccess] = useState('');
  const [newCoOwnerEmail, setNewCoOwnerEmail] = useState('');
  const [addingCoOwner, setAddingCoOwner] = useState(false);
  const [removingCoOwnerId, setRemovingCoOwnerId] = useState<string | null>(null);
  const [confirmRemoveCoOwner, setConfirmRemoveCoOwner] = useState<CoOwner | null>(null);

  useEffect(() => {
    setNewAgencyName(agency.name);
  }, [agency.name]);

  useEffect(() => {
    if (activeTab === 'coOwners' && isPrimaryOwner) {
      void loadCoOwners();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, isPrimaryOwner]);

  async function loadCoOwners() {
    setCoOwnersLoading(true);
    setCoOwnersError('');
    try {
      const { data, error } = await supabase.rpc('list_agency_co_owners', {
        target_agency_id: agency.id,
      });
      if (error) throw error;
      setCoOwners(
        (data || []).map((c: any) => ({
          user_id: c.user_id,
          email: c.email,
          full_name: c.full_name,
          granted_at: c.granted_at,
          last_sign_in_at: c.last_sign_in_at ?? null,
        })),
      );
    } catch (err: any) {
      setCoOwnersError(err.message || 'Failed to load co-owners');
    } finally {
      setCoOwnersLoading(false);
    }
  }

  async function handleAddCoOwner() {
    const emailTrimmed = newCoOwnerEmail.trim().toLowerCase();
    if (!emailTrimmed) {
      setCoOwnersError('Enter an email address');
      return;
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailTrimmed)) {
      setCoOwnersError('Enter a valid email address');
      return;
    }

    setAddingCoOwner(true);
    setCoOwnersError('');
    setCoOwnersSuccess('');
    try {
      const { error } = await supabase.rpc('add_agency_co_owner', {
        target_agency_id: agency.id,
        target_email: emailTrimmed,
      });
      if (error) throw error;
      setCoOwnersSuccess(`${emailTrimmed} added as co-owner`);
      setNewCoOwnerEmail('');
      await loadCoOwners();
      onUpdate();
      setTimeout(() => setCoOwnersSuccess(''), 3500);
    } catch (err: any) {
      setCoOwnersError(err.message || 'Failed to add co-owner');
    } finally {
      setAddingCoOwner(false);
    }
  }

  async function handleConfirmRemoveCoOwner() {
    if (!confirmRemoveCoOwner) return;
    const target = confirmRemoveCoOwner;
    setRemovingCoOwnerId(target.user_id);
    setCoOwnersError('');
    try {
      const { error } = await supabase.rpc('remove_agency_co_owner', {
        target_agency_id: agency.id,
        target_user_id: target.user_id,
      });
      if (error) throw error;
      setConfirmRemoveCoOwner(null);
      setCoOwnersSuccess(`${target.email} removed as co-owner`);
      await loadCoOwners();
      onUpdate();
      setTimeout(() => setCoOwnersSuccess(''), 3500);
    } catch (err: any) {
      setCoOwnersError(err.message || 'Failed to remove co-owner');
    } finally {
      setRemovingCoOwnerId(null);
    }
  }

  async function handleRename() {
    const trimmed = newAgencyName.trim();
    if (!trimmed) {
      setRenameError('Agency name cannot be empty');
      return;
    }

    if (trimmed === agency.name) {
      setRenameError('New name must be different from current name');
      return;
    }

    setRenameLoading(true);
    setRenameError('');
    setRenameSuccess('');

    try {
      const { error } = await supabase
        .from('agencies')
        .update({ name: trimmed })
        .eq('id', agency.id);

      if (error) throw error;

      setRenameSuccess('Agency name updated');
      onUpdate();
      setTimeout(() => setRenameSuccess(''), 3000);
    } catch (err: any) {
      setRenameError(err.message || 'Failed to update agency name');
    } finally {
      setRenameLoading(false);
    }
  }

  function handleOpenManageUsers() {
    onClose();
    if (location.pathname !== '/agency/users') {
      navigate('/agency/users');
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 sm:p-4">
      <div className="h-full w-full overflow-y-auto bg-white dark:bg-gray-900 sm:h-auto sm:max-h-[90vh] sm:max-w-2xl sm:rounded-xl sm:shadow-xl">
        <div className="sticky top-0 z-20 flex items-center justify-between border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4 sm:p-6">
          <div className="flex items-center gap-3">
            <Building2 className="w-6 h-6 text-blue-600 dark:text-blue-400" />
            <h2 className="text-xl font-bold text-gray-900 dark:text-white sm:text-2xl">
              Agency Settings
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="border-b border-gray-200 dark:border-gray-700">
          <div className="flex overflow-x-auto px-2 sm:px-4">
            <button
              type="button"
              onClick={() => setActiveTab('general')}
              className={`flex-shrink-0 px-4 sm:px-5 py-3 text-sm font-medium border-b-2 transition-colors ${
                activeTab === 'general'
                  ? 'text-blue-600 dark:text-blue-400 border-blue-600 dark:border-blue-400'
                  : 'text-gray-600 dark:text-gray-300 border-transparent hover:text-blue-600 dark:hover:text-blue-400'
              }`}
            >
              Agency Profile
            </button>
            {isPrimaryOwner && (
              <button
                type="button"
                onClick={() => setActiveTab('coOwners')}
                className={`flex-shrink-0 px-4 sm:px-5 py-3 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === 'coOwners'
                    ? 'text-blue-600 dark:text-blue-400 border-blue-600 dark:border-blue-400'
                    : 'text-gray-600 dark:text-gray-300 border-transparent hover:text-blue-600 dark:hover:text-blue-400'
                }`}
              >
                Co-Owners
              </button>
            )}
          </div>
        </div>

        <div className="p-4 sm:p-6 space-y-6">
          {activeTab === 'general' && (
            <div className="space-y-6">
              {/* Agency Name */}
              <div className="space-y-4">
                <div>
                  <h3 className="text-base font-semibold text-gray-900 dark:text-white">
                    Agency Name
                  </h3>
                  <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                    Displayed across your Agency Dashboard header. Primary owner:{' '}
                    <span className="font-medium text-gray-700 dark:text-gray-200">
                      {agency.owner_email}
                    </span>
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  <input
                    type="text"
                    value={newAgencyName}
                    onChange={(e) => setNewAgencyName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !renameLoading) {
                        void handleRename();
                      }
                    }}
                    className="flex-1 px-4 py-2.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none"
                    placeholder="Enter agency name"
                  />
                  <button
                    type="button"
                    onClick={() => void handleRename()}
                    disabled={
                      renameLoading ||
                      !newAgencyName.trim() ||
                      newAgencyName.trim() === agency.name
                    }
                    className="px-5 py-2.5 bg-blue-600 text-white text-sm font-semibold rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    {renameLoading ? 'Saving...' : 'Save Name'}
                  </button>
                </div>

                {renameError && (
                  <div className="flex items-center gap-2 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-lg">
                    <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 flex-shrink-0" />
                    <p className="text-sm text-red-800 dark:text-red-200">{renameError}</p>
                  </div>
                )}

                {renameSuccess && (
                  <div className="flex items-center gap-2 p-3 bg-green-50 dark:bg-green-900/30 border border-green-200 dark:border-green-800 rounded-lg">
                    <CheckCircle className="w-4 h-4 text-green-600 dark:text-green-400 flex-shrink-0" />
                    <p className="text-sm text-green-800 dark:text-green-200">{renameSuccess}</p>
                  </div>
                )}
              </div>

              {/* Direct Shortcut to Full-Screen Manage Users */}
              <div className="border-t border-gray-200 dark:border-gray-700 pt-5">
                <button
                  type="button"
                  onClick={handleOpenManageUsers}
                  className="w-full flex items-center justify-between gap-4 p-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/80 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50/40 dark:hover:bg-blue-900/20 transition-all text-left group"
                >
                  <div className="flex items-start gap-3.5">
                    <div className="h-10 w-10 rounded-lg bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300 flex items-center justify-center shrink-0">
                      <Users className="w-5 h-5" />
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900 dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                        Manage Users &amp; Account Access
                      </p>
                      <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400 mt-0.5">
                        Invite users, assign accounts &amp; roles, and configure visible tabs,
                        compliance modes, and state permissions
                      </p>
                    </div>
                  </div>
                  <ArrowRight className="w-5 h-5 text-gray-400 group-hover:text-blue-600 dark:group-hover:text-blue-400 group-hover:translate-x-0.5 transition-all shrink-0" />
                </button>
              </div>
            </div>
          )}

          {activeTab === 'coOwners' && isPrimaryOwner && (
            <div className="space-y-4">
              <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4">
                <p className="text-sm text-blue-800 dark:text-blue-200">
                  <strong>Co-owners</strong> have full administrator access across every customer
                  account in this agency (including the Agency Dashboard). They{' '}
                  <strong>cannot</strong> remove you as the primary owner.
                </p>
                <p className="text-xs text-blue-700 dark:text-blue-300 mt-2">
                  Adding a co-owner requires that the person has signed in at least once. If they
                  haven&apos;t yet, invite them to any account first on the Manage Users page.
                </p>
              </div>

              {coOwnersSuccess && (
                <div className="flex items-center gap-2 p-3 bg-green-50 dark:bg-green-900/30 border border-green-200 dark:border-green-800 rounded-lg">
                  <CheckCircle className="w-5 h-5 text-green-600 dark:text-green-400 flex-shrink-0" />
                  <p className="text-sm text-green-800 dark:text-green-200">{coOwnersSuccess}</p>
                </div>
              )}

              {coOwnersError && (
                <div className="flex items-start gap-2 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-lg">
                  <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-red-800 dark:text-red-200">{coOwnersError}</p>
                </div>
              )}

              <div className="space-y-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Add Co-Owner by Email
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <div className="relative flex-1">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                    <input
                      type="email"
                      value={newCoOwnerEmail}
                      onChange={(e) => setNewCoOwnerEmail(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !addingCoOwner) void handleAddCoOwner();
                      }}
                      className="w-full pl-9 pr-3 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none"
                      placeholder="user@example.com"
                      disabled={addingCoOwner}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleAddCoOwner()}
                    disabled={addingCoOwner || !newCoOwnerEmail.trim()}
                    className="px-4 py-2.5 bg-blue-600 text-white text-sm font-semibold rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                  >
                    {addingCoOwner ? (
                      <RefreshCw className="w-4 h-4 animate-spin" />
                    ) : (
                      <UserPlus className="w-4 h-4" />
                    )}
                    <span>Add Co-Owner</span>
                  </button>
                </div>
              </div>

              <div>
                <h3 className="text-base font-semibold text-gray-900 dark:text-white mb-3">
                  Current Agency Owners
                </h3>
                <div className="space-y-2">
                  <div className="bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg p-3 flex items-center gap-3">
                    <Shield className="w-5 h-5 text-blue-600 flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-gray-900 dark:text-white truncate">
                        {agency.owner_email}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Primary owner (you)
                      </p>
                    </div>
                  </div>

                  {coOwnersLoading ? (
                    <div className="text-center py-6">
                      <RefreshCw className="w-5 h-5 animate-spin text-gray-400 mx-auto" />
                    </div>
                  ) : coOwners.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400 italic text-center py-4">
                      No co-owners yet.
                    </p>
                  ) : (
                    coOwners.map((co) => (
                      <div
                        key={co.user_id}
                        className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg p-3 flex items-center gap-3"
                      >
                        <Shield className="w-5 h-5 text-purple-600 flex-shrink-0" />
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-gray-900 dark:text-white truncate">
                            {co.full_name || co.email}
                          </p>
                          <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                            {co.email} • Added {new Date(co.granted_at).toLocaleDateString()}
                            {co.last_sign_in_at && (
                              <>
                                {' '}
                                • Last login {new Date(co.last_sign_in_at).toLocaleDateString()}
                              </>
                            )}
                          </p>
                        </div>

                        {confirmRemoveCoOwner?.user_id === co.user_id ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={removingCoOwnerId === co.user_id}
                              onClick={() => void handleConfirmRemoveCoOwner()}
                              className="px-2.5 py-1 text-xs font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50"
                            >
                              {removingCoOwnerId === co.user_id ? 'Removing...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              disabled={removingCoOwnerId === co.user_id}
                              onClick={() => setConfirmRemoveCoOwner(null)}
                              className="px-2 py-1 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRemoveCoOwner(co)}
                            className="inline-flex items-center gap-1 px-3 py-1 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove</span>
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
