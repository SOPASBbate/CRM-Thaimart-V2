import type { AlertStage, CaseItem, CaseStatus, RoleLevel, SlaState } from '../types.ts';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const TIME_ONLY_RE = /^(\d{2}):(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidHm(hh: number, mm: number): boolean {
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

export function toLocalDateInput(value: string | number | Date): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const dateMatch = DATE_ONLY_RE.exec(trimmed);
    if (dateMatch) {
      const y = Number(dateMatch[1]);
      const m = Number(dateMatch[2]);
      const d = Number(dateMatch[3]);
      return isValidYmd(y, m, d) ? trimmed : '';
    }
    const localDtMatch = LOCAL_DATETIME_RE.exec(trimmed);
    if (localDtMatch) {
      const y = Number(localDtMatch[1]);
      const m = Number(localDtMatch[2]);
      const d = Number(localDtMatch[3]);
      return isValidYmd(y, m, d) ? `${localDtMatch[1]}-${localDtMatch[2]}-${localDtMatch[3]}` : '';
    }
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function toLocalTimeInput(value: string | number | Date): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (DATE_ONLY_RE.test(trimmed)) {
      return '';
    }
    const localDtMatch = LOCAL_DATETIME_RE.exec(trimmed);
    if (localDtMatch) {
      const hh = Number(localDtMatch[4]);
      const mm = Number(localDtMatch[5]);
      return isValidHm(hh, mm) ? `${pad2(hh)}:${pad2(mm)}` : '';
    }
    const timeMatch = TIME_ONLY_RE.exec(trimmed);
    if (timeMatch) {
      const hh = Number(timeMatch[1]);
      const mm = Number(timeMatch[2]);
      return isValidHm(hh, mm) ? `${pad2(hh)}:${pad2(mm)}` : '';
    }
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function hasExplicitSlaTime(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || DATE_ONLY_RE.test(trimmed)) return false;
  if (LOCAL_DATETIME_RE.test(trimmed)) return true;
  if (trimmed.includes('T') && !Number.isNaN(Date.parse(trimmed))) return true;
  return false;
}

export function normalizeSlaDateTimeInput(
  value: string | null | undefined,
  defaultTimeIfMissing?: string
): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  const localDtMatch = LOCAL_DATETIME_RE.exec(trimmed);
  if (localDtMatch) {
    const y = Number(localDtMatch[1]);
    const m = Number(localDtMatch[2]);
    const d = Number(localDtMatch[3]);
    const hh = Number(localDtMatch[4]);
    const mm = Number(localDtMatch[5]);
    if (!isValidYmd(y, m, d) || !isValidHm(hh, mm)) return '';
    return `${localDtMatch[1]}-${localDtMatch[2]}-${localDtMatch[3]}T${pad2(hh)}:${pad2(mm)}`;
  }

  const dateMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const y = Number(dateMatch[1]);
    const m = Number(dateMatch[2]);
    const d = Number(dateMatch[3]);
    if (!isValidYmd(y, m, d)) return '';
    if (defaultTimeIfMissing) {
      const tm = TIME_ONLY_RE.exec(defaultTimeIfMissing.trim());
      if (tm && isValidHm(Number(tm[1]), Number(tm[2]))) {
        return `${trimmed}T${tm[1]}:${tm[2]}`;
      }
    }
    return trimmed;
  }

  // Fallback for full ISO strings (with Z or timezone offset)
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return '';
  const datePart = `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`;
  const timePart = `${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`;
  return `${datePart}T${timePart}`;
}

export function combineSlaDateAndTime(datePart: string, timePart?: string): string {
  const cleanDate = toLocalDateInput(datePart);
  if (!cleanDate) return '';
  const cleanTime = (timePart ?? '').trim();
  const timeMatch = TIME_ONLY_RE.exec(cleanTime);
  if (timeMatch && isValidHm(Number(timeMatch[1]), Number(timeMatch[2]))) {
    return `${cleanDate}T${timeMatch[1]}:${timeMatch[2]}`;
  }
  return cleanDate;
}

