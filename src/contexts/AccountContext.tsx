import { createContext, useContext, useEffect, useState, ReactNode, useMemo, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from './AuthContext';
import { setAccountTimeZone } from '../utils/dateUtils';

interface Account {
  id: string;
  accountName: string;
  agencyId: string;
  agency_id?: string;
  status: string;
  createdAt: string;
  // Raw DB columns. The accounts table is hydrated via `select('*')` so
  // these snake_case fields exist at runtime; declaring them lets us
  // pick `company_name` over the (often-legacy) `account_name` when
  // rendering the brand label.
  account_name?: string | null;
  company_name?: string | null;
  /** IANA zone from Account Branding settings. Drives how visit dates and
   *  times are stamped and displayed — see setAccountTimeZone. */
  timezone?: string | null;
  /** Per-account AI Account Manager access toggles (defaults: admins=true, users=false). */
  ai_enabled_for_admins?: boolean | null;
  ai_enabled_for_users?: boolean | null;
}

/**
 * Pick the best human-readable label for an account. Prefer the brand-
 * facing `company_name` (e.g. "Camino", "Validus") and fall back to the
 * raw `account_name` (which for some legacy rows is literally
 * "Default Account") and finally a generic "Account" so we never render
 * an empty string. Exported so the header + account switcher in App.tsx
 * stay in sync with anywhere else that needs a display label.
 */
export function getAccountDisplayName(
  acc: Partial<Account> | null | undefined,
): string {
  if (!acc) return 'Account';
  const company = acc.company_name?.trim();
  if (company) return company;
  const name = acc.account_name?.trim() || acc.accountName?.trim();
  if (name) return name;
  return 'Account';
}

type AccountRole = 'account_admin' | 'user';

export const APP_TAB_OPTIONS = [
  {
    key: 'facilities',
    label: 'Facilities',
    shortLabel: 'Facilities',
    description: 'Facilities table, compliance statuses & records',
  },
  {
    key: 'route-planning',
    label: 'Route Planning',
    shortLabel: 'Route Planning',
    description: 'Interactive map, route optimizer & saved routes',
  },
  {
    key: 'survey',
    label: 'Survey Mode',
    shortLabel: 'Survey Mode',
    description: 'Turn-by-turn field survey workflow',
  },
  {
    key: 'settings',
    label: 'Settings',
    shortLabel: 'Settings',
    description: 'Personal preferences, signature & notifications',
  },
] as const;

export type AppTabKey = typeof APP_TAB_OPTIONS[number]['key'];
export const ALL_APP_TAB_KEYS: AppTabKey[] = APP_TAB_OPTIONS.map((t) => t.key);

interface AccountMembership {
  account_id: string;
  role: AccountRole;
  joined_at: string;
  allowed_states?: string[] | null;
  allowed_modes?: string[] | null;
  allowed_tabs?: string[] | null;
}

interface AccountContextType {
  currentAccount: Account | null;
  accounts: Account[];
  accountRole: AccountRole | null;
  isAgencyAdmin: boolean;
  /** NULL = all states (always null for agency admins and account_admins). */
  allowedStates: string[] | null;
  /** NULL = all modes (always null for agency admins and account_admins). */
  allowedModes: string[] | null;
  /** NULL = all navigation tabs (always null for agency admins and account_admins). */
  allowedTabs: string[] | null;
  /** Returns true if the current user can access the given mode key ('ldar', 'spcc_plan', 'spcc_inspection', or custom survey_type ID). */
  canAccessMode: (modeKey: string) => boolean;
  /** Returns true if the current user can access the given top-level navigation tab ('facilities', 'route-planning', 'survey', 'settings'). */
  canAccessTab: (tabKey: string) => boolean;
  loading: boolean;
  selectAccount: (accountId: string) => Promise<boolean>;
  refreshAccounts: () => Promise<void>;
}

const AccountContext = createContext<AccountContextType | undefined>(undefined);

const ACCOUNT_CACHE_VERSION = 1;
const ACCOUNT_CACHE_PREFIX = 'survey-route:account-state:v1:';

interface CachedAccountState {
  version: typeof ACCOUNT_CACHE_VERSION;
  userId: string;
  accounts: Account[];
  selectedAccountId: string | null;
  rolesByAccountId: Record<string, AccountRole | null>;
  agencyAdminByAccountId: Record<string, boolean>;
  allowedStatesByAccountId?: Record<string, string[] | null>;
  allowedModesByAccountId?: Record<string, string[] | null>;
  allowedTabsByAccountId?: Record<string, string[] | null>;
  cachedAt: number;
}

interface AccountUserIdentity {
  id: string;
  email: string;
  isAgencyOwner: boolean;
}

function accountCacheKey(userId: string) {
  return `${ACCOUNT_CACHE_PREFIX}${encodeURIComponent(userId)}`;
}

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCachedAccount(value: unknown): value is Account {
  return isRecord(value) && typeof value.id === 'string';
}

function normalizeStringArrayOrNull(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const cleaned = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return cleaned.length > 0 ? cleaned : null;
}

function readCachedAccountState(userId: string): CachedAccountState | null {
  try {
    const raw = localStorage.getItem(accountCacheKey(userId));
    if (!raw) return null;

    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed)
      || parsed.version !== ACCOUNT_CACHE_VERSION
      || parsed.userId !== userId
      || !Array.isArray(parsed.accounts)
      || !parsed.accounts.every(isCachedAccount)
    ) {
      return null;
    }

    const accounts = parsed.accounts;
    const accountIds = new Set(accounts.map((account) => account.id));
    const rolesByAccountId: Record<string, AccountRole | null> = {};
    const agencyAdminByAccountId: Record<string, boolean> = {};
    const allowedStatesByAccountId: Record<string, string[] | null> = {};
    const allowedModesByAccountId: Record<string, string[] | null> = {};
    const allowedTabsByAccountId: Record<string, string[] | null> = {};

    if (isRecord(parsed.rolesByAccountId)) {
      for (const [accountId, role] of Object.entries(parsed.rolesByAccountId)) {
        if (accountIds.has(accountId) && (role === 'account_admin' || role === 'user' || role === null)) {
          rolesByAccountId[accountId] = role;
        }
      }
    }

    if (isRecord(parsed.agencyAdminByAccountId)) {
      for (const [accountId, isAdmin] of Object.entries(parsed.agencyAdminByAccountId)) {
        if (accountIds.has(accountId) && typeof isAdmin === 'boolean') {
          agencyAdminByAccountId[accountId] = isAdmin;
        }
      }
    }

    if (isRecord(parsed.allowedStatesByAccountId)) {
      for (const [accountId, states] of Object.entries(parsed.allowedStatesByAccountId)) {
        if (accountIds.has(accountId)) {
          allowedStatesByAccountId[accountId] = normalizeStringArrayOrNull(states);
        }
      }
    }

    if (isRecord(parsed.allowedModesByAccountId)) {
      for (const [accountId, modes] of Object.entries(parsed.allowedModesByAccountId)) {
        if (accountIds.has(accountId)) {
          allowedModesByAccountId[accountId] = normalizeStringArrayOrNull(modes);
        }
      }
    }

    if (isRecord(parsed.allowedTabsByAccountId)) {
      for (const [accountId, tabs] of Object.entries(parsed.allowedTabsByAccountId)) {
        if (accountIds.has(accountId)) {
          allowedTabsByAccountId[accountId] = normalizeStringArrayOrNull(tabs);
        }
      }
    }

    const selectedAccountId = typeof parsed.selectedAccountId === 'string'
      && accountIds.has(parsed.selectedAccountId)
      ? parsed.selectedAccountId
      : accounts[0]?.id || null;

    return {
      version: ACCOUNT_CACHE_VERSION,
      userId,
      accounts,
      selectedAccountId,
      rolesByAccountId,
      agencyAdminByAccountId,
      allowedStatesByAccountId,
      allowedModesByAccountId,
      allowedTabsByAccountId,
      cachedAt: typeof parsed.cachedAt === 'number' ? parsed.cachedAt : 0,
    };
  } catch (error) {
    console.warn('[AccountContext] Could not read cached account state:', error);
    return null;
  }
}

