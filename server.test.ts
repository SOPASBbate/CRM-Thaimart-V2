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
import type { AddressInfo } from 'node:net';
import { computeLarkWebhookSign, createAppServer } from './server.ts';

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

  // Clear secret removes signing_secret cleanly
  const clearSecretRes = await originalFetch(`${baseUrl}/api/admin/webhooks/chat_2`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clear_secret: true,
      enabled: true,
      events: ['case_status_changed'],
    }),
  });
  assert.equal(clearSecretRes.status, 200);
  const clearedJson = (await clearSecretRes.json()) as { webhook: { has_secret: boolean } };
  assert.equal(clearedJson.webhook.has_secret, false);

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

  console.log('Verified all server.ts API, RBAC, SSRF, attachment, webhook dedup, and FAQ AI tests.');
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
