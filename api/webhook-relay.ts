import dns from 'node:dns/promises';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface FirebaseRelayConfig {
  apiKey: string;
  projectId: string;
  firestoreDatabaseId: string;
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_BODY_BYTES = 64 * 1024;

function loadFirebaseRelayConfig(): FirebaseRelayConfig {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
    path.resolve(__dirname, 'firebase-applet-config.json'),
  ];
  for (const cfgPath of candidates) {
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<FirebaseRelayConfig>;
      if (parsed.apiKey && parsed.projectId && parsed.firestoreDatabaseId) {
        return {
          apiKey: parsed.apiKey,
          projectId: parsed.projectId,
          firestoreDatabaseId: parsed.firestoreDatabaseId,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return {
    apiKey: process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '',
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '',
    firestoreDatabaseId:
      process.env.FIREBASE_DATABASE_ID || process.env.VITE_FIREBASE_DATABASE_ID || '',
  };
}

function sendJson(res: ServerResponse, statusCode: number, payload: Record<string, unknown>): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage & { body?: unknown }): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body) as Record<string, unknown>;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error('ขนาดข้อมูลคำขอเกินกำหนด (64 KB)');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('รูปแบบข้อมูล JSON ไม่ถูกต้อง');
  }
  return parsed as Record<string, unknown>;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (ipVersion === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (
      clean.startsWith('fe8') ||
      clean.startsWith('fe9') ||
      clean.startsWith('fea') ||
      clean.startsWith('feb')
    ) {
      return true;
    }
    if (clean.startsWith('ff')) return true;
    if (clean.startsWith('::ffff:')) {
      const mapped = clean.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) {
        return isPrivateOrReservedIpv4(mapped);
      }
      return true;
    }
    return false;
  }
  return true;
}

async function validateAndCheckWebhookUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) {
    throw new Error('URL ของ Webhook ต้องมีความยาวไม่เกิน 1,024 ตัวอักษร');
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

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('ไม่อนุญาตให้ใช้ IP ภายในหรือ IP ต้องห้ามสำหรับ Webhook');
    }
    return parsed;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error('ไม่สามารถตรวจสอบ DNS ของโดเมน Webhook URL ได้');
  }
  if (!resolved || resolved.length === 0) {
    throw new Error('ไม่พบที่อยู่ปลายทางของโดเมน Webhook URL');
  }
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error('โดเมนของ Webhook ชี้ไปยัง IP เครือข่ายภายในที่ไม่อนุญาต');
    }
  }
  return parsed;
}

function detectPlatform(parsedUrl: URL): string {
  const host = parsedUrl.hostname.toLowerCase();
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
  if (host === 'hooks.slack.com') return 'slack';
  if (host === 'chat.googleapis.com') return 'google_chat';
  return 'custom';
}

function extractWebhookBodyError(respText: string, platform: string): string | null {
  const trimmed = respText.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      code?: unknown;
      msg?: unknown;
      StatusCode?: unknown;
      StatusMessage?: unknown;
    };
    if (typeof parsed.code === 'number' && parsed.code !== 0) {
      const msg = typeof parsed.msg === 'string' && parsed.msg ? parsed.msg : 'ส่งข้อความไม่สำเร็จ';
      return `${platform === 'lark' ? 'Lark' : 'Webhook'} Error (${parsed.code}): ${msg.slice(0, 140)}`;
    }
    if (typeof parsed.StatusCode === 'number' && parsed.StatusCode !== 0) {
      const msg =
        typeof parsed.StatusMessage === 'string' && parsed.StatusMessage
          ? parsed.StatusMessage
          : 'ส่งข้อความไม่สำเร็จ';
      return `${platform === 'lark' ? 'Lark' : 'Webhook'} Error (${parsed.StatusCode}): ${msg.slice(0, 140)}`;
    }
  } catch {
    // ignore non-JSON body
  }
  return null;
}

