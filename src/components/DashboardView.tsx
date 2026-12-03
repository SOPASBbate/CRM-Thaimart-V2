import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FolderKanban,
  Plus,
} from 'lucide-react';
import { resolveCaseLinkDisplay } from '../lib/caseLink.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { formatActionErrorMessage } from '../lib/firestoreService.ts';
import {
  computeLiveSlaState,
  formatSlaCountdown,
  formatThaiDate,
  getSlaLabel,
  getStatusLabel,
  needsUserAck,
  toLocalDateInput,
} from '../lib/sla.ts';
import { useAnimatedNumber } from '../lib/useAnimatedNumber.ts';
import type { CaseItem, CaseStatus, DashboardSummary, UserPublic } from '../types.ts';

interface DashboardViewProps {
  currentUser: UserPublic;
  summary: DashboardSummary | null;
  cases: CaseItem[];
  nowMs: number;
  loading: boolean;
  onCreateCase: () => void;
  onInspectCase: (item: CaseItem) => void;
  onQuickStatus: (item: CaseItem, nextStatus: CaseStatus) => Promise<void>;
  onOpenAlertModal: () => void;
  onFilterByTeam: (teamId: string | null) => void;
  onGoToCases: () => void;
  onSelectKpiFilter: (preset: {
    status: 'all' | 'open' | CaseStatus;
    sla: 'all' | 'alert' | 'overdue' | 'due_today' | 'normal';
  }) => void;
  onNotify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  currentUser,
  summary,
  cases,
  nowMs,
  loading,
  onCreateCase,
  onInspectCase,
  onQuickStatus,
  onOpenAlertModal,
  onFilterByTeam,
  onGoToCases,
  onSelectKpiFilter,
  onNotify,
}) => {
  const isAgent = currentUser.role === 'agent';
  const [busyCaseId, setBusyCaseId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleQuickStatusClick = async (item: CaseItem, nextStatus: CaseStatus) => {
    if (busyCaseId) return;
    setActionError(null);
    setBusyCaseId(item.id);
    try {
      await onQuickStatus(item, nextStatus);
      onNotify(
        nextStatus === 'done'
          ? `ปิดเคส ${item.case_no} เรียบร้อยแล้ว`
          : `อัปเดตสถานะเคส ${item.case_no} เป็นกำลังดำเนินการ`,
        'success'
      );
    } catch (err) {
      setActionError(formatActionErrorMessage(err, 'ไม่สามารถอัปเดตสถานะเคสได้'));
    } finally {
      setBusyCaseId(null);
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

  // Recompute live counts from cases array so dashboard updates every tick
  const activeCases = cases.filter((c) => c.status !== 'done');
  const resolvedCount = cases.filter((c) => c.status === 'done').length;
  const dueTodayCases = activeCases.filter(
    (c) => computeLiveSlaState(c.sla_due_at, c.status, nowMs) === 'due_today'
  );
  const overdueCases = activeCases.filter(
    (c) => computeLiveSlaState(c.sla_due_at, c.status, nowMs) === 'overdue'
  );
  const normalActiveCount = Math.max(
    0,
    activeCases.length - dueTodayCases.length - overdueCases.length
  );
  const unackCount = activeCases.filter((c) => needsUserAck(c, nowMs)).length;

  const animatedActive = useAnimatedNumber(activeCases.length);
  const animatedDueToday = useAnimatedNumber(dueTodayCases.length);
  const animatedOverdue = useAnimatedNumber(overdueCases.length);
  const animatedResolved = useAnimatedNumber(resolvedCount);

  if (loading && !summary) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-32 bg-white border border-slate-200 rounded-xl p-5 animate-pulse" />
          ))}
        </div>
        <div className="h-16 bg-white border border-slate-200 rounded-xl p-5 animate-pulse" />
        <div className="h-72 bg-white border border-slate-200 rounded-xl p-6 animate-pulse" />
      </div>
    );
  }

  const totalCount = cases.length;
  const pct = (value: number) => (totalCount > 0 ? Math.round((value / totalCount) * 100) : 0);
  const widthPct = (value: number) =>
    totalCount > 0 && value > 0 ? `${Math.max(2, (value / totalCount) * 100)}%` : '0%';

  const urgentQueue = [...activeCases]
    .sort((a, b) => toLocalDateInput(a.sla_due_at).localeCompare(toLocalDateInput(b.sla_due_at)))
    .slice(0, 8);

  return (
    <div className="space-y-6">
      {/* Scope Context Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 tracking-tight text-balance">
            {isAgent ? `แดชบอร์ดติดตามเคส — ทีม ${currentUser.team_name}` : 'แดชบอร์ดภาพรวมเคสและ SLA ทุกแผนก'}
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {isAgent
              ? `แสดงเฉพาะรายการเคสและสถานะ SLA ภายใต้แผนก ${currentUser.team_name} แบบเรียลไทม์`
              : 'ติดตามปริมาณงานค้าง สถานะถึงกำหนดและเกิน SLA แบบเรียลไทม์ทุกแผนก'}
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {unackCount > 0 && (
            <button
              type="button"
              onClick={onOpenAlertModal}
              className="crm-btn-interactive inline-flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 px-3.5 py-2 text-xs font-semibold text-red-700 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="tabular-nums">รอรับทราบ SLA ({unackCount})</span>
            </button>
          )}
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

      {/* Interactive 4-Column KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onSelectKpiFilter({ status: 'open', sla: 'all' })}
          className="group text-left bg-white border border-slate-200 hover:border-blue-300 crm-kpi-card rounded-xl p-5 cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>เคสค้างดำเนินการทั้งหมด</span>
            <span className="inline-flex items-center gap-1 text-slate-400 group-hover:text-blue-700 transition-colors">
              <FolderKanban className="w-4 h-4" />
              <ArrowUpRight className="w-3.5 h-3.5 opacity-0 group-hover:opacity-100 transition-opacity" />
            </span>
          </div>
          <div className="mt-3 text-3xl font-semibold text-slate-900 font-mono tabular-nums">
            {animatedActive}
          </div>
          <div className="mt-2 text-xs text-slate-500 tabular-nums">
            รอดำเนินการ {activeCases.filter((c) => c.status === 'todo').length} · กำลังทำ{' '}
            {activeCases.filter((c) => c.status === 'in_progress').length}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectKpiFilter({ status: 'all', sla: 'due_today' })}
          className="group text-left bg-white border border-slate-200 hover:border-amber-300 crm-kpi-card rounded-xl p-5 cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-amber-700">
            <span>ถึงกำหนด SLA (วันนี้)</span>
            <span className="inline-flex items-center gap-1 text-amber-600">
              <Clock className="w-4 h-4" />
              <ArrowUpRight className="w-3.5 h-3.5 opacity-0 group-hover:opacity-100 transition-opacity" />
            </span>
          </div>
          <div className="mt-3 text-3xl font-semibold text-amber-700 font-mono tabular-nums">
            {animatedDueToday}
          </div>
          <div className="mt-2 text-xs text-slate-500">
            เคสที่ครบกำหนดในวันนี้
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectKpiFilter({ status: 'all', sla: 'overdue' })}
          className="group text-left bg-white border border-slate-200 hover:border-red-300 crm-kpi-card rounded-xl p-5 cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-red-700">
            <span>เกินกำหนด SLA (Overdue)</span>
            <span className="inline-flex items-center gap-1 text-red-600">
              <AlertTriangle className="w-4 h-4" />
              <ArrowUpRight className="w-3.5 h-3.5 opacity-0 group-hover:opacity-100 transition-opacity" />
            </span>
          </div>
          <div className="mt-3 text-3xl font-semibold text-red-700 font-mono tabular-nums">
            {animatedOverdue}
          </div>
          <div className="mt-2 text-xs text-slate-500">
            ต้องเร่งแก้ไขและกดรับทราบสถานะ
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectKpiFilter({ status: 'done', sla: 'all' })}
          className="group text-left bg-white border border-slate-200 hover:border-emerald-300 crm-kpi-card rounded-xl p-5 cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-emerald-700">
            <span>ปิดเคสสำเร็จแล้ว</span>
            <span className="inline-flex items-center gap-1 text-emerald-600">
              <CheckCircle2 className="w-4 h-4" />
              <ArrowUpRight className="w-3.5 h-3.5 opacity-0 group-hover:opacity-100 transition-opacity" />
            </span>
          </div>
          <div className="mt-3 text-3xl font-semibold text-emerald-700 font-mono tabular-nums">
            {animatedResolved}
          </div>
          <div className="mt-2 text-xs text-slate-500 tabular-nums">
            เก็บข้อมูล 15 วันก่อนลบอัตโนมัติ · ทั้งหมด {cases.length} เคส
          </div>
        </button>
      </div>

      {/* SLA Distribution Ratio Strip */}
      {totalCount > 0 && (
        <div className="bg-white border border-slate-200 crm-surface-card rounded-xl px-5 py-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-800">สัดส่วนสถานะ SLA ภาพรวม</span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600 tabular-nums font-mono">
              <span className="text-emerald-700 font-medium">
                ปิดแล้ว {resolvedCount} ({pct(resolvedCount)}%)
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-blue-700 font-medium">
                อยู่ในเกณฑ์ปกติ {normalActiveCount} ({pct(normalActiveCount)}%)
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-amber-700 font-medium">
                ถึงกำหนดวันนี้ {dueTodayCases.length} ({pct(dueTodayCases.length)}%)
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="text-red-700 font-medium">
                เกิน SLA {overdueCases.length} ({pct(overdueCases.length)}%)
              </span>
            </div>
          </div>

          <div
            className="h-2 w-full rounded-full bg-slate-100 overflow-hidden flex"
            role="img"
            aria-label={`ปิดแล้ว ${pct(resolvedCount)}%, ปกติ ${pct(normalActiveCount)}%, ถึงกำหนด ${pct(dueTodayCases.length)}%, เกิน SLA ${pct(overdueCases.length)}%`}
          >
            <div
              className="crm-sla-bar-segment bg-emerald-600 h-full"
              style={{ width: widthPct(resolvedCount) }}
            />
            <div
              className="crm-sla-bar-segment bg-blue-600 h-full"
              style={{ width: widthPct(normalActiveCount) }}
            />
            <div
              className="crm-sla-bar-segment bg-amber-500 h-full"
              style={{ width: widthPct(dueTodayCases.length) }}
            />
            <div
              className="crm-sla-bar-segment bg-red-600 h-full"
              style={{ width: widthPct(overdueCases.length) }}
            />
          </div>
        </div>
      )}

      {/* Main Content Split: Team Overview + Urgent Queue */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Left: Team / Assignee Breakdown */}
        <div className="xl:col-span-5 bg-white border border-slate-200 crm-surface-card rounded-xl overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                {isAgent ? `ปริมาณงานภายในทีม ${currentUser.team_name}` : 'สรุปภาระงานแยกตามทีม / แผนก'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {isAgent ? 'รายชื่อผู้รับเรื่องในแผนกเดียวกัน' : 'คลิกชื่อทีมเพื่อกรองรายการเคส'}
              </p>
            </div>
          </div>

          {!isAgent && summary ? (
            <div className="overflow-x-auto crm-scrollbar">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">แผนก / ทีม</th>
                    <th className="py-2.5 px-3 text-right">ค้าง</th>
                    <th className="py-2.5 px-3 text-right text-amber-700">ถึง SLA</th>
                    <th className="py-2.5 px-3 text-right text-red-700">เกิน SLA</th>
                    <th className="py-2.5 px-4 text-right text-emerald-700">ปิดแล้ว</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {summary.team_stats.map((ts) => (
                    <tr
                      key={ts.team_id}
                      onClick={() => onFilterByTeam(ts.team_id)}
                      className="hover:bg-blue-50/40 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4 font-medium text-slate-900">{ts.team_name}</td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                        {ts.total_open}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-amber-700 font-medium">
                        {ts.due_today_count}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-red-700 font-semibold">
                        {ts.overdue_count}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700">
                        {ts.done_count}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto crm-scrollbar">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">ผู้รับเรื่อง</th>
                    <th className="py-2.5 px-3 text-right">ค้าง</th>
                    <th className="py-2.5 px-3 text-right text-amber-700">ถึง SLA</th>
                    <th className="py-2.5 px-3 text-right text-red-700">เกิน SLA</th>
                    <th className="py-2.5 px-4 text-right text-emerald-700">ปิดแล้ว</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {summary && summary.assignee_stats.length > 0 ? (
                    summary.assignee_stats.map((asg) => (
                      <tr key={asg.user_id} className="hover:bg-slate-50 transition-colors">
                        <td className="py-3 px-4 font-medium text-slate-900">
                          {asg.display_name}
                          {asg.user_id === currentUser.uid && (
                            <span className="ml-1.5 text-xs text-blue-700 font-normal">(คุณ)</span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                          {asg.total_open}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-amber-700 font-medium">
                          {asg.due_today_count}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-red-700 font-semibold">
                          {asg.overdue_count}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700">
                          {asg.done_count}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-xs text-slate-500">
                        ยังไม่มีเคสในแผนก {currentUser.team_name}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Right: Real-Time Active SLA Queue */}
        <div className="xl:col-span-7 bg-white border border-slate-200 crm-surface-card rounded-xl overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">คิวงานค้างเรียงตามวันครบกำหนด SLA</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                อัปเดตสถานะถึงกำหนดวันนี้และเกินกำหนดอัตโนมัติ
              </p>
            </div>
            <button
              type="button"
              onClick={onGoToCases}
              className="crm-btn-interactive inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>ดู To-Do ทั้งหมด</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {actionError && (
            <div
              role="alert"
              className="mx-5 mt-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 flex items-center justify-between gap-2"
            >
              <span>{actionError}</span>
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="text-red-500 hover:text-red-700 font-medium cursor-pointer"
              >
                ปิด
              </button>
            </div>
          )}

          {urgentQueue.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-10 text-center">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mb-3" />
              <div className="text-sm font-medium text-slate-900">ไม่มีเคสค้างดำเนินการในขณะนี้</div>
              <p className="text-xs text-slate-500 mt-1 max-w-sm">
                คุณสามารถกดปุ่ม &ldquo;เปิดเคสใหม่&rdquo; เพื่อเพิ่มงาน To-Do และกำหนด SLA ได้ทันที
              </p>
              <button
                type="button"
                onClick={onCreateCase}
                className="mt-4 crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 px-4 py-2 text-xs font-medium text-white cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>เปิดเคสแรก</span>
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {urgentQueue.map((item) => {
                const liveSla = computeLiveSlaState(item.sla_due_at, item.status, nowMs);
                const countdown = formatSlaCountdown(item.sla_due_at, item.status, nowMs);
                const caseLink = resolveCaseLinkDisplay(item.case_no, item.case_url);
                return (
                  <div
                    key={item.id}
                    className={`px-5 py-3.5 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      liveSla === 'overdue'
                        ? 'bg-red-50/30 hover:bg-red-50/55'
                        : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                        <span className="inline-flex items-center gap-1">
                          {caseLink.url ? (
                            <a
                              href={caseLink.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="คลิกเพื่อเปิดลิงก์เคส"
                              className="inline-flex items-center gap-1 font-mono font-semibold text-blue-700 hover:text-blue-900 hover:underline tabular-nums"
                            >
                              <span>{caseLink.label}</span>
                              <ExternalLink className="w-3 h-3 shrink-0" />
                            </a>
                          ) : (
                            <span className="font-mono font-semibold text-slate-900 tabular-nums">
                              {caseLink.label}
                            </span>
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
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="text-slate-700">{item.team_name}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.assignee_name}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onInspectCase(item)}
                        className="text-left text-sm font-medium text-slate-900 hover:text-blue-700 transition-colors truncate block max-w-full cursor-pointer"
                      >
                        {item.issue_summary}
                      </button>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
                        <span
                          className={`font-medium tabular-nums ${
                            liveSla === 'overdue'
                              ? 'text-red-700'
                              : liveSla === 'due_today'
                                ? 'text-amber-700'
                                : 'text-emerald-700'
                          }`}
                        >
                          {getSlaLabel(liveSla)} ({countdown})
                        </span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="text-slate-500 tabular-nums">
                          กำหนด {formatThaiDate(item.sla_due_at)}
                        </span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="text-slate-600">{getStatusLabel(item.status)}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busyCaseId !== null}
                        onClick={() =>
                          void handleQuickStatusClick(
                            item,
                            item.status === 'todo' ? 'in_progress' : 'done'
                          )
                        }
                        className="crm-btn-interactive rounded-lg border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-60 px-3 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {busyCaseId === item.id
                          ? 'กำลังบันทึก...'
                          : item.status === 'todo'
                            ? 'เริ่มดำเนินการ'
                            : 'ปิดเคส'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onInspectCase(item)}
                        className="crm-btn-interactive rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        รายละเอียด
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
