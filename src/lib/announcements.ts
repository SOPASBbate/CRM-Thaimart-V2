import { toLocalDateInput } from './sla.ts';
import type { AnnouncementSeverity, TeamAnnouncement } from '../types.ts';

const SEVERITY_PRIORITY: Record<AnnouncementSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export const ANNOUNCEMENT_PRESETS: ReadonlyArray<{
  label: string;
  severity: AnnouncementSeverity;
  title: string;
  message: string;
  action_guide: string;
}> = [
  {
    label: 'ระบบ OTP ขัดข้อง',
    severity: 'critical',
    title: 'ระบบ OTP ขัดข้องชั่วคราว (ทีม Tech กำลังแก้ไข)',
    message:
      'ขณะนี้ระบบส่งรหัส OTP ขัดข้องชั่วคราว ทีม Tech กำลังเร่งตรวจสอบและแก้ไข — หากร้านค้าติดต่อเข้ามาเรื่องนี้ ให้แจ้งแนวทางด้านล่างและปิดเคสได้ทันทีเพื่อลดการเปิดเคสซ้ำ',
    action_guide:
      'ขออภัยในความไม่สะดวกครับ/ค่ะ ขณะนี้ระบบส่งรหัส OTP กำลังอยู่ระหว่างการแก้ไขโดยทีมเทคนิค แนะนำให้ร้านค้ารอสักครู่แล้วลองขอรหัสใหม่อีกครั้งนะครับ/คะ',
  },
  {
    label: 'ชำระเงิน / QR ล่าช้า',
    severity: 'warning',
    title: 'ระบบตรวจสอบยอดชำระเงิน / QR Code ล่าช้ากว่าปกติ',
    message:
      'พบความล่าช้าในการอัปเดตสถานะชำระเงินชั่วคราว (ดีเลย์ประมาณ 5-15 นาที) — กรุณาตรวจสอบสลิปและแจ้งร้านค้ารออัปเดตสถานะก่อนเปิดเคสส่งต่อทีมบัญชี',
    action_guide:
      'ขณะนี้ระบบอัปเดตยอดชำระเงินมีความล่าช้าชั่วคราวประมาณ 5-15 นาที หากชำระสำเร็จแล้วรบกวนรอระบบอัปเดตสักครู่นะครับ/คะ',
  },
  {
    label: 'ซิงค์ออเดอร์ / สต็อกดีเลย์',
    severity: 'warning',
    title: 'การซิงค์ออเดอร์และสต็อกสินค้าอัปเดตล่าช้าชั่วคราว',
    message:
      'ระบบซิงค์ข้อมูลออเดอร์กำลังประมวลผลคิวสะสม — หากร้านค้าแจ้งยอดสต็อกหรือออเดอร์ไม่อัปเดต ให้บันทึกร้านค้าอ้างอิงเคสหลักและแนะนำรอซิงค์รอบถัดไป',
    action_guide:
      'ขณะนี้ระบบซิงค์ออเดอร์และสต็อกอยู่ระหว่างทยอยอัปเดตข้อมูล คาดว่าจะกลับมาเป็นปกติในเร็วๆ นี้ ขออภัยในความไม่สะดวกครับ/ค่ะ',
  },
];

export function isAnnouncementExpired(expiresAt: string, nowMs = Date.now()): boolean {
  const clean = expiresAt.trim();
  if (!clean) return false;
  // Treat YYYY-MM-DD as inclusive through the end of that local calendar day
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    const todayStr = toLocalDateInput(nowMs);
    return todayStr > clean;
  }
  const parsed = Date.parse(clean);
  if (Number.isNaN(parsed)) return false;
  return nowMs > parsed;
}

export function sortAnnouncementsByPriority(items: TeamAnnouncement[]): TeamAnnouncement[] {
  return [...items].sort((a, b) => {
    const sevDiff = (SEVERITY_PRIORITY[a.severity] ?? 9) - (SEVERITY_PRIORITY[b.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });
}

export function filterVisibleAnnouncementsForUser(
  items: TeamAnnouncement[],
  userTeamId: string,
  nowMs = Date.now()
): TeamAnnouncement[] {
  const visible = items.filter(
    (item) =>
      item.is_active &&
      !isAnnouncementExpired(item.expires_at, nowMs) &&
      (item.scope_team_id === 'all' || item.scope_team_id === userTeamId)
  );
  return sortAnnouncementsByPriority(visible);
}

export function sortAllAnnouncementsForManager(
  items: TeamAnnouncement[],
  nowMs = Date.now()
): TeamAnnouncement[] {
  return [...items].sort((a, b) => {
    const aLive = a.is_active && !isAnnouncementExpired(a.expires_at, nowMs);
    const bLive = b.is_active && !isAnnouncementExpired(b.expires_at, nowMs);
    if (aLive !== bLive) return aLive ? -1 : 1;
    const sevDiff = (SEVERITY_PRIORITY[a.severity] ?? 9) - (SEVERITY_PRIORITY[b.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });
}

export function getAnnouncementSeverityLabel(severity: AnnouncementSeverity): string {
  switch (severity) {
    case 'critical':
      return 'วิกฤต / ระบบขัดข้อง';
    case 'warning':
      return 'เฝ้าระวัง / ปรับปรุง';
    case 'info':
      return 'ประกาศทีม';
  }
}
