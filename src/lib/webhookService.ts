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
import {
  ALLOWED_WEBHOOK_EVENT_TYPES,
  ALLOWED_WEBHOOK_PLATFORMS,
  buildAnnouncementWebhookPayload,
  buildCaseWebhookPayload,
  buildDefaultWebhookMessage,
  detectWebhookPlatformFromUrl,
  extractWebhookBodyError,
  formatWebhookEventTitle,
  isPrivateOrReservedIpLiteral,
  maskWebhookUrl,
  sanitizeSafeHttpUrl,
  VALID_WEBHOOK_ID_RE,
} from './webhookPayloads.ts';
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

const TRANSIENT_API_STATUSES = new Set([502, 503, 504]);
const STATIC_DEDUP_STORAGE_KEY = 'crmdesk_static_webhook_dedup_v1';
const MAX_CLIENT_DEDUP_KEYS = 400;
const clientWebhookDedupKeys = new Set<string>();
let clientDedupHydrated = false;

let webhookStaticFallbackActive = false;

export function isWebhookStaticFallbackMode(): boolean {
  return webhookStaticFallbackActive;
}

function hydrateClientDedupKeys(): void {
  if (clientDedupHydrated) return;
  clientDedupHydrated = true;
  if (typeof window === 'undefined') return;
  try {
    const raw = window.sessionStorage.getItem(STATIC_DEDUP_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed.slice(-MAX_CLIENT_DEDUP_KEYS)) {
        if (typeof item === 'string' && item) {
          clientWebhookDedupKeys.add(item);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistClientDedupKeys(): void {
  if (typeof window === 'undefined') return;
  try {
    const arr = Array.from(clientWebhookDedupKeys).slice(-MAX_CLIENT_DEDUP_KEYS);
    window.sessionStorage.setItem(STATIC_DEDUP_STORAGE_KEY, JSON.stringify(arr));
  } catch {
    // ignore storage errors
  }
}

function claimClientDedupKey(key: string): boolean {
  hydrateClientDedupKeys();
  if (clientWebhookDedupKeys.has(key)) {
    return false;
  }
  if (clientWebhookDedupKeys.size >= MAX_CLIENT_DEDUP_KEYS) {
    const oldest = clientWebhookDedupKeys.values().next().value;
    if (oldest) {
      clientWebhookDedupKeys.delete(oldest);
    }
  }
  clientWebhookDedupKeys.add(key);
  persistClientDedupKeys();
  return true;
}

function releaseClientDedupKey(key: string): void {
  if (clientWebhookDedupKeys.delete(key)) {
    persistClientDedupKeys();
  }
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
  return detectWebhookPlatformFromUrl(rawUrl);
}

export function maskWebhookUrlClient(rawUrl: string): string {
  return maskWebhookUrl(rawUrl);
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
  if (isPrivateOrReservedIpLiteral(hostname)) {
    throw new Error('ไม่อนุญาตให้ใช้ที่อยู่ IP ภายในหรือ IP ต้องห้ามสำหรับ Webhook');
  }
  return parsed.toString();
}

export async function deliverWebhookFromBrowser(
  rawUrl: string,
  bodyPayload: Record<string, unknown>,
  platformOverride?: WebhookPlatform
): Promise<{ mode: 'cors' | 'no-cors' }> {
  const validatedUrl = validateClientWebhookUrl(rawUrl);
  const platform = platformOverride ?? detectWebhookPlatformClient(validatedUrl);
  const jsonBody = JSON.stringify(bodyPayload);

  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 8000);

  try {
    if (platform === 'lark') {
      // Lark Custom Bot v2 accepts text/plain JSON without CORS preflight in no-cors mode
      try {
        const resp = await fetch(validatedUrl, {
          method: 'POST',
          mode: 'no-cors',
          headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
          },
          body: jsonBody,
          redirect: 'follow',
          signal: controller.signal,
        });
        if (resp.type === 'opaque') {
          return { mode: 'no-cors' };
        }
        const respText = await resp.text().catch(() => '');
        if (!resp.ok) {
          const bodyErr = extractWebhookBodyError(respText, platform);
          throw new Error(
            bodyErr
              ? `HTTP ${resp.status} — ${bodyErr}`
              : `HTTP ${resp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`
          );
        }
        const apiErr = extractWebhookBodyError(respText, platform);
        if (apiErr) {
          throw new Error(apiErr);
        }
        return { mode: 'cors' };
      } catch (larkErr) {
        if (
          larkErr instanceof TypeError &&
          typeof navigator !== 'undefined' &&
          typeof navigator.sendBeacon === 'function'
        ) {
          const queued = navigator.sendBeacon(
            validatedUrl,
            new Blob([jsonBody], { type: 'text/plain;charset=UTF-8' })
          );
          if (queued) {
            return { mode: 'no-cors' };
          }
        }
        throw larkErr;
      }
    }

    if (platform === 'slack') {
      // Slack accepts form-encoded payload=<JSON> with Access-Control-Allow-Origin: *
      const formBody = new URLSearchParams({ payload: jsonBody }).toString();
      const resp = await fetch(validatedUrl, {
        method: 'POST',
        mode: 'cors',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: formBody,
        redirect: 'error',
        signal: controller.signal,
      });
      const respText = await resp.text().catch(() => '');
      if (!resp.ok) {
        const bodyErr = extractWebhookBodyError(respText, platform);
        throw new Error(
          bodyErr
            ? `HTTP ${resp.status} — ${bodyErr}`
            : `HTTP ${resp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`
        );
      }
      const apiErr = extractWebhookBodyError(respText, platform);
      if (apiErr) {
        throw new Error(apiErr);
      }
      return { mode: 'cors' };
    }

    if (platform === 'discord' || platform === 'google_chat') {
      const resp = await fetch(validatedUrl, {
        method: 'POST',
        mode: 'cors',
        headers: {
          'Content-Type': 'application/json',
        },
        body: jsonBody,
        redirect: 'error',
        signal: controller.signal,
      });
      const respText = await resp.text().catch(() => '');
      if (!resp.ok) {
        const bodyErr = extractWebhookBodyError(respText, platform);
        throw new Error(
          bodyErr
            ? `HTTP ${resp.status} — ${bodyErr}`
            : `HTTP ${resp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`
        );
      }
      const apiErr = extractWebhookBodyError(respText, platform);
      if (apiErr) {
        throw new Error(apiErr);
      }
      return { mode: 'cors' };
    }

    // Custom HTTPS endpoint: try CORS JSON first, then fallback to CORS-simple no-cors if blocked
    try {
      const resp = await fetch(validatedUrl, {
        method: 'POST',
        mode: 'cors',
        headers: {
          'Content-Type': 'application/json',
        },
        body: jsonBody,
        redirect: 'error',
        signal: controller.signal,
      });
      const respText = await resp.text().catch(() => '');
      if (!resp.ok) {
        const bodyErr = extractWebhookBodyError(respText, platform);
        throw new Error(
          bodyErr
            ? `HTTP ${resp.status} — ${bodyErr}`
            : `HTTP ${resp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`
        );
      }
      const apiErr = extractWebhookBodyError(respText, platform);
      if (apiErr) {
        throw new Error(apiErr);
      }
      return { mode: 'cors' };
    } catch (corsErr) {
      if (!(corsErr instanceof TypeError)) {
        throw corsErr;
      }
      const fallbackResp = await fetch(validatedUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
        },
        body: jsonBody,
        redirect: 'follow',
        signal: controller.signal,
      });
      if (fallbackResp.type === 'opaque') {
        return { mode: 'no-cors' };
      }
      const respText = await fallbackResp.text().catch(() => '');
      if (!fallbackResp.ok) {
        throw new Error(
          `HTTP ${fallbackResp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`
        );
      }
      return { mode: 'cors' };
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('หมดเวลาเชื่อมต่อปลายทาง Webhook (เกิน 8 วินาที)');
    }
    if (err instanceof TypeError) {
      throw new Error(
        `ไม่สามารถส่งคำขอไปยังปลายทาง Webhook จากเบราว์เซอร์ได้ (${err.message || 'เครือข่ายหรือเบราว์เซอร์บล็อกคำขอ'})`
      );
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

async function deliverViaRelayOrBrowser(params: {
  kind: 'team' | 'announcement';
  teamId: string;
  isTest?: boolean;
  webhookUrl: string;
  bodyPayload: Record<string, unknown>;
  platform?: WebhookPlatform;
}): Promise<{ mode: 'relay' | 'cors' | 'no-cors' }> {
  const user = auth.currentUser;
  if (user) {
    try {
      const idToken = await user.getIdToken();
      const resp = await fetch('/api/webhook-relay', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: params.kind,
          teamId: params.teamId,
          isTest: Boolean(params.isTest),
          bodyPayload: params.bodyPayload,
        }),
      });
      if (resp.type !== 'opaqueredirect' && !(resp.status >= 300 && resp.status < 400)) {
        const contentType = resp.headers.get('content-type') || '';
        const text = await resp.text().catch(() => '');
        if (!isMissingBackendEndpointResponse(resp.status, contentType, text)) {
          let parsed: { ok?: boolean; error?: string } = {};
          try {
            parsed = JSON.parse(text || '{}') as { ok?: boolean; error?: string };
          } catch {
            throw new Error(`ไม่สามารถส่ง Webhook ผ่านเซิร์ฟเวอร์ได้ (HTTP ${resp.status})`);
          }
          if (!resp.ok || !parsed.ok) {
            throw new Error(
              parsed.error || `ไม่สามารถส่ง Webhook ผ่านเซิร์ฟเวอร์ได้ (HTTP ${resp.status})`
            );
          }
          return { mode: 'relay' };
        }
      }
    } catch (err) {
      if (!(err instanceof TypeError)) {
        throw err;
      }
      // Fallback to direct browser fetch when /api/webhook-relay is unreachable
    }
  }

  return deliverWebhookFromBrowser(params.webhookUrl, params.bodyPayload, params.platform);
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
        typeof ev === 'string' && ALLOWED_WEBHOOK_EVENT_TYPES.has(ev as WebhookEventType)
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
  if (!VALID_WEBHOOK_ID_RE.test(cleanTeamId)) {
    throw new Error('รหัสทีมไม่ถูกต้อง');
  }
  if (typeof payload.signing_secret === 'string' && payload.signing_secret.trim().length > 0) {
    throw new Error(
      'โหมด Static ไม่รองรับการเก็บ Signing Secret บนเบราว์เซอร์ — กรุณาเว้นว่างช่อง Signing Secret และตั้งค่า Custom Keywords ในบอท Lark (เช่น คำว่า "เคส") แทน'
    );
  }

  const events = Array.from(
    new Set(
      (Array.isArray(payload.events) ? payload.events : []).filter((ev): ev is WebhookEventType =>
        ALLOWED_WEBHOOK_EVENT_TYPES.has(ev)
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
  if (!VALID_WEBHOOK_ID_RE.test(cleanTeamId)) {
    throw new Error('รหัสทีมไม่ถูกต้อง');
  }
  const docPath = `team_webhooks/${cleanTeamId}`;
  try {
    await deleteDoc(doc(db, 'team_webhooks', cleanTeamId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, docPath);
  }
}

async function testTeamWebhookDirectlyFromFirestore(
  teamId: string,
  teamName: string
): Promise<{ ok: boolean; error?: string; webhook?: TeamWebhookConfig }> {
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, error: 'กรุณาเข้าสู่ระบบใหม่อีกครั้ง' };
  }
  const cleanTeamId = teamId.trim();
  if (!VALID_WEBHOOK_ID_RE.test(cleanTeamId)) {
    return { ok: false, error: 'รหัสทีมไม่ถูกต้อง' };
  }

  const docPath = `team_webhooks/${cleanTeamId}`;
  const docRef = doc(db, 'team_webhooks', cleanTeamId);
  let snap;
  try {
    snap = await getDoc(docRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }

  if (!snap.exists()) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook สำหรับทีมนี้' };
  }

  const rawData = snap.data() as Record<string, unknown>;
  const rawUrl = typeof rawData.webhook_url === 'string' ? rawData.webhook_url.trim() : '';
  if (!rawUrl) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook สำหรับทีมนี้' };
  }

  const nowIso = new Date().toISOString();
  const actorName = (user.displayName || '').trim().slice(0, 120) || 'Admin';
  const cleanTeamName = teamName.trim().slice(0, 80) || cleanTeamId;

  let deliveryError = '';
  try {
    const validUrl = validateClientWebhookUrl(rawUrl);
    const bodyPayload = buildCaseWebhookPayload(
      new URL(validUrl),
      {
        eventType: 'mention',
        title: `ทดสอบ Webhook — ทีม ${cleanTeamName}`,
        message: 'การเชื่อมต่อห้องแชทกับ CRM Desk สำเร็จ พร้อมรับแจ้งเตือน Escalate, @Mention และ SLA',
        caseId: 'test',
        caseNo: 'CRM-TEST-001',
        caseUrl: '',
        issueSummary: 'ข้อความทดสอบการเชื่อมต่อห้องแชท',
        slaDueAt: nowIso.slice(0, 10),
        actorName,
        notePreview: 'ทดสอบส่งจากหน้าจัดการทีม CRM Desk (Static Direct)',
        isTest: true,
      },
      null
    );
    await deliverViaRelayOrBrowser({
      kind: 'team',
      teamId: cleanTeamId,
      isTest: true,
      webhookUrl: validUrl,
      bodyPayload,
    });
  } catch (err) {
    deliveryError =
      err instanceof Error ? err.message.slice(0, 300) : 'ไม่สามารถส่งข้อความทดสอบได้';
  }

  const nextStatus = deliveryError ? 'error' : 'success';
  try {
    await updateDoc(docRef, {
      last_status: nextStatus,
      last_error: deliveryError,
      last_sent_at: nowIso,
      updated_by: user.uid,
      updated_at: serverTimestamp(),
    });
  } catch {
    // Non-blocking status audit update
  }

  const updatedWebhook: TeamWebhookConfig = {
    ...normalizeTeamWebhookFromFirestore(cleanTeamId, rawData),
    last_status: nextStatus,
    last_error: deliveryError,
    last_sent_at: nowIso,
    updated_at: nowIso,
    storage_source: 'firestore',
  };

  if (deliveryError) {
    return { ok: false, error: deliveryError, webhook: updatedWebhook };
  }
  return { ok: true, webhook: updatedWebhook };
}

async function dispatchTeamWebhookDirectlyFromFirestore(payload: {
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
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, sent: 0 };
  }
  if (!ALLOWED_WEBHOOK_EVENT_TYPES.has(payload.eventType)) {
    return { ok: false, sent: 0 };
  }
  const caseId = payload.caseId.trim();
  if (!VALID_WEBHOOK_ID_RE.test(caseId)) {
    return { ok: false, sent: 0 };
  }

  const teamIds = Array.from(
    new Set(
      payload.teamIds
        .map((t) => t.trim())
        .filter((t) => VALID_WEBHOOK_ID_RE.test(t))
    )
  ).slice(0, 20);
  if (teamIds.length === 0) {
    return { ok: true, sent: 0 };
  }

  const caseNo = (payload.caseNo || caseId).trim().slice(0, 200) || caseId;
  const caseUrl = sanitizeSafeHttpUrl(payload.caseUrl);
  const issueSummary = (payload.issueSummary ?? '').trim().slice(0, 300);
  const slaDueAt = (payload.slaDueAt ?? '').trim().slice(0, 64);
  const actorName = (payload.actorName || user.displayName || '').trim().slice(0, 120) || 'ผู้ใช้งาน';
  const notePreview = (payload.notePreview ?? '').trim().slice(0, 400);
  const extraInfo = (payload.extraInfo ?? '').trim().slice(0, 400);
  const rawDedup = typeof payload.dedupKey === 'string' ? payload.dedupKey.trim().slice(0, 180) : '';

  const title = formatWebhookEventTitle(payload.eventType);
  const message = buildDefaultWebhookMessage({
    eventType: payload.eventType,
    caseNo,
    actorName,
    slaDueAt,
    extraInfo,
  });

  let attempted = 0;
  let sentCount = 0;

  await Promise.allSettled(
    teamIds.map(async (teamId) => {
      let snap;
      try {
        snap = await getDoc(doc(db, 'team_webhooks', teamId));
      } catch {
        return;
      }
      if (!snap.exists()) return;

      const data = snap.data() as Record<string, unknown>;
      const rawUrl = typeof data.webhook_url === 'string' ? data.webhook_url.trim() : '';
      if (!rawUrl || data.enabled === false) return;

      const allowedEvents = Array.isArray(data.events)
        ? data.events.filter((ev): ev is WebhookEventType =>
            typeof ev === 'string' && ALLOWED_WEBHOOK_EVENT_TYPES.has(ev as WebhookEventType)
          )
        : [];
      if (!allowedEvents.includes(payload.eventType)) return;

      const scopedDedup = rawDedup ? `${rawDedup}:${teamId}` : '';
      if (scopedDedup && !claimClientDedupKey(scopedDedup)) {
        return;
      }

      attempted += 1;
      try {
        const validUrl = validateClientWebhookUrl(rawUrl);
        const bodyPayload = buildCaseWebhookPayload(
          new URL(validUrl),
          {
            eventType: payload.eventType,
            title,
            message,
            caseId,
            caseNo,
            caseUrl,
            issueSummary,
            slaDueAt,
            actorName,
            notePreview,
          },
          null
        );
        await deliverViaRelayOrBrowser({
          kind: 'team',
          teamId,
          isTest: false,
          webhookUrl: validUrl,
          bodyPayload,
        });
        sentCount += 1;
      } catch {
        if (scopedDedup) {
          releaseClientDedupKey(scopedDedup);
        }
      }
    })
  );

  return {
    ok: sentCount > 0 || attempted === 0,
    sent: sentCount,
  };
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
  if (typeof payload.signing_secret === 'string' && payload.signing_secret.trim().length > 0) {
    throw new Error(
      'โหมด Static ไม่รองรับการเก็บ Signing Secret บนเบราว์เซอร์ — กรุณาเว้นว่างช่อง Signing Secret และตั้งค่า Custom Keywords ในบอท Lark (เช่น คำว่า "ประกาศ") แทน'
    );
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

async function testAnnouncementWebhookDirectlyFromFirestore(): Promise<{
  ok: boolean;
  error?: string;
  webhook?: AnnouncementWebhookConfig;
}> {
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, error: 'กรุณาเข้าสู่ระบบใหม่อีกครั้ง' };
  }

  const docPath = 'announcement_webhook/default';
  const docRef = doc(db, 'announcement_webhook', 'default');
  let snap;
  try {
    snap = await getDoc(docRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }

  if (!snap.exists()) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook สำหรับกลุ่มประกาศทีม' };
  }

  const rawData = snap.data() as Record<string, unknown>;
  const rawUrl = typeof rawData.webhook_url === 'string' ? rawData.webhook_url.trim() : '';
  if (!rawUrl) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook สำหรับกลุ่มประกาศทีม' };
  }

  const channelName =
    typeof rawData.channel_name === 'string' && rawData.channel_name.trim()
      ? rawData.channel_name.trim()
      : '';
  const nowIso = new Date().toISOString();
  const actorName = (user.displayName || '').trim().slice(0, 120) || 'TL / Admin';

  let deliveryError = '';
  try {
    const validUrl = validateClientWebhookUrl(rawUrl);
    const bodyPayload = buildAnnouncementWebhookPayload(
      new URL(validUrl),
      {
        announcementId: 'test',
        title: `ทดสอบกลุ่มประกาศทีม${channelName ? ` — ${channelName}` : ''}`,
        message:
          'เชื่อมต่อห้องแชทสำหรับประกาศทีมสำเร็จแล้ว ข้อความประกาศสำคัญของทีมจะถูกส่งเข้ากลุ่มนี้แยกจากแจ้งเตือนเคสทันที',
        severity: 'info',
        scopeTeamName: 'ทุกทีม (Global)',
        referenceCaseNo: '',
        referenceCaseUrl: '',
        actionGuide:
          'ตัวอย่างสคริปต์: ขออภัยในความไม่สะดวก ขณะนี้ทีมงานกำลังดำเนินการแก้ไขอย่างเร่งด่วนค่ะ',
        expiresAt: nowIso.slice(0, 10),
        actorName,
        isTest: true,
      },
      null
    );
    await deliverViaRelayOrBrowser({
      kind: 'announcement',
      teamId: 'default',
      isTest: true,
      webhookUrl: validUrl,
      bodyPayload,
    });
  } catch (err) {
    deliveryError =
      err instanceof Error ? err.message.slice(0, 300) : 'ไม่สามารถส่งข้อความทดสอบได้';
  }

  const nextStatus = deliveryError ? 'error' : 'success';
  try {
    await updateDoc(docRef, {
      last_status: nextStatus,
      last_error: deliveryError,
      last_sent_at: nowIso,
      updated_by: user.uid,
      updated_at: serverTimestamp(),
    });
  } catch {
    // Non-blocking status audit update
  }

  const updatedWebhook: AnnouncementWebhookConfig = {
    ...normalizeAnnouncementWebhookFromFirestore(rawData),
    last_status: nextStatus,
    last_error: deliveryError,
    last_sent_at: nowIso,
    updated_at: nowIso,
    storage_source: 'firestore',
  };

  if (deliveryError) {
    return { ok: false, error: deliveryError, webhook: updatedWebhook };
  }
  return { ok: true, webhook: updatedWebhook };
}

