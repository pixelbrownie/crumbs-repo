import { NextRequest, NextResponse, after } from 'next/server';
import { createClient } from '@/lib/supabaseServer';
import { getCrumbImageUrl } from '@/lib/crumbImages';
import { AI_CATEGORIES } from '@/types/crumb';
import { detectCategoryFromText } from '@/lib/ai';
import { buildCrumbEmbeddingText, formatVectorLiteral, generateEmbedding } from '@/lib/ai/embeddings';
import { parseSearchQueryToFilters } from '@/lib/ai/searchFilters';
import { matchesCrumbQuery, matchesStructuredFilters, type SearchFilters } from '@/lib/search';
import { enrichCrumb } from '@/lib/enrichment';

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isUserImagePath(value: unknown, userId: string): value is string {
  return (
    typeof value === 'string' &&
    new RegExp(`^${userId}/\\d+-[a-z0-9]+\\.(jpg|png|webp|gif|avif)$`, 'i').test(value)
  );
}

// GET /api/crumbs — fetch authenticated user's crumbs
export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const category = searchParams.get('category');
  const collectionId = searchParams.get('collection_id');
  const searchQuery = searchParams.get('q')?.trim();
  const tag = searchParams.get('tag')?.trim();

  // Auto-heal any crumbs stuck in 'curios' — distribute to clothes, shoes, home, tech or misc
  try {
    const { data: curiosCrumbs } = await supabase
      .from('crumbs')
      .select('id, title, product_url, item_type')
      .eq('user_id', user.id)
      .eq('category', 'curios')
      .limit(50);

    for (const c of curiosCrumbs || []) {
      const combined = `${c.title || ''} ${c.product_url || ''} ${c.item_type || ''}`;
      const detected = detectCategoryFromText(combined);
      await supabase
        .from('crumbs')
        .update({ category: detected || 'misc' })
        .eq('id', c.id);
    }
  } catch (healErr) {
    console.warn('[crumbs] Auto-heal curios error:', healErr);
  }

  let query = supabase
    .from('crumbs')
    .select('*')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false });

  if (collectionId) {
    // Filter through crumb_collections join
    const { data: colCrumbs } = await supabase
      .from('crumb_collections')
      .select('crumb_id')
      .eq('collection_id', collectionId);

    const ids = (colCrumbs || []).map((r: any) => r.crumb_id);
    query = query.in('id', ids.length > 0 ? ids : ['00000000-0000-0000-0000-000000000000']);
  }

  if (category && category !== 'all') {
    if (category === 'misc' || category === 'curios') {
      query = query.or('category.eq.misc,category.eq.curios');
    } else {
      query = query.eq('category', category);
    }
  }

  if (tag) {
    query = query.contains('tags', [tag.toLowerCase()]);
  }

  // Auto-heal any stale pending crumbs (>15 seconds old) to avoid endless spinner
  try {
    const staleThreshold = new Date(Date.now() - 15000).toISOString();
    await supabase
      .from('crumbs')
      .update({ status: 'ready' })
      .eq('user_id', user.id)
      .eq('status', 'pending')
      .lt('created_at', staleThreshold);
  } catch {
    // Non-blocking
  }

  const { data, error } = await query;

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Compute category counts and saved collection vocabularies (brands, categories, product types)
  const categoryCounts: Record<string, number> = {};
  const savedBrandsSet = new Set<string>();
  const savedCategoriesSet = new Set<string>();
  const savedProductTypesSet = new Set<string>();

  try {
    const { data: allMeta } = await supabase
      .from('crumbs')
      .select('category, brand, item_type')
      .eq('user_id', user.id);

    for (const row of allMeta || []) {
      const raw = (row.category || 'misc').toLowerCase().trim();
      const norm = raw === 'curios' ? 'misc' : raw;
      categoryCounts[norm] = (categoryCounts[norm] || 0) + 1;
      savedCategoriesSet.add(norm);
      if (row.brand && typeof row.brand === 'string' && row.brand.trim()) {
        savedBrandsSet.add(row.brand.trim());
      }
      if (row.item_type && typeof row.item_type === 'string' && row.item_type.trim()) {
        savedProductTypesSet.add(row.item_type.trim());
      }
    }
  } catch {
    // Non-blocking
  }

  let appliedFilters: SearchFilters | null = null;
  const filteredData = searchQuery
    ? await (async () => {
        // Parse natural-language search query into structured filters using saved collection vocabulary
        let structuredMatches = data;
        if (searchQuery.length >= 2) {
          appliedFilters = await parseSearchQueryToFilters({
            query: searchQuery,
            brands: Array.from(savedBrandsSet),
            categories: Array.from(savedCategoriesSet),
            productTypes: Array.from(savedProductTypesSet),
          });

          const hasStructuredFilters =
            appliedFilters.brands.length > 0 ||
            appliedFilters.categories.length > 0 ||
            appliedFilters.product_types.length > 0 ||
            appliedFilters.keywords.length > 0 ||
            appliedFilters.min_price !== null ||
            appliedFilters.max_price !== null;

          structuredMatches = hasStructuredFilters
            ? data.filter((crumb) => matchesStructuredFilters(crumb, appliedFilters!))
            : data.filter((crumb) => matchesCrumbQuery(crumb, searchQuery));
        } else {
          structuredMatches = data.filter((crumb) => matchesCrumbQuery(crumb, searchQuery));
        }

        const seenIds = new Set(structuredMatches.map((c) => c.id));

        // Merge pgvector semantic matches that also satisfy any non-keyword constraints (brand/category/type/price)
        try {
          const queryVec = await generateEmbedding(searchQuery, 'RETRIEVAL_QUERY');
          if (queryVec) {
            const { data: semanticRows } = await supabase.rpc('match_crumbs', {
              p_user_id: user.id,
              p_query_embedding: formatVectorLiteral(queryVec),
              p_match_threshold: 0.38,
              p_match_count: 30,
            });
            if (Array.isArray(semanticRows) && semanticRows.length > 0) {
              const byId = new Map(data.map((c) => [c.id, c]));
              const constraintOnlyFilters: SearchFilters | null = appliedFilters
                ? { ...appliedFilters, keywords: [] }
                : null;
              for (const row of semanticRows as Array<{ id: string }>) {
                const candidate = byId.get(row.id);
                if (
                  candidate &&
                  !seenIds.has(row.id) &&
                  (!constraintOnlyFilters || matchesStructuredFilters(candidate, constraintOnlyFilters))
                ) {
                  structuredMatches.push(candidate);
                  seenIds.add(row.id);
                }
              }
            }
          }
        } catch {
          // Non-blocking fallback to structured/keyword search
        }

        return structuredMatches;
      })()
    : data;

  // Durable self-healing & silent embedding backfill in background
  after(async () => {
    try {
      const { data: retryRows } = await supabase
        .from('crumbs')
        .select('id, product_url, source_domain, original_image_url, image_url, title, enrichment_attempts')
        .eq('user_id', user.id)
        .lt('enrichment_attempts', 3)
        .or('status.eq.failed,original_image_url.is.null,image_url.eq./placeholder.svg')
        .limit(2);

      for (const r of retryRows || []) {
        const cand =
          r.original_image_url ||
          (r.image_url && r.image_url !== '/placeholder.svg' && !r.image_url.endsWith('.svg')
            ? r.image_url
            : null);
        let retryCandidates = cand ? [cand] : [];
        let retryTitle = r.title;
        let retryDomain = r.source_domain || undefined;
        if (retryCandidates.length === 0 && r.product_url) {
          const { scrapeProductPage } = await import('@/lib/scraper');
          const scraped = await scrapeProductPage(r.product_url);
          retryCandidates = scraped.imageCandidates;
          if ((!retryTitle || /checkout what i found/i.test(retryTitle)) && scraped.title) {
            retryTitle = scraped.title;
          }
          if (scraped.sourceDomain) retryDomain = scraped.sourceDomain;
        }
        await enrichCrumb(supabase, {
          crumbId: r.id,
          userId: user.id,
          productUrl: r.product_url,
          sourceDomain: retryDomain,
          imageCandidates: retryCandidates,
          title: retryTitle,
        });
      }

      const { data: unembedded } = await supabase
        .from('crumbs')
        .select('id, title, category, item_type, brand, colors, aesthetic, tags, source_domain')
        .eq('user_id', user.id)
        .is('embedding', null)
        .limit(3);

      for (const row of unembedded || []) {
        const text = buildCrumbEmbeddingText(row);
        const vec = await generateEmbedding(text, 'RETRIEVAL_DOCUMENT');
        if (vec) {
          await supabase
            .from('crumbs')
            .update({ embedding: formatVectorLiteral(vec) })
            .eq('id', row.id);
        }
      }
    } catch {
      // Non-blocking background maintenance
    }
  });

  try {
    const crumbs = await Promise.all(
      filteredData.map(async (crumb) => {
        const safeCrumb = { ...crumb } as typeof crumb & { embedding?: unknown };
        delete safeCrumb.embedding;
        let rawUrl = safeCrumb.image_url;
        if (!rawUrl || rawUrl.includes('crumbsbypixel.vercel.app/placeholder.svg')) {
          rawUrl = safeCrumb.original_image_url || '/placeholder.svg';
        }
        let resolvedUrl = rawUrl;
        try {
          resolvedUrl = await getCrumbImageUrl(supabase, rawUrl);
        } catch {
          resolvedUrl = safeCrumb.original_image_url || rawUrl;
        }
        return {
          ...safeCrumb,
          image_url: resolvedUrl,
        };
      })
    );
    return NextResponse.json({ crumbs, categoryCounts, appliedFilters });
  } catch (error) {
    console.error('[crumbs] Unable to prepare board images:', error);
    return NextResponse.json({ error: 'Unable to load board images' }, { status: 500 });
  }
}

