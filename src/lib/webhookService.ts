import { auth } from './firebase.ts';
import type {
  AnnouncementSeverity,
  AnnouncementWebhookConfig,
  TeamWebhookConfig,
  WebhookEventType,
  WebhookPlatform,
} from '../types.ts';

export const DEFAULT_WEBHOOK_EVENTS: WebhookEventType[] = [
  'escalation',
  'mention',
  'sla_due',
  'sla_overdue',
];

export const ADDITIONAL_WEBHOOK_EVENTS: WebhookEventType[] = [
  'case_created',
  'escalation_outcome',
  'note_added',
  'case_status_changed',
];

export const ALL_WEBHOOK_EVENTS: WebhookEventType[] = [
  ...DEFAULT_WEBHOOK_EVENTS,
  ...ADDITIONAL_WEBHOOK_EVENTS,
];

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  escalation: 'ส่งต่อเคส (Escalate)',
  mention: 'แท็ก @Mention ใน Internal Note',
  sla_due: 'เคสถึงกำหนด SLA วันนี้',
  sla_overdue: 'เคสเกินกำหนด SLA',
  case_created: 'เปิดเคสใหม่เข้าทีม',
  escalation_outcome: 'ตอบรับ / ปฏิเสธเคส Escalate',
  note_added: 'บันทึก Internal Note ใหม่',
  case_status_changed: 'เปลี่ยนสถานะเคส / ปิดเคส',
};

export const WEBHOOK_PLATFORM_LABELS: Record<WebhookPlatform, string> = {
  lark: 'Lark / Feishu',
  discord: 'Discord',
  slack: 'Slack',
  google_chat: 'Google Chat',
  custom: 'Custom HTTPS',
};

async function getAuthHeaders(includeJson = false): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const idToken = await user.getIdToken();
  return {
    Authorization: `Bearer ${idToken}`,
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
  };
}

const TRANSIENT_API_STATUSES = new Set([404, 502, 503, 504]);

async function fetchWithApiRetry(
  url: string,
  init: RequestInit,
  maxRetries = 2
): Promise<Response> {
  let lastResp: Response | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const resp = await fetch(url, init);
    lastResp = resp;
    if (!TRANSIENT_API_STATUSES.has(resp.status) || attempt === maxRetries) {
      return resp;
    }
    // Check if Express already answered with structured JSON error; don't retry real JSON errors
    const contentType = resp.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      return resp;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 650 * (attempt + 1)));
  }
  return lastResp!;
}

async function parseJsonResponse<T>(resp: Response, fallbackError: string): Promise<T> {
  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    throw new Error('เซสชันการเชื่อมต่อหมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง');
  }
  const text = await resp.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text || '{}') as Record<string, unknown>;
  } catch {
    if (resp.status === 405) {
      throw new Error(`${fallbackError} (HTTP 405 — ปลายทางไม่รองรับคำขอ API)`);
    }
    if (resp.status === 404) {
      throw new Error(
        `${fallbackError} (HTTP 404 — เซิร์ฟเวอร์กำลังเริ่มต้นหรือยังไม่เชื่อมต่อ API หลังบ้าน กรุณารีเฟรชหน้าเว็บแล้วลองใหม่)`
      );
    }
    if (text.trimStart().startsWith('<')) {
      throw new Error(`${fallbackError} (เซิร์ฟเวอร์ตอบกลับเป็นหน้าเว็บ HTTP ${resp.status})`);
    }
    throw new Error(resp.ok ? fallbackError : `${fallbackError} (HTTP ${resp.status})`);
  }
  if (!resp.ok) {
    const errMsg = typeof parsed.error === 'string' && parsed.error ? parsed.error : fallbackError;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export async function fetchAdminTeamWebhooks(): Promise<TeamWebhookConfig[]> {
  const headers = await getAuthHeaders();
  const resp = await fetchWithApiRetry('/api/admin/webhooks', { headers, redirect: 'manual' });
  const data = await parseJsonResponse<{ webhooks?: TeamWebhookConfig[] }>(
    resp,
    'ไม่สามารถโหลดการตั้งค่า Webhook ได้'
  );
  return Array.isArray(data.webhooks) ? data.webhooks : [];
}

export async function saveAdminTeamWebhook(
  teamId: string,
  payload: {
    webhook_url?: string;
    signing_secret?: string;
    clear_secret?: boolean;
    enabled: boolean;
    events: WebhookEventType[];
  }
): Promise<TeamWebhookConfig> {
  const headers = await getAuthHeaders(true);
  const resp = await fetchWithApiRetry(`/api/admin/webhooks/${encodeURIComponent(teamId)}`, {
    method: 'PUT',
    redirect: 'manual',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ webhook: TeamWebhookConfig }>(
    resp,
    'ไม่สามารถบันทึกการตั้งค่า Webhook ได้'
  );
  return data.webhook;
}

export async function testAdminTeamWebhook(
  teamId: string,
  teamName: string
): Promise<{ ok: boolean; error?: string; webhook?: TeamWebhookConfig }> {
  const headers = await getAuthHeaders(true);
  const resp = await fetchWithApiRetry(`/api/admin/webhooks/${encodeURIComponent(teamId)}/test`, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: JSON.stringify({ teamName }),
  });
  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    return {
      ok: false,
      error: 'เซสชันการเชื่อมต่อหมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง',
    };
  }
  const text = await resp.text();
  try {
    const data = JSON.parse(text || '{}') as {
      ok?: boolean;
      error?: string;
      webhook?: TeamWebhookConfig;
    };
    return {
      ok: Boolean(data.ok && resp.ok),
      error: data.error,
      webhook: data.webhook,
    };
  } catch {
    return {
      ok: false,
      error: `ไม่สามารถทดสอบส่ง Webhook ได้ (HTTP ${resp.status})`,
    };
  }
}

