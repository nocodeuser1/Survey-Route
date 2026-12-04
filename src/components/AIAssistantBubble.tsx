import { useState, useRef, useEffect, useMemo } from 'react';
import {
  MessageSquare,
  X,
  Send,
  Loader2,
  Sparkles,
  Zap,
  Brain,
  Edit2,
  History,
  CheckCircle2,
  AlertCircle,
  BookOpen,
  Paperclip,
  FileSpreadsheet,
  Download,
  Undo2,
  Check,
  XCircle,
  ChevronDown,
  ChevronUp,
  Globe,
  Code2,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { useAccount } from '../contexts/AccountContext';
import { supabase, Facility } from '../lib/supabase';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  type AIUIAction,
  type AIToolExecutionBadge,
  type AIChangeProposal,
  type AIExcelJob,
  type AIAttachment,
  SURVEY_ROUTE_AI_SKILLS,
  DELIBERATE_AI_BOUNDARIES,
  getContextualSuggestedPrompts,
} from '../utils/aiTeammateSkills';

/**
 * Model picker — must match the server-side ALLOWED_MODELS allowlist in
 * supabase/functions/ai-assistant/index.ts.
 *
 *   gemini-4-neon:      Gemini 4 Neon (medium thinking) — default
 *   gemini-4-hydrogen:  Gemini 4 Hydrogen (low thinking) — fast / lower cost
 *   gemini-4-neon-high: Gemini 4 Neon (high thinking) — deep reasoning
 */
type ModelId = 'gemini-4-neon' | 'gemini-4-hydrogen' | 'gemini-4-neon-high';
const DEFAULT_MODEL: ModelId = 'gemini-4-neon';
const MODEL_OPTIONS: { id: ModelId; label: string; sub: string; icon: typeof Zap }[] = [
  { id: 'gemini-4-neon',      label: 'Neon',      sub: 'Default · Medium thinking', icon: Sparkles },
  { id: 'gemini-4-hydrogen',  label: 'Hydrogen',  sub: 'Fast · Low thinking',       icon: Zap },
  { id: 'gemini-4-neon-high', label: 'Neon High', sub: 'Deep · High thinking',      icon: Brain },
];
const MODEL_STORAGE_KEY = 'ai-assistant-model';

function loadModel(): ModelId {
  try {
    const stored = localStorage.getItem(MODEL_STORAGE_KEY);
    if (stored && MODEL_OPTIONS.some((m) => m.id === stored)) return stored as ModelId;
  } catch {
    // localStorage unavailable — fall back to default.
  }
  return DEFAULT_MODEL;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: Array<{ name: string; sizeLabel: string }>;
  toolBadges?: AIToolExecutionBadge[];
  proposals?: AIChangeProposal[];
  excelJobs?: AIExcelJob[];
}

interface ChatSession {
  id: string;
  savedAt: number;
  title: string;
  messages: ChatMessage[];
}

const HISTORY_KEY_PREFIX = 'ai-assistant-history-v2';
const HISTORY_MAX = 3;

function getHistoryStorageKey(accountId?: string | null): string | null {
  return accountId ? `${HISTORY_KEY_PREFIX}:${accountId}` : null;
}

function loadHistory(accountId?: string | null): ChatSession[] {
  try {
    const key = getHistoryStorageKey(accountId);
    if (!key) return [];
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (s: any) =>
          s &&
          typeof s.id === 'string' &&
          typeof s.savedAt === 'number' &&
          typeof s.title === 'string' &&
          Array.isArray(s.messages),
      )
      .slice(0, HISTORY_MAX);
  } catch {
    return [];
  }
}

function saveHistory(accountId: string | null | undefined, history: ChatSession[]) {
  try {
    const key = getHistoryStorageKey(accountId);
    if (!key) return;
    localStorage.setItem(key, JSON.stringify(history.slice(0, HISTORY_MAX)));
  } catch {
    /* ignore quota errors */
  }
}

function deriveTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user');
  if (firstUser?.content) {
    const trimmed = firstUser.content.trim();
    return trimmed.length > 60 ? trimmed.slice(0, 60) + '…' : trimmed;
  }
  return 'Chat';
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  const days = Math.floor(diff / 86_400_000);
  return `${days}d ago`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDiffVal(val: unknown): string {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (Array.isArray(val)) return val.join(', ') || '[]';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function triggerBase64Download(base64: string, filename: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

interface AIAssistantBubbleProps {
  facilities?: Facility[];
  onOpenFacility?: (facility: Facility) => void;
  onExecuteUIAction?: (action: AIUIAction) => void;
  currentView?: string;
  currentMode?: string;
  escapeDisabled?: boolean;
  hidden?: boolean;
}

const PANEL_WIDTH_KEY = 'ai-assistant-panel-width';
const PANEL_WIDTH_MIN = 340;
const PANEL_WIDTH_MAX = 920;
const PANEL_WIDTH_DEFAULT = 460;

function loadPanelWidth(): number {
  try {
    const raw = localStorage.getItem(PANEL_WIDTH_KEY);
    if (!raw) return PANEL_WIDTH_DEFAULT;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return PANEL_WIDTH_DEFAULT;
    return Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, n));
  } catch {
    return PANEL_WIDTH_DEFAULT;
  }
}

