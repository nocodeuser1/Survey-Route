import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Route as RouteIcon,
  Users,
  Building2,
  LogOut,
  ChevronRight,
  ArrowLeft,
  UserPlus,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  MapPin,
  Layers,
  CheckCircle,
  Clock,
  XCircle,
  AlertCircle,
  Copy,
  Mail,
  Trash2,
  Plus,
  X,
  ExternalLink,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import {
  useAccount,
  APP_TAB_OPTIONS,
  ALL_APP_TAB_KEYS,
} from '../contexts/AccountContext';
import { isInvitationExpired } from '../utils/invitationStatus';
import AgencySettings from '../components/AgencySettings';

const SYSTEM_MODE_OPTIONS = [
  {
    key: 'ldar',
    label: 'LDAR',
    shortLabel: 'LDAR',
    description: 'Leak detection surveys, leaks & compliance',
  },
  {
    key: 'spcc_plan',
    label: 'SPCC Plans',
    shortLabel: 'SPCC Plans',
    description: 'SPCC plan tracking, renewals & PE stamps',
  },
  {
    key: 'spcc_inspection',
    label: 'SPCC Inspections',
    shortLabel: 'Inspections',
    description: 'Annual SPCC inspections & follow-ups',
  },
] as const;

const ALL_SYSTEM_MODE_KEYS: string[] = SYSTEM_MODE_OPTIONS.map((m) => m.key);
const DEFAULT_STATE_CODES = ['CO', 'NM', 'OK', 'TX', 'WY'];

interface Agency {
  id: string;
  name: string;
  owner_email: string;
}

interface AccountSurveyTypeSummary {
  id: string;
  name: string;
  system_kind: string | null;
  is_system: boolean;
  enabled: boolean;
  show_as_route_mode: boolean;
  sort_order: number;
}

interface AgencyAccountSummary {
  id: string;
  account_name: string;
  company_name?: string | null;
  display_name: string;
  status: string;
  created_at: string;
  facility_count: number;
  route_count: number;
  user_count: number;
  available_states: string[];
  survey_types: AccountSurveyTypeSummary[];
}

interface UserAccountMembership {
  account_id: string;
  account_name: string;
  display_name: string;
  role: 'account_admin' | 'user';
  joined_at: string;
  team_assignment: number | null;
  allowed_states: string[] | null;
  allowed_modes: string[] | null;
  allowed_tabs: string[] | null;
}

interface AgencyUserRow {
  user_id: string;
  auth_user_id: string | null;
  email: string;
  full_name: string | null;
  signature_completed: boolean;
  created_at: string;
  last_sign_in_at: string | null;
  is_primary_owner: boolean;
  is_co_owner: boolean;
  memberships: UserAccountMembership[];
}

interface AgencyInvitationRow {
  id: string;
  email: string;
  account_id: string;
  account_name: string;
  display_name: string;
  role: 'account_admin' | 'user';
  status: 'pending' | 'accepted' | 'expired' | 'revoked';
  expires_at: string;
  created_at: string;
  token: string;
  allowed_states: string[] | null;
  allowed_modes: string[] | null;
  allowed_tabs: string[] | null;
}

interface ModeOptionItem {
  key: string;
  label: string;
  shortLabel: string;
  description: string;
}

function getModeOptionsForAccount(account: AgencyAccountSummary | undefined): ModeOptionItem[] {
  const base: ModeOptionItem[] = SYSTEM_MODE_OPTIONS.map((m) => ({ ...m }));
  if (!account?.survey_types?.length) return base;

  for (const st of account.survey_types) {
    if (!st.is_system && st.enabled) {
      base.push({
        key: st.id,
        label: st.name,
        shortLabel: st.name,
        description: 'Custom survey workflow on this account',
      });
    }
  }
  return base;
}

function formatTabList(
  role: 'account_admin' | 'user',
  isAgencyLevelOwner: boolean,
  allowedTabs: string[] | null | undefined,
): { isRestricted: boolean; labels: string[] } {
  if (isAgencyLevelOwner || role === 'account_admin' || !allowedTabs || allowedTabs.length === 0) {
    return {
      isRestricted: false,
      labels: APP_TAB_OPTIONS.map((t) => t.shortLabel),
    };
  }
  const labels = APP_TAB_OPTIONS.filter((t) => allowedTabs.includes(t.key)).map(
    (t) => t.shortLabel,
  );
  return {
    isRestricted: labels.length < APP_TAB_OPTIONS.length,
    labels: labels.length > 0 ? labels : APP_TAB_OPTIONS.map((t) => t.shortLabel),
  };
}

function formatModeList(
  role: 'account_admin' | 'user',
  isAgencyLevelOwner: boolean,
  allowedModes: string[] | null | undefined,
  account: AgencyAccountSummary | undefined,
): { isRestricted: boolean; labels: string[] } {
  const options = getModeOptionsForAccount(account);
  if (isAgencyLevelOwner || role === 'account_admin' || !allowedModes || allowedModes.length === 0) {
    return {
      isRestricted: false,
      labels: options.map((m) => m.shortLabel),
    };
  }
  const labels = allowedModes.map((key) => {
    const found = options.find((o) => o.key === key);
    return found ? found.shortLabel : key;
  });
  return {
    isRestricted: true,
    labels,
  };
}

function formatStateSummary(
  role: 'account_admin' | 'user',
  isAgencyLevelOwner: boolean,
  allowedStates: string[] | null | undefined,
): { isRestricted: boolean; text: string } {
  if (isAgencyLevelOwner || role === 'account_admin' || !allowedStates || allowedStates.length === 0) {
    return { isRestricted: false, text: 'All States' };
  }
  return { isRestricted: true, text: allowedStates.join(', ') };
}

