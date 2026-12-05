import { auth } from './firebase.ts';
import type {
  FaqAiAssistRequest,
  FaqAiAssistResponse,
  FaqItem,
  FaqTone,
} from '../types.ts';

export const DEFAULT_FAQ_CATEGORIES = [
  'การชำระเงิน / คืนเงิน',
  'จัดส่ง / ติดตามพัสดุ',
  'บัญชีร้านค้า / เข้าสู่ระบบ',
  'โปรโมชั่น / คูปอง',
  'การรับประกัน / เคลม',
  'นโยบายและขั้นตอนทั่วไป',
] as const;

export const FAQ_CATEGORIES = DEFAULT_FAQ_CATEGORIES;

export const FAQ_TONE_OPTIONS: Array<{
  id: FaqTone;
  label: string;
  hint: string;
}> = [
  {
    id: 'official_chat',
    label: 'ตอบผ่าน Chat (ออฟฟิเชียล)',
    hint: 'ปรับคำเข้าเนื้อหาทันที คงความหมายเดิม แทนตัวเองว่า "แอดมิน" และลงท้าย "ค่ะ/นะคะ" เหมาะสำหรับ LINE OA / Inbox',
  },
  {
    id: 'official_comment',
    label: 'ตอบผ่าน Comment (ออฟฟิเชียล)',
    hint: 'ปรับคำกระชับเข้าเนื้อหาทันที แทนตัวเองว่า "แอดมิน" ลงท้าย "ค่ะ/นะคะ" และไม่ขอข้อมูลส่วนตัวบนคอมเมนต์สาธารณะ',
  },
];

export interface StarterFaqSeed {
  title: string;
  category: string;
  tags: string[];
  master_answer: string;
  key_facts: string;
  internal_note: string;
  is_pinned: boolean;
}

