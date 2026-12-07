import type {
  AnnouncementSeverity,
  WebhookEventType,
  WebhookPlatform,
} from '../types.ts';

export const VALID_WEBHOOK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export const ALLOWED_WEBHOOK_EVENT_TYPES = new Set<WebhookEventType>([
  'escalation',
  'mention',
  'sla_due',
  'sla_overdue',
  'case_created',
  'escalation_outcome',
  'note_added',
  'case_status_changed',
]);

export const ALLOWED_WEBHOOK_PLATFORMS = new Set<WebhookPlatform>([
  'lark',
  'discord',
  'slack',
  'google_chat',
  'custom',
]);

export interface LarkWebhookSignature {
  timestamp: string;
  sign: string;
}

export interface WebhookPayloadInput {
  eventType: WebhookEventType;
  title: string;
  message: string;
  caseId: string;
  caseNo: string;
  caseUrl: string;
  issueSummary: string;
  slaDueAt: string;
  actorName: string;
  notePreview: string;
  isTest?: boolean;
}

export interface AnnouncementWebhookPayloadInput {
  announcementId: string;
  title: string;
  message: string;
  severity: AnnouncementSeverity;
  scopeTeamName: string;
  referenceCaseNo: string;
  referenceCaseUrl: string;
  actionGuide: string;
  expiresAt: string;
  actorName: string;
  isTest?: boolean;
}

const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isPrivateOrReservedIpv4Literal(ip: string): boolean {
  const match = IPV4_LITERAL_RE.exec(ip.trim());
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isIpv4Literal(hostname: string): boolean {
  return IPV4_LITERAL_RE.test(hostname.trim());
}

export function isPrivateOrReservedIpLiteral(hostnameOrIp: string): boolean {
  const clean = hostnameOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (isIpv4Literal(clean)) {
    return isPrivateOrReservedIpv4Literal(clean);
  }
  if (clean.includes(':')) {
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
      if (isIpv4Literal(mapped)) {
        return isPrivateOrReservedIpv4Literal(mapped);
      }
      return true;
    }
  }
  return false;
}

export function detectWebhookPlatform(parsedUrl: URL): WebhookPlatform {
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
  if (host === 'hooks.slack.com') {
    return 'slack';
  }
  if (host === 'chat.googleapis.com') {
    return 'google_chat';
  }
  return 'custom';
}

export function detectWebhookPlatformFromUrl(rawUrl: string): WebhookPlatform {
  if (!rawUrl) return 'custom';
  try {
    return detectWebhookPlatform(new URL(rawUrl));
  } catch {
    return 'custom';
  }
}

export function maskWebhookUrl(rawUrl: string): string {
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

export function sanitizeSafeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 1000);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URL
  }
  return '';
}

export function escapeLarkMd(text: string): string {
  return text.replace(/[<>]/g, (ch) => (ch === '<' ? '‹' : '›'));
}

export function formatWebhookEventTitle(eventType: WebhookEventType): string {
  switch (eventType) {
    case 'escalation':
      return 'ส่งต่อเคส (Escalate)';
    case 'mention':
      return 'มีการแท็ก @Mention ใน Internal Note';
    case 'sla_due':
      return 'เคสถึงกำหนด SLA';
    case 'sla_overdue':
      return 'เคสเกินกำหนด SLA';
    case 'case_created':
      return 'เปิดเคสใหม่เข้าทีม';
    case 'escalation_outcome':
      return 'อัปเดตผลการส่งต่อเคส';
    case 'note_added':
      return 'บันทึก Internal Note ใหม่';
    case 'case_status_changed':
      return 'เปลี่ยนสถานะเคส';
  }
}

