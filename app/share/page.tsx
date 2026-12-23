'use client';

export const dynamic = 'force-dynamic';

import { Suspense, useEffect, useState, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, AlertCircle, ArrowRight } from 'lucide-react';
import Link from 'next/link';

function extractUrlAndTitleFromShare(
  rawText?: string | null,
  rawUrl?: string | null,
  rawTitle?: string | null
): { targetUrl: string | null; cleanTitle: string | null; imageCandidates: string[] } {
  let targetUrl: string | null = null;
  let cleanTitle: string | null = rawTitle?.trim() || null;
  const imageCandidates: string[] = [];

  if (rawUrl && (rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))) {
    targetUrl = rawUrl.trim();
  }

  if (rawText) {
    const urls = rawText.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    for (const u of urls) {
      const clean = u.replace(/[),.;!?]+$/, '').trim();
      if (/\.(jpg|jpeg|png|webp|avif)(\?.*)?$/i.test(clean)) {
        imageCandidates.push(clean);
      } else if (!targetUrl) {
        targetUrl = clean;
      }
    }

    if (!cleanTitle && targetUrl) {
      const preUrl = rawText.split(targetUrl)[0].trim();
      const cleaned = preUrl
        .replace(/^(check\s+(this\s+)?out|look\s+at\s+this|found\s+this|loved\s+this\s+product\s+on\s+[a-z0-9&.\s]+:?|i\s+found\s+this)\s*/i, '')
        .replace(/[:|–—-]+$/, '')
        .trim();
      if (cleaned.length >= 3 && cleaned.length <= 100) {
        cleanTitle = cleaned;
      }
    }
  }

  if (targetUrl) {
    try {
      const u = new URL(targetUrl);
      const nested = u.searchParams.get('url') || u.searchParams.get('redirect') || u.searchParams.get('link');
      if (nested && (nested.startsWith('http://') || nested.startsWith('https://'))) {
        targetUrl = nested;
      }
    } catch {
      // Keep targetUrl as is
    }
  }

  return { targetUrl, cleanTitle, imageCandidates };
}

function ShareHandler() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Stay silent (no "saving to crumbs..." screen) while dispatching & closing immediately
  const [viewState, setViewState] = useState<'silent' | 'fallback-saved' | 'error'>('silent');
  const [errorMessage, setErrorMessage] = useState('');
  const hasStartedRef = useRef(false);

  useEffect(() => {
    if (hasStartedRef.current) return;
    hasStartedRef.current = true;

    async function handleIncomingShare() {
      const rawText = searchParams.get('text');
      const rawUrl = searchParams.get('url');
      const rawTitle = searchParams.get('title');

      const { targetUrl, cleanTitle, imageCandidates } = extractUrlAndTitleFromShare(rawText, rawUrl, rawTitle);

      if (!targetUrl) {
        setViewState('error');
        setErrorMessage('No valid product link found in the shared content.');
        return;
      }

      try {
        // Call same-origin /api/capture directly (skip client-side supabase.auth.getUser() which can stall on mobile)
        const res = await fetch('/api/capture', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({
            product_url: targetUrl,
            page_title: cleanTitle || undefined,
            image_candidates: imageCandidates,
            defer_enrichment: true,
          }),
        });

        if (res.status === 401) {
          const fullCurrentPath = `/share?${searchParams.toString()}`;
          router.replace(`/login?redirect=${encodeURIComponent(fullCurrentPath)}`);
          return;
        }

        if (!res.ok) {
          const data = await res.json().catch(() => null);
          throw new Error(data?.error || 'Failed to save product');
        }

        // Immediately try closing or stepping back so the user returns to their scrolling app
        try {
          window.close();
        } catch {
          // ignore
        }
        if (typeof window !== 'undefined' && window.history.length > 1) {
          window.history.back();
        }

        // Only if the mobile OS/PWA blocks window.close(), show a minimal dismiss hint
        setTimeout(() => {
          setViewState('fallback-saved');
        }, 400);
      } catch (err) {
        console.error('[share] Error saving piece:', err);
        setViewState('error');
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Could not save this piece. Please check the link and try again.'
        );
      }
    }

    handleIncomingShare();
  }, [searchParams, router]);

  if (viewState === 'silent') {
    return null;
  }

  if (viewState === 'error') {
    return (
      <div className="w-full max-w-xs mx-auto p-5 bg-surface border border-border/80 rounded-3xl shadow-modal text-center">
        <div className="py-2 space-y-3">
          <div className="w-11 h-11 mx-auto flex items-center justify-center rounded-2xl bg-rose-50 text-rose-500 border border-rose-200">
            <AlertCircle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-ink">could not save piece</h2>
            <p className="text-xs text-muted mt-1 leading-relaxed">{errorMessage}</p>
          </div>
          <Link
            href="/"
            className="inline-flex items-center justify-center w-full py-2 bg-ink text-white text-xs font-medium rounded-full hover:bg-ink/90 transition-colors"
          >
            go to board
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full max-w-xs mx-auto p-5 bg-surface border border-border/80 rounded-3xl shadow-modal text-center animate-in fade-in duration-150">
      <div className="py-1 space-y-3">
        <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold">
          <Check className="w-3.5 h-3.5" />
          <span>saved in background</span>
        </div>
        <p className="text-xs text-muted leading-relaxed">
          swipe back to keep scrolling — we&apos;re categorizing it for you.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => {
              try {
                window.close();
              } catch {
                // ignore
              }
              if (window.history.length > 1) window.history.back();
            }}
            className="flex-1 py-2 border border-border bg-canvas text-ink text-xs font-medium rounded-full cursor-pointer"
          >
            close
          </button>
          <Link
            href="/"
            className="flex-1 inline-flex items-center justify-center gap-1 py-2 bg-ink text-white text-xs font-medium rounded-full hover:bg-ink/90 transition-colors"
          >
            <span>board</span>
            <ArrowRight className="w-3 h-3" />
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function SharePage() {
  return (
    <div className="min-h-dvh bg-canvas flex items-center justify-center px-4 py-8">
      <Suspense fallback={null}>
        <ShareHandler />
      </Suspense>
    </div>
  );
}