export const STARTER_FAQ_SEEDS: StarterFaqSeed[] = [
  {
    title: 'ขอคืนเงิน / ยกเลิกคำสั่งซื้อ ใช้เวลากี่วัน',
    category: 'การชำระเงิน / คืนเงิน',
    tags: ['คืนเงิน', 'ยกเลิกออเดอร์', 'refund', 'บัตรเครดิต', 'โอนเงิน'],
    master_answer:
      'กรณีคำสั่งซื้อถูกยกเลิกเรียบร้อยแล้ว ระบบจะดำเนินการคืนเงินเข้าช่องทางที่ลูกค้าชำระเข้ามาโดยอัตโนมัติ โดยการโอนผ่านบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา 3-5 วันทำการ และบัตรเครดิต/เดบิตใช้เวลา 7-14 วันทำการ (ขึ้นอยู่กับรอบบิลของธนาคารผู้ออกบัตร)',
    key_facts: 'โอน/พร้อมเพย์: 3-5 วันทำการ | บัตรเครดิต/เดบิต: 7-14 วันทำการ (ตามรอบบิลธนาคาร)',
    internal_note: 'ตรวจสอบสถานะในหน้า Finance ว่าขึ้น Cancelled/Refunded ก่อนตอบ หากเกินกำหนดให้ส่งต่อทีมการเงินตรวจสอบเลขอ้างอิงสลิป',
    is_pinned: true,
  },
  {
    title: 'ติดตามสถานะพัสดุ / พัสดุค้างส่งเกินกำหนด',
    category: 'จัดส่ง / ติดตามพัสดุ',
    tags: ['ติดตามพัสดุ', 'เลขแทร็ก', 'ของยังไม่ถึง', 'ขนส่งล่าช้า'],
    master_answer:
      'การจัดส่งมาตรฐานในกรุงเทพฯ และปริมณฑลใช้เวลา 1-2 วันทำการ และต่างจังหวัด 2-4 วันทำการ หากเกินระยะเวลาดังกล่าว รบกวนแจ้งหมายเลขคำสั่งซื้อหรือเลขพัสดุ เพื่อให้แอดมินประสานงานติดตามกับทางขนส่งให้โดยเร็วที่สุดนะคะ',
    key_facts: 'กทม.-ปริมณฑล: 1-2 วันทำการ | ต่างจังหวัด: 2-4 วันทำการ',
    internal_note: 'หากสถานะขนส่งค้างเกิน 48 ชั่วโมง ให้เปิดเคสติดตามขนส่งและอัปเดต SLA ในระบบไม่เกิน 24 ชั่วโมง',
    is_pinned: true,
  },
  {
    title: 'ขอออกใบกำกับภาษีเต็มรูปแบบ (ย้อนหลัง / เปลี่ยนข้อมูล)',
    category: 'การชำระเงิน / คืนเงิน',
    tags: ['ใบกำกับภาษี', 'e-Tax', 'VAT', 'ออกใบเสร็จ'],
    master_answer:
      'ลูกค้าสามารถขอออกใบกำกับภาษีเต็มรูปแบบได้ภายในเดือนที่ทำการสั่งซื้อ โดยแจ้งหมายเลขคำสั่งซื้อ ชื่อ-ที่อยู่ เลขประจำตัวผู้เสียภาษี 13 หลัก และอีเมลสำหรับรับเอกสาร e-Tax Invoice ทั้งนี้ระบบไม่สามารถออกใบกำกับภาษีย้อนหลังข้ามเดือนได้ค่ะ',
    key_facts: 'ต้องขอภายในเดือนที่สั่งซื้อเท่านั้น | ใช้เลขผู้เสียภาษี 13 หลัก | ส่งทาง e-Tax Invoice',
    internal_note: 'ห้ามรับปากออกย้อนหลังข้ามเดือนเด็ดขาด ให้ตรวจวันที่ชำระเงินในระบบก่อนทุกครั้ง',
    is_pinned: false,
  },
  {
    title: 'ลืมรหัสผ่าน / เข้าสู่ระบบร้านค้าไม่ได้',
    category: 'บัญชีร้านค้า / เข้าสู่ระบบ',
    tags: ['ลืมรหัสผ่าน', 'เข้าสู่ระบบไม่ได้', 'OTP', 'ล็อกอิน'],
    master_answer:
      'หากไม่สามารถเข้าสู่ระบบได้ แอดมินแนะนำกดปุ่ม "ลืมรหัสผ่าน" ที่หน้าเข้าสู่ระบบเพื่อรับรหัส OTP ยืนยันตัวตนผ่านเบอร์โทรหรืออีเมลที่ผูกไว้ หากยังไม่ได้รับ OTP ภายใน 3 นาที รบกวนแจ้งรหัสร้านค้าหรืออีเมลเพื่อให้แอดมินตรวจสอบสถานะบัญชีให้ทันทีค่ะ',
    key_facts: 'รอ OTP ไม่เกิน 3 นาที | ห้ามขอรหัสผ่านจากลูกค้าโดยเด็ดขาด',
    internal_note: 'ตรวจสอบว่าบัญชีถูกระงับชั่วคราวหรือกรอกรหัสผิดเกิน 5 ครั้งหรือไม่ก่อนรีเซ็ต',
    is_pinned: false,
  },
  {
    title: 'เงื่อนไขการเปลี่ยน / เคลมสินค้าชำรุดหรือได้รับไม่ครบ',
    category: 'การรับประกัน / เคลม',
    tags: ['เคลมสินค้า', 'ของพัง', 'ส่งผิด', 'ของไม่ครบ', 'วิดีโอแกะกล่อง'],
    master_answer:
      'หากสินค้าชำรุด เสียหาย หรือได้รับไม่ครบ สามารถแจ้งเคลมได้ภายใน 7 วันนับจากวันที่ได้รับสินค้า โดยรบกวนส่งหมายเลขคำสั่งซื้อ ภาพถ่ายสินค้า และวิดีโอขณะเปิดกล่องพัสดุโดยไม่ตัดต่อ เพื่อให้เจ้าหน้าที่ตรวจสอบและจัดส่งสินค้าทดแทนให้ภายใน 2-3 วันทำการหลังอนุมัติ',
    key_facts: 'แจ้งเคลมภายใน 7 วันหลังรับสินค้า | ต้องมีภาพถ่ายและวิดีโอขณะแกะกล่อง | จัดส่งทดแทนภายใน 2-3 วันทำการหลังอนุมัติ',
    internal_note: 'กรณีร้านค้าหรือขนส่งทำเสียหายชัดเจนแต่ไม่มีวิดีโอ ให้ปรึกษา TL พิจารณาอนุมัติเป็นรายกรณี',
    is_pinned: false,
  },
];

export function parseFaqTagsInput(raw: string): string[] {
  const parts = raw
    .split(/[,|\n]+/)
    .map((item) => item.trim().slice(0, 60))
    .filter((item) => item.length > 0);
  return Array.from(new Set(parts)).slice(0, 12);
}

