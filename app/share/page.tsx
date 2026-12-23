'use client';

export const dynamic = 'force-dynamic';

import { Suspense, useEffect, useState, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase';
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
  const supabase = createClient();

  const [status, setStatus] = useState<'saving' | 'saved' | 'error'>('saving');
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
        setStatus('error');
        setErrorMessage('No valid product link found in the shared content.');
        return;
      }

      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        const fullCurrentPath = `/share?${searchParams.toString()}`;
        router.push(`/login?redirect=${encodeURIComponent(fullCurrentPath)}`);
        return;
      }

      try {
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

        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(data?.error || 'Failed to save product');
        }

        setStatus('saved');

        // Attempt to close the share sheet/tab so the user stays in their previous app/site
        setTimeout(() => {
          try {
            window.close();
          } catch {
            // ignore
          }
          if (typeof window !== 'undefined' && window.history.length > 1) {
            window.history.back();
          }
        }, 450);
      } catch (err) {
        console.error('[share] Error saving piece:', err);
        setStatus('error');
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Could not save this piece. Please check the link and try again.'
        );
      }
    }

    handleIncomingShare();
  }, [searchParams, supabase, router]);

  return (
    <div className="w-full max-w-xs mx-auto p-5 bg-surface border border-border/80 rounded-3xl shadow-modal text-center animate-in fade-in zoom-in-95 duration-150">
      {status === 'saving' && (
        <div className="py-3 flex flex-col items-center gap-2">
          <div className="w-9 h-9 rounded-full bg-canvas border border-border flex items-center justify-center">
            <span className="w-2.5 h-2.5 rounded-full bg-ink animate-ping" />
          </div>
          <p className="text-xs font-medium text-ink">saving to crumbs...</p>
        </div>
      )}

      {status === 'saved' && (
        <div className="py-2 space-y-3">
          <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold">
            <Check className="w-3.5 h-3.5" />
            <span>saved to crumbs</span>
          </div>
          <p className="text-xs text-muted leading-relaxed">
            you can go right back to browsing — we&apos;ve added it to your board.
          </p>
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-1.5 w-full py-2 bg-ink text-white text-xs font-medium rounded-full hover:bg-ink/90 transition-colors"
          >
            <span>open board</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      )}

      {status === 'error' && (
        <div className="py-3 space-y-3">
          <div className="w-11 h-11 mx-auto flex items-center justify-center rounded-2xl bg-rose-50 text-rose-500 border border-rose-200">
            <AlertCircle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-ink">could not save piece</h2>
            <p className="text-xs text-muted mt-1 leading-relaxed">
              {errorMessage}
            </p>
          </div>
          <Link
            href="/"
            className="inline-flex items-center justify-center w-full py-2 bg-ink text-white text-xs font-medium rounded-full hover:bg-ink/90 transition-colors"
          >
            go to board
          </Link>
        </div>
      )}
    </div>
  );
}

export default function SharePage() {
  return (
    <div className="min-h-dvh bg-canvas flex items-center justify-center px-4 py-8">
      <Suspense
        fallback={
          <div className="text-center text-xs text-muted">
            saving to crumbs...
          </div>
        }
      >
        <ShareHandler />
      </Suspense>
    </div>
  );
}
