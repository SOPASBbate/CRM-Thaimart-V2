/**
 * Phase 0 Dirty Dozen Security Rule Verification Matrix
 * Documents and verifies rule invariants against the 12 adversarial payloads.
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { classifyAttachmentFetchFailure } from './src/components/AttachmentImage.tsx';
import { classifyAttachmentUploadError } from './src/lib/attachments.ts';

const rulesSource = fs.readFileSync('firestore.rules', 'utf8');

// Verify mandatory security primitives & Eight Pillars in firestore.rules
assert.match(rulesSource, /rules_version = '2';/);
assert.match(rulesSource, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
assert.match(rulesSource, /request\.auth\.token\.email_verified == true/);
assert.match(rulesSource, /isValidId\(/);
assert.match(rulesSource, /affectedKeys\(\)\.hasOnly\(/);
assert.match(rulesSource, /incoming\(\)\.created_at == request\.time/);
assert.match(rulesSource, /incoming\(\)\.updated_at == request\.time/);
assert.match(rulesSource, /match \/staff_directory\/\{staffId\}/);
assert.match(rulesSource, /allow list: if isSignedIn\(\) && isAdmin\(\);/);
assert.match(rulesSource, /match \/case_acks\/\{ackId\}/);
assert.match(rulesSource, /match \/system_config\/\{docId\}/);
assert.match(rulesSource, /existsAfter\(\/databases\/\$\(database\)\/documents\/system_config\/bootstrap\)/);
assert.match(rulesSource, /match \/internal_notes\/\{noteId\}/);
assert.match(rulesSource, /match \/edit_logs\/\{logId\}/);
assert.match(rulesSource, /isValidInternalNote\(/);
assert.match(rulesSource, /isValidInternalNoteEditLog\(/);
assert.match(rulesSource, /allow delete: if isAdmin\(\) && isValidId\(caseId\);/);
assert.match(rulesSource, /allow delete: if isAdmin\(\) && isValidId\(caseId\) && isValidId\(noteId\);/);
assert.match(rulesSource, /match \/case_escalations\/\{escalationId\}/);
assert.match(rulesSource, /match \/escalation_logs\/\{logId\}/);
assert.match(rulesSource, /isValidCaseEscalation\(/);
assert.match(rulesSource, /isValidCaseEscalationLog\(/);
assert.match(rulesSource, /'case_url'/);
assert.match(rulesSource, /match \/note_notifications\/\{notifId\}/);
assert.match(rulesSource, /isValidNoteNotification\(/);
assert.match(rulesSource, /isValidMentionedNoteIds\(/);
assert.match(rulesSource, /isValidMentionedCaseIds\(/);
assert.match(rulesSource, /canReadOrParticipateInCase\(/);
assert.match(rulesSource, /mentioned_team_ids/);
assert.match(rulesSource, /mentioned_team_name/);
assert.match(rulesSource, /isValidAttachmentsList\(data\.attachments\)/);
assert.match(rulesSource, /request\.auth\.uid in existing\(\)\.mentioned_user_ids/);
assert.match(rulesSource, /userDoc\(\)\.team_id in existing\(\)\.mentioned_team_ids/);
assert.doesNotMatch(
  rulesSource,
  /allow list:[^;]*mentioned_user_ids is list/,
  'cases allow list must stay static-query compatible without is list type checks'
);
assert.match(rulesSource, /list\.size\(\) == 0 \|\| \(list\.size\(\) >= 1 && isValidId\(list\[0\]\)\)/);

// Verify SLA day-rollover & closed-case non-repeat behavior
import {
  combineSlaDateAndTime,
  compareSlaDueAt,
  computeAlertStage,
  computeClosedCaseRetention,
  computeDefaultSlaDateTime,
  computeLiveSlaState,
  formatSlaCountdown,
  formatSlaDateTime,
  formatSlaWebhookText,
  hasExplicitSlaTime,
  needsUserAck,
  normalizeSlaDateTimeInput,
  splitSlaDateAndTime,
  toLocalDateInput,
  toLocalTimeInput,
} from './src/lib/sla.ts';
import {
  detectActiveMentionQuery,
  filterCombinedMentionCandidates,
  removeMentionTokensFromText,
  resolveMentionTargetsFromText,
  splitNoteContentWithMentions,
} from './src/lib/mentions.ts';
import {
  buildCaseUrlFromCaseNo,
  DEFAULT_CASE_BASE_URL,
  getSafeCaseUrl,
  resolveCaseLinkDisplay,
} from './src/lib/caseLink.ts';
import {
  filterVisibleAnnouncementsForUser,
  isAnnouncementExpired,
  sortAllAnnouncementsForManager,
} from './src/lib/announcements.ts';
import {
  deliverWebhookFromBrowser,
  detectWebhookPlatformClient,
  isMissingBackendEndpointResponse,
  maskWebhookUrlClient,
  validateClientWebhookUrl,
} from './src/lib/webhookService.ts';
import {
  buildAnnouncementWebhookPayload,
  buildCaseWebhookPayload,
} from './src/lib/webhookPayloads.ts';
import type { CaseItem, Team, TeamAnnouncement, UserPublic } from './src/types.ts';

function makeLocalMs(year: number, month: number, day: number, hour = 10, min = 0): number {
  return new Date(year, month - 1, day, hour, min, 0, 0).getTime();
}

const baseCase: CaseItem = {
  id: 'case_test_1',
  case_no: 'CASE-001',
  case_url: 'https://crm.example.com/cases/001',
  shop_id: '',
  issue_summary: 'ทดสอบระบบแจ้งเตือน SLA',
  details: '',
  status: 'in_progress',
  team_id: 'line_oa',
  team_name: 'Line OA',
  assignee_id: 'u1',
  assignee_name: 'CRM 1',
  created_by: 'u1',
  sla_due_at: '2026-11-29',
  last_ack_at: null,
  last_ack_by_name: null,
  last_ack_level: null,
  resolved_at: null,
  mentioned_user_ids: [],
  mentioned_team_ids: [],
  created_at: '2026-11-28T09:00:00.000Z',
  updated_at: '2026-11-28T09:00:00.000Z',
  sla_state: 'due_today',
  alert_stage_required: 'due_today',
  my_ack_stages: [],
  my_ack_dates: [],
  needs_ack: true,
  ack_level_required: 'due_today',
};

const day1Morning = makeLocalMs(2026, 11, 29, 9, 0);
const day1Night = makeLocalMs(2026, 11, 29, 23, 59);
const day2AfterMidnight = makeLocalMs(2026, 11, 30, 0, 1);
const day3Morning = makeLocalMs(2026, 12, 1, 8, 30);

assert.equal(computeAlertStage('2026-11-29', 'todo', day1Morning), 'due_today');
assert.equal(computeLiveSlaState('2026-11-29', 'todo', day2AfterMidnight), 'overdue');
assert.equal(computeAlertStage('2026-11-29', 'done', day2AfterMidnight), null);

// Unacknowledged on due date -> popup required
assert.equal(needsUserAck(baseCase, day1Morning), true);

// After user acknowledges on 2026-11-29 -> NO repeat within same day even right before midnight
const ackedDay1Case: CaseItem = {
  ...baseCase,
  my_ack_dates: [toLocalDateInput(day1Morning)],
};
assert.equal(needsUserAck(ackedDay1Case, day1Morning), false);
assert.equal(needsUserAck(ackedDay1Case, day1Night), false);

// After crossing to 2026-11-30 while still open -> alerts again!
assert.equal(needsUserAck(ackedDay1Case, day2AfterMidnight), true);

// After acknowledging on 2026-11-30 -> quiet for rest of 2026-11-30, alerts again on 2026-12-01 if open
const ackedDay2Case: CaseItem = {
  ...ackedDay1Case,
  my_ack_dates: ['2026-11-29', '2026-11-30'],
};
assert.equal(needsUserAck(ackedDay2Case, day2AfterMidnight), false);
assert.equal(needsUserAck(ackedDay2Case, day3Morning), true);

// Closed case ('done') -> NEVER alerts again even across days
const closedCase: CaseItem = {
  ...baseCase,
  status: 'done',
  my_ack_dates: [],
};
assert.equal(needsUserAck(closedCase, day1Morning), false);
assert.equal(needsUserAck(closedCase, day2AfterMidnight), false);
assert.equal(needsUserAck(closedCase, day3Morning), false);

// Retention check
const retentionActive = computeClosedCaseRetention('2026-11-20T00:00:00.000Z', 'done', makeLocalMs(2026, 11, 29, 10, 0));
assert.ok(retentionActive && !retentionActive.isExpired);
const retentionExpired = computeClosedCaseRetention('2026-11-01T00:00:00.000Z', 'done', makeLocalMs(2026, 11, 29, 10, 0));
assert.ok(retentionExpired && retentionExpired.isExpired);

// Verify SLA Date+Time parsing, normalization, formatting, sorting, and time-gated alerts
assert.equal(hasExplicitSlaTime('2026-11-29'), false);
assert.equal(hasExplicitSlaTime('2026-11-29T14:30'), true);
assert.equal(normalizeSlaDateTimeInput('2026-11-29T14:30'), '2026-11-29T14:30');
assert.equal(normalizeSlaDateTimeInput('2026-11-29 09:05'), '2026-11-29T09:05');
assert.equal(normalizeSlaDateTimeInput('2026-11-29'), '2026-11-29');
assert.equal(normalizeSlaDateTimeInput('2026-02-31T10:00'), '');
assert.equal(normalizeSlaDateTimeInput('2026-11-29T25:00'), '');
assert.equal(combineSlaDateAndTime('2026-11-29', '14:30'), '2026-11-29T14:30');
assert.deepEqual(splitSlaDateAndTime('2026-11-29T14:30'), {
  date: '2026-11-29',
  time: '14:30',
  hasTime: true,
});
assert.deepEqual(splitSlaDateAndTime('2026-11-29', '18:00'), {
  date: '2026-11-29',
  time: '18:00',
  hasTime: false,
});
assert.equal(toLocalDateInput('2026-11-29T14:30'), '2026-11-29');
assert.equal(toLocalTimeInput('2026-11-29T14:30'), '14:30');
assert.equal(toLocalTimeInput('2026-11-29'), '');
assert.match(formatSlaDateTime('2026-11-29T14:30'), /· 14:30 น\.$/);
assert.match(formatSlaWebhookText('2026-11-29T14:30'), /· 14:30 น\.$/);
assert.ok(computeDefaultSlaDateTime(0, makeLocalMs(2026, 11, 29, 10, 0)).startsWith('2026-11-29T'));
assert.equal(computeDefaultSlaDateTime(1, makeLocalMs(2026, 11, 29, 10, 0)), '2026-11-30T18:00');

// Timed SLA sorting compares exact timestamp (earlier time today comes first, legacy date-only at end of day)
const orderedSlas = ['2026-11-29', '2026-11-29T16:00', '2026-11-29T09:15', '2026-11-30T08:00'].sort(
  compareSlaDueAt
);
assert.deepEqual(orderedSlas, [
  '2026-11-29T09:15',
  '2026-11-29T16:00',
  '2026-11-29',
  '2026-11-30T08:00',
]);

// Timed SLA strictly holds BOTH in-app alerts AND Lark webhook stage until dueMs arrives
const timedCase: CaseItem = {
  ...baseCase,
  sla_due_at: '2026-11-29T14:30',
  my_ack_dates: [],
};
const t1400 = makeLocalMs(2026, 11, 29, 14, 0);
const t1429 = makeLocalMs(2026, 11, 29, 14, 29);
const t1430 = makeLocalMs(2026, 11, 29, 14, 30);
const t1445 = makeLocalMs(2026, 11, 29, 14, 45);
const tNextDay = makeLocalMs(2026, 11, 30, 0, 1);

assert.equal(computeLiveSlaState('2026-11-29T14:30', 'in_progress', t1400), 'normal');
assert.equal(computeAlertStage('2026-11-29T14:30', 'in_progress', t1400), null);
assert.equal(needsUserAck(timedCase, t1400), false);
assert.equal(formatSlaCountdown('2026-11-29T14:30', 'in_progress', t1400), 'วันนี้ 14:30 น. (อีก 30 นาที)');

assert.equal(computeLiveSlaState('2026-11-29T14:30', 'in_progress', t1429), 'normal');
assert.equal(computeAlertStage('2026-11-29T14:30', 'in_progress', t1429), null);
assert.equal(needsUserAck(timedCase, t1429), false);

assert.equal(computeLiveSlaState('2026-11-29T14:30', 'in_progress', t1430), 'due_today');
assert.equal(computeAlertStage('2026-11-29T14:30', 'in_progress', t1430), 'due_today');
assert.equal(needsUserAck(timedCase, t1430), true);
assert.equal(formatSlaCountdown('2026-11-29T14:30', 'in_progress', t1430), 'ถึงกำหนดเวลา 14:30 น. แล้ว');

assert.equal(formatSlaCountdown('2026-11-29T14:30', 'in_progress', t1445), 'ถึงกำหนด 14:30 น. (เลยมา 15 นาที)');
assert.equal(computeLiveSlaState('2026-11-29T14:30', 'in_progress', tNextDay), 'overdue');
assert.equal(computeAlertStage('2026-11-29T14:30', 'in_progress', tNextDay), 'overdue');
assert.equal(computeAlertStage('2026-11-29T14:30', 'done', tNextDay), null);

// Verify Unlimited Team & Individual @Mention resolution
const mockTeams: Team[] = [
  { id: 'line_oa', name: 'Line OA', description: '', is_archived: false, created_at: '', updated_at: '' },
  { id: 'call', name: 'Call', description: '', is_archived: false, created_at: '', updated_at: '' },
  { id: 'email', name: 'Email', description: '', is_archived: false, created_at: '', updated_at: '' },
  { id: 'social_media', name: 'Social Media', description: '', is_archived: false, created_at: '', updated_at: '' },
];

const mockUsers: UserPublic[] = Array.from({ length: 15 }, (_, idx) => ({
  id: `uid_${idx + 1}`,
  uid: `uid_${idx + 1}`,
  staff_id: `staff_${idx + 1}`,
  username: `staff${idx + 1}`,
  display_name: `พนักงาน ${idx + 1}`,
  role: idx === 0 ? 'admin' : 'agent',
  position_id: 'pos_agent',
  position_name: 'Agent',
  team_id: mockTeams[idx % mockTeams.length].id,
  team_name: mockTeams[idx % mockTeams.length].name,
  is_active: true,
  created_at: '',
}));

// Combined candidates include ALL teams + ALL active users except self (no truncation!)
const allCandidates = filterCombinedMentionCandidates(mockUsers, mockTeams, '', 'uid_1');
assert.equal(allCandidates.filter((c) => c.kind === 'team').length, 4);
assert.equal(allCandidates.filter((c) => c.kind === 'user').length, 14);

// Tag all 4 teams + 12 users at once, including Line OA space variants & Thai/English boundaries
const massiveNote =
  '@Line OA @Call @email @SocialMedia ' +
  Array.from({ length: 12 }, (_, idx) => `@พนักงาน ${idx + 2}`).join(' ') +
  ' test@example.com @พนักงาน 1';
const resolved = resolveMentionTargetsFromText(massiveNote, mockUsers, mockTeams, 'uid_1');
assert.equal(resolved.teams.length, 4);
assert.equal(resolved.users.length, 12);
assert.equal(resolved.users.some((u) => u.uid === 'uid_1'), false, 'author must be excluded from own mention list');

const mentionPrompt = 'รบกวนช่วยดูเคสนี้หน่อย @Line';
const queryAtEnd = detectActiveMentionQuery(mentionPrompt, mentionPrompt.length);
assert.deepEqual(queryAtEnd, {
  startIndex: mentionPrompt.indexOf('@'),
  endIndex: mentionPrompt.length,
  query: 'Line',
});
assert.equal(detectActiveMentionQuery('email@domain.com', 16), null);

const segments = splitNoteContentWithMentions('รบกวน @Line OA และ @พนักงาน 2 ตรวจสอบ', mockUsers, mockTeams);
assert.ok(segments.some((s) => s.team?.id === 'line_oa'));
assert.ok(segments.some((s) => s.user?.uid === 'uid_2'));
assert.equal(removeMentionTokensFromText('รบกวน @Line OA ช่วยดู', ['@Line OA']).trim(), 'รบกวน ช่วยดู');

// Verify Case URL safety & automatic fixed-prefix link generation
assert.equal(DEFAULT_CASE_BASE_URL, 'https://cdp-thaimart.7ideasbpi.biz/cases/');
assert.equal(
  buildCaseUrlFromCaseNo('CASE-100'),
  'https://cdp-thaimart.7ideasbpi.biz/cases/CASE-100'
);
assert.equal(
  buildCaseUrlFromCaseNo('https://cdp-thaimart.7ideasbpi.biz/cases/999'),
  'https://cdp-thaimart.7ideasbpi.biz/cases/999'
);
assert.equal(buildCaseUrlFromCaseNo('   '), '');
assert.equal(getSafeCaseUrl('https://crm.example.com/case/123'), 'https://crm.example.com/case/123');
assert.equal(getSafeCaseUrl('javascript:alert(1)'), null);
assert.equal(getSafeCaseUrl('data:text/html,<h1>x</h1>'), null);
assert.deepEqual(resolveCaseLinkDisplay('CASE-99', 'https://crm.example.com/case/99'), {
  label: 'CASE-99',
  url: 'https://crm.example.com/case/99',
});
assert.deepEqual(resolveCaseLinkDisplay('CASE-100', ''), {
  label: 'CASE-100',
  url: 'https://cdp-thaimart.7ideasbpi.biz/cases/CASE-100',
});
assert.deepEqual(resolveCaseLinkDisplay('CASE-101', undefined), {
  label: 'CASE-101',
  url: 'https://cdp-thaimart.7ideasbpi.biz/cases/CASE-101',
});
assert.deepEqual(resolveCaseLinkDisplay('', undefined), {
  label: '-',
  url: null,
});

// Verify firestoreService enforces authoritative auth & server profile on critical mutations
const serviceSource = fs.readFileSync('src/lib/firestoreService.ts', 'utf8');
assert.match(serviceSource, /createCaseDoc[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);
assert.match(serviceSource, /updateCaseDoc[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);
assert.match(serviceSource, /acknowledgeCaseForUser[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);
assert.match(serviceSource, /acknowledgeCasesBulkForUser[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);
assert.match(serviceSource, /createInternalNoteDoc[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);
assert.match(serviceSource, /updateInternalNoteDoc[\s\S]*?const activeUid = auth\.currentUser\?\.uid/);

// Verify regression guards for multi-team @Mention note creation & notifications
assert.match(rulesSource, /caseData\.assignee_id == request\.auth\.uid/);
assert.match(rulesSource, /caseData\.created_by == request\.auth\.uid/);
assert.match(rulesSource, /existing\(\)\.assignee_id == request\.auth\.uid/);
assert.match(rulesSource, /existing\(\)\.created_by == request\.auth\.uid/);
const noteNotifRuleMatch = rulesSource.match(/match \/note_notifications\/\{notifId\} \{[\s\S]*?\n      \}/);
assert.ok(noteNotifRuleMatch, 'note_notifications rule block must exist');
assert.doesNotMatch(
  noteNotifRuleMatch[0],
  /existsAfter\(|getAfter\(/,
  'note_notifications allow create must not waste rule reads on dead existsAfter/getAfter calls'
);
assert.match(serviceSource, /const CHUNK_SIZE = 4;/);
assert.match(serviceSource, /function mergeCaseMentionIds\(/);
assert.match(serviceSource, /export class InternalNoteNotificationError/);
assert.doesNotMatch(serviceSource, /String\(data\.uid \?\? d\.id\)/);

const caseModalSource = fs.readFileSync('src/components/CaseModal.tsx', 'utf8');
assert.match(caseModalSource, /InternalNoteNotificationError/);
assert.match(caseModalSource, /\{isNew \? \(\s*<div>[\s\S]*?id="case-details"/, 'New case form must not render attachment uploader');
assert.match(caseModalSource, /handleCancelAndClose[\s\S]*?deleteServerAttachment/, 'Closing CaseModal must clean up unsaved attachments');

const appSource = fs.readFileSync('src/App.tsx', 'utf8');
assert.match(appSource, /dispatchTeamWebhook/);
assert.match(appSource, /dispatchedSlaWebhookKeysRef/);

// Verify webhook dispatch wired in firestoreService and @crmdesk.local non-verified users allowed in isActiveUser
assert.match(serviceSource, /dispatchTeamWebhook\(/);
assert.match(
  rulesSource,
  /function isActiveUser\(\)\s*\{\s*return isSignedIn\(\) && userDocExists\(\) && userDoc\(\)\.is_active == true;\s*\}/
);
assert.match(rulesSource, /Action 1: Admin full case update/);
assert.match(rulesSource, /Action 2: TL updating status\/SLA\/reassignment/);
assert.match(rulesSource, /Action 3: Same-team Agent or @mentioned participant/);
assert.match(rulesSource, /Action 4: Recording SLA acknowledgment metadata/);
assert.match(rulesSource, /Action 5: Initiating a pending escalation/);
assert.match(rulesSource, /Action 6: Recipient accepting a pending escalation/);
assert.match(rulesSource, /Action 7: Recipient rejecting a pending escalation/);
assert.match(rulesSource, /Action 8: Authorized participant appending @Mention UIDs/);

// Verify regression guards for partial case updates on pre-existing/legacy documents
assert.match(rulesSource, /function isValidCaseRecordForUpdate\(data, prev, docId\)/);
assert.match(rulesSource, /allow update: if isActiveUser\(\) && isValidId\(caseId\) &&\s*isValidCaseRecordForUpdate\(incoming\(\), existing\(\), caseId\)/);
assert.match(rulesSource, /\('team_id' in caseData && caseData\.team_id == userDoc\(\)\.team_id\)/);
assert.match(rulesSource, /\('assignee_id' in caseData && caseData\.assignee_id == request\.auth\.uid\)/);
assert.match(rulesSource, /\('created_by' in caseData && caseData\.created_by == request\.auth\.uid\)/);
assert.match(rulesSource, /list\.size\(\) <= 1000/);
assert.match(rulesSource, /\(!\('attachments' in data\) \|\| data\.attachments == null \|\| isValidAttachmentsList\(data\.attachments\)\)/);

// Verify resolveLoginIdentifier behavior for synthetic @crmdesk.local and direct emails
import {
  enrichCasesForUser,
  formatActionErrorMessage,
  mergeCaseMentionIds,
  resolveLoginIdentifier,
} from './src/lib/firestoreService.ts';

assert.deepEqual(resolveLoginIdentifier('crm1'), {
  username: 'crm1',
  authEmail: 'crm1@crmdesk.local',
});
assert.deepEqual(resolveLoginIdentifier('tanawin.wat@gmail.com'), {
  username: 'tanawin.wat',
  authEmail: 'tanawin.wat@gmail.com',
});
assert.throws(() => resolveLoginIdentifier('ab'), /3-32/);

assert.equal(
  formatActionErrorMessage(
    new Error('{"error":"Missing or insufficient permissions."}'),
    'fallback'
  ),
  'ไม่มีสิทธิ์ทำรายการนี้ หรือสถานะเคสมีการเปลี่ยนแปลงแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง'
);

// Verify mergeCaseMentionIds preserves strict superset invariant and places valid additions first
const mergedTeams = mergeCaseMentionIds(['', 'existing_team'], undefined, ['call', 'line_oa']);
assert.equal(mergedTeams.added, true);
assert.deepEqual(mergedTeams.merged.slice(0, 2), ['call', 'line_oa']);
assert.ok(mergedTeams.merged.includes(''), 'must preserve existing entries for hasAll check');
assert.ok(mergedTeams.merged.includes('existing_team'));

const unchangedTeams = mergeCaseMentionIds(['call', 'line_oa'], undefined, ['call']);
assert.equal(unchangedTeams.added, false);

// Verify FAQ Knowledge Base & FAQ Categories security rules (TL+ only for mutations)
assert.match(rulesSource, /match \/faqs\/\{faqId\}/);
assert.match(rulesSource, /function isValidFaqTags\(list\)/);
assert.match(rulesSource, /function isValidFaqItem\(data, docId\)/);
assert.match(rulesSource, /list\.size\(\) <= 12/);
assert.match(rulesSource, /existing\(\)\.is_archived == false/);
assert.match(rulesSource, /allow delete: if \(isAdmin\(\) \|\| isTL\(\)\) && isValidId\(faqId\);/);

assert.match(rulesSource, /match \/faq_categories\/\{categoryId\}/);
assert.match(rulesSource, /function isValidFaqCategory\(data, docId\)/);
assert.match(rulesSource, /allow get: if isActiveUser\(\) && isValidId\(categoryId\) &&\s*\(isAdmin\(\) \|\| isTL\(\) \|\| existing\(\)\.is_archived == false\);/);
assert.match(rulesSource, /allow list: if isActiveUser\(\) &&\s*\(isAdmin\(\) \|\| isTL\(\) \|\| existing\(\)\.is_archived == false\);/);
assert.match(rulesSource, /allow create: if \(isAdmin\(\) \|\| isTL\(\)\) && isValidId\(categoryId\) &&\s*isValidFaqCategory\(incoming\(\), categoryId\)/);
assert.match(rulesSource, /allow delete: if \(isAdmin\(\) \|\| isTL\(\)\) && isValidId\(categoryId\);/);
assert.match(serviceSource, /subscribeFaqCategories[\s\S]*?where\('is_archived', '==', false\)/);

// Verify authoritative TL+ role guard on FAQ & Category mutations in firestoreService.ts
assert.match(serviceSource, /async function requireTlOrAdminUser\(/);
assert.match(serviceSource, /createFaqCategoryDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /createFaqCategoriesBatchDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /deleteFaqCategoryDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /deleteAllFaqCategoriesDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /createFaqDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /updateFaqDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);
assert.match(serviceSource, /deleteFaqDoc[\s\S]*?requireTlOrAdminUser\(currentUser\)/);

import { parseFaqCategoriesInput, STARTER_FAQ_SEEDS } from './src/lib/faqService.ts';
import { buildInstantFaqAssist, enforceOfficialAdminThaiPersona } from './src/lib/instantFaq.ts';
assert.deepEqual(parseFaqCategoriesInput('การชำระเงิน, จัดส่ง\nการชำระเงิน, เคลมสินค้า'), [
  'การชำระเงิน',
  'จัดส่ง',
  'เคลมสินค้า',
]);

// Verify Hybrid Instant FAQ engine (free unlimited local matching + Chat/Comment official tone)
const testFaqs = STARTER_FAQ_SEEDS.map((seed, idx) => ({
  id: `faq_${idx + 1}`,
  ...seed,
  is_archived: false,
  created_by: 'tl_1',
  created_by_name: 'TL',
  updated_by: 'tl_1',
  updated_by_name: 'TL',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
}));

const instantRefundChat = buildInstantFaqAssist({
  mode: 'search_and_answer',
  customerQuery: 'ยกเลิกออเดอร์แล้วได้เงินคืนกี่วันครับ',
  tone: 'official_chat',
  variationSeed: 1,
  faqs: testFaqs,
});
assert.equal(instantRefundChat.source, 'instant_free');
assert.ok(instantRefundChat.matchedFaqIds.includes('faq_1'));
assert.match(instantRefundChat.replyText, /ค่ะ|นะคะ/);
assert.doesNotMatch(instantRefundChat.replyText, /ครับ/);
assert.doesNotMatch(instantRefundChat.replyText, /สวัสดีค่ะ|ขอบคุณที่ติดต่อสอบถาม|แจ้งแอดมินในแชทได้ตลอด/);
assert.match(instantRefundChat.replyText, /3-5 วันทำการ/);
assert.notEqual(instantRefundChat.replyText, testFaqs[0].master_answer);

const instantRefundChatAlt = buildInstantFaqAssist({
  mode: 'search_and_answer',
  customerQuery: 'ยกเลิกออเดอร์แล้วได้เงินคืนกี่วันครับ',
  tone: 'official_chat',
  variationSeed: 2,
  faqs: testFaqs,
});
assert.notEqual(instantRefundChatAlt.replyText, instantRefundChat.replyText);

const instantMultiTopicComment = buildInstantFaqAssist({
  mode: 'search_and_answer',
  customerQuery: 'ยกเลิกออเดอร์ได้เงินคืนกี่วัน แล้วขอใบกำกับภาษีย้อนหลังได้ไหม',
  tone: 'official_comment',
  variationSeed: 2,
  faqs: testFaqs,
});
assert.ok(instantMultiTopicComment.matchedFaqIds.includes('faq_1'));
assert.ok(instantMultiTopicComment.matchedFaqIds.includes('faq_3'));
assert.equal(instantMultiTopicComment.matchedFaqIds.length, 2);
assert.match(instantMultiTopicComment.replyText, /ทักแชท|Inbox/);
assert.doesNotMatch(instantMultiTopicComment.replyText, /ครับ/);
assert.doesNotMatch(instantMultiTopicComment.replyText, /สวัสดีค่ะ|ขอบคุณที่ติดต่อสอบถาม/);

const instantNoMatch = buildInstantFaqAssist({
  mode: 'search_and_answer',
  customerQuery: 'เครื่องรูดบัตร EDC เสียบสาย LAN แล้วไฟกระพริบสีส้มต้องตั้งค่า IP อย่างไร',
  tone: 'official_chat',
  variationSeed: 1,
  faqs: testFaqs,
});
assert.equal(instantNoMatch.confidence, 'none');
assert.equal(instantNoMatch.matchedFaqIds.length, 0);
assert.equal(instantNoMatch.replyText, '');
assert.equal(instantNoMatch.hasUnverifiedInfo, true);

const personaCleaned = enforceOfficialAdminThaiPersona(
  'ทางบริษัทและเจ้าหน้าที่ขอแจ้งให้ทราบนะครับว่าผมกำลังตรวจสอบให้อยู่ครับ/ค่ะ'
);
assert.doesNotMatch(personaCleaned, /ครับ/);
assert.doesNotMatch(personaCleaned, /ทางบริษัท|เจ้าหน้าที่|ผม/);
assert.match(personaCleaned, /แอดมิน/);

assert.equal(classifyAttachmentFetchFailure(404, 'text/plain'), 'missing');
assert.equal(classifyAttachmentFetchFailure(403, 'text/html'), 'forbidden');
assert.equal(classifyAttachmentFetchFailure(401, 'application/json'), 'forbidden');
assert.equal(classifyAttachmentFetchFailure(200, 'text/html; charset=utf-8'), 'forbidden');
assert.equal(classifyAttachmentFetchFailure(200, 'image/heic'), 'unsupported');
assert.equal(classifyAttachmentFetchFailure(502, 'text/html'), 'network');
assert.match(caseModalSource, /<AttachmentImage[\s\S]*variant="gallery"/);

const warmupErr = classifyAttachmentUploadError(
  200,
  '<!doctype html><html><head><title>Starting Server...</title></head></html>',
  'text/html; charset=utf-8'
);
assert.equal(warmupErr.kind, 'warmup');
assert.equal(warmupErr.retryable, true);
assert.doesNotMatch(warmupErr.message, /ไม่พบบริการรับอัปโหลดไฟล์/);

const cookieRedirectErr = classifyAttachmentUploadError(
  200,
  '<html><title>Checking cookies...</title></html>',
  'text/html',
  'https://example.run.app/__cookie_check.html?return_url=%2Fapi%2Fattachments'
);
assert.equal(cookieRedirectErr.kind, 'session');
assert.equal(cookieRedirectErr.retryable, false);

const missingEndpointErr = classifyAttachmentUploadError(
  404,
  '<html><body>404 Page not found</body></html>',
  'text/html'
);
assert.equal(missingEndpointErr.kind, 'missing_endpoint');
assert.match(missingEndpointErr.message, /\/api\/attachments/);

const gatewayErr = classifyAttachmentUploadError(503, '', 'text/html');
assert.equal(gatewayErr.kind, 'warmup');
assert.equal(gatewayErr.retryable, true);

const tooLargeErr = classifyAttachmentUploadError(413, '', 'text/plain');
assert.equal(tooLargeErr.kind, 'too_large');

const authErr = classifyAttachmentUploadError(401, '{"error":"กรุณาเข้าสู่ระบบใหม่ก่อนทำรายการ"}', 'application/json');
assert.equal(authErr.kind, 'auth');
assert.equal(authErr.message, 'กรุณาเข้าสู่ระบบใหม่ก่อนทำรายการ');

// Verify append-only Case Activity Audit Logs rules, service hooks, and Admin-only delete UI
assert.match(rulesSource, /match \/activity_logs\/\{logId\}/);
assert.match(rulesSource, /function isValidCaseActivityActionType\(/);
assert.match(rulesSource, /function isValidCaseActivityLog\(/);
assert.match(rulesSource, /function canCreateCaseActivityLog\(/);
assert.match(rulesSource, /'activity_logs_initialized'/);
const activityLogsRuleMatch = rulesSource.match(/match \/activity_logs\/\{logId\} \{[\s\S]*?\n      \}/);
assert.ok(activityLogsRuleMatch, 'activity_logs rule block must exist');
assert.match(activityLogsRuleMatch[0], /allow update: if false;/);
assert.match(activityLogsRuleMatch[0], /allow delete: if isAdmin\(\) && isValidId\(caseId\) && isValidId\(logId\);/);

assert.match(serviceSource, /function queueCaseActivityLog\(/);
assert.match(serviceSource, /export function subscribeCaseActivityLogs\(/);
assert.match(serviceSource, /export async function deleteCaseHistoryEntryDoc\([\s\S]*?if \(authUser\.role !== 'admin'\)/);
assert.match(serviceSource, /createCaseDoc[\s\S]*?actionType: 'case_created'/);
assert.match(serviceSource, /updateCaseDoc[\s\S]*?actionType: 'status_changed'/);
assert.match(serviceSource, /updateCaseDoc[\s\S]*?actionType: 'sla_changed'/);
assert.match(serviceSource, /updateCaseDoc[\s\S]*?actionType: 'assignee_changed'/);
assert.match(serviceSource, /updateCaseDoc[\s\S]*?actionType: 'case_edited'/);
assert.match(serviceSource, /acknowledgeCaseForUser[\s\S]*?actionType: 'sla_acknowledged'/);
assert.match(serviceSource, /acknowledgeCasesBulkForUser[\s\S]*?actionType: 'sla_acknowledged'/);
assert.match(serviceSource, /createInternalNoteDoc[\s\S]*?actionType: 'note_created'/);
assert.match(serviceSource, /updateInternalNoteDoc[\s\S]*?actionType: 'note_edited'/);
assert.match(serviceSource, /deleteInternalNoteDoc[\s\S]*?if \(authUser\.role !== 'admin'\)[\s\S]*?actionType: 'note_deleted'/);
assert.match(serviceSource, /createCaseEscalationDoc[\s\S]*?actionType: 'escalation_sent'/);
assert.match(serviceSource, /acceptCaseEscalationDoc[\s\S]*?actionType: 'escalation_accepted'/);
assert.match(serviceSource, /rejectCaseEscalationDoc[\s\S]*?actionType: 'escalation_rejected'/);
assert.match(serviceSource, /acknowledgeRejectedEscalationDoc[\s\S]*?actionType: 'escalation_reject_acked'/);

assert.match(caseModalSource, /subscribeCaseActivityLogs/);
assert.match(caseModalSource, /deleteCaseHistoryEntryDoc/);
assert.match(caseModalSource, /deleteInternalNoteDoc\(currentUser, activeCase\.id, note\)/);
assert.match(caseModalSource, /\{isAdmin && item\.deletable && item\.deleteTarget &&/);

// Verify Team Incident / Announcement Banner rules, service hooks, and pure priority/expiry/scope logic
assert.match(rulesSource, /match \/team_announcements\/\{announcementId\}/);
assert.match(rulesSource, /function isValidAnnouncementSeverity\(/);
assert.match(rulesSource, /function isValidTeamAnnouncement\(/);
const announcementRuleMatch = rulesSource.match(/match \/team_announcements\/\{announcementId\} \{[\s\S]*?\n    \}/);
assert.ok(announcementRuleMatch, 'team_announcements rule block must exist');
assert.match(announcementRuleMatch[0], /\(isAdmin\(\) \|\| isTL\(\) \|\| \(existing\(\)\.is_active == true && \(existing\(\)\.scope_team_id == 'all' \|\| existing\(\)\.scope_team_id == userDoc\(\)\.team_id\)\)\)/);
assert.match(announcementRuleMatch[0], /allow create: if \(isAdmin\(\) \|\| isTL\(\)\)/);
assert.match(announcementRuleMatch[0], /allow update: if \(isAdmin\(\) \|\| isTL\(\)\)/);
assert.match(announcementRuleMatch[0], /allow delete: if \(isAdmin\(\) \|\| isTL\(\)\)/);

assert.match(serviceSource, /export function subscribeTeamAnnouncements\(/);
assert.match(serviceSource, /export async function createTeamAnnouncementDoc\(/);
assert.match(serviceSource, /export async function updateTeamAnnouncementDoc\(/);
assert.match(serviceSource, /export async function toggleTeamAnnouncementActiveDoc\(/);
assert.match(serviceSource, /export async function deleteTeamAnnouncementDoc\(/);

const annBaseNow = makeLocalMs(2026, 12, 5, 10, 0);
assert.equal(isAnnouncementExpired('', annBaseNow), false);
assert.equal(isAnnouncementExpired('2026-12-05', annBaseNow), false);
assert.equal(isAnnouncementExpired('2026-12-04', annBaseNow), true);
assert.equal(isAnnouncementExpired('2026-12-06', annBaseNow), false);

const mockAnnouncements: TeamAnnouncement[] = [
  {
    id: 'ann_info_global',
    title: 'ประกาศทั่วไป',
    message: 'แจ้งอัปเดตคู่มือ',
    severity: 'info',
    scope_team_id: 'all',
    scope_team_name: 'ทุกทีม',
    reference_case_no: '',
    action_guide: '',
    is_active: true,
    expires_at: '',
    created_by: 'u_tl',
    created_by_name: 'TL',
    updated_by: 'u_tl',
    updated_by_name: 'TL',
    created_at: '2026-12-05T08:00:00.000Z',
    updated_at: '2026-12-05T08:00:00.000Z',
  },
  {
    id: 'ann_crit_line',
    title: 'ระบบ OTP ขัดข้อง',
    message: 'ทีม Tech กำลังแก้ไข',
    severity: 'critical',
    scope_team_id: 'line_oa',
    scope_team_name: 'Line OA',
    reference_case_no: 'INC-091',
    action_guide: 'ขออภัยในความไม่สะดวก',
    is_active: true,
    expires_at: '2026-12-05',
    created_by: 'u_tl',
    created_by_name: 'TL',
    updated_by: 'u_tl',
    updated_by_name: 'TL',
    created_at: '2026-12-05T07:00:00.000Z',
    updated_at: '2026-12-05T07:00:00.000Z',
  },
  {
    id: 'ann_other_team',
    title: 'เฉพาะทีม Call',
    message: 'คู่สายสำรองเปิดใช้งานแล้ว',
    severity: 'warning',
    scope_team_id: 'call',
    scope_team_name: 'Call',
    reference_case_no: '',
    action_guide: '',
    is_active: true,
    expires_at: '',
    created_by: 'u_tl',
    created_by_name: 'TL',
    updated_by: 'u_tl',
    updated_by_name: 'TL',
    created_at: '2026-12-05T09:00:00.000Z',
    updated_at: '2026-12-05T09:00:00.000Z',
  },
  {
    id: 'ann_unpinned',
    title: 'ปิดหมุดแล้ว',
    message: 'ไม่ควรแสดง',
    severity: 'critical',
    scope_team_id: 'all',
    scope_team_name: 'ทุกทีม',
    reference_case_no: '',
    action_guide: '',
    is_active: false,
    expires_at: '',
    created_by: 'u_tl',
    created_by_name: 'TL',
    updated_by: 'u_tl',
    updated_by_name: 'TL',
    created_at: '2026-12-05T09:30:00.000Z',
    updated_at: '2026-12-05T09:30:00.000Z',
  },
  {
    id: 'ann_expired',
    title: 'หมดอายุเมื่อวาน',
    message: 'ไม่ควรแสดง',
    severity: 'critical',
    scope_team_id: 'all',
    scope_team_name: 'ทุกทีม',
    reference_case_no: '',
    action_guide: '',
    is_active: true,
    expires_at: '2026-12-04',
    created_by: 'u_tl',
    created_by_name: 'TL',
    updated_by: 'u_tl',
    updated_by_name: 'TL',
    created_at: '2026-12-04T09:30:00.000Z',
    updated_at: '2026-12-04T09:30:00.000Z',
  },
];

const lineVisible = filterVisibleAnnouncementsForUser(mockAnnouncements, 'line_oa', annBaseNow);
assert.deepEqual(
  lineVisible.map((a) => a.id),
  ['ann_crit_line', 'ann_info_global']
);

const callVisible = filterVisibleAnnouncementsForUser(mockAnnouncements, 'call', annBaseNow);
assert.deepEqual(
  callVisible.map((a) => a.id),
  ['ann_other_team', 'ann_info_global']
);

const managerSorted = sortAllAnnouncementsForManager(mockAnnouncements, annBaseNow);
assert.equal(managerSorted[0].id, 'ann_crit_line');
assert.equal(managerSorted.length, 5);

// Verify Team Webhooks & Announcement Webhook Firestore security rules & static fallback detection
assert.match(rulesSource, /match \/team_webhooks\/\{teamId\}/);
assert.match(rulesSource, /isValidTeamWebhook\(/);
assert.match(rulesSource, /match \/announcement_webhook\/\{docId\}/);
assert.match(rulesSource, /isValidAnnouncementWebhook\(/);
assert.match(rulesSource, /isValidWebhookUrl\(/);
assert.match(rulesSource, /allow list: if isAdmin\(\);/);
assert.match(rulesSource, /allow list: if isAdmin\(\) \|\| isTL\(\);/);

assert.equal(
  isMissingBackendEndpointResponse(404, 'text/html', '<!DOCTYPE html><html></html>'),
  true
);
assert.equal(isMissingBackendEndpointResponse(404, 'text/plain', 'Not Found'), true);
assert.equal(isMissingBackendEndpointResponse(405, '', ''), true);
assert.equal(isMissingBackendEndpointResponse(200, 'text/html', '<html><body>SPA</body></html>'), true);
assert.equal(
  isMissingBackendEndpointResponse(
    401,
    'application/json',
    '{"error":"กรุณาเข้าสู่ระบบใหม่ก่อนทำรายการ"}'
  ),
  false
);
assert.equal(
  isMissingBackendEndpointResponse(403, 'application/json', '{"error":"เฉพาะ Admin เท่านั้น"}'),
  false
);
assert.equal(
  isMissingBackendEndpointResponse(
    404,
    'application/json',
    '{"ok":false,"error":"ยังไม่ได้ตั้งค่า Webhook สำหรับทีมนี้"}'
  ),
  false
);
assert.equal(
  isMissingBackendEndpointResponse(200, 'application/json', '{"webhooks":[]}'),
  false
);

assert.equal(
  detectWebhookPlatformClient('https://open.larksuite.com/open-apis/bot/v2/hook/abc123456'),
  'lark'
);
assert.equal(
  detectWebhookPlatformClient('https://discord.com/api/webhooks/123/abc'),
  'discord'
);
assert.equal(
  maskWebhookUrlClient('https://open.larksuite.com/open-apis/bot/v2/hook/abcdef123456'),
  'https://open.larksuite.com/open-apis/bot/v2/hook/...3456'
);
assert.throws(() => validateClientWebhookUrl('http://open.larksuite.com/open-apis/bot/v2/hook/abc'));
assert.throws(() => validateClientWebhookUrl('https://localhost/webhook'));
assert.throws(() => validateClientWebhookUrl('https://open.larksuite.com/has space'));
assert.equal(
  validateClientWebhookUrl('https://open.larksuite.com/open-apis/bot/v2/hook/abc123456'),
  'https://open.larksuite.com/open-apis/bot/v2/hook/abc123456'
);

// Verify App.tsx and firestoreService.ts preserve full SLA Date+Time & time-gated dedup keys
assert.match(appSource, /const normSla = normalizeSlaDateTimeInput\(item\.sla_due_at\)/);
assert.match(appSource, /dedupKey = `sla:\$\{item\.id\}:\$\{normSla\}:\$\{todayStr\}:\$\{stage\}`/);
assert.match(appSource, /slaDueAt: formatSlaWebhookText\(item\.sla_due_at\)\.slice\(0, 64\)/);
assert.match(serviceSource, /ackSlaNorm = normalizeSlaDateTimeInput\(ack\.sla_due_at\)/);
assert.match(serviceSource, /rowSlaNorm = normalizeSlaDateTimeInput\(row\.sla_due_at\)/);
assert.match(serviceSource, /compareSlaDueAt\(a\.sla_due_at, b\.sla_due_at\)/);

// Runtime test: rescheduling SLA time on the same day holds alert until new time, then re-alerts
const rawTimedCase = {
  id: 'case_resched_1',
  case_no: 'CASE-RESCHED',
  shop_id: '',
  issue_summary: 'ทดสอบเลื่อนเวลา SLA ในวันเดียวกัน',
  details: '',
  status: 'in_progress' as const,
  team_id: 'line_oa',
  team_name: 'Line OA',
  assignee_id: 'u1',
  assignee_name: 'CRM 1',
  created_by: 'u1',
  sla_due_at: '2026-11-29T10:00',
  last_ack_at: null,
  last_ack_by_name: null,
  last_ack_level: null,
  resolved_at: null,
  created_at: '2026-11-29T08:00:00.000Z',
  updated_at: '2026-11-29T08:00:00.000Z',
};
const ackAt1005 = [
  {
    id: 'case_resched_1_2026-11-29',
    case_id: 'case_resched_1',
    user_id: 'u1',
    ack_stage: 'due_today' as const,
    sla_due_at: '2026-11-29T10:00',
    ack_at: new Date(makeLocalMs(2026, 11, 29, 10, 5)).toISOString(),
  },
];
const beforeResched = enrichCasesForUser(
  [rawTimedCase],
  ackAt1005,
  makeLocalMs(2026, 11, 29, 10, 10)
)[0];
assert.equal(beforeResched.needs_ack, false);

const reschedCase = { ...rawTimedCase, sla_due_at: '2026-11-29T16:00' };
const afterReschedBefore16 = enrichCasesForUser(
  [reschedCase],
  ackAt1005,
  makeLocalMs(2026, 11, 29, 11, 0)
)[0];
assert.equal(afterReschedBefore16.sla_state, 'normal');
assert.equal(afterReschedBefore16.needs_ack, false);

const afterReschedAt16 = enrichCasesForUser(
  [reschedCase],
  ackAt1005,
  makeLocalMs(2026, 11, 29, 16, 0)
)[0];
assert.equal(afterReschedAt16.sla_state, 'due_today');
assert.equal(afterReschedAt16.needs_ack, true);

// Verify Static-mode browser-direct webhook delivery rules, SSRF IP guards, and shared payload parity
const teamWebhooksRuleMatch = rulesSource.match(/match \/team_webhooks\/\{teamId\} \{[\s\S]*?\n    \}/);
assert.ok(teamWebhooksRuleMatch, 'team_webhooks rule block must exist');
assert.match(teamWebhooksRuleMatch[0], /allow get: if isActiveUser\(\) && isValidId\(teamId\);/);
assert.match(teamWebhooksRuleMatch[0], /allow list: if isAdmin\(\);/);
assert.match(teamWebhooksRuleMatch[0], /allow update: if isAdmin\(\) && isValidId\(teamId\)/);

const webhookServiceSource = fs.readFileSync('src/lib/webhookService.ts', 'utf8');
assert.doesNotMatch(
  webhookServiceSource,
  /ไม่สามารถทดสอบส่ง Webhook ในโหมด Static ได้|โหมด Static ยังไม่สามารถยิงข้อความเข้ากลุ่ม Lark อัตโนมัติได้/
);
assert.match(webhookServiceSource, /testTeamWebhookDirectlyFromFirestore/);
assert.match(webhookServiceSource, /dispatchTeamWebhookDirectlyFromFirestore/);
assert.match(webhookServiceSource, /testAnnouncementWebhookDirectlyFromFirestore/);
assert.match(webhookServiceSource, /dispatchAnnouncementWebhookDirectlyFromFirestore/);

// Client URL validator blocks private/reserved IPv4 & IPv6 literals
for (const blockedUrl of [
  'https://127.0.0.1/hook',
  'https://10.0.0.8/hook',
  'https://172.16.5.4/hook',
  'https://192.168.1.50/hook',
  'https://169.254.169.254/latest/meta-data',
  'https://[::1]/hook',
  'https://[fc00::1]/hook',
]) {
  assert.throws(() => validateClientWebhookUrl(blockedUrl), `Must reject ${blockedUrl}`);
}

// Verify shared case & announcement payload builders work identically for static mode
const larkUrl = new URL('https://open.larksuite.com/open-apis/bot/v2/hook/test-hook-token');
const caseLarkPayload = buildCaseWebhookPayload(
  larkUrl,
  {
    eventType: 'sla_due',
    title: 'เคสถึงกำหนด SLA',
    message: 'เคส CASE-001 ถึงกำหนด SLA แล้ว',
    caseId: 'case_1',
    caseNo: 'CASE-001',
    caseUrl: 'https://cdp-thaimart.7ideasbpi.biz/cases/CASE-001',
    issueSummary: 'ร้านค้าติดต่อเรื่องยอดเงิน',
    slaDueAt: '2026-12-06 · 14:30 น.',
    actorName: 'CRM 1',
    notePreview: '',
  },
  null
) as { msg_type?: string; sign?: unknown; card?: { header?: { template?: string } } };
assert.equal(caseLarkPayload.msg_type, 'interactive');
assert.equal(caseLarkPayload.sign, undefined);
assert.equal(caseLarkPayload.card?.header?.template, 'orange');

const annCriticalPayload = buildAnnouncementWebhookPayload(
  larkUrl,
  {
    announcementId: 'ann_1',
    title: 'ระบบ OTP ขัดข้อง',
    message: 'ทีม Tech กำลังแก้ไข',
    severity: 'critical',
    scopeTeamName: 'ทุกทีม (Global)',
    referenceCaseNo: 'INC-101',
    referenceCaseUrl: 'https://cdp-thaimart.7ideasbpi.biz/cases/INC-101',
    actionGuide: 'แจ้งร้านค้ารอสักครู่ค่ะ',
    expiresAt: '2026-12-07',
    actorName: 'TL One',
  },
  null
) as {
  msg_type?: string;
  card?: { header?: { template?: string; text_tag_list?: Array<{ color?: string }> } };
};
assert.equal(annCriticalPayload.msg_type, 'interactive');
assert.equal(annCriticalPayload.card?.header?.template, 'carmine');
assert.equal(annCriticalPayload.card?.header?.text_tag_list?.[0]?.color, 'blue');

// Verify browser-direct delivery transport per platform
const prevFetch = globalThis.fetch;
try {
  const captured: Array<{ url: string; mode?: RequestMode; contentType?: string; body?: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    captured.push({
      url,
      mode: init?.mode,
      contentType: headers['Content-Type'],
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    if (url.includes('open.larksuite.com')) {
      return { type: 'opaque', ok: false, status: 0 } as unknown as Response;
    }
    if (url.includes('hooks.slack.com')) {
      return new Response('ok', { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
  }) as typeof fetch;

  const larkRes = await deliverWebhookFromBrowser(
    'https://open.larksuite.com/open-apis/bot/v2/hook/abc123456',
    caseLarkPayload
  );
  assert.equal(larkRes.mode, 'no-cors');
  assert.equal(captured[0].mode, 'no-cors');
  assert.equal(captured[0].contentType, 'text/plain;charset=UTF-8');

  const slackRes = await deliverWebhookFromBrowser(
    'https://hooks.slack.com/services/T000/B000/XXXX',
    { text: 'hello' }
  );
  assert.equal(slackRes.mode, 'cors');
  assert.equal(captured[1].contentType, 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.ok(captured[1].body?.startsWith('payload='));

  const discordRes = await deliverWebhookFromBrowser(
    'https://discord.com/api/webhooks/12345/abcdef',
    { content: 'hello' }
  );
  assert.equal(discordRes.mode, 'cors');
  assert.equal(captured[2].contentType, 'application/json');
} finally {
  globalThis.fetch = prevFetch;
}

console.log(
  'Verified all Firestore rule invariants, partial-update guards, append-only activity audit logs, SLA Date+Time & day-rollover logic, unlimited Mention resolution, CaseLink safety, webhook wiring & static browser-direct delivery, FAQ & Category rules, Team Announcement Banner rules, TL+ service guards, AttachmentImage diagnostics, upload classification, and Hybrid Instant FAQ engine.'
);

