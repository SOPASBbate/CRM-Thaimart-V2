import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Megaphone,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Send,
  Settings2,
  ShieldAlert,
  Trash2,
  Webhook,
} from 'lucide-react';
import {
  ANNOUNCEMENT_PRESETS,
  filterVisibleAnnouncementsForUser,
  getAnnouncementSeverityLabel,
  isAnnouncementExpired,
  sortAllAnnouncementsForManager,
} from '../lib/announcements.ts';
import { resolveCaseLinkDisplay } from '../lib/caseLink.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import {
  createTeamAnnouncementDoc,
  deleteTeamAnnouncementDoc,
  formatActionErrorMessage,
  toggleTeamAnnouncementActiveDoc,
  updateTeamAnnouncementDoc,
} from '../lib/firestoreService.ts';
import { formatThaiDate, formatThaiDateTime } from '../lib/sla.ts';
import {
  WEBHOOK_PLATFORM_LABELS,
  deleteAnnouncementWebhook,
  dispatchAnnouncementWebhook,
  fetchAnnouncementWebhook,
  isWebhookStaticFallbackMode,
  saveAnnouncementWebhook,
  testAnnouncementWebhook,
} from '../lib/webhookService.ts';
import type {
  AnnouncementSeverity,
  AnnouncementWebhookConfig,
  CaseItem,
  Team,
  TeamAnnouncement,
  UserPublic,
} from '../types.ts';

