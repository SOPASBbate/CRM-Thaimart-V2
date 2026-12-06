import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Megaphone,
  Pin,
  Settings2,
  ShieldAlert,
} from 'lucide-react';
import { getAnnouncementSeverityLabel } from '../lib/announcements.ts';
import { resolveCaseLinkDisplay } from '../lib/caseLink.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { formatThaiDate } from '../lib/sla.ts';
import type { AnnouncementSeverity, CaseItem, TeamAnnouncement } from '../types.ts';

interface TeamAnnouncementBannerProps {
  announcements: TeamAnnouncement[];
  cases: CaseItem[];
  canManage: boolean;
  onOpenManageModal: () => void;
  onInspectCase: (item: CaseItem) => void;
  onNotify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

function getBannerStyle(severity: AnnouncementSeverity) {
  switch (severity) {
    case 'critical':
      return {
        container: 'bg-rose-50 border-rose-300 text-rose-950',
        iconBox: 'bg-rose-700 text-white',
        severityText: 'text-rose-800',
        metaText: 'text-rose-900/80',
        guideBox: 'bg-white border-rose-200 text-slate-800',
        actionBtn:
          'border-rose-300 bg-white hover:bg-rose-100/70 text-rose-900',
        Icon: ShieldAlert,
      };
    case 'warning':
      return {
        container: 'bg-amber-50 border-amber-300 text-amber-950',
        iconBox: 'bg-amber-600 text-white',
        severityText: 'text-amber-800',
        metaText: 'text-amber-900/80',
        guideBox: 'bg-white border-amber-200 text-slate-800',
        actionBtn:
          'border-amber-300 bg-white hover:bg-amber-100/70 text-amber-900',
        Icon: AlertTriangle,
      };
    case 'info':
      return {
        container: 'bg-violet-50 border-violet-200 text-violet-950',
        iconBox: 'bg-violet-700 text-white',
        severityText: 'text-violet-800',
        metaText: 'text-violet-900/80',
        guideBox: 'bg-white border-violet-200 text-slate-800',
        actionBtn:
          'border-violet-300 bg-white hover:bg-violet-100/70 text-violet-900',
        Icon: Megaphone,
      };
  }
}

export const TeamAnnouncementBanner: React.FC<TeamAnnouncementBannerProps> = ({
  announcements,
  cases,
  canManage,
  onOpenManageModal,
  onInspectCase,
  onNotify,
}) => {
  const [showAll, setShowAll] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (announcements.length === 0) {
    return null;
  }

  const primary = announcements[0];
  const primaryStyle = getBannerStyle(primary.severity);
  const extraCount = announcements.length - 1;
  const visibleItems = showAll ? announcements : [primary];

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

  if (minimized) {
    return (
      <div className="px-4 sm:px-8 pt-3 max-w-[1440px] w-full mx-auto">
        <div
          className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2 text-xs ${primaryStyle.container}`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <primaryStyle.Icon className={`w-4 h-4 shrink-0 ${primaryStyle.severityText}`} />
            <span className="font-semibold truncate">
              ประกาศปักหมุด ({announcements.length}): {primary.title}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setMinimized(false)}
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${primaryStyle.actionBtn}`}
            >
              <ChevronDown className="w-3.5 h-3.5" />
              <span>แสดงแถบประกาศ</span>
            </button>
            {canManage && (
              <button
                type="button"
                onClick={onOpenManageModal}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${primaryStyle.actionBtn}`}
              >
                <Settings2 className="w-3.5 h-3.5" />
                <span>จัดการ</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <section
      aria-label="ประกาศสำคัญประจำวันของทีม"
      className="px-4 sm:px-8 pt-4 max-w-[1440px] w-full mx-auto space-y-2.5"
    >
      {visibleItems.map((item, idx) => {
        const style = getBannerStyle(item.severity);
        const SeverityIcon = style.Icon;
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
          <div
            key={item.id}
            className={`rounded-xl border px-4 py-3.5 transition-colors ${style.container}`}
          >
            <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0 flex-1">
                <div
                  aria-hidden="true"
                  className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${style.iconBox}`}
                >
                  <SeverityIcon className="w-4 h-4" />
                </div>

                <div className="min-w-0 flex-1 space-y-1">
                  <div className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs ${style.metaText}`}>
                    <span className={`inline-flex items-center gap-1 font-semibold ${style.severityText}`}>
                      <Pin className="w-3 h-3" />
                      <span>{getAnnouncementSeverityLabel(item.severity)}</span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-medium">
                      {item.scope_team_id === 'all' ? 'ประกาศทุกทีม' : `ทีม ${item.scope_team_name}`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>ปักหมุดโดย {item.updated_by_name || item.created_by_name}</span>
                    {item.expires_at && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">
                          แสดงถึง {formatThaiDate(item.expires_at)}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="text-sm font-semibold leading-snug text-balance">
                    {item.title}
                  </div>

                  <p className="text-sm leading-relaxed whitespace-pre-line opacity-95">
                    {item.message}
                  </p>

                  {item.action_guide && (
                    <div
                      className={`mt-2 rounded-lg border px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${style.guideBox}`}
                    >
                      <div className="min-w-0 text-xs leading-relaxed">
                        <span className="font-semibold text-slate-900">
                          ข้อความแนะนำสำหรับแจ้งร้านค้า:{' '}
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
                            <span>คัดลอกข้อความ</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0 lg:pt-0.5">
                {item.reference_case_no && (
                  <button
                    type="button"
                    onClick={() => void handleReferenceCaseClick(item.reference_case_no)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${style.actionBtn}`}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>
                      {matchedCase
                        ? `เปิดเคส ${matchedCase.case_no}`
                        : `อ้างอิง ${refDisplay?.label || item.reference_case_no}`}
                    </span>
                  </button>
                )}

                {idx === 0 && extraCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowAll((prev) => !prev)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${style.actionBtn}`}
                  >
                    {showAll ? (
                      <>
                        <ChevronUp className="w-3.5 h-3.5" />
                        <span>ย่อประกาศอื่น</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown className="w-3.5 h-3.5" />
                        <span className="tabular-nums">ดูเพิ่มอีก {extraCount} ประกาศ</span>
                      </>
                    )}
                  </button>
                )}

                {idx === 0 && canManage && (
                  <button
                    type="button"
                    onClick={onOpenManageModal}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${style.actionBtn}`}
                  >
                    <Settings2 className="w-3.5 h-3.5" />
                    <span>จัดการประกาศ</span>
                  </button>
                )}

                {idx === 0 && (
                  <button
                    type="button"
                    onClick={() => setMinimized(true)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${style.actionBtn}`}
                    title="ย่อแถบประกาศชั่วคราว"
                  >
                    <ChevronUp className="w-3.5 h-3.5" />
                    <span>ย่อ</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </section>
  );
};
