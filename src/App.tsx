import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  AlertTriangle,
  ArrowRightLeft,
  BookOpenText,
  CheckSquare,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  Plus,
  Shield,
  X,
} from 'lucide-react';
import { AdminPanelView } from './components/AdminPanelView.tsx';
import { AnnouncementsView } from './components/AnnouncementsView.tsx';
import { BrandLogo } from './components/BrandLogo.tsx';
import { CaseListView } from './components/CaseListView.tsx';
import { CaseModal } from './components/CaseModal.tsx';
import { ChangePasswordModal } from './components/ChangePasswordModal.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { EscalationAlertModal } from './components/EscalationAlertModal.tsx';
import { FaqView } from './components/FaqView.tsx';
import { LoginView } from './components/LoginView.tsx';
import { NoteNotificationBell } from './components/NoteNotificationBell.tsx';
import { SlaAlertModal } from './components/SlaAlertModal.tsx';
import { TeamAnnouncementBanner } from './components/TeamAnnouncementBanner.tsx';
import { ToastContainer, type ToastMessage } from './components/ToastContainer.tsx';
import { filterVisibleAnnouncementsForUser } from './lib/announcements.ts';
import { playInternalNoteChime, unlockAudio } from './lib/bell.ts';
import { resolveCaseLinkDisplay } from './lib/caseLink.ts';
import { auth } from './lib/firebase.ts';
import {
  acceptCaseEscalationDoc,
  acknowledgeCaseForUser,
  acknowledgeCasesBulkForUser,
  acknowledgeRejectedEscalationDoc,
  buildDashboardSummary,
  clearReadNoteNotifications,
  deleteCaseDoc,
  enrichCasesForUser,
  markAllNoteNotificationsRead,
  markNoteNotificationRead,
  rejectCaseEscalationDoc,
  resolveAuthenticatedUser,
  signOutFirebase,
  subscribeActiveUsers,
  subscribeFaqCategories,
  subscribeFaqs,
  subscribeIncomingEscalations,
  subscribeMyCaseAcks,
  subscribeMyNoteNotifications,
  subscribeOwnUserProfile,
  subscribePositions,
  subscribeRawCases,
  subscribeRejectedOutgoingEscalations,
  subscribeStaffDirectory,
  subscribeTeamAnnouncements,
  subscribeTeams,
  updateCaseDoc,
  type RawCaseDoc,
} from './lib/firestoreService.ts';
import {
  computeAlertStage,
  computeClosedCaseRetention,
  formatSlaWebhookText,
  needsUserAck,
  normalizeSlaDateTimeInput,
  toLocalDateInput,
} from './lib/sla.ts';
import { dispatchTeamWebhook } from './lib/webhookService.ts';
import type {
  CaseEscalation,
  CaseItem,
  CaseStatus,
  FaqCategoryItem,
  FaqItem,
  NoteNotification,
  Position,
  StaffEntry,
  Team,
  TeamAnnouncement,
  UserCaseAck,
  UserPublic,
} from './types.ts';

type NavView = 'dashboard' | 'cases' | 'announcements' | 'faq' | 'admin';