interface AnnouncementsViewProps {
  currentUser: UserPublic;
  teams: Team[];
  announcements: TeamAnnouncement[];
  cases: CaseItem[];
  nowMs: number;
  onInspectCase: (item: CaseItem) => void;
  onNotify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

export const AnnouncementsView: React.FC<AnnouncementsViewProps> = ({
  currentUser,
  teams,
  announcements,
  cases,
  nowMs,
  onInspectCase,
  onNotify,
}) => {
  const canManage = currentUser.role === 'admin' || currentUser.role === 'tl';
  const formTopRef = useRef<HTMLDivElement | null>(null);

  // Separate Announcement Lark Webhook config (TL & Admin only)
  const [webhookCfg, setWebhookCfg] = useState<AnnouncementWebhookConfig | null>(null);
  const [loadingWebhook, setLoadingWebhook] = useState(false);
  const [showWebhookConfig, setShowWebhookConfig] = useState(false);
  const [whChannelName, setWhChannelName] = useState('กลุ่มประกาศทีม (Lark)');
  const [whUrlInput, setWhUrlInput] = useState('');
  const [whSecretInput, setWhSecretInput] = useState('');
  const [whShowSecret, setWhShowSecret] = useState(false);
  const [whClearSecret, setWhClearSecret] = useState(false);
  const [whEnabled, setWhEnabled] = useState(true);
  const [whBusy, setWhBusy] = useState(false);
  const [webhookStaticFallback, setWebhookStaticFallback] = useState(false);

  // Create / Edit announcement form state
  const [editingItem, setEditingItem] = useState<TeamAnnouncement | null>(null);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState<AnnouncementSeverity>('critical');
  const [scopeTeamId, setScopeTeamId] = useState<string>('all');
  const [referenceCaseNo, setReferenceCaseNo] = useState('');
  const [actionGuide, setActionGuide] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [sendToLarkOnSave, setSendToLarkOnSave] = useState(true);

  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sendingLarkId, setSendingLarkId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Search & Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [severityFilter, setSeverityFilter] = useState<'all' | AnnouncementSeverity>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'live' | 'inactive'>('all');

  useEffect(() => {
    if (!canManage) return;
    let active = true;
    setLoadingWebhook(true);
    fetchAnnouncementWebhook()
      .then((cfg) => {
        if (!active) return;
        setWebhookCfg(cfg);
        setWhChannelName(cfg.channel_name || 'กลุ่มประกาศทีม (Lark)');
        setWhEnabled(cfg.has_webhook ? cfg.enabled : true);
        setWebhookStaticFallback(
          isWebhookStaticFallbackMode() || cfg.storage_source === 'firestore'
        );
      })
      .catch(() => {
        // Non-blocking on initial render
      })
      .finally(() => {
        if (active) setLoadingWebhook(false);
      });
    return () => {
      active = false;
    };
  }, [canManage]);

  const openWebhookPanel = () => {
    setErrorMsg(null);
    setWhUrlInput('');
    setWhSecretInput('');
    setWhShowSecret(false);
    setWhClearSecret(false);
    setWhChannelName(webhookCfg?.channel_name || 'กลุ่มประกาศทีม (Lark)');
    setWhEnabled(webhookCfg?.has_webhook ? webhookCfg.enabled : true);
    setShowWebhookConfig((prev) => !prev);
  };

  const resetForm = () => {
    setEditingItem(null);
    setTitle('');
    setMessage('');
    setSeverity('critical');
    setScopeTeamId('all');
    setReferenceCaseNo('');
    setActionGuide('');
    setExpiresAt('');
    setIsActive(true);
    setErrorMsg(null);
    setConfirmDeleteId(null);
  };

  const startEdit = (item: TeamAnnouncement) => {
    setEditingItem(item);
    setTitle(item.title);
    setMessage(item.message);
    setSeverity(item.severity);
    setScopeTeamId(item.scope_team_id || 'all');
    setReferenceCaseNo(item.reference_case_no || '');
    setActionGuide(item.action_guide || '');
    setExpiresAt(item.expires_at || '');
    setIsActive(item.is_active);
    setErrorMsg(null);
    setConfirmDeleteId(null);
    formTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const applyPreset = (preset: (typeof ANNOUNCEMENT_PRESETS)[number]) => {
    setEditingItem(null);
    setSeverity(preset.severity);
    setTitle(preset.title);
    setMessage(preset.message);
    setActionGuide(preset.action_guide);
    setIsActive(true);
    setErrorMsg(null);
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (whBusy) return;
    setErrorMsg(null);
    const trimmedUrl = whUrlInput.trim();
    const trimmedSecret = whSecretInput.trim();
    if (!webhookCfg?.has_webhook && !trimmedUrl) {
      setErrorMsg('กรุณาระบุ Webhook URL ของกลุ่ม Lark สำหรับประกาศทีม (https://...)');
      return;
    }

    setWhBusy(true);
    try {
      const saved = await saveAnnouncementWebhook({
        channel_name: whChannelName.trim() || 'กลุ่มประกาศทีม (Lark)',
        ...(trimmedUrl ? { webhook_url: trimmedUrl } : {}),
        ...(whClearSecret
          ? { clear_secret: true }
          : trimmedSecret
            ? { signing_secret: trimmedSecret }
            : {}),
        enabled: whEnabled,
      });
      setWebhookCfg(saved);
      setWebhookStaticFallback(
        isWebhookStaticFallbackMode() || saved.storage_source === 'firestore'
      );
      setWhUrlInput('');
      setWhSecretInput('');
      setWhClearSecret(false);
      setShowWebhookConfig(false);
      onNotify('บันทึกกลุ่มแชท Lark สำหรับประกาศทีมเรียบร้อยแล้ว', 'success');
    } catch (err) {
      setErrorMsg(
        formatActionErrorMessage(err, 'ไม่สามารถบันทึกการตั้งค่ากลุ่มประกาศทีมได้')
      );
    } finally {
      setWhBusy(false);
    }
  };

  const handleTestWebhook = async () => {
    if (whBusy) return;
    setErrorMsg(null);
    setWhBusy(true);
    try {
      const res = await testAnnouncementWebhook();
      setWebhookStaticFallback(isWebhookStaticFallbackMode());
      if (res.webhook) setWebhookCfg(res.webhook);
      if (res.ok) {
        const isStaticLark =
          isWebhookStaticFallbackMode() && res.webhook?.platform === 'lark';
        onNotify(
          isStaticLark
            ? 'ส่งข้อความทดสอบเข้ากลุ่มประกาศทีมแล้ว (โหมด Static ส่งตรงจากเบราว์เซอร์ — กรุณาเช็กข้อความในกลุ่ม Lark หากไม่ขึ้นให้ตรวจ Custom Keywords เช่น "ประกาศ")'
            : 'ส่งข้อความทดสอบเข้ากลุ่มประกาศทีมบน Lark สำเร็จแล้ว',
          'success'
        );
      } else {
        const msg = res.error || 'ส่งข้อความทดสอบเข้ากลุ่มประกาศทีมไม่สำเร็จ';
        setErrorMsg(msg);
        onNotify(msg, 'error');
      }
    } catch (err) {
      const msg = formatActionErrorMessage(err, 'ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมได้');
      setErrorMsg(msg);
      onNotify(msg, 'error');
    } finally {
      setWhBusy(false);
    }
  };

  const handleDeleteWebhook = async () => {
    if (whBusy) return;
    setErrorMsg(null);
    setWhBusy(true);
    try {
      await deleteAnnouncementWebhook();
      setWebhookStaticFallback(isWebhookStaticFallbackMode());
      setWebhookCfg({
        has_webhook: false,
        channel_name: '',
        masked_url: '',
        platform: 'custom',
        has_secret: false,
        enabled: false,
        last_status: null,
        last_error: '',
        last_sent_at: null,
        updated_at: null,
      });
      setWhUrlInput('');
      setWhSecretInput('');
      setWhClearSecret(false);
      setShowWebhookConfig(false);
      onNotify('ยกเลิกการเชื่อมต่อกลุ่ม Lark สำหรับประกาศทีมแล้ว', 'success');
    } catch (err) {
      setErrorMsg(formatActionErrorMessage(err, 'ไม่สามารถลบการเชื่อมต่อกลุ่มประกาศทีมได้'));
    } finally {
      setWhBusy(false);
    }
  };

  const resolveScopeTeamLabel = (tid: string, fallbackName?: string) => {
    if (tid === 'all') return 'ทุกทีม (Global)';
    const matched = teams.find((t) => t.id === tid);
    return matched?.name || fallbackName || tid;
  };

  const sendAnnouncementToLarkGroup = async (payload: {
    announcementId: string;
    title: string;
    message: string;
    severity: AnnouncementSeverity;
    scopeTeamName: string;
    referenceCaseNo: string;
    actionGuide: string;
    expiresAt: string;
  }) => {
    const cleanRef = payload.referenceCaseNo.trim();
    const matchedCase = cleanRef
      ? cases.find(
          (c) =>
            c.case_no.trim().toLowerCase() === cleanRef.toLowerCase() ||
            c.id.trim().toLowerCase() === cleanRef.toLowerCase()
        )
      : undefined;
    const refUrl = matchedCase
      ? resolveCaseLinkDisplay(matchedCase.case_no, matchedCase.case_url).url ?? ''
      : cleanRef
        ? resolveCaseLinkDisplay(cleanRef).url ?? ''
        : '';

    const res = await dispatchAnnouncementWebhook({
      announcementId: payload.announcementId,
      title: payload.title,
      message: payload.message,
      severity: payload.severity,
      scopeTeamName: payload.scopeTeamName,
      referenceCaseNo: cleanRef,
      referenceCaseUrl: refUrl,
      actionGuide: payload.actionGuide,
      expiresAt: payload.expiresAt,
      actorName: currentUser.display_name || currentUser.username || 'TL / Admin',
    });

    // Refresh webhook status quietly
    void fetchAnnouncementWebhook()
      .then((cfg) => setWebhookCfg(cfg))
      .catch(() => {});

    return res;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setErrorMsg(null);
    setSaving(true);
    try {
      const payload = {
        title,
        message,
        severity,
        scope_team_id: scopeTeamId,
        reference_case_no: referenceCaseNo,
        action_guide: actionGuide,
        is_active: isActive,
        expires_at: expiresAt,
      };
      let targetId = editingItem?.id ?? '';
      if (editingItem) {
        await updateTeamAnnouncementDoc(currentUser, editingItem, payload, teams);
      } else {
        targetId = await createTeamAnnouncementDoc(currentUser, payload, teams);
      }

      const canDispatchLark =
        sendToLarkOnSave && Boolean(webhookCfg?.has_webhook) && Boolean(webhookCfg?.enabled);

      if (canDispatchLark) {
        const dispatchRes = await sendAnnouncementToLarkGroup({
          announcementId: targetId,
          title: title.trim(),
          message: message.trim(),
          severity,
          scopeTeamName: resolveScopeTeamLabel(scopeTeamId),
          referenceCaseNo: referenceCaseNo.trim(),
          actionGuide: actionGuide.trim(),
          expiresAt: expiresAt.trim(),
        });

        if (dispatchRes.sent) {
          onNotify(
            editingItem
              ? 'อัปเดตประกาศและส่งแจ้งเตือนเข้ากลุ่ม Lark เรียบร้อยแล้ว'
              : 'บันทึกประกาศและส่งแจ้งเตือนเข้ากลุ่ม Lark เรียบร้อยแล้ว',
            'success'
          );
        } else {
          onNotify(
            dispatchRes.error
              ? `บันทึกประกาศแล้ว แต่ส่งเข้ากลุ่ม Lark ไม่สำเร็จ: ${dispatchRes.error}`
              : 'บันทึกประกาศเรียบร้อยแล้ว',
            dispatchRes.error ? 'error' : 'success'
          );
        }
      } else {
        onNotify(
          editingItem
            ? 'อัปเดตประกาศทีมเรียบร้อยแล้ว'
            : isActive
              ? 'ปักหมุดประกาศทีมด้านบนหน้าเว็บแล้ว'
              : 'บันทึกประกาศทีมเรียบร้อยแล้ว',
          'success'
        );
      }

      resetForm();
    } catch (err) {
      setErrorMsg(formatActionErrorMessage(err, 'ไม่สามารถบันทึกประกาศทีมได้'));
    } finally {
      setSaving(false);
    }
  };

  const handleResendToLark = async (item: TeamAnnouncement) => {
    if (sendingLarkId) return;
    if (!webhookCfg?.has_webhook) {
      setShowWebhookConfig(true);
      onNotify('กรุณาเชื่อมต่อ Webhook กลุ่ม Lark สำหรับประกาศทีมก่อนส่งแจ้งเตือน', 'info');
      return;
    }
    if (!webhookCfg.enabled) {
      setShowWebhookConfig(true);
      onNotify('Webhook กลุ่มประกาศทีมถูกปิดใช้งานชั่วคราว กรุณาเปิดใช้งานก่อนส่ง', 'info');
      return;
    }

    setSendingLarkId(item.id);
    try {
      const res = await sendAnnouncementToLarkGroup({
        announcementId: item.id,
        title: item.title,
        message: item.message,
        severity: item.severity,
        scopeTeamName: resolveScopeTeamLabel(item.scope_team_id, item.scope_team_name),
        referenceCaseNo: item.reference_case_no,
        actionGuide: item.action_guide,
        expiresAt: item.expires_at,
      });
      if (res.sent) {
        onNotify(`ส่งประกาศ "${item.title}" เข้ากลุ่ม Lark เรียบร้อยแล้ว`, 'success');
      } else {
        onNotify(res.error || 'ไม่สามารถส่งประกาศเข้ากลุ่ม Lark ได้', 'error');
      }
    } finally {
      setSendingLarkId(null);
    }
  };

  const handleTogglePin = async (item: TeamAnnouncement) => {
    if (busyId) return;
    setErrorMsg(null);
    setBusyId(item.id);
    try {
      await toggleTeamAnnouncementActiveDoc(currentUser, item);
      onNotify(
        item.is_active ? 'ถอดหมุดประกาศออกจากด้านบนเว็บแล้ว' : 'ปักหมุดประกาศแสดงด้านบนเว็บแล้ว',
        'success'
      );
    } catch (err) {
      setErrorMsg(formatActionErrorMessage(err, 'ไม่สามารถเปลี่ยนสถานะปักหมุดได้'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: TeamAnnouncement) => {
    if (busyId) return;
    setErrorMsg(null);
    setBusyId(item.id);
    try {
      await deleteTeamAnnouncementDoc(currentUser, item.id);
      if (editingItem?.id === item.id) {
        resetForm();
      }
      setConfirmDeleteId(null);
      onNotify('ลบประกาศเรียบร้อยแล้ว', 'success');
    } catch (err) {
      setErrorMsg(formatActionErrorMessage(err, 'ไม่สามารถลบประกาศได้'));
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyGuide = async (item: TeamAnnouncement) => {
    const ok = await copyTextToClipboard(item.action_guide);
    if (ok) {
      setCopiedId(item.id);
      onNotify('คัดลอกสคริปต์แจ้งร้านค้าแล้ว', 'success');
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === item.id ? null : prev));
      }, 1500);
    } else {
      onNotify('ไม่สามารถคัดลอกข้อความได้', 'error');
    }
  };

  const handleReferenceCaseClick = async (refCaseNo: string) => {
    const normalized = refCaseNo.trim().toLowerCase();
    const matched = cases.find(
      (c) =>
        c.case_no.trim().toLowerCase() === normalized ||
        c.id.trim().toLowerCase() === normalized
    );
    if (matched) {
      onInspectCase(matched);
      return;
    }
    const linkInfo = resolveCaseLinkDisplay(refCaseNo);
    if (linkInfo.url) {
      window.open(linkInfo.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const ok = await copyTextToClipboard(refCaseNo);
    onNotify(
      ok ? `คัดลอกเลขเคสอ้างอิง ${refCaseNo} แล้ว` : 'ไม่สามารถเปิดเคสอ้างอิงได้',
      ok ? 'success' : 'error'
    );
  };

  const baseAnnouncements = useMemo(() => {
    if (canManage) {
      return sortAllAnnouncementsForManager(announcements, nowMs);
    }
    return filterVisibleAnnouncementsForUser(announcements, currentUser.team_id, nowMs);
  }, [announcements, canManage, currentUser.team_id, nowMs]);

  const filteredAnnouncements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return baseAnnouncements.filter((item) => {
      if (severityFilter !== 'all' && item.severity !== severityFilter) {
        return false;
      }
      if (canManage && statusFilter !== 'all') {
        const isLive = item.is_active && !isAnnouncementExpired(item.expires_at, nowMs);
        if (statusFilter === 'live' && !isLive) return false;
        if (statusFilter === 'inactive' && isLive) return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.message.toLowerCase().includes(q) ||
        item.action_guide.toLowerCase().includes(q) ||
        item.reference_case_no.toLowerCase().includes(q) ||
        item.scope_team_name.toLowerCase().includes(q)
      );
    });
  }, [baseAnnouncements, canManage, nowMs, searchQuery, severityFilter, statusFilter]);

  const liveCount = useMemo(
    () =>
      baseAnnouncements.filter(
        (item) => item.is_active && !isAnnouncementExpired(item.expires_at, nowMs)
      ).length,
    [baseAnnouncements, nowMs]
  );

  const isLarkTyped =
    whUrlInput.includes('larksuite.com') || whUrlInput.includes('feishu.cn');
  const showLarkHint = isLarkTyped || (!whUrlInput.trim() && webhookCfg?.platform === 'lark');

  return (
    <div className="space-y-6" ref={formTopRef}>
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">ประกาศสำคัญประจำวันของทีม</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {canManage
              ? 'ปักหมุดแจ้งเตือนด้านบนเว็บและส่งประกาศเข้ากลุ่ม Lark แยกต่างหาก (ไม่ปะปนกับกลุ่มแจ้งเตือนเคส)'
              : 'รวมประกาศสำคัญ เหตุระบบขัดข้อง และสคริปต์แนะนำสำหรับแจ้งร้านค้าประจำวัน'}
          </p>
        </div>

        {canManage && (
          <button
            type="button"
            onClick={openWebhookPanel}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-800 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <Webhook className="w-4 h-4 text-blue-700 shrink-0" />
            <span>
              {showWebhookConfig
                ? 'ซ่อนการตั้งค่ากลุ่ม Lark'
                : 'ตั้งค่ากลุ่ม Lark สำหรับประกาศ (แยกจากเคส)'}
            </span>
            {webhookCfg?.has_webhook && (
              <span
                className={`font-semibold ${
                  webhookCfg.enabled ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                · {webhookCfg.enabled ? 'เชื่อมต่อแล้ว' : 'ปิดชั่วคราว'}
              </span>
            )}
          </button>
        )}
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Dedicated Announcement Lark Webhook Config Card (TL & Admin) */}
      {canManage && showWebhookConfig && (
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Webhook className="w-4 h-4 text-blue-700" />
                <h2 className="text-sm font-semibold text-slate-900">
                  กลุ่ม Lark สำหรับส่งประกาศทีม (กลุ่มแยกไม่เกี่ยวกับเคส)
                </h2>
                {webhookCfg?.has_webhook ? (
                  <span
                    className={`text-xs font-semibold ${
                      webhookCfg.enabled ? 'text-emerald-700' : 'text-slate-500'
                    }`}
                  >
                    · {webhookCfg.enabled ? 'เปิดใช้งาน' : 'ปิดชั่วคราว'}
                  </span>
                ) : (
                  <span className="text-xs text-slate-500">· ยังไม่ได้เชื่อมต่อ</span>
                )}
              </div>
              <p className="text-xs text-slate-500">
                Webhook นี้ใช้สำหรับส่งประกาศสำคัญของทีมเท่านั้น ไม่เกี่ยวข้องและไม่ปะปนกับห้องแชทแจ้งเตือนเคสของแต่ละทีม
              </p>
              {webhookStaticFallback && (
                <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 leading-relaxed">
                  โหมดฐานข้อมูลคลาวด์ + ส่งตรงจากเบราว์เซอร์ (Static Direct): สามารถบันทึก URL และยิงประกาศเข้ากลุ่ม Lark ได้ทันทีจากหน้าเว็บ (สำหรับบอท Lark ในโหมด Static แนะนำให้ตั้ง <span className="font-semibold">Custom Keywords</span> เช่น คำว่า &quot;ประกาศ&quot; แทน Signing Secret)
                </div>
              )}
              {webhookCfg?.has_webhook && (
                <div className="pt-1 space-y-1 text-xs">
                  <div className="font-medium text-slate-700">
                    ชื่อห้อง: {webhookCfg.channel_name || 'กลุ่มประกาศทีม'} ·{' '}
                    <span className="text-slate-500">
                      {WEBHOOK_PLATFORM_LABELS[webhookCfg.platform ?? 'custom']}
                    </span>
                    {webhookCfg.has_secret && (
                      <span className="inline-flex items-center gap-1 ml-2 text-amber-700 font-medium">
                        <Lock className="w-3 h-3" />
                        <span>Signing Secret</span>
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-slate-500 break-all">{webhookCfg.masked_url}</div>
                  {webhookCfg.last_status && (
                    <div className="flex items-center gap-1.5">
                      {webhookCfg.last_status === 'success' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                      )}
                      <span
                        className={
                          webhookCfg.last_status === 'success'
                            ? 'text-emerald-700'
                            : 'text-red-700'
                        }
                      >
                        {webhookCfg.last_status === 'success'
                          ? 'ส่งล่าสุดสำเร็จ'
                          : webhookCfg.last_error || 'ส่งล่าสุดไม่สำเร็จ'}
                      </span>
                      {webhookCfg.last_sent_at && (
                        <span className="text-slate-400">
                          · {formatThaiDateTime(webhookCfg.last_sent_at)}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {webhookCfg?.has_webhook && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={whBusy}
                  onClick={() => void handleTestWebhook()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 disabled:opacity-60 px-3 py-1.5 text-xs font-medium text-blue-800 whitespace-nowrap cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{whBusy ? 'กำลังส่ง...' : 'ทดสอบส่งเข้ากลุ่ม'}</span>
                </button>
                <button
                  type="button"
                  disabled={whBusy}
                  onClick={() => void handleDeleteWebhook()}
                  aria-label="ลบกลุ่ม Webhook ประกาศทีม"
                  className="rounded-lg border border-red-200 bg-white hover:bg-red-50 disabled:opacity-60 p-1.5 text-red-700 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          <form onSubmit={handleSaveWebhook} className="border-t border-slate-200 pt-4 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  ชื่อกลุ่ม / ห้องแชทอ้างอิง
                </label>
                <input
                  type="text"
                  maxLength={100}
                  value={whChannelName}
                  onChange={(e) => setWhChannelName(e.target.value)}
                  placeholder="เช่น กลุ่มประกาศ Team Operation"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Webhook URL ของกลุ่มประกาศทีม (ต้องเป็น HTTPS)
                </label>
                <input
                  type="url"
                  value={whUrlInput}
                  onChange={(e) => setWhUrlInput(e.target.value)}
                  placeholder={
                    webhookCfg?.has_webhook
                      ? 'เว้นว่างไว้หากใช้ URL เดิมที่บันทึกไว้ หรือวาง URL ใหม่เพื่อเปลี่ยน'
                      : 'https://open.larksuite.com/open-apis/bot/v2/hook/...'
                  }
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 font-mono focus:border-blue-600 focus:outline-none"
                />
              </div>
            </div>

            {showLarkHint && (
              <p className="text-[11px] text-violet-800">
                ตรวจพบ Lark / Feishu: ระบบจะส่งเป็นการ์ด Interactive Card แยกสีไม่ซ้ำแจ้งเตือนเคส (วิกฤต = แดงเข้ม Carmine + แท็กน้ำเงิน · เฝ้าระวัง = เหลือง Yellow · ทั่วไป = ม่วง Violet) พร้อมสคริปต์สำหรับแจ้งร้านค้า (หากเปิด Custom Keywords ในบอท Lark แนะนำให้ตั้งคำว่า &quot;ประกาศ&quot;)
              </p>
            )}

            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-slate-500" />
                  <span>Signing Secret ของบอทประกาศ Lark (ไม่บังคับ)</span>
                </label>
                {webhookCfg?.has_secret && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-red-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={whClearSecret}
                      onChange={(e) => {
                        setWhClearSecret(e.target.checked);
                        if (e.target.checked) setWhSecretInput('');
                      }}
                      className="rounded border-slate-300 text-red-600 focus:ring-red-500"
                    />
                    <span>ล้าง Secret เดิมออก</span>
                  </label>
                )}
              </div>
              <div className="relative">
                <input
                  type={whShowSecret ? 'text' : 'password'}
                  value={whSecretInput}
                  disabled={whClearSecret || webhookStaticFallback}
                  onChange={(e) => setWhSecretInput(e.target.value)}
                  placeholder={
                    webhookStaticFallback
                      ? 'โหมด Static ไม่รองรับ Signing Secret — กรุณาใช้ Custom Keywords (เช่น "ประกาศ") ในบอท Lark แทน'
                      : webhookCfg?.has_secret
                        ? 'บันทึก Secret ไว้แล้ว — เว้นว่างเพื่อใช้ค่าเดิม หรือกรอกใหม่เพื่อเปลี่ยน'
                        : 'คัดลอก Secret จาก Lark Group Bot → Security Settings → Signature Verification'
                  }
                  className="w-full rounded-lg border border-slate-300 bg-white pl-3 pr-9 py-2 text-xs text-slate-900 font-mono focus:border-blue-600 focus:outline-none disabled:bg-slate-100 disabled:text-slate-500"
                />
                <button
                  type="button"
                  onClick={() => setWhShowSecret((v) => !v)}
                  aria-label={whShowSecret ? 'ซ่อน Secret' : 'แสดง Secret'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {whShowSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={whEnabled}
                  onChange={(e) => setWhEnabled(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>เปิดใช้งานการส่งประกาศเข้ากลุ่ม Lark นี้</span>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowWebhookConfig(false)}
                  className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-700 cursor-pointer"
                >
                  ปิด
                </button>
                <button
                  type="submit"
                  disabled={whBusy}
                  className="rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-60 px-4 py-2 text-xs font-medium text-white cursor-pointer"
                >
                  {whBusy ? 'กำลังบันทึก...' : 'บันทึกกลุ่ม Lark'}
                </button>
              </div>
            </div>
          </form>
        </section>
      )}

      {/* Create / Edit Announcement Form (TL & Admin) */}
      {canManage && (
        <form
          onSubmit={handleSubmit}
          className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="text-sm font-semibold text-slate-900">
              {editingItem ? `แก้ไขประกาศ: ${editingItem.title}` : 'สร้างและปักหมุดประกาศทีมใหม่'}
            </div>
            {!editingItem && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-slate-500 mr-1">เทมเพลตด่วน:</span>
                {ANNOUNCEMENT_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer transition-colors"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                ระดับความสำคัญ
              </label>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-lg">
                {(
                  [
                    { id: 'critical', label: 'วิกฤต', activeCls: 'bg-rose-700 text-white' },
                    { id: 'warning', label: 'เฝ้าระวัง', activeCls: 'bg-amber-600 text-white' },
                    { id: 'info', label: 'ทั่วไป', activeCls: 'bg-violet-700 text-white' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSeverity(opt.id)}
                    className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      severity === opt.id
                        ? opt.activeCls
                        : 'text-slate-700 hover:bg-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor="ann-page-scope-team"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                กลุ่มทีมที่มองเห็น
              </label>
              <select
                id="ann-page-scope-team"
                value={scopeTeamId}
                onChange={(e) => setScopeTeamId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="all">ทุกทีม (Global)</option>
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    เฉพาะทีม {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="ann-page-expires-at"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                ซ่อนอัตโนมัติหลังวันที่ (ไม่บังคับ)
              </label>
              <input
                id="ann-page-expires-at"
                type="date"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="ann-page-title"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                หัวข้อประกาศ *
              </label>
              <input
                id="ann-page-title"
                type="text"
                required
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="เช่น ระบบ OTP ขัดข้องชั่วคราว (ทีม Tech กำลังแก้ไข)"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="ann-page-ref-case"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                เลขเคสอ้างอิง (ไม่บังคับ)
              </label>
              <input
                id="ann-page-ref-case"
                type="text"
                maxLength={120}
                value={referenceCaseNo}
                onChange={(e) => setReferenceCaseNo(e.target.value)}
                placeholder="เช่น INC-091 หรือเลขเคส"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="ann-page-message"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              รายละเอียดประกาศและแนวทางปฏิบัติสำหรับทีม *
            </label>
            <textarea
              id="ann-page-message"
              required
              rows={2}
              maxLength={600}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="เช่น ขณะนี้ระบบ OTP ขัดข้อง ทีม Tech กำลังแก้ไข — หากร้านค้าแจ้งเข้ามาให้แจ้งร้านค้าและปิดเคสเพื่อลดการเปิดเคสซ้ำ"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div>
            <label
              htmlFor="ann-page-action-guide"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              สคริปต์ข้อความสำหรับให้ Agent กดคัดลอกส่งร้านค้า (ไม่บังคับ)
            </label>
            <input
              id="ann-page-action-guide"
              type="text"
              maxLength={300}
              value={actionGuide}
              onChange={(e) => setActionGuide(e.target.value)}
              placeholder="เช่น ขออภัยในความไม่สะดวก ขณะนี้ระบบ OTP อยู่ระหว่างแก้ไขโดยทีมเทคนิค แนะนำรอสักครู่แล้วลองใหม่อีกครั้งค่ะ"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>ปักหมุดแสดงแถบด้านบนเว็บทันที</span>
              </label>

              {webhookCfg?.has_webhook && webhookCfg.enabled ? (
                <label className="inline-flex items-center gap-2 text-xs font-medium text-blue-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sendToLarkOnSave}
                    onChange={(e) => setSendToLarkOnSave(e.target.checked)}
                    className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                  />
                  <span>
                    ส่งเข้ากลุ่ม Lark ({webhookCfg.channel_name || 'กลุ่มประกาศทีม'}) ทันทีหลังบันทึก
                  </span>
                </label>
              ) : (
                !loadingWebhook && (
                  <button
                    type="button"
                    onClick={() => setShowWebhookConfig(true)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:text-blue-800 underline underline-offset-2 cursor-pointer"
                  >
                    <Settings2 className="w-3.5 h-3.5" />
                    <span>
                      {webhookCfg?.has_webhook
                        ? 'กลุ่ม Lark ถูกปิดใช้งาน — คลิกเพื่อเปิดใช้งาน'
                        : 'ยังไม่ได้เชื่อมกลุ่ม Lark สำหรับประกาศ — คลิกเพื่อตั้งค่า'}
                    </span>
                  </button>
                )
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {editingItem && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                >
                  ยกเลิกการแก้ไข
                </button>
              )}
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 px-4 py-2 text-xs font-medium text-white whitespace-nowrap cursor-pointer transition-colors"
              >
                {editingItem ? <Pencil className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                <span>
                  {saving
                    ? 'กำลังบันทึก...'
                    : editingItem
                      ? 'บันทึกการแก้ไข'
                      : 'บันทึกและประกาศ'}
                </span>
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Search & Filter Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="ค้นหาหัวข้อประกาศ, แนวทางรับมือ, สคริปต์ หรือเลขเคสอ้างอิง..."
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canManage && (
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  { id: 'all', label: `ทั้งหมด (${baseAnnouncements.length})` },
                  { id: 'live', label: `กำลังปักหมุด (${liveCount})` },
                  { id: 'inactive', label: `ถอดหมุด (${baseAnnouncements.length - liveCount})` },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStatusFilter(opt.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium tabular-nums whitespace-nowrap cursor-pointer transition-colors ${
                    statusFilter === opt.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <select
            aria-label="กรองตามระดับความสำคัญ"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value as 'all' | AnnouncementSeverity)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="all">ทุกระดับความสำคัญ</option>
            <option value="critical">วิกฤต / ระบบขัดข้อง</option>
            <option value="warning">เฝ้าระวัง / ปรับปรุง</option>
            <option value="info">ประกาศทีม</option>
          </select>
        </div>
      </div>

      {/* Announcements List */}
      <section className="space-y-3">
        <div className="flex items-center justify-between text-xs text-slate-500 px-1">
          <span className="font-medium text-slate-700 tabular-nums">
            รายการประกาศ ({filteredAnnouncements.length})
          </span>
          {canManage && <span>สิทธิ์จัดการ: Team Lead และ Admin</span>}
        </div>

        {filteredAnnouncements.length === 0 ? (
          <div className="bg-white border border-dashed border-slate-200 rounded-xl px-6 py-12 text-center text-sm text-slate-500">
            {baseAnnouncements.length === 0
              ? 'ยังไม่มีประกาศสำคัญของทีมในขณะนี้'
              : 'ไม่พบประกาศที่ตรงกับตัวกรองที่เลือก'}
          </div>
        ) : (
          <div className="space-y-3">
            {filteredAnnouncements.map((item) => {
              const expired = isAnnouncementExpired(item.expires_at, nowMs);
              const isPinnedLive = item.is_active && !expired;
              const SevIcon =
                item.severity === 'critical'
                  ? ShieldAlert
                  : item.severity === 'warning'
                    ? AlertTriangle
                    : Megaphone;
              const sevColorCls =
                item.severity === 'critical'
                  ? 'text-rose-700'
                  : item.severity === 'warning'
                    ? 'text-amber-700'
                    : 'text-violet-700';
              const cardBorderCls =
                isPinnedLive && item.severity === 'critical'
                  ? 'border-rose-300 bg-rose-50/40'
                  : isPinnedLive && item.severity === 'warning'
                    ? 'border-amber-300 bg-amber-50/40'
                    : isPinnedLive
                      ? 'border-violet-200 bg-violet-50/30'
                      : 'border-slate-200 bg-slate-50/60';
              const refDisplay = item.reference_case_no
                ? resolveCaseLinkDisplay(item.reference_case_no)
                : null;
              const matchedCase = item.reference_case_no
                ? cases.find(
                    (c) =>
                      c.case_no.trim().toLowerCase() === item.reference_case_no.trim().toLowerCase() ||
                      c.id.trim().toLowerCase() === item.reference_case_no.trim().toLowerCase()
                  )
                : undefined;

              return (
                <article
                  key={item.id}
                  className={`rounded-xl border p-5 transition-colors space-y-3 ${cardBorderCls}`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                        <span className={`inline-flex items-center gap-1 font-semibold ${sevColorCls}`}>
                          <SevIcon className="w-3.5 h-3.5" />
                          <span>{getAnnouncementSeverityLabel(item.severity)}</span>
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-medium text-slate-700">
                          {item.scope_team_id === 'all'
                            ? 'ทุกทีม (Global)'
                            : `ทีม ${item.scope_team_name}`}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            isPinnedLive ? 'text-emerald-700 font-semibold' : 'text-slate-500'
                          }
                        >
                          {isPinnedLive
                            ? 'กำลังปักหมุดแสดงอยู่'
                            : expired
                              ? 'หมดอายุแล้ว'
                              : 'ถอดหมุดอยู่'}
                        </span>
                        {item.expires_at && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">ถึง {formatThaiDate(item.expires_at)}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>
                          อัปเดตโดย {item.updated_by_name || item.created_by_name}
                          {item.updated_at ? ` · ${formatThaiDateTime(item.updated_at)}` : ''}
                        </span>
                      </div>

                      <h3 className="text-base font-semibold text-slate-900 text-balance">
                        {item.title}
                      </h3>

                      <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-line">
                        {item.message}
                      </p>

                      {item.action_guide && (
                        <div className="mt-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <div className="min-w-0 text-xs leading-relaxed">
                            <span className="font-semibold text-slate-900">
                              สคริปต์แนะนำสำหรับแจ้งร้านค้า:{' '}
                            </span>
                            <span className="text-slate-700">{item.action_guide}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopyGuide(item)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-slate-50 hover:bg-slate-100 px-2.5 py-1.5 text-xs font-medium text-slate-800 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                          >
                            {copiedId === item.id ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-emerald-600" />
                                <span>คัดลอกแล้ว</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5 text-slate-500" />
                                <span>คัดลอกสคริปต์</span>
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {item.reference_case_no && (
                        <button
                          type="button"
                          onClick={() => void handleReferenceCaseClick(item.reference_case_no)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer transition-colors"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>
                            {matchedCase
                              ? `เปิดเคส ${matchedCase.case_no}`
                              : `อ้างอิง ${refDisplay?.label || item.reference_case_no}`}
                          </span>
                        </button>
                      )}

                      {canManage && (
                        <>
                          <button
                            type="button"
                            disabled={sendingLarkId === item.id}
                            onClick={() => void handleResendToLark(item)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 disabled:opacity-60 px-3 py-1.5 text-xs font-medium text-blue-800 whitespace-nowrap cursor-pointer transition-colors"
                          >
                            <Send className="w-3.5 h-3.5" />
                            <span>
                              {sendingLarkId === item.id ? 'กำลังส่ง...' : 'ส่งเข้ากลุ่ม Lark'}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={busyId === item.id}
                            onClick={() => void handleTogglePin(item)}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                              item.is_active
                                ? 'border-slate-300 bg-white hover:bg-slate-50 text-slate-700'
                                : 'border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800'
                            }`}
                          >
                            {item.is_active ? (
                              <>
                                <PinOff className="w-3.5 h-3.5" />
                                <span>ถอดหมุด</span>
                              </>
                            ) : (
                              <>
                                <Pin className="w-3.5 h-3.5" />
                                <span>ปักหมุด</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={busyId === item.id}
                            onClick={() => startEdit(item)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>แก้ไข</span>
                          </button>

                          {confirmDeleteId === item.id ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={busyId === item.id}
                                onClick={() => void handleDelete(item)}
                                className="rounded-lg bg-red-600 hover:bg-red-700 px-2.5 py-1.5 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
                              >
                                ยืนยันลบ
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-600 cursor-pointer"
                              >
                                ยกเลิก
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={busyId === item.id}
                              onClick={() => setConfirmDeleteId(item.id)}
                              aria-label={`ลบประกาศ ${item.title}`}
                              className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white hover:bg-red-50 px-2.5 py-1.5 text-xs font-medium text-red-700 whitespace-nowrap cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>ลบ</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
