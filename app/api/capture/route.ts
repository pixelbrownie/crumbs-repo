import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { createClient as createServerSupabase } from '@/lib/supabaseServer';
import { createAdminClient } from '@/lib/supabaseAdmin';
import { hashCaptureToken, getCorsHeaders } from '@/lib/security';
import { scrapeProductPage } from '@/lib/scraper';
import { enrichCrumb } from '@/lib/enrichment';
import { detectCategoryFromText } from '@/lib/ai';

const CaptureInputSchema = z.object({
  product_url: z.string().url(),
  page_title: z.string().nullable().optional(),
  image_candidates: z.array(z.string()).optional(),
  selected_image_url: z.string().nullable().optional(),
  page_meta: z.record(z.string(), z.unknown()).optional(),
  category: z.string().optional(),
  defer_enrichment: z.boolean().optional(),
});

// Simple in-memory rate limiter per user (30 requests/minute)
const userRequestCounts = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(userId: string): boolean {
  const now = Date.now();
  const entry = userRequestCounts.get(userId);
  if (!entry || now > entry.resetAt) {
    userRequestCounts.set(userId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 30) {
    return false;
  }
  entry.count++;
  return true;
}

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin');
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(origin),
  });
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin');
  const corsHeaders = getCorsHeaders(origin);

  // 1. Authenticate via Bearer Token (with Admin client or Token RPC) OR Supabase Session Cookie
  let userId: string | null = null;
  let tokenHashForRpc: string | undefined;
  const authHeader = req.headers.get('authorization');
  const adminClient = createAdminClient();
  let supabase = await createServerSupabase();

  if (authHeader?.startsWith('Bearer ')) {
    const rawToken = authHeader.slice(7).trim();
    const tokenHash = hashCaptureToken(rawToken);

    if (adminClient) {
      supabase = adminClient;
      const { data: tokenRecord } = await supabase
        .from('capture_tokens')
        .select('id, user_id, revoked_at')
        .eq('token_hash', tokenHash)
        .is('revoked_at', null)
        .maybeSingle();

      if (tokenRecord?.user_id) {
        userId = tokenRecord.user_id;
        void supabase
          .from('capture_tokens')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', tokenRecord.id);
      }
    } else {
      const { data: resolvedUserId } = await supabase.rpc('resolve_capture_token', {
        p_token_hash: tokenHash,
      });
      if (typeof resolvedUserId === 'string' && resolvedUserId) {
        userId = resolvedUserId;
        tokenHashForRpc = tokenHash;
      }
    }
  }

  // Fallback to cookie session
  if (!userId) {
    const { data: { user } } = await supabase.auth.getUser();
    if (user?.id) {
      userId = user.id;
    }
  }

  if (!userId) {
    return NextResponse.json(
      { error: 'Unauthorized: Valid capture token or session required' },
      { status: 401, headers: corsHeaders }
    );
  }

  // 2. Rate limiting
  if (!checkRateLimit(userId)) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please wait a moment.' },
      { status: 429, headers: corsHeaders }
    );
  }

  // 3. Parse & validate payload
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: corsHeaders });
  }

  const parsed = CaptureInputSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid capture payload', details: parsed.error.format() },
      { status: 400, headers: corsHeaders }
    );
  }

  const {
    product_url,
    page_title,
    selected_image_url,
    image_candidates = [],
    page_meta,
    defer_enrichment = false,
  } = parsed.data;

  // 4. Deduplicate & Insert (supports token-verified RPC when no cookies/service-role key)
  let newCrumb: any = null;
  let insertErrorMsg: string | null = null;

  if (tokenHashForRpc) {
    // Skip ahead to category calculation below before RPC insert
  } else {
    const { data: existingCrumb } = await supabase
      .from('crumbs')
      .select('*')
      .eq('user_id', userId)
      .eq('product_url', product_url)
      .maybeSingle();

    if (existingCrumb) {
      return NextResponse.json(
        { crumb: existingCrumb, deduplicated: true },
        { status: 200, headers: corsHeaders }
      );
    }
  }

  // 5. Gather candidates & scrape if needed
  let candidates = [...image_candidates];
  if (selected_image_url) {
    candidates = [selected_image_url, ...candidates];
  }

  let finalTitle = page_title;
  let scrapedMeta: Record<string, unknown> = { ...(page_meta || {}) };
  let sourceDomain = '';
  try {
    sourceDomain = new URL(product_url).hostname.replace(/^www\./, '');
  } catch {
    sourceDomain = 'unknown';
  }

  // If no image candidates were supplied and caller needs immediate image, scrape synchronously;
  // when defer_enrichment is true, skip blocking scrape so the user returns immediately.
  if (candidates.length === 0 && !defer_enrichment) {
    const scraped = await scrapeProductPage(product_url);
    candidates = scraped.imageCandidates;
    if (!finalTitle && scraped.title) finalTitle = scraped.title;
    if (scraped.sourceDomain) sourceDomain = scraped.sourceDomain;
    if (scraped.brand && !scrapedMeta.brand) scrapedMeta.brand = scraped.brand;
    if (scraped.price && !scrapedMeta.price) scrapedMeta.price = scraped.price;
  }

  // Immediate placeholder URL until rehosted
  const initialImageUrl = candidates[0] || '/placeholder.svg';

  let customCategories: string[] = [];
  try {
    const { data: userCols } = await supabase
      .from('collections')
      .select('name')
      .eq('user_id', userId)
      .eq('kind', 'custom');
    if (userCols && userCols.length > 0) {
      customCategories = userCols
        .map((c: { name: string }) => c.name?.toLowerCase().trim())
        .filter(Boolean);
    }
  } catch {}

  const detectedCat = detectCategoryFromText(
    `${finalTitle || ''} ${product_url}`,
    customCategories
  );
  const initialCategory =
    (parsed.data.category as any) ||
    detectedCat ||
    'misc';

  // 6. Insert row immediately with status 'pending'
  if (tokenHashForRpc) {
    const { data: rpcResult, error: rpcErr } = await supabase.rpc('capture_crumb_with_token', {
      p_token_hash: tokenHashForRpc,
      p_product_url: product_url,
      p_image_url: initialImageUrl,
      p_original_image_url: candidates[0] || null,
      p_category: initialCategory === 'curios' ? 'misc' : initialCategory,
      p_title: finalTitle || null,
      p_source_domain: sourceDomain,
    });

    if (rpcErr || !rpcResult?.crumb) {
      insertErrorMsg = rpcErr?.message || 'Failed to save crumb via token';
    } else if (rpcResult.deduplicated) {
      return NextResponse.json(
        { crumb: rpcResult.crumb, deduplicated: true },
        { status: 200, headers: corsHeaders }
      );
    } else {
      newCrumb = rpcResult.crumb;
    }
  } else {
    const { data: inserted, error: insertError } = await supabase
      .from('crumbs')
      .insert({
        user_id: userId,
        image_url: initialImageUrl,
        original_image_url: candidates[0] || null,
        product_url,
        category: initialCategory === 'curios' ? 'misc' : initialCategory,
        title: finalTitle || null,
        source_domain: sourceDomain,
        status: 'pending',
      })
      .select()
      .single();

    if (insertError || !inserted) {
      insertErrorMsg = insertError?.message || 'Failed to save crumb';
    } else {
      newCrumb = inserted;
    }
  }

  if (!newCrumb) {
    console.error('[capture] Error inserting crumb:', insertErrorMsg);
    return NextResponse.json(
      { error: insertErrorMsg || 'Failed to save crumb' },
      { status: 500, headers: corsHeaders }
    );
  }

  // 7. When defer_enrichment is false, run a short synchronous enrichment window;
  // when defer_enrichment is true, return immediately and enrich silently in after().
  if (!defer_enrichment) {
    try {
      await Promise.race([
        enrichCrumb(supabase, {
          crumbId: newCrumb.id,
          userId,
          productUrl: product_url,
          sourceDomain,
          imageCandidates: candidates,
          title: finalTitle,
          pageMeta: scrapedMeta,
          tokenHash: tokenHashForRpc,
        }),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ]);
    } catch (enrichErr) {
      console.warn('[capture] Synchronous enrichment window passed:', enrichErr);
    }
  }

  // Run scraping, image rehosting, and AI categorization silently in the background
  after(async () => {
    try {
      let shouldEnrich = Boolean(tokenHashForRpc);
      if (!shouldEnrich) {
        const { data: check } = await supabase
          .from('crumbs')
          .select('status')
          .eq('id', newCrumb.id)
          .single();
        shouldEnrich = check?.status === 'pending';
      }

      if (shouldEnrich) {
        let bgCandidates = [...candidates];
        let bgTitle = finalTitle;
        let bgDomain = sourceDomain;
        const bgMeta: Record<string, unknown> = { ...scrapedMeta };

        if (bgCandidates.length === 0) {
          try {
            const scraped = await scrapeProductPage(product_url);
            bgCandidates = scraped.imageCandidates;
            if (!bgTitle && scraped.title) {
              bgTitle = scraped.title;
            }
            if (scraped.sourceDomain) bgDomain = scraped.sourceDomain;
            if (scraped.brand && !bgMeta.brand) bgMeta.brand = scraped.brand;
            if (scraped.price && !bgMeta.price) bgMeta.price = scraped.price;
          } catch (scrapeErr) {
            console.warn('[capture] Background scrape error:', scrapeErr);
          }
        }

        await enrichCrumb(supabase, {
          crumbId: newCrumb.id,
          userId,
          productUrl: product_url,
          sourceDomain: bgDomain,
          imageCandidates: bgCandidates,
          title: bgTitle,
          pageMeta: bgMeta,
          tokenHash: tokenHashForRpc,
        });
      }
    } catch (err) {
      console.warn('[capture] Background after() error:', err);
    }
  });

  // Query updated crumb so user gets 'ready' immediately
  const { data: finalCrumb } = await supabase
    .from('crumbs')
    .select('*')
    .eq('id', newCrumb.id)
    .single();

  return NextResponse.json(
    { crumb: finalCrumb || newCrumb, deduplicated: false },
    { status: 201, headers: corsHeaders }
  );
}
