import type { FaqAiAssistResponse, FaqItem, FaqTone } from '../types.ts';

export type FaqAssistSource = 'instant_free' | 'gemini_ai';

export interface InstantFaqMatch {
  faq: FaqItem;
  score: number;
  matchedTerms: string[];
}

export interface InstantFaqAssistOutput extends FaqAiAssistResponse {
  source: 'instant_free';
  confidence: 'high' | 'partial' | 'none';
  matchedTerms: string[];
}

const THAI_STOP_WORDS = new Set([
  'ครับ',
  'ค่ะ',
  'นะคะ',
  'นะครับ',
  'นะ',
  'คะ',
  'ไหม',
  'มั้ย',
  'หรือ',
  'และ',
  'กับ',
  'ที่',
  'ใน',
  'ของ',
  'ได้',
  'ไม่',
  'มี',
  'เป็น',
  'การ',
  'ความ',
  'ให้',
  'ขอ',
  'สอบถาม',
  'หน่อย',
  'รบกวน',
  'ลูกค้า',
  'ถาม',
  'ว่า',
  'แอดมิน',
  'สวัสดี',
  'ขอบคุณ',
  'เรื่อง',
  'กรณี',
  'ถ้า',
  'หาก',
  'ต้อง',
  'ทำ',
  'ยังไง',
  'อย่างไร',
  'กี่',
  'วัน',
  'แล้ว',
  'ยัง',
  'เลย',
  'มาก',
  'ค่ะ?',
  'ไหมคะ',
  'ได้ไหม',
  'ได้มั้ย',
  'กี่วัน',
]);

const THAI_SYNONYM_GROUPS: string[][] = [
  ['คืนเงิน', 'refund', 'โอนคืน', 'เงินคืน', 'ยกเลิกออเดอร์', 'ยกเลิกคำสั่งซื้อ'],
  ['พัสดุ', 'ขนส่ง', 'จัดส่ง', 'ส่งของ', 'เลขแทร็ก', 'tracking', 'ติดตามพัสดุ', 'ของยังไม่ถึง', 'ล่าช้า'],
  ['ใบกำกับภาษี', 'ใบเสร็จ', 'etax', 'e-tax', 'vat', 'ภาษี'],
  ['เข้าสู่ระบบ', 'ล็อกอิน', 'login', 'รหัสผ่าน', 'ลืมรหัส', 'otp', 'บัญชี'],
  ['เคลม', 'ชำรุด', 'เสียหาย', 'ของพัง', 'ส่งผิด', 'ไม่ครบ', 'เปลี่ยนสินค้า', 'รับประกัน'],
  ['คูปอง', 'ส่วนลด', 'โปรโมชั่น', 'โปรโมชัน', 'โค้ด', 'promo'],
  ['โอนเงิน', 'ชำระเงิน', 'จ่ายเงิน', 'บัตรเครดิต', 'พร้อมเพย์', 'promptpay', 'สลิป'],
];

function normalizeSearchText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s./_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function segmentWords(text: string): string[] {
  const normalized = normalizeSearchText(text);
  if (!normalized) return [];

  const tokens: string[] = [];
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale: string,
        opts: { granularity: string }
      ) => { segment: (input: string) => Iterable<{ segment: string; isWordLike?: boolean }> };
    }
  ).Segmenter;

  if (typeof SegmenterCtor === 'function') {
    const segmenter = new SegmenterCtor('th', { granularity: 'word' });
    for (const part of segmenter.segment(normalized)) {
      const seg = part.segment.trim();
      if (!seg) continue;
      if (part.isWordLike === false) continue;
      if (seg.length >= 2 && !THAI_STOP_WORDS.has(seg)) {
        tokens.push(seg);
      }
    }
  } else {
    for (const part of normalized.split(/[\s,/|()_-]+/)) {
      const seg = part.trim();
      if (seg.length >= 2 && !THAI_STOP_WORDS.has(seg)) {
        tokens.push(seg);
      }
    }
  }

  return Array.from(new Set(tokens));
}