async function verifyFirebaseUser(
  authHeader: string | undefined,
  cfg: FirebaseRelayConfig
): Promise<{ uid: string; role: string; idToken: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ') || !cfg.apiKey || !cfg.projectId || !cfg.firestoreDatabaseId) {
    return null;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length > 8192) return null;

  const lookupResp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
      signal: AbortSignal.timeout(5000),
    }
  );
  if (!lookupResp.ok) return null;

  const lookupJson = (await lookupResp.json()) as {
    users?: Array<{ localId?: string }>;
  };
  const uid = lookupJson.users?.[0]?.localId;
  if (typeof uid !== 'string' || !VALID_ID_RE.test(uid)) return null;

  const userUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    cfg.projectId
  )}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/users/${encodeURIComponent(uid)}`;
  const userResp = await fetch(userUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!userResp.ok) return null;

  const userDoc = (await userResp.json()) as {
    fields?: Record<string, { stringValue?: string; booleanValue?: boolean }>;
  };
  const fields = userDoc.fields;
  if (!fields || fields.is_active?.booleanValue !== true) return null;

  return {
    uid,
    role: String(fields.role?.stringValue ?? 'agent'),
    idToken,
  };
}

async function fetchWebhookDocFromFirestore(
  cfg: FirebaseRelayConfig,
  idToken: string,
  collectionName: 'team_webhooks' | 'announcement_webhook',
  docId: string
): Promise<{ webhookUrl: string; enabled: boolean } | null> {
  const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    cfg.projectId
  )}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents/${collectionName}/${encodeURIComponent(
    docId
  )}`;
  const resp = await fetch(docUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) return null;

  const docJson = (await resp.json()) as {
    fields?: Record<string, { stringValue?: string; booleanValue?: boolean }>;
  };
  const fields = docJson.fields;
  if (!fields) return null;

  const webhookUrl = String(fields.webhook_url?.stringValue ?? '').trim();
  if (!webhookUrl) return null;

  return {
    webhookUrl,
    enabled: fields.enabled?.booleanValue !== false,
  };
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    return;
  }

  const cfg = loadFirebaseRelayConfig();
  let staff: { uid: string; role: string; idToken: string } | null = null;
  try {
    staff = await verifyFirebaseUser(req.headers.authorization, cfg);
  } catch {
    staff = null;
  }

  if (!staff) {
    sendJson(res, 401, { ok: false, error: 'กรุณาเข้าสู่ระบบใหม่ก่อนส่ง Webhook' });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : 'ข้อมูลคำขอไม่ถูกต้อง',
    });
    return;
  }

  const kind = body.kind === 'announcement' ? 'announcement' : body.kind === 'team' ? 'team' : null;
  if (!kind) {
    sendJson(res, 400, { ok: false, error: 'ประเภท Webhook ไม่ถูกต้อง' });
    return;
  }

  if (kind === 'announcement' && staff.role !== 'admin' && staff.role !== 'tl') {
    sendJson(res, 403, { ok: false, error: 'เฉพาะ Admin หรือ TL เท่านั้นที่ส่งประกาศเข้ากลุ่มได้' });
    return;
  }

  const rawTargetId = kind === 'announcement' ? 'default' : String(body.teamId ?? '').trim();
  if (!VALID_ID_RE.test(rawTargetId)) {
    sendJson(res, 400, { ok: false, error: 'รหัสทีมไม่ถูกต้อง' });
    return;
  }

  const isTest = body.isTest === true;
  if (isTest && kind === 'team' && staff.role !== 'admin') {
    sendJson(res, 403, { ok: false, error: 'เฉพาะ Admin เท่านั้นที่ทดสอบ Webhook ทีมได้' });
    return;
  }

  const bodyPayload = body.bodyPayload;
  if (!bodyPayload || typeof bodyPayload !== 'object' || Array.isArray(bodyPayload)) {
    sendJson(res, 400, { ok: false, error: 'ข้อมูลข้อความ Webhook ไม่ถูกต้อง' });
    return;
  }

  const targetDoc = await fetchWebhookDocFromFirestore(
    cfg,
    staff.idToken,
    kind === 'announcement' ? 'announcement_webhook' : 'team_webhooks',
    rawTargetId
  );

  if (!targetDoc) {
    sendJson(res, 404, { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook สำหรับปลายทางนี้' });
    return;
  }
  if (!isTest && !targetDoc.enabled) {
    sendJson(res, 200, { ok: true, sent: false, skipped: true });
    return;
  }

  try {
    const parsedUrl = await validateAndCheckWebhookUrl(targetDoc.webhookUrl);
    const platform = detectPlatform(parsedUrl);
    const upstreamResp = await fetch(parsedUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CRMDesk-VercelRelay/1.0',
      },
      body: JSON.stringify(bodyPayload),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const respText = await upstreamResp.text().catch(() => '');
    if (!upstreamResp.ok) {
      const bodyErr = extractWebhookBodyError(respText, platform);
      sendJson(res, 502, {
        ok: false,
        error: bodyErr
          ? `HTTP ${upstreamResp.status} — ${bodyErr}`
          : `HTTP ${upstreamResp.status}${respText ? `: ${respText.slice(0, 140)}` : ''}`,
      });
      return;
    }

    const apiErr = extractWebhookBodyError(respText, platform);
    if (apiErr) {
      sendJson(res, 502, { ok: false, error: apiErr });
      return;
    }

    sendJson(res, 200, { ok: true, sent: true, mode: 'relay' });
  } catch (err) {
    sendJson(res, 502, {
      ok: false,
      error: err instanceof Error ? err.message.slice(0, 300) : 'ไม่สามารถส่ง Webhook ได้',
    });
  }
}