export function parseFaqCategoriesInput(raw: string): string[] {
  const parts = raw
    .split(/[\n,]+/)
    .map((item) => item.trim().slice(0, 80))
    .filter((item) => item.length > 0);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

export async function requestFaqAiAssist(
  payload: Omit<FaqAiAssistRequest, 'faqs'> & { faqs: FaqItem[] }
): Promise<FaqAiAssistResponse> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }

  const activeFaqs = payload.faqs
    .filter((item) => !item.is_archived)
    .slice(0, 80)
    .map((item) => ({
      id: item.id,
      title: item.title,
      category: item.category,
      tags: item.tags,
      master_answer: item.master_answer,
      key_facts: item.key_facts,
    }));

  if (payload.mode === 'rephrase' && activeFaqs.length === 0) {
    throw new Error('ยังไม่มีข้อมูล FAQ ที่เปิดใช้งานในคลัง กรุณาเพิ่มข้อมูล FAQ ก่อนปรับสำนวน');
  }

  const idToken = await user.getIdToken();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);

  let resp: Response;
  try {
    resp = await fetch('/api/faq/ai-assist', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: payload.mode,
        customerQuery: payload.customerQuery,
        selectedFaqId: payload.selectedFaqId,
        currentDraftText: payload.currentDraftText,
        tone: payload.tone,
        variationSeed: payload.variationSeed,
        faqs: activeFaqs,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('ผู้ช่วย AI ใช้เวลาประมวลผลนานเกินกำหนด กรุณาลองใหม่อีกครั้ง');
    }
    throw new Error('ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ผู้ช่วย AI ได้ กรุณาตรวจสอบการเชื่อมต่อและลองใหม่');
  } finally {
    clearTimeout(timeoutId);
  }

  if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
    throw new Error(
      'เซสชันการเชื่อมต่อกับเซิร์ฟเวอร์หมดอายุชั่วคราว กรุณารีเฟรชหน้าเว็บ (Refresh) แล้วลองใหม่อีกครั้ง'
    );
  }

  const rawText = await resp.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(rawText || '{}') as Record<string, unknown>;
  } catch {
    if (resp.status === 405) {
      throw new Error(
        'ไม่สามารถใช้งานผู้ช่วย AI ได้ (HTTP 405) — ปลายทางไม่รองรับคำขอ API ในโหมดนี้ กรุณารีเฟรชหน้าเว็บหรือตรวจสอบว่ากำลังใช้งานผ่านเซิร์ฟเวอร์ Node.js'
      );
    }
    const trimmed = rawText.trimStart();
    if (trimmed.startsWith('<')) {
      if (/Starting Server/i.test(rawText)) {
        throw new Error('เซิร์ฟเวอร์กำลังเริ่มระบบใหม่ชั่วคราว กรุณารอสักครู่แล้วกดลองใหม่อีกครั้ง');
      }
      if (/403 Forbidden/i.test(rawText)) {
        throw new Error('บัญชีของคุณยังไม่มีสิทธิ์เข้าถึงผู้ช่วย AI หรือเซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
      }
      throw new Error(
        `ระบบตอบกลับเป็นหน้าเว็บแทนข้อมูล API (HTTP ${resp.status}) กรุณารีเฟรชหน้าจอแล้วลองใหม่อีกครั้ง`
      );
    }
    throw new Error(`ไม่สามารถประมวลผลคำตอบจากผู้ช่วย AI ได้ (HTTP ${resp.status})`);
  }

  if (!resp.ok) {
    if (resp.status === 405 && !(typeof parsed.error === 'string' && parsed.error)) {
      throw new Error(
        'ไม่สามารถใช้งานผู้ช่วย AI ได้ (HTTP 405) — ปลายทางไม่รองรับคำขอ API ในโหมดนี้ กรุณารีเฟรชหน้าเว็บหรือตรวจสอบว่ากำลังใช้งานผ่านเซิร์ฟเวอร์ Node.js'
      );
    }
    const errMsg =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `ไม่สามารถใช้งานผู้ช่วย AI ได้ (HTTP ${resp.status})`;
    throw new Error(errMsg);
  }

  const matchedFaqIds = Array.isArray(parsed.matchedFaqIds)
    ? parsed.matchedFaqIds.filter((id): id is string => typeof id === 'string')
    : [];
  const unverifiedTopics = Array.isArray(parsed.unverifiedTopics)
    ? parsed.unverifiedTopics.filter((item): item is string => typeof item === 'string')
    : [];
  const missingInfoNote = typeof parsed.missingInfoNote === 'string' ? parsed.missingInfoNote : '';

  return {
    matchedFaqIds,
    replyText: typeof parsed.replyText === 'string' ? parsed.replyText : '',
    preservedFacts: Array.isArray(parsed.preservedFacts)
      ? parsed.preservedFacts.filter((item): item is string => typeof item === 'string')
      : [],
    missingInfoNote,
    hasUnverifiedInfo:
      typeof parsed.hasUnverifiedInfo === 'boolean'
        ? parsed.hasUnverifiedInfo
        : matchedFaqIds.length === 0 || unverifiedTopics.length > 0 || Boolean(missingInfoNote),
    unverifiedTopics,
  };
}