export default function AIAssistantBubble({
  facilities = [],
  onOpenFacility,
  onExecuteUIAction,
  currentView,
  currentMode,
  escapeDisabled = false,
  hidden = false,
}: AIAssistantBubbleProps = {}) {
  const { currentAccount } = useAccount();
  const [showSkillsDrawer, setShowSkillsDrawer] = useState(false);
  const contextualPrompts = useMemo(
    () => getContextualSuggestedPrompts(currentView, currentMode),
    [currentView, currentMode],
  );

  const facilityByName = useMemo(() => {
    const map = new Map<string, Facility>();
    for (const f of facilities) {
      if (f.name) map.set(f.name.trim().toLowerCase(), f);
      if (f.matched_facility_name) {
        const alias = f.matched_facility_name.trim().toLowerCase();
        if (alias && !map.has(alias)) map.set(alias, f);
      }
    }
    return map;
  }, [facilities]);

  const [isOpen, setIsOpen] = useState(false);
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<AIAttachment[]>([]);
  const [busyBatchIds, setBusyBatchIds] = useState<Record<string, boolean>>({});
  const [expandedProposals, setExpandedProposals] = useState<Record<string, boolean>>({});
  const previousInteractionIdRef = useRef<string | null>(null);

  const activeChatKey = currentAccount?.id ? `ai-assistant-active-v2:${currentAccount.id}` : null;
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      if (!currentAccount?.id) return [];
      const raw = sessionStorage.getItem(`ai-assistant-active-v2:${currentAccount.id}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });

  // Switch active thread when active account changes
  const prevAccountIdRef = useRef<string | undefined>(currentAccount?.id);
  useEffect(() => {
    if (prevAccountIdRef.current === currentAccount?.id) return;
    prevAccountIdRef.current = currentAccount?.id;
    abortRef.current?.abort();
    abortRef.current = null;
    previousInteractionIdRef.current = null;
    setIsStreaming(false);
    setError(null);
    setAttachments([]);
    setHistory(loadHistory(currentAccount?.id));
    try {
      if (!currentAccount?.id) {
        setMessages([]);
        return;
      }
      const raw = sessionStorage.getItem(`ai-assistant-active-v2:${currentAccount.id}`);
      const parsed = raw ? JSON.parse(raw) : [];
      setMessages(Array.isArray(parsed) ? parsed : []);
    } catch {
      setMessages([]);
    }
  }, [currentAccount?.id]);

  // Persist active thread to sessionStorage (strip large base64 payloads)
  useEffect(() => {
    if (!activeChatKey || isStreaming) return;
    try {
      if (messages.length === 0) {
        sessionStorage.removeItem(activeChatKey);
      } else {
        const compact = messages.map((m) => ({
          ...m,
          excelJobs: m.excelJobs?.map((j) => ({ ...j, base64Content: undefined })),
        }));
        sessionStorage.setItem(activeChatKey, JSON.stringify(compact));
      }
    } catch {
      /* ignore quota errors */
    }
  }, [activeChatKey, messages, isStreaming]);

  const [model, setModelState] = useState<ModelId>(() => loadModel());
  const setModel = (next: ModelId) => {
    setModelState(next);
    try {
      localStorage.setItem(MODEL_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  };

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [panelWidth, setPanelWidth] = useState<number>(() => loadPanelWidth());
  const resizeStartRef = useRef<{ startX: number; startWidth: number } | null>(null);

  function onResizeDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    resizeStartRef.current = { startX: e.clientX, startWidth: panelWidth };
  }
  function onResizeMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!resizeStartRef.current) return;
    const delta = resizeStartRef.current.startX - e.clientX;
    const next = Math.max(
      PANEL_WIDTH_MIN,
      Math.min(PANEL_WIDTH_MAX, resizeStartRef.current.startWidth + delta),
    );
    setPanelWidth(next);
  }
  function onResizeUp() {
    if (!resizeStartRef.current) return;
    resizeStartRef.current = null;
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth));
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isStreaming]);

  useEffect(() => {
    if (!hidden && isOpen && inputRef.current) {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen, hidden]);

  useEffect(() => {
    if (!isOpen || hidden) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || escapeDisabled) return;
      e.stopPropagation();
      setIsOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, escapeDisabled, hidden]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // Helper to call ai-assistant Edge Function for direct actions
  const callEdgeAction = async (payload: Record<string, unknown>) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error('Not signed in');
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
    if (!supabaseUrl) throw new Error('Supabase URL not configured');
    const resp = await fetch(`${supabaseUrl}/functions/v1/ai-assistant`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(json.error || `Request failed (HTTP ${resp.status})`);
    }
    return json;
  };

  // Poll any in-flight Managed Agent Excel dashboard jobs every 3.5 seconds
  const buildingJobsKey = useMemo(() => {
    const ids: string[] = [];
    for (const m of messages) {
      for (const j of m.excelJobs ?? []) {
        if (j.status === 'building') ids.push(`${j.jobId}:${j.interactionId}:${j.filename}`);
      }
    }
    return ids.join('|');
  }, [messages]);

  useEffect(() => {
    if (!buildingJobsKey || !currentAccount?.id) return;
    let cancelled = false;
    const activeJobs = buildingJobsKey.split('|').map((entry) => {
      const [jobId, interactionId, ...rest] = entry.split(':');
      return { jobId, interactionId, filename: rest.join(':') };
    });

    const pollOnce = async () => {
      for (const job of activeJobs) {
        if (cancelled) return;
        try {
          const updated = (await callEdgeAction({
            action: 'poll_excel_job',
            accountId: currentAccount.id,
            jobId: job.jobId,
            interactionId: job.interactionId,
            filename: job.filename,
          })) as AIExcelJob;

          if (cancelled) return;
          if (updated.status !== 'building') {
            setMessages((prev) =>
              prev.map((m) => {
                if (!m.excelJobs?.some((j) => j.jobId === job.jobId)) return m;
                return {
                  ...m,
                  excelJobs: m.excelJobs.map((j) => (j.jobId === job.jobId ? { ...j, ...updated } : j)),
                };
              }),
            );
          }
        } catch (err) {
          console.error('[AIAssistant] Excel job poll error:', err);
        }
      }
    };

    const timer = window.setInterval(() => {
      void pollOnce();
    }, 3500);
    // Run an initial check after 2.5s
    const initial = window.setTimeout(() => {
      void pollOnce();
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearTimeout(initial);
    };
  }, [buildingJobsKey, currentAccount?.id]);

  // ─── File Upload (CSV / Excel / JSON / TXT) ────────────────────────────────
  const handleFileAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    const next: AIAttachment[] = [];
    for (const file of files.slice(0, 3)) {
      if (file.size > 10 * 1024 * 1024) {
        setError(`"${file.name}" exceeds the 10 MB attachment limit.`);
        continue;
      }
      try {
        const lower = file.name.toLowerCase();
        if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
          const buf = await file.arrayBuffer();
          const wb = XLSX.read(buf, { type: 'array' });
          const sheetBlocks = wb.SheetNames.map((sheetName) => {
            const csv = XLSX.utils.sheet_to_csv(wb.Sheets[sheetName]);
            return `=== Sheet: ${sheetName} ===\n${csv}`;
          });
          next.push({
            name: file.name,
            mimeType: 'text/csv',
            textContent: sheetBlocks.join('\n\n'),
          });
        } else {
          const text = await file.text();
          next.push({
            name: file.name,
            mimeType: file.type || 'text/plain',
            textContent: text,
          });
        }
      } catch (err) {
        console.error('[AIAssistant] Failed reading file:', file.name, err);
        setError(`Could not read "${file.name}". Supported formats: .xlsx, .xls, .csv, .json, .txt.`);
      }
    }

    if (next.length > 0) {
      setAttachments((prev) => [...prev, ...next].slice(0, 3));
      setError(null);
    }
  };

  // ─── Approve / Cancel / 1-Click Undo Batch Handlers ────────────────────────
  const updateProposalInState = (batchId: string, updater: (p: AIChangeProposal) => AIChangeProposal) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (!m.proposals?.some((p) => p.batchId === batchId)) return m;
        return {
          ...m,
          proposals: m.proposals.map((p) => (p.batchId === batchId ? updater(p) : p)),
        };
      }),
    );
  };

  const handleApproveProposal = async (proposal: AIChangeProposal) => {
    if (!currentAccount?.id || busyBatchIds[proposal.batchId]) return;
    setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: true }));
    try {
      const res = await callEdgeAction({
        action: 'approve_batch',
        accountId: currentAccount.id,
        batchId: proposal.batchId,
        fallbackProposal: proposal.persisted ? undefined : proposal,
      });
      updateProposalInState(proposal.batchId, (p) => ({
        ...p,
        status: 'applied',
        appliedCount: res.appliedCount ?? p.rowCount,
        fallbackBeforeRows: res.beforeRows,
        error: undefined,
      }));
      onExecuteUIAction?.({
        kind: 'refresh_data',
        summary: `Applied ${res.appliedCount ?? proposal.rowCount} change(s)`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to apply changes';
      updateProposalInState(proposal.batchId, (p) => ({ ...p, error: msg }));
    } finally {
      setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: false }));
    }
  };

  const handleCancelProposal = async (proposal: AIChangeProposal) => {
    if (!currentAccount?.id || busyBatchIds[proposal.batchId]) return;
    setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: true }));
    try {
      await callEdgeAction({
        action: 'cancel_batch',
        accountId: currentAccount.id,
        batchId: proposal.batchId,
      });
      updateProposalInState(proposal.batchId, (p) => ({ ...p, status: 'cancelled', error: undefined }));
    } catch {
      updateProposalInState(proposal.batchId, (p) => ({ ...p, status: 'cancelled' }));
    } finally {
      setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: false }));
    }
  };

  const handleUndoProposal = async (proposal: AIChangeProposal) => {
    if (!currentAccount?.id || busyBatchIds[proposal.batchId]) return;
    setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: true }));
    try {
      const res = await callEdgeAction({
        action: 'undo_batch',
        accountId: currentAccount.id,
        batchId: proposal.batchId,
        fallbackBeforeRows: proposal.fallbackBeforeRows,
      });
      updateProposalInState(proposal.batchId, (p) => ({
        ...p,
        status: 'rolled_back',
        restoredCount: res.restoredCount ?? p.appliedCount ?? p.rowCount,
        error: undefined,
      }));
      onExecuteUIAction?.({
        kind: 'refresh_data',
        summary: `Undid ${res.restoredCount ?? proposal.rowCount} change(s)`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to undo changes';
      updateProposalInState(proposal.batchId, (p) => ({ ...p, error: msg }));
    } finally {
      setBusyBatchIds((prev) => ({ ...prev, [proposal.batchId]: false }));
    }
  };

  // ─── Send Chat Message ─────────────────────────────────────────────────────
  const sendMessage = async (text: string) => {
    if ((!text.trim() && attachments.length === 0) || isStreaming) return;
    if (!currentAccount) {
      setError('No account loaded — try again in a moment.');
      return;
    }

    const outgoingAttachments = [...attachments];
    const promptText =
      text.trim() ||
      `Analyze the attached file${outgoingAttachments.length === 1 ? '' : 's'} (${outgoingAttachments.map((a) => a.name).join(', ')}) against our account.`;

    setError(null);
    const userMsg: ChatMessage = {
      role: 'user',
      content: promptText,
      attachments:
        outgoingAttachments.length > 0
          ? outgoingAttachments.map((a) => ({
              name: a.name,
              sizeLabel: formatBytes(a.textContent.length),
            }))
          : undefined,
    };
    const nextMessages = [...messages, userMsg];
    setMessages([...nextMessages, { role: 'assistant', content: '' }]);
    setInput('');
    setAttachments([]);
    setIsStreaming(true);

    let didTimeOut = false;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('Not signed in');

      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
      if (!supabaseUrl) throw new Error('Supabase URL not configured');
      const url = `${supabaseUrl}/functions/v1/ai-assistant`;

      const controller = new AbortController();
      abortRef.current = controller;

      const timeoutId = window.setTimeout(() => {
        didTimeOut = true;
        controller.abort();
      }, 150_000);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'chat',
          accountId: currentAccount.id,
          messages: nextMessages.map((m) => ({
            role: m.role,
            content: m.content,
            toolBadges: m.toolBadges,
          })),
          previousInteractionId: previousInteractionIdRef.current,
          model,
          currentView,
          currentMode,
          appOrigin: window.location.origin,
          attachments: outgoingAttachments,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({ error: 'Request failed' }));
        clearTimeout(timeoutId);
        throw new Error(errBody.error ?? `HTTP ${response.status}`);
      }
      if (!response.body) {
        clearTimeout(timeoutId);
        throw new Error('No response body');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let assistantText = '';
      let serverError: string | null = null;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';

          for (const event of events) {
            const line = event.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            let payload: {
              type?: string;
              interactionId?: string;
              text?: string;
              error?: string;
              badge?: AIToolExecutionBadge;
              proposal?: AIChangeProposal;
              job?: AIExcelJob;
              action?: AIUIAction;
            };
            try {
              payload = JSON.parse(line.slice(6));
            } catch (parseErr) {
              console.error('[AIAssistant] Failed to parse SSE chunk:', line, parseErr);
              continue;
            }
            if (payload.type === 'meta' && payload.interactionId) {
              previousInteractionIdRef.current = payload.interactionId;
            } else if (payload.type === 'tool' && payload.badge) {
              const badge = payload.badge;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last && last.role === 'assistant') {
                  copy[copy.length - 1] = {
                    ...last,
                    toolBadges: [...(last.toolBadges ?? []), badge],
                  };
                }
                return copy;
              });
            } else if (payload.type === 'change_proposal' && payload.proposal) {
              const proposal = payload.proposal;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last && last.role === 'assistant') {
                  copy[copy.length - 1] = {
                    ...last,
                    proposals: [...(last.proposals ?? []), proposal],
                  };
                }
                return copy;
              });
            } else if (payload.type === 'excel_job' && payload.job) {
              const job = payload.job;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last && last.role === 'assistant') {
                  copy[copy.length - 1] = {
                    ...last,
                    excelJobs: [...(last.excelJobs ?? []), job],
                  };
                }
                return copy;
              });
            } else if (payload.type === 'ui_action' && payload.action) {
              onExecuteUIAction?.(payload.action);
            } else if (payload.type === 'text' && payload.text) {
              assistantText += payload.text;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                copy[copy.length - 1] = {
                  ...last,
                  role: 'assistant',
                  content: assistantText,
                };
                return copy;
              });
            } else if (payload.type === 'error') {
              serverError = payload.error ?? 'Assistant returned an error';
            }
          }
        }
      } finally {
        clearTimeout(timeoutId);
      }

      if (serverError) throw new Error(serverError);
      if (!assistantText) {
        throw new Error('The assistant returned no response. Please try again or switch models.');
      }
    } catch (err) {
      let caughtErr: unknown = err;
      if ((caughtErr as Error).name === 'AbortError') {
        if (!didTimeOut) return;
        caughtErr = new Error('The assistant timed out after 150s. Try again or switch to Hydrogen for faster replies.');
      }
      let msg = caughtErr instanceof Error ? caughtErr.message : 'Something went wrong';
      if (msg === 'Failed to fetch') {
        msg = "Couldn't reach the assistant service. Make sure the ai-assistant Edge Function is deployed and GEMINI_API_KEY is set in Supabase secrets.";
      }
      console.error('[AIAssistant] Request failed:', caughtErr);
      setError(msg);
      setMessages((prev) =>
        prev.filter(
          (m, i) =>
            !(
              i === prev.length - 1 &&
              m.role === 'assistant' &&
              !m.content &&
              !m.toolBadges?.length &&
              !m.proposals?.length &&
              !m.excelJobs?.length
            ),
        ),
      );
    } finally {
      setIsStreaming(false);
      abortRef.current = null;
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(input);
  };

  // ─── Session History ───────────────────────────────────────────────────────
  const [history, setHistory] = useState<ChatSession[]>(() => loadHistory(currentAccount?.id));
  const [showHistory, setShowHistory] = useState(false);
  const historyMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showHistory) return;
    const onClick = (e: MouseEvent) => {
      if (!historyMenuRef.current?.contains(e.target as Node)) setShowHistory(false);
    };
    const id = setTimeout(() => document.addEventListener('mousedown', onClick), 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener('mousedown', onClick);
    };
  }, [showHistory]);

  const archiveCurrentToHistory = (): ChatSession[] => {
    if (messages.length === 0) return history;
    const session: ChatSession = {
      id:
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      savedAt: Date.now(),
      title: deriveTitle(messages),
      messages: messages.map((m) => ({
        ...m,
        excelJobs: m.excelJobs?.map((j) => ({ ...j, base64Content: undefined })),
      })),
    };
    const next = [session, ...history].slice(0, HISTORY_MAX);
    setHistory(next);
    saveHistory(currentAccount?.id, next);
    return next;
  };

  const loadSession = (sessionId: string) => {
    const target = history.find((s) => s.id === sessionId);
    if (!target) return;
    const archived = archiveCurrentToHistory();
    const next = archived.filter((s) => s.id !== sessionId);
    setHistory(next);
    saveHistory(currentAccount?.id, next);
    previousInteractionIdRef.current = null;
    setMessages(target.messages);
    setError(null);
    setInput('');
    setShowHistory(false);
  };

  const handleClear = () => {
    archiveCurrentToHistory();
    previousInteractionIdRef.current = null;
    setMessages([]);
    setAttachments([]);
    setError(null);
    setInput('');
  };

  const editAndForkFrom = (messageIndex: number) => {
    if (isStreaming) return;
    const target = messages[messageIndex];
    if (!target || target.role !== 'user') return;
    previousInteractionIdRef.current = null;
    setMessages(messages.slice(0, messageIndex));
    setInput(target.content);
    setError(null);
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(target.content.length, target.content.length);
    }, 0);
  };

  if (hidden) return null;

  return (
    <>
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          aria-label="Open AI Account Manager"
          title="Open Account Manager AI"
          className="fixed bottom-5 right-5 z-40 w-14 h-14 rounded-full bg-gradient-to-br from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 text-white shadow-xl hover:shadow-2xl flex items-center justify-center transition-all hover:scale-105 active:scale-95 group"
        >
          <Sparkles className="w-6 h-6" />
          <span className="absolute -top-1 -right-1 w-3 h-3 bg-emerald-400 rounded-full ring-2 ring-white animate-pulse" />
        </button>
      )}

      {isOpen && (
        <div
          className="fixed bottom-5 right-5 z-40 h-[min(680px,calc(100vh-2.5rem))] bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700 flex flex-col overflow-hidden animate-[fadeIn_0.15s_ease-out]"
          style={{ width: `min(${panelWidth}px, calc(100vw - 2.5rem))` }}
        >
          {/* Resize handle */}
          <div
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onPointerCancel={onResizeUp}
            className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-blue-500/30 active:bg-blue-500/50 transition-colors z-10"
            title="Drag to resize"
            aria-label="Resize AI assistant panel"
          />

          {/* Header */}
          <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-gradient-to-r from-blue-600 to-blue-700 text-white flex flex-col gap-2 flex-shrink-0">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-white/15 flex items-center justify-center flex-shrink-0">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="font-semibold text-sm leading-tight">Account Manager AI</p>
                  <p className="text-[11px] text-blue-100 leading-tight truncate">
                    Schema-aware · RLS-scoped · Web Search · Excel Dashboards
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => setShowSkillsDrawer((v) => !v)}
                  title="View AI Account Manager capabilities"
                  className={`text-xs px-2 py-1 rounded transition-colors inline-flex items-center gap-1 ${
                    showSkillsDrawer ? 'bg-white text-blue-700 font-semibold' : 'hover:bg-white/15'
                  }`}
                >
                  <BookOpen className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Guide</span>
                </button>
                {history.length > 0 && (
                  <div className="relative" ref={historyMenuRef}>
                    <button
                      onClick={() => setShowHistory((v) => !v)}
                      title={`${history.length} saved chat${history.length === 1 ? '' : 's'}`}
                      className="text-xs px-2 py-1 rounded hover:bg-white/15 transition-colors inline-flex items-center gap-1"
                    >
                      <History className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">History</span>
                      <span className="inline-flex items-center justify-center min-w-[1rem] h-4 px-1 rounded-full bg-white/20 text-[10px] font-semibold">
                        {history.length}
                      </span>
                    </button>
                    {showHistory && (
                      <div className="absolute right-0 mt-1 w-72 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 rounded-lg shadow-xl border border-gray-200 dark:border-gray-700 z-20 overflow-hidden">
                        <div className="px-3 py-2 border-b border-gray-100 dark:border-gray-700 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                          Previous chats
                        </div>
                        <ul className="max-h-72 overflow-y-auto">
                          {history.map((s) => (
                            <li key={s.id}>
                              <button
                                onClick={() => loadSession(s.id)}
                                className="w-full px-3 py-2.5 text-left hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors flex flex-col gap-0.5"
                              >
                                <span className="text-sm font-medium truncate">{s.title}</span>
                                <span className="text-[11px] text-gray-500 dark:text-gray-400">
                                  {formatRelativeTime(s.savedAt)} · {s.messages.length} message{s.messages.length === 1 ? '' : 's'}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
                {messages.length > 0 && (
                  <button
                    onClick={handleClear}
                    title="Save current chat to history and start a new one"
                    className="text-xs px-2 py-1 rounded hover:bg-white/15 transition-colors"
                  >
                    Clear
                  </button>
                )}
                <button
                  onClick={() => setIsOpen(false)}
                  aria-label="Close assistant"
                  className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-white/15 transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Model selector */}
            <div
              role="radiogroup"
              aria-label="AI model"
              className="inline-flex self-start rounded-lg bg-white/15 p-0.5 text-[11px]"
            >
              {MODEL_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = model === opt.id;
                return (
                  <button
                    key={opt.id}
                    role="radio"
                    aria-checked={active}
                    disabled={isStreaming}
                    onClick={() => setModel(opt.id)}
                    title={`${opt.label} — ${opt.sub}`}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                      active
                        ? 'bg-white text-blue-700 shadow-sm'
                        : 'text-blue-100 hover:text-white'
                    }`}
                  >
                    <Icon className="w-3 h-3" />
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Guide Drawer or Messages */}
          {showSkillsDrawer ? (
            <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 bg-gray-50 dark:bg-gray-900/50 text-xs">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                    Account Manager Capabilities
                  </h4>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    Click any example prompt below to try it immediately.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowSkillsDrawer(false)}
                  className="text-blue-600 dark:text-blue-400 font-semibold hover:underline"
                >
                  Back to Chat
                </button>
              </div>

              {SURVEY_ROUTE_AI_SKILLS.map((cat) => (
                <div
                  key={cat.id}
                  className="p-3 rounded-xl bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 space-y-2"
                >
                  <div className="font-bold text-gray-900 dark:text-white">{cat.title}</div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-relaxed">
                    {cat.description}
                  </p>
                  <div className="space-y-1 pt-1">
                    {cat.examples.map((ex) => (
                      <button
                        key={ex}
                        type="button"
                        onClick={() => {
                          setShowSkillsDrawer(false);
                          void sendMessage(ex);
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg bg-blue-50/70 dark:bg-blue-900/20 hover:bg-blue-100 dark:hover:bg-blue-900/40 text-blue-700 dark:text-blue-300 font-medium transition-colors"
                      >
                        “{ex}”
                      </button>
                    ))}
                  </div>
                </div>
              ))}

              <div className="p-3 rounded-xl bg-amber-50/60 dark:bg-amber-900/15 border border-amber-200 dark:border-amber-800/60 space-y-1.5">
                <div className="font-bold text-amber-900 dark:text-amber-200">
                  Security &amp; Safety Guardrails
                </div>
                {DELIBERATE_AI_BOUNDARIES.map((b) => (
                  <div key={b.area} className="text-[11px] text-amber-800 dark:text-amber-300">
                    <strong>{b.area}:</strong> {b.reason}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-gray-50 dark:bg-gray-900/50">
              {messages.length === 0 ? (
                <div className="text-center py-6">
                  <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-blue-100 dark:bg-blue-900/30 mb-3">
                    <MessageSquare className="w-6 h-6 text-blue-600 dark:text-blue-400" />
                  </div>
                  <p className="text-sm font-medium text-gray-900 dark:text-white mb-1">
                    Your Account Manager AI is Ready
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-4 max-w-[320px] mx-auto">
                    Query any account table, script mass edits (with Preview &amp; 1-click Undo), look up regulations online, attach spreadsheets, or build visual Excel dashboards with clickable links.
                  </p>
                  <div className="space-y-1.5">
                    {contextualPrompts.map((p) => (
                      <button
                        key={p}
                        onClick={() => void sendMessage(p)}
                        className="block w-full text-left text-xs px-3 py-2 rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 text-gray-700 dark:text-gray-200 transition-colors"
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((msg, i) => (
                  <div
                    key={i}
                    className={`group flex items-center gap-1.5 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    {msg.role === 'user' && msg.content && (
                      <button
                        type="button"
                        onClick={() => editAndForkFrom(i)}
                        disabled={isStreaming}
                        title="Edit and resend from here"
                        aria-label="Edit this prompt and resend"
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity p-1 rounded-md text-gray-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 disabled:opacity-30 disabled:cursor-not-allowed flex-shrink-0"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    )}

                    <div
                      className={`max-w-[90%] px-3.5 py-2.5 rounded-2xl text-sm leading-relaxed break-words ${
                        msg.role === 'user'
                          ? 'bg-blue-600 text-white rounded-br-md whitespace-pre-wrap'
                          : 'bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 border border-gray-200 dark:border-gray-700 rounded-bl-md space-y-2.5'
                      }`}
                    >
                      {/* User attachment badges */}
                      {msg.role === 'user' && msg.attachments && msg.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-1 mb-1.5">
                          {msg.attachments.map((a, ai) => (
                            <span
                              key={ai}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/20 text-[11px] font-medium"
                            >
                              <FileSpreadsheet className="w-3 h-3" />
                              {a.name} {a.sizeLabel ? `(${a.sizeLabel})` : ''}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Tool execution badges */}
                      {msg.role === 'assistant' && msg.toolBadges && msg.toolBadges.length > 0 && (
                        <div className="space-y-1">
                          {msg.toolBadges.map((b, bi) => {
                            const Icon =
                              b.status === 'error'
                                ? AlertCircle
                                : b.tool === 'google_search' || b.tool === 'url_context' || b.tool === 'google_maps'
                                  ? Globe
                                  : b.tool === 'code_execution'
                                    ? Code2
                                    : b.tool === 'build_excel_dashboard'
                                      ? FileSpreadsheet
                                      : CheckCircle2;
                            return (
                              <div
                                key={bi}
                                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium ${
                                  b.status === 'ok'
                                    ? 'bg-emerald-50 dark:bg-emerald-900/25 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                    : 'bg-red-50 dark:bg-red-900/25 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
                                }`}
                              >
                                <Icon className="w-3.5 h-3.5 shrink-0" />
                                <span>{b.summary}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Assistant text or spinner */}
                      {msg.content ? (
                        msg.role === 'assistant' ? (
                          <AIMarkdown
                            source={msg.content}
                            facilityByName={facilityByName}
                            onOpenFacility={onOpenFacility}
                          />
                        ) : (
                          msg.content
                        )
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-gray-400">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Working…
                        </span>
                      )}

                      {/* Inline Preview & Approve Cards (+ 1-Click Undo) */}
                      {msg.role === 'assistant' && msg.proposals && msg.proposals.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {msg.proposals.map((prop) => {
                            const isBusy = Boolean(busyBatchIds[prop.batchId]);
                            const isExpanded = expandedProposals[prop.batchId] ?? prop.previewDiff.length <= 5;
                            return (
                              <div
                                key={prop.batchId}
                                className="rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-950/30 p-3 space-y-2 text-xs"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div>
                                    <div className="font-semibold text-gray-900 dark:text-white">
                                      {prop.summary}
                                    </div>
                                    <div className="text-[11px] text-gray-600 dark:text-gray-300">
                                      {prop.rowCount} row{prop.rowCount === 1 ? '' : 's'} · {prop.tables.join(', ')}
                                    </div>
                                  </div>
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                                      prop.status === 'pending'
                                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
                                        : prop.status === 'applied'
                                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                                          : prop.status === 'rolled_back'
                                            ? 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200'
                                            : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
                                    }`}
                                  >
                                    {prop.status === 'rolled_back' ? 'Undone' : prop.status}
                                  </span>
                                </div>

                                {prop.previewDiff.length > 0 && (
                                  <div>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedProposals((prev) => ({
                                          ...prev,
                                          [prop.batchId]: !isExpanded,
                                        }))
                                      }
                                      className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 dark:text-blue-300 hover:underline"
                                    >
                                      {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                                      {isExpanded ? 'Hide diff preview' : `Preview ${prop.previewDiff.length} sample row${prop.previewDiff.length === 1 ? '' : 's'}`}
                                    </button>
                                    {isExpanded && (
                                      <div className="mt-1.5 max-h-44 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 divide-y divide-gray-100 dark:divide-gray-800">
                                        {prop.previewDiff.map((row, ri) => (
                                          <div key={ri} className="px-2.5 py-1.5 space-y-0.5">
                                            <div className="font-semibold text-gray-800 dark:text-gray-200 flex items-center justify-between gap-2">
                                              <span className="truncate">{row.label}</span>
                                              <span className="text-[10px] uppercase text-gray-400">{row.op}</span>
                                            </div>
                                            {row.changes.map((c, ci) => (
                                              <div key={ci} className="text-[11px] text-gray-600 dark:text-gray-400 font-mono truncate">
                                                <span className="text-gray-500">{c.field}:</span>{' '}
                                                <span className="line-through text-red-500/80">{formatDiffVal(c.before)}</span>{' '}
                                                →{' '}
                                                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                                  {formatDiffVal(c.after)}
                                                </span>
                                              </div>
                                            ))}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}

                                {prop.error && (
                                  <div className="text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 px-2 py-1 rounded">
                                    {prop.error}
                                  </div>
                                )}

                                {prop.status === 'pending' && (
                                  <div className="flex items-center gap-2 pt-1">
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleApproveProposal(prop)}
                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold disabled:opacity-50 transition-colors"
                                    >
                                      {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                                      Approve &amp; Apply ({prop.rowCount})
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleCancelProposal(prop)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors"
                                    >
                                      <XCircle className="w-3.5 h-3.5" />
                                      Cancel
                                    </button>
                                  </div>
                                )}

                                {prop.status === 'applied' && (
                                  <div className="flex items-center justify-between gap-2 pt-1">
                                    <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                                      Applied to {prop.appliedCount ?? prop.rowCount} row{(prop.appliedCount ?? prop.rowCount) === 1 ? '' : 's'}.
                                    </span>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleUndoProposal(prop)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 font-semibold disabled:opacity-50 transition-colors"
                                    >
                                      {isBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Undo2 className="w-3 h-3" />}
                                      1-Click Undo
                                    </button>
                                  </div>
                                )}

                                {prop.status === 'rolled_back' && (
                                  <div className="text-purple-700 dark:text-purple-300 font-medium">
                                    Rolled back {prop.restoredCount ?? prop.rowCount} row{(prop.restoredCount ?? prop.rowCount) === 1 ? '' : 's'} to pre-edit values.
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Inline Excel Dashboard Builder Cards */}
                      {msg.role === 'assistant' && msg.excelJobs && msg.excelJobs.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {msg.excelJobs.map((job) => (
                            <div
                              key={job.jobId}
                              className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/30 p-3 space-y-2 text-xs"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0">
                                  <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                  <div className="min-w-0">
                                    <div className="font-semibold text-gray-900 dark:text-white truncate">
                                      {job.title}
                                    </div>
                                    <div className="text-[11px] text-gray-600 dark:text-gray-300 truncate">
                                      {job.filename} {job.sizeBytes ? `· ${formatBytes(job.sizeBytes)}` : ''}
                                    </div>
                                  </div>
                                </div>
                              </div>

                              {job.status === 'building' && (
                                <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300 font-medium">
                                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                                  <span>Python agent building native Excel charts, formulas &amp; clickable links…</span>
                                </div>
                              )}

                              {job.status === 'ready' && (
                                <div className="pt-0.5">
                                  {job.downloadUrl ? (
                                    <a
                                      href={job.downloadUrl}
                                      download={job.filename}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                      Download Excel Dashboard (.xlsx)
                                    </a>
                                  ) : job.base64Content ? (
                                    <button
                                      type="button"
                                      onClick={() => triggerBase64Download(job.base64Content!, job.filename)}
                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                      Download Excel Dashboard (.xlsx)
                                    </button>
                                  ) : (
                                    <span className="text-gray-500">Workbook ready (reload link expired).</span>
                                  )}
                                </div>
                              )}

                              {job.status === 'failed' && (
                                <div className="text-red-600 dark:text-red-400">
                                  Excel build failed: {job.error || 'Unknown error'}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
              {error && (
                <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}
            </div>
          )}

          {/* Composer + Spreadsheet Attachment Chips */}
          <form onSubmit={handleSubmit} className="px-3 py-3 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 flex-shrink-0 space-y-2">
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {attachments.map((att, idx) => (
                  <span
                    key={`${att.name}-${idx}`}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800 text-xs text-blue-700 dark:text-blue-300"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    <span className="max-w-[160px] truncate">{att.name}</span>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label={`Remove ${att.name}`}
                      className="hover:text-red-600"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="flex items-end gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv,.json,.txt,.md"
                multiple
                onChange={handleFileAttach}
                className="hidden"
              />
              <button
                type="button"
                disabled={isStreaming || attachments.length >= 3}
                onClick={() => fileInputRef.current?.click()}
                title="Attach spreadsheet (.xlsx, .csv) or text file"
                aria-label="Attach spreadsheet or file"
                className="w-[38px] h-[38px] flex-shrink-0 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage(input);
                  }
                }}
                placeholder="Ask, mass-edit, search web, or build an Excel dashboard…"
                rows={1}
                disabled={isStreaming}
                className="flex-1 resize-none px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:opacity-50 max-h-32"
                style={{ minHeight: '38px' }}
              />
              <button
                type="submit"
                disabled={(!input.trim() && attachments.length === 0) || isStreaming}
                aria-label="Send message"
                className="w-[38px] h-[38px] flex-shrink-0 rounded-lg bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {isStreaming ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

interface AIMarkdownProps {
  source: string;
  facilityByName: Map<string, Facility>;
  onOpenFacility?: (facility: Facility) => void;
}

function AIMarkdown({ source, facilityByName, onOpenFacility }: AIMarkdownProps) {
  const childrenToString = (children: unknown): string => {
    if (typeof children === 'string') return children;
    if (typeof children === 'number') return String(children);
    if (Array.isArray(children)) return children.map(childrenToString).join('');
    if (children && typeof children === 'object' && 'props' in (children as any)) {
      return childrenToString((children as any).props.children);
    }
    return '';
  };

  return (
    <div className="ai-markdown space-y-2 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="leading-relaxed">{children}</p>,
          strong: ({ children }) => {
            const text = childrenToString(children).trim();
            const match = facilityByName.get(text.toLowerCase());
            if (match && onOpenFacility) {
              return (
                <span
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenFacility(match)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpenFacility(match);
                    }
                  }}
                  className="font-semibold text-blue-600 dark:text-blue-400 underline decoration-blue-400/40 underline-offset-2 hover:text-blue-700 dark:hover:text-blue-300 hover:decoration-blue-500 transition-colors cursor-pointer"
                  title={`Open ${match.name}`}
                >
                  {children}
                </span>
              );
            }
            return <strong className="font-semibold text-gray-900 dark:text-white">{children}</strong>;
          },
          em: ({ children }) => <em className="italic">{children}</em>,
          ul: ({ children }) => (
            <ul className="list-disc list-outside pl-5 space-y-1 marker:text-gray-400 dark:marker:text-gray-500">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal list-outside pl-5 space-y-1 marker:text-gray-400 dark:marker:text-gray-500">
              {children}
            </ol>
          ),
          li: ({ children }) => <li className="leading-relaxed [&>p]:my-0">{children}</li>,
          h1: ({ children }) => <h3 className="text-base font-bold text-gray-900 dark:text-white mt-3 mb-1">{children}</h3>,
          h2: ({ children }) => <h4 className="text-sm font-bold text-gray-900 dark:text-white mt-3 mb-1">{children}</h4>,
          h3: ({ children }) => <h5 className="text-sm font-semibold text-gray-900 dark:text-white mt-2 mb-1">{children}</h5>,
          h4: ({ children }) => <h6 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mt-2 mb-1">{children}</h6>,
          code: ({ inline, children, ...rest }: any) =>
            inline ? (
              <code
                {...rest}
                className="px-1 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-[0.8em] font-mono"
              >
                {children}
              </code>
            ) : (
              <code {...rest} className="block text-xs font-mono whitespace-pre">
                {children}
              </code>
            ),
          pre: ({ children }) => (
            <pre className="overflow-x-auto rounded-lg bg-gray-100 dark:bg-gray-900 p-3 text-xs leading-snug border border-gray-200 dark:border-gray-700">
              {children}
            </pre>
          ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-blue-300 dark:border-blue-600 pl-3 italic text-gray-600 dark:text-gray-300">
              {children}
            </blockquote>
          ),
          a: ({ children, href }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 dark:text-blue-400 underline decoration-blue-400/40 hover:decoration-blue-500"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto -mx-1">
              <table className="min-w-full text-xs border border-gray-200 dark:border-gray-700 rounded-md overflow-hidden">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-gray-50 dark:bg-gray-700 text-gray-700 dark:text-gray-200">{children}</thead>
          ),
          th: ({ children }) => <th className="px-2 py-1.5 text-left font-semibold border-b border-gray-200 dark:border-gray-700">{children}</th>,
          td: ({ children }) => <td className="px-2 py-1.5 border-b border-gray-100 dark:border-gray-700/50">{children}</td>,
          hr: () => <hr className="border-gray-200 dark:border-gray-700 my-2" />,
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
