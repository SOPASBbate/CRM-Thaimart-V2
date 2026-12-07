/**
 * Express + SQLite Backend Integration Test Suite
 * Verifies authentication enforcement, RBAC, SSRF protections, webhook CRUD/dispatch dedup,
 * single-shot & chunked attachment lifecycle, token enforcement, Range downloads, and deletion.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import relayHandler from './api/webhook-relay.ts';
import {
  buildLarkInteractiveCardObject,
  computeLarkWebhookSign,
  createAppServer,
} from './server.ts';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-desk-server-test-'));
const originalFetch = globalThis.fetch;

const webhookReceived: Array<{ url: string; body: Record<string, unknown> }> = [];
let simulateLarkBodyError = false;

// Intercept outbound Identity Toolkit / Firestore / Webhook fetch calls cleanly without network access
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (url.startsWith('http://127.0.0.1:')) {
    return originalFetch(input, init);
  }

  if (url.includes('identitytoolkit.googleapis.com/v1/accounts:lookup')) {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { idToken?: string };
    if (parsed.idToken === 'token-admin') {
      return new Response(
        JSON.stringify({
          users: [{ localId: 'uid_admin', email: 'admin@crmdesk.local', emailVerified: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (parsed.idToken === 'token-agent') {
      return new Response(
        JSON.stringify({
          users: [{ localId: 'uid_agent', email: 'crm1@crmdesk.local', emailVerified: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (parsed.idToken === 'token-agent-2') {
      return new Response(
        JSON.stringify({
          users: [{ localId: 'uid_agent_2', email: 'crm2@crmdesk.local', emailVerified: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (parsed.idToken === 'token-tl') {
      return new Response(
        JSON.stringify({
          users: [{ localId: 'uid_tl', email: 'tl1@crmdesk.local', emailVerified: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (parsed.idToken === 'token-disabled') {
      return new Response(
        JSON.stringify({
          users: [{ localId: 'uid_disabled', email: 'old@crmdesk.local', emailVerified: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: { message: 'INVALID_ID_TOKEN' } }), { status: 400 });
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/users/uid_admin')) {
    return new Response(
      JSON.stringify({
        fields: {
          is_active: { booleanValue: true },
          role: { stringValue: 'admin' },
          team_id: { stringValue: 'line_oa' },
          display_name: { stringValue: 'Admin One' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/users/uid_agent_2')) {
    return new Response(
      JSON.stringify({
        fields: {
          is_active: { booleanValue: true },
          role: { stringValue: 'agent' },
          team_id: { stringValue: 'chat_2' },
          display_name: { stringValue: 'CRM 2' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/users/uid_agent')) {
    return new Response(
      JSON.stringify({
        fields: {
          is_active: { booleanValue: true },
          role: { stringValue: 'agent' },
          team_id: { stringValue: 'line_oa' },
          display_name: { stringValue: 'CRM 1' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/users/uid_disabled')) {
    return new Response(
      JSON.stringify({
        fields: {
          is_active: { booleanValue: false },
          role: { stringValue: 'agent' },
          team_id: { stringValue: 'line_oa' },
          display_name: { stringValue: 'Disabled Staff' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/users/uid_tl')) {
    return new Response(
      JSON.stringify({
        fields: {
          is_active: { booleanValue: true },
          role: { stringValue: 'tl' },
          team_id: { stringValue: 'line_oa' },
          display_name: { stringValue: 'Team Lead One' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/admins/uid_admin')) {
    return new Response(JSON.stringify({ fields: { uid: { stringValue: 'uid_admin' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/admins/uid_agent')) {
    return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
  }
  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/admins/uid_agent_2')) {
    return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
  }
  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/admins/uid_tl')) {
    return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/team_webhooks/line_oa')) {
    return new Response(
      JSON.stringify({
        fields: {
          webhook_url: {
            stringValue: 'https://open.larksuite.com/open-apis/bot/v2/hook/relay-team-hook-1234',
          },
          enabled: { booleanValue: true },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/team_webhooks/ssrf_team')) {
    return new Response(
      JSON.stringify({
        fields: {
          webhook_url: { stringValue: 'https://127.0.0.1/internal-hook' },
          enabled: { booleanValue: true },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.includes('firestore.googleapis.com/v1/') && url.includes('/documents/announcement_webhook/default')) {
    return new Response(
      JSON.stringify({
        fields: {
          webhook_url: {
            stringValue: 'https://open.larksuite.com/open-apis/bot/v2/hook/relay-ann-hook-5678',
          },
          enabled: { booleanValue: true },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (url.startsWith('https://discord.com/api/webhooks/')) {
    webhookReceived.push({
      url,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(null, { status: 204 });
  }

  if (
    url.startsWith('https://open.larksuite.com/open-apis/bot/v2/hook/') ||
    url.startsWith('https://open.feishu.cn/open-apis/bot/v2/hook/')
  ) {
    webhookReceived.push({
      url,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    if (simulateLarkBodyError) {
      return new Response(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ StatusCode: 0, StatusMessage: 'success', code: 0, msg: 'success' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response('Unexpected outbound fetch: ' + url, { status: 500 });
}) as typeof fetch;

const server = await createAppServer({
  dataDir: tmpRoot,
  enableVite: false,
  firebaseConfigOverride: {
    apiKey: 'test-api-key',
    projectId: 'test-project',
    firestoreDatabaseId: '(default)',
  },
});

try {
  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Health endpoint
  const healthRes = await originalFetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as { ok: boolean; backend: string };
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.backend, 'firebase');

  // 2. Unauthenticated requests MUST fail with 401 JSON
  for (const [method, endpoint] of [
    ['GET', '/api/admin/webhooks'],
    ['PUT', '/api/admin/webhooks/line_oa'],
    ['POST', '/api/webhooks/dispatch'],
    ['GET', '/api/announcements/webhook'],
    ['PUT', '/api/announcements/webhook'],
    ['DELETE', '/api/announcements/webhook'],
    ['POST', '/api/announcements/webhook/test'],
    ['POST', '/api/announcements/webhook/dispatch'],
    ['POST', '/api/attachments/init'],
    ['POST', '/api/attachments'],
    ['POST', '/api/attachments/'],
    ['DELETE', '/api/attachments/case_1/att_1'],
    ['POST', '/api/faq/ai-assist'],
  ] as const) {
    const r = await originalFetch(`${baseUrl}${endpoint}`, { method });
    assert.equal(r.status, 401, `${method} ${endpoint} must reject unauthenticated calls with 401`);
  }

  // Raw employee CSV asset must never be exposed directly without auth
  const rawCsvAttempt = await originalFetch(
    `${baseUrl}/assets/aistudio/_________CRM_LTP_2568_-_2569_d4ba421b`
  );
  assert.equal(rawCsvAttempt.status, 404);

  // 3. Disabled staff MUST be blocked (403)
  const disabledUpload = await originalFetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-disabled',
      'x-case-id': 'case_1',
      'x-file-name': 'test.txt',
      'Content-Type': 'text/plain',
    },
    body: 'hello',
  });
  assert.equal(disabledUpload.status, 403);

  // 4. Non-admin active staff (crm1@crmdesk.local) can upload & delete attachments, but CANNOT manage admin webhooks (403)
  const agentAdminRes = await originalFetch(`${baseUrl}/api/admin/webhooks`, {
    headers: { Authorization: 'Bearer token-agent' },
  });
  assert.equal(agentAdminRes.status, 403);

  // Single-shot upload by @crmdesk.local active agent
  const uploadRes = await originalFetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'x-case-id': 'case_alpha',
      'x-file-name': encodeURIComponent('หลักฐานหน้าจอ.png'),
      'Content-Type': 'image/png',
    },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = (await uploadRes.json()) as {
    id: string;
    name: string;
    kind: string;
    size_bytes: number;
    url: string;
  };
  assert.equal(uploaded.name, 'หลักฐานหน้าจอ.png');
  assert.equal(uploaded.kind, 'image');
  assert.equal(uploaded.size_bytes, 8);

  // Token protection on GET
  const badTokenRes = await originalFetch(
    `${baseUrl}/api/attachments/case_alpha/${uploaded.id}?token=wrong`
  );
  assert.equal(badTokenRes.status, 403);

  const goodGetRes = await originalFetch(`${baseUrl}${uploaded.url}`);
  assert.equal(goodGetRes.status, 200);
  assert.equal(goodGetRes.headers.get('content-type'), 'image/png');
  assert.match(String(goodGetRes.headers.get('content-disposition') ?? ''), /^inline;/);
  assert.equal(goodGetRes.headers.get('cache-control'), 'private, max-age=3600');
  const downloadedBuf = Buffer.from(await goodGetRes.arrayBuffer());
  assert.equal(downloadedBuf.length, 8);

  // Magic-byte PNG sniffing when filename has no extension and Content-Type is octet-stream
  const sniffedPngRes = await originalFetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'x-case-id': 'case_alpha',
      'x-file-name': 'clipboard-blob',
      'Content-Type': 'application/octet-stream',
    },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  });
  assert.equal(sniffedPngRes.status, 201);
  const sniffedJson = (await sniffedPngRes.json()) as {
    id: string;
    kind: string;
    mime_type: string;
    url: string;
  };
  assert.equal(sniffedJson.kind, 'image');
  assert.equal(sniffedJson.mime_type, 'image/png');
  const sniffedGetRes = await originalFetch(`${baseUrl}${sniffedJson.url}`);
  assert.equal(sniffedGetRes.status, 200);
  assert.equal(sniffedGetRes.headers.get('content-type'), 'image/png');
  assert.match(String(sniffedGetRes.headers.get('content-disposition') ?? ''), /^inline;/);
  await originalFetch(`${baseUrl}/api/attachments/case_alpha/${sniffedJson.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer token-agent' },
  });

  // Legacy image/x-png alias normalization
  const legacyMimeRes = await originalFetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'x-case-id': 'case_alpha',
      'x-file-name': 'image.png',
      'Content-Type': 'image/x-png',
    },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  assert.equal(legacyMimeRes.status, 201);
  const legacyJson = (await legacyMimeRes.json()) as {
    id: string;
    kind: string;
    mime_type: string;
    url: string;
  };
  assert.equal(legacyJson.kind, 'image');
  assert.equal(legacyJson.mime_type, 'image/png');
  await originalFetch(`${baseUrl}/api/attachments/case_alpha/${legacyJson.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer token-agent' },
  });

  // Chunked upload lifecycle
  const chunkPayload = Buffer.from('chunk-part-A-chunk-part-B', 'utf8');
  const initRes = await originalFetch(`${baseUrl}/api/attachments/init`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      caseId: 'case_alpha',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      totalSize: chunkPayload.length,
      totalChunks: 2,
    }),
  });
  assert.equal(initRes.status, 201);
  const { uploadId } = (await initRes.json()) as { uploadId: string };

  const c0 = await originalFetch(`${baseUrl}/api/attachments/chunk`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'x-upload-id': uploadId,
      'x-chunk-index': '0',
    },
    body: chunkPayload.subarray(0, 12),
  });
  assert.equal(c0.status, 200);

  const c1 = await originalFetch(`${baseUrl}/api/attachments/chunk`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'x-upload-id': uploadId,
      'x-chunk-index': '1',
    },
    body: chunkPayload.subarray(12),
  });
  assert.equal(c1.status, 200);

  const completeRes = await originalFetch(`${baseUrl}/api/attachments/complete`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-agent',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ uploadId }),
  });
  assert.equal(completeRes.status, 201);
  const chunkedAtt = (await completeRes.json()) as { id: string; url: string; kind: string };
  assert.equal(chunkedAtt.kind, 'file');

  const chunkedDownload = await originalFetch(`${baseUrl}${chunkedAtt.url}`);
  assert.equal(chunkedDownload.status, 200);
  assert.equal(await chunkedDownload.text(), 'chunk-part-A-chunk-part-B');

  // Other agent MUST NOT be able to delete another agent's attachment (403)
  const otherAgentDelRes = await originalFetch(
    `${baseUrl}/api/attachments/case_alpha/${uploaded.id}`,
    {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-agent-2' },
    }
  );
  assert.equal(otherAgentDelRes.status, 403);

  // Owner agent can delete their own attachment
  const delRes = await originalFetch(`${baseUrl}/api/attachments/case_alpha/${uploaded.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer token-agent' },
  });
  assert.equal(delRes.status, 200);
  const afterDelGet = await originalFetch(`${baseUrl}${uploaded.url}`);
  assert.equal(afterDelGet.status, 404);

  // Admin can delete any agent's attachment
  const adminDelChunkedRes = await originalFetch(
    `${baseUrl}/api/attachments/case_alpha/${chunkedAtt.id}`,
    {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-admin' },
    }
  );
  assert.equal(adminDelChunkedRes.status, 200);

  // 5. Webhook SSRF protections & Admin config + Dispatch dedup
  const ssrfHttp = await originalFetch(`${baseUrl}/api/admin/webhooks/line_oa`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhook_url: 'http://discord.com/api/webhooks/1/2', enabled: true, events: ['mention'] }),
  });
  assert.equal(ssrfHttp.status, 400);

  const ssrfLocal = await originalFetch(`${baseUrl}/api/admin/webhooks/line_oa`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhook_url: 'https://127.0.0.1/hook', enabled: true, events: ['mention'] }),
  });
  assert.equal(ssrfLocal.status, 400);

  const saveWebhook = await originalFetch(`${baseUrl}/api/admin/webhooks/line_oa`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      webhook_url: 'https://discord.com/api/webhooks/123456/secretToken9876',
      enabled: true,
      events: ['escalation', 'mention', 'sla_due', 'sla_overdue'],
    }),
  });
  assert.equal(saveWebhook.status, 200);
  const savedJson = (await saveWebhook.json()) as {
    webhook: { has_webhook: boolean; masked_url: string };
  };
  assert.equal(savedJson.webhook.has_webhook, true);
  assert.doesNotMatch(savedJson.webhook.masked_url, /secretToken9876/);

  // Dispatch webhook as active agent + verify server-side dedup
  const dispatch1 = await originalFetch(`${baseUrl}/api/webhooks/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'mention',
      teamIds: ['line_oa'],
      caseId: 'case_alpha',
      caseNo: 'CASE-888',
      caseUrl: 'https://crm.example.com/888',
      issueSummary: 'ลูกค้าติดตามพัสดุ',
      slaDueAt: '2026-11-29',
      actorName: 'CRM 1',
      notePreview: '@Line OA ตรวจสอบเคสนี้',
      dedupKey: 'mention:note_123',
    }),
  });
  assert.equal(dispatch1.status, 200);
  assert.deepEqual(await dispatch1.json(), { ok: true, sent: 1 });

  const dispatch2 = await originalFetch(`${baseUrl}/api/webhooks/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'mention',
      teamIds: ['line_oa'],
      caseId: 'case_alpha',
      caseNo: 'CASE-888',
      dedupKey: 'mention:note_123',
    }),
  });
  assert.equal(dispatch2.status, 200);
  assert.deepEqual(await dispatch2.json(), { ok: true, sent: 0 });
  assert.equal(webhookReceived.length, 1);

  // 6. Lark / Feishu Custom Bot v2 Interactive Card, HMAC-SHA256 Signature, HTTP-200 error inspection & extra events
  const larkSecret = 'lark-signing-secret-xyz-123';
  const saveLarkWebhook = await originalFetch(`${baseUrl}/api/admin/webhooks/chat_2`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      webhook_url: 'https://open.larksuite.com/open-apis/bot/v2/hook/lark-hook-secret-9999',
      signing_secret: larkSecret,
      enabled: true,
      events: [
        'escalation',
        'mention',
        'sla_due',
        'sla_overdue',
        'case_created',
        'escalation_outcome',
        'note_added',
        'case_status_changed',
      ],
    }),
  });
  assert.equal(saveLarkWebhook.status, 200);
  const savedLarkJson = (await saveLarkWebhook.json()) as {
    webhook: {
      team_id: string;
      has_webhook: boolean;
      masked_url: string;
      platform: string;
      has_secret: boolean;
      signing_secret?: unknown;
    };
  };
  assert.equal(savedLarkJson.webhook.platform, 'lark');
  assert.equal(savedLarkJson.webhook.has_secret, true);
  assert.equal(savedLarkJson.webhook.signing_secret, undefined);
  assert.doesNotMatch(JSON.stringify(savedLarkJson), new RegExp(larkSecret));

  // Updating events without re-sending secret MUST preserve existing signing_secret
  const updateLarkEvents = await originalFetch(`${baseUrl}/api/admin/webhooks/chat_2`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      events: ['escalation', 'case_created', 'case_status_changed'],
    }),
  });
  assert.equal(updateLarkEvents.status, 200);
  const updatedLarkJson = (await updateLarkEvents.json()) as {
    webhook: { has_secret: boolean; platform: string };
  };
  assert.equal(updatedLarkJson.webhook.has_secret, true);
  assert.equal(updatedLarkJson.webhook.platform, 'lark');

  const dispatchLarkCreated = await originalFetch(`${baseUrl}/api/webhooks/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent-2', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'case_created',
      teamIds: ['chat_2'],
      caseId: 'case_lark_1',
      caseNo: 'CASE-LARK-001',
      caseUrl: 'https://crm.example.com/cases/CASE-LARK-001',
      issueSummary: 'ร้านค้าติดต่อเรื่องออเดอร์ตกหล่น',
      slaDueAt: '2026-12-06',
      actorName: 'CRM 2',
      notePreview: 'รายละเอียดเคสใหม่เข้าทีม',
      dedupKey: 'case_created:case_lark_1',
    }),
  });
  assert.equal(dispatchLarkCreated.status, 200);
  assert.deepEqual(await dispatchLarkCreated.json(), { ok: true, sent: 1 });
  assert.equal(webhookReceived.length, 2);

  const larkDelivery = webhookReceived[1];
  assert.match(larkDelivery.url, /^https:\/\/open\.larksuite\.com\//);
  assert.equal(larkDelivery.body.msg_type, 'interactive');
  assert.equal(typeof larkDelivery.body.timestamp, 'string');
  assert.equal(typeof larkDelivery.body.sign, 'string');
  const expectedSig = computeLarkWebhookSign(larkSecret, String(larkDelivery.body.timestamp));
  const independentHmac = crypto
    .createHmac('sha256', `${String(larkDelivery.body.timestamp)}\n${larkSecret}`)
    .digest('base64');
  assert.equal(larkDelivery.body.sign, expectedSig.sign);
  assert.equal(larkDelivery.body.sign, independentHmac);

  const larkCard = larkDelivery.body.card as {
    header?: { template?: string; title?: { content?: string } };
    elements?: Array<{ tag?: string }>;
  };
  assert.equal(larkCard.header?.template, 'turquoise');
  assert.match(String(larkCard.header?.title?.content ?? ''), /CASE-LARK-001/);
  assert.ok(larkCard.elements?.some((el) => el.tag === 'action'));

  // Simulate Lark HTTP-200 silent API error (e.g. Key Words Not Found / sign mismatch)
  simulateLarkBodyError = true;
  try {
    const testErrRes = await originalFetch(`${baseUrl}/api/admin/webhooks/chat_2/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamName: 'Chat Team 2' }),
    });
    assert.equal(testErrRes.status, 500);
    const testErrJson = (await testErrRes.json()) as {
      ok: boolean;
      error?: string;
      webhook?: { last_status?: string; last_error?: string };
    };
    assert.equal(testErrJson.ok, false);
    assert.match(String(testErrJson.error ?? ''), /19024/);
    assert.equal(testErrJson.webhook?.last_status, 'error');
    assert.match(String(testErrJson.webhook?.last_error ?? ''), /Key Words Not Found/);
  } finally {
    simulateLarkBodyError = false;
  }

  // Clear secret removes signing_secret cleanly and enables SLA alert events for Lark SLA test
  const clearSecretRes = await originalFetch(`${baseUrl}/api/admin/webhooks/chat_2`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clear_secret: true,
      enabled: true,
      events: ['sla_due', 'sla_overdue', 'case_status_changed'],
    }),
  });
  assert.equal(clearSecretRes.status, 200);
  const clearedJson = (await clearSecretRes.json()) as { webhook: { has_secret: boolean } };
  assert.equal(clearedJson.webhook.has_secret, false);

  // Dispatch timed SLA due & SLA overdue alerts to Lark webhook
  const beforeSlaLarkCount = webhookReceived.length;
  const timedSlaLabel = '06 ธ.ค. 69 · 14:30 น.';
  const slaDueDispatch = await originalFetch(`${baseUrl}/api/webhooks/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent-2', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'sla_due',
      teamIds: ['chat_2'],
      caseId: 'case_lark_1',
      caseNo: 'CASE-LARK-001',
      caseUrl: 'https://crm.example.com/cases/CASE-LARK-001',
      issueSummary: 'ร้านค้าติดต่อเรื่องออเดอร์ตกหล่น',
      slaDueAt: timedSlaLabel,
      actorName: 'CRM 2',
      dedupKey: 'sla:case_lark_1:2026-12-06T14:30:2026-12-06:due_today',
    }),
  });
  assert.equal(slaDueDispatch.status, 200);
  assert.deepEqual(await slaDueDispatch.json(), { ok: true, sent: 1 });
  assert.equal(webhookReceived.length, beforeSlaLarkCount + 1);
  const slaDueCard = webhookReceived[webhookReceived.length - 1].body.card as {
    header?: { template?: string; title?: { content?: string } };
    elements?: Array<{ tag?: string; text?: { content?: string }; fields?: Array<{ text?: { content?: string } }> }>;
  };
  assert.equal(slaDueCard.header?.template, 'orange');
  assert.match(String(slaDueCard.header?.title?.content ?? ''), /เคสถึงกำหนด SLA/);
  assert.ok(JSON.stringify(slaDueCard).includes(timedSlaLabel));

  const slaOverdueDispatch = await originalFetch(`${baseUrl}/api/webhooks/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-agent-2', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'sla_overdue',
      teamIds: ['chat_2'],
      caseId: 'case_lark_1',
      caseNo: 'CASE-LARK-001',
      caseUrl: 'https://crm.example.com/cases/CASE-LARK-001',
      issueSummary: 'ร้านค้าติดต่อเรื่องออเดอร์ตกหล่น',
      slaDueAt: timedSlaLabel,
      actorName: 'CRM 2',
      dedupKey: 'sla:case_lark_1:2026-12-06T14:30:2026-12-07:overdue',
    }),
  });
  assert.equal(slaOverdueDispatch.status, 200);
  assert.deepEqual(await slaOverdueDispatch.json(), { ok: true, sent: 1 });
  const slaOverdueCard = webhookReceived[webhookReceived.length - 1].body.card as typeof slaDueCard;
  assert.equal(slaOverdueCard.header?.template, 'red');
  assert.ok(JSON.stringify(slaOverdueCard).includes(timedSlaLabel));

  // 8. FAQ AI endpoint validates inputs and returns explicit 500 JSON (never 502/503/504 intercepted by proxy) when GEMINI_API_KEY is unset
  const origKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    // Wrong HTTP method on known /api routes MUST return explicit JSON 405 with Allow header
    const wrongMethodRes = await originalFetch(`${baseUrl}/api/faq/ai-assist`, {
      method: 'GET',
    });
    assert.equal(wrongMethodRes.status, 405);
    assert.equal(wrongMethodRes.headers.get('allow'), 'POST');
    const wrongMethodBody = (await wrongMethodRes.json()) as { error?: string };
    assert.match(String(wrongMethodBody.error ?? ''), /405|ไม่ได้รับอนุญาต/);

    // Malformed JSON body MUST return structured 400 JSON
    const malformedJsonRes = await originalFetch(`${baseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: '{"badJson": ',
    });
    assert.equal(malformedJsonRes.status, 400);
    const malformedJsonBody = (await malformedJsonRes.json()) as { error?: string };
    assert.match(String(malformedJsonBody.error ?? ''), /JSON/);

    const unknownApiRes = await originalFetch(`${baseUrl}/api/non-existent-route`, {
      method: 'POST',
    });
    assert.equal(unknownApiRes.status, 404);
    const unknownApiBody = (await unknownApiRes.json()) as { error?: string };
    assert.ok(unknownApiBody.error);

    const badFaqRes = await originalFetch(`${baseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'search_and_answer', customerQuery: '', faqs: [] }),
    });
    assert.equal(badFaqRes.status, 400);

    const noKeyRes = await originalFetch(`${baseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'ขอคืนเงินกี่วัน',
        tone: 'official_chat',
        variationSeed: 1,
        faqs: [
          {
            id: 'faq_1',
            title: 'การคืนเงิน',
            category: 'การชำระเงิน',
            tags: ['คืนเงิน'],
            master_answer: 'คืนเงินภายใน 3-5 วันทำการ',
            key_facts: '3-5 วันทำการ',
          },
        ],
      }),
    });
    assert.equal(noKeyRes.status, 500);
    const noKeyBody = (await noKeyRes.json()) as { error?: string };
    assert.match(String(noKeyBody.error ?? ''), /GEMINI_API_KEY/);
  } finally {
    if (origKey !== undefined) {
      process.env.GEMINI_API_KEY = origKey;
    }
  }

  // 9. FAQ AI endpoint works cleanly with injected generator, official channels, unverified flags, empty KB, 429 & 503 mapping
  let capturedInput: Record<string, unknown> | null = null;
  let shouldSimulate503 = false;
  let shouldSimulate429 = false;
  let shouldSimulateOutsideFaq = false;
  const faqMockServer = await createAppServer({
    dataDir: fs.mkdtempSync(path.join(tmpRoot, 'faq-mock-')),
    enableVite: false,
    firebaseConfigOverride: {
      apiKey: 'test-api-key',
      projectId: 'test-project',
      firestoreDatabaseId: '(default)',
    },
    faqAiGenerator: async (input) => {
      if (shouldSimulate503) {
        const err = new Error('This model is currently experiencing high demand. status UNAVAILABLE');
        (err as { status?: number }).status = 503;
        throw err;
      }
      if (shouldSimulate429) {
        const err = new Error(
          'Quota exceeded GenerateRequestsPerDayPerProjectPerModel-FreeTier retryDelay: "3660s" RESOURCE_EXHAUSTED'
        );
        (err as { status?: number }).status = 429;
        throw err;
      }
      capturedInput = input as unknown as Record<string, unknown>;
      if (shouldSimulateOutsideFaq) {
        return {
          matchedFaqIds: [],
          replyText:
            'สวัสดีครับ ทางบริษัทขออนุญาตแจ้งเบื้องต้นเกี่ยวกับบริการรับเปลี่ยนแบตเตอรี่ รบกวนคุณลูกค้าติดต่อแอดมินทางแชทออฟฟิเชียลเพื่อตรวจสอบเงื่อนไขเพิ่มเติมนะครับ',
          preservedFacts: [],
          missingInfoNote: 'ไม่มีข้อมูลค่าบริการเปลี่ยนแบตเตอรี่ในคลัง FAQ กรุณาตรวจสอบกับฝ่ายเทคนิคก่อนส่ง',
          hasUnverifiedInfo: true,
          unverifiedTopics: ['เงื่อนไขและค่าบริการเปลี่ยนแบตเตอรี่'],
        };
      }
      return {
        matchedFaqIds: ['faq_refund'],
        replyText: 'สวัสดีครับ กรณีคืนเงินจะใช้เวลา 3-5 วันทำการครับ',
        preservedFacts: ['3-5 วันทำการ'],
        missingInfoNote: '',
        hasUnverifiedInfo: false,
        unverifiedTopics: [],
      };
    },
  });
  try {
    await new Promise<void>((resolve) => {
      faqMockServer.httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const mockAddr = faqMockServer.httpServer.address() as AddressInfo;
    const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}`;
    const okFaqRes = await originalFetch(`${mockBaseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'ยกเลิกแล้วได้เงินคืนกี่วัน',
        tone: 'official_comment',
        variationSeed: 3,
        faqs: [
          {
            id: 'faq_refund',
            title: 'การคืนเงิน',
            category: 'การชำระเงิน',
            tags: ['คืนเงิน'],
            master_answer: 'คืนเงินภายใน 3-5 วันทำการ',
            key_facts: '3-5 วันทำการ',
          },
        ],
      }),
    });
    assert.equal(okFaqRes.status, 200);
    const okJson = (await okFaqRes.json()) as {
      matchedFaqIds: string[];
      replyText: string;
      preservedFacts: string[];
      hasUnverifiedInfo: boolean;
      unverifiedTopics: string[];
    };
    assert.deepEqual(okJson.matchedFaqIds, ['faq_refund']);
    assert.match(okJson.replyText, /3-5 วันทำการ/);
    assert.doesNotMatch(okJson.replyText, /ครับ/);
    assert.equal(okJson.hasUnverifiedInfo, false);
    assert.deepEqual(okJson.unverifiedTopics, []);
    assert.equal((capturedInput as { tone?: string } | null)?.tone, 'official_comment');
    assert.equal((capturedInput as { variationSeed?: number } | null)?.variationSeed, 3);

    shouldSimulateOutsideFaq = true;
    // Empty FAQ knowledge base MUST still work in search_and_answer mode and set unverified flag + clean Thai particles
    const emptyKbRes = await originalFetch(`${mockBaseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'เปลี่ยนแบตเตอรี่นอกประกันคิดเงินเท่าไร',
        tone: 'official_comment',
        variationSeed: 1,
        faqs: [],
      }),
    });
    assert.equal(emptyKbRes.status, 200);
    const emptyKbJson = (await emptyKbRes.json()) as {
      matchedFaqIds: string[];
      hasUnverifiedInfo: boolean;
      replyText: string;
    };
    assert.deepEqual(emptyKbJson.matchedFaqIds, []);
    assert.equal(emptyKbJson.hasUnverifiedInfo, true);
    assert.doesNotMatch(emptyKbJson.replyText, /ครับ/);

    const outsideFaqRes = await originalFetch(`${mockBaseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'เปลี่ยนแบตเตอรี่นอกประกันคิดเงินเท่าไร',
        tone: 'official_comment',
        variationSeed: 1,
        faqs: [
          {
            id: 'faq_refund',
            title: 'การคืนเงิน',
            category: 'การชำระเงิน',
            tags: ['คืนเงิน'],
            master_answer: 'คืนเงินภายใน 3-5 วันทำการ',
            key_facts: '3-5 วันทำการ',
          },
        ],
      }),
    });
    assert.equal(outsideFaqRes.status, 200);
    const outsideJson = (await outsideFaqRes.json()) as {
      matchedFaqIds: string[];
      hasUnverifiedInfo: boolean;
      unverifiedTopics: string[];
      missingInfoNote: string;
    };
    assert.deepEqual(outsideJson.matchedFaqIds, []);
    assert.equal(outsideJson.hasUnverifiedInfo, true);
    assert.equal(outsideJson.unverifiedTopics.length, 1);
    assert.match(outsideJson.missingInfoNote, /FAQ/);
    shouldSimulateOutsideFaq = false;

    shouldSimulate429 = true;
    const rateLimitRes = await originalFetch(`${mockBaseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'ยกเลิกแล้วได้เงินคืนกี่วัน',
        tone: 'official_chat',
        variationSeed: 1,
        faqs: [],
      }),
    });
    assert.equal(rateLimitRes.status, 429);
    const rateLimitBody = (await rateLimitRes.json()) as { error?: string };
    assert.match(String(rateLimitBody.error ?? ''), /โควตา.*1 ชม\. 1 นาที/);
    shouldSimulate429 = false;

    shouldSimulate503 = true;
    const busyRes = await originalFetch(`${mockBaseUrl}/api/faq/ai-assist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-agent',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'search_and_answer',
        customerQuery: 'ยกเลิกแล้วได้เงินคืนกี่วัน',
        tone: 'official_chat',
        variationSeed: 1,
        faqs: [
          {
            id: 'faq_refund',
            title: 'การคืนเงิน',
            category: 'การชำระเงิน',
            tags: ['คืนเงิน'],
            master_answer: 'คืนเงินภายใน 3-5 วันทำการ',
            key_facts: '3-5 วันทำการ',
          },
        ],
      }),
    });
    assert.equal(busyRes.status, 500);
    const busyBody = (await busyRes.json()) as { error?: string };
    assert.match(String(busyBody.error ?? ''), /หนาแน่นชั่วคราว/);
  } finally {
    await faqMockServer.close();
  }

  // 10. Dedicated Team Announcement Lark Webhook (separate group, TL/Admin RBAC, SSRF, Interactive Card, isolation)
  for (const [method, endpoint] of [
    ['GET', '/api/announcements/webhook'],
    ['PUT', '/api/announcements/webhook'],
    ['DELETE', '/api/announcements/webhook'],
    ['POST', '/api/announcements/webhook/test'],
    ['POST', '/api/announcements/webhook/dispatch'],
  ] as const) {
    const agentDenied = await originalFetch(`${baseUrl}${endpoint}`, {
      method,
      headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
      body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify({}),
    });
    assert.equal(agentDenied.status, 403, `Agent must be denied ${method} ${endpoint}`);
  }

  // SSRF blocked for announcement webhook
  const annSsrf = await originalFetch(`${baseUrl}/api/announcements/webhook`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel_name: 'กลุ่มประกาศทีม',
      webhook_url: 'https://127.0.0.1/hook',
      enabled: true,
    }),
  });
  assert.equal(annSsrf.status, 400);

  // Dispatch before configured returns skippedReason=not_configured
  const annUnconfiguredDispatch = await originalFetch(`${baseUrl}/api/announcements/webhook/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Test', message: 'Body' }),
  });
  assert.equal(annUnconfiguredDispatch.status, 200);
  assert.deepEqual(await annUnconfiguredDispatch.json(), {
    ok: true,
    sent: false,
    skippedReason: 'not_configured',
  });

  // TL configures separate Lark group for announcements
  const annSecret = 'ann-lark-secret-999';
  const saveAnnRes = await originalFetch(`${baseUrl}/api/announcements/webhook`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel_name: 'ห้องประกาศ Team Operation',
      webhook_url: 'https://open.larksuite.com/open-apis/bot/v2/hook/ann-hook-secret-8888',
      signing_secret: annSecret,
      enabled: true,
    }),
  });
  assert.equal(saveAnnRes.status, 200);
  const saveAnnJson = (await saveAnnRes.json()) as {
    webhook: {
      has_webhook: boolean;
      channel_name: string;
      masked_url: string;
      platform: string;
      has_secret: boolean;
      signing_secret?: unknown;
    };
  };
  assert.equal(saveAnnJson.webhook.has_webhook, true);
  assert.equal(saveAnnJson.webhook.channel_name, 'ห้องประกาศ Team Operation');
  assert.equal(saveAnnJson.webhook.platform, 'lark');
  assert.equal(saveAnnJson.webhook.has_secret, true);
  assert.equal(saveAnnJson.webhook.signing_secret, undefined);
  assert.doesNotMatch(JSON.stringify(saveAnnJson), /ann-hook-secret-8888/);
  assert.doesNotMatch(JSON.stringify(saveAnnJson), new RegExp(annSecret));

  // Must remain strictly isolated from team_webhooks (/api/admin/webhooks)
  const adminWebhooksCheck = await originalFetch(`${baseUrl}/api/admin/webhooks`, {
    headers: { Authorization: 'Bearer token-admin' },
  });
  assert.equal(adminWebhooksCheck.status, 200);
  const adminWebhooksBody = JSON.stringify(await adminWebhooksCheck.json());
  assert.doesNotMatch(adminWebhooksBody, /ann-hook-secret-8888|ห้องประกาศ Team Operation/);

  // TL dispatches an urgent announcement to the separate Lark group
  const annBeforeCount = webhookReceived.length;
  const annDispatchRes = await originalFetch(`${baseUrl}/api/announcements/webhook/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      announcementId: 'ann_otp_01',
      title: 'ระบบ OTP ขัดข้องชั่วคราว',
      message: 'ทีม Tech กำลังแก้ไข — แจ้งร้านค้าและปิดเคสเพื่อลดเคสซ้ำ',
      severity: 'critical',
      scopeTeamName: 'ทุกทีม (Global)',
      referenceCaseNo: '99123',
      referenceCaseUrl: 'https://cdp-thaimart.7ideasbpi.biz/cases/99123',
      actionGuide: 'ขออภัยในความไม่สะดวก ขณะนี้ระบบ OTP กำลังแก้ไขค่ะ',
      expiresAt: '2026-12-06',
      actorName: 'Team Lead One',
    }),
  });
  assert.equal(annDispatchRes.status, 200);
  assert.deepEqual(await annDispatchRes.json(), { ok: true, sent: true });
  assert.equal(webhookReceived.length, annBeforeCount + 1);

  const annDelivery = webhookReceived[webhookReceived.length - 1];
  assert.match(annDelivery.url, /ann-hook-secret-8888/);
  assert.equal(annDelivery.body.msg_type, 'interactive');
  assert.equal(
    annDelivery.body.sign,
    computeLarkWebhookSign(annSecret, String(annDelivery.body.timestamp)).sign
  );
  const annCard = annDelivery.body.card as {
    header?: {
      template?: string;
      title?: { content?: string };
      text_tag_list?: Array<{ tag?: string; color?: string; text?: { content?: string } }>;
    };
    elements?: Array<{
      tag?: string;
      text?: { content?: string };
      actions?: Array<{ type?: string }>;
    }>;
  };
  assert.equal(annCard.header?.template, 'carmine');
  assert.equal(annCard.header?.text_tag_list?.[0]?.color, 'blue');
  assert.match(String(annCard.header?.title?.content ?? ''), /ระบบ OTP ขัดข้องชั่วคราว/);
  assert.ok(
    annCard.elements?.some(
      (el) => el.tag === 'action' && el.actions?.[0]?.type === 'danger'
    )
  );
  assert.ok(
    annCard.elements?.some(
      (el) =>
        el.tag === 'div' &&
        String(el.text?.content ?? '').includes("<font color='red'>") &&
        String(el.text?.content ?? '').includes("<font color='blue'>")
    )
  );
  assert.ok(
    annCard.elements?.some(
      (el) => el.tag === 'div' && String(el.text?.content ?? '').includes('สคริปต์แนะนำ')
    )
  );

  // Dispatch warning & info severities and ensure all 3 announcement colors are mutually distinct
  // and NEVER match any Case notification header.template color
  const annWarningRes = await originalFetch(`${baseUrl}/api/announcements/webhook/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      announcementId: 'ann_qr_02',
      title: 'ชำระเงิน QR ล่าช้ากว่าปกติ',
      message: 'ตรวจสอบสลิปก่อนเปิดเคสส่งต่อบัญชี',
      severity: 'warning',
      scopeTeamName: 'ทุกทีม (Global)',
      referenceCaseNo: '99124',
      referenceCaseUrl: 'https://cdp-thaimart.7ideasbpi.biz/cases/99124',
      actorName: 'Team Lead One',
    }),
  });
  assert.equal(annWarningRes.status, 200);
  const annWarningCard = webhookReceived[webhookReceived.length - 1].body.card as typeof annCard;
  assert.equal(annWarningCard.header?.template, 'yellow');
  assert.equal(annWarningCard.header?.text_tag_list?.[0]?.color, 'orange');
  assert.ok(
    annWarningCard.elements?.some(
      (el) => el.tag === 'action' && el.actions?.[0]?.type === 'primary'
    )
  );

  const annInfoRes = await originalFetch(`${baseUrl}/api/announcements/webhook/dispatch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      announcementId: 'ann_info_03',
      title: 'อัปเดตเวลาประชุมประจำวัน',
      message: 'ขอให้ Agent เข้าร่วมประชุมสรุปเคสเวลา 10:00 น.',
      severity: 'info',
      scopeTeamName: 'ทุกทีม (Global)',
      actorName: 'Admin User',
    }),
  });
  assert.equal(annInfoRes.status, 200);
  const annInfoCard = webhookReceived[webhookReceived.length - 1].body.card as typeof annCard;
  assert.equal(annInfoCard.header?.template, 'violet');
  assert.equal(annInfoCard.header?.text_tag_list?.[0]?.color, 'turquoise');

  const annTemplates = [
    annCard.header?.template,
    annWarningCard.header?.template,
    annInfoCard.header?.template,
  ];
  assert.equal(new Set(annTemplates).size, 3, 'Each announcement severity must have its own distinct color');

  const caseEventTypes = [
    'escalation',
    'mention',
    'sla_due',
    'sla_overdue',
    'case_created',
    'escalation_outcome',
    'note_added',
    'case_status_changed',
  ] as const;
  const caseTemplates = new Set(
    caseEventTypes.map((eventType) => {
      const card = buildLarkInteractiveCardObject({
        eventType,
        title: `Case ${eventType}`,
        message: 'Check case',
        caseId: 'c1',
        caseNo: 'CASE-1',
        caseUrl: '',
        issueSummary: '',
        slaDueAt: '',
        actorName: 'Agent',
        notePreview: '',
      }) as { header?: { template?: string } };
      return card.header?.template;
    })
  );
  for (const tpl of annTemplates) {
    assert.ok(
      !caseTemplates.has(tpl),
      `Announcement Lark color "${tpl}" must not overlap with Case alert colors`
    );
  }

  // Test endpoint works cleanly
  const annTestRes = await originalFetch(`${baseUrl}/api/announcements/webhook/test`, {
    method: 'POST',
    headers: { Authorization: 'Bearer token-admin' },
  });
  assert.equal(annTestRes.status, 200);
  const annTestJson = (await annTestRes.json()) as { ok: boolean; webhook?: { last_status?: string } };
  assert.equal(annTestJson.ok, true);
  assert.equal(annTestJson.webhook?.last_status, 'success');

  // Delete announcement webhook resets cleanly
  const annDelRes = await originalFetch(`${baseUrl}/api/announcements/webhook`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer token-tl' },
  });
  assert.equal(annDelRes.status, 200);
  const annAfterDelGet = await originalFetch(`${baseUrl}/api/announcements/webhook`, {
    headers: { Authorization: 'Bearer token-tl' },
  });
  assert.equal(annAfterDelGet.status, 200);
  const annAfterDelJson = (await annAfterDelGet.json()) as { webhook: { has_webhook: boolean } };
  assert.equal(annAfterDelJson.webhook.has_webhook, false);

  // 11. Vercel Serverless Relay (/api/webhook-relay.ts) auth, RBAC, SSRF, Lark error surfacing, and delivery
  const relayServer = http.createServer((req, res) => {
    void relayHandler(req, res);
  });
  await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
  const relayAddr = relayServer.address() as AddressInfo;
  const relayUrl = `http://127.0.0.1:${relayAddr.port}/api/webhook-relay`;
  try {
    const relayUnauth = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'team', teamId: 'line_oa', bodyPayload: { text: 'hi' } }),
    });
    assert.equal(relayUnauth.status, 401);

    const relayAgentAnnDenied = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'announcement', teamId: 'default', bodyPayload: { text: 'hi' } }),
    });
    assert.equal(relayAgentAnnDenied.status, 403);

    const relayAgentTestDenied = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'team', teamId: 'line_oa', isTest: true, bodyPayload: { text: 'hi' } }),
    });
    assert.equal(relayAgentTestDenied.status, 403);

    const relaySsrf = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'team', teamId: 'ssrf_team', isTest: true, bodyPayload: { text: 'hi' } }),
    });
    assert.equal(relaySsrf.status, 502);

    const beforeRelayCount = webhookReceived.length;
    const relayOk = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'team',
        teamId: 'line_oa',
        isTest: true,
        bodyPayload: { msg_type: 'interactive', card: { header: { title: { content: 'test' } } } },
      }),
    });
    assert.equal(relayOk.status, 200);
    const relayOkJson = (await relayOk.json()) as { ok: boolean; mode?: string };
    assert.equal(relayOkJson.ok, true);
    assert.equal(relayOkJson.mode, 'relay');
    assert.equal(webhookReceived.length, beforeRelayCount + 1);
    assert.match(webhookReceived[webhookReceived.length - 1].url, /relay-team-hook-1234/);

    // Agent can dispatch live team notification via relay
    const relayAgentLive = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-agent', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'team',
        teamId: 'line_oa',
        isTest: false,
        bodyPayload: { msg_type: 'interactive' },
      }),
    });
    assert.equal(relayAgentLive.status, 200);

    // TL can dispatch announcement via relay and Lark error code surfaces cleanly
    simulateLarkBodyError = true;
    const relayLarkErr = await originalFetch(relayUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-tl', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'announcement',
        teamId: 'default',
        isTest: false,
        bodyPayload: { msg_type: 'interactive' },
      }),
    });
    simulateLarkBodyError = false;
    assert.equal(relayLarkErr.status, 502);
    const relayLarkErrJson = (await relayLarkErr.json()) as { ok: boolean; error?: string };
    assert.equal(relayLarkErrJson.ok, false);
    assert.match(String(relayLarkErrJson.error ?? ''), /19024/);
  } finally {
    await new Promise<void>((resolve) => relayServer.close(() => resolve()));
  }

  console.log(
    'Verified all server.ts API, RBAC, SSRF, attachment, webhook dedup, announcement webhook, Vercel relay, and FAQ AI tests.'
  );
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