export function buildDefaultWebhookMessage(params: {
  eventType: WebhookEventType;
  caseNo: string;
  actorName: string;
  slaDueAt: string;
  extraInfo?: string;
}): string {
  const cleanExtra = (params.extraInfo ?? '').trim().slice(0, 400);
  if (cleanExtra) return cleanExtra;
  const { caseNo, actorName, slaDueAt } = params;
  switch (params.eventType) {
    case 'escalation':
      return `มีการส่งต่อเคส ${caseNo} มายังทีมของคุณ`;
    case 'mention':
      return `${actorName} ได้แท็กทีมหรือผู้ร่วมงานในเคส ${caseNo}`;
    case 'sla_due':
      return slaDueAt
        ? `เคส ${caseNo} ถึงกำหนด SLA ตามเวลาที่ตั้งไว้แล้ว (${slaDueAt})`
        : `เคส ${caseNo} ถึงกำหนด SLA แล้ว`;
    case 'sla_overdue':
      return slaDueAt
        ? `เคส ${caseNo} เกินกำหนด SLA แล้ว (${slaDueAt}) กรุณาเร่งตรวจสอบ`
        : `เคส ${caseNo} เกินกำหนด SLA แล้ว กรุณาเร่งตรวจสอบ`;
    case 'case_created':
      return `${actorName} เปิดเคสใหม่ ${caseNo} เข้าทีม`;
    case 'escalation_outcome':
      return `อัปเดตผลการส่งต่อเคส ${caseNo}`;
    case 'note_added':
      return `${actorName} บันทึก Internal Note ใหม่ในเคส ${caseNo}`;
    case 'case_status_changed':
      return `${actorName} ปรับสถานะเคส ${caseNo}`;
  }
}

export function getWebhookEventColor(eventType: WebhookEventType): {
  hex: string;
  int: number;
  larkTemplate: string;
} {
  switch (eventType) {
    case 'escalation':
      return { hex: '#4338ca', int: 0x4338ca, larkTemplate: 'indigo' };
    case 'mention':
      return { hex: '#2563eb', int: 0x2563eb, larkTemplate: 'blue' };
    case 'sla_due':
      return { hex: '#d97706', int: 0xd97706, larkTemplate: 'orange' };
    case 'sla_overdue':
      return { hex: '#dc2626', int: 0xdc2626, larkTemplate: 'red' };
    case 'case_created':
      return { hex: '#0d9488', int: 0x0d9488, larkTemplate: 'turquoise' };
    case 'escalation_outcome':
      return { hex: '#7c3aed', int: 0x7c3aed, larkTemplate: 'purple' };
    case 'note_added':
      return { hex: '#0284c7', int: 0x0284c7, larkTemplate: 'wathet' };
    case 'case_status_changed':
      return { hex: '#059669', int: 0x059669, larkTemplate: 'green' };
  }
}

