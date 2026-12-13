import { useState, useEffect, useMemo, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useAccount } from '../contexts/AccountContext';
import { supabase } from '../lib/supabase';
import {
  Route,
  Plus,
  Users,
  MapPin,
  Calendar,
  LogOut,
  Building2,
  CheckCircle,
  UserPlus,
  X,
  Mail,
  Briefcase,
  Activity,
  ChevronRight,
  ArrowDown,
  AlertCircle,
  PlayCircle,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import AgencySettings from '../components/AgencySettings';
import ActivityLogsModal from '../components/ActivityLogsModal';

interface Account {
  id: string;
  account_name: string;
  company_name?: string | null;
  status: string;
  created_at: string;
  _userCount?: number;
  _facilityCount?: number;
  _routeCount?: number;
}

interface Agency {
  id: string;
  name: string;
  owner_email: string;
}

interface PendingRequest {
  id: string;
  full_name: string;
  company_name: string;
  role: string;
  email: string;
  message: string | null;
  status: string;
  created_at: string;
}

function getDisplayAccountName(account: Account): string {
  return account.company_name?.trim() || account.account_name;
}

export default function AgencyDashboard() {
  const { user, signOut } = useAuth();
  const { selectAccount, refreshAccounts } = useAccount();
  const navigate = useNavigate();

  const accountsSectionRef = useRef<HTMLDivElement | null>(null);
  const [highlightAccountsSection, setHighlightAccountsSection] = useState(false);

  const [agency, setAgency] = useState<Agency | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [uniqueUserCount, setUniqueUserCount] = useState<number>(0);
  const [pendingInviteCount, setPendingInviteCount] = useState<number>(0);
  const [loading, setLoading] = useState(true);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newAccountName, setNewAccountName] = useState('');
  const [newAccountAdminEmail, setNewAccountAdminEmail] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const [showFacilitiesModal, setShowFacilitiesModal] = useState(false);
  const [showAgencySettings, setShowAgencySettings] = useState(false);

  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [selectedAccountName, setSelectedAccountName] = useState<string>('');
  const [showActivityLogs, setShowActivityLogs] = useState(false);

  const [showPendingRequests, setShowPendingRequests] = useState(false);
  const [pendingRequests, setPendingRequests] = useState<PendingRequest[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [processingRequest, setProcessingRequest] = useState<string | null>(null);
  const [rejectingRequestId, setRejectingRequestId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');

  useEffect(() => {
    void loadAgencyData();
    void loadPendingRequests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  function showSuccess(msg: string) {
    setSuccessMessage(msg);
    setTimeout(() => {
      setSuccessMessage((prev) => (prev === msg ? '' : prev));
    }, 4000);
  }

  async function sendInvitationEmail(inviteToken: string) {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) {
      throw new Error('Your session has expired. Sign in again.');
    }

    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-invite-email`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
          apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
        },
        body: JSON.stringify({ inviteToken }),
      },
    );

    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(result?.error || 'Invitation email could not be sent');
    }
  }

  async function loadAgencyData() {
    if (!user) return;

    try {
      setLoading(true);
      setError('');

      const { data: initialAgencyData, error: agencyError } = await supabase
        .from('agencies')
        .select('*')
        .ilike('owner_email', user.email.trim())
        .maybeSingle();

      if (agencyError) throw agencyError;

      let agencyData = initialAgencyData;

      if (!agencyData) {
        const { data: coOwnership, error: coOwnershipError } = await supabase
          .from('agency_co_owners')
          .select('agency_id')
          .eq('user_id', user.id)
          .limit(1)
          .maybeSingle();

        if (coOwnershipError) throw coOwnershipError;
        if (coOwnership) {
          const { data: coOwnedAgency, error: coOwnedAgencyError } = await supabase
            .from('agencies')
            .select('*')
            .eq('id', coOwnership.agency_id)
            .maybeSingle();

          if (coOwnedAgencyError) throw coOwnedAgencyError;
          agencyData = coOwnedAgency;
        }
      }

      if (!agencyData) {
        throw new Error(
          'Your agency access could not be verified. Contact the primary agency owner.',
        );
      }

      setAgency(agencyData);

      const { data: overview, error: overviewError } = await supabase.rpc(
        'get_agency_users_overview',
        {
          target_agency_id: agencyData.id,
        },
      );

      if (overviewError) throw overviewError;

      const payload = (overview || {}) as {
        accounts?: Array<{
          id: string;
          account_name: string;
          company_name?: string | null;
          status: string;
          created_at: string;
          user_count: number;
          facility_count: number;
          route_count: number;
        }>;
        users?: Array<{ user_id: string }>;
        invitations?: Array<{ status: string; expires_at: string }>;
      };

      const mappedAccounts: Account[] = (payload.accounts || []).map((acc) => ({
        id: acc.id,
        account_name: acc.account_name,
        company_name: acc.company_name,
        status: acc.status,
        created_at: acc.created_at,
        _userCount: acc.user_count ?? 0,
        _facilityCount: acc.facility_count ?? 0,
        _routeCount: acc.route_count ?? 0,
      }));

      setAccounts(mappedAccounts);
      setUniqueUserCount(Array.isArray(payload.users) ? payload.users.length : 0);
      setPendingInviteCount(
        (payload.invitations || []).filter(
          (inv) =>
            inv.status === 'pending' && new Date(inv.expires_at).getTime() > Date.now(),
        ).length,
      );
    } catch (err: any) {
      console.error('Error loading agency data:', err);
      setError(err.message || 'Failed to load agency data');
    } finally {
      setLoading(false);
    }
  }

  async function handleCreateAccount() {
    if (!agency || !user) return;

    setError('');

    const accountName = newAccountName.trim();
    const adminEmail = newAccountAdminEmail.trim().toLowerCase();
    if (!accountName) {
      setError('Account name is required.');
      return;
    }
    if (adminEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
      setError('Enter a valid administrator email address.');
      return;
    }

    setCreating(true);

    try {
      const { data: newAccount, error: accountError } = await supabase
        .from('accounts')
        .insert({
          agency_id: agency.id,
          account_name: accountName,
          created_by: user.id,
        })
        .select()
        .single();

      if (accountError) throw accountError;

      let invitationWarning = '';
      if (adminEmail) {
        const token = crypto.randomUUID();
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 7);

        const { error: invitationError } = await supabase.from('user_invitations').insert({
          token,
          email: adminEmail,
          account_id: newAccount.id,
          role: 'account_admin',
          invited_by: user.id,
          expires_at: expiresAt.toISOString(),
          temporary_password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
        });

        if (invitationError) {
          invitationWarning =
            'The account was created, but its administrator invitation could not be created. Open Manage Users to invite them.';
        } else {
          try {
            await sendInvitationEmail(token);
          } catch (emailError) {
            console.error('Account created but invitation email failed:', emailError);
            invitationWarning =
              'The account and invitation were created, but the email could not be sent. Open Manage Users to resend or copy the invite link.';
          }
        }
      }

      setShowCreateModal(false);
      setNewAccountName('');
      setNewAccountAdminEmail('');
      await loadAgencyData();
      await refreshAccounts();
      if (invitationWarning) {
        setError(invitationWarning);
      } else {
        showSuccess(
          adminEmail
            ? `Created "${accountName}" and sent an invitation to ${adminEmail}`
            : `Created customer account "${accountName}"`,
        );
      }
    } catch (err: any) {
      setError(err.message || 'Failed to create account');
    } finally {
      setCreating(false);
    }
  }

  async function handleEnterAccount(
    accountId: string,
    targetView: 'facilities' | 'route-planning' = 'facilities',
    startLdarWalkthrough = false,
  ) {
    try {
      let selected = await selectAccount(accountId);

      if (!selected) {
        await refreshAccounts();
        selected = await selectAccount(accountId);
      }

      if (!selected) {
        throw new Error('Could not access the selected account');
      }

      localStorage.setItem('currentView', targetView);
      navigate(startLdarWalkthrough ? '/app?walkthrough=ldar' : '/app');
    } catch (err: any) {
      console.error('Error entering account:', err);
      setError(err.message || 'Failed to enter account');
    }
  }

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  async function loadPendingRequests() {
    try {
      setLoadingRequests(true);
      const { data, error } = await supabase
        .from('pending_signup_requests')
        .select('*')
        .eq('status', 'pending')
        .order('created_at', { ascending: false });

      if (error) throw error;
      setPendingRequests(data || []);
    } catch (err: any) {
      console.error('Error loading pending requests:', err);
    } finally {
      setLoadingRequests(false);
    }
  }

  async function handleApproveRequest(request: PendingRequest) {
    if (!agency || !user) return;

    try {
      setProcessingRequest(request.id);

      const { data: newAccount, error: accountError } = await supabase
        .from('accounts')
        .insert({
          agency_id: agency.id,
          account_name: request.company_name,
          created_by: user.id,
        })
        .select()
        .single();

      if (accountError) throw accountError;

      const token = crypto.randomUUID();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7);
      let invitationWarning = '';

      const { error: invitationError } = await supabase.from('user_invitations').insert({
        token,
        email: request.email.trim().toLowerCase(),
        account_id: newAccount.id,
        role: 'account_admin',
        invited_by: user.id,
        expires_at: expiresAt.toISOString(),
        temporary_password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
      });

      if (invitationError) {
        invitationWarning =
          'The account was created, but the invitation could not be created. Invite the administrator from Manage Users.';
      } else {
        try {
          await sendInvitationEmail(token);
        } catch (emailError) {
          console.error('Approved account invitation email failed:', emailError);
          invitationWarning =
            'The account and invitation were created, but the email could not be sent. Resend or copy the link from Manage Users.';
        }
      }

      const { error: updateError } = await supabase
        .from('pending_signup_requests')
        .update({
          status: 'approved',
          reviewed_at: new Date().toISOString(),
          reviewed_by: user.id,
        })
        .eq('id', request.id);

      if (updateError) throw updateError;

      await loadPendingRequests();
      await loadAgencyData();
      await refreshAccounts();
      if (invitationWarning) {
        setError(invitationWarning);
      } else {
        showSuccess(`Account created and invitation sent to ${request.email}`);
      }
    } catch (err: any) {
      console.error('Error approving request:', err);
      setError(err.message || 'Failed to approve request');
    } finally {
      setProcessingRequest(null);
    }
  }

  async function handleConfirmRejectRequest(request: PendingRequest) {
    if (!user) return;

    try {
      setProcessingRequest(request.id);

      const { error } = await supabase
        .from('pending_signup_requests')
        .update({
          status: 'rejected',
          reviewed_at: new Date().toISOString(),
          reviewed_by: user.id,
          rejection_reason: rejectionReason.trim() || null,
        })
        .eq('id', request.id);

      if (error) throw error;

      setRejectingRequestId(null);
      setRejectionReason('');
      await loadPendingRequests();
      showSuccess(`Rejected request from ${request.full_name}`);
    } catch (err: any) {
      console.error('Error rejecting request:', err);
      setError(err.message || 'Failed to reject request');
    } finally {
      setProcessingRequest(null);
    }
  }

  function handleScrollToAccounts() {
    accountsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setHighlightAccountsSection(true);
    setTimeout(() => setHighlightAccountsSection(false), 1200);
  }

  const totalMemberships = useMemo(
    () => accounts.reduce((sum, acc) => sum + (acc._userCount || 0), 0),
    [accounts],
  );

  const totalFacilities = useMemo(
    () => accounts.reduce((sum, acc) => sum + (acc._facilityCount || 0), 0),
    [accounts],
  );

  const accountsSortedByFacilities = useMemo(
    () =>
      [...accounts].sort(
        (a, b) =>
          (b._facilityCount || 0) - (a._facilityCount || 0) ||
          getDisplayAccountName(a).localeCompare(getDisplayAccountName(b)),
      ),
    [accounts],
  );

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto" />
          <p className="mt-4 text-gray-600 dark:text-gray-300">Loading agency dashboard...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <header className="bg-white dark:bg-gray-800 shadow-sm border-b border-gray-200 dark:border-gray-700">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Route className="w-8 h-8 text-blue-600 flex-shrink-0" />
              <div>
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white">
                  Survey-Route
                </h1>
                <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400">
                  Agency Dashboard
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
              {pendingRequests.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowPendingRequests(true)}
                  className="relative flex items-center gap-2 px-3 py-2 text-sm text-white bg-orange-600 hover:bg-orange-700 rounded-lg transition-colors"
                >
                  <UserPlus className="w-4 h-4" />
                  <span className="hidden sm:inline">Pending Requests</span>
                  <span className="sm:hidden">Requests</span>
                  <span className="absolute -top-1 -right-1 bg-red-500 text-white text-xs font-bold rounded-full h-5 w-5 flex items-center justify-center whitespace-nowrap">
                    {pendingRequests.length}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => navigate('/agency/users')}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                <Users className="w-4 h-4 text-green-600 dark:text-green-400" />
                <span>Manage Users</span>
              </button>
              <button
                type="button"
                onClick={() => setShowAgencySettings(true)}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                <Building2 className="w-4 h-4" />
                <span className="hidden sm:inline">Agency Settings</span>
                <span className="sm:hidden">Agency</span>
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                <LogOut className="w-4 h-4" />
                <span className="hidden sm:inline">Sign Out</span>
                <span className="sm:hidden">Logout</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-8">
        <div className="mb-6 sm:mb-8">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 sm:gap-4 mb-5">
            <div>
              <h2 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white">
                {agency?.name || 'My Agency'}
              </h2>
              <p className="text-sm sm:text-base text-gray-600 dark:text-gray-400 mt-1">
                Manage all your customer accounts
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="flex items-center gap-2 px-4 py-2.5 text-sm sm:text-base font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shadow-sm"
            >
              <Plus className="w-5 h-5" />
              <span>Create Account</span>
            </button>
          </div>

          {/* Clickable Summary Stat Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Total Accounts Card */}
            <button
              type="button"
              onClick={handleScrollToAccounts}
              className="group text-left bg-white dark:bg-gray-800 rounded-xl shadow-md border border-transparent hover:border-blue-300 dark:hover:border-blue-600 hover:shadow-lg p-6 transition-all"
            >
              <div className="flex items-center justify-between gap-3 mb-2">
                <div className="flex items-center gap-3">
                  <Building2 className="w-6 h-6 text-blue-600 dark:text-blue-400" />
                  <h3 className="text-sm font-medium text-gray-600 dark:text-gray-400">
                    Total Accounts
                  </h3>
                </div>
                <ArrowDown className="w-4 h-4 text-gray-400 group-hover:text-blue-600 dark:group-hover:text-blue-400 group-hover:translate-y-0.5 transition-all" />
              </div>
              <p className="text-3xl font-bold text-gray-900 dark:text-white">
                {accounts.length}
              </p>
              <p className="mt-2 text-xs font-medium text-blue-600 dark:text-blue-400">
                View customer accounts below
              </p>
            </button>

            {/* Total Users Card -> Full-Screen Manage Users Page */}
            <button
              type="button"
              onClick={() => navigate('/agency/users')}
              className="group text-left bg-white dark:bg-gray-800 rounded-xl shadow-md border border-transparent hover:border-green-400 dark:hover:border-green-500 hover:shadow-lg p-6 transition-all"
            >
              <div className="flex items-center justify-between gap-3 mb-2">
                <div className="flex items-center gap-3">
                  <Users className="w-6 h-6 text-green-600 dark:text-green-400" />
                  <h3 className="text-sm font-medium text-gray-600 dark:text-gray-400">
                    Total Users
                  </h3>
                </div>
                <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-green-600 dark:group-hover:text-green-400 group-hover:translate-x-0.5 transition-all" />
              </div>
              <div className="flex items-baseline gap-2.5">
                <p className="text-3xl font-bold text-gray-900 dark:text-white">
                  {uniqueUserCount}
                </p>
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  ({totalMemberships} account membership{totalMemberships !== 1 ? 's' : ''}
                  {pendingInviteCount > 0 ? ` • ${pendingInviteCount} pending` : ''})
                </span>
              </div>
              <p className="mt-2 text-xs font-medium text-green-700 dark:text-green-400">
                Manage users, roles, tabs &amp; access →
              </p>
            </button>

            {/* Total Facilities Card -> Facilities by Account Modal */}
            <button
              type="button"
              onClick={() => setShowFacilitiesModal(true)}
              className="group text-left bg-white dark:bg-gray-800 rounded-xl shadow-md border border-transparent hover:border-orange-400 dark:hover:border-orange-500 hover:shadow-lg p-6 transition-all"
            >
              <div className="flex items-center justify-between gap-3 mb-2">
                <div className="flex items-center gap-3">
                  <MapPin className="w-6 h-6 text-orange-600 dark:text-orange-400" />
                  <h3 className="text-sm font-medium text-gray-600 dark:text-gray-400">
                    Total Facilities
                  </h3>
                </div>
                <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-orange-600 dark:group-hover:text-orange-400 group-hover:translate-x-0.5 transition-all" />
              </div>
              <p className="text-3xl font-bold text-gray-900 dark:text-white">
                {totalFacilities}
              </p>
              <p className="mt-2 text-xs font-medium text-orange-600 dark:text-orange-400">
                View facility count by account →
              </p>
            </button>
          </div>
        </div>

        {error && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-xl text-red-700 dark:text-red-200 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
              <span className="text-sm">{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError('')}
              className="text-red-600 dark:text-red-300 hover:opacity-80"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {successMessage && (
          <div className="mb-6 p-4 bg-green-50 dark:bg-green-900/30 border border-green-200 dark:border-green-800 rounded-xl text-green-800 dark:text-green-200 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle className="w-5 h-5 shrink-0 mt-0.5 text-green-600 dark:text-green-400" />
              <span className="text-sm">{successMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => setSuccessMessage('')}
              className="text-green-700 dark:text-green-300 hover:opacity-80"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <div
          ref={accountsSectionRef}
          className={`bg-white dark:bg-gray-800 rounded-xl shadow-md transition-all duration-300 ${
            highlightAccountsSection
              ? 'ring-2 ring-blue-500 ring-offset-2 dark:ring-offset-gray-900'
              : ''
          }`}
        >
          <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
              Customer Accounts
            </h3>
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
              {accounts.length} account{accounts.length !== 1 ? 's' : ''}
            </span>
          </div>

          {accounts.length === 0 ? (
            <div className="p-12 text-center">
              <Building2 className="w-16 h-16 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
              <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
                No accounts yet
              </h3>
              <p className="text-gray-600 dark:text-gray-400 mb-4">
                Create your first customer account to get started
              </p>
              <button
                type="button"
                onClick={() => setShowCreateModal(true)}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
              >
                <Plus className="w-5 h-5" />
                <span>Create Account</span>
              </button>
            </div>
          ) : (
            <div className="divide-y divide-gray-200 dark:divide-gray-700">
              {accounts.map((account) => {
                const displayName = getDisplayAccountName(account);
                const facilityCount = account._facilityCount || 0;
                const userCount = account._userCount || 0;
                const routeCount = account._routeCount || 0;

                return (
                  <div
                    key={account.id}
                    onClick={() => void handleEnterAccount(account.id)}
                    className="p-6 hover:bg-gray-50 dark:hover:bg-gray-700/60 transition-colors cursor-pointer group"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <h4 className="text-lg font-semibold text-gray-900 dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors mb-2">
                          {displayName}
                        </h4>
                        <div className="flex flex-wrap items-center gap-3 sm:gap-5 text-sm text-gray-600 dark:text-gray-300">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(`/agency/users?account=${encodeURIComponent(account.id)}`);
                            }}
                            className="inline-flex items-center gap-1.5 hover:text-green-700 dark:hover:text-green-400 hover:underline transition-colors"
                            title={`Manage users on ${displayName}`}
                          >
                            <Users className="w-4 h-4" />
                            <span>
                              {userCount} user{userCount !== 1 ? 's' : ''}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleEnterAccount(account.id, 'facilities');
                            }}
                            className="inline-flex items-center gap-1.5 hover:text-orange-700 dark:hover:text-orange-400 hover:underline transition-colors"
                            title={`View facilities in ${displayName}`}
                          >
                            <MapPin className="w-4 h-4" />
                            <span>
                              {facilityCount} facilit{facilityCount !== 1 ? 'ies' : 'y'}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleEnterAccount(
                                account.id,
                                facilityCount > 0 ? 'route-planning' : 'facilities',
                              );
                            }}
                            className="inline-flex items-center gap-1.5 hover:text-blue-700 dark:hover:text-blue-400 hover:underline transition-colors"
                            title={`Open routes in ${displayName}`}
                          >
                            <Calendar className="w-4 h-4" />
                            <span>
                              {routeCount} route{routeCount !== 1 ? 's' : ''}
                            </span>
                          </button>

                          <div className="flex items-center gap-2">
                            <span
                              className={`px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${
                                account.status === 'active'
                                  ? 'bg-green-100 dark:bg-green-900/50 text-green-800 dark:text-green-300'
                                  : 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-300'
                              }`}
                            >
                              {account.status}
                            </span>
                          </div>
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                          Created {new Date(account.created_at).toLocaleDateString()}
                        </p>
                      </div>

                      <div
                        className="flex flex-col sm:flex-row gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedAccountId(account.id);
                            setSelectedAccountName(displayName);
                            setShowActivityLogs(true);
                          }}
                          className="w-full sm:w-auto flex items-center justify-center gap-2 px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors whitespace-nowrap"
                        >
                          <Activity className="w-4 h-4" />
                          <span>View Logs</span>
                        </button>
                        {/* Guided LDAR demo for the Camino account; agency owner only.
                            Read-only while it runs, with example records in memory. */}
                        {user?.isAgencyOwner && /camino/i.test(displayName) && (
                          <button
                            type="button"
                            onClick={() => void handleEnterAccount(account.id, 'facilities', true)}
                            className="w-full sm:w-auto flex items-center justify-center gap-2 px-4 py-2 bg-emerald-600 text-white font-medium rounded-lg hover:bg-emerald-700 transition-colors whitespace-nowrap"
                            title={`Start the guided LDAR walkthrough in ${displayName}`}
                          >
                            <PlayCircle className="w-4 h-4" />
                            <span>LDAR walkthrough</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleEnterAccount(account.id)}
                          className="w-full sm:w-auto px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap"
                        >
                          Enter Account
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Facilities Breakdown by Account Modal */}
      {showFacilitiesModal && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50"
          onClick={() => setShowFacilitiesModal(false)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-lg w-full max-h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
                  <MapPin className="w-5 h-5 text-orange-600 dark:text-orange-400" />
                  <span>Facilities by Account</span>
                </h3>
                <p className="text-sm text-gray-600 dark:text-gray-400 mt-0.5">
                  <strong>{totalFacilities.toLocaleString()}</strong> total facilit
                  {totalFacilities !== 1 ? 'ies' : 'y'} across {accounts.length} customer
                  account{accounts.length !== 1 ? 's' : ''}. Click any account to enter it.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowFacilitiesModal(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto space-y-2.5">
              {accountsSortedByFacilities.length === 0 ? (
                <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-8">
                  No customer accounts yet.
                </p>
              ) : (
                accountsSortedByFacilities.map((acc) => {
                  const count = acc._facilityCount || 0;
                  const sharePct =
                    totalFacilities > 0 ? Math.round((count / totalFacilities) * 100) : 0;
                  const barWidth =
                    totalFacilities > 0 ? Math.max(count > 0 ? 4 : 0, (count / totalFacilities) * 100) : 0;
                  const displayName = getDisplayAccountName(acc);

                  return (
                    <button
                      key={acc.id}
                      type="button"
                      onClick={() => {
                        setShowFacilitiesModal(false);
                        void handleEnterAccount(acc.id, 'facilities');
                      }}
                      className="w-full text-left p-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/70 dark:bg-gray-900/40 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50/40 dark:hover:bg-blue-900/20 transition-all group"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <Building2 className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                            <span className="font-semibold text-gray-900 dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate transition-colors">
                              {displayName}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 shrink-0">
                          <div className="text-right">
                            <span className="text-lg font-bold text-gray-900 dark:text-white">
                              {count.toLocaleString()}
                            </span>
                            <span className="ml-1.5 text-xs text-gray-500 dark:text-gray-400">
                              facilit{count !== 1 ? 'ies' : 'y'} ({sharePct}%)
                            </span>
                          </div>
                          <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-blue-600 dark:group-hover:text-blue-400 group-hover:translate-x-0.5 transition-all" />
                        </div>
                      </div>

                      <div className="mt-2.5 h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-orange-500 dark:bg-orange-400 transition-all"
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="px-6 py-4 border-t border-gray-200 dark:border-gray-700 bg-gray-50/60 dark:bg-gray-900/40 flex justify-end">
              <button
                type="button"
                onClick={() => setShowFacilitiesModal(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-200/70 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create New Account Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-md w-full max-h-[calc(100vh-2rem)] overflow-y-auto p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                Create New Account
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowCreateModal(false);
                  setNewAccountName('');
                  setNewAccountAdminEmail('');
                  setError('');
                }}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {error && (
              <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-700 rounded-lg text-red-700 dark:text-red-300 text-sm">
                {error}
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Account Name *
                </label>
                <input
                  type="text"
                  value={newAccountName}
                  onChange={(e) => setNewAccountName(e.target.value)}
                  className="w-full px-4 py-2.5 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  placeholder="Customer Company Name"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Admin Email (Optional)
                </label>
                <input
                  type="email"
                  value={newAccountAdminEmail}
                  onChange={(e) => setNewAccountAdminEmail(e.target.value)}
                  className="w-full px-4 py-2.5 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  placeholder="admin@company.com"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  If provided, an administrator invitation will be sent to this email
                </p>
              </div>
            </div>

            <div className="flex gap-3 mt-6">
              <button
                type="button"
                onClick={() => {
                  setShowCreateModal(false);
                  setNewAccountName('');
                  setNewAccountAdminEmail('');
                  setError('');
                }}
                className="flex-1 px-4 py-2.5 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleCreateAccount()}
                disabled={!newAccountName.trim() || creating}
                className="flex-1 px-4 py-2.5 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {creating ? 'Creating...' : 'Create Account'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showAgencySettings && agency && (
        <AgencySettings
          agency={agency}
          onClose={() => setShowAgencySettings(false)}
          onUpdate={() => void loadAgencyData()}
        />
      )}

      {showPendingRequests && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-4xl w-full my-8 overflow-hidden">
            <div className="sticky top-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex items-center justify-between">
              <div>
                <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                  Pending Signup Requests
                </h3>
                <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                  {pendingRequests.length} request{pendingRequests.length !== 1 ? 's' : ''}{' '}
                  awaiting review
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowPendingRequests(false);
                  setRejectingRequestId(null);
                  setRejectionReason('');
                }}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            <div className="p-6 max-h-[calc(90vh-120px)] overflow-y-auto">
              {loadingRequests ? (
                <div className="text-center py-12">
                  <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto" />
                  <p className="mt-4 text-gray-600 dark:text-gray-300">Loading requests...</p>
                </div>
              ) : pendingRequests.length === 0 ? (
                <div className="text-center py-12">
                  <UserPlus className="w-16 h-16 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
                  <p className="text-lg text-gray-600 dark:text-gray-300">No pending requests</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {pendingRequests.map((request) => (
                    <div
                      key={request.id}
                      className="bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-xl p-6 hover:border-blue-300 dark:hover:border-blue-600 transition-colors"
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex-1">
                          <div className="flex items-center gap-3 mb-3">
                            <h4 className="text-lg font-semibold text-gray-900 dark:text-white">
                              {request.full_name}
                            </h4>
                            <span className="px-2 py-0.5 bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200 text-xs font-medium rounded-full">
                              Pending
                            </span>
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm text-gray-600 dark:text-gray-300">
                            <div className="flex items-center gap-2">
                              <Building2 className="w-4 h-4" />
                              <span className="font-medium">Company:</span>
                              <span>{request.company_name}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <Briefcase className="w-4 h-4" />
                              <span className="font-medium">Role:</span>
                              <span>{request.role}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <Mail className="w-4 h-4" />
                              <span className="font-medium">Email:</span>
                              <span>{request.email}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <Calendar className="w-4 h-4" />
                              <span className="font-medium">Submitted:</span>
                              <span>{new Date(request.created_at).toLocaleDateString()}</span>
                            </div>
                          </div>

                          {request.message && (
                            <div className="mt-3 bg-white dark:bg-gray-800 rounded-lg p-3 border border-gray-200 dark:border-gray-700">
                              <p className="text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
                                Additional Information:
                              </p>
                              <p className="text-sm text-gray-800 dark:text-gray-200">
                                {request.message}
                              </p>
                            </div>
                          )}
                        </div>
                      </div>

                      {rejectingRequestId === request.id ? (
                        <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700 space-y-3">
                          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
                            Rejection reason (optional)
                          </label>
                          <input
                            type="text"
                            value={rejectionReason}
                            onChange={(e) => setRejectionReason(e.target.value)}
                            placeholder="Optional note..."
                            className="w-full px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
                          />
                          <div className="flex gap-2 justify-end">
                            <button
                              type="button"
                              onClick={() => {
                                setRejectingRequestId(null);
                                setRejectionReason('');
                              }}
                              className="px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-200/70 dark:hover:bg-gray-700 rounded-lg"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={processingRequest === request.id}
                              onClick={() => void handleConfirmRejectRequest(request)}
                              className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
                            >
                              {processingRequest === request.id
                                ? 'Rejecting...'
                                : 'Confirm Reject'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex gap-3 mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
                          <button
                            type="button"
                            onClick={() => void handleApproveRequest(request)}
                            disabled={processingRequest === request.id}
                            className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-green-600 text-white font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                          >
                            <CheckCircle className="w-4 h-4" />
                            <span>
                              {processingRequest === request.id
                                ? 'Processing...'
                                : 'Approve & Create Account'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRejectingRequestId(request.id);
                              setRejectionReason('');
                            }}
                            disabled={processingRequest === request.id}
                            className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-red-600 text-white font-medium rounded-lg hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                          >
                            <X className="w-4 h-4" />
                            <span>Reject</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showActivityLogs && selectedAccountId && (
        <ActivityLogsModal
          accountId={selectedAccountId}
          accountName={selectedAccountName}
          onClose={() => {
            setShowActivityLogs(false);
            setSelectedAccountId(null);
            setSelectedAccountName('');
          }}
        />
      )}
    </div>
  );
}
