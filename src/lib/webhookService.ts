import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase.ts';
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
  sla_due: 'เคสถึงกำหนด SLA (ตามวันและเวลาที่ตั้ง)',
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

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_WEBHOOK_EVENT_SET = new Set<WebhookEventType>(ALL_WEBHOOK_EVENTS);
const ALLOWED_WEBHOOK_PLATFORMS = new Set<WebhookPlatform>([
  'lark',
  'discord',
  'slack',
  'google_chat',
  'custom',
]);
const TRANSIENT_API_STATUSES = new Set([502, 503, 504]);

let webhookStaticFallbackActive = false;

export function isWebhookStaticFallbackMode(): boolean {
  return webhookStaticFallbackActive;
}

function timestampToIsoOrNull(value: unknown): string | null {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  return null;
}

export function isMissingBackendEndpointResponse(
  status: number,
  contentType: string,
  bodyText: string
): boolean {
  const ct = (contentType || '').toLowerCase();
  const trimmed = (bodyText || '').trimStart();
  const looksJsonObject = trimmed.startsWith('{') || trimmed.startsWith('[');

  if (ct.includes('application/json') && looksJsonObject) {
    try {
      JSON.parse(trimmed);
      return false;
    } catch {
      // Fall through if malformed JSON with error status
    }
  }

  if (looksJsonObject) {
    try {
      JSON.parse(trimmed);
      return false;
    } catch {
      // Not valid JSON
    }
  }

  if (status === 404 || status === 405) {
    return true;
  }

  if (ct.includes('text/html') || trimmed.startsWith('<')) {
    return true;
  }

  return false;
}

export function detectWebhookPlatformClient(rawUrl: string): WebhookPlatform {
  if (!rawUrl) return 'custom';
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (
      host === 'open.larksuite.com' ||
      host.endsWith('.larksuite.com') ||
      host === 'open.feishu.cn' ||
      host.endsWith('.feishu.cn')
    ) {
      return 'lark';
    }
    if (
      host === 'discord.com' ||
      host.endsWith('.discord.com') ||
      host === 'discordapp.com' ||
      host.endsWith('.discordapp.com')
    ) {
      return 'discord';
    }
    if (host === 'hooks.slack.com') {
      return 'slack';
    }
    if (host === 'chat.googleapis.com') {
      return 'google_chat';
    }
    return 'custom';
  } catch {
    return 'custom';
  }
}

export function maskWebhookUrlClient(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    const tail = pathParts.length > 0 ? pathParts[pathParts.length - 1] : '';
    const visibleTail = tail.length > 6 ? `...${tail.slice(-4)}` : '...';
    const prefix = pathParts.length > 1 ? `/${pathParts.slice(0, -1).join('/')}` : '';
    return `${parsed.origin}${prefix}/${visibleTail}`;
  } catch {
    return '***';
  }
}

export function validateClientWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length < 10 || trimmed.length > 1024) {
    throw new Error('URL ของ Webhook ต้องมีความยาวระหว่าง 10 ถึง 1,024 ตัวอักษร');
  }
  if (/\s/.test(trimmed)) {
    throw new Error('Webhook URL ต้องไม่มีช่องว่าง');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('รูปแบบ Webhook URL ไม่ถูกต้อง');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL ต้องขึ้นต้นด้วย https:// เท่านั้น');
  }
  if (parsed.username || parsed.password) {
    throw new Error('ไม่อนุญาตให้ฝังข้อมูลยืนยันตัวตนใน Webhook URL');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('ไม่อนุญาตให้ระบุพอร์ตที่ไม่ใช่ HTTPS มาตรฐาน');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('ไม่อนุญาตให้ใช้ที่อยู่เครือข่ายภายในหรือ localhost');
  }
  return parsed.toString();
}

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
    const contentType = resp.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      return resp;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 650 * (attempt + 1)));
  }
  return lastResp!;
}

