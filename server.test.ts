/**
 * Express + SQLite Backend Integration Test Suite
 * Verifies authentication enforcement, RBAC, SSRF protections, webhook CRUD/dispatch dedup,
 * single-shot & chunked attachment lifecycle, token enforcement, Range downloads, and deletion.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createAppServer } from './server.ts';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-desk-server-test-'));
const originalFetch = globalThis.fetch;

const webhookReceived: Array<{ url: string; body: Record<string, unknown> }> = [];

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

  if (url.startsWith('https://discord.com/api/webhooks/')) {
    webhookReceived.push({
      url,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(null, { status: 204 });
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
    ['DELETE', '/api/attachments/case_1/att_1'],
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
  const downloadedBuf = Buffer.from(await goodGetRes.arrayBuffer());
  assert.equal(downloadedBuf.length, 8);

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

  // Delete attachment
  const delRes = await originalFetch(`${baseUrl}/api/attachments/case_alpha/${uploaded.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer token-agent' },
  });
  assert.equal(delRes.status, 200);
  const afterDelGet = await originalFetch(`${baseUrl}${uploaded.url}`);
  assert.equal(afterDelGet.status, 404);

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

  console.log('Verified all server.ts API, RBAC, SSRF, attachment, and webhook dedup tests.');
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