export function splitSlaDateAndTime(
  value: string | null | undefined,
  fallbackTime = '18:00'
): { date: string; time: string; hasTime: boolean } {
  const normalized = normalizeSlaDateTimeInput(value);
  if (!normalized) {
    return { date: '', time: fallbackTime, hasTime: false };
  }
  const hasTime = hasExplicitSlaTime(normalized);
  const date = toLocalDateInput(normalized);
  const time = hasTime ? toLocalTimeInput(normalized) || fallbackTime : fallbackTime;
  return { date, time, hasTime };
}

export function computeDefaultSlaDateTime(daysAhead = 0, baseNowMs = Date.now()): string {
  const base = new Date(baseNowMs);
  if (daysAhead === 0) {
    // Default to 2 hours ahead rounded to 15 minutes (capped at 23:59 today) so new cases don't alert immediately
    const target = new Date(baseNowMs + 2 * 60 * 60 * 1000);
    const sameDay =
      target.getFullYear() === base.getFullYear() &&
      target.getMonth() === base.getMonth() &&
      target.getDate() === base.getDate();
    if (!sameDay) {
      return `${base.getFullYear()}-${pad2(base.getMonth() + 1)}-${pad2(base.getDate())}T23:59`;
    }
    const mins = target.getMinutes();
    const roundedMins = Math.ceil(mins / 15) * 15;
    target.setMinutes(roundedMins, 0, 0);
    const stillSameDay =
      target.getFullYear() === base.getFullYear() &&
      target.getMonth() === base.getMonth() &&
      target.getDate() === base.getDate();
    if (!stillSameDay) {
      return `${base.getFullYear()}-${pad2(base.getMonth() + 1)}-${pad2(base.getDate())}T23:59`;
    }
    return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  }

  const shifted = new Date(baseNowMs);
  shifted.setDate(shifted.getDate() + daysAhead);
  return `${shifted.getFullYear()}-${pad2(shifted.getMonth() + 1)}-${pad2(shifted.getDate())}T18:00`;
}

function parseLocalMidnightMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return Number.NaN;
  return new Date(y, m - 1, d).getTime();
}

export interface SlaDeadlineInfo {
  dueDateStr: string;
  dueTimeStr: string;
  hasExplicitTime: boolean;
  dueMs: number;
}

export function parseSlaDeadlineInfo(slaDueAt: string): SlaDeadlineInfo | null {
  const normalized = normalizeSlaDateTimeInput(slaDueAt);
  if (!normalized) return null;
  const dueDateStr = toLocalDateInput(normalized);
  if (!dueDateStr) return null;
  const [y, m, d] = dueDateStr.split('-').map(Number);
  if (!isValidYmd(y, m, d)) return null;

  const hasTime = hasExplicitSlaTime(normalized);
  if (hasTime) {
    const dueTimeStr = toLocalTimeInput(normalized);
    const [hh, mm] = dueTimeStr.split(':').map(Number);
    if (!isValidHm(hh, mm)) return null;
    const dueMs = new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
    return { dueDateStr, dueTimeStr, hasExplicitTime: true, dueMs };
  }

  // Legacy date-only entries sort at the end of that calendar day
  const dueMs = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  return { dueDateStr, dueTimeStr: '', hasExplicitTime: false, dueMs };
}

export function getSlaDueTimestampMs(slaDueAt: string): number {
  const info = parseSlaDeadlineInfo(slaDueAt);
  return info ? info.dueMs : Number.POSITIVE_INFINITY;
}