async function parseApiOrDetectFallback<T>(
  resp: Response,
  fallbackError: string
): Promise<{ fallback: true } | { fallback: false; data: T }> {
  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    throw new Error('เซสชันการเชื่อมต่อหมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง');
  }
  const contentType = resp.headers.get('content-type') || '';
  const text = await resp.text();

  if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
    return { fallback: true };
  }

  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text || '{}') as Record<string, unknown>;
  } catch {
    throw new Error(resp.ok ? fallbackError : `${fallbackError} (HTTP ${resp.status})`);
  }

  if (!resp.ok) {
    const errMsg = typeof parsed.error === 'string' && parsed.error ? parsed.error : fallbackError;
    throw new Error(errMsg);
  }
  return { fallback: false, data: parsed as T };
}

function normalizeTeamWebhookFromFirestore(
  docId: string,
  data: Record<string, unknown>
): TeamWebhookConfig {
  const rawUrl = typeof data.webhook_url === 'string' ? data.webhook_url : '';
  const rawPlatform = typeof data.platform === 'string' ? (data.platform as WebhookPlatform) : 'custom';
  const platform = ALLOWED_WEBHOOK_PLATFORMS.has(rawPlatform)
    ? rawPlatform
    : detectWebhookPlatformClient(rawUrl);
  const events = Array.isArray(data.events)
    ? data.events.filter((ev): ev is WebhookEventType =>
        typeof ev === 'string' && ALLOWED_WEBHOOK_EVENT_SET.has(ev as WebhookEventType)
      )
    : [];
  const lastStatus =
    data.last_status === 'success' || data.last_status === 'error' ? data.last_status : null;

  return {
    team_id: typeof data.team_id === 'string' && data.team_id ? data.team_id : docId,
    has_webhook: Boolean(rawUrl),
    masked_url:
      typeof data.masked_url === 'string' && data.masked_url
        ? data.masked_url
        : rawUrl
          ? maskWebhookUrlClient(rawUrl)
          : '',
    platform,
    has_secret: Boolean(data.has_secret),
    enabled: data.enabled !== false,
    events,
    last_status: lastStatus,
    last_error: typeof data.last_error === 'string' ? data.last_error : '',
    last_sent_at:
      typeof data.last_sent_at === 'string' && data.last_sent_at ? data.last_sent_at : null,
    updated_at: timestampToIsoOrNull(data.updated_at),
    storage_source: 'firestore',
  };
}

function normalizeAnnouncementWebhookFromFirestore(
  data?: Record<string, unknown>
): AnnouncementWebhookConfig {
  if (!data || typeof data.webhook_url !== 'string' || !data.webhook_url) {
    return {
      has_webhook: false,
      channel_name: typeof data?.channel_name === 'string' ? data.channel_name : '',
      masked_url: '',
      platform: 'custom',
      has_secret: false,
      enabled: false,
      last_status: null,
      last_error: '',
      last_sent_at: null,
      updated_at: null,
      storage_source: 'firestore',
    };
  }

  const rawUrl = data.webhook_url;
  const rawPlatform = typeof data.platform === 'string' ? (data.platform as WebhookPlatform) : 'custom';
  const platform = ALLOWED_WEBHOOK_PLATFORMS.has(rawPlatform)
    ? rawPlatform
    : detectWebhookPlatformClient(rawUrl);
  const lastStatus =
    data.last_status === 'success' || data.last_status === 'error' ? data.last_status : null;

  return {
    has_webhook: true,
    channel_name: typeof data.channel_name === 'string' ? data.channel_name : 'กลุ่มประกาศทีม (Lark)',
    masked_url:
      typeof data.masked_url === 'string' && data.masked_url
        ? data.masked_url
        : maskWebhookUrlClient(rawUrl),
    platform,
    has_secret: Boolean(data.has_secret),
    enabled: data.enabled !== false,
    last_status: lastStatus,
    last_error: typeof data.last_error === 'string' ? data.last_error : '',
    last_sent_at:
      typeof data.last_sent_at === 'string' && data.last_sent_at ? data.last_sent_at : null,
    updated_at: timestampToIsoOrNull(data.updated_at),
    storage_source: 'firestore',
  };
}