function writeCachedAccountState(cached: CachedAccountState) {
  try {
    localStorage.setItem(accountCacheKey(cached.userId), JSON.stringify(cached));
  } catch (error) {
    console.warn('[AccountContext] Could not cache account state:', error);
  }
}

function readCurrentAccountId() {
  try {
    return localStorage.getItem('currentAccountId');
  } catch {
    return null;
  }
}

function writeCurrentAccountId(accountId: string | null) {
  try {
    if (accountId) {
      localStorage.setItem('currentAccountId', accountId);
    } else {
      localStorage.removeItem('currentAccountId');
    }
  } catch (error) {
    console.warn('[AccountContext] Could not save selected account:', error);
  }
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [currentAccount, setCurrentAccount] = useState<Account | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountRole, setAccountRole] = useState<AccountRole | null>(null);
  const [isAgencyAdmin, setIsAgencyAdmin] = useState(false);
  const [rawAllowedStates, setRawAllowedStates] = useState<string[] | null>(null);
  const [rawAllowedModes, setRawAllowedModes] = useState<string[] | null>(null);
  const [rawAllowedTabs, setRawAllowedTabs] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [accountStateUserId, setAccountStateUserId] = useState<string | null>(null);

  const activeUserIdRef = useRef<string | null>(null);
  const accountsRef = useRef<Account[]>([]);
  const selectedAccountIdRef = useRef<string | null>(null);
  const rolesByAccountIdRef = useRef<Record<string, AccountRole | null>>({});
  const agencyAdminByAccountIdRef = useRef<Record<string, boolean>>({});
  const allowedStatesByAccountIdRef = useRef<Record<string, string[] | null>>({});
  const allowedModesByAccountIdRef = useRef<Record<string, string[] | null>>({});
  const allowedTabsByAccountIdRef = useRef<Record<string, string[] | null>>({});
  const accountCacheRef = useRef<CachedAccountState | null>(null);
  const selectionRevisionRef = useRef(0);

  const userId = user?.id || null;
  const userEmail = user?.email || '';
  const userIsAgencyOwner = user?.isAgencyOwner === true;

  // Publish only the active user's account timezone to the date helpers. The
  // user-ID check also prevents a previous user's account context from being
  // observable during the render before the account hydration effect runs.
  useEffect(() => {
    setAccountTimeZone(
      userId && accountStateUserId === userId
        ? currentAccount?.timezone
        : undefined,
    );
  }, [accountStateUserId, currentAccount?.id, currentAccount?.timezone, userId]);

  useEffect(() => {
    if (!userId) {
      activeUserIdRef.current = null;
      accountsRef.current = [];
      selectedAccountIdRef.current = null;
      rolesByAccountIdRef.current = {};
      agencyAdminByAccountIdRef.current = {};
      allowedStatesByAccountIdRef.current = {};
      allowedModesByAccountIdRef.current = {};
      allowedTabsByAccountIdRef.current = {};
      accountCacheRef.current = null;
      selectionRevisionRef.current += 1;
      setAccountStateUserId(null);
      setCurrentAccount(null);
      setAccounts([]);
      setAccountRole(null);
      setIsAgencyAdmin(false);
      setRawAllowedStates(null);
      setRawAllowedModes(null);
      setRawAllowedTabs(null);
      setLoading(false);
      return;
    }

    const targetUser: AccountUserIdentity = {
      id: userId,
      email: userEmail,
      isAgencyOwner: userIsAgencyOwner,
    };
    activeUserIdRef.current = userId;
    setAccountStateUserId(userId);
    selectionRevisionRef.current += 1;

    const hydratedFromCache = hydrateCachedAccounts(userId);
    if (!hydratedFromCache) {
      accountsRef.current = [];
      selectedAccountIdRef.current = null;
      rolesByAccountIdRef.current = {};
      agencyAdminByAccountIdRef.current = {};
      allowedStatesByAccountIdRef.current = {};
      allowedModesByAccountIdRef.current = {};
      allowedTabsByAccountIdRef.current = {};
      accountCacheRef.current = null;
      setCurrentAccount(null);
      setAccounts([]);
      setAccountRole(null);
      setIsAgencyAdmin(false);
      setRawAllowedStates(null);
      setRawAllowedModes(null);
      setRawAllowedTabs(null);
      setLoading(!isOffline());
    }

    if (!isOffline()) void loadAccounts(targetUser, !hydratedFromCache);

    const handleOnline = () => {
      if (activeUserIdRef.current === userId) {
        void loadAccounts(targetUser, false);
      }
    };
    window.addEventListener('online', handleOnline);

    return () => window.removeEventListener('online', handleOnline);
  }, [userEmail, userId, userIsAgencyOwner]);

  function hydrateCachedAccounts(targetUserId: string) {
    const cached = readCachedAccountState(targetUserId);
    if (!cached) return false;

    const selectedAccount = cached.selectedAccountId
      ? cached.accounts.find((account) => account.id === cached.selectedAccountId) || null
      : null;

    accountCacheRef.current = cached;
    accountsRef.current = cached.accounts;
    selectedAccountIdRef.current = selectedAccount?.id || null;
    rolesByAccountIdRef.current = { ...cached.rolesByAccountId };
    agencyAdminByAccountIdRef.current = { ...cached.agencyAdminByAccountId };
    allowedStatesByAccountIdRef.current = { ...(cached.allowedStatesByAccountId || {}) };
    allowedModesByAccountIdRef.current = { ...(cached.allowedModesByAccountId || {}) };
    allowedTabsByAccountIdRef.current = { ...(cached.allowedTabsByAccountId || {}) };

    setAccounts(cached.accounts);
    setCurrentAccount(selectedAccount);
    setAccountRole(
      selectedAccount
        ? cached.rolesByAccountId[selectedAccount.id] ?? null
        : null,
    );
    setIsAgencyAdmin(
      selectedAccount
        ? cached.agencyAdminByAccountId[selectedAccount.id] ?? false
        : false,
    );
    setRawAllowedStates(
      selectedAccount
        ? (cached.allowedStatesByAccountId?.[selectedAccount.id] ?? null)
        : null,
    );
    setRawAllowedModes(
      selectedAccount
        ? (cached.allowedModesByAccountId?.[selectedAccount.id] ?? null)
        : null,
    );
    setRawAllowedTabs(
      selectedAccount
        ? (cached.allowedTabsByAccountId?.[selectedAccount.id] ?? null)
        : null,
    );
    setLoading(false);
    writeCurrentAccountId(selectedAccount?.id || null);
    return true;
  }

  function persistCurrentAccountCache(targetUserId: string) {
    if (activeUserIdRef.current !== targetUserId) return;

    const validAccountIds = new Set(accountsRef.current.map((account) => account.id));
    const rolesByAccountId: Record<string, AccountRole | null> = {};
    const agencyAdminByAccountId: Record<string, boolean> = {};
    const allowedStatesByAccountId: Record<string, string[] | null> = {};
    const allowedModesByAccountId: Record<string, string[] | null> = {};
    const allowedTabsByAccountId: Record<string, string[] | null> = {};

    for (const [accountId, role] of Object.entries(rolesByAccountIdRef.current)) {
      if (validAccountIds.has(accountId)) rolesByAccountId[accountId] = role;
    }
    for (const [accountId, admin] of Object.entries(agencyAdminByAccountIdRef.current)) {
      if (validAccountIds.has(accountId)) agencyAdminByAccountId[accountId] = admin;
    }
    for (const [accountId, states] of Object.entries(allowedStatesByAccountIdRef.current)) {
      if (validAccountIds.has(accountId)) allowedStatesByAccountId[accountId] = states;
    }
    for (const [accountId, modes] of Object.entries(allowedModesByAccountIdRef.current)) {
      if (validAccountIds.has(accountId)) allowedModesByAccountId[accountId] = modes;
    }
    for (const [accountId, tabs] of Object.entries(allowedTabsByAccountIdRef.current)) {
      if (validAccountIds.has(accountId)) allowedTabsByAccountId[accountId] = tabs;
    }

    const selectedAccountId = selectedAccountIdRef.current
      && validAccountIds.has(selectedAccountIdRef.current)
      ? selectedAccountIdRef.current
      : accountsRef.current[0]?.id || null;

    const cached: CachedAccountState = {
      version: ACCOUNT_CACHE_VERSION,
      userId: targetUserId,
      accounts: accountsRef.current,
      selectedAccountId,
      rolesByAccountId,
      agencyAdminByAccountId,
      allowedStatesByAccountId,
      allowedModesByAccountId,
      allowedTabsByAccountId,
      cachedAt: Date.now(),
    };
    accountCacheRef.current = cached;
    writeCachedAccountState(cached);
  }

  async function loadAccounts(targetUser: AccountUserIdentity, showLoading = true) {
    if (activeUserIdRef.current !== targetUser.id) return;
    if (isOffline()) {
      setLoading(false);
      return;
    }

    try {
      console.log('[AccountContext] Loading accounts for user:', targetUser.id);
      if (showLoading) setLoading(true);
      const selectionRevisionAtStart = selectionRevisionRef.current;

      let accountsData: Account[] = [];
      const primaryOwnerAccountIds = new Set<string>();

      // Memberships are the source of truth for regular users and co-owners.
      // A co-owner may have isAgencyOwner=true, but still receives explicit
      // account_users rows and must not fall into the primary-owner shortcut.
      const { data: memberships, error: membershipsError } = await supabase
        .from('account_users')
        .select('account_id, role, joined_at, allowed_states, allowed_modes, allowed_tabs')
        .eq('user_id', targetUser.id);

      if (membershipsError) throw membershipsError;
      if (activeUserIdRef.current !== targetUser.id) return;

      const membershipRows = (memberships || []) as AccountMembership[];

      if (membershipRows.length) {
        const accountIds = membershipRows.map((membership) => membership.account_id);
        const { data, error: accountsError } = await supabase
          .from('accounts')
          .select('*')
          .in('id', accountIds);

        if (accountsError) throw accountsError;
        accountsData = (data || []) as Account[];
      }

      // The primary owner legitimately has agency-wide access even if legacy
      // accounts do not contain a matching account_users row.
      if (targetUser.isAgencyOwner && targetUser.email) {
        const { data: agency, error: agencyError } = await supabase
          .from('agencies')
          .select('id, owner_email')
          .ilike('owner_email', targetUser.email.trim())
          .maybeSingle();

        if (agencyError) throw agencyError;

        if (agency && agency.owner_email?.toLowerCase() === targetUser.email.trim().toLowerCase()) {
          const { data: ownerAccounts, error: ownerAccountsError } = await supabase
            .from('accounts')
            .select('*')
            .eq('agency_id', agency.id);

          if (ownerAccountsError) throw ownerAccountsError;
          for (const account of ownerAccounts || []) {
            primaryOwnerAccountIds.add(account.id);
          }

          accountsData = Array.from<Account>(
            new Map([...accountsData, ...(ownerAccounts || [])].map((account) => [account.id, account])).values(),
          );
        }
      }

      if (activeUserIdRef.current !== targetUser.id) return;

      if (accountsData.length === 0) {
        console.log('[AccountContext] No accounts found for user');
        accountsRef.current = [];
        selectedAccountIdRef.current = null;
        rolesByAccountIdRef.current = {};
        agencyAdminByAccountIdRef.current = {};
        allowedStatesByAccountIdRef.current = {};
        allowedModesByAccountIdRef.current = {};
        allowedTabsByAccountIdRef.current = {};
        setAccountStateUserId(targetUser.id);
        setAccounts([]);
        setCurrentAccount(null);
        setAccountRole(null);
        setIsAgencyAdmin(false);
        setRawAllowedStates(null);
        setRawAllowedModes(null);
        setRawAllowedTabs(null);
        writeCurrentAccountId(null);
        persistCurrentAccountCache(targetUser.id);
        return;
      }

      const validAccountIds = new Set(accountsData.map((account) => account.id));
      const rolesByAccountId: Record<string, AccountRole | null> = {};
      const allowedStatesByAccountId: Record<string, string[] | null> = {};
      const allowedModesByAccountId: Record<string, string[] | null> = {};
      const allowedTabsByAccountId: Record<string, string[] | null> = {};
      for (const membership of membershipRows) {
        if (
          validAccountIds.has(membership.account_id)
          && (membership.role === 'account_admin' || membership.role === 'user')
        ) {
          rolesByAccountId[membership.account_id] = membership.role;
          allowedStatesByAccountId[membership.account_id] =
            membership.role === 'account_admin'
              ? null
              : normalizeStringArrayOrNull(membership.allowed_states);
          allowedModesByAccountId[membership.account_id] =
            membership.role === 'account_admin'
              ? null
              : normalizeStringArrayOrNull(membership.allowed_modes);
          allowedTabsByAccountId[membership.account_id] =
            membership.role === 'account_admin'
              ? null
              : normalizeStringArrayOrNull(membership.allowed_tabs);
        }
      }
      for (const accountId of primaryOwnerAccountIds) {
        if (!(accountId in rolesByAccountId)) rolesByAccountId[accountId] = 'account_admin';
        allowedStatesByAccountId[accountId] = null;
        allowedModesByAccountId[accountId] = null;
        allowedTabsByAccountId[accountId] = null;
      }

      const agencyAdminByAccountId: Record<string, boolean> = {};
      const previousAgencyAdminValues = accountCacheRef.current?.userId === targetUser.id
        ? accountCacheRef.current.agencyAdminByAccountId
        : agencyAdminByAccountIdRef.current;
      for (const account of accountsData) {
        const previousValue = previousAgencyAdminValues[account.id];
        if (typeof previousValue === 'boolean') {
          agencyAdminByAccountId[account.id] = previousValue;
        }
      }

      let selectedAccount = accountsData[0] || null;
      const savedAccountId = readCurrentAccountId();
      const cachedSelectedAccountId = accountCacheRef.current?.userId === targetUser.id
        ? accountCacheRef.current.selectedAccountId
        : null;
      for (const candidateId of [savedAccountId, cachedSelectedAccountId]) {
        if (!candidateId) continue;
        const found = accountsData.find((account) => account.id === candidateId);
        if (found) {
          selectedAccount = found;
          break;
        }
      }

      console.log('[AccountContext] Setting current account:', selectedAccount?.id);

      if (selectedAccount) {
        const { data: agencyAdmin, error: agencyAdminError } = await supabase.rpc('is_agency_admin_for_account', {
          target_account_id: selectedAccount.id,
        });

        if (agencyAdminError) {
          console.error('[AccountContext] Error checking agency admin access:', agencyAdminError);
        } else {
          agencyAdminByAccountId[selectedAccount.id] = agencyAdmin === true;
        }
      }

      if (activeUserIdRef.current !== targetUser.id) return;

      // If the user selected a different account while this refresh was in
      // flight, keep that selection and merge any cached authorization result
      // for it rather than snapping back to the earlier account.
      if (selectionRevisionRef.current !== selectionRevisionAtStart) {
        const activelySelectedAccount = accountsData.find(
          (account) => account.id === selectedAccountIdRef.current,
        );
        if (activelySelectedAccount) selectedAccount = activelySelectedAccount;
        for (const account of accountsData) {
          const currentValue = agencyAdminByAccountIdRef.current[account.id];
          if (typeof currentValue === 'boolean') {
            agencyAdminByAccountId[account.id] = currentValue;
          }
        }
      }

      accountsRef.current = accountsData;
      selectedAccountIdRef.current = selectedAccount?.id || null;
      rolesByAccountIdRef.current = rolesByAccountId;
      agencyAdminByAccountIdRef.current = agencyAdminByAccountId;
      allowedStatesByAccountIdRef.current = allowedStatesByAccountId;
      allowedModesByAccountIdRef.current = allowedModesByAccountId;
      allowedTabsByAccountIdRef.current = allowedTabsByAccountId;
      setAccountStateUserId(targetUser.id);
      setAccounts(accountsData);
      setCurrentAccount(selectedAccount);
      setAccountRole(
        selectedAccount
          ? rolesByAccountId[selectedAccount.id] ?? null
          : null,
      );
      setIsAgencyAdmin(
        selectedAccount
          ? agencyAdminByAccountId[selectedAccount.id] ?? false
          : false,
      );
      setRawAllowedStates(
        selectedAccount
          ? allowedStatesByAccountId[selectedAccount.id] ?? null
          : null,
      );
      setRawAllowedModes(
        selectedAccount
          ? allowedModesByAccountId[selectedAccount.id] ?? null
          : null,
      );
      setRawAllowedTabs(
        selectedAccount
          ? allowedTabsByAccountId[selectedAccount.id] ?? null
          : null,
      );
      writeCurrentAccountId(selectedAccount?.id || null);
      persistCurrentAccountCache(targetUser.id);
      console.log('[AccountContext] Finished loading accounts');
    } catch (error) {
      console.error('[AccountContext] Error loading accounts:', error);
      // Preserve the last user-matched cache when a refresh fails. A later
      // online event or explicit refresh will revalidate it.
    } finally {
      if (activeUserIdRef.current === targetUser.id) {
        console.log('[AccountContext] Setting loading to false');
        setLoading(false);
      }
    }
  }

  async function selectAccount(accountId: string) {
    if (!userId || accountStateUserId !== userId) return false;

    const account = accountsRef.current.find((candidate) => candidate.id === accountId);

    if (!account) return false;

    // Apply only authorization metadata cached for the destination account.
    // This avoids flashing authority inherited from the previous account and
    // also makes account switching functional with no connection.
    selectionRevisionRef.current += 1;
    selectedAccountIdRef.current = accountId;
    const cachedRole = rolesByAccountIdRef.current[accountId] ?? null;
    const cachedAgencyAdmin = agencyAdminByAccountIdRef.current[accountId] ?? false;
    const cachedAllowedStates = allowedStatesByAccountIdRef.current[accountId] ?? null;
    const cachedAllowedModes = allowedModesByAccountIdRef.current[accountId] ?? null;
    const cachedAllowedTabs = allowedTabsByAccountIdRef.current[accountId] ?? null;
    setCurrentAccount(account);
    setAccountRole(cachedRole);
    setIsAgencyAdmin(cachedAgencyAdmin);
    setRawAllowedStates(cachedAllowedStates);
    setRawAllowedModes(cachedAllowedModes);
    setRawAllowedTabs(cachedAllowedTabs);
    writeCurrentAccountId(accountId);
    persistCurrentAccountCache(userId);

    if (isOffline()) return true;

    const { data: membership, error: membershipError } = await supabase
      .from('account_users')
      .select('role, allowed_states, allowed_modes, allowed_tabs')
      .eq('account_id', accountId)
      .eq('user_id', userId)
      .maybeSingle();

    let roleWasRevalidated = false;
    let revalidatedRole = cachedRole;
    let revalidatedAllowedStates: string[] | null = cachedAllowedStates;
    let revalidatedAllowedModes: string[] | null = cachedAllowedModes;
    let revalidatedAllowedTabs: string[] | null = cachedAllowedTabs;
    if (membershipError) {
      console.error('[AccountContext] Error checking account role:', membershipError);
    } else if (membership?.role === 'account_admin' || membership?.role === 'user') {
      revalidatedRole = membership.role;
      revalidatedAllowedStates =
        membership.role === 'account_admin'
          ? null
          : normalizeStringArrayOrNull((membership as { allowed_states?: unknown }).allowed_states);
      revalidatedAllowedModes =
        membership.role === 'account_admin'
          ? null
          : normalizeStringArrayOrNull((membership as { allowed_modes?: unknown }).allowed_modes);
      revalidatedAllowedTabs =
        membership.role === 'account_admin'
          ? null
          : normalizeStringArrayOrNull((membership as { allowed_tabs?: unknown }).allowed_tabs);
      roleWasRevalidated = true;
    } else if (userIsAgencyOwner && userEmail && (account.agency_id || account.agencyId)) {
      const { data: primaryAgency, error: primaryAgencyError } = await supabase
        .from('agencies')
        .select('id, owner_email')
        .eq('id', account.agency_id || account.agencyId)
        .ilike('owner_email', userEmail.trim())
        .maybeSingle();

      if (primaryAgencyError) {
        console.error('[AccountContext] Error checking primary owner access:', primaryAgencyError);
      } else {
        revalidatedRole =
          primaryAgency && primaryAgency.owner_email?.toLowerCase() === userEmail.trim().toLowerCase()
            ? 'account_admin'
            : null;
        revalidatedAllowedStates = null;
        revalidatedAllowedModes = null;
        revalidatedAllowedTabs = null;
        roleWasRevalidated = true;
      }
    } else {
      revalidatedRole = null;
      revalidatedAllowedStates = null;
      revalidatedAllowedModes = null;
      revalidatedAllowedTabs = null;
      roleWasRevalidated = true;
    }

    if (roleWasRevalidated && activeUserIdRef.current === userId) {
      rolesByAccountIdRef.current[accountId] = revalidatedRole;
      allowedStatesByAccountIdRef.current[accountId] = revalidatedAllowedStates;
      allowedModesByAccountIdRef.current[accountId] = revalidatedAllowedModes;
      allowedTabsByAccountIdRef.current[accountId] = revalidatedAllowedTabs;
      if (selectedAccountIdRef.current === accountId) {
        setAccountRole(revalidatedRole);
        setRawAllowedStates(revalidatedAllowedStates);
        setRawAllowedModes(revalidatedAllowedModes);
        setRawAllowedTabs(revalidatedAllowedTabs);
      }
    }

    const { data: agencyAdmin, error: agencyAdminError } = await supabase.rpc('is_agency_admin_for_account', {
      target_account_id: accountId,
    });

    if (agencyAdminError) {
      console.error('[AccountContext] Error checking agency admin access:', agencyAdminError);
    } else if (activeUserIdRef.current === userId) {
      const revalidatedAgencyAdmin = agencyAdmin === true;
      agencyAdminByAccountIdRef.current[accountId] = revalidatedAgencyAdmin;
      if (selectedAccountIdRef.current === accountId) setIsAgencyAdmin(revalidatedAgencyAdmin);
    }

    persistCurrentAccountCache(userId);
    return true;
  }

  async function refreshAccounts() {
    if (!userId) return;
    await loadAccounts({
      id: userId,
      email: userEmail,
      isAgencyOwner: userIsAgencyOwner,
    }, accountCacheRef.current?.userId !== userId);
  }

  const accountStateMatchesUser = Boolean(userId && accountStateUserId === userId);
  const effectiveIsAdmin = accountStateMatchesUser && (
    isAgencyAdmin || accountRole === 'account_admin'
  );
  const effectiveAllowedStates = accountStateMatchesUser && !effectiveIsAdmin
    ? rawAllowedStates
    : null;
  const effectiveAllowedModes = accountStateMatchesUser && !effectiveIsAdmin
    ? rawAllowedModes
    : null;
  const effectiveAllowedTabs = accountStateMatchesUser && !effectiveIsAdmin
    ? rawAllowedTabs
    : null;

  const canAccessMode = useMemo(() => {
    return (modeKey: string) => {
      if (effectiveIsAdmin || effectiveAllowedModes === null) return true;
      return effectiveAllowedModes.includes(modeKey);
    };
  }, [effectiveIsAdmin, effectiveAllowedModes]);

  const canAccessTab = useMemo(() => {
    return (tabKey: string) => {
      if (effectiveIsAdmin || effectiveAllowedTabs === null) return true;
      const normalized = tabKey === 'configure' ? 'route-planning' : tabKey;
      return effectiveAllowedTabs.includes(normalized);
    };
  }, [effectiveIsAdmin, effectiveAllowedTabs]);

  // Memoize the context value to prevent unnecessary re-renders
  const value = useMemo(() => ({
    currentAccount: accountStateMatchesUser ? currentAccount : null,
    accounts: accountStateMatchesUser ? accounts : [],
    accountRole: accountStateMatchesUser ? accountRole : null,
    isAgencyAdmin: accountStateMatchesUser ? isAgencyAdmin : false,
    allowedStates: effectiveAllowedStates,
    allowedModes: effectiveAllowedModes,
    allowedTabs: effectiveAllowedTabs,
    canAccessMode,
    canAccessTab,
    loading: userId ? (accountStateMatchesUser ? loading : true) : false,
    selectAccount,
    refreshAccounts,
  }), [
    accountRole,
    accountStateMatchesUser,
    accounts,
    canAccessMode,
    canAccessTab,
    currentAccount,
    effectiveAllowedModes,
    effectiveAllowedStates,
    effectiveAllowedTabs,
    isAgencyAdmin,
    loading,
    userId,
  ]);

  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}

export function useAccount() {
  const context = useContext(AccountContext);
  if (context === undefined) {
    throw new Error('useAccount must be used within an AccountProvider');
  }
  return context;
}