export async function deleteAdminTeamWebhook(teamId: string): Promise<void> {
  const headers = await getAuthHeaders();
  const resp = await fetchWithApiRetry(`/api/admin/webhooks/${encodeURIComponent(teamId)}`, {
    method: 'DELETE',
    redirect: 'manual',
    headers,
  });
  await parseJsonResponse<{ ok?: boolean }>(resp, 'ไม่สามารถลบ Webhook ได้');
}

export async function dispatchTeamWebhook(payload: {
  eventType: WebhookEventType;
  teamIds: string[];
  caseId: string;
  caseNo: string;
  caseUrl?: string;
  issueSummary?: string;
  slaDueAt?: string;
  actorName?: string;
  notePreview?: string;
  extraInfo?: string;
  dedupKey?: string;
}): Promise<{ ok: boolean; sent: number }> {
  const cleanTeams = Array.from(
    new Set(payload.teamIds.map((t) => t.trim()).filter((t) => t.length > 0))
  );
  if (cleanTeams.length === 0) {
    return { ok: true, sent: 0 };
  }
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, sent: 0 };
  }
  try {
    const idToken = await user.getIdToken();
    const resp = await fetch('/api/webhooks/dispatch', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...payload,
        teamIds: cleanTeams,
      }),
    });
    if (!resp.ok) {
      return { ok: false, sent: 0 };
    }
    const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; sent?: number };
    return {
      ok: Boolean(data.ok),
      sent: typeof data.sent === 'number' ? data.sent : 0,
    };
  } catch {
    return { ok: false, sent: 0 };
  }
}

// ==================== DEDICATED ANNOUNCEMENT WEBHOOK (SEPARATE FROM CASE WEBHOOKS) ====================
export async function fetchAnnouncementWebhook(): Promise<AnnouncementWebhookConfig> {
  const headers = await getAuthHeaders();
  const resp = await fetchWithApiRetry('/api/announcements/webhook', {
    headers,
    redirect: 'manual',
  });
  const data = await parseJsonResponse<{ webhook: AnnouncementWebhookConfig }>(
    resp,
    'ไม่สามารถโหลดการตั้งค่ากลุ่ม Lark สำหรับประกาศทีมได้'
  );
  return data.webhook;
}

export async function saveAnnouncementWebhook(payload: {
  channel_name?: string;
  webhook_url?: string;
  signing_secret?: string;
  clear_secret?: boolean;
  enabled: boolean;
}): Promise<AnnouncementWebhookConfig> {
  const headers = await getAuthHeaders(true);
  const resp = await fetchWithApiRetry('/api/announcements/webhook', {
    method: 'PUT',
    redirect: 'manual',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ webhook: AnnouncementWebhookConfig }>(
    resp,
    'ไม่สามารถบันทึกการตั้งค่ากลุ่ม Lark สำหรับประกาศทีมได้'
  );
  return data.webhook;
}

export async function testAnnouncementWebhook(): Promise<{
  ok: boolean;
  error?: string;
  webhook?: AnnouncementWebhookConfig;
}> {
  const headers = await getAuthHeaders();
  const resp = await fetchWithApiRetry('/api/announcements/webhook/test', {
    method: 'POST',
    redirect: 'manual',
    headers,
  });
  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    return {
      ok: false,
      error: 'เซสชันการเชื่อมต่อหมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง',
    };
  }
  const text = await resp.text();
  try {
    const data = JSON.parse(text || '{}') as {
      ok?: boolean;
      error?: string;
      webhook?: AnnouncementWebhookConfig;
    };
    return {
      ok: Boolean(data.ok && resp.ok),
      error: data.error,
      webhook: data.webhook,
    };
  } catch {
    return {
      ok: false,
      error: `ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมได้ (HTTP ${resp.status})`,
    };
  }
}

export async function deleteAnnouncementWebhook(): Promise<void> {
  const headers = await getAuthHeaders();
  const resp = await fetchWithApiRetry('/api/announcements/webhook', {
    method: 'DELETE',
    redirect: 'manual',
    headers,
  });
  await parseJsonResponse<{ ok?: boolean }>(
    resp,
    'ไม่สามารถลบการเชื่อมต่อกลุ่มประกาศทีมได้'
  );
}

export async function dispatchAnnouncementWebhook(payload: {
  announcementId?: string;
  title: string;
  message: string;
  severity: AnnouncementSeverity;
  scopeTeamName: string;
  referenceCaseNo?: string;
  referenceCaseUrl?: string;
  actionGuide?: string;
  expiresAt?: string;
  actorName?: string;
}): Promise<{
  ok: boolean;
  sent: boolean;
  skippedReason?: 'not_configured' | 'disabled';
  error?: string;
}> {
  try {
    const headers = await getAuthHeaders(true);
    const resp = await fetchWithApiRetry('/api/announcements/webhook/dispatch', {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: JSON.stringify(payload),
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return {
        ok: false,
        sent: false,
        error: 'เซสชันการเชื่อมต่อหมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง',
      };
    }
    const text = await resp.text();
    const data = JSON.parse(text || '{}') as {
      ok?: boolean;
      sent?: boolean;
      skippedReason?: 'not_configured' | 'disabled';
      error?: string;
    };
    return {
      ok: Boolean(data.ok && resp.ok),
      sent: Boolean(data.sent),
      skippedReason: data.skippedReason,
      error: data.error,
    };
  } catch (err) {
    return {
      ok: false,
      sent: false,
      error: err instanceof Error ? err.message : 'ไม่สามารถส่งประกาศเข้ากลุ่ม Lark ได้',
    };
  }
}