async function readTeamWebhooksFromFirestore(): Promise<TeamWebhookConfig[]> {
  if (!auth.currentUser) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const path = 'team_webhooks';
  try {
    const snap = await getDocs(query(collection(db, path), limit(100)));
    return snap.docs.map((d) =>
      normalizeTeamWebhookFromFirestore(d.id, d.data() as Record<string, unknown>)
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

async function saveTeamWebhookToFirestore(
  teamId: string,
  payload: {
    webhook_url?: string;
    signing_secret?: string;
    clear_secret?: boolean;
    enabled: boolean;
    events: WebhookEventType[];
  }
): Promise<TeamWebhookConfig> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const cleanTeamId = teamId.trim();
  if (!VALID_ID_RE.test(cleanTeamId)) {
    throw new Error('รหัสทีมไม่ถูกต้อง');
  }

  const events = Array.from(
    new Set(
      (Array.isArray(payload.events) ? payload.events : []).filter((ev): ev is WebhookEventType =>
        ALLOWED_WEBHOOK_EVENT_SET.has(ev)
      )
    )
  ).slice(0, 8);

  const docPath = `team_webhooks/${cleanTeamId}`;
  const docRef = doc(db, 'team_webhooks', cleanTeamId);

  let existingSnap;
  try {
    existingSnap = await getDoc(docRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }

  const existingData = existingSnap.exists()
    ? (existingSnap.data() as Record<string, unknown>)
    : null;
  const rawUrl = typeof payload.webhook_url === 'string' ? payload.webhook_url.trim() : '';
  let finalUrl = typeof existingData?.webhook_url === 'string' ? existingData.webhook_url : '';
  if (rawUrl) {
    finalUrl = validateClientWebhookUrl(rawUrl);
  }
  if (!finalUrl) {
    throw new Error('กรุณาระบุ Webhook URL (https://...)');
  }

  const maskedUrl = maskWebhookUrlClient(finalUrl);
  const platform = detectWebhookPlatformClient(finalUrl);
  const enabled = payload.enabled !== false;

  try {
    if (existingSnap.exists()) {
      await updateDoc(docRef, {
        webhook_url: finalUrl,
        masked_url: maskedUrl,
        platform,
        has_secret: false,
        enabled,
        events,
        last_status: '',
        last_error: '',
        last_sent_at: '',
        updated_by: uid,
        updated_at: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        team_id: cleanTeamId,
        webhook_url: finalUrl,
        masked_url: maskedUrl,
        platform,
        has_secret: false,
        enabled,
        events,
        last_status: '',
        last_error: '',
        last_sent_at: '',
        updated_by: uid,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(
      err,
      existingSnap.exists() ? OperationType.UPDATE : OperationType.CREATE,
      docPath
    );
  }

  return {
    team_id: cleanTeamId,
    has_webhook: true,
    masked_url: maskedUrl,
    platform,
    has_secret: false,
    enabled,
    events,
    last_status: null,
    last_error: '',
    last_sent_at: null,
    updated_at: new Date().toISOString(),
    storage_source: 'firestore',
  };
}

async function deleteTeamWebhookFromFirestore(teamId: string): Promise<void> {
  if (!auth.currentUser) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const cleanTeamId = teamId.trim();
  if (!VALID_ID_RE.test(cleanTeamId)) {
    throw new Error('รหัสทีมไม่ถูกต้อง');
  }
  const docPath = `team_webhooks/${cleanTeamId}`;
  try {
    await deleteDoc(doc(db, 'team_webhooks', cleanTeamId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

async function readAnnouncementWebhookFromFirestore(): Promise<AnnouncementWebhookConfig> {
  if (!auth.currentUser) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const docPath = 'announcement_webhook/default';
  try {
    const snap = await getDoc(doc(db, 'announcement_webhook', 'default'));
    return normalizeAnnouncementWebhookFromFirestore(
      snap.exists() ? (snap.data() as Record<string, unknown>) : undefined
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }
}

async function saveAnnouncementWebhookToFirestore(payload: {
  channel_name?: string;
  webhook_url?: string;
  signing_secret?: string;
  clear_secret?: boolean;
  enabled: boolean;
}): Promise<AnnouncementWebhookConfig> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }

  const docPath = 'announcement_webhook/default';
  const docRef = doc(db, 'announcement_webhook', 'default');

  let existingSnap;
  try {
    existingSnap = await getDoc(docRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }

  const existingData = existingSnap.exists()
    ? (existingSnap.data() as Record<string, unknown>)
    : null;
  const rawChannel =
    typeof payload.channel_name === 'string'
      ? payload.channel_name.trim().slice(0, 100)
      : typeof existingData?.channel_name === 'string'
        ? existingData.channel_name
        : '';
  const channelName = rawChannel || 'กลุ่มประกาศทีม (Lark)';

  const rawUrl = typeof payload.webhook_url === 'string' ? payload.webhook_url.trim() : '';
  let finalUrl = typeof existingData?.webhook_url === 'string' ? existingData.webhook_url : '';
  if (rawUrl) {
    finalUrl = validateClientWebhookUrl(rawUrl);
  }
  if (!finalUrl) {
    throw new Error('กรุณาระบุ Webhook URL (https://...)');
  }

  const maskedUrl = maskWebhookUrlClient(finalUrl);
  const platform = detectWebhookPlatformClient(finalUrl);
  const enabled = payload.enabled !== false;

  try {
    if (existingSnap.exists()) {
      await updateDoc(docRef, {
        channel_name: channelName,
        webhook_url: finalUrl,
        masked_url: maskedUrl,
        platform,
        has_secret: false,
        enabled,
        last_status: '',
        last_error: '',
        last_sent_at: '',
        updated_by: uid,
        updated_at: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        id: 'default',
        channel_name: channelName,
        webhook_url: finalUrl,
        masked_url: maskedUrl,
        platform,
        has_secret: false,
        enabled,
        last_status: '',
        last_error: '',
        last_sent_at: '',
        updated_by: uid,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(
      err,
      existingSnap.exists() ? OperationType.UPDATE : OperationType.CREATE,
      docPath
    );
  }

  return {
    has_webhook: true,
    channel_name: channelName,
    masked_url: maskedUrl,
    platform,
    has_secret: false,
    enabled,
    last_status: null,
    last_error: '',
    last_sent_at: null,
    updated_at: new Date().toISOString(),
    storage_source: 'firestore',
  };
}

async function deleteAnnouncementWebhookFromFirestore(): Promise<void> {
  if (!auth.currentUser) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const docPath = 'announcement_webhook/default';
  try {
    await deleteDoc(doc(db, 'announcement_webhook', 'default'));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

export async function fetchAdminTeamWebhooks(): Promise<TeamWebhookConfig[]> {
  const headers = await getAuthHeaders();
  try {
    const resp = await fetchWithApiRetry('/api/admin/webhooks', { headers, redirect: 'manual' });
    const parsed = await parseApiOrDetectFallback<{ webhooks?: TeamWebhookConfig[] }>(
      resp,
      'ไม่สามารถโหลดการตั้งค่า Webhook ได้'
    );
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return Array.isArray(parsed.data.webhooks)
        ? parsed.data.webhooks.map((w) => ({ ...w, storage_source: 'server' as const }))
        : [];
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  return readTeamWebhooksFromFirestore();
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
  try {
    const resp = await fetchWithApiRetry(`/api/admin/webhooks/${encodeURIComponent(teamId)}`, {
      method: 'PUT',
      redirect: 'manual',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiOrDetectFallback<{ webhook: TeamWebhookConfig }>(
      resp,
      'ไม่สามารถบันทึกการตั้งค่า Webhook ได้'
    );
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return { ...parsed.data.webhook, storage_source: 'server' };
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  return saveTeamWebhookToFirestore(teamId, payload);
}

export async function testAdminTeamWebhook(
  teamId: string,
  teamName: string
): Promise<{ ok: boolean; error?: string; webhook?: TeamWebhookConfig }> {
  const headers = await getAuthHeaders(true);
  try {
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
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
      webhookStaticFallbackActive = true;
      return {
        ok: false,
        error:
          'ไม่สามารถทดสอบส่ง Webhook ในโหมด Static ได้ — บันทึกการตั้งค่าลงฐานข้อมูลแล้ว แต่การส่งข้อความเข้า Lark/Discord/Slack ต้องรันผ่านเซิร์ฟเวอร์ Node.js (server.ts)',
      };
    }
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
  } catch {
    return {
      ok: false,
      error:
        'ไม่สามารถเชื่อมต่อ API หลังบ้านเพื่อทดสอบส่ง Webhook ได้ (กรุณารันผ่านเซิร์ฟเวอร์ Node.js)',
    };
  }
}

export async function deleteAdminTeamWebhook(teamId: string): Promise<void> {
  const headers = await getAuthHeaders();
  try {
    const resp = await fetchWithApiRetry(`/api/admin/webhooks/${encodeURIComponent(teamId)}`, {
      method: 'DELETE',
      redirect: 'manual',
      headers,
    });
    const parsed = await parseApiOrDetectFallback<{ ok?: boolean }>(resp, 'ไม่สามารถลบ Webhook ได้');
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return;
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  await deleteTeamWebhookFromFirestore(teamId);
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
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
      return { ok: false, sent: 0 };
    }
    const data = JSON.parse(text || '{}') as { ok?: boolean; sent?: number };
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
  try {
    const resp = await fetchWithApiRetry('/api/announcements/webhook', {
      headers,
      redirect: 'manual',
    });
    const parsed = await parseApiOrDetectFallback<{ webhook: AnnouncementWebhookConfig }>(
      resp,
      'ไม่สามารถโหลดการตั้งค่ากลุ่ม Lark สำหรับประกาศทีมได้'
    );
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return { ...parsed.data.webhook, storage_source: 'server' };
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  return readAnnouncementWebhookFromFirestore();
}

export async function saveAnnouncementWebhook(payload: {
  channel_name?: string;
  webhook_url?: string;
  signing_secret?: string;
  clear_secret?: boolean;
  enabled: boolean;
}): Promise<AnnouncementWebhookConfig> {
  const headers = await getAuthHeaders(true);
  try {
    const resp = await fetchWithApiRetry('/api/announcements/webhook', {
      method: 'PUT',
      redirect: 'manual',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiOrDetectFallback<{ webhook: AnnouncementWebhookConfig }>(
      resp,
      'ไม่สามารถบันทึกการตั้งค่ากลุ่ม Lark สำหรับประกาศทีมได้'
    );
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return { ...parsed.data.webhook, storage_source: 'server' };
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  return saveAnnouncementWebhookToFirestore(payload);
}

export async function testAnnouncementWebhook(): Promise<{
  ok: boolean;
  error?: string;
  webhook?: AnnouncementWebhookConfig;
}> {
  const headers = await getAuthHeaders();
  try {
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
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
      webhookStaticFallbackActive = true;
      return {
        ok: false,
        error:
          'ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมในโหมด Static ได้ — บันทึกการตั้งค่าลงฐานข้อมูลแล้ว แต่การส่งข้อความเข้า Lark ต้องรันผ่านเซิร์ฟเวอร์ Node.js (server.ts)',
      };
    }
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
  } catch {
    return {
      ok: false,
      error:
        'ไม่สามารถเชื่อมต่อ API หลังบ้านเพื่อทดสอบส่งเข้ากลุ่มประกาศทีมได้ (กรุณารันผ่านเซิร์ฟเวอร์ Node.js)',
    };
  }
}

export async function deleteAnnouncementWebhook(): Promise<void> {
  const headers = await getAuthHeaders();
  try {
    const resp = await fetchWithApiRetry('/api/announcements/webhook', {
      method: 'DELETE',
      redirect: 'manual',
      headers,
    });
    const parsed = await parseApiOrDetectFallback<{ ok?: boolean }>(
      resp,
      'ไม่สามารถลบการเชื่อมต่อกลุ่มประกาศทีมได้'
    );
    if (!parsed.fallback) {
      webhookStaticFallbackActive = false;
      return;
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  webhookStaticFallbackActive = true;
  await deleteAnnouncementWebhookFromFirestore();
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
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
      webhookStaticFallbackActive = true;
      return {
        ok: false,
        sent: false,
        error:
          'บันทึกประกาศบนหน้าเว็บแล้ว (โหมด Static ยังไม่สามารถยิงข้อความเข้ากลุ่ม Lark อัตโนมัติได้ ต้องรันผ่าน Node.js server)',
      };
    }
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