async function dispatchAnnouncementWebhookDirectlyFromFirestore(payload: {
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
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, sent: false, error: 'กรุณาเข้าสู่ระบบใหม่อีกครั้ง' };
  }

  const docPath = 'announcement_webhook/default';
  const docRef = doc(db, 'announcement_webhook', 'default');
  let snap;
  try {
    snap = await getDoc(docRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, docPath);
  }

  if (!snap.exists()) {
    return { ok: true, sent: false, skippedReason: 'not_configured' };
  }

  const rawData = snap.data() as Record<string, unknown>;
  const rawUrl = typeof rawData.webhook_url === 'string' ? rawData.webhook_url.trim() : '';
  if (!rawUrl) {
    return { ok: true, sent: false, skippedReason: 'not_configured' };
  }
  if (rawData.enabled === false) {
    return { ok: true, sent: false, skippedReason: 'disabled' };
  }

  const title = (payload.title ?? '').trim().slice(0, 140);
  const message = (payload.message ?? '').trim().slice(0, 2000);
  if (!title || !message) {
    return {
      ok: false,
      sent: false,
      error: 'กรุณาระบุหัวข้อและรายละเอียดประกาศก่อนส่งเข้ากลุ่ม Lark',
    };
  }

  const rawAnnId = (payload.announcementId ?? '').trim();
  const announcementId = VALID_WEBHOOK_ID_RE.test(rawAnnId) ? rawAnnId : 'announcement';
  const severity: AnnouncementSeverity =
    payload.severity === 'critical' || payload.severity === 'warning'
      ? payload.severity
      : 'info';
  const scopeTeamName = (payload.scopeTeamName ?? '').trim().slice(0, 100) || 'ทุกทีม (Global)';
  const referenceCaseNo = (payload.referenceCaseNo ?? '').trim().slice(0, 120);
  const referenceCaseUrl = sanitizeSafeHttpUrl(payload.referenceCaseUrl);
  const actionGuide = (payload.actionGuide ?? '').trim().slice(0, 1000);
  const expiresAt = (payload.expiresAt ?? '').trim().slice(0, 32);
  const actorName =
    (payload.actorName || user.displayName || '').trim().slice(0, 120) || 'หัวหน้าทีม / Admin';

  const nowIso = new Date().toISOString();
  let deliveryError = '';

  try {
    const validUrl = validateClientWebhookUrl(rawUrl);
    const bodyPayload = buildAnnouncementWebhookPayload(
      new URL(validUrl),
      {
        announcementId,
        title,
        message,
        severity,
        scopeTeamName,
        referenceCaseNo,
        referenceCaseUrl,
        actionGuide,
        expiresAt,
        actorName,
      },
      null
    );
    await deliverViaRelayOrBrowser({
      kind: 'announcement',
      teamId: 'default',
      isTest: false,
      webhookUrl: validUrl,
      bodyPayload,
    });
  } catch (err) {
    deliveryError =
      err instanceof Error ? err.message.slice(0, 300) : 'ไม่สามารถส่งประกาศไปยังกลุ่ม Lark ได้';
  }

  try {
    await updateDoc(docRef, {
      last_status: deliveryError ? 'error' : 'success',
      last_error: deliveryError,
      last_sent_at: nowIso,
      updated_by: user.uid,
      updated_at: serverTimestamp(),
    });
  } catch {
    // Non-blocking status audit update
  }

  if (deliveryError) {
    return { ok: false, sent: false, error: deliveryError };
  }
  return { ok: true, sent: true };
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
  let shouldUseStaticFallback = false;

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
      shouldUseStaticFallback = true;
    } else {
      webhookStaticFallbackActive = false;
      try {
        const data = JSON.parse(text || '{}') as {
          ok?: boolean;
          error?: string;
          webhook?: TeamWebhookConfig;
        };
        return {
          ok: Boolean(data.ok && resp.ok),
          error: data.error,
          webhook: data.webhook ? { ...data.webhook, storage_source: 'server' } : undefined,
        };
      } catch {
        return {
          ok: false,
          error: `ไม่สามารถทดสอบส่ง Webhook ได้ (HTTP ${resp.status})`,
        };
      }
    }
  } catch (err) {
    if (err instanceof TypeError) {
      shouldUseStaticFallback = true;
    } else {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'ไม่สามารถทดสอบส่ง Webhook ได้',
      };
    }
  }

  if (shouldUseStaticFallback) {
    webhookStaticFallbackActive = true;
    return testTeamWebhookDirectlyFromFirestore(teamId, teamName);
  }

  return { ok: false, error: 'ไม่สามารถทดสอบส่ง Webhook ได้' };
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

  let shouldUseStaticFallback = false;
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
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (isMissingBackendEndpointResponse(resp.status, contentType, text)) {
      shouldUseStaticFallback = true;
    } else if (!resp.ok) {
      return { ok: false, sent: 0 };
    } else {
      webhookStaticFallbackActive = false;
      const data = JSON.parse(text || '{}') as { ok?: boolean; sent?: number };
      return {
        ok: Boolean(data.ok),
        sent: typeof data.sent === 'number' ? data.sent : 0,
      };
    }
  } catch (err) {
    if (err instanceof TypeError) {
      shouldUseStaticFallback = true;
    } else {
      return { ok: false, sent: 0 };
    }
  }

  if (shouldUseStaticFallback) {
    webhookStaticFallbackActive = true;
    return dispatchTeamWebhookDirectlyFromFirestore({
      ...payload,
      teamIds: cleanTeams,
    });
  }

  return { ok: false, sent: 0 };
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
  let shouldUseStaticFallback = false;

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
      shouldUseStaticFallback = true;
    } else {
      webhookStaticFallbackActive = false;
      try {
        const data = JSON.parse(text || '{}') as {
          ok?: boolean;
          error?: string;
          webhook?: AnnouncementWebhookConfig;
        };
        return {
          ok: Boolean(data.ok && resp.ok),
          error: data.error,
          webhook: data.webhook ? { ...data.webhook, storage_source: 'server' } : undefined,
        };
      } catch {
        return {
          ok: false,
          error: `ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมได้ (HTTP ${resp.status})`,
        };
      }
    }
  } catch (err) {
    if (err instanceof TypeError) {
      shouldUseStaticFallback = true;
    } else {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมได้',
      };
    }
  }

  if (shouldUseStaticFallback) {
    webhookStaticFallbackActive = true;
    return testAnnouncementWebhookDirectlyFromFirestore();
  }

  return { ok: false, error: 'ไม่สามารถทดสอบส่งเข้ากลุ่มประกาศทีมได้' };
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
  let shouldUseStaticFallback = false;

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
      shouldUseStaticFallback = true;
    } else {
      webhookStaticFallbackActive = false;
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
    }
  } catch (err) {
    if (err instanceof TypeError) {
      shouldUseStaticFallback = true;
    } else {
      return {
        ok: false,
        sent: false,
        error: err instanceof Error ? err.message : 'ไม่สามารถส่งประกาศเข้ากลุ่ม Lark ได้',
      };
    }
  }

  if (shouldUseStaticFallback) {
    webhookStaticFallbackActive = true;
    return dispatchAnnouncementWebhookDirectlyFromFirestore(payload);
  }

  return {
    ok: false,
    sent: false,
    error: 'ไม่สามารถส่งประกาศเข้ากลุ่ม Lark ได้',
  };
}