export default function App() {
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [firestoreError, setFirestoreError] = useState<Error | null>(null);
  const [currentUser, setCurrentUser] = useState<UserPublic | null>(null);
  const [activeView, setActiveView] = useState<NavView>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [teams, setTeams] = useState<Team[]>([]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [activeUsers, setActiveUsers] = useState<UserPublic[]>([]);
  const [staffList, setStaffList] = useState<StaffEntry[]>([]);
  const [rawCases, setRawCases] = useState<RawCaseDoc[]>([]);
  const [myCaseAcks, setMyCaseAcks] = useState<UserCaseAck[]>([]);
  const [incomingEscalations, setIncomingEscalations] = useState<CaseEscalation[]>([]);
  const [rejectedEscalations, setRejectedEscalations] = useState<CaseEscalation[]>([]);
  const [noteNotifications, setNoteNotifications] = useState<NoteNotification[]>([]);
  const [faqs, setFaqs] = useState<FaqItem[]>([]);
  const [faqCategories, setFaqCategories] = useState<FaqCategoryItem[]>([]);
  const [announcements, setAnnouncements] = useState<TeamAnnouncement[]>([]);
  const [loadingFaqs, setLoadingFaqs] = useState(true);
  const [loadingFaqCategories, setLoadingFaqCategories] = useState(true);
  const [loadingData, setLoadingData] = useState(true);

  // Live clock for real-time SLA countdowns & automatic SLA alert transitions
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Case filters
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | CaseStatus>('all');
  const [slaFilter, setSlaFilter] = useState<'all' | 'alert' | 'overdue' | 'due_today' | 'normal'>('all');
  const [teamFilter, setTeamFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [caseModalOpen, setCaseModalOpen] = useState(false);
  const [editingCase, setEditingCase] = useState<CaseItem | null>(null);
  const [alertModalOpen, setAlertModalOpen] = useState(false);
  const [alertNonce, setAlertNonce] = useState(0);
  const [escalationModalOpen, setEscalationModalOpen] = useState(false);
  const [escalationAlertNonce, setEscalationAlertNonce] = useState(0);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastIdRef = useRef(1);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    (message: string, tone: 'success' | 'info' | 'error' = 'info') => {
      const id = toastIdRef.current++;
      setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3200);
    },
    []
  );

  // Track which alert signatures were already triggered automatically
  const seenAlertKeysRef = useRef<Set<string>>(new Set());
  const seenEscalationKeysRef = useRef<Set<string>>(new Set());
  const dispatchedSlaWebhookKeysRef = useRef<Set<string>>(new Set());
  const noteNotifsInitializedRef = useRef(false);
  const seenNoteNotifIdsRef = useRef<Set<string>>(new Set());
  const deletingExpiredIdsRef = useRef<Set<string>>(new Set());

  if (firestoreError) {
    throw firestoreError;
  }

  const handleLogout = useCallback(async () => {
    try {
      await signOutFirebase();
    } catch {
      // Ignore signout errors
    }
    setCurrentUser(null);
    setAuthError(null);
    setRawCases([]);
    setMyCaseAcks([]);
    setIncomingEscalations([]);
    setRejectedEscalations([]);
    setNoteNotifications([]);
    setFaqs([]);
    setFaqCategories([]);
    setAnnouncements([]);
    setTeams([]);
    setPositions([]);
    setActiveUsers([]);
    setStaffList([]);
    setLoadingData(true);
    setLoadingFaqs(true);
    setLoadingFaqCategories(true);
    setCaseModalOpen(false);
    setEditingCase(null);
    setChangePasswordOpen(false);
    setStatusFilter('all');
    setSlaFilter('all');
    setTeamFilter(null);
    setSearchQuery('');
    setAlertModalOpen(false);
    setEscalationModalOpen(false);
    seenAlertKeysRef.current.clear();
    seenEscalationKeysRef.current.clear();
    dispatchedSlaWebhookKeysRef.current.clear();
    noteNotifsInitializedRef.current = false;
    seenNoteNotifIdsRef.current.clear();
    deletingExpiredIdsRef.current.clear();
    setActiveView('dashboard');
  }, []);

  // Firebase Auth state listener
  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (!active) return;
      if (!firebaseUser) {
        setCurrentUser(null);
        setCheckingAuth(false);
        return;
      }

      setCheckingAuth(true);
      setAuthError(null);
      try {
        const profile = await resolveAuthenticatedUser(firebaseUser);
        if (!active) return;
        seenAlertKeysRef.current.clear();
        seenEscalationKeysRef.current.clear();
        dispatchedSlaWebhookKeysRef.current.clear();
        noteNotifsInitializedRef.current = false;
        seenNoteNotifIdsRef.current.clear();
        setCurrentUser(profile);
      } catch (err) {
        if (!active) return;
        const msg = err instanceof Error ? err.message : 'ไม่สามารถยืนยันสิทธิ์ผู้ใช้งานได้';
        setAuthError(msg);
        await signOutFirebase().catch(() => {});
        setCurrentUser(null);
      } finally {
        if (active) setCheckingAuth(false);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Unlock Web Audio on any user gesture so SLA bell alerts can play immediately
  useEffect(() => {
    const handleGesture = () => {
      void unlockAudio();
    };
    window.addEventListener('pointerdown', handleGesture, { passive: true });
    window.addEventListener('keydown', handleGesture, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleGesture);
      window.removeEventListener('keydown', handleGesture);
    };
  }, []);

  // Keep currentUser synced in real time with /users/{uid} so team/role changes never leave stale client state
  const currentUid = currentUser?.uid ?? null;
  useEffect(() => {
    if (!currentUid) return;
    return subscribeOwnUserProfile(
      currentUid,
      (fresh) => {
        setCurrentUser((prev) => {
          if (!prev || prev.uid !== fresh.uid) return prev;
          const nextUsername = fresh.username ?? prev.username;
          if (
            prev.staff_id === fresh.staff_id &&
            prev.username === nextUsername &&
            prev.display_name === fresh.display_name &&
            prev.role === fresh.role &&
            prev.position_id === fresh.position_id &&
            prev.position_name === fresh.position_name &&
            prev.team_id === fresh.team_id &&
            prev.team_name === fresh.team_name &&
            prev.is_active === fresh.is_active
          ) {
            return prev;
          }
          return {
            ...fresh,
            username: nextUsername,
          };
        });
      },
      (reason) => {
        setAuthError(reason);
        void signOutFirebase().catch(() => {});
        setCurrentUser(null);
      }
    );
  }, [currentUid]);

  const currentRole = currentUser?.role ?? null;
  const currentTeamId = currentUser?.team_id ?? null;
  const listenerUserRef = useRef<UserPublic | null>(null);
  listenerUserRef.current = currentUser;

  useEffect(() => {
    if (currentRole && currentRole !== 'admin' && activeView === 'admin') {
      setActiveView('dashboard');
    }
  }, [currentRole, activeView]);

  // Attach Firestore real-time listeners only after auth is ready and user profile is resolved
  useEffect(() => {
    const subscribedUser = listenerUserRef.current;
    if (!currentUid || !currentRole || !currentTeamId || !subscribedUser) return;

    setLoadingData(true);
    const unsubs: (() => void)[] = [];
    const onErr = (err: Error) => {
      setFirestoreError(err);
    };

    unsubs.push(subscribeTeams(setTeams, onErr));
    unsubs.push(subscribePositions(setPositions, onErr));
    unsubs.push(subscribeActiveUsers(setActiveUsers, onErr));
    unsubs.push(subscribeMyCaseAcks(currentUid, setMyCaseAcks, onErr));
    unsubs.push(subscribeIncomingEscalations(currentUid, setIncomingEscalations, onErr));
    unsubs.push(
      subscribeRejectedOutgoingEscalations(currentUid, setRejectedEscalations, onErr)
    );
    unsubs.push(
      subscribeMyNoteNotifications(
        currentUid,
        (items) => {
          setNoteNotifications(items);
          if (!noteNotifsInitializedRef.current) {
            noteNotifsInitializedRef.current = true;
            items.forEach((n) => seenNoteNotifIdsRef.current.add(n.id));
            return;
          }
          let hasNewUnread = false;
          let hasNewMention = false;
          for (const item of items) {
            if (!seenNoteNotifIdsRef.current.has(item.id)) {
              seenNoteNotifIdsRef.current.add(item.id);
              if (!item.is_read) {
                hasNewUnread = true;
                if (item.notification_type === 'mention') {
                  hasNewMention = true;
                }
              }
            }
          }
          if (hasNewUnread) {
            void playInternalNoteChime(hasNewMention);
          }
        },
        onErr
      )
    );
    unsubs.push(
      subscribeRawCases(
        subscribedUser,
        (docs) => {
          setRawCases(docs);
          setLoadingData(false);
        },
        onErr
      )
    );

    if (currentRole === 'admin') {
      unsubs.push(subscribeStaffDirectory(setStaffList, onErr));
    }

    setLoadingFaqs(true);
    unsubs.push(
      subscribeFaqs(
        subscribedUser,
        (items) => {
          setFaqs(items);
          setLoadingFaqs(false);
        },
        onErr
      )
    );

    setLoadingFaqCategories(true);
    unsubs.push(
      subscribeFaqCategories(
        (items) => {
          setFaqCategories(items);
          setLoadingFaqCategories(false);
        },
        onErr
      )
    );
    unsubs.push(subscribeTeamAnnouncements(subscribedUser, setAnnouncements, onErr));

    const ticker = setInterval(() => {
      setNowMs(Date.now());
    }, 5000);

    return () => {
      unsubs.forEach((u) => u());
      clearInterval(ticker);
    };
  }, [currentUid, currentRole, currentTeamId]);

  // Enrich cases with live SLA & per-user ack states
  const cases = useMemo(() => {
    return enrichCasesForUser(rawCases, myCaseAcks, nowMs);
  }, [rawCases, myCaseAcks, nowMs]);

  const summary = useMemo(() => {
    if (!currentUser) return null;
    return buildDashboardSummary(currentUser, cases, teams, nowMs);
  }, [currentUser, cases, teams, nowMs]);

  const assignableUsers = useMemo(() => {
    if (!currentUser) return [];
    if (currentUser.role === 'agent') {
      return activeUsers.filter((u) => u.team_id === currentUser.team_id);
    }
    return activeUsers;
  }, [currentUser, activeUsers]);

  const canManageAnnouncements = currentUser?.role === 'admin' || currentUser?.role === 'tl';

  const visibleAnnouncements = useMemo(() => {
    if (!currentUser) return [];
    return filterVisibleAnnouncementsForUser(announcements, currentUser.team_id, nowMs);
  }, [announcements, currentUser, nowMs]);

  // Automatically purge closed cases once their 15-day retention countdown expires
  useEffect(() => {
    if (!currentUser || currentUser.role !== 'admin') return;

    const expiredCases = cases.filter((c) => {
      if (c.status !== 'done') return false;
      const retention = computeClosedCaseRetention(c.resolved_at || c.updated_at, c.status, nowMs);
      return Boolean(retention?.isExpired);
    });

    for (const item of expiredCases) {
      if (deletingExpiredIdsRef.current.has(item.id)) continue;
      deletingExpiredIdsRef.current.add(item.id);
      void deleteCaseDoc(item.id).catch(() => {
        deletingExpiredIdsRef.current.delete(item.id);
      });
    }
  }, [currentUser, cases, nowMs]);

  // Compute unacknowledged SLA alerts for the current user (due today + overdue)
  const unacknowledgedAlerts = useMemo(() => {
    return cases.filter((c) => needsUserAck(c, nowMs));
  }, [cases, nowMs]);

  // Trigger SLA Alert Popup immediately when a new stage (due_today or overdue) enters
  useEffect(() => {
    if (!currentUser) return;

    if (unacknowledgedAlerts.length === 0) {
      setAlertModalOpen(false);
      return;
    }

    const todayStr = toLocalDateInput(nowMs);
    let hasNewAlert = false;
    for (const item of unacknowledgedAlerts) {
      const stage = computeAlertStage(item.sla_due_at, item.status, nowMs);
      if (!stage) continue;
      const key = `${item.id}:${todayStr}:${item.sla_due_at}:${stage}`;
      if (!seenAlertKeysRef.current.has(key)) {
        seenAlertKeysRef.current.add(key);
        hasNewAlert = true;
      }
    }

    if (hasNewAlert) {
      setAlertModalOpen(true);
      setAlertNonce((n) => n + 1);
    }
  }, [currentUser, unacknowledgedAlerts, nowMs]);

  // Dispatch daily server-deduped SLA webhook alerts only when configured SLA date & time is reached
  useEffect(() => {
    if (!currentUser || cases.length === 0) return;
    const todayStr = toLocalDateInput(nowMs);
    if (!todayStr) return;

    for (const item of cases) {
      if (item.status === 'done') continue;
      const stage = computeAlertStage(item.sla_due_at, item.status, nowMs);
      if (stage !== 'due_today' && stage !== 'overdue') continue;
      const normSla = normalizeSlaDateTimeInput(item.sla_due_at) || item.sla_due_at.trim();
      const dedupKey = `sla:${item.id}:${normSla}:${todayStr}:${stage}`.slice(0, 180);
      if (dispatchedSlaWebhookKeysRef.current.has(dedupKey)) continue;
      dispatchedSlaWebhookKeysRef.current.add(dedupKey);

      const targetTeams = Array.from(
        new Set([item.team_id, ...(item.mentioned_team_ids ?? [])].filter(Boolean))
      );
      if (targetTeams.length === 0) continue;

      void dispatchTeamWebhook({
        eventType: stage === 'overdue' ? 'sla_overdue' : 'sla_due',
        teamIds: targetTeams,
        caseId: item.id,
        caseNo: item.case_no.slice(0, 200),
        caseUrl: resolveCaseLinkDisplay(item.case_no, item.case_url).url ?? '',
        issueSummary: item.issue_summary.slice(0, 300),
        slaDueAt: formatSlaWebhookText(item.sla_due_at).slice(0, 64),
        actorName: item.assignee_name || currentUser.display_name,
        dedupKey,
      });
    }
  }, [currentUser, cases, nowMs]);

  // Repeat alert every 30 seconds for users who have NOT clicked acknowledge yet
  useEffect(() => {
    if (!currentUser || unacknowledgedAlerts.length === 0 || caseModalOpen) {
      return;
    }

    const repeatTimer = setInterval(() => {
      setAlertModalOpen(true);
      setAlertNonce((n) => n + 1);
    }, 30000);

    return () => clearInterval(repeatTimer);
  }, [currentUser, unacknowledgedAlerts.length, caseModalOpen]);

  const totalEscalationAlerts = incomingEscalations.length + rejectedEscalations.length;

  // Trigger Escalation Alert Popup immediately on incoming handoff or returned rejection
  useEffect(() => {
    if (!currentUser) return;

    if (totalEscalationAlerts === 0) {
      setEscalationModalOpen(false);
      return;
    }

    let hasNew = false;
    for (const esc of incomingEscalations) {
      const key = `inc:${esc.id}`;
      if (!seenEscalationKeysRef.current.has(key)) {
        seenEscalationKeysRef.current.add(key);
        hasNew = true;
      }
    }
    for (const esc of rejectedEscalations) {
      const key = `rej:${esc.id}`;
      if (!seenEscalationKeysRef.current.has(key)) {
        seenEscalationKeysRef.current.add(key);
        hasNew = true;
      }
    }

    if (hasNew) {
      setEscalationModalOpen(true);
      setEscalationAlertNonce((n) => n + 1);
    }
  }, [currentUser, incomingEscalations, rejectedEscalations, totalEscalationAlerts]);

  // Repeat Escalation Popup every 30s until Accepted/Rejected or sender acknowledges return
  useEffect(() => {
    if (!currentUser || totalEscalationAlerts === 0 || caseModalOpen) {
      return;
    }

    const repeatTimer = setInterval(() => {
      setEscalationModalOpen(true);
      setEscalationAlertNonce((n) => n + 1);
    }, 30000);

    return () => clearInterval(repeatTimer);
  }, [currentUser, totalEscalationAlerts, caseModalOpen]);

  const handleQuickStatus = async (item: CaseItem, nextStatus: CaseStatus) => {
    if (!currentUser) return;
    await updateCaseDoc(currentUser, item, { status: nextStatus }, cases);
  };

  const handleAcknowledgeOne = async (item: CaseItem, note = '') => {
    if (!currentUser) return;
    const ackNow = Date.now();
    await acknowledgeCaseForUser(item, currentUser, note, ackNow);
    setNowMs(ackNow);
  };

  const handleAcknowledgeAll = async (items: CaseItem[]) => {
    if (!currentUser) return;
    const ackNow = Date.now();
    await acknowledgeCasesBulkForUser(items, currentUser, ackNow);
    setNowMs(ackNow);
    setAlertModalOpen(false);
  };

  const handleAcceptEscalation = async (esc: CaseEscalation) => {
    await acceptCaseEscalationDoc(esc);
  };

  const handleRejectEscalation = async (esc: CaseEscalation, reason: string) => {
    await rejectCaseEscalationDoc(esc, reason);
  };

  const handleAcknowledgeRejectedEscalation = async (esc: CaseEscalation) => {
    await acknowledgeRejectedEscalationDoc(esc);
  };

  const handleInspectCaseById = (caseId: string) => {
    const matched = cases.find((c) => c.id === caseId);
    if (matched) {
      setEditingCase(matched);
      setCaseModalOpen(true);
    }
  };

  const handleSelectNoteNotification = async (
    notif: NoteNotification
  ): Promise<'opened' | 'unavailable'> => {
    if (currentUser && !notif.is_read) {
      await markNoteNotificationRead(currentUser.uid, notif.id).catch(() => {});
    }
    const matched = cases.find((c) => c.id === notif.case_id);
    if (matched) {
      setEditingCase(matched);
      setCaseModalOpen(true);
      return 'opened';
    }
    return 'unavailable';
  };

  const handleMarkAllNoteNotificationsRead = async () => {
    if (!currentUser) return;
    await markAllNoteNotificationsRead(currentUser.uid, noteNotifications);
  };

  const handleClearReadNoteNotifications = async () => {
    if (!currentUser) return;
    await clearReadNoteNotifications(currentUser.uid, noteNotifications);
  };

  if (!currentUser) {
    return (
      <LoginView
        checkingAuth={checkingAuth}
        authError={authError}
        onClearError={() => setAuthError(null)}
      />
    );
  }

  const navItems: {
    id: NavView;
    label: string;
    icon: typeof LayoutDashboard;
    badgeCount?: number;
  }[] = [
    { id: 'dashboard', label: 'แดชบอร์ดติดตามเคส', icon: LayoutDashboard },
    { id: 'cases', label: 'รายการเคส To-Do', icon: CheckSquare },
    {
      id: 'announcements',
      label: 'ประกาศทีม',
      icon: Megaphone,
      badgeCount: visibleAnnouncements.length,
    },
    { id: 'faq', label: 'คลังคำตอบ FAQ', icon: BookOpenText },
  ];
  if (currentUser.role === 'admin') {
    navItems.push({ id: 'admin', label: 'จัดการผู้ใช้และทีม', icon: Shield });
  }

  const pageBreadcrumb =
    activeView === 'dashboard'
      ? 'แดชบอร์ดติดตามเคส'
      : activeView === 'cases'
        ? 'รายการเคส To-Do'
        : activeView === 'announcements'
          ? 'ประกาศทีม'
          : activeView === 'faq'
            ? 'คลังคำตอบ FAQ'
            : 'จัดการระบบ (Admin)';

  const userInitial = (currentUser.display_name || currentUser.username || 'U').trim().charAt(0).toUpperCase();

  return (
    <div className="min-h-screen crm-canvas-bg text-slate-900 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 bg-white border-r border-slate-200 flex-col justify-between sticky top-0 h-screen">
        <div>
          <div className="h-16 px-6 border-b border-slate-200 flex items-center gap-3">
            <BrandLogo size="md" />
            <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap">
              CRM Desk
            </span>
          </div>

          <nav className="p-4 space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveView(item.id)}
                  className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-blue-50 text-blue-800'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-blue-700' : 'text-slate-400'}`} />
                  <span className="flex-1 text-left">{item.label}</span>
                  {item.badgeCount !== undefined && item.badgeCount > 0 && (
                    <span
                      className={`font-mono text-xs tabular-nums font-semibold ${
                        active ? 'text-blue-700' : 'text-red-600'
                      }`}
                    >
                      {item.badgeCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Account Summary Footer */}
        <div className="p-4 border-t border-slate-200 space-y-3">
          <div className="px-2 flex items-center gap-2.5">
            <div
              aria-hidden="true"
              className="w-8 h-8 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center justify-center shrink-0"
            >
              {userInitial}
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                {currentUser.display_name}
              </div>
              <div className="text-xs text-slate-500 mt-0.5 truncate">
                {currentUser.position_name} · {currentUser.team_name}
              </div>
              {currentUser.username && (
                <div className="text-xs font-mono text-slate-400 mt-0.5 truncate">
                  @{currentUser.username}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setChangePasswordOpen(true)}
              className="crm-btn-interactive w-full flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-3 py-2 text-xs font-medium text-slate-700 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>เปลี่ยนรหัสผ่าน</span>
            </button>

            <button
              type="button"
              onClick={handleLogout}
              className="crm-btn-interactive w-full flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>ออกจากระบบ</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative w-72 max-w-[85vw] bg-white h-full border-r border-slate-200 flex flex-col justify-between p-4">
            <div>
              <div className="flex items-center justify-between pb-4 border-b border-slate-200">
                <div className="flex items-center gap-2.5">
                  <BrandLogo size="sm" />
                  <span className="text-lg font-bold text-slate-900">CRM Desk</span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="ปิดเมนู"
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <nav className="mt-4 space-y-1">
                {navItems.map((item) => {
                  const Icon = item.icon;
                  const active = activeView === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setActiveView(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium ${
                        active ? 'bg-blue-50 text-blue-800' : 'text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="flex-1 text-left">{item.label}</span>
                      {item.badgeCount !== undefined && item.badgeCount > 0 && (
                        <span
                          className={`font-mono text-xs tabular-nums font-semibold ${
                            active ? 'text-blue-700' : 'text-red-600'
                          }`}
                        >
                          {item.badgeCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>

            <div className="border-t border-slate-200 pt-4 space-y-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">{currentUser.display_name}</div>
                <div className="text-xs text-slate-500">
                  {currentUser.position_name} · {currentUser.team_name}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setChangePasswordOpen(true);
                }}
                className="w-full flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>เปลี่ยนรหัสผ่าน</span>
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="w-full flex items-center justify-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>ออกจากระบบ</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Header Bar */}
        <header className="h-16 crm-glass-header border-b border-slate-200/90 px-4 sm:px-8 flex items-center justify-between gap-4 shrink-0 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="เปิดเมนู"
              className="lg:hidden p-2 rounded-lg text-slate-600 hover:bg-slate-100"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm text-slate-500 min-w-0 truncate">
              <span className="font-medium text-slate-900 truncate">{pageBreadcrumb}</span>
              <span aria-hidden="true">/</span>
              <span className="truncate">{currentUser.team_name}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {totalEscalationAlerts > 0 && (
              <button
                type="button"
                onClick={() => setEscalationModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ArrowRightLeft className="w-3.5 h-3.5 shrink-0" />
                <span className="tabular-nums">แจ้งเตือนส่งต่อ ({totalEscalationAlerts})</span>
              </button>
            )}

            {unacknowledgedAlerts.length > 0 && (
              <button
                type="button"
                onClick={() => setAlertModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span className="tabular-nums">แจ้งเตือน SLA ({unacknowledgedAlerts.length})</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setEditingCase(null);
                setCaseModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-3.5 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              <span>เพิ่มเคส</span>
            </button>

            <NoteNotificationBell
              notifications={noteNotifications}
              onSelectNotification={handleSelectNoteNotification}
              onMarkAllRead={handleMarkAllNoteNotificationsRead}
              onClearRead={handleClearReadNoteNotifications}
            />
          </div>
        </header>

        {/* Pinned Team Incident / Announcement Banner (hidden on Announcements view to avoid duplication) */}
        {activeView !== 'announcements' && (
          <TeamAnnouncementBanner
            announcements={visibleAnnouncements}
            cases={cases}
            canManage={canManageAnnouncements}
            onOpenManageModal={() => setActiveView('announcements')}
            onInspectCase={(item) => {
              setEditingCase(item);
              setCaseModalOpen(true);
            }}
            onNotify={showToast}
          />
        )}

        {/* Main Viewport */}
        <main key={activeView} className="crm-view-enter flex-1 p-4 sm:p-8 max-w-[1440px] w-full mx-auto">
          {activeView === 'dashboard' && (
            <DashboardView
              currentUser={currentUser}
              summary={summary}
              cases={cases}
              nowMs={nowMs}
              loading={loadingData}
              onCreateCase={() => {
                setEditingCase(null);
                setCaseModalOpen(true);
              }}
              onInspectCase={(item) => {
                setEditingCase(item);
                setCaseModalOpen(true);
              }}
              onQuickStatus={handleQuickStatus}
              onOpenAlertModal={() => setAlertModalOpen(true)}
              onFilterByTeam={(tid) => {
                setTeamFilter(tid);
                setActiveView('cases');
              }}
              onGoToCases={() => setActiveView('cases')}
              onSelectKpiFilter={({ status, sla }) => {
                setStatusFilter(status);
                setSlaFilter(sla);
                setTeamFilter(null);
                setActiveView('cases');
              }}
              onNotify={showToast}
            />
          )}

          {activeView === 'cases' && (
            <CaseListView
              currentUser={currentUser}
              cases={cases}
              teams={teams}
              nowMs={nowMs}
              loading={loadingData}
              statusFilter={statusFilter}
              slaFilter={slaFilter}
              teamFilter={teamFilter}
              searchQuery={searchQuery}
              onStatusFilterChange={setStatusFilter}
              onSlaFilterChange={setSlaFilter}
              onTeamFilterChange={setTeamFilter}
              onSearchChange={setSearchQuery}
              onCreateCase={() => {
                setEditingCase(null);
                setCaseModalOpen(true);
              }}
              onInspectCase={(item) => {
                setEditingCase(item);
                setCaseModalOpen(true);
              }}
              onQuickStatus={handleQuickStatus}
              onAcknowledgeOne={(item) => handleAcknowledgeOne(item)}
              onNotify={showToast}
            />
          )}

          {activeView === 'announcements' && (
            <AnnouncementsView
              currentUser={currentUser}
              teams={teams}
              announcements={announcements}
              cases={cases}
              nowMs={nowMs}
              onInspectCase={(item) => {
                setEditingCase(item);
                setCaseModalOpen(true);
              }}
              onNotify={showToast}
            />
          )}

          {activeView === 'faq' && (
            <FaqView
              currentUser={currentUser}
              faqs={faqs}
              faqCategories={faqCategories}
              loading={loadingFaqs}
              loadingCategories={loadingFaqCategories}
              onNotify={showToast}
            />
          )}

          {activeView === 'admin' && currentUser.role === 'admin' && (
            <AdminPanelView
              currentUser={currentUser}
              teams={teams}
              positions={positions}
              staffList={staffList}
              cases={cases}
            />
          )}
        </main>
      </div>

      {/* Create / Edit / Inspect Case Modal */}
      <CaseModal
        open={caseModalOpen}
        editingCase={editingCase}
        currentUser={currentUser}
        nowMs={nowMs}
        teams={teams}
        assignableUsers={assignableUsers}
        allActiveUsers={activeUsers}
        existingCases={cases}
        incomingEscalations={incomingEscalations}
        rejectedEscalations={rejectedEscalations}
        onAcceptEscalation={handleAcceptEscalation}
        onRejectEscalation={handleRejectEscalation}
        onAcknowledgeRejectedEscalation={handleAcknowledgeRejectedEscalation}
        onSwitchToCase={(item) => setEditingCase(item)}
        onClose={() => {
          setCaseModalOpen(false);
          setEditingCase(null);
        }}
      />

      {/* Real-time SLA Alert Popup requiring per-user acknowledgment */}
      <SlaAlertModal
        open={alertModalOpen}
        alerts={unacknowledgedAlerts}
        nowMs={nowMs}
        alertNonce={alertNonce}
        onAcknowledgeOne={handleAcknowledgeOne}
        onAcknowledgeAll={handleAcknowledgeAll}
        onInspectCase={(item) => {
          setEditingCase(item);
          setCaseModalOpen(true);
        }}
        onClose={() => setAlertModalOpen(false)}
      />

      {/* Real-time Escalation Incoming & Rejected Return Alert Popup */}
      <EscalationAlertModal
        open={escalationModalOpen}
        incomingEscalations={incomingEscalations}
        rejectedEscalations={rejectedEscalations}
        alertNonce={escalationAlertNonce}
        onAccept={handleAcceptEscalation}
        onReject={handleRejectEscalation}
        onAcknowledgeRejected={handleAcknowledgeRejectedEscalation}
        onInspectCaseById={handleInspectCaseById}
        onClose={() => setEscalationModalOpen(false)}
      />

      {/* Change Own Password Modal */}
      <ChangePasswordModal
        open={changePasswordOpen}
        username={currentUser.username}
        onClose={() => setChangePasswordOpen(false)}
      />

      {/* Non-blocking Toast Feedback */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