// POST /api/crumbs — insert a new crumb
export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (typeof body !== 'object' || body === null) {
    return NextResponse.json({ error: 'A JSON object is required' }, { status: 400 });
  }
  const { image_url, product_url, category, title, auto_categorize } = body as {
    image_url?: unknown;
    product_url?: unknown;
    category?: unknown;
    title?: unknown;
    auto_categorize?: unknown;
  };

  const shouldAutoCategorize = auto_categorize === true || category === 'auto';

  if (
    !(
      isHttpUrl(image_url) ||
      isUserImagePath(image_url, user.id)
    ) ||
    !isHttpUrl(product_url) ||
    (!shouldAutoCategorize &&
      (typeof category !== 'string' || !category.trim() || category.trim().length > 60)) ||
    (title !== undefined && title !== null && typeof title !== 'string')
  ) {
    return NextResponse.json(
      { error: 'Valid image_url, product_url, and category are required' },
      { status: 400 }
    );
  }

  let responseImageUrl: string;
  try {
    responseImageUrl = await getCrumbImageUrl(supabase, image_url);
  } catch (error) {
    console.error('[crumbs] Unable to prepare new image:', error);
    return NextResponse.json({ error: 'Unable to prepare the uploaded image' }, { status: 500 });
  }

  const cleanTitle = typeof title === 'string' ? title.slice(0, 100) || null : null;
  const initialCategory = shouldAutoCategorize
    ? detectCategoryFromText(`${cleanTitle || ''} ${product_url}`) || 'misc'
    : (category as string).trim();

  const { data, error } = await supabase
    .from('crumbs')
    .insert({
      user_id: user.id,
      image_url,
      product_url,
      category: initialCategory === 'curios' ? 'misc' : initialCategory,
      title: cleanTitle,
      status: shouldAutoCategorize ? 'pending' : 'ready',
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  if (shouldAutoCategorize && data) {
    after(async () => {
      try {
        await enrichCrumb(supabase, {
          crumbId: data.id,
          userId: user.id,
          productUrl: product_url,
          imageCandidates: [image_url],
          title: cleanTitle,
        });
      } catch (err) {
        console.warn('[crumbs] Background categorization error:', err);
      }
    });
  }

  return NextResponse.json(
    { crumb: { ...data, image_url: responseImageUrl } },
    { status: 201 }
  );
}

// DELETE /api/crumbs?id=... — delete a crumb
export async function DELETE(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');

  if (!id) {
    return NextResponse.json({ error: 'id is required' }, { status: 400 });
  }

  const { error } = await supabase
    .from('crumbs')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

// PATCH /api/crumbs — update category of a crumb
export async function PATCH(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { id, category } = body;
  if (!id || !category) {
    return NextResponse.json({ error: 'id and category are required' }, { status: 400 });
  }

  const cleanCategory = category === 'curios' ? 'misc' : category;

  const { data, error } = await supabase
    .from('crumbs')
    .update({ category: cleanCategory })
    .eq('id', id)
    .eq('user_id', user.id)
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ crumb: data });
}