export function buildLarkInteractiveCardObject(data: WebhookPayloadInput): Record<string, unknown> {
  const color = getWebhookEventColor(data.eventType);
  const timestamp = new Date().toISOString();

  const fields: Array<{ is_short: boolean; text: { tag: 'lark_md'; content: string } }> = [
    {
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**เลขเคส**\n${escapeLarkMd(data.caseNo)}`,
      },
    },
  ];
  if (data.actorName) {
    fields.push({
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**ผู้ดำเนินการ**\n${escapeLarkMd(data.actorName)}`,
      },
    });
  }
  if (data.slaDueAt) {
    fields.push({
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**กำหนด SLA**\n${escapeLarkMd(data.slaDueAt)}`,
      },
    });
  }
  if (data.issueSummary) {
    fields.push({
      is_short: false,
      text: {
        tag: 'lark_md',
        content: `**หัวข้อปัญหา**\n${escapeLarkMd(data.issueSummary.slice(0, 300))}`,
      },
    });
  }

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: escapeLarkMd(data.message.slice(0, 1500)),
      },
    },
    {
      tag: 'div',
      fields,
    },
  ];

  if (data.notePreview) {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `**หมายเหตุ / รายละเอียด**\n${escapeLarkMd(data.notePreview.slice(0, 1000))}`,
        },
      }
    );
  }

  if (data.caseUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: 'เปิดดูเคสในระบบ',
          },
          type: 'primary',
          url: data.caseUrl,
        },
      ],
    });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `CRM Desk · ${data.isTest ? 'ข้อความทดสอบ' : data.eventType} · ${timestamp}`,
      },
    ],
  });

  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    header: {
      template: color.larkTemplate,
      title: {
        tag: 'plain_text',
        content: `${data.title} · ${data.caseNo}`.slice(0, 120),
      },
    },
    elements,
  };
}

export function buildCaseWebhookPayload(
  targetUrl: URL,
  data: WebhookPayloadInput,
  larkSignature?: LarkWebhookSignature | null
): Record<string, unknown> {
  const platform = detectWebhookPlatform(targetUrl);
  const color = getWebhookEventColor(data.eventType);
  const timestamp = new Date().toISOString();

  const lines = [
    `เคส: ${data.caseNo}${data.issueSummary ? ` — ${data.issueSummary}` : ''}`,
    ...(data.actorName ? [`ผู้ดำเนินการ: ${data.actorName}`] : []),
    ...(data.slaDueAt ? [`กำหนด SLA: ${data.slaDueAt}`] : []),
    ...(data.notePreview ? [`รายละเอียด: ${data.notePreview}`] : []),
    ...(data.caseUrl ? [`ลิงก์เคส: ${data.caseUrl}`] : []),
  ];
  const fullBody = [data.title, data.message, ...lines].filter(Boolean).join('\n');

  if (platform === 'lark') {
    return {
      ...(larkSignature ? { timestamp: larkSignature.timestamp, sign: larkSignature.sign } : {}),
      msg_type: 'interactive',
      card: buildLarkInteractiveCardObject(data),
    };
  }

  if (platform === 'discord') {
    return {
      username: 'CRM Desk',
      content: `**${data.title}**`,
      embeds: [
        {
          title: `${data.caseNo}${data.issueSummary ? ` — ${data.issueSummary}` : ''}`.slice(0, 250),
          description: data.message.slice(0, 1500),
          url: data.caseUrl || undefined,
          color: color.int,
          fields: [
            ...(data.actorName ? [{ name: 'ผู้ดำเนินการ', value: data.actorName, inline: true }] : []),
            ...(data.slaDueAt ? [{ name: 'กำหนด SLA', value: data.slaDueAt, inline: true }] : []),
            ...(data.notePreview ? [{ name: 'หมายเหตุ', value: data.notePreview.slice(0, 1000), inline: false }] : []),
          ],
          timestamp,
        },
      ],
    };
  }

  if (platform === 'slack') {
    return {
      text: `${data.title}: ${data.caseNo}`,
      attachments: [
        {
          color: color.hex,
          title: `${data.title} — ${data.caseNo}`,
          title_link: data.caseUrl || undefined,
          text: [data.message, ...lines].filter(Boolean).join('\n'),
        },
      ],
    };
  }

  if (platform === 'google_chat') {
    return {
      text: `*${data.title}*\n${[data.message, ...lines].filter(Boolean).join('\n')}`,
    };
  }

  return {
    event: data.isTest ? 'test' : data.eventType,
    title: data.title,
    message: data.message,
    text: fullBody,
    case_id: data.caseId,
    case_no: data.caseNo,
    case_url: data.caseUrl || null,
    issue_summary: data.issueSummary,
    sla_due_at: data.slaDueAt || null,
    actor_name: data.actorName || null,
    note_preview: data.notePreview || null,
    timestamp,
  };
}

export function getAnnouncementSeverityMeta(severity: AnnouncementSeverity): {
  hex: string;
  int: number;
  larkTemplate: string;
  larkTagColor: string;
  larkFontColor: string;
  larkButtonType: 'danger' | 'primary';
  label: string;
  shortTag: string;
  bannerLine: string;
  emoji: string;
} {
  switch (severity) {
    case 'critical':
      return {
        hex: '#be123c',
        int: 0xbe123c,
        larkTemplate: 'carmine',
        larkTagColor: 'blue',
        larkFontColor: 'red',
        larkButtonType: 'danger',
        label: 'วิกฤต / อันตรายเร่งด่วน',
        shortTag: 'วิกฤต · อันตราย',
        bannerLine: '🔴🔵 ประกาศด่วนระดับวิกฤต (ต้องดำเนินการทันที)',
        emoji: '🚨',
      };
    case 'warning':
      return {
        hex: '#eab308',
        int: 0xeab308,
        larkTemplate: 'yellow',
        larkTagColor: 'orange',
        larkFontColor: 'orange',
        larkButtonType: 'primary',
        label: 'เฝ้าระวัง / ปรับปรุงระบบ',
        shortTag: 'เฝ้าระวัง',
        bannerLine: '🟡 ประกาศเฝ้าระวังและติดตามสถานการณ์',
        emoji: '⚠️',
      };
    case 'info':
      return {
        hex: '#8b5cf6',
        int: 0x8b5cf6,
        larkTemplate: 'violet',
        larkTagColor: 'turquoise',
        larkFontColor: 'violet',
        larkButtonType: 'primary',
        label: 'ประกาศทีมทั่วไป',
        shortTag: 'ประกาศทั่วไป',
        bannerLine: '🟣 แถบประกาศข่าวสารประจำทีม',
        emoji: '📢',
      };
  }
}

export function buildAnnouncementLarkCardObject(
  data: AnnouncementWebhookPayloadInput
): Record<string, unknown> {
  const sev = getAnnouncementSeverityMeta(data.severity);
  const timestamp = new Date().toISOString();
  const safeTitle = escapeLarkMd(data.title.slice(0, 140));
  const safeMessage = escapeLarkMd(data.message.slice(0, 2000));
  const safeScope = escapeLarkMd(data.scopeTeamName || 'ทุกทีม (Global)');
  const safeActor = escapeLarkMd(data.actorName || 'หัวหน้าทีม / Admin');

  const fields: Array<{ is_short: boolean; text: { tag: 'lark_md'; content: string } }> = [
    {
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**ระดับประกาศ**\n<font color='${sev.larkFontColor}'>**${sev.label}**</font>`,
      },
    },
    {
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**กลุ่มเป้าหมาย**\n<font color='blue'>**${safeScope}**</font>`,
      },
    },
    {
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**ประกาศโดย**\n${safeActor}`,
      },
    },
  ];

  if (data.expiresAt) {
    fields.push({
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**แสดงถึงวันที่**\n<font color='${sev.larkFontColor}'>**${escapeLarkMd(data.expiresAt)}**</font>`,
      },
    });
  }

  if (data.referenceCaseNo) {
    fields.push({
      is_short: true,
      text: {
        tag: 'lark_md',
        content: `**เลขเคสอ้างอิง**\n<font color='blue'>**${escapeLarkMd(data.referenceCaseNo)}**</font>`,
      },
    });
  }

  const topBannerMarkup =
    data.severity === 'critical'
      ? `<font color='red'>**🔴 ประกาศด่วนระดับวิกฤต**</font> · <font color='blue'>**🔵 ต้องดำเนินการทันที**</font>`
      : `<font color='${sev.larkFontColor}'>**${sev.bannerLine}**</font>`;

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `${topBannerMarkup}\n**หัวข้อ:** **${safeTitle}**`,
      },
    },
    { tag: 'hr' },
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: safeMessage,
      },
    },
    {
      tag: 'div',
      fields,
    },
  ];

  if (data.actionGuide) {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `<font color='${sev.larkFontColor}'>**📋 สคริปต์แนะนำสำหรับแจ้งร้านค้า**</font>\n${escapeLarkMd(data.actionGuide.slice(0, 1000))}`,
        },
      }
    );
  }

  if (data.referenceCaseUrl) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: 'เปิดเคสอ้างอิงในระบบ',
          },
          type: sev.larkButtonType,
          url: data.referenceCaseUrl,
        },
      ],
    });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `CRM Desk · แถบประกาศสำคัญประจำวันของทีม · ${data.isTest ? 'ข้อความทดสอบ' : data.announcementId || 'announcement'} · ${timestamp}`,
      },
    ],
  });

  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    header: {
      template: sev.larkTemplate,
      title: {
        tag: 'plain_text',
        content: `${sev.emoji} ${sev.label} · ${data.title}`.slice(0, 120),
      },
      text_tag_list: [
        {
          tag: 'text_tag',
          text: {
            tag: 'plain_text',
            content: sev.shortTag,
          },
          color: sev.larkTagColor,
        },
      ],
    },
    elements,
  };
}

export function buildAnnouncementWebhookPayload(
  targetUrl: URL,
  data: AnnouncementWebhookPayloadInput,
  larkSignature?: LarkWebhookSignature | null
): Record<string, unknown> {
  const platform = detectWebhookPlatform(targetUrl);
  const sev = getAnnouncementSeverityMeta(data.severity);
  const timestamp = new Date().toISOString();

  const lines = [
    `หัวข้อ: ${data.title}`,
    `รายละเอียด: ${data.message}`,
    `ระดับความสำคัญ: ${sev.label}`,
    `กลุ่มเป้าหมาย: ${data.scopeTeamName || 'ทุกทีม (Global)'}`,
    ...(data.actorName ? [`ประกาศโดย: ${data.actorName}`] : []),
    ...(data.expiresAt ? [`แสดงถึงวันที่: ${data.expiresAt}`] : []),
    ...(data.referenceCaseNo ? [`เลขเคสอ้างอิง: ${data.referenceCaseNo}`] : []),
    ...(data.actionGuide ? [`สคริปต์แจ้งร้านค้า: ${data.actionGuide}`] : []),
    ...(data.referenceCaseUrl ? [`ลิงก์อ้างอิง: ${data.referenceCaseUrl}`] : []),
  ];

  if (platform === 'lark') {
    return {
      ...(larkSignature ? { timestamp: larkSignature.timestamp, sign: larkSignature.sign } : {}),
      msg_type: 'interactive',
      card: buildAnnouncementLarkCardObject(data),
    };
  }

  if (platform === 'discord') {
    return {
      username: 'CRM Desk · ประกาศทีม',
      content: `**${sev.label}: ${data.title}**`,
      embeds: [
        {
          title: data.title.slice(0, 250),
          description: data.message.slice(0, 1500),
          url: data.referenceCaseUrl || undefined,
          color: sev.int,
          fields: [
            { name: 'กลุ่มเป้าหมาย', value: data.scopeTeamName || 'ทุกทีม (Global)', inline: true },
            ...(data.actorName ? [{ name: 'ประกาศโดย', value: data.actorName, inline: true }] : []),
            ...(data.actionGuide ? [{ name: 'สคริปต์แจ้งร้านค้า', value: data.actionGuide.slice(0, 1000), inline: false }] : []),
          ],
          timestamp,
        },
      ],
    };
  }

  if (platform === 'slack') {
    return {
      text: `${sev.label}: ${data.title}`,
      attachments: [
        {
          color: sev.hex,
          title: data.title,
          title_link: data.referenceCaseUrl || undefined,
          text: lines.join('\n'),
        },
      ],
    };
  }

  if (platform === 'google_chat') {
    return {
      text: `*${sev.label}: ${data.title}*\n${lines.slice(1).join('\n')}`,
    };
  }

  return {
    event: data.isTest ? 'announcement_test' : 'team_announcement',
    announcement_id: data.announcementId,
    severity: data.severity,
    severity_label: sev.label,
    title: data.title,
    message: data.message,
    scope_team_name: data.scopeTeamName,
    reference_case_no: data.referenceCaseNo || null,
    reference_case_url: data.referenceCaseUrl || null,
    action_guide: data.actionGuide || null,
    expires_at: data.expiresAt || null,
    actor_name: data.actorName || null,
    text: lines.join('\n'),
    timestamp,
  };
}

export function extractWebhookBodyError(respText: string, platform: WebhookPlatform): string | null {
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
