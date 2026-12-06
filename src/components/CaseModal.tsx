import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  AtSign,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  Edit3,
  ExternalLink,
  FileText,
  History,
  Image as ImageIcon,
  Lock,
  MessageSquarePlus,
  Paperclip,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Users,
  Video,
  X,
} from 'lucide-react';
import { AttachmentImage } from './AttachmentImage.tsx';
import {
  deleteServerAttachment,
  formatFileSize,
  getAttachmentDownloadUrl,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_NOTE_ATTACHMENTS,
  summarizeAttachments,
  uploadNoteAttachment,
} from '../lib/attachments.ts';
import {
  buildCaseUrlFromCaseNo,
  DEFAULT_CASE_BASE_URL,
  getSafeCaseUrl,
  resolveCaseLinkDisplay,
} from '../lib/caseLink.ts';
import {
  createCaseDoc,
  createCaseEscalationDoc,
  createInternalNoteDoc,
  deleteCaseDoc,
  deleteCaseHistoryEntryDoc,
  deleteInternalNoteDoc,
  fetchInternalNoteEditLogs,
  formatActionErrorMessage,
  InternalNoteNotificationError,
  subscribeCaseAckHistory,
  subscribeCaseActivityLogs,
  subscribeCaseEscalationLogs,
  subscribeCaseInternalNotes,
  updateCaseDoc,
  updateInternalNoteDoc,
} from '../lib/firestoreService.ts';
import {
  detectActiveMentionQuery,
  filterCombinedMentionCandidates,
  getMentionTokensForTeam,
  getMentionTokensForUser,
  removeMentionTokensFromText,
  resolveMentionTargetsFromText,
  splitNoteContentWithMentions,
  type MentionCandidate,
} from '../lib/mentions.ts';
import {
  combineSlaDateAndTime,
  computeClosedCaseRetention,
  computeDefaultSlaDateTime,
  computeLiveSlaState,
  formatSlaDateTime,
  formatThaiDateTime,
  getSlaDueTimestampMs,
  hasExplicitSlaTime,
  normalizeSlaDateTimeInput,
  splitSlaDateAndTime,
  toLocalDateInput,
  toLocalTimeInput,
} from '../lib/sla.ts';
import type {
  AckHistoryEntry,
  CaseActivityActionType,
  CaseActivityChangeItem,
  CaseActivityLog,
  CaseEscalation,
  CaseEscalationLog,
  CaseItem,
  CaseStatus,
  InternalNote,
  InternalNoteEditLog,
  NoteAttachment,
  RoleLevel,
  Team,
  UserPublic,
} from '../types.ts';

interface CaseModalProps {
  open: boolean;
  editingCase: CaseItem | null;
  currentUser: UserPublic;
  nowMs: number;
  teams: Team[];
  assignableUsers: UserPublic[];
  allActiveUsers: UserPublic[];
  existingCases: CaseItem[];
  incomingEscalations: CaseEscalation[];
  rejectedEscalations: CaseEscalation[];
  onAcceptEscalation: (esc: CaseEscalation) => Promise<void>;
  onRejectEscalation: (esc: CaseEscalation, reason: string) => Promise<void>;
  onAcknowledgeRejectedEscalation: (esc: CaseEscalation) => Promise<void>;
  onSwitchToCase?: (item: CaseItem) => void;
  onClose: () => void;
}

type CaseModalTab = 'details' | 'history';
type HistoryFilter = 'all' | 'internal_note' | 'note_edit' | 'escalation' | 'sla' | 'case';

interface HistoryDeleteTarget {
  activityLogId?: string;
  legacyAckId?: string;
  legacyEditLogRef?: { noteId: string; logId: string };
  legacyEscalationLogId?: string;
}

interface UnifiedHistoryItem {
  id: string;
  category: 'case' | 'internal_note' | 'note_edit' | 'escalation' | 'sla';
  actionType?: CaseActivityActionType;
  timestampIso: string;
  timestampMs: number;
  title: string;
  actorLabel?: string;
  description?: string;
  badgeTone: 'blue' | 'indigo' | 'emerald' | 'rose' | 'red' | 'amber' | 'slate';
  changes?: CaseActivityChangeItem[];
  diffOldContent?: string;
  diffNewContent?: string;
  diffOldSla?: string;
  diffNewSla?: string;
  diffOldAttachments?: string;
  diffNewAttachments?: string;
  deletable?: boolean;
  deleteTarget?: HistoryDeleteTarget;
}

function formatActivityChangeValue(field: string, value: string): string {
  if (!value) return '';
  if (field === 'sla_due_at' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return formatSlaDateTime(value);
  }
  return value;
}

function getDefaultSlaDateTime(daysAhead = 0): string {
  return computeDefaultSlaDateTime(daysAhead, Date.now());
}

function shiftSlaDayKeepingTime(currentValue: string, daysAhead: number): string {
  const existingTime = hasExplicitSlaTime(currentValue) ? toLocalTimeInput(currentValue) : '';
  if (daysAhead === 0) {
    if (existingTime) {
      const todayCandidate = combineSlaDateAndTime(toLocalDateInput(Date.now()), existingTime);
      const parsedMs = getSlaDueTimestampMs(todayCandidate);
      if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
        return todayCandidate;
      }
    }
    return computeDefaultSlaDateTime(0, Date.now());
  }
  const target = new Date();
  target.setDate(target.getDate() + daysAhead);
  const datePart = toLocalDateInput(target);
  return combineSlaDateAndTime(datePart, existingTime || '18:00');
}

function shiftSlaMinutesFromNow(minutesAhead: number): string {
  const target = new Date(Date.now() + minutesAhead * 60_000);
  const datePart = toLocalDateInput(target);
  const timePart = toLocalTimeInput(target);
  return combineSlaDateAndTime(datePart, timePart);
}

function getShortRoleLabel(role: RoleLevel): string {
  switch (role) {
    case 'admin':
      return 'Admin';
    case 'tl':
      return 'TL';
    case 'agent':
      return 'Agent';
  }
}

function getAckLevelText(level: string): string {
  switch (level) {
    case 'overdue':
      return 'กดรับทราบเมื่อเกินวันครบกำหนด SLA';
    case 'due_today':
      return 'กดรับทราบเมื่อถึงวันครบกำหนด SLA';
    case 'due_reached':
      return 'กดรับทราบเมื่อถึง/เกินกำหนด SLA';
    default:
      return 'กดรับทราบแจ้งเตือน SLA';
  }
}

function computeOverdueStartIso(slaDueAt: string): string | null {
  const dateStr = toLocalDateInput(slaDueAt);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return null;
  // SLA becomes overdue at 00:00 of the day immediately after sla_due_at
  const overdueDate = new Date(y, m - 1, d + 1, 0, 0, 0, 0);
  return overdueDate.toISOString();
}

const INTERNAL_NOTE_SNIPPETS: string[] = [
  'ติดต่อแจ้งความคืบหน้าลูกค้าแล้ว รอข้อมูลเพิ่มเติม',
  'ตรวจสอบข้อมูลเรียบร้อย กำลังประสานงานทีมที่เกี่ยวข้อง',
  'ขอขยายเวลา SLA เพื่อตรวจสอบเชิงลึกเพิ่มเติม',
  'ดำเนินการแก้ไขให้ลูกค้าเรียบร้อย พร้อมปิดเคส',
];

