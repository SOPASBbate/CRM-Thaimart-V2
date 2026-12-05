export const MAX_CASE_LINK_LENGTH = 1000;
export const DEFAULT_CASE_BASE_URL = 'https://cdp-thaimart.7ideasbpi.biz/cases/';

/**
 * Validates that a case link string is a safe http/https URL within length limits.
 * Prevents javascript:, data:, or malformed protocol injection when rendering anchors.
 */
export function getSafeCaseUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CASE_LINK_LENGTH) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeCaseUrl(raw: string): string | null {
  return getSafeCaseUrl(raw);
}

/**
 * Builds the fixed case link URL from a case number (`https://cdp-thaimart.7ideasbpi.biz/cases/<case_no>`).
 * Preserves an already-valid full http/https URL if pasted directly into case_no.
 */
export function buildCaseUrlFromCaseNo(caseNo: string | undefined | null): string {
  const trimmed = (caseNo ?? '').trim();
  if (!trimmed || trimmed === '-') return '';
  const asUrl = getSafeCaseUrl(trimmed);
  if (asUrl) return asUrl;
  const cleanSlug = trimmed.replace(/^\/+/, '');
  if (!cleanSlug) return '';
  const encoded = encodeURIComponent(cleanSlug);
  const fullUrl = `${DEFAULT_CASE_BASE_URL}${encoded}`;
  if (fullUrl.length <= MAX_CASE_LINK_LENGTH) {
    return fullUrl;
  }
  const available = Math.max(0, MAX_CASE_LINK_LENGTH - DEFAULT_CASE_BASE_URL.length);
  return `${DEFAULT_CASE_BASE_URL}${encoded.slice(0, available)}`;
}

export interface CaseLinkDisplay {
  label: string;
  url: string | null;
}

/**
 * Resolves the display label (case_no) and destination URL (case_url).
 * Automatically falls back to the fixed CDP case URL using case_no when no explicit case_url is stored.
 */
export function resolveCaseLinkDisplay(
  caseNo: string | undefined | null,
  caseUrl?: string | undefined | null
): CaseLinkDisplay {
  const trimmedNo = (caseNo ?? '').trim();
  const safeExplicitUrl = getSafeCaseUrl(caseUrl);
  const safeNoAsUrl = getSafeCaseUrl(trimmedNo);

  if (safeExplicitUrl) {
    return {
      label: safeNoAsUrl ? 'ลิงก์ไปที่เคส' : trimmedNo || 'ลิงก์ไปที่เคส',
      url: safeExplicitUrl,
    };
  }

  if (safeNoAsUrl) {
    return {
      label: 'ลิงก์ไปที่เคส',
      url: safeNoAsUrl,
    };
  }

  if (trimmedNo && trimmedNo !== '-') {
    return {
      label: trimmedNo,
      url: buildCaseUrlFromCaseNo(trimmedNo) || null,
    };
  }

  return {
    label: trimmedNo || '-',
    url: null,
  };
}