function expandQueryWithSynonyms(queryNormalized: string, queryTokens: string[]): Set<string> {
  const expanded = new Set<string>(queryTokens);
  for (const group of THAI_SYNONYM_GROUPS) {
    const matchedInGroup = group.some(
      (term) => queryNormalized.includes(term) || queryTokens.includes(term)
    );
    if (matchedInGroup) {
      for (const term of group) {
        expanded.add(term);
      }
    }
  }
  return expanded;
}

/**
 * Scores and finds all relevant active FAQs for a customer query (supports multi-question messages).
 */
export function findMatchingFaqs(customerQuery: string, faqs: FaqItem[]): InstantFaqMatch[] {
  const activeFaqs = faqs.filter((item) => !item.is_archived);
  const queryNorm = normalizeSearchText(customerQuery);
  if (!queryNorm || activeFaqs.length === 0) return [];

  const queryTokens = segmentWords(customerQuery);
  const expandedTerms = expandQueryWithSynonyms(queryNorm, queryTokens);

  const scored: InstantFaqMatch[] = [];
  const queryTokenSet = new Set(queryTokens);

  for (const faq of activeFaqs) {
    const titleNorm = normalizeSearchText(faq.title);
    const catNorm = normalizeSearchText(faq.category);
    const answerNorm = normalizeSearchText(faq.master_answer);
    const factsNorm = normalizeSearchText(faq.key_facts);
    const tagsNorm = faq.tags.map((t) => normalizeSearchText(t)).filter(Boolean);

    let score = 0;
    let titleOrTagScore = 0;
    const matchedTerms = new Set<string>();
    const titleOrTagMatchedTerms = new Set<string>();

    // 1. Direct tag matches (highest precision)
    for (const tag of tagsNorm) {
      if (!tag) continue;
      if (queryNorm.includes(tag)) {
        score += 14;
        titleOrTagScore += 14;
        matchedTerms.add(tag);
        titleOrTagMatchedTerms.add(tag);
      } else {
        const tagWords = segmentWords(tag);
        const perWordPts = tagWords.length > 1 ? 3 : 6;
        for (const tw of tagWords) {
          if (queryTokenSet.has(tw) || (expandedTerms.has(tw) && tw.length >= 4)) {
            score += perWordPts;
            titleOrTagScore += perWordPts;
            matchedTerms.add(tw);
            if (queryTokenSet.has(tw)) titleOrTagMatchedTerms.add(tw);
          }
        }
      }
    }

    // 2. Title & category matches
    const titleWords = segmentWords(faq.title);
    let titleHitCount = 0;
    for (const tw of titleWords) {
      if (queryTokenSet.has(tw) || (tw.length >= 4 && queryNorm.includes(tw)) || expandedTerms.has(tw)) {
        titleHitCount += 1;
        const pts = tw.length >= 4 ? 7 : 3.5;
        score += pts;
        titleOrTagScore += pts;
        matchedTerms.add(tw);
        titleOrTagMatchedTerms.add(tw);
      }
    }
    if (titleHitCount >= 2) {
      score += 4;
      titleOrTagScore += 4;
    }

    const catWords = segmentWords(faq.category);
    for (const cw of catWords) {
      if (queryTokenSet.has(cw) || (cw.length >= 4 && queryNorm.includes(cw))) {
        score += 4;
        titleOrTagScore += 4;
        matchedTerms.add(cw);
        titleOrTagMatchedTerms.add(cw);
      }
    }

    // 3. Key facts & master answer matches
    for (const qt of expandedTerms) {
      if (qt.length < 3) continue;
      const isOriginalToken = queryTokenSet.has(qt) || (qt.length >= 4 && queryNorm.includes(qt));
      if (titleNorm.includes(qt) && (isOriginalToken || qt.length >= 4)) {
        const pts = isOriginalToken ? 5 : 2.5;
        score += pts;
        titleOrTagScore += pts;
        matchedTerms.add(qt);
        if (isOriginalToken) titleOrTagMatchedTerms.add(qt);
      }
      if (factsNorm.includes(qt)) {
        score += isOriginalToken ? 3.5 : 1.5;
        matchedTerms.add(qt);
      }
      if (answerNorm.includes(qt)) {
        score += isOriginalToken ? 2.5 : 1;
        matchedTerms.add(qt);
      }
      if (catNorm.includes(qt)) {
        score += 1.5;
      }
    }

    if (score >= 8.5 && titleOrTagScore >= 6 && matchedTerms.size >= 1) {
      scored.push({
        faq,
        score,
        matchedTerms: Array.from(
          titleOrTagMatchedTerms.size > 0 ? titleOrTagMatchedTerms : matchedTerms
        ).slice(0, 6),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.faq.is_pinned ? 1 : 0) - (a.faq.is_pinned ? 1 : 0));

  if (scored.length === 0) return [];

  const topScore = scored[0].score;
  const selected: InstantFaqMatch[] = [scored[0]];
  const coveredTerms = new Set(scored[0].matchedTerms);

  for (let i = 1; i < scored.length && selected.length < 3; i += 1) {
    const candidate = scored[i];
    const hasNewSignal = candidate.matchedTerms.some((t) => !coveredTerms.has(t));
    const strongEnough =
      candidate.score >= 12 || (candidate.score >= topScore * 0.45 && hasNewSignal);
    if (strongEnough && hasNewSignal) {
      selected.push(candidate);
      for (const t of candidate.matchedTerms) coveredTerms.add(t);
    }
  }

  return selected;
}

/**
 * Enforces company official CS persona ("แอดมิน") and Thai polite particles ("ค่ะ"/"นะคะ", never "ครับ").
 */
export function enforceOfficialAdminThaiPersona(text: string): string {
  return text
    .replace(/ครับ\s*\/\s*ค่ะ/g, 'ค่ะ')
    .replace(/ค่ะ\s*\/\s*ครับ/g, 'ค่ะ')
    .replace(/นะคะ\s*\/\s*นะครับ/g, 'นะคะ')
    .replace(/นะครับ\s*\/\s*นะคะ/g, 'นะคะ')
    .replace(/นะครับ/g, 'นะคะ')
    .replace(/ครับผม/g, 'ค่ะ')
    .replace(/ครับ/g, 'ค่ะ')
    .replace(/ทางบริษัทของเรา/g, 'แอดมิน')
    .replace(/ทางบริษัท/g, 'แอดมิน')
    .replace(/เจ้าหน้าที่ของเรา/g, 'แอดมิน')
    .replace(/ทีมงานของเรา/g, 'แอดมิน')
    .replace(/ทางเรา/g, 'แอดมิน')
    .replace(/(^|\s|ว่า|ที่)(?:ผม|กระผม|ดิฉัน)(?=\s|[ก-ฮ])/g, '$1แอดมิน')
    .replace(/เจ้าหน้าที่/g, 'แอดมิน')
    .replace(/แอดมิน(?:\s*(?:และ|กับ|หรือ)\s*แอดมิน)+/g, 'แอดมิน')
    .trim();
}

type ReplacementRule = [RegExp, string];

const PARAPHRASE_PALETTES: ReplacementRule[][] = [
  // Variant 0: Smooth natural CS wording
  [
    [/กรณีคำสั่งซื้อถูกยกเลิกเรียบร้อยแล้ว/g, 'เมื่อคำสั่งซื้อได้รับการยกเลิกสำเร็จแล้ว'],
    [/ระบบจะดำเนินการคืนเงินเข้าช่องทางที่ลูกค้าชำระเข้ามาโดยอัตโนมัติ/g, 'ระบบจะโอนยอดเงินคืนกลับเข้าช่องทางเดิมที่ชำระเข้ามาให้อัตโนมัติ'],
    [/โดยการโอนผ่านบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา/g, 'สำหรับการโอนเข้าบัญชีธนาคารหรือพร้อมเพย์จะใช้ระยะเวลา'],
    [/และบัตรเครดิต\/เดบิตใช้เวลา/g, 'ส่วนบัตรเครดิต/เดบิตจะใช้ระยะเวลา'],
    [/ขึ้นอยู่กับรอบบิลของธนาคารผู้ออกบัตร/g, 'ตามรอบตัดบิลของธนาคารเจ้าของบัตร'],
    [/การจัดส่งมาตรฐานใน/g, 'ระยะเวลาจัดส่งปกติในพื้นที่'],
    [/ใช้เวลา/g, 'จะใช้ระยะเวลาประมาณ'],
    [/หากเกินระยะเวลาดังกล่าว/g, 'หากเลยกำหนดระยะเวลานี้แล้ว'],
    [/ลูกค้าสามารถขอออก/g, 'สามารถแจ้งขอออก'],
    [/ภายในเดือนที่ทำการสั่งซื้อ/g, 'ได้ภายในเดือนเดียวกับที่สั่งซื้อ'],
    [/ทั้งนี้ระบบไม่สามารถ/g, 'โดยระบบจะยังไม่สามารถ'],
    [/หากไม่สามารถเข้าสู่ระบบได้/g, 'กรณีเข้าสู่ระบบไม่ได้'],
    [/แอดมินแนะนำกดปุ่ม/g, 'แนะนำให้กดเลือก'],
    [/หากสินค้าชำรุด เสียหาย หรือได้รับไม่ครบ/g, 'กรณีพบสินค้าเสียหาย ชำรุด หรือได้รับสินค้าไม่ครบ'],
    [/สามารถแจ้งเคลมได้ภายใน/g, 'ส่งเรื่องเคลมเข้ามาได้ภายใน'],
    [/โดยรบกวนส่ง/g, 'เพียงแนบ'],
    [/รบกวนแจ้ง/g, 'แจ้ง'],
    [/รบกวนส่ง/g, 'ส่ง'],
    [/เพื่อยืนยันตัวตนผ่าน/g, 'เพื่อรับรหัสยืนยันตัวตนทาง'],
    [/ดำเนินการ/g, 'จัดการ'],
    [/หมายเลขคำสั่งซื้อ/g, 'เลขออเดอร์'],
    [/โดยอัตโนมัติ/g, 'ให้อัตโนมัติ'],
    [/ตรวจสอบ/g, 'เช็กข้อมูล'],
  ],
  // Variant 1: Crisp & scannable phrasing
  [
    [/กรณีคำสั่งซื้อถูกยกเลิกเรียบร้อยแล้ว/g, 'หากคำสั่งซื้อยกเลิกเสร็จสมบูรณ์แล้ว'],
    [/ระบบจะดำเนินการคืนเงินเข้าช่องทางที่ลูกค้าชำระเข้ามาโดยอัตโนมัติ/g, 'ระบบจะทำรายการคืนเงินกลับทางช่องทางเดิมที่ชำระเงินไว้อัตโนมัติ'],
    [/โดยการโอนผ่านบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา/g, 'ช่องทางบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา'],
    [/และบัตรเครดิต\/เดบิตใช้เวลา/g, 'ส่วนบัตรเครดิตหรือเดบิตใช้เวลา'],
    [/ขึ้นอยู่กับรอบบิลของธนาคารผู้ออกบัตร/g, 'อาจแตกต่างตามรอบบิลของธนาคารผู้ออกบัตร'],
    [/การจัดส่งมาตรฐานใน/g, 'ปกติการจัดส่งในเขต'],
    [/หากเกินระยะเวลาดังกล่าว/g, 'ถ้าเกินกำหนดเวลาข้างต้น'],
    [/ลูกค้าสามารถขอออก/g, 'คุณลูกค้าขอออก'],
    [/ทั้งนี้ระบบไม่สามารถ/g, 'ทั้งนี้ยังไม่สามารถ'],
    [/แอดมินแนะนำกดปุ่ม/g, 'ให้กดที่เมนู'],
    [/หากสินค้าชำรุด เสียหาย หรือได้รับไม่ครบ/g, 'ถ้าสินค้ามีตำหนิ เสียหาย หรือได้ไม่ครบตามรายการ'],
    [/สามารถแจ้งเคลมได้ภายใน/g, 'แจ้งเรื่องเคลมได้ภายใน'],
    [/โดยรบกวนส่ง/g, 'กรุณาแนบ'],
    [/รบกวนแจ้ง/g, 'สามารถแจ้ง'],
    [/ประสานงานติดตาม/g, 'ติดตามสถานะ'],
    [/หลังอนุมัติ/g, 'หลังจากอนุมัติเคลม'],
    [/โดยเร็วที่สุด/g, 'โดยไว'],
    [/ตรวจสอบ/g, 'ตรวจเช็ก'],
    [/ที่ลูกค้าชำระเข้ามา/g, 'เดิมที่ลูกค้าชำระไว้'],
  ],
  // Variant 2: Polite structured alternative
  [
    [/กรณีคำสั่งซื้อถูกยกเลิกเรียบร้อยแล้ว/g, 'หลังคำสั่งซื้อถูกยกเลิกในระบบแล้ว'],
    [/ระบบจะดำเนินการคืนเงินเข้าช่องทางที่ลูกค้าชำระเข้ามาโดยอัตโนมัติ/g, 'ยอดเงินจะถูกโอนคืนเข้าช่องทางที่ชำระเข้ามาโดยอัตโนมัติ'],
    [/โดยการโอนผ่านบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา/g, 'กรณีโอนผ่านธนาคารหรือพร้อมเพย์รอรับเงินภายใน'],
    [/และบัตรเครดิต\/เดบิตใช้เวลา/g, 'และกรณีบัตรเครดิต/เดบิตภายใน'],
    [/การจัดส่งมาตรฐานใน/g, 'รอบจัดส่งมาตรฐานสำหรับ'],
    [/ใช้เวลา/g, 'จะใช้เวลา'],
    [/หากเกินระยะเวลาดังกล่าว/g, 'หากเลยเวลาดังกล่าวแล้วยังไม่ได้รับ'],
    [/ลูกค้าสามารถขอออก/g, 'แจ้งขอรับ'],
    [/ได้ภายในเดือนที่ทำการสั่งซื้อ/g, 'ได้ภายในเดือนที่ทำรายการสั่งซื้อ'],
    [/ทั้งนี้ระบบไม่สามารถ/g, 'แต่จะไม่สามารถ'],
    [/หากไม่สามารถเข้าสู่ระบบได้/g, 'ถ้าเข้าใช้งานระบบไม่ได้'],
    [/แอดมินแนะนำกดปุ่ม/g, 'ลองกดปุ่ม'],
    [/หากสินค้าชำรุด เสียหาย หรือได้รับไม่ครบ/g, 'หากได้รับสินค้าไม่ครบหรือสินค้ามีปัญหาชำรุด'],
    [/สามารถแจ้งเคลมได้ภายใน/g, 'ยื่นเรื่องเคลมได้ภายใน'],
    [/โดยรบกวนส่ง/g, 'โดยเตรียม'],
    [/รบกวนแจ้ง/g, 'ส่ง'],
    [/หมายเลขคำสั่งซื้อ/g, 'เลขคำสั่งซื้อ'],
    [/ทันทีค่ะ/g, 'ให้เลยนะคะ'],
    [/ตรวจสอบ/g, 'ช่วยเช็ก'],
  ],
  // Variant 3: Fresh concise paraphrase
  [
    [/กรณีคำสั่งซื้อถูกยกเลิกเรียบร้อยแล้ว/g, 'เมื่อรายการสั่งซื้อถูกยกเลิกเรียบร้อย'],
    [/ระบบจะดำเนินการคืนเงินเข้าช่องทางที่ลูกค้าชำระเข้ามาโดยอัตโนมัติ/g, 'ระบบจะคืนยอดเข้าช่องทางที่ชำระเงินมาให้อัตโนมัติ'],
    [/โดยการโอนผ่านบัญชีธนาคารหรือพร้อมเพย์ใช้เวลา/g, 'บัญชีธนาคาร/พร้อมเพย์ใช้เวลา'],
    [/และบัตรเครดิต\/เดบิตใช้เวลา/g, 'และบัตรเครดิต/เดบิตใช้เวลา'],
    [/การจัดส่งมาตรฐานใน/g, 'เวลาจัดส่งมาตรฐานใน'],
    [/หากเกินระยะเวลาดังกล่าว/g, 'ถ้าพ้นระยะเวลาดังกล่าว'],
    [/ลูกค้าสามารถขอออก/g, 'สามารถขอรับ'],
    [/ทั้งนี้ระบบไม่สามารถ/g, 'ระบบไม่รองรับการ'],
    [/หากไม่สามารถเข้าสู่ระบบได้/g, 'กรณีล็อกอินเข้าบัญชีไม่ได้'],
    [/แอดมินแนะนำกดปุ่ม/g, 'กดปุ่ม'],
    [/หากสินค้าชำรุด เสียหาย หรือได้รับไม่ครบ/g, 'กรณีสินค้าเสียหายหรือได้ไม่ครบ'],
    [/โดยรบกวนส่ง/g, 'พร้อมแนบ'],
    [/รบกวนแจ้ง/g, 'แจ้ง'],
    [/ดำเนินการ/g, 'ทำรายการ'],
    [/ตรวจสอบ/g, 'เช็ก'],
    [/โดยอัตโนมัติ/g, 'อัตโนมัติ'],
  ],
];

function stripOuterBoilerplate(raw: string): string {
  return raw
    .replace(/^สวัสดี(?:ค่ะ|นะคะ|ครับ)[!.,\s]*/u, '')
    .replace(
      /^(?:ขอบคุณที่ติดต่อสอบถามเข้ามานะคะ|แอดมินขออนุญาตแจ้งรายละเอียดให้ทราบนะคะ|แอดมินขอแจ้งข้อมูลดังนี้ค่ะ|แอดมินรับทราบเรื่องแล้วนะคะ)[!.,\s]*/u,
      ''
    )
    .trim();
}

function paraphraseBodyWithMeaningPreserved(params: {
  rawAnswer: string;
  tone: FaqTone;
  variationSeed: number;
}): string {
  const { rawAnswer, tone, variationSeed } = params;
  const cleaned = stripOuterBoilerplate(enforceOfficialAdminThaiPersona(rawAnswer));

  // Protect URLs, quoted labels, and numeric/SLA expressions from distortion
  const lockedTokens: string[] = [];
  const lock = (match: string): string => {
    const token = `__LOCK_${lockedTokens.length}__`;
    lockedTokens.push(match);
    return token;
  };

  let protectedText = cleaned
    .replace(/https?:\/\/[^\s)]+/gi, lock)
    .replace(/["“][^"”\n]{1,60}["”]/g, lock)
    .replace(/\d+(?:\s*[-–ถึง]\s*\d+)?\s*(?:วันทำการ|วัน|ชั่วโมง|นาที|หลัก|ครั้ง|%|บาท)/g, lock);

  const variantIdx = Math.abs(Math.round(variationSeed)) % PARAPHRASE_PALETTES.length;
  const rules = PARAPHRASE_PALETTES[variantIdx];
  for (const [pattern, replacement] of rules) {
    protectedText = protectedText.replace(pattern, replacement);
  }

  // Restore locked numeric/SLA facts verbatim
  let restored = protectedText.replace(/__LOCK_(\d+)__/g, (_, idx) => lockedTokens[Number(idx)] ?? '');

  // Channel-specific adaptation WITHOUT adding boilerplate greeting/closing blocks
  if (tone === 'official_comment') {
    restored = restored
      .replace(
        /(?:โดย)?(?:สามารถ|เพียง|กรุณา|รบกวน|แจ้ง)?(?:ส่ง|แจ้ง|แนบ)[^。\n]*(?:เบอร์โทร|อีเมล|เลขประจำตัวผู้เสียภาษี|เลขผู้เสียภาษี|ที่อยู่|สลิป|วิดีโอ)[^。\n]*/u,
        'หากต้องการให้ช่วยเช็กข้อมูลเฉพาะรายการ ทักแชท (Inbox) หาแอดมินได้เลยนะคะ'
      )
      .replace(/เพื่อให้แอดมิน[^\n]*$/u, 'ทักแชท (Inbox) แจ้งแอดมินได้เลยนะคะ');
  }

  // Normalize final polite ending cleanly ("ค่ะ" or "นะคะ", never "ครับ")
  restored = enforceOfficialAdminThaiPersona(restored);
  if (restored && !/(?:ค่ะ|นะคะ)$/.test(restored)) {
    restored = restored.endsWith(')') ? `${restored} ค่ะ` : `${restored}นะคะ`;
  }
  return restored;
}

/**
 * Formats one or more matched FAQs directly with paraphrased wording and official persona (NO greeting/closing padding).
 */
export function formatOfficialFaqReply(params: {
  faqs: FaqItem[];
  tone: FaqTone;
  variationSeed: number;
}): string {
  const { faqs, tone, variationSeed } = params;
  if (faqs.length === 0) return '';

  const paraphrasedItems = faqs.map((item, idx) =>
    paraphraseBodyWithMeaningPreserved({
      rawAnswer: item.master_answer,
      tone,
      variationSeed: variationSeed + idx,
    })
  );

  if (paraphrasedItems.length === 1) {
    return paraphrasedItems[0];
  }

  return faqs
    .map((item, idx) => `${idx + 1}. ${item.title}\n${paraphrasedItems[idx]}`)
    .join('\n\n');
}

/**
 * Executes the instant free local FAQ search + direct paraphrasing (0 API calls, unlimited).
 */
export function buildInstantFaqAssist(params: {
  mode: 'search_and_answer' | 'rephrase';
  customerQuery: string;
  selectedFaq?: FaqItem | null;
  tone: FaqTone;
  variationSeed: number;
  faqs: FaqItem[];
}): InstantFaqAssistOutput {
  const { mode, customerQuery, selectedFaq, tone, variationSeed, faqs } = params;

  if (mode === 'rephrase' && selectedFaq) {
    const preservedFacts = selectedFaq.key_facts
      ? selectedFaq.key_facts
          .split(/[|\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    return {
      source: 'instant_free',
      confidence: 'high',
      matchedFaqIds: [selectedFaq.id],
      matchedTerms: selectedFaq.tags.slice(0, 4),
      replyText: formatOfficialFaqReply({
        faqs: [selectedFaq],
        tone,
        variationSeed,
      }),
      preservedFacts,
      missingInfoNote: '',
      hasUnverifiedInfo: false,
      unverifiedTopics: [],
    };
  }

  const matches = findMatchingFaqs(customerQuery, faqs);
  if (matches.length === 0) {
    return {
      source: 'instant_free',
      confidence: 'none',
      matchedFaqIds: [],
      matchedTerms: [],
      replyText: '',
      preservedFacts: [],
      missingInfoNote:
        'ไม่พบหัวข้อที่ตรงกับคำถามนี้ในคลัง FAQ — กดปุ่ม "ให้ AI ช่วยคิดคำตอบนอกคลัง FAQ" เพื่อให้ Gemini ช่วยร่างคำตอบให้ตรวจสอบ',
      hasUnverifiedInfo: true,
      unverifiedTopics: [],
    };
  }

  const matchedFaqs = matches.map((m) => m.faq);
  const preservedFacts = Array.from(
    new Set(
      matchedFaqs.flatMap((f) =>
        (f.key_facts ?? '')
          .split(/[|\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    )
  ).slice(0, 12);

  const queryTokens = segmentWords(customerQuery);
  const matchedBlob = normalizeSearchText(
    matchedFaqs
      .map((f) => `${f.title} ${f.category} ${f.tags.join(' ')} ${f.master_answer} ${f.key_facts}`)
      .join(' ')
  );
  const matchedSynonyms = expandQueryWithSynonyms(matchedBlob, segmentWords(matchedBlob));
  const uncoveredTokens = queryTokens.filter(
    (t) => t.length >= 3 && !matchedBlob.includes(t) && !matchedSynonyms.has(t)
  );
  const hasPartialUncovered = uncoveredTokens.length >= 3;

  return {
    source: 'instant_free',
    confidence: hasPartialUncovered ? 'partial' : 'high',
    matchedFaqIds: matchedFaqs.map((f) => f.id),
    matchedTerms: Array.from(new Set(matches.flatMap((m) => m.matchedTerms))).slice(0, 8),
    replyText: formatOfficialFaqReply({
      faqs: matchedFaqs,
      tone,
      variationSeed,
    }),
    preservedFacts,
    missingInfoNote: hasPartialUncovered
      ? `จับคู่คำตอบจากคลัง FAQ ได้แล้ว แต่อาจมีประเด็นเพิ่มเติมที่ยังไม่ตรงในคลัง (${uncoveredTokens.slice(0, 4).join(', ')}) — สามารถกดให้ AI ช่วยคิดส่วนที่เหลือเพิ่มได้`
      : '',
    hasUnverifiedInfo: hasPartialUncovered,
    unverifiedTopics: hasPartialUncovered ? uncoveredTokens.slice(0, 4) : [],
  };
}