export default function AgencyUsersPage() {
  const { user, signOut } = useAuth();
  const { selectAccount, refreshAccounts } = useAccount();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [agency, setAgency] = useState<Agency | null>(null);
  const [accounts, setAccounts] = useState<AgencyAccountSummary[]>([]);
  const [users, setUsers] = useState<AgencyUserRow[]>([]);
  const [invitations, setInvitations] = useState<AgencyInvitationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [showAgencySettings, setShowAgencySettings] = useState(false);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [accountFilter, setAccountFilter] = useState<string>(
    () => searchParams.get('account') || 'all',
  );
  const [roleFilter, setRoleFilter] = useState<'all' | 'owners' | 'admins' | 'members'>('all');
  const [invitationFilter, setInvitationFilter] = useState<'pending' | 'all'>('pending');
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);

  // Configure Access / Grant Account Access modal
  const [accessModalOpen, setAccessModalOpen] = useState(false);
  const [accessModalMode, setAccessModalMode] = useState<'edit' | 'grant'>('edit');
  const [accessModalUser, setAccessModalUser] = useState<AgencyUserRow | null>(null);
  const [accessAccountId, setAccessAccountId] = useState<string>('');
  const [accessRole, setAccessRole] = useState<'account_admin' | 'user'>('user');
  const [accessTabs, setAccessTabs] = useState<string[]>([...ALL_APP_TAB_KEYS]);
  const [accessModes, setAccessModes] = useState<string[]>([...ALL_SYSTEM_MODE_KEYS]);
  const [accessAllStates, setAccessAllStates] = useState(true);
  const [accessStates, setAccessStates] = useState<string[]>([]);
  const [accessCustomState, setAccessCustomState] = useState('');
  const [accessSaving, setAccessSaving] = useState(false);
  const [accessError, setAccessError] = useState('');

  // Inline role saving indicator: `${userId}:${accountId}`
  const [inlineSavingKey, setInlineSavingKey] = useState<string | null>(null);

  // Remove membership confirmation modal
  const [revokeTarget, setRevokeTarget] = useState<{
    userId: string;
    userLabel: string;
    accountId: string;
    accountLabel: string;
  } | null>(null);
  const [revokingMembership, setRevokingMembership] = useState(false);

  // Invite New User modal
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteAccountId, setInviteAccountId] = useState('');
  const [inviteRole, setInviteRole] = useState<'account_admin' | 'user'>('user');
  const [inviteTabs, setInviteTabs] = useState<string[]>([...ALL_APP_TAB_KEYS]);
  const [inviteModes, setInviteModes] = useState<string[]>([...ALL_SYSTEM_MODE_KEYS]);
  const [inviteAllStates, setInviteAllStates] = useState(true);
  const [inviteStates, setInviteStates] = useState<string[]>([]);
  const [inviteCustomState, setInviteCustomState] = useState('');
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [createdInviteResult, setCreatedInviteResult] = useState<{
    email: string;
    accountLabel: string;
    link: string;
    emailDelivered: boolean;
  } | null>(null);

  // Revoke / delete invitation confirmation modal
  const [inviteActionTarget, setInviteActionTarget] = useState<{
    kind: 'revoke' | 'delete';
    id: string;
    accountId: string;
    email: string;
  } | null>(null);
  const [processingInviteAction, setProcessingInviteAction] = useState(false);

  useEffect(() => {
    void loadOverview(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    const paramAccount = searchParams.get('account');
    if (paramAccount && paramAccount !== accountFilter) {
      setAccountFilter(paramAccount);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  function handleSelectAccountFilter(next: string) {
    setAccountFilter(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'all') {
      nextParams.delete('account');
    } else {
      nextParams.set('account', next);
    }
    setSearchParams(nextParams, { replace: true });
  }

  function showToastSuccess(msg: string) {
    setSuccess(msg);
    setTimeout(() => {
      setSuccess((prev) => (prev === msg ? '' : prev));
    }, 3500);
  }

  async function resolveAgency(): Promise<Agency> {
    if (!user) throw new Error('Not signed in');

    const { data: ownedAgency, error: agencyError } = await supabase
      .from('agencies')
      .select('id, name, owner_email')
      .ilike('owner_email', user.email.trim())
      .maybeSingle();

    if (agencyError) throw agencyError;
    if (ownedAgency) return ownedAgency;

    const { data: coOwnership, error: coOwnerError } = await supabase
      .from('agency_co_owners')
      .select('agency_id')
      .eq('user_id', user.id)
      .limit(1)
      .maybeSingle();

    if (coOwnerError) throw coOwnerError;
    if (coOwnership) {
      const { data: coAgency, error: coAgencyError } = await supabase
        .from('agencies')
        .select('id, name, owner_email')
        .eq('id', coOwnership.agency_id)
        .maybeSingle();

      if (coAgencyError) throw coAgencyError;
      if (coAgency) return coAgency;
    }

    throw new Error('Your agency administrator access could not be verified.');
  }

  async function loadOverview(initial = false) {
    if (!user) return;
    try {
      if (initial) setLoading(true);
      else setRefreshing(true);
      setError('');

      const agencyData = agency || (await resolveAgency());
      setAgency(agencyData);

      const { data, error: rpcError } = await supabase.rpc('get_agency_users_overview', {
        target_agency_id: agencyData.id,
      });

      if (rpcError) throw rpcError;

      const payload = (data || {}) as {
        accounts?: AgencyAccountSummary[];
        users?: AgencyUserRow[];
        invitations?: AgencyInvitationRow[];
      };

      setAccounts(Array.isArray(payload.accounts) ? payload.accounts : []);
      setUsers(Array.isArray(payload.users) ? payload.users : []);
      setInvitations(Array.isArray(payload.invitations) ? payload.invitations : []);
    } catch (err: any) {
      console.error('[AgencyUsersPage] Failed to load overview:', err);
      setError(err.message || 'Failed to load agency users');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  const accountById = useMemo(() => {
    const map = new Map<string, AgencyAccountSummary>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  async function handleEnterAccount(accountId: string) {
    try {
      let selected = await selectAccount(accountId);
      if (!selected) {
        await refreshAccounts();
        selected = await selectAccount(accountId);
      }
      if (!selected) {
        throw new Error('Could not access the selected account');
      }
      localStorage.setItem('currentView', 'facilities');
      navigate('/app');
    } catch (err: any) {
      setError(err.message || 'Failed to enter account');
    }
  }

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  function getAvailableStateChoices(accountId: string, currentSelected: string[]): string[] {
    const set = new Set<string>(DEFAULT_STATE_CODES);
    const acc = accountById.get(accountId);
    for (const st of acc?.available_states || []) {
      if (st) set.add(st.trim().toUpperCase());
    }
    for (const st of currentSelected) {
      if (st) set.add(st.trim().toUpperCase());
    }
    return Array.from(set).sort();
  }

  function toggleItemInList(
    key: string,
    list: string[],
    setter: (next: string[]) => void,
    requireAtLeastOne = false,
  ) {
    if (list.includes(key)) {
      if (requireAtLeastOne && list.length <= 1) return;
      setter(list.filter((item) => item !== key));
    } else {
      setter([...list, key]);
    }
  }

  function addCustomStateCode(
    raw: string,
    list: string[],
    setter: (next: string[]) => void,
    clearInput: () => void,
  ) {
    const code = raw.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
    if (code.length !== 2) return;
    if (!list.includes(code)) {
      setter([...list, code].sort());
    }
    clearInput();
  }

  function openEditMembershipModal(targetUser: AgencyUserRow, membership: UserAccountMembership) {
    const acc = accountById.get(membership.account_id);
    const modeOpts = getModeOptionsForAccount(acc);
    const allModeKeys = modeOpts.map((m) => m.key);

    setAccessModalMode('edit');
    setAccessModalUser(targetUser);
    setAccessAccountId(membership.account_id);
    setAccessRole(membership.role);
    setAccessTabs(
      membership.allowed_tabs && membership.allowed_tabs.length > 0
        ? [...membership.allowed_tabs]
        : [...ALL_APP_TAB_KEYS],
    );
    setAccessModes(
      membership.allowed_modes && membership.allowed_modes.length > 0
        ? [...membership.allowed_modes]
        : allModeKeys,
    );
    setAccessAllStates(!membership.allowed_states || membership.allowed_states.length === 0);
    setAccessStates(membership.allowed_states ? [...membership.allowed_states] : []);
    setAccessCustomState('');
    setAccessError('');
    setAccessModalOpen(true);
  }

  function openGrantAccountModal(targetUser: AgencyUserRow) {
    const existingIds = new Set(targetUser.memberships.map((m) => m.account_id));
    const availableAccounts = accounts.filter((a) => !existingIds.has(a.id));
    const firstAccount = availableAccounts[0];
    if (!firstAccount) return;

    const modeOpts = getModeOptionsForAccount(firstAccount);
    setAccessModalMode('grant');
    setAccessModalUser(targetUser);
    setAccessAccountId(firstAccount.id);
    setAccessRole('user');
    setAccessTabs([...ALL_APP_TAB_KEYS]);
    setAccessModes(modeOpts.map((m) => m.key));
    setAccessAllStates(true);
    setAccessStates([]);
    setAccessCustomState('');
    setAccessError('');
    setAccessModalOpen(true);
  }

  function handleChangeAccessModalAccount(nextAccountId: string) {
    setAccessAccountId(nextAccountId);
    const nextAcc = accountById.get(nextAccountId);
    const modeOpts = getModeOptionsForAccount(nextAcc);
    setAccessModes(modeOpts.map((m) => m.key));
    setAccessAllStates(true);
    setAccessStates([]);
  }

  async function handleSaveAccountAccess() {
    if (!accessModalUser || !accessAccountId) return;
    setAccessError('');

    if (accessRole === 'user') {
      if (accessTabs.length === 0) {
        setAccessError('Enable at least one app tab for this user.');
        return;
      }
      if (accessModes.length === 0) {
        setAccessError('Enable at least one compliance mode for this user.');
        return;
      }
      if (!accessAllStates && accessStates.length === 0) {
        setAccessError('Select at least one state, or switch to All States.');
        return;
      }
    }

    const acc = accountById.get(accessAccountId);
    const allAccountModeKeys = getModeOptionsForAccount(acc).map((m) => m.key);
    const allModesSelected = allAccountModeKeys.every((k) => accessModes.includes(k));
    const allTabsSelected = ALL_APP_TAB_KEYS.every((k) => accessTabs.includes(k));

    const payloadStates =
      accessRole === 'account_admin' || accessAllStates
        ? null
        : Array.from(new Set(accessStates.map((s) => s.trim().toUpperCase()).filter(Boolean))).sort();
    const payloadModes =
      accessRole === 'account_admin' || allModesSelected
        ? null
        : Array.from(new Set(accessModes));
    const payloadTabs =
      accessRole === 'account_admin' || allTabsSelected
        ? null
        : Array.from(new Set(accessTabs));

    setAccessSaving(true);
    try {
      const { error: rpcError } = await supabase.rpc('set_agency_user_account_access', {
        target_user_id: accessModalUser.user_id,
        target_account_id: accessAccountId,
        new_role: accessRole,
        new_allowed_states: payloadStates,
        new_allowed_modes: payloadModes,
        new_allowed_tabs: payloadTabs,
      });

      if (rpcError) throw rpcError;

      const accName = acc?.display_name || 'account';
      const userName = accessModalUser.full_name || accessModalUser.email;
      setAccessModalOpen(false);
      setAccessModalUser(null);
      await loadOverview(false);
      if (accessModalUser.user_id === user?.id) {
        await refreshAccounts();
      }
      showToastSuccess(
        accessModalMode === 'grant'
          ? `Granted ${userName} access to ${accName}`
          : `Updated ${userName}'s access on ${accName}`,
      );
    } catch (err: any) {
      setAccessError(err.message || 'Failed to save access settings');
    } finally {
      setAccessSaving(false);
    }
  }

  async function handleInlineRoleChange(
    targetUser: AgencyUserRow,
    membership: UserAccountMembership,
    nextRole: 'account_admin' | 'user',
  ) {
    if (membership.role === nextRole) return;
    const key = `${targetUser.user_id}:${membership.account_id}`;
    setInlineSavingKey(key);
    setError('');
    try {
      const { error: rpcError } = await supabase.rpc('set_agency_user_account_access', {
        target_user_id: targetUser.user_id,
        target_account_id: membership.account_id,
        new_role: nextRole,
        new_allowed_states: nextRole === 'account_admin' ? null : membership.allowed_states,
        new_allowed_modes: nextRole === 'account_admin' ? null : membership.allowed_modes,
        new_allowed_tabs: nextRole === 'account_admin' ? null : membership.allowed_tabs,
      });
      if (rpcError) throw rpcError;
      await loadOverview(false);
      showToastSuccess(
        `Updated ${targetUser.full_name || targetUser.email} to ${
          nextRole === 'account_admin' ? 'Account Administrator' : 'Team Member'
        } on ${membership.display_name}`,
      );
    } catch (err: any) {
      setError(err.message || 'Failed to update role');
    } finally {
      setInlineSavingKey(null);
    }
  }

  async function confirmRevokeMembership() {
    if (!revokeTarget) return;
    setRevokingMembership(true);
    setError('');
    try {
      const { error: rpcError } = await supabase.rpc('set_agency_user_account_access', {
        target_user_id: revokeTarget.userId,
        target_account_id: revokeTarget.accountId,
        new_role: 'none',
      });
      if (rpcError) throw rpcError;
      const target = revokeTarget;
      setRevokeTarget(null);
      await loadOverview(false);
      showToastSuccess(`Removed ${target.userLabel} from ${target.accountLabel}`);
    } catch (err: any) {
      setError(err.message || 'Failed to remove account access');
    } finally {
      setRevokingMembership(false);
    }
  }

  function openInviteModal() {
    const defaultAccId =
      accountFilter !== 'all' && accountById.has(accountFilter)
        ? accountFilter
        : accounts[0]?.id || '';
    const defaultAcc = accountById.get(defaultAccId);
    setInviteEmail('');
    setInviteAccountId(defaultAccId);
    setInviteRole('user');
    setInviteTabs([...ALL_APP_TAB_KEYS]);
    setInviteModes(getModeOptionsForAccount(defaultAcc).map((m) => m.key));
    setInviteAllStates(true);
    setInviteStates([]);
    setInviteCustomState('');
    setInviteError('');
    setShowInviteModal(true);
  }

  function handleChangeInviteAccount(nextAccountId: string) {
    setInviteAccountId(nextAccountId);
    const acc = accountById.get(nextAccountId);
    setInviteModes(getModeOptionsForAccount(acc).map((m) => m.key));
    setInviteAllStates(true);
    setInviteStates([]);
  }

  async function handleSendInvitation() {
    if (!user) return;
    setInviteError('');

    const normalizedEmail = inviteEmail.trim().toLowerCase();
    if (!normalizedEmail) {
      setInviteError('Enter an email address.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setInviteError('Enter a valid email address.');
      return;
    }
    if (!inviteAccountId) {
      setInviteError('Select a customer account.');
      return;
    }
    if (inviteRole === 'user') {
      if (inviteTabs.length === 0) {
        setInviteError('Enable at least one app tab.');
        return;
      }
      if (inviteModes.length === 0) {
        setInviteError('Enable at least one compliance mode.');
        return;
      }
      if (!inviteAllStates && inviteStates.length === 0) {
        setInviteError('Select at least one state, or switch to All States.');
        return;
      }
    }

    const acc = accountById.get(inviteAccountId);
    const allAccountModeKeys = getModeOptionsForAccount(acc).map((m) => m.key);
    const allModesSelected = allAccountModeKeys.every((k) => inviteModes.includes(k));
    const allTabsSelected = ALL_APP_TAB_KEYS.every((k) => inviteTabs.includes(k));

    const payloadStates =
      inviteRole === 'account_admin' || inviteAllStates
        ? null
        : Array.from(new Set(inviteStates.map((s) => s.trim().toUpperCase()).filter(Boolean))).sort();
    const payloadModes =
      inviteRole === 'account_admin' || allModesSelected
        ? null
        : Array.from(new Set(inviteModes));
    const payloadTabs =
      inviteRole === 'account_admin' || allTabsSelected
        ? null
        : Array.from(new Set(inviteTabs));

    setInviting(true);
    try {
      const { data: prepResult, error: prepError } = await supabase.rpc(
        'prepare_email_for_invitation',
        {
          target_email: normalizedEmail,
          target_account_id: inviteAccountId,
        },
      );
      if (prepError) throw prepError;
      if (prepResult && !prepResult.can_invite) {
        throw new Error(
          prepResult.message || 'This user is already a member of the selected account.',
        );
      }

      const { data: existingPending } = await supabase
        .from('user_invitations')
        .select('id')
        .eq('account_id', inviteAccountId)
        .eq('email', normalizedEmail)
        .eq('status', 'pending')
        .maybeSingle();

      if (existingPending) {
        throw new Error(
          'An invitation for this email is already pending on that account. Resend or revoke it below.',
        );
      }

      const token = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

      const { error: insertError } = await supabase.from('user_invitations').insert({
        email: normalizedEmail,
        account_id: inviteAccountId,
        role: inviteRole,
        token,
        temporary_password: `${crypto.randomUUID()}${crypto.randomUUID()}`,
        invited_by: user.id,
        status: 'pending',
        expires_at: expiresAt,
        allowed_states: payloadStates,
        allowed_modes: payloadModes,
        allowed_tabs: payloadTabs,
      });

      if (insertError) throw insertError;

      const baseUrl = import.meta.env.VITE_APP_URL || window.location.origin;
      const acceptUrl = `${baseUrl}/accept-invite?token=${encodeURIComponent(token)}`;
      let emailDelivered = false;

      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (session?.access_token) {
        const response = await fetch(
          `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-invite-email`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${session.access_token}`,
              apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
            },
            body: JSON.stringify({ inviteToken: token }),
          },
        );
        emailDelivered = response.ok;
      }

      setShowInviteModal(false);
      setCreatedInviteResult({
        email: normalizedEmail,
        accountLabel: acc?.display_name || 'Account',
        link: acceptUrl,
        emailDelivered,
      });
      await loadOverview(false);
    } catch (err: any) {
      setInviteError(err.message || 'Failed to create invitation');
    } finally {
      setInviting(false);
    }
  }

  async function copyInvitationLink(inviteId: string, token: string) {
    const baseUrl = import.meta.env.VITE_APP_URL || window.location.origin;
    const url = `${baseUrl}/accept-invite?token=${encodeURIComponent(token)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedInviteId(inviteId);
      setTimeout(() => setCopiedInviteId((prev) => (prev === inviteId ? null : prev)), 2000);
    } catch {
      setError('Could not copy invitation link to clipboard');
    }
  }

  async function handleRenewInvitation(invite: AgencyInvitationRow) {
    setError('');
    try {
      const { data: result, error: renewError } = await supabase.rpc('renew_invitation', {
        invitation_id: invite.id,
        days_to_extend: 7,
      });
      if (renewError) throw renewError;
      if (!result?.success) throw new Error(result?.error || 'Failed to renew invitation');
      await loadOverview(false);
      showToastSuccess(`Extended invitation for ${invite.email} by 7 days`);
    } catch (err: any) {
      setError(err.message || 'Failed to renew invitation');
    }
  }

  async function handleResendInvitation(invite: AgencyInvitationRow) {
    setError('');
    try {
      const expired = isInvitationExpired(invite);
      let tokenToSend = invite.token;

      if (expired) {
        const { data: renewResult, error: renewError } = await supabase.rpc('renew_invitation', {
          invitation_id: invite.id,
          days_to_extend: 7,
        });
        if (renewError) throw renewError;
        if (!renewResult?.success) {
          throw new Error(renewResult?.error || 'Failed to renew invitation');
        }
        const { data: refreshed } = await supabase
          .from('user_invitations')
          .select('token')
          .eq('id', invite.id)
          .maybeSingle();
        if (refreshed?.token) tokenToSend = refreshed.token;
      }

      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('Your session expired. Sign in again.');

      const response = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-invite-email`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
            apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
          },
          body: JSON.stringify({ inviteToken: tokenToSend }),
        },
      );

      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error || 'Failed to send invitation email');
      }

      await loadOverview(false);
      showToastSuccess(
        expired
          ? `Invitation renewed and sent to ${invite.email}`
          : `Invitation resent to ${invite.email}`,
      );
    } catch (err: any) {
      setError(err.message || 'Failed to resend invitation');
    }
  }

  async function confirmInviteAction() {
    if (!inviteActionTarget) return;
    setProcessingInviteAction(true);
    setError('');
    try {
      if (inviteActionTarget.kind === 'revoke') {
        const { error: updateErr } = await supabase
          .from('user_invitations')
          .update({ status: 'revoked' })
          .eq('id', inviteActionTarget.id)
          .eq('account_id', inviteActionTarget.accountId);
        if (updateErr) throw updateErr;
        showToastSuccess(`Revoked invitation for ${inviteActionTarget.email}`);
      } else {
        const { error: deleteErr } = await supabase
          .from('user_invitations')
          .delete()
          .eq('id', inviteActionTarget.id)
          .eq('account_id', inviteActionTarget.accountId);
        if (deleteErr) throw deleteErr;
        showToastSuccess(`Deleted invitation record for ${inviteActionTarget.email}`);
      }
      setInviteActionTarget(null);
      await loadOverview(false);
    } catch (err: any) {
      setError(err.message || 'Failed to update invitation');
    } finally {
      setProcessingInviteAction(false);
    }
  }

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      const isAgencyLevelOwner = u.is_primary_owner || u.is_co_owner;

      if (accountFilter !== 'all') {
        const belongsToAccount =
          u.is_primary_owner ||
          u.memberships.some((m) => m.account_id === accountFilter);
        if (!belongsToAccount) return false;
      }

      if (roleFilter === 'owners' && !isAgencyLevelOwner) return false;
      if (roleFilter === 'admins') {
        const hasAdmin =
          isAgencyLevelOwner ||
          u.memberships.some(
            (m) =>
              m.role === 'account_admin' &&
              (accountFilter === 'all' || m.account_id === accountFilter),
          );
        if (!hasAdmin) return false;
      }
      if (roleFilter === 'members') {
        if (isAgencyLevelOwner) return false;
        const hasTeamMember = u.memberships.some(
          (m) =>
            m.role === 'user' &&
            (accountFilter === 'all' || m.account_id === accountFilter),
        );
        if (!hasTeamMember) return false;
      }

      if (!q) return true;
      const matchesName = (u.full_name || '').toLowerCase().includes(q);
      const matchesEmail = u.email.toLowerCase().includes(q);
      const matchesAccount = u.memberships.some((m) =>
        m.display_name.toLowerCase().includes(q),
      );
      return matchesName || matchesEmail || matchesAccount;
    });
  }, [users, searchQuery, accountFilter, roleFilter]);

  const filteredInvitations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return invitations.filter((inv) => {
      if (accountFilter !== 'all' && inv.account_id !== accountFilter) return false;
      if (invitationFilter === 'pending' && inv.status !== 'pending') return false;
      if (!q) return true;
      return (
        inv.email.toLowerCase().includes(q) ||
        inv.display_name.toLowerCase().includes(q)
      );
    });
  }, [invitations, accountFilter, invitationFilter, searchQuery]);

  const pendingInviteCount = useMemo(
    () =>
      invitations.filter(
        (inv) =>
          inv.status === 'pending' &&
          (accountFilter === 'all' || inv.account_id === accountFilter),
      ).length,
    [invitations, accountFilter],
  );

  const totalMembershipsCount = useMemo(
    () => users.reduce((sum, u) => sum + u.memberships.length, 0),
    [users],
  );

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto" />
          <p className="mt-4 text-gray-600 dark:text-gray-300">Loading agency users...</p>
        </div>
      </div>
    );
  }

  const activeModalAccount = accountById.get(accessAccountId);
  const activeModalModes = getModeOptionsForAccount(activeModalAccount);
  const activeModalStates = getAvailableStateChoices(accessAccountId, accessStates);

  const activeInviteAccount = accountById.get(inviteAccountId);
  const activeInviteModes = getModeOptionsForAccount(activeInviteAccount);
  const activeInviteStates = getAvailableStateChoices(inviteAccountId, inviteStates);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      {/* Top Header */}
      <header className="bg-white dark:bg-gray-800 shadow-sm border-b border-gray-200 dark:border-gray-700">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <button
              type="button"
              onClick={() => navigate('/agency')}
              className="flex items-center gap-3 text-left group"
            >
              <RouteIcon className="w-8 h-8 text-blue-600 flex-shrink-0" />
              <div>
                <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                  Survey-Route
                </h1>
                <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400">
                  Agency Dashboard
                </p>
              </div>
            </button>

            <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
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

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-8 space-y-6">
        {/* Breadcrumb */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <ol className="flex items-center gap-2 text-sm">
            <li>
              <button
                type="button"
                onClick={() => navigate('/agency')}
                className="inline-flex items-center gap-1.5 font-medium text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 transition-colors"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>{agency?.name || 'Agency Dashboard'}</span>
              </button>
            </li>
            <li aria-hidden="true" className="text-gray-400 dark:text-gray-500">
              <ChevronRight className="w-4 h-4" />
            </li>
            <li className="font-semibold text-gray-900 dark:text-white">
              Manage Users
            </li>
          </ol>

          <button
            type="button"
            onClick={() => navigate('/agency')}
            className="text-xs sm:text-sm font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white"
          >
            Back to Customer Accounts
          </button>
        </nav>

        {/* Page Title + Primary Actions */}
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h2 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white flex items-center gap-3">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300">
                <Users className="w-6 h-6" />
              </span>
              <span>Manage Users &amp; Access</span>
            </h2>
            <p className="text-sm sm:text-base text-gray-600 dark:text-gray-400 mt-1">
              {users.length} unique user{users.length !== 1 ? 's' : ''} across{' '}
              {totalMembershipsCount} account membership{totalMembershipsCount !== 1 ? 's' : ''} •
              Control account roles, visible tabs, compliance modes, and state access from one place
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <button
              type="button"
              onClick={() => void loadOverview(false)}
              disabled={refreshing}
              className="inline-flex items-center gap-2 px-3.5 py-2.5 text-sm font-medium rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={openInviteModal}
              disabled={accounts.length === 0}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors shadow-sm disabled:opacity-50"
            >
              <UserPlus className="w-4 h-4" />
              <span>Invite User</span>
            </button>
          </div>
        </div>

        {/* Toast / Feedback Banners */}
        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-200 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
            <div className="flex-1">{error}</div>
            <button
              type="button"
              onClick={() => setError('')}
              className="text-red-600 hover:text-red-800 dark:text-red-300"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {success && (
          <div className="rounded-xl border border-green-200 bg-green-50 p-4 text-sm text-green-800 dark:border-green-800 dark:bg-green-900/30 dark:text-green-200 flex items-start gap-3">
            <CheckCircle className="w-5 h-5 flex-shrink-0 mt-0.5 text-green-600 dark:text-green-400" />
            <div className="flex-1">{success}</div>
            <button
              type="button"
              onClick={() => setSuccess('')}
              className="text-green-700 hover:text-green-900 dark:text-green-300"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Filter & Search Toolbar */}
        <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 p-4 space-y-4">
          <div className="flex flex-col md:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by user name, email, or customer account..."
                className="w-full pl-10 pr-9 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <select
                value={roleFilter}
                onChange={(e) =>
                  setRoleFilter(e.target.value as 'all' | 'owners' | 'admins' | 'members')
                }
                aria-label="Filter by role"
                className="px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none"
              >
                <option value="all">All Roles</option>
                <option value="owners">Agency Owners &amp; Co-Owners</option>
                <option value="admins">Account Administrators</option>
                <option value="members">Team Members</option>
              </select>
            </div>
          </div>

          {/* Account Filter Pills */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            <button
              type="button"
              onClick={() => handleSelectAccountFilter('all')}
              className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                accountFilter === 'all'
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600'
              }`}
            >
              <span>All Accounts</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[11px] ${
                  accountFilter === 'all'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300'
                }`}
              >
                {users.length}
              </span>
            </button>
            {accounts.map((acc) => {
              const isSelected = accountFilter === acc.id;
              return (
                <button
                  key={acc.id}
                  type="button"
                  onClick={() => handleSelectAccountFilter(acc.id)}
                  className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                    isSelected
                      ? 'bg-blue-600 text-white'
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600'
                  }`}
                >
                  <Building2 className="w-3.5 h-3.5" />
                  <span>{acc.display_name}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[11px] ${
                      isSelected
                        ? 'bg-blue-500 text-white'
                        : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300'
                    }`}
                  >
                    {acc.user_count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Invitations Section */}
        {invitations.length > 0 && (
          <section className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-gray-200 dark:border-gray-700 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                  Invitations
                </h3>
                {pendingInviteCount > 0 && (
                  <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                    {pendingInviteCount} pending
                  </span>
                )}
              </div>

              <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-700 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setInvitationFilter('pending')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    invitationFilter === 'pending'
                      ? 'bg-blue-600 text-white'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  Pending ({pendingInviteCount})
                </button>
                <button
                  type="button"
                  onClick={() => setInvitationFilter('all')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    invitationFilter === 'all'
                      ? 'bg-blue-600 text-white'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  All History ({invitations.length})
                </button>
              </div>
            </div>

            {filteredInvitations.length === 0 ? (
              <div className="px-5 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
                No {invitationFilter === 'pending' ? 'pending ' : ''}invitations match the active
                filter.
              </div>
            ) : (
              <div className="divide-y divide-gray-100 dark:divide-gray-700">
                {filteredInvitations.map((invite) => {
                  const isOpen = invite.status === 'pending';
                  const expired = isInvitationExpired(invite);
                  const isPending = isOpen && !expired;
                  const acc = accountById.get(invite.account_id);
                  const tabSummary = formatTabList(invite.role, false, invite.allowed_tabs);
                  const modeSummary = formatModeList(
                    invite.role,
                    false,
                    invite.allowed_modes,
                    acc,
                  );
                  const stateSummary = formatStateSummary(
                    invite.role,
                    false,
                    invite.allowed_states,
                  );

                  return (
                    <div
                      key={invite.id}
                      className="px-5 py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-gray-900 dark:text-white break-all">
                            {invite.email}
                          </span>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-medium bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
                            <Building2 className="w-3 h-3" />
                            {invite.display_name}
                          </span>
                          <span className="px-2 py-0.5 rounded-md text-xs font-medium bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200">
                            {invite.role === 'account_admin'
                              ? 'Account Administrator'
                              : 'Team Member'}
                          </span>
                          {isPending && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 rounded-full">
                              <Clock className="w-3 h-3" /> Pending
                            </span>
                          )}
                          {expired && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 rounded-full">
                              <XCircle className="w-3 h-3" /> Expired
                            </span>
                          )}
                          {invite.status === 'accepted' && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200 rounded-full">
                              <CheckCircle className="w-3 h-3" /> Accepted
                            </span>
                          )}
                          {invite.status === 'revoked' && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-200 rounded-full">
                              <XCircle className="w-3 h-3" /> Revoked
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                          <span>
                            {isOpen
                              ? `${expired ? 'Expired' : 'Expires'} ${new Date(
                                  invite.expires_at,
                                ).toLocaleDateString()}`
                              : `Created ${new Date(invite.created_at).toLocaleDateString()}`}
                          </span>
                          <span>•</span>
                          <span>
                            Tabs:{' '}
                            <strong className="text-gray-700 dark:text-gray-200">
                              {tabSummary.isRestricted
                                ? tabSummary.labels.join(', ')
                                : 'All Tabs'}
                            </strong>
                          </span>
                          <span>•</span>
                          <span>
                            Modes:{' '}
                            <strong className="text-gray-700 dark:text-gray-200">
                              {modeSummary.isRestricted
                                ? modeSummary.labels.join(', ')
                                : 'All Modes'}
                            </strong>
                          </span>
                          <span>•</span>
                          <span>
                            States:{' '}
                            <strong className="text-gray-700 dark:text-gray-200">
                              {stateSummary.text}
                            </strong>
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {isOpen ? (
                          <>
                            {!expired && (
                              <button
                                type="button"
                                onClick={() => void copyInvitationLink(invite.id, invite.token)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-200 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                              >
                                {copiedInviteId === invite.id ? (
                                  <>
                                    <CheckCircle className="w-3.5 h-3.5 text-green-600" />
                                    <span className="text-green-600">Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3.5 h-3.5" />
                                    <span>Copy Link</span>
                                  </>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleRenewInvitation(invite)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-green-200 dark:border-green-800 text-green-700 dark:text-green-300 hover:bg-green-50 dark:hover:bg-green-900/30 transition-colors"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>Renew</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleResendInvitation(invite)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors"
                            >
                              <Mail className="w-3.5 h-3.5" />
                              <span>{expired ? 'Renew & Send' : 'Resend'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setInviteActionTarget({
                                  kind: 'revoke',
                                  id: invite.id,
                                  accountId: invite.account_id,
                                  email: invite.email,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-800 text-red-600 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>Revoke</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              setInviteActionTarget({
                                kind: 'delete',
                                id: invite.id,
                                accountId: invite.account_id,
                                email: invite.email,
                              })
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-800 text-red-600 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Users List */}
        {filteredUsers.length === 0 ? (
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 p-12 text-center">
            <Users className="w-14 h-14 text-gray-300 dark:text-gray-600 mx-auto mb-3" />
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
              No matching users found
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              {searchQuery || accountFilter !== 'all' || roleFilter !== 'all'
                ? 'Try clearing your search or account filters.'
                : 'Invite your first team member to get started.'}
            </p>
            {(searchQuery || accountFilter !== 'all' || roleFilter !== 'all') && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setRoleFilter('all');
                  handleSelectAccountFilter('all');
                }}
                className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-lg transition-colors"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {filteredUsers.map((u) => {
              const isAgencyLevelOwner = u.is_primary_owner || u.is_co_owner;
              const existingAccountIds = new Set(u.memberships.map((m) => m.account_id));
              const canGrantMoreAccounts =
                !isAgencyLevelOwner && accounts.some((a) => !existingAccountIds.has(a.id));
              const visibleMemberships =
                accountFilter === 'all'
                  ? u.memberships
                  : u.memberships.filter((m) => m.account_id === accountFilter);

              const initials = (u.full_name || u.email || '?')
                .trim()
                .split(/\s+/)
                .slice(0, 2)
                .map((part) => part[0]?.toUpperCase() || '')
                .join('');

              return (
                <section
                  key={u.user_id}
                  className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 overflow-hidden"
                >
                  {/* User Identity Header */}
                  <div className="px-5 py-4 bg-gray-50/70 dark:bg-gray-800/80 border-b border-gray-200 dark:border-gray-700 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                      <div
                        className={`h-11 w-11 rounded-full shrink-0 flex items-center justify-center text-sm font-bold ${
                          u.is_primary_owner
                            ? 'bg-blue-600 text-white'
                            : u.is_co_owner
                              ? 'bg-purple-600 text-white'
                              : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                        }`}
                      >
                        {initials || 'U'}
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white truncate">
                            {u.full_name || u.email.split('@')[0]}
                          </h3>
                          {u.is_primary_owner && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200">
                              <Shield className="w-3 h-3" />
                              Primary Agency Owner
                            </span>
                          )}
                          {!u.is_primary_owner && u.is_co_owner && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200">
                              <Shield className="w-3 h-3" />
                              Agency Co-Owner
                            </span>
                          )}
                          {u.signature_completed ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200">
                              <CheckCircle className="w-3 h-3" />
                              Signature Ready
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                              <Clock className="w-3 h-3" />
                              Signature Pending
                            </span>
                          )}
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:text-sm text-gray-600 dark:text-gray-400">
                          <span className="break-all">{u.email}</span>
                          <span className="text-gray-300 dark:text-gray-600">•</span>
                          <span>
                            {u.last_sign_in_at
                              ? `Last sign-in ${new Date(u.last_sign_in_at).toLocaleDateString()}`
                              : 'Never signed in'}
                          </span>
                          <span className="text-gray-300 dark:text-gray-600">•</span>
                          <span>
                            {isAgencyLevelOwner
                              ? `All ${accounts.length} agency accounts`
                              : `${u.memberships.length} account${
                                  u.memberships.length !== 1 ? 's' : ''
                                }`}
                          </span>
                        </div>
                      </div>
                    </div>

                    {canGrantMoreAccounts && (
                      <button
                        type="button"
                        onClick={() => openGrantAccountModal(u)}
                        className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-900/25 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40 transition-colors shrink-0"
                      >
                        <Plus className="w-4 h-4" />
                        <span>Grant Account Access</span>
                      </button>
                    )}
                  </div>

                  {/* Per-Account Memberships & Access Breakdown */}
                  <div className="divide-y divide-gray-100 dark:divide-gray-700">
                    {isAgencyLevelOwner ? (
                      <div className="px-5 py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                        <div className="space-y-2">
                          <p className="text-sm text-gray-700 dark:text-gray-200">
                            {u.is_primary_owner
                              ? 'As the Primary Agency Owner, this user automatically has full Account Administrator access across every customer account.'
                              : 'As an Agency Co-Owner, this user automatically has full Account Administrator access across every customer account.'}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-purple-50 text-purple-800 dark:bg-purple-900/30 dark:text-purple-200">
                              Tabs: Facilities, Route Planning, Survey Mode, Settings
                            </span>
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-teal-50 text-teal-800 dark:bg-teal-900/30 dark:text-teal-200">
                              Modes: All Compliance &amp; Custom Modes
                            </span>
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-blue-50 text-blue-800 dark:bg-blue-900/30 dark:text-blue-200">
                              <MapPin className="w-3 h-3" />
                              States: All States
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {accounts
                              .filter((acc) => accountFilter === 'all' || acc.id === accountFilter)
                              .map((acc) => (
                                <button
                                  key={acc.id}
                                  type="button"
                                  onClick={() => void handleEnterAccount(acc.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/60 text-xs font-medium text-gray-800 dark:text-gray-200 hover:border-blue-400 hover:text-blue-600 dark:hover:text-blue-300 transition-colors"
                                  title={`Enter ${acc.display_name}`}
                                >
                                  <Building2 className="w-3 h-3" />
                                  <span>{acc.display_name}</span>
                                  <ExternalLink className="w-3 h-3 opacity-60" />
                                </button>
                              ))}
                          </div>
                        </div>

                        {u.is_co_owner && !u.is_primary_owner && (
                          <button
                            type="button"
                            onClick={() => setShowAgencySettings(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-gray-200 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 shrink-0 self-start lg:self-center"
                          >
                            <Layers className="w-3.5 h-3.5" />
                            <span>Manage Co-Owners</span>
                          </button>
                        )}
                      </div>
                    ) : visibleMemberships.length === 0 ? (
                      <div className="px-5 py-6 text-sm text-gray-500 dark:text-gray-400 flex items-center justify-between">
                        <span>No active account memberships.</span>
                        {accounts.length > 0 && (
                          <button
                            type="button"
                            onClick={() => openGrantAccountModal(u)}
                            className="text-blue-600 dark:text-blue-400 font-medium hover:underline"
                          >
                            Grant Account Access
                          </button>
                        )}
                      </div>
                    ) : (
                      visibleMemberships.map((m) => {
                        const acc = accountById.get(m.account_id);
                        const tabInfo = formatTabList(m.role, false, m.allowed_tabs);
                        const modeInfo = formatModeList(m.role, false, m.allowed_modes, acc);
                        const stateInfo = formatStateSummary(m.role, false, m.allowed_states);
                        const savingKey = `${u.user_id}:${m.account_id}`;
                        const isSavingInline = inlineSavingKey === savingKey;

                        return (
                          <div
                            key={m.account_id}
                            className="px-5 py-4 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4 hover:bg-gray-50/60 dark:hover:bg-gray-700/30 transition-colors"
                          >
                            {/* Account Name + Role Selector */}
                            <div className="flex flex-col sm:flex-row sm:items-center gap-3 xl:min-w-[300px]">
                              <button
                                type="button"
                                onClick={() => void handleEnterAccount(m.account_id)}
                                className="inline-flex items-center gap-2 text-left font-semibold text-gray-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 transition-colors group"
                                title={`Enter ${m.display_name}`}
                              >
                                <Building2 className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                                <span>{m.display_name}</span>
                                <ExternalLink className="w-3.5 h-3.5 opacity-0 group-hover:opacity-70 transition-opacity" />
                              </button>

                              <div className="flex items-center gap-2">
                                <select
                                  value={m.role}
                                  disabled={isSavingInline || u.user_id === user?.id}
                                  onChange={(e) =>
                                    void handleInlineRoleChange(
                                      u,
                                      m,
                                      e.target.value as 'account_admin' | 'user',
                                    )
                                  }
                                  aria-label={`Role for ${u.full_name || u.email} on ${m.display_name}`}
                                  className={`text-xs font-semibold rounded-lg border px-2.5 py-1.5 outline-none transition-colors disabled:opacity-60 ${
                                    m.role === 'account_admin'
                                      ? 'border-indigo-300 bg-indigo-50 text-indigo-800 dark:border-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-200'
                                      : 'border-gray-300 bg-white text-gray-800 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100'
                                  }`}
                                >
                                  <option value="user">Team Member</option>
                                  <option value="account_admin">Account Administrator</option>
                                </select>
                                {isSavingInline && (
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-600" />
                                )}
                              </div>
                            </div>

                            {/* Detailed Visible Tabs, Compliance Modes & States */}
                            <div className="flex-1 flex flex-wrap items-center gap-2">
                              {/* Tabs Badge */}
                              <div
                                className={`inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                                  tabInfo.isRestricted
                                    ? 'border-purple-200 bg-purple-50 text-purple-900 dark:border-purple-800 dark:bg-purple-900/30 dark:text-purple-200'
                                    : 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-700/50 dark:text-gray-200'
                                }`}
                              >
                                <span className="font-semibold opacity-75">Tabs:</span>
                                <span className="font-medium">
                                  {tabInfo.isRestricted
                                    ? tabInfo.labels.join(', ')
                                    : 'All (Facilities, Route Planning, Survey Mode, Settings)'}
                                </span>
                              </div>

                              {/* Modes Badge */}
                              <div
                                className={`inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                                  modeInfo.isRestricted
                                    ? 'border-teal-200 bg-teal-50 text-teal-900 dark:border-teal-800 dark:bg-teal-900/30 dark:text-teal-200'
                                    : 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-700/50 dark:text-gray-200'
                                }`}
                              >
                                <span className="font-semibold opacity-75">Modes:</span>
                                <span className="font-medium">
                                  {modeInfo.labels.join(', ')}
                                </span>
                              </div>

                              {/* States Badge */}
                              <div
                                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs ${
                                  stateInfo.isRestricted
                                    ? 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-200'
                                    : 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-700/50 dark:text-gray-200'
                                }`}
                              >
                                <MapPin className="w-3 h-3 shrink-0 opacity-75" />
                                <span className="font-semibold opacity-75">States:</span>
                                <span className="font-medium">{stateInfo.text}</span>
                              </div>

                              {m.role === 'account_admin' && (
                                <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-300">
                                  + Admin Settings Tabs
                                </span>
                              )}
                            </div>

                            {/* Membership Actions */}
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={() => openEditMembershipModal(u, m)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
                              >
                                <SlidersHorizontal className="w-3.5 h-3.5" />
                                <span>Configure Access</span>
                              </button>
                              {u.user_id !== user?.id && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRevokeTarget({
                                      userId: u.user_id,
                                      userLabel: u.full_name || u.email,
                                      accountId: m.account_id,
                                      accountLabel: m.display_name,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-800 text-red-600 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors"
                                  title={`Remove from ${m.display_name}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>Remove</span>
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </main>

      {/* Configure / Grant Account Access Modal */}
      {accessModalOpen && accessModalUser && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-lg w-full max-h-[calc(100vh-2rem)] overflow-y-auto">
            <div className="p-6 border-b border-gray-200 dark:border-gray-700 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
                  <SlidersHorizontal className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  <span>
                    {accessModalMode === 'grant'
                      ? 'Grant Account Access'
                      : 'Configure Account Access'}
                  </span>
                </h3>
                <p className="mt-1 text-sm font-medium text-gray-700 dark:text-gray-200">
                  {accessModalUser.full_name || accessModalUser.email}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {accessModalUser.email}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAccessModalOpen(false);
                  setAccessModalUser(null);
                  setAccessError('');
                }}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-5">
              {accessError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{accessError}</span>
                </div>
              )}

              {/* Account Selector */}
              <div>
                <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1.5">
                  Customer Account
                </label>
                {accessModalMode === 'grant' ? (
                  <select
                    value={accessAccountId}
                    onChange={(e) => handleChangeAccessModalAccount(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  >
                    {accounts
                      .filter(
                        (a) =>
                          !accessModalUser.memberships.some((m) => m.account_id === a.id),
                      )
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.display_name}
                        </option>
                      ))}
                  </select>
                ) : (
                  <div className="px-3.5 py-2.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>{activeModalAccount?.display_name || 'Account'}</span>
                  </div>
                )}
              </div>

              {/* Role Selector */}
              <div>
                <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1.5">
                  Role on this Account
                </label>
                <select
                  value={accessRole}
                  disabled={accessModalUser.user_id === user?.id && accessModalMode === 'edit'}
                  onChange={(e) => setAccessRole(e.target.value as 'account_admin' | 'user')}
                  className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:opacity-60"
                >
                  <option value="user">Team Member (customizable tabs, modes &amp; states)</option>
                  <option value="account_admin">
                    Account Administrator (full access to all tabs, modes, states &amp; settings)
                  </option>
                </select>
              </div>

              {accessRole === 'account_admin' ? (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-4 text-xs text-indigo-900 dark:border-indigo-800 dark:bg-indigo-900/20 dark:text-indigo-200 space-y-1">
                  <p className="font-semibold text-sm">Full Account Administrator Access</p>
                  <p>
                    Account Administrators automatically see all navigation tabs (
                    <strong>Facilities, Route Planning, Survey Mode, Settings</strong>), all
                    administration &amp; compliance settings tabs, every compliance mode, and all
                    states in this account.
                  </p>
                </div>
              ) : (
                <>
                  {/* Visible App Tabs */}
                  <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                        Visible Navigation Tabs
                      </label>
                      <button
                        type="button"
                        onClick={() => setAccessTabs([...ALL_APP_TAB_KEYS])}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          ALL_APP_TAB_KEYS.every((k) => accessTabs.includes(k))
                            ? 'bg-purple-600 text-white'
                            : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200'
                        }`}
                      >
                        All Tabs
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {APP_TAB_OPTIONS.map((tab) => {
                        const checked = accessTabs.includes(tab.key);
                        const isLast = checked && accessTabs.length === 1;
                        return (
                          <label
                            key={tab.key}
                            className={`flex items-start justify-between gap-2.5 rounded-lg border p-2.5 cursor-pointer transition-colors ${
                              checked
                                ? 'border-purple-300 bg-purple-50/40 dark:border-purple-700 dark:bg-purple-900/20'
                                : 'border-gray-200 bg-gray-50/60 opacity-75 dark:border-gray-700 dark:bg-gray-900/30'
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-gray-900 dark:text-white">
                                {tab.label}
                              </p>
                              <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-snug mt-0.5">
                                {tab.description}
                              </p>
                            </div>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isLast}
                              onChange={() =>
                                toggleItemInList(tab.key, accessTabs, setAccessTabs, true)
                              }
                              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500 disabled:opacity-50"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Allowed Compliance / Survey Modes */}
                  <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                        Allowed Compliance Modes
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setAccessModes(['ldar'])}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            accessModes.length === 1 && accessModes[0] === 'ldar'
                              ? 'bg-teal-600 text-white'
                              : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200'
                          }`}
                        >
                          LDAR Only
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setAccessModes(activeModalModes.map((m) => m.key))
                          }
                          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                            activeModalModes.every((m) => accessModes.includes(m.key))
                              ? 'bg-blue-600 text-white'
                              : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200'
                          }`}
                        >
                          All Modes
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2">
                      {activeModalModes.map((mode) => {
                        const checked = accessModes.includes(mode.key);
                        const isLast = checked && accessModes.length === 1;
                        return (
                          <label
                            key={mode.key}
                            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                              checked
                                ? 'border-teal-300 bg-teal-50/40 dark:border-teal-700 dark:bg-teal-900/20'
                                : 'border-gray-200 bg-gray-50/60 opacity-75 dark:border-gray-700 dark:bg-gray-900/30'
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-gray-900 dark:text-white">
                                {mode.label}
                              </p>
                              <p className="text-xs text-gray-500 dark:text-gray-400">
                                {mode.description}
                              </p>
                            </div>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isLast}
                              onChange={() =>
                                toggleItemInList(mode.key, accessModes, setAccessModes, true)
                              }
                              className="h-4 w-4 rounded border-gray-300 text-teal-600 focus:ring-teal-500 disabled:opacity-50"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Allowed States */}
                  <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
                    <div className="flex items-center justify-between gap-2 mb-2.5">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200 flex items-center gap-1.5">
                        <MapPin className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span>Allowed States</span>
                      </label>
                      <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
                        <button
                          type="button"
                          onClick={() => setAccessAllStates(true)}
                          className={`px-2.5 py-1 font-medium transition-colors ${
                            accessAllStates
                              ? 'bg-blue-600 text-white'
                              : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300'
                          }`}
                        >
                          All States
                        </button>
                        <button
                          type="button"
                          onClick={() => setAccessAllStates(false)}
                          className={`px-2.5 py-1 font-medium transition-colors ${
                            !accessAllStates
                              ? 'bg-blue-600 text-white'
                              : 'bg-white text-gray-600 hover:bg-gray-100 dark:bg-gray-800 dark:text-gray-300'
                          }`}
                        >
                          Specific States
                        </button>
                      </div>
                    </div>

                    {accessAllStates ? (
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        User can view facilities and compliance records across every state in this
                        account.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap gap-1.5">
                          {activeModalStates.map((code) => {
                            const selected = accessStates.includes(code);
                            return (
                              <button
                                key={code}
                                type="button"
                                onClick={() =>
                                  toggleItemInList(code, accessStates, setAccessStates, false)
                                }
                                className={`rounded-lg px-3 py-1.5 text-xs font-semibold border transition-colors ${
                                  selected
                                    ? 'border-blue-600 bg-blue-600 text-white'
                                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300'
                                }`}
                              >
                                {code}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={2}
                            value={accessCustomState}
                            onChange={(e) =>
                              setAccessCustomState(
                                e.target.value.toUpperCase().replace(/[^A-Z]/g, ''),
                              )
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addCustomStateCode(
                                  accessCustomState,
                                  accessStates,
                                  setAccessStates,
                                  () => setAccessCustomState(''),
                                );
                              }
                            }}
                            placeholder="Add state code (e.g. ND)"
                            className="px-3 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white flex-1 uppercase"
                          />
                          <button
                            type="button"
                            disabled={accessCustomState.length !== 2}
                            onClick={() =>
                              addCustomStateCode(
                                accessCustomState,
                                accessStates,
                                setAccessStates,
                                () => setAccessCustomState(''),
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-100 disabled:opacity-40"
                          >
                            <Plus className="w-3.5 h-3.5" /> Add
                          </button>
                        </div>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">
                          Database-enforced RLS: user will only see facilities, surveys, leaks,
                          inspections, and plans in the selected state(s).
                        </p>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="p-6 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-3">
              <button
                type="button"
                disabled={accessSaving}
                onClick={() => {
                  setAccessModalOpen(false);
                  setAccessModalUser(null);
                  setAccessError('');
                }}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={accessSaving}
                onClick={() => void handleSaveAccountAccess()}
                className="px-5 py-2 text-sm font-semibold bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors inline-flex items-center gap-2"
              >
                {accessSaving ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Saving...</span>
                  </>
                ) : accessModalMode === 'grant' ? (
                  'Grant Access'
                ) : (
                  'Save Access'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Invite User Modal */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-lg w-full max-h-[calc(100vh-2rem)] overflow-y-auto">
            <div className="p-6 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
              <h3 className="text-xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <UserPlus className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                <span>Invite User to Account</span>
              </h3>
              <button
                type="button"
                onClick={() => setShowInviteModal(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {inviteError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{inviteError}</span>
                </div>
              )}

              <div>
                <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1.5">
                  Email Address *
                </label>
                <input
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="colleague@company.com"
                  className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1.5">
                    Customer Account *
                  </label>
                  <select
                    value={inviteAccountId}
                    onChange={(e) => handleChangeInviteAccount(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  >
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.display_name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1.5">
                    Role *
                  </label>
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as 'account_admin' | 'user')}
                    className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  >
                    <option value="user">Team Member</option>
                    <option value="account_admin">Account Administrator</option>
                  </select>
                </div>
              </div>

              {inviteRole === 'account_admin' ? (
                <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-800 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
                  Account Administrators automatically have access to <strong>all tabs</strong>,{' '}
                  <strong>all compliance modes</strong>, and <strong>all states</strong> on this
                  account.
                </div>
              ) : (
                <div className="space-y-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/70 dark:bg-gray-900/40 p-4">
                  {/* Invite Tabs */}
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                        Visible Navigation Tabs
                      </label>
                      <button
                        type="button"
                        onClick={() => setInviteTabs([...ALL_APP_TAB_KEYS])}
                        className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors ${
                          ALL_APP_TAB_KEYS.every((k) => inviteTabs.includes(k))
                            ? 'bg-purple-600 text-white'
                            : 'bg-white text-gray-600 border border-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600'
                        }`}
                      >
                        All Tabs
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {APP_TAB_OPTIONS.map((tab) => {
                        const checked = inviteTabs.includes(tab.key);
                        const isLast = checked && inviteTabs.length === 1;
                        return (
                          <label
                            key={tab.key}
                            className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 cursor-pointer transition-colors ${
                              checked
                                ? 'border-purple-300 bg-white dark:border-purple-700 dark:bg-gray-800'
                                : 'border-gray-200 bg-gray-50/60 opacity-75 dark:border-gray-700 dark:bg-gray-800/40'
                            }`}
                          >
                            <span className="text-xs font-medium text-gray-900 dark:text-white">
                              {tab.label}
                            </span>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isLast}
                              onChange={() =>
                                toggleItemInList(tab.key, inviteTabs, setInviteTabs, true)
                              }
                              className="h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500 disabled:opacity-50"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Invite Modes */}
                  <div className="border-t border-gray-200 dark:border-gray-700 pt-3">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                        Allowed Compliance Modes
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setInviteModes(['ldar'])}
                          className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors ${
                            inviteModes.length === 1 && inviteModes[0] === 'ldar'
                              ? 'bg-teal-600 text-white'
                              : 'bg-white text-gray-600 border border-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600'
                          }`}
                        >
                          LDAR Only
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setInviteModes(activeInviteModes.map((m) => m.key))
                          }
                          className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors ${
                            activeInviteModes.every((m) => inviteModes.includes(m.key))
                              ? 'bg-blue-600 text-white'
                              : 'bg-white text-gray-600 border border-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600'
                          }`}
                        >
                          All Modes
                        </button>
                      </div>
                    </div>
                    <div className="space-y-2">
                      {activeInviteModes.map((mode) => {
                        const checked = inviteModes.includes(mode.key);
                        const isLast = checked && inviteModes.length === 1;
                        return (
                          <label
                            key={mode.key}
                            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 cursor-pointer transition-colors ${
                              checked
                                ? 'border-teal-300 bg-white dark:border-teal-700 dark:bg-gray-800'
                                : 'border-gray-200 bg-gray-50/60 opacity-75 dark:border-gray-700 dark:bg-gray-800/40'
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-gray-900 dark:text-white">
                                {mode.label}
                              </p>
                              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                                {mode.description}
                              </p>
                            </div>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isLast}
                              onChange={() =>
                                toggleItemInList(mode.key, inviteModes, setInviteModes, true)
                              }
                              className="h-4 w-4 rounded border-gray-300 text-teal-600 focus:ring-teal-500 disabled:opacity-50"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Invite States */}
                  <div className="border-t border-gray-200 dark:border-gray-700 pt-3">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <label className="text-sm font-semibold text-gray-800 dark:text-gray-200 flex items-center gap-1.5">
                        <MapPin className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span>Allowed States</span>
                      </label>
                      <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
                        <button
                          type="button"
                          onClick={() => setInviteAllStates(true)}
                          className={`px-2.5 py-1 font-medium transition-colors ${
                            inviteAllStates
                              ? 'bg-blue-600 text-white'
                              : 'bg-white text-gray-600 dark:bg-gray-800 dark:text-gray-300'
                          }`}
                        >
                          All States
                        </button>
                        <button
                          type="button"
                          onClick={() => setInviteAllStates(false)}
                          className={`px-2.5 py-1 font-medium transition-colors ${
                            !inviteAllStates
                              ? 'bg-blue-600 text-white'
                              : 'bg-white text-gray-600 dark:bg-gray-800 dark:text-gray-300'
                          }`}
                        >
                          Specific States
                        </button>
                      </div>
                    </div>

                    {!inviteAllStates && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap gap-1.5">
                          {activeInviteStates.map((code) => {
                            const selected = inviteStates.includes(code);
                            return (
                              <button
                                key={code}
                                type="button"
                                onClick={() =>
                                  toggleItemInList(code, inviteStates, setInviteStates, false)
                                }
                                className={`rounded-lg px-2.5 py-1 text-xs font-semibold border transition-colors ${
                                  selected
                                    ? 'border-blue-600 bg-blue-600 text-white'
                                    : 'border-gray-300 bg-white text-gray-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300'
                                }`}
                              >
                                {code}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={2}
                            value={inviteCustomState}
                            onChange={(e) =>
                              setInviteCustomState(
                                e.target.value.toUpperCase().replace(/[^A-Z]/g, ''),
                              )
                            }
                            placeholder="Add state (e.g. ND)"
                            className="px-3 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white flex-1 uppercase"
                          />
                          <button
                            type="button"
                            disabled={inviteCustomState.length !== 2}
                            onClick={() =>
                              addCustomStateCode(
                                inviteCustomState,
                                inviteStates,
                                setInviteStates,
                                () => setInviteCustomState(''),
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 disabled:opacity-40"
                          >
                            <Plus className="w-3.5 h-3.5" /> Add
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="p-6 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-3">
              <button
                type="button"
                disabled={inviting}
                onClick={() => setShowInviteModal(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={inviting || !inviteEmail.trim() || !inviteAccountId}
                onClick={() => void handleSendInvitation()}
                className="px-5 py-2 text-sm font-semibold bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors inline-flex items-center gap-2"
              >
                {inviting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Sending...</span>
                  </>
                ) : (
                  <>
                    <UserPlus className="w-4 h-4" />
                    <span>Send Invitation</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Created Invitation Link Summary Modal */}
      {createdInviteResult && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center gap-3">
              <CheckCircle className="w-6 h-6 text-green-600" />
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                Invitation Created
              </h3>
            </div>
            <p className="text-sm text-gray-700 dark:text-gray-200">
              Invited <strong>{createdInviteResult.email}</strong> to{' '}
              <strong>{createdInviteResult.accountLabel}</strong>.
            </p>
            <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-900/20 p-3 space-y-2">
              <p className="text-xs font-medium text-blue-800 dark:text-blue-200">
                Direct invitation link (expires in 7 days):
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={createdInviteResult.link}
                  className="flex-1 px-3 py-1.5 text-xs font-mono rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(createdInviteResult.link);
                    showToastSuccess('Invitation link copied to clipboard');
                  }}
                  className="px-3 py-1.5 text-xs font-semibold bg-blue-600 text-white rounded hover:bg-blue-700 inline-flex items-center gap-1.5"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy</span>
                </button>
              </div>
            </div>
            <p className="text-xs text-gray-600 dark:text-gray-400">
              {createdInviteResult.emailDelivered
                ? 'An invitation email was delivered automatically.'
                : 'The email notification could not be confirmed — share the link above directly.'}
            </p>
            <button
              type="button"
              onClick={() => setCreatedInviteResult(null)}
              className="w-full py-2.5 text-sm font-semibold bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Confirm Remove User from Account Modal */}
      {revokeTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">
              Remove Account Access
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Remove <strong>{revokeTarget.userLabel}</strong> from{' '}
              <strong>{revokeTarget.accountLabel}</strong>? They will immediately lose access to
              that account.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={revokingMembership}
                onClick={() => setRevokeTarget(null)}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={revokingMembership}
                onClick={() => void confirmRevokeMembership()}
                className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                {revokingMembership ? 'Removing...' : 'Remove Access'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Revoke / Delete Invitation Modal */}
      {inviteActionTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">
              {inviteActionTarget.kind === 'revoke'
                ? 'Revoke Invitation'
                : 'Delete Invitation Record'}
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {inviteActionTarget.kind === 'revoke'
                ? `Revoke the pending invitation for ${inviteActionTarget.email}? Their invitation link will stop working immediately.`
                : `Permanently delete the invitation history entry for ${inviteActionTarget.email}?`}
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={processingInviteAction}
                onClick={() => setInviteActionTarget(null)}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={processingInviteAction}
                onClick={() => void confirmInviteAction()}
                className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                {processingInviteAction
                  ? 'Working...'
                  : inviteActionTarget.kind === 'revoke'
                    ? 'Revoke Invitation'
                    : 'Delete Record'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showAgencySettings && agency && (
        <AgencySettings
          agency={agency}
          onClose={() => setShowAgencySettings(false)}
          onUpdate={() => void loadOverview(false)}
        />
      )}
    </div>
  );
}