export const CaseModal: React.FC<CaseModalProps> = ({
  open,
  editingCase,
  currentUser,
  nowMs,
  teams,
  assignableUsers,
  allActiveUsers,
  existingCases,
  incomingEscalations,
  rejectedEscalations,
  onAcceptEscalation,
  onRejectEscalation,
  onAcknowledgeRejectedEscalation,
  onSwitchToCase,
  onClose,
}) => {
  const activeCase = editingCase
    ? existingCases.find((c) => c.id === editingCase.id) ?? editingCase
    : null;
  const isNew = !activeCase;
  const isAdmin = currentUser.role === 'admin';
  const isTL = currentUser.role === 'tl';
  const canEditOriginalDetails = isNew || isAdmin;
  const canReassign = !isNew && (isAdmin || isTL);
  const canDeleteCase = !isNew && isAdmin;

  const [activeTab, setActiveTab] = useState<CaseModalTab>('details');
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const [historySortAsc, setHistorySortAsc] = useState(true);

  const [caseNo, setCaseNo] = useState('');
  const [caseUrl, setCaseUrl] = useState('');
  const [issueSummary, setIssueSummary] = useState('');
  const [details, setDetails] = useState('');
  const [status, setStatus] = useState<CaseStatus>('todo');
  const [slaDueInput, setSlaDueInput] = useState('');
  const [assigneeId, setAssigneeId] = useState<string>(currentUser.uid);
  const [teamId, setTeamId] = useState<string>(currentUser.team_id);

  const [ackHistory, setAckHistory] = useState<AckHistoryEntry[]>([]);
  const [escalationLogs, setEscalationLogs] = useState<CaseEscalationLog[]>([]);
  const [activityLogs, setActivityLogs] = useState<CaseActivityLog[]>([]);
  const [confirmDeleteHistoryId, setConfirmDeleteHistoryId] = useState<string | null>(null);
  const [deletingHistoryId, setDeletingHistoryId] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [caseSavedMsg, setCaseSavedMsg] = useState<string | null>(null);

  // Escalate states
  const [escalateTargetId, setEscalateTargetId] = useState('');
  const [escalateSearchQuery, setEscalateSearchQuery] = useState('');
  const [escalateDropdownOpen, setEscalateDropdownOpen] = useState(false);
  const [escalateActiveIdx, setEscalateActiveIdx] = useState(0);
  const [escalateNote, setEscalateNote] = useState('');
  const [escalateConfirming, setEscalateConfirming] = useState(false);
  const [escalateSubmitting, setEscalateSubmitting] = useState(false);
  const [escalateError, setEscalateError] = useState<string | null>(null);
  const [escalateSuccess, setEscalateSuccess] = useState<string | null>(null);
  const [inModalRejectOpen, setInModalRejectOpen] = useState(false);
  const [inModalRejectReason, setInModalRejectReason] = useState('');
  const [escalateActionBusy, setEscalateActionBusy] = useState(false);

  // Internal Note states
  const [notes, setNotes] = useState<InternalNote[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [editLogsByNote, setEditLogsByNote] = useState<Record<string, InternalNoteEditLog[]>>({});
  const [newNoteContent, setNewNoteContent] = useState('');
  const [newAttachments, setNewAttachments] = useState<NoteAttachment[]>([]);
  const [uploadingNewFiles, setUploadingNewFiles] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [adjustSla, setAdjustSla] = useState(false);
  const [noteNewSla, setNoteNewSla] = useState('');
  const [noteSubmitting, setNoteSubmitting] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  // Inline note edit & delete states
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteContent, setEditNoteContent] = useState('');
  const [editNoteSla, setEditNoteSla] = useState('');
  const [editAttachments, setEditAttachments] = useState<NoteAttachment[]>([]);
  const [uploadingEditFiles, setUploadingEditFiles] = useState(false);
  const [editUploadProgress, setEditUploadProgress] = useState(0);
  const [savingNoteEdit, setSavingNoteEdit] = useState(false);
  const [confirmDeleteNoteId, setConfirmDeleteNoteId] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<NoteAttachment | null>(null);
  const [newDragActive, setNewDragActive] = useState(false);
  const [editDragActive, setEditDragActive] = useState(false);
  const [mediaFallbackIds, setMediaFallbackIds] = useState<Record<string, boolean>>({});
  const [caseAttachments, setCaseAttachments] = useState<NoteAttachment[]>([]);
  const [uploadingCaseFiles, setUploadingCaseFiles] = useState(false);
  const [caseUploadProgress, setCaseUploadProgress] = useState(0);
  const [caseDragActive, setCaseDragActive] = useState(false);
  const adjustSlaRef = useRef(false);
  const [mentionMenu, setMentionMenu] = useState<{
    target: 'new' | 'edit';
    startIndex: number;
    endIndex: number;
    query: string;
  } | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);

  const caseFileInputRef = useRef<HTMLInputElement | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);
  const editFileInputRef = useRef<HTMLInputElement | null>(null);
  const newNoteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editNoteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const escalateInputRef = useRef<HTMLInputElement | null>(null);
  const escalateComboboxRef = useRef<HTMLDivElement | null>(null);

  const editingCaseId = editingCase?.id ?? null;

  // Initialize form when modal opens or switches case
  useEffect(() => {
    if (!open) return;
    setActiveTab('details');
    setHistoryFilter('all');
    setHistorySortAsc(true);
    setError(null);
    setCaseSavedMsg(null);
    setConfirmDelete(false);
    setConfirmDeleteHistoryId(null);
    setDeletingHistoryId(null);
    setHistoryError(null);
    setNoteError(null);
    setNewNoteContent('');
    setNewAttachments([]);
    setUploadingNewFiles(false);
    setUploadProgress(0);
    setAdjustSla(false);
    setEditingNoteId(null);
    setEditAttachments([]);
    setUploadingEditFiles(false);
    setEditUploadProgress(0);
    setUploadingCaseFiles(false);
    setCaseUploadProgress(0);
    setCaseDragActive(false);
    setConfirmDeleteNoteId(null);
    setPreviewImage(null);
    setNewDragActive(false);
    setEditDragActive(false);
    setMediaFallbackIds({});
    setMentionMenu(null);
    setMentionActiveIdx(0);
    setEscalateTargetId('');
    setEscalateSearchQuery('');
    setEscalateDropdownOpen(false);
    setEscalateActiveIdx(0);
    setEscalateNote('');
    setEscalateConfirming(false);
    setEscalateError(null);
    setEscalateSuccess(null);
    setInModalRejectOpen(false);
    setInModalRejectReason('');
    setEscalateActionBusy(false);

    if (editingCase) {
      const legacyUrl = !editingCase.case_url ? getSafeCaseUrl(editingCase.case_no) : null;
      setCaseNo(editingCase.case_no);
      setCaseUrl(
        editingCase.case_url?.trim() || legacyUrl || buildCaseUrlFromCaseNo(editingCase.case_no)
      );
      setIssueSummary(editingCase.issue_summary);
      setDetails(editingCase.details);
      setCaseAttachments(editingCase.attachments ?? []);
      setStatus(editingCase.status);
      const localDue = normalizeSlaDateTimeInput(editingCase.sla_due_at);
      setSlaDueInput(localDue);
      setNoteNewSla(localDue || getDefaultSlaDateTime(1));
      setAssigneeId(editingCase.assignee_id);
      setTeamId(editingCase.team_id);
    } else {
      setCaseNo('');
      setCaseUrl('');
      setIssueSummary('');
      setDetails('');
      setCaseAttachments([]);
      setStatus('todo');
      setSlaDueInput(getDefaultSlaDateTime(0));
      setNoteNewSla(getDefaultSlaDateTime(0));
      setAssigneeId(currentUser.uid);
      setTeamId(currentUser.team_id);
      setAckHistory([]);
      setEscalationLogs([]);
      setActivityLogs([]);
      setNotes([]);
      setEditLogsByNote({});
    }
  }, [open, editingCaseId, currentUser.uid]);

  useEffect(() => {
    adjustSlaRef.current = adjustSla;
  }, [adjustSla]);

  useEffect(() => {
    if (!open || editingCaseId) return;
    setTeamId(currentUser.team_id);
    setAssigneeId(currentUser.uid);
  }, [open, editingCaseId, currentUser.uid, currentUser.team_id]);

  // Subscribe to real-time SLA acknowledgment logs for the opened case
  useEffect(() => {
    if (!open || !editingCaseId) return;
    const unsub = subscribeCaseAckHistory(
      editingCaseId,
      (entries) => setAckHistory(entries),
      () => setAckHistory([])
    );
    return () => unsub();
  }, [open, editingCaseId]);

  // Keep SLA date & time synced if updated in real time while modal is open (without clobbering on adjustSla toggle)
  useEffect(() => {
    if (!open || !activeCase) return;
    const latestDue = normalizeSlaDateTimeInput(activeCase.sla_due_at);
    if (latestDue) {
      setSlaDueInput(latestDue);
      if (!adjustSlaRef.current) {
        setNoteNewSla(latestDue);
      }
    }
  }, [open, activeCase?.id, activeCase?.sla_due_at]);

  // Keep assignee/team synced if reassigned remotely while modal is open
  useEffect(() => {
    if (!open || !activeCase) return;
    setAssigneeId(activeCase.assignee_id);
    setTeamId(activeCase.team_id);
  }, [open, activeCase?.id, activeCase?.assignee_id, activeCase?.team_id]);

  // Keep status synced if updated externally (e.g., Dashboard quick action or colleague)
  useEffect(() => {
    if (!open || !activeCase) return;
    setStatus(activeCase.status);
  }, [open, activeCase?.id, activeCase?.status]);

  // Subscribe to real-time Internal Notes for the opened case
  useEffect(() => {
    if (!open || !editingCaseId) return;
    setLoadingNotes(true);
    const unsub = subscribeCaseInternalNotes(
      editingCaseId,
      (list) => {
        setNotes(list);
        setLoadingNotes(false);
      },
      (err) => {
        setNoteError(err.message || 'ไม่สามารถโหลด Internal Note ได้');
        setLoadingNotes(false);
      }
    );
    return () => unsub();
  }, [open, editingCaseId]);

  // Subscribe to real-time Escalation Logs for the opened case
  useEffect(() => {
    if (!open || !editingCaseId) return;
    const unsub = subscribeCaseEscalationLogs(
      editingCaseId,
      (logs) => setEscalationLogs(logs),
      () => setEscalationLogs([])
    );
    return () => unsub();
  }, [open, editingCaseId]);

  // Subscribe to real-time append-only Case Activity Audit Logs
  useEffect(() => {
    if (!open || !editingCaseId) {
      setActivityLogs([]);
      return;
    }
    const unsub = subscribeCaseActivityLogs(
      editingCaseId,
      (logs) => setActivityLogs(logs),
      (err) => setHistoryError(err.message || 'ไม่สามารถโหลดประวัติ History ได้')
    );
    return () => unsub();
  }, [open, editingCaseId]);

  // Load edit logs for edited notes
  const editedSignature = notes
    .filter((n) => n.is_edited)
    .map((n) => `${n.id}:${n.last_edit_log_id}`)
    .join('|');

  useEffect(() => {
    if (!open || !editingCaseId) return;
    const editedNotes = notes.filter((n) => n.is_edited);
    if (editedNotes.length === 0) {
      setEditLogsByNote({});
      return;
    }

    let cancelled = false;
    Promise.all(
      editedNotes.map(async (n) => {
        const logs = await fetchInternalNoteEditLogs(editingCaseId, n.id).catch(() => []);
        return [n.id, logs] as const;
      })
    ).then((pairs) => {
      if (cancelled) return;
      const map: Record<string, InternalNoteEditLog[]> = {};
      for (const [id, logs] of pairs) {
        map[id] = logs;
      }
      setEditLogsByNote(map);
    });

    return () => {
      cancelled = true;
    };
  }, [open, editingCaseId, editedSignature]);

  // Eligible Escalate recipients (all active users excluding self)
  const escalateRecipients = useMemo(() => {
    return allActiveUsers
      .filter((u) => u.uid !== currentUser.uid)
      .sort((a, b) => a.display_name.localeCompare(b.display_name, 'th'));
  }, [allActiveUsers, currentUser.uid]);

  const formatEscalateRecipientLabel = (u: UserPublic) =>
    `${u.display_name} (${u.position_name} · ${u.team_name})`;

  const filteredEscalateRecipients = useMemo(() => {
    const selected = escalateRecipients.find((u) => u.uid === escalateTargetId);
    const trimmed = escalateSearchQuery.trim();
    if (!trimmed || (selected && trimmed === formatEscalateRecipientLabel(selected))) {
      return escalateRecipients;
    }
    const q = trimmed.toLowerCase();
    return escalateRecipients.filter((u) => {
      const haystack = [u.display_name, u.username ?? '', u.position_name, u.team_name]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [escalateRecipients, escalateTargetId, escalateSearchQuery]);

  useEffect(() => {
    if (!escalateDropdownOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        escalateComboboxRef.current &&
        !escalateComboboxRef.current.contains(event.target as Node)
      ) {
        setEscalateDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [escalateDropdownOpen]);

  const pendingEscalationLog = useMemo(() => {
    if (!activeCase?.pending_escalation_id) return null;
    return escalationLogs.find((l) => l.id === activeCase.pending_escalation_id) ?? null;
  }, [activeCase?.pending_escalation_id, escalationLogs]);

  const incomingPendingForCase = useMemo(() => {
    if (!activeCase) return null;
    return incomingEscalations.find((e) => e.case_id === activeCase.id) ?? null;
  }, [activeCase, incomingEscalations]);

  const rejectedForCase = useMemo(() => {
    if (!activeCase) return null;
    return rejectedEscalations.find((e) => e.case_id === activeCase.id) ?? null;
  }, [activeCase, rejectedEscalations]);

  const duplicateExistingCase = useMemo(() => {
    if (!isNew) return null;
    const normNo = caseNo.trim().toLowerCase();
    const normUrl = caseUrl.trim().toLowerCase();
    if (!normNo && !normUrl) return null;
    return (
      existingCases.find((c) => {
        if (normNo && c.case_no.trim().toLowerCase() === normNo) return true;
        if (normUrl && (c.case_url ?? '').trim().toLowerCase() === normUrl) return true;
        return false;
      }) ?? null
    );
  }, [isNew, caseNo, caseUrl, existingCases]);

  const mentionCandidates = useMemo(() => {
    if (!mentionMenu) return [];
    return filterCombinedMentionCandidates(allActiveUsers, teams, mentionMenu.query, currentUser.uid);
  }, [allActiveUsers, teams, mentionMenu, currentUser.uid]);

  const newNoteMentionTargets = useMemo(
    () => resolveMentionTargetsFromText(newNoteContent, allActiveUsers, teams, currentUser.uid),
    [newNoteContent, allActiveUsers, teams, currentUser.uid]
  );

  const editNoteMentionTargets = useMemo(
    () => resolveMentionTargetsFromText(editNoteContent, allActiveUsers, teams, currentUser.uid),
    [editNoteContent, allActiveUsers, teams, currentUser.uid]
  );

  const caseMentionedTeams = useMemo(() => {
    if (!activeCase?.mentioned_team_ids || activeCase.mentioned_team_ids.length === 0) return [];
    return activeCase.mentioned_team_ids
      .map((tid) => teams.find((t) => t.id === tid))
      .filter((t): t is Team => Boolean(t));
  }, [activeCase?.mentioned_team_ids, teams]);

  const caseMentionedUsers = useMemo(() => {
    if (!activeCase?.mentioned_user_ids || activeCase.mentioned_user_ids.length === 0) return [];
    return activeCase.mentioned_user_ids
      .map((uid) => allActiveUsers.find((u) => u.uid === uid))
      .filter((u): u is UserPublic => Boolean(u));
  }, [activeCase?.mentioned_user_ids, allActiveUsers]);

  // Build unified chronological history timeline (case lifecycle, internal notes, edits, acks, SLA overdue, escalations)
  const todayDateKey = toLocalDateInput(nowMs);
  const timelineDayMs = useMemo(() => {
    if (!todayDateKey) return nowMs;
    const [y, m, d] = todayDateKey.split('-').map(Number);
    return y && m && d ? new Date(y, m - 1, d, 12, 0, 0).getTime() : nowMs;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [todayDateKey]);

  const unifiedHistory = useMemo<UnifiedHistoryItem[]>(() => {
    if (!activeCase) return [];
    const items: UnifiedHistoryItem[] = [];

    const editLogNoteIdByLogId = new Map<string, string>();
    for (const [noteId, logs] of Object.entries(editLogsByNote)) {
      for (const l of logs) {
        editLogNoteIdByLogId.set(l.id, noteId);
      }
    }
    const ackIdSet = new Set(ackHistory.map((a) => a.id));

    const loggedActionTypes = new Set<CaseActivityActionType>();
    const loggedAckIds = new Set<string>();
    const loggedNoteCreatedIds = new Set<string>();
    const loggedNoteEditIds = new Set<string>();
    const loggedEscEventKeys = new Set<string>();

    // 0. Append-only persistent Case Activity Audit Logs
    for (const log of activityLogs) {
      loggedActionTypes.add(log.action_type);
      if (log.action_type === 'sla_acknowledged' && log.source_ref_id) {
        loggedAckIds.add(log.source_ref_id);
      } else if (log.action_type === 'note_created' && log.source_ref_id) {
        loggedNoteCreatedIds.add(log.source_ref_id);
      } else if (log.action_type === 'note_edited' && log.source_ref_id) {
        loggedNoteEditIds.add(log.source_ref_id);
      } else if (log.action_type.startsWith('escalation_') && log.source_ref_id) {
        loggedEscEventKeys.add(`${log.action_type}:${log.source_ref_id}`);
      }

      let category: UnifiedHistoryItem['category'] = 'case';
      let badgeTone: UnifiedHistoryItem['badgeTone'] = 'slate';

      switch (log.action_type) {
        case 'case_created':
          category = 'case';
          badgeTone = 'slate';
          break;
        case 'status_changed': {
          category = 'case';
          const isClosed = log.changes.some(
            (c) => c.field === 'status' && c.new_value === 'ปิดเคสแล้ว'
          );
          badgeTone = isClosed ? 'emerald' : 'blue';
          break;
        }
        case 'assignee_changed':
          category = 'case';
          badgeTone = 'indigo';
          break;
        case 'case_edited':
          category = 'case';
          badgeTone = 'amber';
          break;
        case 'sla_changed':
          category = 'sla';
          badgeTone = 'blue';
          break;
        case 'sla_acknowledged':
          category = 'sla';
          badgeTone =
            log.title.includes('เกิน') || log.title.includes('ถึง') ? 'red' : 'amber';
          break;
        case 'note_created':
          category = 'internal_note';
          badgeTone = 'blue';
          break;
        case 'note_edited':
          category = 'note_edit';
          badgeTone = 'amber';
          break;
        case 'note_deleted':
          category = 'note_edit';
          badgeTone = 'rose';
          break;
        case 'escalation_sent':
          category = 'escalation';
          badgeTone = 'indigo';
          break;
        case 'escalation_accepted':
          category = 'escalation';
          badgeTone = 'emerald';
          break;
        case 'escalation_rejected':
          category = 'escalation';
          badgeTone = 'rose';
          break;
        case 'escalation_reject_acked':
          category = 'escalation';
          badgeTone = 'slate';
          break;
      }

      const deleteTarget: HistoryDeleteTarget = { activityLogId: log.id };
      if (log.action_type === 'sla_acknowledged' && log.source_ref_id && ackIdSet.has(log.source_ref_id)) {
        deleteTarget.legacyAckId = log.source_ref_id;
      }
      if (log.action_type === 'note_edited' && log.source_ref_id) {
        const mappedNoteId = editLogNoteIdByLogId.get(log.source_ref_id);
        if (mappedNoteId) {
          deleteTarget.legacyEditLogRef = { noteId: mappedNoteId, logId: log.source_ref_id };
        }
      }

      items.push({
        id: `act-${log.id}`,
        category,
        actionType: log.action_type,
        timestampIso: log.created_at,
        timestampMs: new Date(log.created_at).getTime() || 0,
        title: log.title,
        actorLabel: `${log.actor_name} (${getShortRoleLabel(log.actor_role)})`,
        description: log.summary || undefined,
        badgeTone,
        changes: log.changes,
        deletable: true,
        deleteTarget,
      });
    }

    // 1. SLA Overdue computed milestone indicator (system state indicator)
    const overdueStartIso = computeOverdueStartIso(activeCase.sla_due_at);
    if (overdueStartIso) {
      const overdueStartMs = new Date(overdueStartIso).getTime();
      const liveState = computeLiveSlaState(activeCase.sla_due_at, activeCase.status, timelineDayMs);
      const resolvedAfterOverdue =
        activeCase.status === 'done' &&
        activeCase.resolved_at &&
        new Date(activeCase.resolved_at).getTime() >= overdueStartMs;

      if (liveState === 'overdue' || resolvedAfterOverdue) {
        items.push({
          id: `sla-overdue-${activeCase.sla_due_at}`,
          category: 'sla',
          timestampIso: overdueStartIso,
          timestampMs: overdueStartMs,
          title: 'เคสเกินกำหนด SLA',
          description: `ครบกำหนด ${formatSlaDateTime(activeCase.sla_due_at)} — ระบบเปลี่ยนสถานะเป็นเกิน SLA`,
          badgeTone: 'red',
          deletable: false,
        });
      }
    }

    // 2. Legacy fallbacks ONLY for historical cases created before persistent activity_logs existed
    if (!activeCase.activity_logs_initialized) {
      if (!loggedActionTypes.has('case_created')) {
        const creator = allActiveUsers.find((u) => u.uid === activeCase.created_by);
        const createdMs = new Date(activeCase.created_at).getTime() || 0;
        const createdDescParts = [
          `รายละเอียดปัญหา: ${activeCase.issue_summary} · กำหนด SLA ${formatSlaDateTime(activeCase.sla_due_at)}`,
        ];
        if ((activeCase.attachments ?? []).length > 0) {
          createdDescParts.push(`ไฟล์แนบเริ่มต้น: ${summarizeAttachments(activeCase.attachments)}`);
        }
        items.push({
          id: `case-created-${activeCase.id}`,
          category: 'case',
          timestampIso: activeCase.created_at,
          timestampMs: createdMs,
          title: 'เปิดเคสใหม่ในระบบ',
          actorLabel: creator
            ? `${creator.display_name} (${getShortRoleLabel(creator.role)}) · ทีม ${activeCase.team_name}`
            : `ทีม ${activeCase.team_name}`,
          description: createdDescParts.join('\n'),
          badgeTone: 'slate',
          deletable: false,
        });
      }

      if (activeCase.status === 'done' && activeCase.resolved_at && !loggedActionTypes.has('status_changed')) {
        const createdMs = new Date(activeCase.created_at).getTime() || 0;
        const resolvedMs = new Date(activeCase.resolved_at).getTime() || createdMs + 1;
        items.push({
          id: `case-resolved-${activeCase.id}-${activeCase.resolved_at}`,
          category: 'case',
          timestampIso: activeCase.resolved_at,
          timestampMs: resolvedMs,
          title: 'ปิดเคสสำเร็จแล้ว',
          actorLabel: `${activeCase.assignee_name} (${activeCase.team_name})`,
          description: 'สถานะถูกเปลี่ยนเป็น ปิดเคสแล้ว (เริ่มนับเวลาเก็บข้อมูล 15 วัน)',
          badgeTone: 'emerald',
          deletable: false,
        });
      }

      for (const ack of ackHistory) {
        if (loggedAckIds.has(ack.id)) continue;
        const ms = new Date(ack.ack_at).getTime() || 0;
        const isOverdueAck = ack.ack_level === 'overdue' || ack.ack_level === 'due_reached';
        items.push({
          id: `ack-${ack.id}`,
          category: 'sla',
          timestampIso: ack.ack_at,
          timestampMs: ms,
          title: getAckLevelText(ack.ack_level),
          actorLabel: ack.user_name,
          description: ack.note ? `หมายเหตุ: ${ack.note}` : undefined,
          badgeTone: isOverdueAck ? 'red' : 'amber',
          deletable: true,
          deleteTarget: { legacyAckId: ack.id },
        });
      }

      for (const note of notes) {
        if (loggedNoteCreatedIds.has(note.id)) continue;
        const noteCreatedMs = new Date(note.created_at).getTime() || 0;
        const noteEditLogs = editLogsByNote[note.id] ?? [];
        const oldestEdit =
          noteEditLogs.length > 0 ? noteEditLogs[noteEditLogs.length - 1] : undefined;

        const initialContent = oldestEdit ? oldestEdit.old_content : note.content;
        const initialNewSla = oldestEdit ? oldestEdit.old_sla_due_at : note.new_sla_due_at;
        const initialAttachmentsSummary =
          oldestEdit && oldestEdit.old_attachments_summary !== undefined
            ? oldestEdit.old_attachments_summary === 'ไม่มีไฟล์แนบ'
              ? ''
              : oldestEdit.old_attachments_summary
            : (note.attachments ?? []).length > 0
              ? summarizeAttachments(note.attachments)
              : '';

        const descParts: string[] = [];
        if (initialContent) {
          descParts.push(initialContent);
        }
        if (note.sla_changed && note.previous_sla_due_at && initialNewSla) {
          descParts.push(
            `ปรับ SLA: ${formatSlaDateTime(note.previous_sla_due_at)} → ${formatSlaDateTime(initialNewSla)}`
          );
        }
        if (initialAttachmentsSummary) {
          descParts.push(`ไฟล์แนบ: ${initialAttachmentsSummary}`);
        }
        if (note.mentioned_team_ids && note.mentioned_team_ids.length > 0) {
          const mentionedTeamNames = note.mentioned_team_ids
            .map((tid) => teams.find((t) => t.id === tid)?.name)
            .filter((name): name is string => Boolean(name));
          if (mentionedTeamNames.length > 0) {
            descParts.push(`แท็กทีม: ${mentionedTeamNames.map((n) => `@${n}`).join(', ')}`);
          }
        }
        if (note.mentioned_user_ids && note.mentioned_user_ids.length > 0) {
          const mentionedNames = note.mentioned_user_ids
            .map((uid) => allActiveUsers.find((u) => u.uid === uid)?.display_name)
            .filter((name): name is string => Boolean(name));
          if (mentionedNames.length > 0) {
            descParts.push(`แท็กผู้ร่วมงาน: ${mentionedNames.map((n) => `@${n}`).join(', ')}`);
          }
        }

        items.push({
          id: `note-create-${note.id}`,
          category: 'internal_note',
          timestampIso: note.created_at,
          timestampMs: noteCreatedMs,
          title: note.sla_changed
            ? 'บันทึก Internal Note พร้อมปรับ SLA'
            : 'บันทึก Internal Note',
          actorLabel: `${note.author_name} (${getShortRoleLabel(note.author_role)})`,
          description: descParts.length > 0 ? descParts.join('\n') : undefined,
          badgeTone: 'blue',
          deletable: false,
        });
      }

      for (const logs of Object.values(editLogsByNote)) {
        for (const log of logs) {
          if (loggedNoteEditIds.has(log.id)) continue;
          const ms = new Date(log.edited_at).getTime() || 0;
          const hasAttachmentDiff =
            (log.old_attachments_summary !== undefined || log.new_attachments_summary !== undefined) &&
            log.old_attachments_summary !== log.new_attachments_summary;
          items.push({
            id: `note-edit-${log.id}`,
            category: 'note_edit',
            timestampIso: log.edited_at,
            timestampMs: ms,
            title: 'แก้ไขข้อมูล Internal Note',
            actorLabel: `${log.editor_name} (${getShortRoleLabel(log.editor_role)})`,
            badgeTone: 'amber',
            diffOldContent: log.old_content !== log.new_content ? log.old_content : undefined,
            diffNewContent: log.old_content !== log.new_content ? log.new_content : undefined,
            diffOldSla: log.old_sla_due_at !== log.new_sla_due_at ? log.old_sla_due_at : undefined,
            diffNewSla: log.old_sla_due_at !== log.new_sla_due_at ? log.new_sla_due_at : undefined,
            diffOldAttachments: hasAttachmentDiff ? log.old_attachments_summary : undefined,
            diffNewAttachments: hasAttachmentDiff ? log.new_attachments_summary : undefined,
            deletable: true,
            deleteTarget: { legacyEditLogRef: { noteId: log.note_id, logId: log.id } },
          });
        }
      }

      for (const esc of escalationLogs) {
        const createdMs = new Date(esc.created_at).getTime() || 0;
        if (!loggedEscEventKeys.has(`escalation_sent:${esc.id}`)) {
          items.push({
            id: `esc-send-${esc.id}`,
            category: 'escalation',
            timestampIso: esc.created_at,
            timestampMs: createdMs,
            title: `ส่งต่อเคส (Escalate) → ${esc.to_user_name}`,
            actorLabel: `${esc.from_user_name} (${esc.from_team_name}) → ${esc.to_user_name} (${esc.to_team_name})`,
            description: esc.note ? `หมายเหตุ: ${esc.note}` : undefined,
            badgeTone: 'indigo',
            deletable: esc.status !== 'pending',
            deleteTarget: esc.status !== 'pending' ? { legacyEscalationLogId: esc.id } : undefined,
          });
        }

        if (esc.status === 'accepted' && !loggedEscEventKeys.has(`escalation_accepted:${esc.id}`)) {
          const updatedMs = new Date(esc.updated_at).getTime() || createdMs + 1;
          items.push({
            id: `esc-acc-${esc.id}`,
            category: 'escalation',
            timestampIso: esc.updated_at,
            timestampMs: updatedMs,
            title: `ตอบรับเคส (Accepted)`,
            actorLabel: `${esc.to_user_name} (${esc.to_team_name})`,
            description: `รับเคสจาก ${esc.from_user_name} เข้าดูแลต่อเรียบร้อยแล้ว`,
            badgeTone: 'emerald',
            deletable: true,
            deleteTarget: { legacyEscalationLogId: esc.id },
          });
        } else if (esc.status === 'rejected') {
          const updatedMs = new Date(esc.updated_at).getTime() || createdMs + 1;
          if (!loggedEscEventKeys.has(`escalation_rejected:${esc.id}`)) {
            items.push({
              id: `esc-rej-${esc.id}`,
              category: 'escalation',
              timestampIso: esc.updated_at,
              timestampMs: updatedMs,
              title: `ปฏิเสธรับเคส (Reject) — ส่งกลับต้นทาง`,
              actorLabel: `${esc.to_user_name} (${esc.to_team_name}) → ${esc.from_user_name}`,
              description: esc.reject_reason
                ? `เหตุผลการส่งคืน: ${esc.reject_reason}`
                : 'เคสถูกส่งกลับให้ผู้ส่งเดิมดูแลต่อ',
              badgeTone: 'rose',
              deletable: true,
              deleteTarget: { legacyEscalationLogId: esc.id },
            });
          }

          if (esc.sender_ack_done && esc.sender_ack_at && !loggedEscEventKeys.has(`escalation_reject_acked:${esc.id}`)) {
            const ackMs = new Date(esc.sender_ack_at).getTime() || updatedMs + 1;
            items.push({
              id: `esc-sender-ack-${esc.id}`,
              category: 'escalation',
              timestampIso: esc.sender_ack_at,
              timestampMs: ackMs,
              title: 'ต้นทางรับทราบการส่งคืน (Reject Acknowledged)',
              actorLabel: `${esc.from_user_name} (${esc.from_team_name})`,
              description: 'ผู้ส่งต้นทางกดรับทราบการ Reject คืนเคสเรียบร้อยแล้ว',
              badgeTone: 'slate',
              deletable: true,
              deleteTarget: { legacyEscalationLogId: esc.id },
            });
          }
        }
      }
    }

    items.sort((a, b) =>
      historySortAsc ? a.timestampMs - b.timestampMs : b.timestampMs - a.timestampMs
    );
    return items;
  }, [activeCase, activityLogs, allActiveUsers, teams, ackHistory, notes, editLogsByNote, escalationLogs, historySortAsc, timelineDayMs]);

  const filteredHistory = useMemo(() => {
    if (historyFilter === 'all') return unifiedHistory;
    return unifiedHistory.filter((item) => item.category === historyFilter);
  }, [unifiedHistory, historyFilter]);

  if (!open) return null;

  const setQuickSlaDays = (daysAhead: number) => {
    setSlaDueInput((prev) => shiftSlaDayKeepingTime(prev, daysAhead));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCaseSavedMsg(null);
    setSubmitting(true);

    try {
      if (isNew) {
        const normalizedSla = normalizeSlaDateTimeInput(slaDueInput);
        if (!normalizedSla || !hasExplicitSlaTime(normalizedSla)) {
          setError('กรุณาระบุวันและเวลาครบกำหนด SLA ให้ครบถ้วน');
          setSubmitting(false);
          return;
        }
        await createCaseDoc(
          currentUser,
          {
            case_no: caseNo,
            case_url: buildCaseUrlFromCaseNo(caseNo),
            issue_summary: issueSummary,
            details,
            status,
            sla_due_at: normalizedSla,
          },
          existingCases
        );
        onClose();
        return;
      }

      if (!activeCase) return;

      const selectedTeam = teams.find((t) => t.id === teamId);
      const selectedAssignee = assignableUsers.find((u) => u.uid === assigneeId);

      if (canReassign && !assigneeId) {
        setError('กรุณาเลือกผู้รับเรื่องที่เปิดใช้งานอยู่ในระบบ');
        setSubmitting(false);
        return;
      }

      if (isAdmin) {
        if (uploadingCaseFiles) {
          setError('กรุณารอให้อัปโหลดไฟล์แนบเสร็จสิ้นก่อนบันทึกการแก้ไข');
          setSubmitting(false);
          return;
        }
        const normalizedSla = normalizeSlaDateTimeInput(slaDueInput);
        const allowLegacyDateOnly =
          !hasExplicitSlaTime(activeCase.sla_due_at) &&
          toLocalDateInput(activeCase.sla_due_at) === normalizedSla;
        if (!normalizedSla || (!hasExplicitSlaTime(normalizedSla) && !allowLegacyDateOnly)) {
          setError('กรุณาระบุวันและเวลาครบกำหนด SLA ให้ครบถ้วน');
          setSubmitting(false);
          return;
        }
        const prevCaseAttIds = new Set((activeCase.attachments ?? []).map((a) => a.id));
        const nextCaseAttIds = new Set(caseAttachments.map((a) => a.id));
        const removedCaseAttIds = Array.from(prevCaseAttIds).filter((id) => !nextCaseAttIds.has(id));

        await updateCaseDoc(
          currentUser,
          activeCase,
          {
            case_no: caseNo,
            case_url: caseUrl.trim() || buildCaseUrlFromCaseNo(caseNo),
            issue_summary: issueSummary,
            details,
            attachments: caseAttachments,
            status,
            sla_due_at: normalizedSla,
            ...(selectedTeam ? { team_id: selectedTeam.id, team_name: selectedTeam.name } : {}),
            ...(selectedAssignee
              ? { assignee_id: selectedAssignee.uid, assignee_name: selectedAssignee.display_name }
              : {}),
          },
          existingCases
        );
        for (const removedId of removedCaseAttIds) {
          void deleteServerAttachment(activeCase.id, removedId);
        }
        onClose();
      } else {
        await updateCaseDoc(
          currentUser,
          activeCase,
          {
            status,
            ...(canReassign && selectedTeam
              ? { team_id: selectedTeam.id, team_name: selectedTeam.name }
              : {}),
            ...(canReassign && selectedAssignee
              ? { assignee_id: selectedAssignee.uid, assignee_name: selectedAssignee.display_name }
              : {}),
          },
          existingCases
        );
        setCaseSavedMsg('อัปเดตสถานะเคสเรียบร้อยแล้ว');
      }
    } catch (err) {
      setError(formatActionErrorMessage(err, 'ไม่สามารถบันทึกข้อมูลเคสได้'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!activeCase || !isAdmin) return;
    setSubmitting(true);
    try {
      await deleteCaseDoc(activeCase.id);
      onClose();
    } catch (err) {
      setError(formatActionErrorMessage(err, 'ไม่สามารถลบเคสได้'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSelectEscalateRecipient = (user: UserPublic) => {
    setEscalateTargetId(user.uid);
    setEscalateSearchQuery(formatEscalateRecipientLabel(user));
    setEscalateDropdownOpen(false);
    setEscalateActiveIdx(0);
    setEscalateError(null);
    setEscalateSuccess(null);
  };

  const handleClearEscalateRecipient = () => {
    setEscalateTargetId('');
    setEscalateSearchQuery('');
    setEscalateDropdownOpen(true);
    setEscalateActiveIdx(0);
    setEscalateError(null);
    setEscalateSuccess(null);
    requestAnimationFrame(() => {
      escalateInputRef.current?.focus();
    });
  };

  const handleInitiateEscalate = () => {
    setEscalateError(null);
    setEscalateSuccess(null);
    if (!escalateTargetId) {
      setEscalateError('กรุณาพิมพ์ค้นหาและเลือกรายชื่อผู้รับเรื่องที่ต้องการส่งต่อเคส');
      setEscalateDropdownOpen(true);
      escalateInputRef.current?.focus();
      return;
    }
    setEscalateDropdownOpen(false);
    setEscalateConfirming(true);
  };

  const handleConfirmEscalate = async () => {
    if (!activeCase) return;
    const targetUser = escalateRecipients.find((u) => u.uid === escalateTargetId);
    if (!targetUser) {
      setEscalateError('ไม่พบข้อมูลผู้รับเรื่องที่เลือก');
      setEscalateConfirming(false);
      return;
    }

    setEscalateError(null);
    setEscalateSubmitting(true);
    try {
      await createCaseEscalationDoc(currentUser, activeCase, targetUser, escalateNote);
      setEscalateConfirming(false);
      setEscalateTargetId('');
      setEscalateSearchQuery('');
      setEscalateDropdownOpen(false);
      setEscalateActiveIdx(0);
      setEscalateNote('');
      setEscalateSuccess(
        `ส่งต่อเคสไปยัง ${targetUser.display_name} (${targetUser.team_name}) แล้ว กำลังรอผู้รับเรื่องกด Accepted`
      );
    } catch (err) {
      setEscalateError(formatActionErrorMessage(err, 'ไม่สามารถส่งต่อเคสได้'));
      setEscalateConfirming(false);
    } finally {
      setEscalateSubmitting(false);
    }
  };

  const handleInModalAccept = async (esc: CaseEscalation) => {
    setEscalateError(null);
    setEscalateSuccess(null);
    setEscalateActionBusy(true);
    try {
      await onAcceptEscalation(esc);
      setEscalateSuccess('ตอบรับเคส (Accepted) เรียบร้อยแล้ว');
    } catch (err) {
      setEscalateError(formatActionErrorMessage(err, 'ไม่สามารถตอบรับเคสได้'));
    } finally {
      setEscalateActionBusy(false);
    }
  };

  const handleInModalConfirmReject = async (esc: CaseEscalation) => {
    setEscalateError(null);
    setEscalateSuccess(null);
    setEscalateActionBusy(true);
    try {
      await onRejectEscalation(esc, inModalRejectReason);
      setInModalRejectOpen(false);
      setInModalRejectReason('');
      setEscalateSuccess(
        `Reject เคสส่งกลับไปยัง ${esc.from_user_name} แล้ว ระบบกำลังแจ้งเตือนต้นทาง`
      );
    } catch (err) {
      setEscalateError(formatActionErrorMessage(err, 'ไม่สามารถ Reject ส่งคืนเคสได้'));
    } finally {
      setEscalateActionBusy(false);
    }
  };

  const handleInModalAckRejected = async (esc: CaseEscalation) => {
    setEscalateError(null);
    setEscalateSuccess(null);
    setEscalateActionBusy(true);
    try {
      await onAcknowledgeRejectedEscalation(esc);
      setEscalateSuccess('บันทึกการรับทราบเคสที่ถูก Reject ส่งคืนเรียบร้อยแล้ว');
    } catch (err) {
      setEscalateError(formatActionErrorMessage(err, 'ไม่สามารถรับทราบการส่งคืนได้'));
    } finally {
      setEscalateActionBusy(false);
    }
  };

  const handleCancelAndClose = () => {
    if (activeCase) {
      for (const att of newAttachments) {
        void deleteServerAttachment(activeCase.id, att.id);
      }
      if (editingNoteId) {
        const editedNote = notes.find((n) => n.id === editingNoteId);
        const origIds = new Set((editedNote?.attachments ?? []).map((a) => a.id));
        for (const att of editAttachments) {
          if (!origIds.has(att.id)) {
            void deleteServerAttachment(activeCase.id, att.id);
          }
        }
      }
      const savedCaseAttIds = new Set((activeCase.attachments ?? []).map((a) => a.id));
      for (const att of caseAttachments) {
        if (!savedCaseAttIds.has(att.id)) {
          void deleteServerAttachment(activeCase.id, att.id);
        }
      }
    }
    setNewAttachments([]);
    setEditAttachments([]);
    setEditingNoteId(null);
    onClose();
  };

  const uploadFilesForTarget = async (files: FileList | File[], target: 'new' | 'edit' | 'case') => {
    const uploadCaseId = activeCase?.id;
    if (!uploadCaseId) return;
    const selected = Array.from(files);
    if (selected.length === 0) return;

    const setTargetError = target === 'case' ? setError : setNoteError;
    const currentList =
      target === 'case' ? caseAttachments : target === 'new' ? newAttachments : editAttachments;
    if (currentList.length + selected.length > MAX_NOTE_ATTACHMENTS) {
      const remaining = Math.max(0, MAX_NOTE_ATTACHMENTS - currentList.length);
      const scopeLabel = target === 'case' ? 'รายละเอียดเคส' : '1 Internal Note';
      setTargetError(
        remaining > 0
          ? `แนบไฟล์ได้สูงสุด ${MAX_NOTE_ATTACHMENTS} ไฟล์ต่อ ${scopeLabel} (เลือกเพิ่มได้อีก ${remaining} ไฟล์)`
          : `แนบไฟล์ครบ ${MAX_NOTE_ATTACHMENTS} ไฟล์แล้ว`
      );
      return;
    }

    for (const file of selected) {
      if (file.size === 0) {
        setTargetError(`ไฟล์ "${file.name}" มีขนาด 0 ไบต์ ไม่สามารถอัปโหลดได้`);
        return;
      }
      if (file.size > MAX_ATTACHMENT_SIZE_BYTES) {
        setTargetError(`ไฟล์ "${file.name}" มีขนาดใหญ่เกิน 50 MB`);
        return;
      }
    }

    setTargetError(null);
    if (target === 'case') {
      setUploadingCaseFiles(true);
      setCaseUploadProgress(0);
    } else if (target === 'new') {
      setUploadingNewFiles(true);
      setUploadProgress(0);
    } else {
      setUploadingEditFiles(true);
      setEditUploadProgress(0);
    }

    try {
      for (let i = 0; i < selected.length; i += 1) {
        const file = selected[i];
        const att = await uploadNoteAttachment(uploadCaseId, file, (pct) => {
          const overall = Math.round(((i + pct / 100) / selected.length) * 100);
          if (target === 'case') {
            setCaseUploadProgress(overall);
          } else if (target === 'new') {
            setUploadProgress(overall);
          } else {
            setEditUploadProgress(overall);
          }
        });
        if (target === 'case') {
          setCaseAttachments((prev) => [...prev, att]);
        } else if (target === 'new') {
          setNewAttachments((prev) => [...prev, att]);
        } else {
          setEditAttachments((prev) => [...prev, att]);
        }
      }
    } catch (err) {
      setTargetError(formatActionErrorMessage(err, 'ไม่สามารถอัปโหลดไฟล์แนบได้'));
    } finally {
      if (target === 'case') {
        setUploadingCaseFiles(false);
        setCaseUploadProgress(0);
      } else if (target === 'new') {
        setUploadingNewFiles(false);
        setUploadProgress(0);
      } else {
        setUploadingEditFiles(false);
        setEditUploadProgress(0);
      }
    }
  };

  const handleNotePaste = (
    e: React.ClipboardEvent<HTMLTextAreaElement>,
    target: 'new' | 'edit' | 'case'
  ) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void uploadFilesForTarget(files, target);
    }
  };

  const handleNoteDrop = (e: React.DragEvent<HTMLElement>, target: 'new' | 'edit' | 'case') => {
    e.preventDefault();
    e.stopPropagation();
    if (target === 'case') {
      setCaseDragActive(false);
    } else if (target === 'new') {
      setNewDragActive(false);
    } else {
      setEditDragActive(false);
    }
    const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      void uploadFilesForTarget(dropped, target);
    }
  };

  const handleRemoveCaseAttachment = (attachmentId: string) => {
    setCaseAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
  };

  const handleRemoveNewAttachment = (attachmentId: string) => {
    setNewAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
    if (activeCase) {
      void deleteServerAttachment(activeCase.id, attachmentId);
    }
  };

  const handleRemoveEditAttachment = (attachmentId: string) => {
    setEditAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
  };

  const syncMentionMenu = (
    target: 'new' | 'edit',
    value: string,
    caretPos: number | null | undefined
  ) => {
    const pos = typeof caretPos === 'number' ? caretPos : value.length;
    const detected = detectActiveMentionQuery(value, pos);
    if (detected) {
      setMentionMenu({ target, ...detected });
      setMentionActiveIdx(0);
    } else {
      setMentionMenu((prev) => (prev?.target === target ? null : prev));
    }
  };

  const handleInsertMention = (target: 'new' | 'edit', candidate: MentionCandidate) => {
    const textarea = target === 'new' ? newNoteTextareaRef.current : editNoteTextareaRef.current;
    const currentValue = target === 'new' ? newNoteContent : editNoteContent;
    const setValue = target === 'new' ? setNewNoteContent : setEditNoteContent;

    const start =
      mentionMenu?.target === target
        ? mentionMenu.startIndex
        : (textarea?.selectionStart ?? currentValue.length);
    const end =
      mentionMenu?.target === target
        ? mentionMenu.endIndex
        : (textarea?.selectionEnd ?? currentValue.length);

    const before = currentValue.slice(0, start);
    const after = currentValue.slice(end);
    const prefixSpace = before.length > 0 && !/[\s(\[{]$/.test(before) ? ' ' : '';
    const suffixSpace = after.length > 0 && /^\s/.test(after) ? '' : ' ';
    const mentionLabel =
      candidate.kind === 'team' ? candidate.team.name : candidate.user.display_name;
    const inserted = `${prefixSpace}@${mentionLabel}${suffixSpace}`;
    const nextValue = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;

    setValue(nextValue);
    setMentionMenu(null);
    setMentionActiveIdx(0);

    requestAnimationFrame(() => {
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleTriggerMentionButton = (target: 'new' | 'edit') => {
    const textarea = target === 'new' ? newNoteTextareaRef.current : editNoteTextareaRef.current;
    const currentValue = target === 'new' ? newNoteContent : editNoteContent;
    const setValue = target === 'new' ? setNewNoteContent : setEditNoteContent;

    const selStart = textarea?.selectionStart ?? currentValue.length;
    const selEnd = textarea?.selectionEnd ?? currentValue.length;
    const before = currentValue.slice(0, selStart);
    const after = currentValue.slice(selEnd);
    const prefix = before.length > 0 && !/[\s(\[{]$/.test(before) ? ' @' : '@';
    const nextValue = `${before}${prefix}${after}`;
    const atPos = before.length + prefix.length - 1;
    const nextCaret = atPos + 1;

    setValue(nextValue);
    setMentionMenu({
      target,
      startIndex: atPos,
      endIndex: nextCaret,
      query: '',
    });
    setMentionActiveIdx(0);

    requestAnimationFrame(() => {
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleRemoveMentionedUser = (target: 'new' | 'edit', user: UserPublic) => {
    const tokens = getMentionTokensForUser(user);
    if (target === 'new') {
      setNewNoteContent((prev) => removeMentionTokensFromText(prev, tokens));
    } else {
      setEditNoteContent((prev) => removeMentionTokensFromText(prev, tokens));
    }
    setMentionMenu((prev) => (prev?.target === target ? null : prev));
  };

  const handleRemoveMentionedTeam = (target: 'new' | 'edit', team: Team) => {
    const tokens = getMentionTokensForTeam(team);
    if (target === 'new') {
      setNewNoteContent((prev) => removeMentionTokensFromText(prev, tokens));
    } else {
      setEditNoteContent((prev) => removeMentionTokensFromText(prev, tokens));
    }
    setMentionMenu((prev) => (prev?.target === target ? null : prev));
  };

  const handleMentionKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    target: 'new' | 'edit'
  ) => {
    if (mentionMenu?.target !== target || mentionCandidates.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setMentionActiveIdx((prev) => (prev + 1) % mentionCandidates.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setMentionActiveIdx(
        (prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length
      );
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const chosen =
        mentionCandidates[Math.min(mentionActiveIdx, mentionCandidates.length - 1)];
      if (chosen) {
        handleInsertMention(target, chosen);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setMentionMenu(null);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCase || uploadingNewFiles) return;
    setNoteError(null);
    setNoteSubmitting(true);
    try {
      await createInternalNoteDoc(currentUser, activeCase, {
        content: newNoteContent,
        adjustSla,
        newSlaDueAt: adjustSla ? noteNewSla : undefined,
        attachments: newAttachments,
        mentionedUserIds: newNoteMentionTargets.users.map((u) => u.uid),
        mentionedTeamIds: newNoteMentionTargets.teams.map((t) => t.id),
      });
      setNewNoteContent('');
      setNewAttachments([]);
      setAdjustSla(false);
      setMentionMenu(null);
      setMentionActiveIdx(0);
    } catch (err) {
      if (err instanceof InternalNoteNotificationError || (err as { noteSaved?: boolean })?.noteSaved) {
        setNewNoteContent('');
        setNewAttachments([]);
        setAdjustSla(false);
        setMentionMenu(null);
        setMentionActiveIdx(0);
      }
      setNoteError(formatActionErrorMessage(err, 'ไม่สามารถบันทึก Internal Note ได้'));
    } finally {
      setNoteSubmitting(false);
    }
  };

  const startEditNote = (note: InternalNote) => {
    setNoteError(null);
    setConfirmDeleteNoteId(null);
    setMentionMenu(null);
    setMentionActiveIdx(0);
    setEditingNoteId(note.id);
    setEditNoteContent(note.content);
    setEditNoteSla(normalizeSlaDateTimeInput(note.new_sla_due_at));
    setEditAttachments(note.attachments ?? []);
  };

  const cancelEditNote = (note: InternalNote) => {
    if (activeCase) {
      const originalIds = new Set((note.attachments ?? []).map((a) => a.id));
      for (const att of editAttachments) {
        if (!originalIds.has(att.id)) {
          void deleteServerAttachment(activeCase.id, att.id);
        }
      }
    }
    setEditingNoteId(null);
    setEditAttachments([]);
    setMentionMenu((prev) => (prev?.target === 'edit' ? null : prev));
  };

  const handleSaveEditNote = async (note: InternalNote) => {
    if (!activeCase || uploadingEditFiles) return;
    setNoteError(null);
    setSavingNoteEdit(true);
    try {
      await updateInternalNoteDoc(currentUser, activeCase, note, {
        content: editNoteContent,
        newSlaDueAt: note.sla_changed ? editNoteSla : undefined,
        attachments: editAttachments,
        mentionedUserIds: editNoteMentionTargets.users.map((u) => u.uid),
        mentionedTeamIds: editNoteMentionTargets.teams.map((t) => t.id),
      });
      setEditingNoteId(null);
      setEditAttachments([]);
      setMentionMenu((prev) => (prev?.target === 'edit' ? null : prev));
    } catch (err) {
      if (err instanceof InternalNoteNotificationError || (err as { noteSaved?: boolean })?.noteSaved) {
        setEditingNoteId(null);
        setEditAttachments([]);
        setMentionMenu((prev) => (prev?.target === 'edit' ? null : prev));
      }
      setNoteError(formatActionErrorMessage(err, 'ไม่สามารถแก้ไข Internal Note ได้'));
    } finally {
      setSavingNoteEdit(false);
    }
  };

  const handleDeleteNote = async (note: InternalNote) => {
    if (!activeCase || !isAdmin) return;
    setNoteError(null);
    setSavingNoteEdit(true);
    try {
      await deleteInternalNoteDoc(currentUser, activeCase.id, note);
      setConfirmDeleteNoteId(null);
    } catch (err) {
      setNoteError(formatActionErrorMessage(err, 'ไม่สามารถลบ Internal Note ได้'));
    } finally {
      setSavingNoteEdit(false);
    }
  };

  const handleDeleteHistoryItem = async (item: UnifiedHistoryItem) => {
    if (!activeCase || !isAdmin || !item.deletable || !item.deleteTarget) return;
    setHistoryError(null);
    setDeletingHistoryId(item.id);
    try {
      await deleteCaseHistoryEntryDoc(currentUser, activeCase.id, item.deleteTarget);
      setConfirmDeleteHistoryId(null);
    } catch (err) {
      setHistoryError(formatActionErrorMessage(err, 'ไม่สามารถลบรายการ Log ใน History ได้'));
    } finally {
      setDeletingHistoryId(null);
    }
  };

  const displayTeamName = isNew ? currentUser.team_name : activeCase.team_name;
  const displayAssigneeName = isNew ? currentUser.display_name : activeCase.assignee_name;
  const selectedEscalateTarget = escalateRecipients.find((u) => u.uid === escalateTargetId);
  const activeCaseLink =
    !isNew && activeCase
      ? resolveCaseLinkDisplay(activeCase.case_no, activeCase.case_url)
      : null;
  const closedRetention =
    !isNew && activeCase
      ? computeClosedCaseRetention(
          activeCase.resolved_at || activeCase.updated_at,
          activeCase.status,
          nowMs
        )
      : null;

  const renderMentionDropdown = (target: 'new' | 'edit') => {
    if (mentionMenu?.target !== target) return null;
    return (
      <div
        role="listbox"
        aria-label="เลือกทีมหรือเพื่อนร่วมงานเพื่อ @แท็ก"
        className="absolute left-0 right-0 top-full mt-1 z-30 rounded-lg border border-slate-200 bg-white shadow-lg overflow-hidden"
      >
        <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1 font-medium text-slate-700">
            <AtSign className="w-3 h-3 text-indigo-600" />
            <span>เลือกทีมหรือเพื่อนร่วมงานเพื่อ @แท็ก</span>
          </span>
          <span className="hidden sm:inline">↑↓ เลือก · Enter ยืนยัน · Esc ปิด</span>
        </div>
        {mentionCandidates.length === 0 ? (
          <div className="px-3 py-3 text-xs text-slate-500 text-center">
            ไม่พบทีมหรือเพื่อนร่วมงานที่ตรงกับ &quot;{mentionMenu.query}&quot;
          </div>
        ) : (
          <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
            {mentionCandidates.map((candidate, idx) => {
              const isHighlighted = idx === mentionActiveIdx;
              if (candidate.kind === 'team') {
                const isOtherTeam = activeCase ? candidate.team.id !== activeCase.team_id : false;
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleInsertMention(target, candidate);
                    }}
                    onMouseEnter={() => setMentionActiveIdx(idx)}
                    className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                      isHighlighted ? 'bg-teal-50 text-teal-950' : 'bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-teal-100 text-teal-700 shrink-0">
                        <Users className="w-3.5 h-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-semibold text-slate-900 truncate">
                            ทีม {candidate.team.name}
                          </span>
                          <span className="inline-flex items-center rounded bg-teal-100 px-1.5 py-0.2 text-[10px] font-semibold text-teal-800 shrink-0">
                            ทีม
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">
                          สมาชิกในทีม {candidate.memberCount} คน · @{candidate.team.id}
                        </div>
                      </div>
                    </div>
                    {isOtherTeam && (
                      <span className="inline-flex items-center rounded bg-teal-100 px-1.5 py-0.5 text-[10px] font-medium text-teal-800 shrink-0">
                        ดึงทั้งทีมเข้าเคส
                      </span>
                    )}
                  </button>
                );
              }

              const user = candidate.user;
              const isOtherTeam = activeCase ? user.team_id !== activeCase.team_id : false;
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleInsertMention(target, candidate);
                  }}
                  onMouseEnter={() => setMentionActiveIdx(idx)}
                  className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                    isHighlighted ? 'bg-indigo-50 text-indigo-950' : 'bg-white hover:bg-slate-50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-semibold text-slate-900 truncate">
                        {user.display_name}
                      </span>
                      {user.username && (
                        <span className="text-[11px] font-mono text-slate-400 truncate">
                          @{user.username}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {user.position_name} · {user.team_name}
                    </div>
                  </div>
                  {isOtherTeam && (
                    <span className="inline-flex items-center rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-800 shrink-0">
                      ดึงข้ามทีมเข้าเคส
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderMentionedPreviewBar = (
    targets: { users: UserPublic[]; teams: Team[] },
    target: 'new' | 'edit'
  ) => {
    const { users: mentionedUsers, teams: mentionedTeams } = targets;
    if (mentionedUsers.length === 0 && mentionedTeams.length === 0) return null;

    const hasOtherTeam = activeCase
      ? mentionedTeams.some((t) => t.id !== activeCase.team_id) ||
        mentionedUsers.some((u) => u.team_id !== activeCase.team_id)
      : false;

    const summaryParts: string[] = [];
    if (mentionedTeams.length > 0) {
      summaryParts.push(`ทีม ${mentionedTeams.length} ทีม`);
    }
    if (mentionedUsers.length > 0) {
      summaryParts.push(`ผู้ร่วมงาน ${mentionedUsers.length} คน`);
    }

    return (
      <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-indigo-900">
          <span className="inline-flex items-center gap-1 font-semibold">
            <AtSign className="w-3 h-3 text-indigo-700" />
            <span>
              แท็ก {summaryParts.join(' · ')} — จะเด้งแจ้งเตือนกระดิ่งมุมขวาบนทันที
            </span>
          </span>
          {hasOtherTeam && (
            <span className="text-indigo-700 font-medium">
              + ดึงสมาชิกต่างทีมเข้าดูเคสนี้ได้ทันที
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {mentionedTeams.map((t) => {
            const memberCount = allActiveUsers.filter(
              (u) => u.team_id === t.id && u.is_active
            ).length;
            return (
              <span
                key={`team-${t.id}`}
                className="inline-flex items-center gap-1 rounded-md border border-teal-200 bg-white px-2 py-0.5 text-xs text-teal-900"
              >
                <Users className="w-3 h-3 text-teal-700 shrink-0" />
                <span className="font-medium">@ทีม {t.name}</span>
                <span className="text-[11px] text-slate-500">({memberCount} คน)</span>
                <button
                  type="button"
                  onClick={() => handleRemoveMentionedTeam(target, t)}
                  title={`นำแท็กทีม @${t.name} ออก`}
                  className="rounded p-0.5 text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })}
          {mentionedUsers.map((u) => (
            <span
              key={`user-${u.uid}`}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-white px-2 py-0.5 text-xs text-indigo-900"
            >
              <span className="font-medium">@{u.display_name}</span>
              <span className="text-[11px] text-slate-500">({u.team_name})</span>
              <button
                type="button"
                onClick={() => handleRemoveMentionedUser(target, u)}
                title={`นำแท็ก @${u.display_name} ออก`}
                className="rounded p-0.5 text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      </div>
    );
  };

  const renderAttachmentGallery = (attachments: NoteAttachment[]) => {
    if (attachments.length === 0) return null;
    const imageAttachments = attachments.filter((a) => a.kind === 'image');
    const videoAttachments = attachments.filter((a) => a.kind === 'video');
    const fileAttachments = attachments.filter((a) => a.kind === 'file');

    return (
      <div className="space-y-2.5 pt-1">
        {/* Images Grid */}
        {imageAttachments.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {imageAttachments.map((att) => (
              <div
                key={att.id}
                className="group relative rounded-lg border border-slate-200 bg-slate-50 overflow-hidden"
              >
                <AttachmentImage
                  attachment={att}
                  variant="gallery"
                  onOpenPreview={() => setPreviewImage(att)}
                  className="w-full h-36 object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                />
                <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-white border-t border-slate-200 text-[11px]">
                  <span className="inline-flex items-center gap-1 text-slate-700 truncate">
                    <ImageIcon className="w-3 h-3 text-blue-600 shrink-0" />
                    <span className="truncate">{att.name}</span>
                  </span>
                  <a
                    href={getAttachmentDownloadUrl(att)}
                    download={att.name}
                    className="inline-flex items-center gap-1 text-blue-700 hover:text-blue-900 font-medium shrink-0"
                    title="ดาวน์โหลดภาพ"
                  >
                    <Download className="w-3 h-3" />
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Videos List */}
        {videoAttachments.length > 0 && (
          <div className="space-y-2">
            {videoAttachments.map((att) => (
              <div
                key={att.id}
                className="rounded-lg border border-slate-200 bg-slate-50 overflow-hidden"
              >
                {mediaFallbackIds[att.id] ? (
                  <div className="px-4 py-6 text-center text-xs text-slate-600 bg-slate-100">
                    เบราว์เซอร์ไม่รองรับการเล่นไฟล์วิดีโอรูปแบบนี้โดยตรง สามารถกด &quot;ดาวน์โหลด&quot; เพื่อเปิดดูได้
                  </div>
                ) : (
                  <video
                    src={att.url}
                    controls
                    preload="metadata"
                    playsInline
                    onError={() =>
                      setMediaFallbackIds((prev) => ({
                        ...prev,
                        [att.id]: true,
                      }))
                    }
                    className="w-full max-h-72 bg-slate-950"
                  />
                )}
                <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border-t border-slate-200 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <Video className="w-3.5 h-3.5 text-indigo-700 shrink-0" />
                    <span className="font-medium text-slate-800 truncate">{att.name}</span>
                    <span className="text-[11px] font-mono text-slate-500 shrink-0">
                      ({formatFileSize(att.size_bytes)})
                    </span>
                  </div>
                  <a
                    href={getAttachmentDownloadUrl(att)}
                    download={att.name}
                    className="inline-flex items-center gap-1 text-blue-700 hover:text-blue-900 font-medium shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>ดาวน์โหลด</span>
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Generic Files List */}
        {fileAttachments.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {fileAttachments.map((att) => (
              <a
                key={att.id}
                href={getAttachmentDownloadUrl(att)}
                download={att.name}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-blue-50/50 hover:border-blue-300 px-3 py-2 transition-colors"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded bg-white border border-slate-200 flex items-center justify-center shrink-0">
                    <FileText className="w-4 h-4 text-slate-600" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-800 truncate">{att.name}</div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      {formatFileSize(att.size_bytes)}
                    </div>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 shrink-0">
                  <Download className="w-3.5 h-3.5" />
                  <span>ดาวน์โหลด</span>
                </span>
              </a>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="case-modal-title"
    >
      <div className="w-full max-w-3xl max-h-[92vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 id="case-modal-title" className="text-base font-semibold text-slate-900">
                {isNew ? 'เปิดเคสใหม่ (To-Do Case)' : 'รายละเอียดเคส (To-Do Case)'}
              </h2>
              {activeCaseLink &&
                (activeCaseLink.url ? (
                  <a
                    href={activeCaseLink.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="คลิกเพื่อเปิดลิงก์เคส"
                    className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 hover:bg-blue-100 px-2.5 py-0.5 font-mono text-xs font-semibold text-blue-700 transition-colors"
                  >
                    <span>{activeCaseLink.label}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                ) : (
                  <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 px-2.5 py-0.5 font-mono text-xs font-semibold text-slate-700">
                    {activeCaseLink.label}
                  </span>
                ))}
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              {isNew
                ? 'ทีมและผู้รับเรื่องถูกผูกอัตโนมัติตามบัญชีที่เข้าสู่ระบบ'
                : `อัปเดตล่าสุด ${formatThaiDateTime(activeCase.updated_at)}`}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCancelAndClose}
            aria-label="ปิดหน้าต่าง"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs for Existing Case */}
        {!isNew && activeCase && (
          <div className="px-6 border-b border-slate-200 bg-slate-50 flex items-center gap-6 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('details')}
              className={`py-3 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                activeTab === 'details'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              รายละเอียดเคส &amp; Internal Note
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`inline-flex items-center gap-1.5 py-3 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                activeTab === 'history'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>History ({unifiedHistory.length})</span>
            </button>
          </div>
        )}

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {(isNew || activeTab === 'details') && (
            <>
              {/* Case Form */}
              <form onSubmit={handleSubmit} className="space-y-4">
                {error && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                    {error}
                  </div>
                )}
                {caseSavedMsg && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-700">
                    {caseSavedMsg}
                  </div>
                )}

                {/* Account-bound Team & Assignee Info */}
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-semibold text-slate-700">ข้อมูลผู้รับผิดชอบเคส</span>
                    {!canReassign && (
                      <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                        <Lock className="w-3 h-3" />
                        <span>อ้างอิงจากบัญชีที่เข้าสู่ระบบ</span>
                      </span>
                    )}
                  </div>

                  {canReassign && activeCase ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">ทีม / แผนก</label>
                        <select
                          value={teamId}
                          onChange={(e) => {
                            const nextTeam = e.target.value;
                            setTeamId(nextTeam);
                            const firstMember = assignableUsers.find((u) => u.team_id === nextTeam);
                            setAssigneeId(firstMember ? firstMember.uid : '');
                          }}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          {!teams.some((t) => t.id === teamId) && teamId && (
                            <option value={teamId}>{activeCase.team_name || teamId}</option>
                          )}
                          {teams.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">ผู้รับเรื่อง</label>
                        <select
                          value={assigneeId}
                          onChange={(e) => {
                            const nextUserId = e.target.value;
                            setAssigneeId(nextUserId);
                            const found = assignableUsers.find((u) => u.uid === nextUserId);
                            if (found) setTeamId(found.team_id);
                          }}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          {assigneeId === '' && (
                            <option value="">-- ทีมนี้ยังไม่มีสมาชิกที่เปิดใช้งาน --</option>
                          )}
                          {assigneeId !== '' && !assignableUsers.some((u) => u.uid === assigneeId) && (
                            <option value={assigneeId}>
                              {activeCase.assignee_name || assigneeId} (บัญชีเดิม)
                            </option>
                          )}
                          {assignableUsers.map((u) => (
                            <option key={u.uid} value={u.uid}>
                              {u.display_name} ({u.team_name})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                      <div>
                        <div className="text-xs text-slate-500">ทีม / แผนก</div>
                        <div className="mt-0.5 font-medium text-slate-900">{displayTeamName}</div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-500">ผู้รับเรื่อง</div>
                        <div className="mt-0.5 font-medium text-slate-900">{displayAssigneeName}</div>
                      </div>
                    </div>
                  )}

                  {!isNew && (caseMentionedTeams.length > 0 || caseMentionedUsers.length > 0) && (
                    <div className="mt-3 pt-3 border-t border-slate-200/80 flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-indigo-800 mr-1">
                        <AtSign className="w-3.5 h-3.5 shrink-0" />
                        <span>ผู้มีส่วนร่วมผ่าน @Mention:</span>
                      </span>
                      {caseMentionedTeams.map((t) => (
                        <span
                          key={`case-team-${t.id}`}
                          className="inline-flex items-center gap-1 rounded-md border border-teal-200 bg-teal-50 px-2 py-0.5 text-xs text-teal-900"
                        >
                          <Users className="w-3 h-3 text-teal-700 shrink-0" />
                          <span className="font-medium">ทีม {t.name}</span>
                        </span>
                      ))}
                      {caseMentionedUsers.map((u) => (
                        <span
                          key={`case-user-${u.uid}`}
                          className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs text-indigo-900"
                        >
                          <span className="font-medium">{u.display_name}</span>
                          <span className="text-[11px] text-indigo-600">({u.team_name})</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {closedRetention && activeCase && (
                  <div
                    className={`rounded-lg border px-4 py-3 flex items-start gap-2.5 text-xs ${
                      closedRetention.isExpired
                        ? 'border-red-200 bg-red-50 text-red-800'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    }`}
                  >
                    <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <div className="font-semibold">
                        เคสปิดสำเร็จแล้ว · {closedRetention.countdownText}
                      </div>
                      <div className="opacity-90">
                        ปิดเคสเมื่อ {formatThaiDateTime(activeCase.resolved_at || activeCase.updated_at)} ·
                        ระบบจะเก็บข้อมูลไว้ 15 วันก่อนลบอัตโนมัติ (หากปรับสถานะกลับมาดำเนินการ จะหยุดนับและเริ่มนับ 15 วันใหม่เมื่อปิดเคสอีกครั้ง)
                      </div>
                    </div>
                  </div>
                )}

                {canEditOriginalDetails ? (
                  <>
                    {duplicateExistingCase && (
                      <div
                        role="status"
                        className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <div className="min-w-0">
                            <div className="font-semibold">
                              พบเคสที่เลขเคสหรือลิงก์ซ้ำในระบบแล้ว ({duplicateExistingCase.case_no})
                            </div>
                            <div className="text-amber-800 truncate mt-0.5">
                              {duplicateExistingCase.issue_summary} · ทีม{' '}
                              {duplicateExistingCase.team_name} ({duplicateExistingCase.assignee_name})
                            </div>
                          </div>
                        </div>
                        {onSwitchToCase && (
                          <button
                            type="button"
                            onClick={() => onSwitchToCase(duplicateExistingCase)}
                            className="rounded-lg border border-amber-400 bg-white hover:bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-900 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            เปิดดูเคสนี้
                          </button>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label htmlFor="case-no" className="block text-sm font-medium text-slate-700 mb-1.5">
                          เลขเคส <span className="text-red-600">*</span>
                        </label>
                        <input
                          id="case-no"
                          type="text"
                          required
                          value={caseNo}
                          onChange={(e) => {
                            const nextNo = e.target.value;
                            setCaseNo(nextNo);
                            setCaseUrl(buildCaseUrlFromCaseNo(nextNo));
                          }}
                          placeholder="เช่น CASE-2026-001 หรือหมายเลขทิกเก็ต"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>

                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <label htmlFor="case-url" className="block text-sm font-medium text-slate-700">
                            ลิงก์เคส (URL){' '}
                            <span className="text-xs font-normal text-slate-500">(เติมอัตโนมัติ)</span>
                          </label>
                          {getSafeCaseUrl(caseUrl) && (
                            <a
                              href={getSafeCaseUrl(caseUrl)!}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline shrink-0"
                            >
                              <ExternalLink className="w-3 h-3 shrink-0" />
                              <span>เปิดลิงก์เคส</span>
                            </a>
                          )}
                        </div>
                        {caseUrl && !caseUrl.startsWith(DEFAULT_CASE_BASE_URL) ? (
                          <input
                            id="case-url"
                            type="text"
                            readOnly
                            value={caseUrl}
                            className="w-full rounded-lg border border-slate-300 bg-slate-50 px-3.5 py-2 text-sm font-mono text-slate-700 focus:outline-none"
                          />
                        ) : (
                          <div className="flex items-center rounded-lg border border-slate-300 bg-slate-50 overflow-hidden">
                            <span
                              title={DEFAULT_CASE_BASE_URL}
                              className="bg-slate-100 border-r border-slate-200 px-2.5 py-2 text-xs font-mono text-slate-600 shrink-0 max-w-[60%] truncate select-all"
                            >
                              {DEFAULT_CASE_BASE_URL}
                            </span>
                            <input
                              id="case-url"
                              type="text"
                              readOnly
                              value={caseNo.trim()}
                              placeholder="เลขเคส"
                              className="w-full min-w-0 bg-transparent px-2.5 py-2 text-sm font-mono text-slate-900 focus:outline-none"
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    <div>
                      <label htmlFor="issue-summary" className="block text-sm font-medium text-slate-700 mb-1.5">
                        รายละเอียดปัญหา (หัวข้อเคส) <span className="text-red-600">*</span>
                      </label>
                      <input
                        id="issue-summary"
                        type="text"
                        required
                        value={issueSummary}
                        onChange={(e) => setIssueSummary(e.target.value)}
                        placeholder="สรุปปัญหาที่พบ เช่น ร้านค้าไม่สามารถอัปเดตเมนูได้ / ระบบชำระเงินค้าง"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                      <div className="md:col-span-7">
                        <label htmlFor="sla-due-date" className="block text-sm font-medium text-slate-700 mb-1.5">
                          SLA (วันและเวลาครบกำหนด) <span className="text-red-600">*</span>
                        </label>
                        {(() => {
                          const { date: slaDatePart } = splitSlaDateAndTime(slaDueInput, '');
                          const slaTimePart = hasExplicitSlaTime(slaDueInput)
                            ? toLocalTimeInput(slaDueInput)
                            : '';
                          const requireExplicitTime =
                            isNew || !activeCase || hasExplicitSlaTime(activeCase.sla_due_at);
                          return (
                            <>
                              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                                <input
                                  id="sla-due-date"
                                  type="date"
                                  required
                                  value={slaDatePart}
                                  onChange={(e) => {
                                    const nextDate = e.target.value;
                                    setSlaDueInput(
                                      nextDate
                                        ? combineSlaDateAndTime(nextDate, slaTimePart || '18:00')
                                        : ''
                                    );
                                  }}
                                  className="sm:col-span-7 w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                                />
                                <input
                                  id="sla-due-time"
                                  aria-label="เวลาครบกำหนด SLA"
                                  type="time"
                                  required={requireExplicitTime}
                                  value={slaTimePart}
                                  onChange={(e) => {
                                    const nextTime = e.target.value;
                                    const baseDate = slaDatePart || toLocalDateInput(Date.now());
                                    setSlaDueInput(combineSlaDateAndTime(baseDate, nextTime));
                                  }}
                                  className="sm:col-span-5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                                />
                              </div>
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setQuickSlaDays(0)}
                                  className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 py-1 text-xs text-slate-600 whitespace-nowrap cursor-pointer"
                                >
                                  วันนี้
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setQuickSlaDays(1)}
                                  className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 py-1 text-xs text-slate-600 whitespace-nowrap cursor-pointer"
                                >
                                  พรุ่งนี้
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setQuickSlaDays(2)}
                                  className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 py-1 text-xs text-slate-600 whitespace-nowrap cursor-pointer"
                                >
                                  +2 วัน
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setQuickSlaDays(3)}
                                  className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 py-1 text-xs text-slate-600 whitespace-nowrap cursor-pointer"
                                >
                                  +3 วัน
                                </button>
                                <span aria-hidden="true" className="text-slate-300 self-center">|</span>
                                <button
                                  type="button"
                                  onClick={() => setSlaDueInput(shiftSlaMinutesFromNow(30))}
                                  className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2 py-1 text-xs text-blue-700 whitespace-nowrap cursor-pointer"
                                >
                                  +30 นาที
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setSlaDueInput(shiftSlaMinutesFromNow(60))}
                                  className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2 py-1 text-xs text-blue-700 whitespace-nowrap cursor-pointer"
                                >
                                  +1 ชม.
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setSlaDueInput(shiftSlaMinutesFromNow(120))}
                                  className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2 py-1 text-xs text-blue-700 whitespace-nowrap cursor-pointer"
                                >
                                  +2 ชม.
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSlaDueInput(
                                      combineSlaDateAndTime(
                                        slaDatePart || toLocalDateInput(Date.now()),
                                        '18:00'
                                      )
                                    )
                                  }
                                  className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 py-1 text-xs text-slate-600 whitespace-nowrap cursor-pointer"
                                >
                                  18:00 น.
                                </button>
                              </div>
                              <p className="mt-1.5 text-[11px] text-slate-500">
                                ระบบจะส่งแจ้งเตือนในแอปและ Lark เมื่อถึงวันและเวลาที่ตั้งไว้
                              </p>
                            </>
                          );
                        })()}
                      </div>

                      <div className="md:col-span-5">
                        <label htmlFor="case-status" className="block text-sm font-medium text-slate-700 mb-1.5">
                          สถานะงาน
                        </label>
                        <select
                          id="case-status"
                          value={status}
                          onChange={(e) => setStatus(e.target.value as CaseStatus)}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value="todo">รอดำเนินการ (To Do)</option>
                          <option value="in_progress">กำลังดำเนินการ (In Progress)</option>
                          <option value="done">ปิดเคสแล้ว (Done)</option>
                        </select>
                      </div>
                    </div>

                    {isNew ? (
                      <div>
                        <label htmlFor="case-details" className="block text-sm font-medium text-slate-700 mb-1.5">
                          รายละเอียดเพิ่มเติม / บันทึกเริ่มต้น
                        </label>
                        <textarea
                          id="case-details"
                          rows={3}
                          value={details}
                          onChange={(e) => setDetails(e.target.value)}
                          placeholder="บันทึกรายละเอียดเพิ่มเติมหรือขั้นตอนการตรวจสอบ (สามารถแนบภาพและไฟล์เพิ่มเติมได้ที่ Internal Note หลังเปิดเคสแล้ว)"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>
                    ) : (
                      <div
                        onDragOver={(e) => {
                          e.preventDefault();
                          if (!caseDragActive) setCaseDragActive(true);
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setCaseDragActive(false);
                          }
                        }}
                        onDrop={(e) => handleNoteDrop(e, 'case')}
                        className={`rounded-lg border p-3.5 space-y-3 transition-colors ${
                          caseDragActive
                            ? 'border-blue-500 bg-blue-50/60'
                            : 'border-slate-200 bg-slate-50/70'
                        }`}
                      >
                        <div>
                          <label htmlFor="case-details" className="block text-sm font-medium text-slate-700 mb-1.5">
                            รายละเอียดเพิ่มเติม / บันทึกเริ่มต้น
                          </label>
                          <textarea
                            id="case-details"
                            rows={3}
                            value={details}
                            onChange={(e) => setDetails(e.target.value)}
                            onPaste={(e) => handleNotePaste(e, 'case')}
                            placeholder="บันทึกรายละเอียดเพิ่มเติม ขั้นตอนการตรวจสอบ หรือวางภาพหน้าจอ (Ctrl+V) / ลากไฟล์มาวาง..."
                            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                        </div>

                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <input
                              ref={caseFileInputRef}
                              type="file"
                              multiple
                              accept="image/*,video/*,.png,.jpg,.jpeg,.gif,.webp,.bmp,.avif,.heic,.heif,.mp4,.mov,.m4v,.webm,.ogv,.ogg,.mkv,.avi,.3gp,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.zip,.rar,.ppt,.pptx"
                              className="hidden"
                              onChange={(e) => {
                                const picked = e.target.files ? Array.from(e.target.files) : [];
                                e.target.value = '';
                                if (picked.length > 0) {
                                  void uploadFilesForTarget(picked, 'case');
                                }
                              }}
                            />
                            <button
                              type="button"
                              disabled={
                                uploadingCaseFiles || caseAttachments.length >= MAX_NOTE_ATTACHMENTS
                              }
                              onClick={() => caseFileInputRef.current?.click()}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors cursor-pointer"
                            >
                              <Paperclip className="w-3.5 h-3.5 text-blue-700" />
                              <span>แนบภาพ / วิดีโอ / ไฟล์</span>
                            </button>
                            <span className="text-[11px] text-slate-500">
                              สูงสุด {MAX_NOTE_ATTACHMENTS} ไฟล์ · ไม่เกิน 50 MB/ไฟล์ · วางภาพ Ctrl+V หรือลากวางได้
                            </span>
                          </div>

                          {uploadingCaseFiles && (
                            <div className="rounded-lg border border-blue-200 bg-white px-3 py-2 space-y-1">
                              <div className="flex items-center justify-between text-xs text-blue-800">
                                <span>กำลังอัปโหลดไฟล์แนบ...</span>
                                <span className="font-mono tabular-nums">{caseUploadProgress}%</span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-blue-100 overflow-hidden">
                                <div
                                  className="h-full bg-blue-600 transition-all duration-150"
                                  style={{ width: `${caseUploadProgress}%` }}
                                />
                              </div>
                            </div>
                          )}

                          {caseAttachments.length > 0 && (
                            <div className="space-y-2">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {caseAttachments.map((att) => (
                                  <div
                                    key={att.id}
                                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2"
                                  >
                                    <div className="flex items-center gap-2.5 min-w-0">
                                      {att.kind === 'image' ? (
                                        <button
                                          type="button"
                                          onClick={() => setPreviewImage(att)}
                                          title={`คลิกเพื่อดูภาพ: ${att.name}`}
                                          className="shrink-0 cursor-pointer"
                                        >
                                          <AttachmentImage
                                            attachment={att}
                                            variant="thumb"
                                            className="w-10 h-10 rounded object-cover border border-slate-200"
                                          />
                                        </button>
                                      ) : att.kind === 'video' ? (
                                        <div className="w-10 h-10 rounded bg-indigo-50 border border-indigo-200 flex items-center justify-center shrink-0">
                                          <Video className="w-4 h-4 text-indigo-700" />
                                        </div>
                                      ) : (
                                        <div className="w-10 h-10 rounded bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
                                          <FileText className="w-4 h-4 text-slate-600" />
                                        </div>
                                      )}
                                      <div className="min-w-0">
                                        <div className="text-xs font-medium text-slate-800 truncate">
                                          {att.name}
                                        </div>
                                        <div className="text-[11px] text-slate-500 font-mono">
                                          {formatFileSize(att.size_bytes)}
                                        </div>
                                      </div>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveCaseAttachment(att.id)}
                                      title="ลบไฟล์แนบนี้"
                                      className="rounded p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer shrink-0"
                                    >
                                      <X className="w-4 h-4" />
                                    </button>
                                  </div>
                                ))}
                              </div>
                              {renderAttachmentGallery(caseAttachments)}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  /* Read-only original details for Agent & TL */
                  <div className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                        <Lock className="w-3.5 h-3.5 text-slate-400" />
                        <span>รายละเอียดเคสที่บันทึกไว้ก่อนหน้า</span>
                      </span>
                      <span className="text-xs text-slate-400">
                        อัปเดตข้อมูลหรือปรับ SLA ได้ที่ Internal Note ด้านล่าง
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <div>
                        <div className="text-xs text-slate-500">เลขเคส</div>
                        {activeCaseLink?.url ? (
                          <a
                            href={activeCaseLink.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-0.5 inline-flex items-center gap-1.5 font-mono text-sm font-semibold text-blue-700 hover:text-blue-900 hover:underline"
                          >
                            <span>{activeCaseLink.label}</span>
                            <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                          </a>
                        ) : (
                          <div className="mt-0.5 font-mono font-semibold text-slate-900">
                            {activeCaseLink?.label ?? activeCase.case_no}
                          </div>
                        )}
                      </div>
                      <div>
                        <div className="text-xs text-slate-500">SLA (วันและเวลาครบกำหนดปัจจุบัน)</div>
                        <div className="mt-0.5 font-mono font-semibold text-blue-700">
                          {formatSlaDateTime(activeCase.sla_due_at)}
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="text-xs text-slate-500">หัวข้อปัญหา</div>
                      <div className="mt-0.5 text-sm font-medium text-slate-900">{activeCase.issue_summary}</div>
                    </div>

                    {activeCase.details && (
                      <div>
                        <div className="text-xs text-slate-500">รายละเอียดเพิ่มเติม</div>
                        <div className="mt-1 rounded-md bg-slate-50 border border-slate-100 px-3 py-2 text-xs text-slate-700 whitespace-pre-wrap leading-relaxed">
                          {activeCase.details}
                        </div>
                      </div>
                    )}

                    {(activeCase.attachments ?? []).length > 0 && (
                      <div>
                        <div className="text-xs text-slate-500 mb-1">
                          ไฟล์แนบเริ่มต้น ({(activeCase.attachments ?? []).length})
                        </div>
                        {renderAttachmentGallery(activeCase.attachments ?? [])}
                      </div>
                    )}

                    <div className="pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                      <div className="sm:w-64">
                        <label htmlFor="case-status" className="block text-xs font-medium text-slate-600 mb-1">
                          สถานะงาน
                        </label>
                        <select
                          id="case-status"
                          value={status}
                          onChange={(e) => setStatus(e.target.value as CaseStatus)}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value="todo">รอดำเนินการ (To Do)</option>
                          <option value="in_progress">กำลังดำเนินการ (In Progress)</option>
                          <option value="done">ปิดเคสแล้ว (Done)</option>
                        </select>
                      </div>
                      <button
                        type="submit"
                        disabled={submitting}
                        className="rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 px-4 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {submitting
                          ? 'กำลังบันทึก...'
                          : canReassign
                            ? 'บันทึกสถานะ / ผู้รับเรื่อง'
                            : 'บันทึกสถานะงาน'}
                      </button>
                    </div>
                  </div>
                )}

                {(isNew || isAdmin) && (
                  <div className="border-t border-slate-200 pt-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      {canDeleteCase && !confirmDelete && (
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 px-3 py-2 text-xs font-medium text-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>ลบเคสนี้</span>
                        </button>
                      )}
                      {canDeleteCase && confirmDelete && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={handleDelete}
                            className="rounded-lg bg-red-600 hover:bg-red-700 px-3 py-2 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
                          >
                            ยืนยันการลบ
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(false)}
                            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                          >
                            ยกเลิก
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-3 ml-auto">
                      <button
                        type="button"
                        onClick={handleCancelAndClose}
                        className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2 text-sm font-medium text-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        ยกเลิก
                      </button>
                      <button
                        type="submit"
                        disabled={submitting || uploadingCaseFiles}
                        className="rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-60 px-5 py-2 text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {submitting ? 'กำลังบันทึก...' : isNew ? 'บันทึกเปิดเคส' : 'บันทึกการแก้ไขเคส'}
                      </button>
                    </div>
                  </div>
                )}
              </form>

              {/* Escalate Case Panel (outside main form to avoid nested forms) */}
              {!isNew && activeCase && (
                <section className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ArrowRightLeft className="w-4 h-4 text-indigo-700 shrink-0" />
                      <h3 className="text-sm font-semibold text-slate-900">
                        ส่งต่อเคสให้ผู้อื่นดูแล (Escalate)
                      </h3>
                    </div>
                    {activeCase.pending_escalation_id && (
                      <span className="text-xs font-medium text-amber-700">
                        รอการตอบรับจากผู้รับเรื่อง
                      </span>
                    )}
                  </div>

                  {escalateError && (
                    <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                      {escalateError}
                    </div>
                  )}
                  {escalateSuccess && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                      {escalateSuccess}
                    </div>
                  )}

                  {rejectedForCase && (
                    <div className="rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-1 text-xs text-rose-900">
                        <div className="font-semibold flex items-center gap-1.5">
                          <RotateCcw className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                          <span>
                            เคสนี้ถูก Reject กลับคืนมาโดย {rejectedForCase.to_user_name} (
                            {rejectedForCase.to_team_name})
                          </span>
                        </div>
                        {rejectedForCase.reject_reason ? (
                          <div className="text-rose-800">
                            เหตุผลการส่งคืน: {rejectedForCase.reject_reason}
                          </div>
                        ) : (
                          <div className="text-rose-700">
                            ผู้รับเรื่องส่งเคสกลับคืนให้คุณดูแลต่อ กรุณากดรับทราบการส่งคืน
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={escalateActionBusy}
                        onClick={() => handleInModalAckRejected(rejectedForCase)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{escalateActionBusy ? 'กำลังบันทึก...' : 'รับทราบการส่งคืน'}</span>
                      </button>
                    </div>
                  )}

                  {activeCase.pending_escalation_id ? (
                    incomingPendingForCase ? (
                      <div className="rounded-lg border border-indigo-300 bg-white p-3.5 space-y-3">
                        <div className="space-y-1 text-xs text-slate-800">
                          <div className="font-semibold text-indigo-900">
                            เคสนี้ถูกส่งต่อ (Escalate) มาให้คุณดูแล
                          </div>
                          <div>
                            ส่งมาจาก{' '}
                            <strong>
                              {incomingPendingForCase.from_user_name} (
                              {incomingPendingForCase.from_team_name})
                            </strong>{' '}
                            เมื่อ {formatThaiDateTime(incomingPendingForCase.created_at)}
                          </div>
                          {incomingPendingForCase.note && (
                            <div className="rounded bg-indigo-50/70 border border-indigo-100 px-2.5 py-1.5 text-indigo-900">
                              หมายเหตุจากผู้ส่ง: {incomingPendingForCase.note}
                            </div>
                          )}
                        </div>

                        {inModalRejectOpen ? (
                          <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-3 space-y-2.5">
                            <label
                              htmlFor="inmodal-reject-reason"
                              className="block text-xs font-medium text-rose-900"
                            >
                              ระบุเหตุผลการ Reject ส่งกลับต้นทาง (ไม่บังคับ)
                            </label>
                            <input
                              id="inmodal-reject-reason"
                              type="text"
                              value={inModalRejectReason}
                              disabled={escalateActionBusy}
                              onChange={(e) => setInModalRejectReason(e.target.value)}
                              placeholder="เช่น ข้อมูลยังไม่ครบถ้วน หรือไม่ใช่ขอบเขตทีมที่รับผิดชอบ..."
                              className="w-full rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-rose-600 focus:outline-none"
                            />
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                disabled={escalateActionBusy}
                                onClick={() => {
                                  setInModalRejectOpen(false);
                                  setInModalRejectReason('');
                                }}
                                className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 cursor-pointer"
                              >
                                ยกเลิก
                              </button>
                              <button
                                type="button"
                                disabled={escalateActionBusy}
                                onClick={() => handleInModalConfirmReject(incomingPendingForCase)}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>
                                  {escalateActionBusy
                                    ? 'กำลังส่งคืน...'
                                    : 'ยืนยัน Reject ส่งกลับต้นทาง'}
                                </span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={escalateActionBusy}
                              onClick={() => setInModalRejectOpen(true)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white hover:bg-rose-50 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-rose-700 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span>Reject (ส่งกลับต้นทาง)</span>
                            </button>
                            <button
                              type="button"
                              disabled={escalateActionBusy}
                              onClick={() => handleInModalAccept(incomingPendingForCase)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>{escalateActionBusy ? 'กำลังตอบรับ...' : 'Accepted'}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                        {pendingEscalationLog ? (
                          <span>
                            เคสนี้กำลังส่งต่อไปยัง{' '}
                            <strong>
                              {pendingEscalationLog.to_user_name} ({pendingEscalationLog.to_team_name})
                            </strong>{' '}
                            โดย {pendingEscalationLog.from_user_name} เมื่อ{' '}
                            {formatThaiDateTime(pendingEscalationLog.created_at)} — รอผู้รับเรื่องกด
                            Accepted หรือ Reject
                          </span>
                        ) : (
                          <span>
                            เคสนี้มีคำขอส่งต่อ (Escalate) ที่กำลังรอการตอบรับอยู่
                            ไม่สามารถส่งต่อซ้อนได้จนกว่าผู้รับเรื่องจะตอบรับหรือ Reject
                          </span>
                        )}
                      </div>
                    )
                  ) : escalateRecipients.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      ยังไม่มีผู้ใช้งานรายอื่นที่เปิดใช้งานอยู่ในระบบสำหรับส่งต่อเคส
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div ref={escalateComboboxRef} className="relative">
                          <label
                            htmlFor="escalate-target"
                            className="block text-xs font-medium text-slate-700 mb-1"
                          >
                            เลือกชื่อผู้รับเรื่อง <span className="text-red-600">*</span>
                          </label>
                          <div className="relative">
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                              ref={escalateInputRef}
                              id="escalate-target"
                              type="text"
                              role="combobox"
                              aria-expanded={escalateDropdownOpen}
                              aria-controls="escalate-target-listbox"
                              aria-autocomplete="list"
                              autoComplete="off"
                              value={escalateSearchQuery}
                              disabled={escalateConfirming || escalateSubmitting}
                              onFocus={(e) => {
                                if (escalateConfirming || escalateSubmitting) return;
                                setEscalateDropdownOpen(true);
                                setEscalateActiveIdx(0);
                                if (escalateTargetId) {
                                  e.currentTarget.select();
                                }
                              }}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                setEscalateSearchQuery(nextVal);
                                setEscalateDropdownOpen(true);
                                setEscalateActiveIdx(0);
                                setEscalateError(null);
                                setEscalateSuccess(null);
                                if (
                                  escalateTargetId &&
                                  (!selectedEscalateTarget ||
                                    nextVal !== formatEscalateRecipientLabel(selectedEscalateTarget))
                                ) {
                                  setEscalateTargetId('');
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  if (!escalateDropdownOpen) {
                                    setEscalateDropdownOpen(true);
                                    setEscalateActiveIdx(0);
                                  } else if (filteredEscalateRecipients.length > 0) {
                                    setEscalateActiveIdx(
                                      (prev) => (prev + 1) % filteredEscalateRecipients.length
                                    );
                                  }
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  if (!escalateDropdownOpen) {
                                    setEscalateDropdownOpen(true);
                                    setEscalateActiveIdx(
                                      Math.max(0, filteredEscalateRecipients.length - 1)
                                    );
                                  } else if (filteredEscalateRecipients.length > 0) {
                                    setEscalateActiveIdx(
                                      (prev) =>
                                        (prev - 1 + filteredEscalateRecipients.length) %
                                        filteredEscalateRecipients.length
                                    );
                                  }
                                } else if (e.key === 'Enter') {
                                  if (escalateDropdownOpen && filteredEscalateRecipients.length > 0) {
                                    e.preventDefault();
                                    const chosen =
                                      filteredEscalateRecipients[escalateActiveIdx] ??
                                      filteredEscalateRecipients[0];
                                    if (chosen) {
                                      handleSelectEscalateRecipient(chosen);
                                    }
                                  }
                                } else if (e.key === 'Escape') {
                                  if (escalateDropdownOpen) {
                                    e.preventDefault();
                                    setEscalateDropdownOpen(false);
                                  }
                                }
                              }}
                              placeholder="พิมพ์ชื่อ, Username, ตำแหน่ง หรือทีม..."
                              className="w-full rounded-lg border border-slate-300 bg-white pl-8 pr-14 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-600 focus:outline-none disabled:bg-slate-100"
                            />
                            <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                              {(escalateSearchQuery || escalateTargetId) &&
                                !(escalateConfirming || escalateSubmitting) && (
                                  <button
                                    type="button"
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={handleClearEscalateRecipient}
                                    aria-label="ล้างชื่อผู้รับเรื่อง"
                                    className="p-1 text-slate-400 hover:text-slate-600 rounded cursor-pointer"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              <button
                                type="button"
                                disabled={escalateConfirming || escalateSubmitting}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  if (escalateDropdownOpen) {
                                    setEscalateDropdownOpen(false);
                                  } else {
                                    setEscalateDropdownOpen(true);
                                    setEscalateActiveIdx(0);
                                    escalateInputRef.current?.focus();
                                  }
                                }}
                                aria-label="แสดงรายชื่อผู้รับเรื่อง"
                                className="p-1 text-slate-400 hover:text-slate-600 rounded cursor-pointer disabled:opacity-50"
                              >
                                <ChevronDown
                                  className={`w-4 h-4 transition-transform ${
                                    escalateDropdownOpen ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                            </div>
                          </div>

                          {escalateDropdownOpen && !(escalateConfirming || escalateSubmitting) && (
                            <div
                              id="escalate-target-listbox"
                              role="listbox"
                              aria-label="รายชื่อผู้รับเรื่อง"
                              className="absolute left-0 right-0 top-full mt-1 z-30 rounded-lg border border-slate-200 bg-white shadow-lg overflow-hidden"
                            >
                              {filteredEscalateRecipients.length === 0 ? (
                                <div className="px-3 py-3 text-xs text-slate-500 text-center">
                                  ไม่พบผู้รับเรื่องที่ตรงกับ &quot;{escalateSearchQuery.trim()}&quot;
                                </div>
                              ) : (
                                <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
                                  {filteredEscalateRecipients.map((u, idx) => {
                                    const isSelected = u.uid === escalateTargetId;
                                    const isActive = idx === escalateActiveIdx;
                                    return (
                                      <button
                                        key={u.uid}
                                        type="button"
                                        role="option"
                                        aria-selected={isSelected}
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          handleSelectEscalateRecipient(u);
                                        }}
                                        onMouseEnter={() => setEscalateActiveIdx(idx)}
                                        className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                                          isActive
                                            ? 'bg-indigo-50 text-indigo-950'
                                            : isSelected
                                              ? 'bg-slate-50 text-slate-900'
                                              : 'bg-white text-slate-800 hover:bg-slate-50'
                                        }`}
                                      >
                                        <div className="min-w-0">
                                          <div className="text-xs font-medium text-slate-900 truncate">
                                            {u.display_name}
                                            {u.username ? (
                                              <span className="ml-1.5 font-normal text-slate-400">
                                                @{u.username}
                                              </span>
                                            ) : null}
                                          </div>
                                          <div className="text-[11px] text-slate-500 truncate">
                                            {u.position_name} · {u.team_name}
                                          </div>
                                        </div>
                                        {isSelected && (
                                          <Check className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        <div>
                          <label
                            htmlFor="escalate-note"
                            className="block text-xs font-medium text-slate-700 mb-1"
                          >
                            หมายเหตุการส่งต่อ (ไม่บังคับ)
                          </label>
                          <input
                            id="escalate-note"
                            type="text"
                            value={escalateNote}
                            disabled={escalateConfirming || escalateSubmitting}
                            onChange={(e) => setEscalateNote(e.target.value)}
                            placeholder="ระบุสิ่งที่ต้องการให้ผู้รับเรื่องดำเนินการต่อ..."
                            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none disabled:bg-slate-100"
                          />
                        </div>
                      </div>

                      {!escalateConfirming ? (
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={handleInitiateEscalate}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-800 px-4 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap cursor-pointer"
                          >
                            <Send className="w-3.5 h-3.5" />
                            <span>Escalate</span>
                          </button>
                        </div>
                      ) : (
                        <div className="rounded-lg border border-indigo-300 bg-white p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="text-xs text-slate-800">
                            ยืนยันส่งต่อเคส <strong>{activeCase.issue_summary}</strong> ไปยัง{' '}
                            <strong className="text-indigo-800">
                              {selectedEscalateTarget?.display_name} ({selectedEscalateTarget?.team_name})
                            </strong>
                            ? ระบบจะแจ้งเตือน POPUP ไปยังผู้รับเรื่องทันที
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={escalateSubmitting}
                              onClick={() => setEscalateConfirming(false)}
                              className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 cursor-pointer"
                            >
                              ยกเลิก
                            </button>
                            <button
                              type="button"
                              disabled={escalateSubmitting}
                              onClick={handleConfirmEscalate}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-800 disabled:opacity-60 px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
                            >
                              <Send className="w-3.5 h-3.5" />
                              <span>{escalateSubmitting ? 'กำลังส่งเคส...' : 'ยืนยันส่งเคส'}</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* Internal Note & SLA Adjustment Section */}
              {!isNew && activeCase && (
                <section className="border-t border-slate-200 pt-5 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <MessageSquarePlus className="w-4 h-4 text-blue-700" />
                      <h3 className="text-sm font-semibold text-slate-900">
                        Internal Note (บันทึกอัปเดตเคส &amp; ปรับ SLA)
                      </h3>
                    </div>
                    <span className="text-xs text-slate-500 tabular-nums">
                      {notes.length} รายการ
                    </span>
                  </div>

                  {noteError && (
                    <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                      {noteError}
                    </div>
                  )}

                  {/* Add Internal Note Form */}
                  <form
                    onSubmit={handleCreateNote}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (!newDragActive) setNewDragActive(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setNewDragActive(false);
                      }
                    }}
                    onDrop={(e) => handleNoteDrop(e, 'new')}
                    className={`rounded-lg border p-4 space-y-3 transition-colors ${
                      newDragActive
                        ? 'border-blue-500 bg-blue-50/60'
                        : 'border-slate-200 bg-slate-50'
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label htmlFor="new-internal-note" className="block text-xs font-medium text-slate-700">
                          บันทึกข้อมูลอัปเดตเคสเพิ่มเติม
                        </label>
                        <span className="text-[11px] text-slate-500">
                          พิมพ์ <span className="font-mono font-semibold text-indigo-700">@ชื่อทีม</span> หรือ{' '}
                          <span className="font-mono font-semibold text-indigo-700">@ชื่อ</span> เพื่อแท็กเข้าเคส
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 mb-2">
                        {INTERNAL_NOTE_SNIPPETS.map((snippet) => (
                          <button
                            key={snippet}
                            type="button"
                            onClick={() => {
                              setNewNoteContent((prev) =>
                                prev.trim() ? `${prev.trimEnd()}\n${snippet}` : snippet
                              );
                              newNoteTextareaRef.current?.focus();
                            }}
                            className="rounded-md border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-300 hover:text-blue-800 px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors cursor-pointer"
                          >
                            + {snippet}
                          </button>
                        ))}
                      </div>
                      <div className="relative">
                        <textarea
                          ref={newNoteTextareaRef}
                          id="new-internal-note"
                          rows={3}
                          value={newNoteContent}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setNewNoteContent(nextVal);
                            syncMentionMenu('new', nextVal, e.target.selectionStart);
                          }}
                          onClick={(e) =>
                            syncMentionMenu(
                              'new',
                              e.currentTarget.value,
                              e.currentTarget.selectionStart
                            )
                          }
                          onKeyUp={(e) => {
                            if (
                              e.key === 'ArrowDown' ||
                              e.key === 'ArrowUp' ||
                              e.key === 'Enter' ||
                              e.key === 'Tab' ||
                              e.key === 'Escape'
                            ) {
                              return;
                            }
                            syncMentionMenu(
                              'new',
                              e.currentTarget.value,
                              e.currentTarget.selectionStart
                            );
                          }}
                          onKeyDown={(e) => handleMentionKeyDown(e, 'new')}
                          onBlur={() => {
                            setTimeout(() => {
                              setMentionMenu((prev) => (prev?.target === 'new' ? null : prev));
                            }, 120);
                          }}
                          onPaste={(e) => handleNotePaste(e, 'new')}
                          placeholder="ระบุรายละเอียดการอัปเดต พิมพ์ @ชื่อทีม หรือ @ชื่อ เพื่อแท็ก หรือวางภาพหน้าจอ (Ctrl+V) / ลากไฟล์มาวาง..."
                          className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                        {renderMentionDropdown('new')}
                      </div>
                    </div>

                    {renderMentionedPreviewBar(newNoteMentionTargets, 'new')}

                    {/* Attachment Upload Controls for New Note */}
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <input
                          ref={newFileInputRef}
                          type="file"
                          multiple
                          accept="image/*,video/*,.png,.jpg,.jpeg,.gif,.webp,.bmp,.avif,.heic,.heif,.mp4,.mov,.m4v,.webm,.ogv,.ogg,.mkv,.avi,.3gp,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.zip,.rar,.ppt,.pptx"
                          className="hidden"
                          onChange={(e) => {
                            const picked = e.target.files ? Array.from(e.target.files) : [];
                            e.target.value = '';
                            if (picked.length > 0) {
                              void uploadFilesForTarget(picked, 'new');
                            }
                          }}
                        />
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleTriggerMentionButton('new')}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 hover:bg-indigo-100 px-3 py-1.5 text-xs font-medium text-indigo-800 transition-colors cursor-pointer"
                        >
                          <AtSign className="w-3.5 h-3.5 text-indigo-700" />
                          <span>@ แท็กทีม / เพื่อนร่วมงาน</span>
                        </button>
                        <button
                          type="button"
                          disabled={uploadingNewFiles || newAttachments.length >= MAX_NOTE_ATTACHMENTS}
                          onClick={() => newFileInputRef.current?.click()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors cursor-pointer"
                        >
                          <Paperclip className="w-3.5 h-3.5 text-blue-700" />
                          <span>แนบภาพ / วิดีโอ / ไฟล์</span>
                        </button>
                        <span className="text-[11px] text-slate-500">
                          สูงสุด {MAX_NOTE_ATTACHMENTS} ไฟล์ · ไม่เกิน 50 MB/ไฟล์ · วางภาพ Ctrl+V หรือลากวางได้
                        </span>
                      </div>

                      {uploadingNewFiles && (
                        <div className="rounded-lg border border-blue-200 bg-white px-3 py-2 space-y-1">
                          <div className="flex items-center justify-between text-xs text-blue-800">
                            <span>กำลังอัปโหลดไฟล์แนบ...</span>
                            <span className="font-mono tabular-nums">{uploadProgress}%</span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-blue-100 overflow-hidden">
                            <div
                              className="h-full bg-blue-600 transition-all duration-150"
                              style={{ width: `${uploadProgress}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {newAttachments.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {newAttachments.map((att) => (
                            <div
                              key={att.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                {att.kind === 'image' ? (
                                  <AttachmentImage
                                    attachment={att}
                                    variant="thumb"
                                    className="w-10 h-10 rounded object-cover border border-slate-200 shrink-0"
                                  />
                                ) : att.kind === 'video' ? (
                                  <div className="w-10 h-10 rounded bg-indigo-50 border border-indigo-200 flex items-center justify-center shrink-0">
                                    <Video className="w-4 h-4 text-indigo-700" />
                                  </div>
                                ) : (
                                  <div className="w-10 h-10 rounded bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
                                    <FileText className="w-4 h-4 text-slate-600" />
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-slate-800 truncate">
                                    {att.name}
                                  </div>
                                  <div className="text-[11px] text-slate-500 font-mono">
                                    {formatFileSize(att.size_bytes)}
                                  </div>
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleRemoveNewAttachment(att.id)}
                                title="ลบไฟล์แนบนี้"
                                className="rounded p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer shrink-0"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2.5">
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={adjustSla}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setAdjustSla(checked);
                            if (checked) {
                              setNoteNewSla(
                                normalizeSlaDateTimeInput(activeCase.sla_due_at, '18:00') ||
                                  getDefaultSlaDateTime(0)
                              );
                            }
                          }}
                          className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                        />
                        <span>ปรับวันและเวลาครบกำหนด SLA ด้วย (โดยไม่แก้ไขรายละเอียดเคสเดิม)</span>
                      </label>

                      {adjustSla && (
                        <div className="rounded-lg border border-blue-200 bg-white p-3 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="text-slate-600">
                              กำหนด SLA เดิม:{' '}
                              <strong className="font-mono text-slate-900">
                                {formatSlaDateTime(activeCase.sla_due_at)}
                              </strong>
                            </span>
                            <span className="text-blue-700 font-medium">เลือกวันและเวลาครบกำหนด SLA ใหม่</span>
                          </div>
                          {(() => {
                            const { date: noteDatePart } = splitSlaDateAndTime(noteNewSla, '18:00');
                            const noteTimePart = hasExplicitSlaTime(noteNewSla)
                              ? toLocalTimeInput(noteNewSla)
                              : '18:00';
                            return (
                              <div className="space-y-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <input
                                    type="date"
                                    required={adjustSla}
                                    value={noteDatePart}
                                    onChange={(e) => {
                                      const nextDate = e.target.value;
                                      setNoteNewSla(
                                        nextDate ? combineSlaDateAndTime(nextDate, noteTimePart) : ''
                                      );
                                    }}
                                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                                  />
                                  <input
                                    aria-label="เวลาครบกำหนด SLA ใหม่"
                                    type="time"
                                    required={adjustSla}
                                    value={noteTimePart}
                                    onChange={(e) => {
                                      const baseDate = noteDatePart || toLocalDateInput(Date.now());
                                      setNoteNewSla(combineSlaDateAndTime(baseDate, e.target.value));
                                    }}
                                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                                  />
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setNoteNewSla((prev) => shiftSlaDayKeepingTime(prev, 0))
                                    }
                                    className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                                  >
                                    วันนี้
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setNoteNewSla((prev) => shiftSlaDayKeepingTime(prev, 1))
                                    }
                                    className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                                  >
                                    พรุ่งนี้
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setNoteNewSla((prev) => shiftSlaDayKeepingTime(prev, 2))
                                    }
                                    className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                                  >
                                    +2 วัน
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setNoteNewSla((prev) => shiftSlaDayKeepingTime(prev, 3))
                                    }
                                    className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                                  >
                                    +3 วัน
                                  </button>
                                  <span aria-hidden="true" className="text-slate-300">|</span>
                                  <button
                                    type="button"
                                    onClick={() => setNoteNewSla(shiftSlaMinutesFromNow(30))}
                                    className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2.5 py-1 text-xs text-blue-700 cursor-pointer"
                                  >
                                    +30 นาที
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setNoteNewSla(shiftSlaMinutesFromNow(60))}
                                    className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2.5 py-1 text-xs text-blue-700 cursor-pointer"
                                  >
                                    +1 ชม.
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setNoteNewSla(shiftSlaMinutesFromNow(120))}
                                    className="rounded border border-blue-200 bg-blue-50/70 hover:bg-blue-100 px-2.5 py-1 text-xs text-blue-700 cursor-pointer"
                                  >
                                    +2 ชม.
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setNoteNewSla(
                                        combineSlaDateAndTime(
                                          noteDatePart || toLocalDateInput(Date.now()),
                                          '18:00'
                                        )
                                      )
                                    }
                                    className="rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                                  >
                                    18:00 น.
                                  </button>
                                </div>
                              </div>
                            );
                          })()}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-end">
                      <button
                        type="submit"
                        disabled={
                          noteSubmitting ||
                          uploadingNewFiles ||
                          (!newNoteContent.trim() && newAttachments.length === 0)
                        }
                        className="rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-50 px-4 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap cursor-pointer"
                      >
                        {noteSubmitting ? 'กำลังบันทึก...' : 'บันทึก Internal Note'}
                      </button>
                    </div>
                  </form>

                  {/* Internal Notes List */}
                  {loadingNotes && notes.length === 0 ? (
                    <div className="space-y-2">
                      <div className="h-16 rounded-lg bg-slate-100 animate-pulse" />
                      <div className="h-16 rounded-lg bg-slate-100 animate-pulse" />
                    </div>
                  ) : notes.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 py-6 text-center text-xs text-slate-500">
                      ยังไม่มี Internal Note สำหรับเคสนี้
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {notes.map((note) => {
                        const canEditNote = isAdmin || isTL || note.author_id === currentUser.uid;
                        const isEditingThis = editingNoteId === note.id;
                        const noteAttachments = note.attachments ?? [];

                        return (
                          <div
                            key={note.id}
                            className="rounded-lg border border-slate-200 bg-white p-4 space-y-2.5"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-semibold text-slate-900">{note.author_name}</span>
                                <span className="text-slate-400">({getShortRoleLabel(note.author_role)})</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono text-slate-500 tabular-nums">
                                  {formatThaiDateTime(note.created_at)}
                                </span>
                                {note.is_edited && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setHistoryFilter('note_edit');
                                        setActiveTab('history');
                                      }}
                                      className="text-amber-700 hover:text-amber-900 underline font-medium cursor-pointer"
                                    >
                                      แก้ไขแล้วโดย {note.last_edited_by_name} ({formatThaiDateTime(note.updated_at)})
                                    </button>
                                  </>
                                )}
                              </div>

                              {!isEditingThis && (
                                <div className="flex items-center gap-2 shrink-0">
                                  {canEditNote && (
                                    <button
                                      type="button"
                                      onClick={() => startEditNote(note)}
                                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white hover:bg-slate-50 px-2 py-1 text-xs text-slate-600 cursor-pointer"
                                    >
                                      <Edit3 className="w-3 h-3" />
                                      <span>แก้ไข</span>
                                    </button>
                                  )}
                                  {isAdmin && confirmDeleteNoteId !== note.id && (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteNoteId(note.id)}
                                      className="inline-flex items-center gap-1 rounded border border-red-200 bg-white hover:bg-red-50 px-2 py-1 text-xs text-red-700 cursor-pointer"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                      <span>ลบ</span>
                                    </button>
                                  )}
                                  {isAdmin && confirmDeleteNoteId === note.id && (
                                    <div className="flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={savingNoteEdit}
                                        onClick={() => handleDeleteNote(note)}
                                        className="rounded bg-red-600 hover:bg-red-700 px-2 py-1 text-xs font-medium text-white cursor-pointer"
                                      >
                                        ยืนยันลบ
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteNoteId(null)}
                                        className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-600 cursor-pointer"
                                      >
                                        ยกเลิก
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>

                            {note.sla_changed && !isEditingThis && (
                              <div className="inline-flex items-center gap-1.5 rounded-md bg-blue-50 border border-blue-200 px-2.5 py-1 text-xs text-blue-800">
                                <Calendar className="w-3.5 h-3.5 shrink-0" />
                                <span>
                                  ปรับ SLA:{' '}
                                  <strong className="font-mono">{formatSlaDateTime(note.previous_sla_due_at)}</strong>{' '}
                                  → <strong className="font-mono">{formatSlaDateTime(note.new_sla_due_at)}</strong>
                                </span>
                              </div>
                            )}

                            {isEditingThis ? (
                              <div
                                onDragOver={(e) => {
                                  e.preventDefault();
                                  if (!editDragActive) setEditDragActive(true);
                                }}
                                onDragLeave={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    setEditDragActive(false);
                                  }
                                }}
                                onDrop={(e) => handleNoteDrop(e, 'edit')}
                                className={`space-y-3 pt-1 rounded-lg transition-colors ${
                                  editDragActive ? 'bg-blue-50/60 p-2' : ''
                                }`}
                              >
                                {noteError && (
                                  <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                                    {noteError}
                                  </div>
                                )}
                                <div className="relative">
                                  <textarea
                                    ref={editNoteTextareaRef}
                                    rows={3}
                                    value={editNoteContent}
                                    onChange={(e) => {
                                      const nextVal = e.target.value;
                                      setEditNoteContent(nextVal);
                                      syncMentionMenu('edit', nextVal, e.target.selectionStart);
                                    }}
                                    onClick={(e) =>
                                      syncMentionMenu(
                                        'edit',
                                        e.currentTarget.value,
                                        e.currentTarget.selectionStart
                                      )
                                    }
                                    onKeyUp={(e) => {
                                      if (
                                        e.key === 'ArrowDown' ||
                                        e.key === 'ArrowUp' ||
                                        e.key === 'Enter' ||
                                        e.key === 'Tab' ||
                                        e.key === 'Escape'
                                      ) {
                                        return;
                                      }
                                      syncMentionMenu(
                                        'edit',
                                        e.currentTarget.value,
                                        e.currentTarget.selectionStart
                                      );
                                    }}
                                    onKeyDown={(e) => handleMentionKeyDown(e, 'edit')}
                                    onBlur={() => {
                                      setTimeout(() => {
                                        setMentionMenu((prev) =>
                                          prev?.target === 'edit' ? null : prev
                                        );
                                      }, 120);
                                    }}
                                    onPaste={(e) => handleNotePaste(e, 'edit')}
                                    placeholder="ระบุข้อความอัปเดต พิมพ์ @ชื่อทีม หรือ @ชื่อ เพื่อแท็ก หรือวางภาพ (Ctrl+V) / ลากไฟล์มาวาง..."
                                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                                  />
                                  {renderMentionDropdown('edit')}
                                </div>

                                {renderMentionedPreviewBar(editNoteMentionTargets, 'edit')}

                                {/* Edit Note Attachments */}
                                <div className="space-y-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <input
                                      ref={editFileInputRef}
                                      type="file"
                                      multiple
                                      accept="image/*,video/*,.png,.jpg,.jpeg,.gif,.webp,.bmp,.avif,.heic,.heif,.mp4,.mov,.m4v,.webm,.ogv,.ogg,.mkv,.avi,.3gp,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.zip,.rar,.ppt,.pptx"
                                      className="hidden"
                                      onChange={(e) => {
                                        const picked = e.target.files ? Array.from(e.target.files) : [];
                                        e.target.value = '';
                                        if (picked.length > 0) {
                                          void uploadFilesForTarget(picked, 'edit');
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() => handleTriggerMentionButton('edit')}
                                      className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 hover:bg-indigo-100 px-2.5 py-1 text-xs font-medium text-indigo-800 cursor-pointer"
                                    >
                                      <AtSign className="w-3.5 h-3.5 text-indigo-700" />
                                      <span>@ แท็กทีม / เพื่อนร่วมงาน</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        uploadingEditFiles ||
                                        editAttachments.length >= MAX_NOTE_ATTACHMENTS
                                      }
                                      onClick={() => editFileInputRef.current?.click()}
                                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 px-2.5 py-1 text-xs font-medium text-slate-700 cursor-pointer"
                                    >
                                      <Paperclip className="w-3.5 h-3.5 text-blue-700" />
                                      <span>เพิ่มภาพ / วิดีโอ / ไฟล์</span>
                                    </button>
                                    <span className="text-[11px] text-slate-500">
                                      {editAttachments.length}/{MAX_NOTE_ATTACHMENTS} ไฟล์
                                    </span>
                                  </div>

                                  {uploadingEditFiles && (
                                    <div className="rounded-lg border border-blue-200 bg-blue-50/40 px-3 py-1.5 space-y-1">
                                      <div className="flex items-center justify-between text-xs text-blue-800">
                                        <span>กำลังอัปโหลดไฟล์แนบ...</span>
                                        <span className="font-mono tabular-nums">
                                          {editUploadProgress}%
                                        </span>
                                      </div>
                                      <div className="h-1.5 w-full rounded-full bg-blue-100 overflow-hidden">
                                        <div
                                          className="h-full bg-blue-600 transition-all duration-150"
                                          style={{ width: `${editUploadProgress}%` }}
                                        />
                                      </div>
                                    </div>
                                  )}

                                  {editAttachments.length > 0 && (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                      {editAttachments.map((att) => (
                                        <div
                                          key={att.id}
                                          className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2"
                                        >
                                          <div className="flex items-center gap-2 min-w-0">
                                            {att.kind === 'image' ? (
                                              <AttachmentImage
                                                attachment={att}
                                                variant="thumb"
                                                className="w-9 h-9 rounded object-cover border border-slate-200 shrink-0"
                                              />
                                            ) : att.kind === 'video' ? (
                                              <div className="w-9 h-9 rounded bg-indigo-50 border border-indigo-200 flex items-center justify-center shrink-0">
                                                <Video className="w-4 h-4 text-indigo-700" />
                                              </div>
                                            ) : (
                                              <div className="w-9 h-9 rounded bg-white border border-slate-200 flex items-center justify-center shrink-0">
                                                <FileText className="w-4 h-4 text-slate-600" />
                                              </div>
                                            )}
                                            <div className="min-w-0">
                                              <div className="text-xs font-medium text-slate-800 truncate">
                                                {att.name}
                                              </div>
                                              <div className="text-[11px] text-slate-500 font-mono">
                                                {formatFileSize(att.size_bytes)}
                                              </div>
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => handleRemoveEditAttachment(att.id)}
                                            title="นำไฟล์แนบนี้ออก"
                                            className="rounded p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer shrink-0"
                                          >
                                            <X className="w-4 h-4" />
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>

                                {note.sla_changed && (() => {
                                  const { date: editDatePart } = splitSlaDateAndTime(editNoteSla, '');
                                  const editTimePart = hasExplicitSlaTime(editNoteSla)
                                    ? toLocalTimeInput(editNoteSla)
                                    : '';
                                  return (
                                    <div className="flex flex-wrap items-center gap-2 text-xs">
                                      <span className="text-slate-600">แก้ไขวันและเวลาครบกำหนด SLA:</span>
                                      <input
                                        type="date"
                                        value={editDatePart}
                                        onChange={(e) => {
                                          const nextDate = e.target.value;
                                          setEditNoteSla(
                                            nextDate
                                              ? combineSlaDateAndTime(nextDate, editTimePart || '18:00')
                                              : ''
                                          );
                                        }}
                                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                                      />
                                      <input
                                        aria-label="แก้ไขเวลาครบกำหนด SLA"
                                        type="time"
                                        value={editTimePart}
                                        onChange={(e) => {
                                          const baseDate = editDatePart || toLocalDateInput(Date.now());
                                          setEditNoteSla(combineSlaDateAndTime(baseDate, e.target.value));
                                        }}
                                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                                      />
                                    </div>
                                  );
                                })()}
                                <div className="flex items-center justify-end gap-2">
                                  <button
                                    type="button"
                                    onClick={() => cancelEditNote(note)}
                                    className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 cursor-pointer"
                                  >
                                    ยกเลิก
                                  </button>
                                  <button
                                    type="button"
                                    disabled={
                                      savingNoteEdit ||
                                      uploadingEditFiles ||
                                      (!editNoteContent.trim() && editAttachments.length === 0)
                                    }
                                    onClick={() => handleSaveEditNote(note)}
                                    className="rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
                                  >
                                    {savingNoteEdit ? 'กำลังบันทึก...' : 'บันทึกการแก้ไข'}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                {note.content && (
                                  <div className="text-sm text-slate-800 whitespace-pre-wrap leading-relaxed">
                                    {splitNoteContentWithMentions(
                                      note.content,
                                      allActiveUsers,
                                      teams
                                    ).map((seg, idx) =>
                                      seg.team ? (
                                        <span
                                          key={`${note.id}-seg-${idx}`}
                                          title={`ทีม ${seg.team.name}`}
                                          className="inline-flex items-center rounded bg-teal-50 border border-teal-200/80 px-1 py-0.5 text-teal-800 font-medium"
                                        >
                                          {seg.text}
                                        </span>
                                      ) : seg.user ? (
                                        <span
                                          key={`${note.id}-seg-${idx}`}
                                          title={`${seg.user.display_name} (${seg.user.position_name} · ${seg.user.team_name})`}
                                          className="inline-flex items-center rounded bg-indigo-50 border border-indigo-200/80 px-1 py-0.5 text-indigo-800 font-medium"
                                        >
                                          {seg.text}
                                        </span>
                                      ) : (
                                        <React.Fragment key={`${note.id}-seg-${idx}`}>
                                          {seg.text}
                                        </React.Fragment>
                                      )
                                    )}
                                  </div>
                                )}

                                {((note.mentioned_team_ids && note.mentioned_team_ids.length > 0) ||
                                  (note.mentioned_user_ids &&
                                    note.mentioned_user_ids.length > 0)) && (
                                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                    {note.mentioned_team_ids && note.mentioned_team_ids.length > 0 && (
                                      <>
                                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700">
                                          <Users className="w-3 h-3 shrink-0" />
                                          <span>แท็กทีม:</span>
                                        </span>
                                        {note.mentioned_team_ids.map((tid) => {
                                          const taggedTeam = teams.find((t) => t.id === tid);
                                          if (!taggedTeam) return null;
                                          return (
                                            <span
                                              key={`note-team-${tid}`}
                                              className="inline-flex items-center rounded bg-teal-50 border border-teal-200 px-1.5 py-0.5 text-[11px] font-medium text-teal-800"
                                            >
                                              @{taggedTeam.name}
                                            </span>
                                          );
                                        })}
                                      </>
                                    )}
                                    {note.mentioned_user_ids && note.mentioned_user_ids.length > 0 && (
                                      <>
                                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700">
                                          <AtSign className="w-3 h-3 shrink-0" />
                                          <span>แท็กผู้ร่วมงาน:</span>
                                        </span>
                                        {note.mentioned_user_ids.map((uid) => {
                                          const tagged = allActiveUsers.find((u) => u.uid === uid);
                                          if (!tagged) return null;
                                          return (
                                            <span
                                              key={`note-user-${uid}`}
                                              className="inline-flex items-center rounded bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 text-[11px] font-medium text-indigo-800"
                                            >
                                              @{tagged.display_name}
                                            </span>
                                          );
                                        })}
                                      </>
                                    )}
                                  </div>
                                )}

                                {noteAttachments.length > 0 && renderAttachmentGallery(noteAttachments)}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {/* Unified Chronological History Tab */}
          {!isNew && activeCase && activeTab === 'history' && (
            <section className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    ประวัติเหตุการณ์ทั้งหมดของเคส (Audit History)
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    บันทึก Log ทุกการเปลี่ยนแปลงแบบต่อท้าย (Append-only) ทั้งการปรับสถานะ, แก้ไขข้อมูล, ปรับ SLA, โอนย้ายทีม, Internal Note, การส่งต่อ และรับทราบ SLA เพื่อใช้ตรวจสอบย้อนหลัง
                    {isAdmin && ' (สิทธิ์ Admin สามารถกดปุ่มลบเฉพาะ Log ที่ต้องการได้)'}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => setHistorySortAsc((prev) => !prev)}
                  className="self-start sm:self-auto rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                >
                  เรียงตามเวลา: {historySortAsc ? 'เก่า → ใหม่' : 'ใหม่ → เก่า'}
                </button>
              </div>

              {historyError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {historyError}
                </div>
              )}

              {/* Filter Tabs */}
              <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
                {(
                  [
                    { id: 'all', label: `ทั้งหมด (${unifiedHistory.length})` },
                    {
                      id: 'case',
                      label: `สถานะ / ข้อมูลเคส (${unifiedHistory.filter((i) => i.category === 'case').length})`,
                    },
                    {
                      id: 'internal_note',
                      label: `Internal Note (${unifiedHistory.filter((i) => i.category === 'internal_note').length})`,
                    },
                    {
                      id: 'note_edit',
                      label: `แก้ไข / ลบ Note (${unifiedHistory.filter((i) => i.category === 'note_edit').length})`,
                    },
                    {
                      id: 'escalation',
                      label: `Escalate (${unifiedHistory.filter((i) => i.category === 'escalation').length})`,
                    },
                    {
                      id: 'sla',
                      label: `SLA / รับทราบ (${unifiedHistory.filter((i) => i.category === 'sla').length})`,
                    },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setHistoryFilter(f.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                      historyFilter === f.id
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {filteredHistory.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 py-10 text-center text-xs text-slate-500">
                  ยังไม่มีรายการ History ในหมวดหมู่นี้สำหรับเคสนี้
                </div>
              ) : (
                <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg bg-white">
                  {filteredHistory.map((item) => {
                    const renderIcon = () => {
                      if (item.category === 'case') {
                        if (item.badgeTone === 'emerald') {
                          return <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />;
                        }
                        if (item.badgeTone === 'indigo') {
                          return <ArrowRightLeft className="w-4 h-4 text-indigo-600 shrink-0" />;
                        }
                        if (item.badgeTone === 'amber' || item.badgeTone === 'blue') {
                          return <Edit3 className="w-4 h-4 text-blue-600 shrink-0" />;
                        }
                        return <Clock className="w-4 h-4 text-slate-600 shrink-0" />;
                      }
                      if (item.category === 'internal_note') {
                        return <MessageSquarePlus className="w-4 h-4 text-blue-600 shrink-0" />;
                      }
                      if (item.category === 'escalation') {
                        if (item.badgeTone === 'emerald') {
                          return <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />;
                        }
                        if (item.badgeTone === 'rose') {
                          return <RotateCcw className="w-4 h-4 text-rose-600 shrink-0" />;
                        }
                        if (item.badgeTone === 'slate') {
                          return <CheckCircle2 className="w-4 h-4 text-slate-600 shrink-0" />;
                        }
                        return <Send className="w-4 h-4 text-indigo-600 shrink-0" />;
                      }
                      if (item.category === 'note_edit') {
                        if (item.badgeTone === 'rose') {
                          return <Trash2 className="w-4 h-4 text-rose-600 shrink-0" />;
                        }
                        return <Edit3 className="w-4 h-4 text-amber-600 shrink-0" />;
                      }
                      if (item.badgeTone === 'red') {
                        return <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />;
                      }
                      if (item.badgeTone === 'blue') {
                        return <Calendar className="w-4 h-4 text-blue-600 shrink-0" />;
                      }
                      return <Clock className="w-4 h-4 text-amber-600 shrink-0" />;
                    };

                    const titleColor =
                      item.badgeTone === 'blue'
                        ? 'text-blue-800'
                        : item.badgeTone === 'red'
                          ? 'text-red-700'
                          : item.badgeTone === 'rose'
                            ? 'text-rose-700'
                            : item.badgeTone === 'emerald'
                              ? 'text-emerald-700'
                              : item.badgeTone === 'indigo'
                                ? 'text-indigo-800'
                                : item.badgeTone === 'amber'
                                  ? 'text-amber-800'
                                  : 'text-slate-900';

                    const hasChanges = Boolean(item.changes && item.changes.length > 0);
                    const hasLegacyDiffs =
                      item.diffOldContent !== undefined ||
                      item.diffOldSla !== undefined ||
                      item.diffOldAttachments !== undefined;

                    return (
                      <div key={item.id} className="p-4 space-y-1.5">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            {renderIcon()}
                            <span className={`text-xs font-semibold ${titleColor}`}>{item.title}</span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <span className="text-xs font-mono text-slate-500 tabular-nums">
                              {formatThaiDateTime(item.timestampIso)}
                            </span>
                            {isAdmin && item.deletable && item.deleteTarget && (
                              confirmDeleteHistoryId === item.id ? (
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={deletingHistoryId === item.id}
                                    onClick={() => handleDeleteHistoryItem(item)}
                                    className="rounded bg-red-600 hover:bg-red-700 disabled:opacity-50 px-2 py-0.5 text-[11px] font-medium text-white cursor-pointer"
                                  >
                                    {deletingHistoryId === item.id ? 'กำลังลบ...' : 'ยืนยันลบ'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={deletingHistoryId === item.id}
                                    onClick={() => setConfirmDeleteHistoryId(null)}
                                    className="rounded border border-slate-300 bg-white hover:bg-slate-50 px-2 py-0.5 text-[11px] text-slate-600 cursor-pointer"
                                  >
                                    ยกเลิก
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setHistoryError(null);
                                    setConfirmDeleteHistoryId(item.id);
                                  }}
                                  title="ลบรายการ Log นี้ออกจาก History (เฉพาะ Admin)"
                                  className="inline-flex items-center gap-1 rounded border border-red-200 bg-white hover:bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>ลบ Log</span>
                                </button>
                              )
                            )}
                          </div>
                        </div>

                        {item.actorLabel && (
                          <div className="text-xs font-medium text-slate-700 pl-6">
                            {item.actorLabel}
                          </div>
                        )}

                        {item.description && (
                          <div className="text-xs text-slate-600 pl-6 whitespace-pre-wrap">
                            {item.description}
                          </div>
                        )}

                        {hasChanges && (
                          <div
                            className={`ml-6 mt-1.5 rounded-md border p-2.5 space-y-1.5 text-xs ${
                              item.badgeTone === 'rose'
                                ? 'border-rose-200 bg-rose-50/50'
                                : item.badgeTone === 'amber'
                                  ? 'border-amber-200 bg-amber-50/50'
                                  : 'border-slate-200 bg-slate-50/70'
                            }`}
                          >
                            {item.changes!.map((chg, idx) => {
                              const formattedOld = formatActivityChangeValue(chg.field, chg.old_value);
                              const formattedNew = formatActivityChangeValue(chg.field, chg.new_value);
                              if (formattedOld && formattedNew) {
                                return (
                                  <div key={`${item.id}-chg-${idx}`} className="space-y-0.5">
                                    <div className="font-semibold text-slate-700">{chg.label}</div>
                                    <div className="flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-2 pl-2">
                                      <span className="text-red-700 whitespace-pre-wrap">
                                        จากเดิม: {formattedOld}
                                      </span>
                                      <span className="hidden sm:inline text-slate-400">→</span>
                                      <span className="text-emerald-800 font-medium whitespace-pre-wrap">
                                        เป็น: {formattedNew}
                                      </span>
                                    </div>
                                  </div>
                                );
                              }
                              return (
                                <div key={`${item.id}-chg-${idx}`} className="text-slate-700">
                                  <span className="font-semibold">{chg.label}:</span>{' '}
                                  <span className="whitespace-pre-wrap">
                                    {formattedNew || formattedOld}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {hasLegacyDiffs && (
                          <div className="ml-6 mt-1.5 rounded-md border border-amber-200 bg-amber-50/50 p-2.5 space-y-1 text-xs">
                            {item.diffOldContent !== undefined && item.diffNewContent !== undefined && (
                              <>
                                <div className="text-red-700">
                                  <span className="font-medium">จากเดิม:</span>{' '}
                                  <span className="whitespace-pre-wrap">
                                    {item.diffOldContent || '(ไม่มีข้อความ)'}
                                  </span>
                                </div>
                                <div className="text-emerald-800">
                                  <span className="font-medium">แก้ไขเป็น:</span>{' '}
                                  <span className="whitespace-pre-wrap">
                                    {item.diffNewContent || '(ไม่มีข้อความ)'}
                                  </span>
                                </div>
                              </>
                            )}
                            {item.diffOldSla !== undefined && item.diffNewSla !== undefined && (
                              <div className="text-blue-800">
                                <span className="font-medium">แก้ SLA จาก:</span>{' '}
                                <span className="font-mono">{formatSlaDateTime(item.diffOldSla)}</span>{' '}
                                <span>→</span>{' '}
                                <span className="font-mono">{formatSlaDateTime(item.diffNewSla)}</span>
                              </div>
                            )}
                            {item.diffOldAttachments !== undefined &&
                              item.diffNewAttachments !== undefined && (
                                <div className="text-amber-900">
                                  <span className="font-medium">แก้ไฟล์แนบจาก:</span>{' '}
                                  <span>{item.diffOldAttachments}</span> <span>→</span>{' '}
                                  <span>{item.diffNewAttachments}</span>
                                </div>
                              )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {!isNew && (!isAdmin || activeTab === 'history') && (
            <div className="border-t border-slate-200 pt-4 flex justify-end">
              <button
                type="button"
                onClick={handleCancelAndClose}
                className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2 text-sm font-medium text-slate-700 transition-colors cursor-pointer"
              >
                ปิดหน้าต่าง
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Image Preview Lightbox */}
      {previewImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4"
          onClick={() => setPreviewImage(null)}
          role="dialog"
          aria-modal="true"
          aria-label={`ดูภาพ ${previewImage.name}`}
        >
          <div
            className="relative max-w-4xl max-h-[90vh] flex flex-col bg-white rounded-xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-900 truncate">
                  {previewImage.name}
                </div>
                <div className="text-xs font-mono text-slate-500">
                  {formatFileSize(previewImage.size_bytes)}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={getAttachmentDownloadUrl(previewImage)}
                  download={previewImage.name}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>ดาวน์โหลด</span>
                </a>
                <button
                  type="button"
                  onClick={() => setPreviewImage(null)}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                  aria-label="ปิดภาพตัวอย่าง"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="bg-slate-950 flex items-center justify-center p-2 overflow-auto">
              <AttachmentImage
                attachment={previewImage}
                variant="lightbox"
                className="max-h-[75vh] max-w-full object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
