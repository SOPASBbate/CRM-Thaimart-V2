import React, { useEffect, useRef, useState } from 'react';
import { Download, Image as ImageIcon, RefreshCw, ZoomIn } from 'lucide-react';
import { getAttachmentDownloadUrl } from '../lib/attachments.ts';
import type { NoteAttachment } from '../types.ts';

export type AttachmentImageErrorReason = 'missing' | 'forbidden' | 'network' | 'unsupported';

export function classifyAttachmentFetchFailure(
  status: number,
  contentType: string | null
): AttachmentImageErrorReason {
  const normalizedType = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (status === 404) return 'missing';
  if (status === 401 || status === 403) return 'forbidden';
  if (status >= 200 && status < 300) {
    if (normalizedType.includes('text/html')) return 'forbidden';
    return 'unsupported';
  }
  return 'network';
}

interface AttachmentImageProps {
  attachment: NoteAttachment;
  className?: string;
  alt?: string;
  variant?: 'gallery' | 'thumb' | 'lightbox';
  onOpenPreview?: () => void;
}

const TRANSIENT_RETRY_STATUSES = new Set([502, 503, 504]);

export const AttachmentImage: React.FC<AttachmentImageProps> = ({
  attachment,
  className = '',
  alt,
  variant = 'gallery',
  onOpenPreview,
}) => {
  const [resolvedSrc, setResolvedSrc] = useState(attachment.url);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'recovering' | 'error'>('loading');
  const [errorReason, setErrorReason] = useState<AttachmentImageErrorReason | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const objectUrlRef = useRef<string | null>(null);
  const recoveryStartedForAttemptRef = useRef(false);

  const revokeObjectUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  useEffect(() => {
    revokeObjectUrl();
    recoveryStartedForAttemptRef.current = false;
    setResolvedSrc(attachment.url);
    setStatus('loading');
    setErrorReason(null);
    return () => {
      revokeObjectUrl();
    };
  }, [attachment.id, attachment.url, retryNonce]);

  const handleRetry = (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setRetryNonce((prev) => prev + 1);
  };

  const handleImgError = () => {
    // If an already fetched Blob URL still failed to decode in <img>, browser doesn't support format
    if (resolvedSrc.startsWith('blob:') || recoveryStartedForAttemptRef.current) {
      setStatus('error');
      setErrorReason('unsupported');
      return;
    }

    recoveryStartedForAttemptRef.current = true;
    setStatus('recovering');

    const activeAttemptSrc = attachment.url;
    void (async () => {
      try {
        let resp: Response | null = null;
        let warmupHtmlDetected = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          warmupHtmlDetected = false;
          resp = await fetch(activeAttemptSrc, {
            credentials: 'include',
            cache: 'no-store',
          });
          const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
          if (resp.ok && ct.includes('text/html')) {
            const htmlPreview = await resp.text();
            if (/Starting Server|\/warmup\.html/i.test(htmlPreview)) {
              warmupHtmlDetected = true;
              if (attempt < 2) {
                await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
                continue;
              }
            }
          }
          if (!TRANSIENT_RETRY_STATUSES.has(resp.status) || attempt === 2) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        }

        if (!resp) {
          setStatus('error');
          setErrorReason('network');
          return;
        }

        if (warmupHtmlDetected) {
          setStatus('error');
          setErrorReason('network');
          return;
        }

        const contentType = resp.headers.get('content-type');
        const normalizedType = (contentType ?? '').split(';')[0].trim().toLowerCase();

        if (!resp.ok) {
          setStatus('error');
          setErrorReason(classifyAttachmentFetchFailure(resp.status, contentType));
          return;
        }

        if (normalizedType.includes('text/html')) {
          setStatus('error');
          setErrorReason('forbidden');
          return;
        }

        const blob = await resp.blob();
        if (blob.size === 0) {
          setStatus('error');
          setErrorReason('missing');
          return;
        }

        revokeObjectUrl();
        const nextBlobUrl = URL.createObjectURL(blob);
        objectUrlRef.current = nextBlobUrl;
        setResolvedSrc(nextBlobUrl);
        setStatus('loading');
      } catch {
        setStatus('error');
        setErrorReason('network');
      }
    })();
  };

  const label = alt ?? attachment.name;

  if (status === 'error') {
    if (variant === 'thumb') {
      return (
        <div
          title={
            errorReason === 'missing'
              ? 'ไม่พบไฟล์ภาพบนเซิร์ฟเวอร์นี้'
              : 'ไม่สามารถแสดงตัวอย่างภาพได้'
          }
          className={`flex items-center justify-center bg-slate-100 text-slate-400 ${className}`}
        >
          <ImageIcon className="w-4 h-4" />
        </div>
      );
    }

    if (variant === 'lightbox') {
      return (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center text-slate-200 max-w-md">
          <ImageIcon className="w-10 h-10 text-slate-400" />
          <div className="text-sm font-medium">
            {errorReason === 'missing'
              ? 'ไม่พบไฟล์ภาพนี้บนเซิร์ฟเวอร์ (อาจอัปโหลดจากหน้า Preview/เซิร์ฟเวอร์อื่น หรือถูกล้างหลังรีสตาร์ทระบบ)'
              : errorReason === 'forbidden'
                ? 'ไม่สามารถโหลดภาพได้ชั่วคราว (เซสชันหมดอายุ)'
                : errorReason === 'unsupported'
                  ? 'เบราว์เซอร์ไม่รองรับการแสดงตัวอย่างไฟล์ภาพรูปแบบนี้'
                  : 'ไม่สามารถเชื่อมต่อเพื่อโหลดภาพได้ชั่วคราว'}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {errorReason !== 'unsupported' && (
              <button
                type="button"
                onClick={handleRetry}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>ลองโหลดใหม่</span>
              </button>
            )}
            {errorReason === 'unsupported' && (
              <a
                href={getAttachmentDownloadUrl(attachment)}
                download={attachment.name}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 px-3 py-1.5 text-xs font-medium text-white"
              >
                <Download className="w-3.5 h-3.5" />
                <span>ดาวน์โหลดไฟล์</span>
              </a>
            )}
          </div>
        </div>
      );
    }

    // Gallery card fallback
    if (errorReason === 'unsupported') {
      return (
        <a
          href={getAttachmentDownloadUrl(attachment)}
          download={attachment.name}
          className="flex flex-col items-center justify-center h-36 px-3 text-center gap-1.5 text-xs text-slate-600 hover:bg-slate-100"
        >
          <ImageIcon className="w-6 h-6 text-slate-400" />
          <span>เบราว์เซอร์ไม่รองรับการแสดงตัวอย่างไฟล์ภาพนี้ คลิกเพื่อดาวน์โหลด</span>
        </a>
      );
    }

    const message =
      errorReason === 'missing'
        ? 'ไม่พบไฟล์ภาพบนเซิร์ฟเวอร์นี้ (อาจอัปโหลดจากเซิร์ฟเวอร์อื่นหรือถูกล้างหลังรีสตาร์ท)'
        : errorReason === 'forbidden'
          ? 'โหลดภาพไม่ได้ชั่วคราว (กรุณารีเฟรชหน้าเว็บหรือกดลองใหม่)'
          : 'โหลดภาพไม่สำเร็จชั่วคราว';

    return (
      <div className="flex flex-col items-center justify-center h-36 px-3 text-center gap-2 text-xs text-slate-600 bg-slate-50">
        <ImageIcon className="w-5 h-5 text-slate-400 shrink-0" />
        <span className="leading-snug">{message}</span>
        <button
          type="button"
          onClick={handleRetry}
          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-700 cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          <span>ลองโหลดใหม่</span>
        </button>
      </div>
    );
  }

  if (status === 'recovering') {
    if (variant === 'thumb') {
      return (
        <div className={`bg-slate-100 animate-pulse ${className}`} aria-label="กำลังโหลดภาพ" />
      );
    }
    return (
      <div className="flex flex-col items-center justify-center h-36 px-3 text-center gap-1.5 text-xs text-slate-500 bg-slate-50">
        <RefreshCw className="w-4 h-4 animate-spin text-slate-400" />
        <span>กำลังโหลดตัวอย่างภาพ...</span>
      </div>
    );
  }

  const imgEl = (
    <img
      src={resolvedSrc}
      alt={label}
      loading="eager"
      onLoad={() => setStatus('loaded')}
      onError={handleImgError}
      className={className}
    />
  );

  if (variant === 'gallery' && onOpenPreview) {
    return (
      <button
        type="button"
        onClick={onOpenPreview}
        className="block w-full text-left cursor-pointer focus:outline-none"
        title={`คลิกเพื่อดูภาพขนาดเต็ม: ${attachment.name}`}
      >
        {imgEl}
        <span className="pointer-events-none absolute top-2 right-2 rounded-md bg-slate-900/65 p-1 text-white opacity-0 group-hover:opacity-100 transition-opacity">
          <ZoomIn className="w-3.5 h-3.5" />
        </span>
      </button>
    );
  }

  return imgEl;
};
