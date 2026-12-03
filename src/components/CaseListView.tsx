import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  UserCheck,
  X,
} from 'lucide-react';
import { resolveCaseLinkDisplay } from '../lib/caseLink.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { formatActionErrorMessage } from '../lib/firestoreService.ts';
import {
  computeAlertStage,
  computeClosedCaseRetention,
  computeLiveSlaState,
  formatSlaCountdown,
  formatThaiDate,
  getSlaLabel,
  getStatusLabel,
  needsUserAck,
  toLocalDateInput,
} from '../lib/sla.ts';
import type { CaseItem, CaseStatus, Team, UserPublic } from '../types.ts';

type CaseSortOrder = 'sla_asc' | 'sla_desc' | 'updated_desc';

function escapeCsvCell(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

interface CaseListViewProps {
  currentUser: UserPublic;
  cases: CaseItem[];
  teams: Team[];
  nowMs: number;
  loading: boolean;
  statusFilter: 'all' | 'open' | CaseStatus;
  slaFilter: 'all' | 'alert' | 'overdue' | 'due_today' | 'normal';
  teamFilter: string | null;
  searchQuery: string;
  onStatusFilterChange: (val: 'all' | 'open' | CaseStatus) => void;
  onSlaFilterChange: (val: 'all' | 'alert' | 'overdue' | 'due_today' | 'normal') => void;
  onTeamFilterChange: (val: string | null) => void;
  onSearchChange: (val: string) => void;
  onCreateCase: () => void;
  onInspectCase: (item: CaseItem) => void;
  onQuickStatus: (item: CaseItem, nextStatus: CaseStatus) => Promise<void>;
  onAcknowledgeOne: (item: CaseItem) => Promise<void>;
  onNotify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

export const CaseListView: React.FC<CaseListViewProps> = ({
  currentUser,
  cases,
  teams,
  nowMs,
  loading,
  statusFilter,
  slaFilter,
  teamFilter,
  searchQuery,
  onStatusFilterChange,
  onSlaFilterChange,
  onTeamFilterChange,
  onSearchChange,
  onCreateCase,
  onInspectCase,
  onQuickStatus,
  onAcknowledgeOne,
  onNotify,
}) => {
  const isAgent = currentUser.role === 'agent';
  const [myCasesOnly, setMyCasesOnly] = useState(false);
  const [busyAckId, setBusyAckId] = useState<string | null>(null);
  const [busyStatusId, setBusyStatusId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sortOrder, setSortOrder] = useState<CaseSortOrder>('sla_asc');
  const [ackError, setAckError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if ((event.key === '/' && !isEditable) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (event.key === 'Escape' && document.activeElement === searchInputRef.current && searchQuery) {
        event.preventDefault();
        onSearchChange('');
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onSearchChange, searchQuery]);

  const handleAckClick = async (item: CaseItem) => {
    if (busyAckId) return;
    setAckError(null);
    setBusyAckId(item.id);
    try {
      await onAcknowledgeOne(item);
      onNotify(`รับทราบสถานะ SLA เคส ${item.case_no} แล้ว`, 'success');
    } catch (err) {
      setAckError(formatActionErrorMessage(err, 'ไม่สามารถบันทึกการรับทราบได้'));
    } finally {
      setBusyAckId(null);
    }
  };

  const handleRowStatusChange = async (item: CaseItem, nextStatus: CaseStatus) => {
    if (busyStatusId || item.status === nextStatus) return;
    setAckError(null);
    setBusyStatusId(item.id);
    try {
      await onQuickStatus(item, nextStatus);
      onNotify(`อัปเดตเคส ${item.case_no} เป็น "${getStatusLabel(nextStatus)}" แล้ว`, 'success');
    } catch (err) {
      setAckError(formatActionErrorMessage(err, 'ไม่สามารถอัปเดตสถานะเคสได้'));
    } finally {
      setBusyStatusId(null);
    }
  };

  const handleCopyCaseNo = async (id: string, label: string) => {
    const ok = await copyTextToClipboard(label);
    if (ok) {
      setCopiedId(id);
      onNotify(`คัดลอกเลขเคส ${label} แล้ว`, 'success');
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1500);
    } else {
      onNotify('ไม่สามารถคัดลอกเลขเคสได้', 'error');
    }
  };

  const myOpenCount = cases.filter(
    (c) =>
      c.status !== 'done' &&
      (c.assignee_id === currentUser.uid || (c.mentioned_user_ids ?? []).includes(currentUser.uid))
  ).length;

  const filtered = cases
    .filter((c) => {
      if (myCasesOnly) {
        const mine =
          c.assignee_id === currentUser.uid ||
          (c.mentioned_user_ids ?? []).includes(currentUser.uid);
        if (!mine) return false;
      }
      if (statusFilter === 'open') {
        if (c.status === 'done') return false;
      } else if (statusFilter !== 'all' && c.status !== statusFilter) {
        return false;
      }
      if (!isAgent && teamFilter !== null && c.team_id !== teamFilter) return false;
      const liveSla = computeLiveSlaState(c.sla_due_at, c.status, nowMs);
      if (slaFilter === 'alert' && liveSla !== 'overdue' && liveSla !== 'due_today') return false;
      if (slaFilter !== 'all' && slaFilter !== 'alert' && liveSla !== slaFilter) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const hit =
          c.case_no.toLowerCase().includes(q) ||
          (c.case_url ?? '').toLowerCase().includes(q) ||
          c.shop_id.toLowerCase().includes(q) ||
          c.issue_summary.toLowerCase().includes(q) ||
          c.details.toLowerCase().includes(q) ||
          c.assignee_name.toLowerCase().includes(q) ||
          c.team_name.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (sortOrder === 'sla_desc') {
        return toLocalDateInput(b.sla_due_at).localeCompare(toLocalDateInput(a.sla_due_at));
      }
      if (sortOrder === 'updated_desc') {
        return (b.updated_at || '').localeCompare(a.updated_at || '');
      }
      return toLocalDateInput(a.sla_due_at).localeCompare(toLocalDateInput(b.sla_due_at));
    });

  const handleExportCsv = () => {
    if (filtered.length === 0) {
      onNotify('ไม่มีรายการเคสให้ส่งออกตามตัวกรองปัจจุบัน', 'info');
      return;
    }

    const headers = [
      'เลขเคส',
      'ลิงก์เคส',
      'หัวข้อปัญหา',
      'รายละเอียด',
      'สถานะงาน',
      'สถานะ SLA',
      'วันครบกำหนด SLA',
      'ทีม / แผนก',
      'ผู้รับเรื่อง',
      'วันที่สร้าง',
      'วันที่ปิดเคส',
    ];

    const lines = [
      headers.map(escapeCsvCell).join(','),
      ...filtered.map((item) => {
        const liveSla = computeLiveSlaState(item.sla_due_at, item.status, nowMs);
        const linkDisplay = resolveCaseLinkDisplay(item.case_no, item.case_url);
        return [
          linkDisplay.label,
          linkDisplay.url ?? item.case_url ?? '',
          item.issue_summary,
          item.details ?? '',
          getStatusLabel(item.status),
          getSlaLabel(liveSla),
          toLocalDateInput(item.sla_due_at),
          item.team_name,
          item.assignee_name,
          toLocalDateInput(item.created_at),
          item.resolved_at ? toLocalDateInput(item.resolved_at) : '',
        ]
          .map((v) => escapeCsvCell(String(v)))
          .join(',');
      }),
    ];

    const csvContent = '\uFEFF' + lines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const today = toLocalDateInput(Date.now()) || 'export';
    link.href = url;
    link.download = `crm-cases-${today}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    onNotify(`ส่งออกรายงาน CSV จำนวน ${filtered.length} เคสเรียบร้อยแล้ว`, 'success');
  };

  const hasActiveFilters =
    myCasesOnly ||
    statusFilter !== 'all' ||
    slaFilter !== 'all' ||
    (!isAgent && teamFilter !== null) ||
    searchQuery.trim() !== '';

  const resetAllFilters = () => {
    setMyCasesOnly(false);
    onStatusFilterChange('all');
    onSlaFilterChange('all');
    onTeamFilterChange(null);
    onSearchChange('');
    setSortOrder('sla_asc');
  };

  const hasCrossTeamMention =
    isAgent && filtered.some((c) => c.team_id !== currentUser.team_id);

  return (
    <div className="space-y-5">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 tracking-tight text-balance">
            รายการงาน To-Do และติดตามเคส
          </h1>
          <p className="text-sm text-slate-500 mt-0.5 tabular-nums">
            {isAgent
              ? hasCrossTeamMention
                ? `แสดงเคสทีม ${currentUser.team_name} และเคสที่ถูก @แท็กข้ามทีม · จำนวน ${filtered.length} รายการ`
                : `แสดงเฉพาะเคสของทีม ${currentUser.team_name} · จำนวน ${filtered.length} รายการ`
              : `แสดงเคสทั้งหมดตามตัวกรอง · จำนวน ${filtered.length} รายการ`}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filtered.length === 0}
            className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>ส่งออก CSV</span>
          </button>
          <button
            type="button"
            onClick={onCreateCase}
            className="crm-btn-interactive inline-flex items-center gap-2 rounded-lg bg-blue-700 hover:bg-blue-800 px-4 py-2 text-sm font-medium text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4 shrink-0" />
            <span>เปิดเคสใหม่</span>
          </button>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-white border border-slate-200 crm-surface-card rounded-xl p-4 space-y-3">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Segmented Status Tabs */}
            <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  { id: 'all', label: 'ทั้งหมด' },
                  { id: 'open', label: 'งานค้างทั้งหมด' },
                  { id: 'todo', label: 'รอดำเนินการ' },
                  { id: 'in_progress', label: 'กำลังดำเนินการ' },
                  { id: 'done', label: 'ปิดเคสแล้ว' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onStatusFilterChange(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setMyCasesOnly((prev) => !prev)}
              aria-pressed={myCasesOnly}
              className={`crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                myCasesOnly
                  ? 'border-blue-600 bg-blue-50 text-blue-800'
                  : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-700'
              }`}
            >
              <UserCheck className="w-3.5 h-3.5 shrink-0" />
              <span className="tabular-nums">งานของฉัน ({myOpenCount})</span>
            </button>
          </div>

          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2.5 flex-1 justify-end">
            <select
              aria-label="กรองตามสถานะ SLA"
              value={slaFilter}
              onChange={(e) =>
                onSlaFilterChange(
                  e.target.value as 'all' | 'alert' | 'overdue' | 'due_today' | 'normal'
                )
              }
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-blue-600 focus:outline-none"
            >
              <option value="all">ทุกสถานะ SLA</option>
              <option value="alert">ถึงกำหนด &amp; เกิน SLA</option>
              <option value="overdue">เฉพาะเกิน SLA</option>
              <option value="due_today">เฉพาะถึงกำหนด SLA</option>
              <option value="normal">อยู่ในเกณฑ์ปกติ</option>
            </select>

            {!isAgent && (
              <select
                aria-label="กรองตามแผนก"
                value={teamFilter ?? ''}
                onChange={(e) => onTeamFilterChange(e.target.value ? e.target.value : null)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-blue-600 focus:outline-none"
              >
                <option value="">ทุกทีม / แผนก</option>
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}

            <div className="relative inline-flex items-center">
              <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 absolute left-3 pointer-events-none" />
              <select
                aria-label="เรียงลำดับรายการเคส"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as CaseSortOrder)}
                className="w-full sm:w-auto rounded-lg border border-slate-300 bg-white pl-8 pr-3 py-2 text-xs font-medium text-slate-700 focus:border-blue-600 focus:outline-none"
              >
                <option value="sla_asc">SLA ใกล้กำหนดก่อน</option>
                <option value="sla_desc">SLA ล่าสุดก่อน</option>
                <option value="updated_desc">อัปเดตล่าสุด</option>
              </select>
            </div>

            <div className="relative flex-1 min-w-[210px] sm:max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="ค้นหาเลขเคส, ลิงก์เคส, ปัญหา..."
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-14 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => onSearchChange('')}
                  aria-label="ล้างคำค้นหา"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              ) : (
                <span
                  aria-hidden="true"
                  className="hidden sm:inline-block absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-[10px] text-slate-400 pointer-events-none"
                >
                  ⌘K
                </span>
              )}
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetAllFilters}
                className="crm-btn-interactive inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-3 py-2 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                <span>ล้างตัวกรอง</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Case To-Do Table */}
      {ackError && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 flex items-center justify-between gap-2"
        >
          <span>{ackError}</span>
          <button
            type="button"
            onClick={() => setAckError(null)}
            className="text-red-500 hover:text-red-700 font-medium cursor-pointer"
          >
            ปิด
          </button>
        </div>
      )}
      <div className="bg-white border border-slate-200 crm-surface-card rounded-xl overflow-hidden">
        {loading && cases.length === 0 ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-14 px-6 text-center">
            <div className="text-sm font-medium text-slate-900">ไม่พบรายการเคสที่ตรงกับเงื่อนไข</div>
            <p className="text-xs text-slate-500 mt-1">
              ลองปรับเปลี่ยนตัวกรองสถานะ หรือสร้างเคสใหม่เพื่อเริ่มติดตามงาน To-Do
            </p>
            <div className="mt-4 flex items-center justify-center gap-2.5">
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetAllFilters}
                  className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>ล้างตัวกรอง</span>
                </button>
              )}
              <button
                type="button"
                onClick={onCreateCase}
                className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 px-4 py-2 text-xs font-medium text-white cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>เปิดเคสใหม่</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto crm-scrollbar">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-3 pl-5 pr-3">เลขเคส / สถานะ</th>
                  <th className="py-3 px-3">รายละเอียดปัญหา &amp; บันทึก</th>
                  <th className="py-3 px-3">ทีม / ผู้รับเรื่อง</th>
                  <th className="py-3 px-3">SLA (วันครบกำหนด)</th>
                  <th className="py-3 pl-3 pr-5 text-right">จัดการ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((item) => {
                  const liveSla = computeLiveSlaState(item.sla_due_at, item.status, nowMs);
                  const alertStage = computeAlertStage(item.sla_due_at, item.status, nowMs);
                  const countdown = formatSlaCountdown(item.sla_due_at, item.status, nowMs);
                  const closedRetention = computeClosedCaseRetention(
                    item.resolved_at || item.updated_at,
                    item.status,
                    nowMs
                  );
                  const needsAckNow = needsUserAck(item, nowMs);
                  const userAckedCurrentStage = alertStage !== null && !needsAckNow;
                  const caseLink = resolveCaseLinkDisplay(item.case_no, item.case_url);

                  return (
                    <tr
                      key={item.id}
                      className={`transition-colors align-top ${
                        liveSla === 'overdue'
                          ? 'bg-red-50/30 hover:bg-red-50/55'
                          : 'hover:bg-slate-50/90'
                      }`}
                    >
                      <td className="py-3.5 pl-5 pr-3 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {caseLink.url ? (
                            <a
                              href={caseLink.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="คลิกเพื่อเปิดลิงก์เคส"
                              className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-blue-700 hover:text-blue-900 hover:underline tabular-nums"
                            >
                              <span>{caseLink.label}</span>
                              <ExternalLink className="w-3 h-3 shrink-0" />
                            </a>
                          ) : (
                            <div className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                              {caseLink.label}
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopyCaseNo(item.id, caseLink.label)}
                            title="คัดลอกเลขเคส"
                            aria-label={`คัดลอกเลขเคส ${caseLink.label}`}
                            className="p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                          >
                            {copiedId === item.id ? (
                              <Check className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </div>
                        <div className="mt-1.5">
                          <select
                            aria-label={`เปลี่ยนสถานะเคส ${caseLink.label}`}
                            value={item.status}
                            disabled={busyStatusId !== null}
                            onChange={(e) =>
                              void handleRowStatusChange(item, e.target.value as CaseStatus)
                            }
                            className={`rounded-md border px-2 py-1 text-[11px] font-medium focus:border-blue-600 focus:outline-none cursor-pointer disabled:opacity-60 ${
                              item.status === 'done'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                : item.status === 'in_progress'
                                  ? 'border-blue-200 bg-blue-50 text-blue-800'
                                  : 'border-slate-200 bg-slate-50 text-slate-700'
                            }`}
                          >
                            <option value="todo">รอดำเนินการ</option>
                            <option value="in_progress">กำลังดำเนินการ</option>
                            <option value="done">ปิดเคสแล้ว</option>
                          </select>
                        </div>
                      </td>

                      <td className="py-3.5 px-3 max-w-md">
                        <button
                          type="button"
                          onClick={() => onInspectCase(item)}
                          className={`text-left font-medium hover:text-blue-700 transition-colors cursor-pointer ${
                            item.status === 'done' ? 'line-through text-slate-500' : 'text-slate-900'
                          }`}
                        >
                          {item.issue_summary}
                        </button>
                        {item.details && (
                          <p className="text-xs text-slate-500 mt-1 line-clamp-2 leading-relaxed">
                            {item.details}
                          </p>
                        )}
                        {(item.attachments ?? []).length > 0 && (
                          <div className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-blue-700">
                            <Paperclip className="w-3 h-3 shrink-0" />
                            <span>ไฟล์แนบเริ่มต้น {(item.attachments ?? []).length} ไฟล์</span>
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="text-xs font-medium text-slate-900">{item.team_name}</div>
                        <div className="text-xs text-slate-500 mt-0.5">{item.assignee_name}</div>
                        {isAgent && item.team_id !== currentUser.team_id && (
                          <div className="text-xs font-medium text-blue-700 mt-0.5">
                            @แท็กข้ามทีม
                          </div>
                        )}
                        {item.pending_escalation_id && (
                          <div className="text-xs font-medium text-amber-700 mt-0.5">
                            รอการตอบรับ Escalate
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div
                          className={`inline-flex items-center gap-1.5 text-xs font-medium tabular-nums ${
                            liveSla === 'overdue'
                              ? 'text-red-700'
                              : liveSla === 'due_today'
                                ? 'text-amber-700'
                                : liveSla === 'resolved'
                                  ? 'text-emerald-700'
                                  : 'text-slate-700'
                          }`}
                        >
                          {liveSla === 'overdue' && <AlertTriangle className="w-3.5 h-3.5 shrink-0" />}
                          {liveSla === 'due_today' && <Clock className="w-3.5 h-3.5 shrink-0" />}
                          <span>{getSlaLabel(liveSla)}</span>
                        </div>
                        <div className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                          {formatThaiDate(item.sla_due_at)}
                        </div>
                        <div className="text-xs text-slate-500 tabular-nums mt-0.5">
                          {countdown}
                          {userAckedCurrentStage && (
                            <span className="text-slate-400"> · คุณรับทราบแล้ว</span>
                          )}
                        </div>
                        {closedRetention && (
                          <div
                            className={`text-xs font-medium tabular-nums mt-0.5 ${
                              closedRetention.isExpired ? 'text-red-700' : 'text-emerald-700'
                            }`}
                          >
                            {closedRetention.countdownText}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          {needsAckNow && (
                            <button
                              type="button"
                              disabled={busyAckId !== null}
                              onClick={() => void handleAckClick(item)}
                              className={`crm-btn-interactive inline-flex items-center gap-1 rounded-lg disabled:opacity-60 px-2.5 py-1.5 text-xs font-medium text-white whitespace-nowrap cursor-pointer ${
                                alertStage === 'overdue'
                                  ? 'bg-red-600 hover:bg-red-700'
                                  : 'bg-amber-600 hover:bg-amber-700'
                              }`}
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>{busyAckId === item.id ? 'กำลังบันทึก...' : 'รับทราบ'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onInspectCase(item)}
                            className="crm-btn-interactive rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                          >
                            {currentUser.role === 'admin'
                              ? 'ตรวจสอบ / แก้ไข'
                              : 'ดู / อัปเดต'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