export function compareSlaDueAt(a: string, b: string): number {
  const aMs = getSlaDueTimestampMs(a);
  const bMs = getSlaDueTimestampMs(b);
  if (aMs !== bMs) return aMs - bMs;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

export function computeLiveSlaState(slaDueAt: string, status: CaseStatus, nowMs: number): SlaState {
  if (status === 'done') return 'resolved';
  const info = parseSlaDeadlineInfo(slaDueAt);
  if (!info) return 'normal';
  const todayStr = toLocalDateInput(nowMs);
  if (!todayStr) return 'normal';

  if (info.hasExplicitTime) {
    // Strictly hold alerts until the configured date & time is reached
    if (nowMs < info.dueMs || info.dueDateStr > todayStr) {
      return 'normal';
    }
    if (info.dueDateStr < todayStr) {
      return 'overdue';
    }
    return 'due_today';
  }

  if (info.dueDateStr < todayStr) return 'overdue';
  if (info.dueDateStr === todayStr) return 'due_today';
  return 'normal';
}

export function computeAlertStage(
  slaDueAt: string,
  status: CaseStatus,
  nowMs: number
): AlertStage | null {
  const state = computeLiveSlaState(slaDueAt, status, nowMs);
  if (state === 'overdue') return 'overdue';
  if (state === 'due_today') return 'due_today';
  return null;
}

export function needsUserAck(item: CaseItem, nowMs: number): boolean {
  const stage = computeAlertStage(item.sla_due_at, item.status, nowMs);
  if (!stage) return false;
  const todayStr = toLocalDateInput(nowMs);
  if (!todayStr) return false;
  const ackDates = item.my_ack_dates ?? [];
  return !ackDates.includes(todayStr);
}

export function formatThaiDate(value: string | null | undefined): string {
  if (!value) return '-';
  const dateStr = toLocalDateInput(value);
  if (!dateStr) return '-';
  const ms = parseLocalMidnightMs(dateStr);
  if (Number.isNaN(ms)) return '-';
  return new Date(ms).toLocaleDateString('th-TH', {
    day: '2-digit',
    month: 'short',
    year: '2-digit',
  });
}

export function formatSlaDateTime(value: string | null | undefined): string {
  if (!value) return '-';
  const normalized = normalizeSlaDateTimeInput(value);
  if (!normalized) return '-';
  const dateLabel = formatThaiDate(normalized);
  if (dateLabel === '-') return '-';
  if (hasExplicitSlaTime(normalized)) {
    const timeStr = toLocalTimeInput(normalized);
    if (timeStr) {
      return `${dateLabel} · ${timeStr} น.`;
    }
  }
  return dateLabel;
}

export function formatSlaWebhookText(value: string | null | undefined): string {
  if (!value) return '';
  const formatted = formatSlaDateTime(value);
  return formatted === '-' ? value.trim() : formatted;
}

export function formatThaiDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('th-TH', {
    day: '2-digit',
    month: 'short',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatSlaCountdown(slaDueAt: string, status: CaseStatus, nowMs: number): string {
  if (status === 'done') return 'ปิดเคสแล้ว';
  const info = parseSlaDeadlineInfo(slaDueAt);
  const todayStr = toLocalDateInput(nowMs);
  if (!info || !todayStr) return '-';

  const dueMidnight = parseLocalMidnightMs(info.dueDateStr);
  const todayMidnight = parseLocalMidnightMs(todayStr);
  const diffDays = Math.round((dueMidnight - todayMidnight) / (24 * 60 * 60 * 1000));

  if (!info.hasExplicitTime) {
    if (diffDays < 0) {
      return `เกินกำหนด ${Math.abs(diffDays)} วัน`;
    }
    if (diffDays === 0) {
      return 'ครบกำหนดวันนี้';
    }
    if (diffDays === 1) {
      return 'ครบกำหนดพรุ่งนี้';
    }
    return `อีก ${diffDays} วัน`;
  }

  const diffMs = info.dueMs - nowMs;
  if (diffMs > 0) {
    if (diffDays === 0) {
      const totalMins = Math.ceil(diffMs / 60_000);
      const hours = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      if (hours > 0 && mins > 0) {
        return `วันนี้ ${info.dueTimeStr} น. (อีก ${hours} ชม. ${mins} น.)`;
      }
      if (hours > 0) {
        return `วันนี้ ${info.dueTimeStr} น. (อีก ${hours} ชม.)`;
      }
      return `วันนี้ ${info.dueTimeStr} น. (อีก ${Math.max(1, mins)} นาที)`;
    }
    if (diffDays === 1) {
      return `พรุ่งนี้ ${info.dueTimeStr} น.`;
    }
    return `อีก ${diffDays} วัน (${info.dueTimeStr} น.)`;
  }

  const elapsedMins = Math.floor(Math.abs(diffMs) / 60_000);
  const days = Math.floor(elapsedMins / (24 * 60));
  const hours = Math.floor((elapsedMins % (24 * 60)) / 60);
  const mins = elapsedMins % 60;

  if (info.dueDateStr < todayStr) {
    if (days >= 1) {
      return `เกินกำหนด ${days} วัน${hours > 0 ? ` ${hours} ชม.` : ''}`;
    }
    if (hours > 0) {
      return `เกินกำหนด ${hours} ชม. ${mins} น.`;
    }
    return `เกินกำหนด ${Math.max(1, mins)} นาที`;
  }

  if (elapsedMins < 1) {
    return `ถึงกำหนดเวลา ${info.dueTimeStr} น. แล้ว`;
  }
  if (hours > 0) {
    return `ถึงกำหนด ${info.dueTimeStr} น. (เลยมา ${hours} ชม. ${mins} น.)`;
  }
  return `ถึงกำหนด ${info.dueTimeStr} น. (เลยมา ${elapsedMins} นาที)`;
}

export const CLOSED_CASE_RETENTION_DAYS = 15;
export const CLOSED_CASE_RETENTION_MS = CLOSED_CASE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface ClosedCaseRetention {
  resolvedAtMs: number;
  expiresAtMs: number;
  remainingMs: number;
  isExpired: boolean;
  countdownText: string;
  shortCountdownText: string;
}

export function computeClosedCaseRetention(
  resolvedAt: string | null | undefined,
  status: CaseStatus,
  nowMs: number
): ClosedCaseRetention | null {
  if (status !== 'done' || !resolvedAt) return null;
  const resolvedAtMs = new Date(resolvedAt).getTime();
  if (Number.isNaN(resolvedAtMs)) return null;

  const expiresAtMs = resolvedAtMs + CLOSED_CASE_RETENTION_MS;
  const remainingMs = expiresAtMs - nowMs;
  const isExpired = remainingMs <= 0;

  if (isExpired) {
    return {
      resolvedAtMs,
      expiresAtMs,
      remainingMs: 0,
      isExpired: true,
      countdownText: 'ครบกำหนดลบอัตโนมัติแล้ว',
      shortCountdownText: 'ครบกำหนดลบแล้ว',
    };
  }

  const totalMinutes = Math.floor(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  let countdownText: string;
  let shortCountdownText: string;

  if (days > 0) {
    countdownText = `ลบอัตโนมัติในอีก ${days} วัน ${hours} ชม.`;
    shortCountdownText = `ลบใน ${days} วัน ${hours} ชม.`;
  } else if (hours > 0) {
    countdownText = `ลบอัตโนมัติในอีก ${hours} ชม. ${minutes} นาที`;
    shortCountdownText = `ลบใน ${hours} ชม. ${minutes} น.`;
  } else if (minutes > 0) {
    countdownText = `ลบอัตโนมัติในอีก ${minutes} นาที`;
    shortCountdownText = `ลบใน ${minutes} นาที`;
  } else {
    countdownText = 'ลบอัตโนมัติในอีกไม่ถึง 1 นาที';
    shortCountdownText = 'ลบใน <1 นาที';
  }

  return {
    resolvedAtMs,
    expiresAtMs,
    remainingMs,
    isExpired: false,
    countdownText,
    shortCountdownText,
  };
}

export function getStatusLabel(status: CaseStatus): string {
  switch (status) {
    case 'todo':
      return 'รอดำเนินการ';
    case 'in_progress':
      return 'กำลังดำเนินการ';
    case 'done':
      return 'ปิดเคสแล้ว';
  }
}

export function getSlaLabel(state: SlaState): string {
  switch (state) {
    case 'overdue':
      return 'เกินกำหนด SLA';
    case 'due_today':
      return 'ถึงกำหนด SLA';
    case 'normal':
      return 'อยู่ในเกณฑ์ปกติ';
    case 'resolved':
      return 'เสร็จสิ้น';
  }
}

export function getRoleLabel(role: RoleLevel): string {
  switch (role) {
    case 'admin':
      return 'Admin (ผู้ดูแลระบบ)';
    case 'tl':
      return 'TL (หัวหน้าทีม)';
    case 'agent':
      return 'Agent (เจ้าหน้าที่)';
  }
}
