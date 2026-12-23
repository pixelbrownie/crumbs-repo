import type { SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { analyzeProduct } from './ai';
import { buildCrumbEmbeddingText, generateEmbedding, formatVectorLiteral } from './ai/embeddings';
import { parseNumericPrice } from './search';
import { downloadImageWithReferer, inspectImage, createFallbackPlaceholderTile } from './imageProcessor';
import type { Category, CollectionKind } from '@/types/crumb';

interface EnrichmentParams {
  crumbId: string;
  userId: string;
  productUrl: string;
  sourceDomain?: string;
  imageCandidates: string[];
  title?: string | null;
  pageMeta?: Record<string, unknown>;
  tokenHash?: string;
}

/**
 * Finds or creates a smart collection and joins the crumb to it.
 */
async function linkToCollection(
  supabase: SupabaseClient,
  userId: string,
  crumbId: string,
  name: string,
  kind: CollectionKind
) {
  const cleanName = name.trim().toLowerCase();
  if (!cleanName || cleanName.length < 2) return;

  const slug = cleanName
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!slug) return;

  try {
    // 1. Get or create collection
    let collectionId: string | null = null;
    const { data: existing } = await supabase
      .from('collections')
      .select('id')
      .eq('user_id', userId)
      .eq('kind', kind)
      .eq('slug', slug)
      .maybeSingle();

    if (existing?.id) {
      collectionId = existing.id;
    } else {
      const { data: inserted, error: insertError } = await supabase
        .from('collections')
        .insert({
          user_id: userId,
          name: cleanName,
          kind,
          slug,
        })
        .select('id')
        .maybeSingle();

      if (!insertError && inserted?.id) {
        collectionId = inserted.id;
      }
    }

    // 2. Link crumb to collection
    if (collectionId) {
      await supabase
        .from('crumb_collections')
        .insert({
          crumb_id: crumbId,
          collection_id: collectionId,
        })
        .select()
        .maybeSingle();
    }
  } catch (err) {
    console.warn(`[lib/enrichment] Error linking to collection ${name}:`, err);
  }
}

/**
 * Performs full asynchronous enrichment of a newly captured crumb.
 */
export async function enrichCrumb(
  supabase: SupabaseClient,
  params: EnrichmentParams
) {
  const {
    crumbId,
    userId,
    productUrl,
    sourceDomain = new URL(productUrl).hostname.replace(/^www\./, ''),
    imageCandidates,
    title,
    pageMeta,
    tokenHash,
  } = params;

  try {
    // 1. Download and process image
    let downloaded: { buffer: Buffer; mimeType: string } | null = null;
    let chosenSourceUrl: string | null = null;
    let existingStoragePath: string | null = null;

    for (const cand of imageCandidates) {
      if (!cand) continue;

      // Check if candidate is already in Supabase storage
      const storagePrefix = '/storage/v1/object/public/crumb-images/';
      let rawStoragePath: string | null = null;
      if (cand.includes(storagePrefix)) {
        rawStoragePath = decodeURIComponent(cand.slice(cand.indexOf(storagePrefix) + storagePrefix.length).split('?')[0]);
      } else if (!cand.startsWith('http://') && !cand.startsWith('https://') && !cand.startsWith('data:')) {
        rawStoragePath = cand;
      }

      if (rawStoragePath && !rawStoragePath.endsWith('.svg')) {
        try {
          const { data: blob, error: dlErr } = await supabase.storage
            .from('crumb-images')
            .download(rawStoragePath);
          if (blob && !dlErr) {
            const buffer = Buffer.from(await blob.arrayBuffer());
            const mimeType = blob.type || 'image/jpeg';
            if (buffer.length > 50) {
              downloaded = { buffer, mimeType };
              chosenSourceUrl = cand;
              existingStoragePath = rawStoragePath;
              break;
            }
          }
        } catch (storageErr) {
          console.warn('[enrichment] Storage direct download failed, trying network fallback:', storageErr);
        }
      }

      downloaded = await downloadImageWithReferer(cand, productUrl);
      if (downloaded) {
        chosenSourceUrl = cand;
        break;
      }
    }

    // Fallback tile if no candidates succeeded
    if (!downloaded) {
      downloaded = createFallbackPlaceholderTile(sourceDomain);
      chosenSourceUrl = null;
    }

    const { width, height, blurDataUrl } = inspectImage(downloaded.buffer, downloaded.mimeType);

    // 2. Storage URL (reuse existing path if already in storage, else upload)
    let finalStorageUrl: string;
    if (existingStoragePath) {
      finalStorageUrl = existingStoragePath;
    } else {
      const ext = downloaded.mimeType.includes('png')
        ? 'png'
        : downloaded.mimeType.includes('webp')
        ? 'webp'
        : downloaded.mimeType.includes('avif')
        ? 'avif'
        : downloaded.mimeType.includes('svg')
        ? 'svg'
        : 'jpg';
      const hash = crypto.randomBytes(8).toString('hex');
      const storagePath = `${userId}/${Date.now()}-${hash}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from('crumb-images')
        .upload(storagePath, downloaded.buffer, {
          contentType: downloaded.mimeType,
          upsert: false,
        });

      if (uploadError) {
        console.warn('[lib/enrichment] Storage upload failed, falling back to source URL:', uploadError.message);
        finalStorageUrl = chosenSourceUrl || `data:${downloaded.mimeType};base64,${downloaded.buffer.toString('base64')}`;
      } else {
        finalStorageUrl = storagePath;
      }
    }

    // 3. AI Vision Analysis (query only user-created custom boards to prioritize them)
    let userCustomCategories: string[] = [];
    try {
      const { data: userCols } = await supabase
        .from('collections')
        .select('name')
        .eq('user_id', userId)
        .eq('kind', 'custom');
      if (userCols && userCols.length > 0) {
        userCustomCategories = userCols
          .map((c: { name: string }) => c.name?.toLowerCase().trim())
          .filter(Boolean);
      }
    } catch (colErr) {
      console.warn('[lib/enrichment] Error querying custom collections:', colErr);
    }

    let analysis;
    let aiErrorMsg: string | null = null;
    try {
      analysis = await analyzeProduct({
        imageBytes: downloaded.buffer,
        mimeType: downloaded.mimeType,
        title: title || undefined,
        productUrl,
        pageMeta,
        customCategories: userCustomCategories,
      });
    } catch (aiErr) {
      aiErrorMsg = aiErr instanceof Error ? aiErr.message : String(aiErr);
      console.error('[lib/enrichment] AI analysis error:', aiErr);
    }

    // 4. Generate semantic embedding for pgvector search
    const resolvedCategory = analysis
      ? ((analysis.category === 'curios' ? 'misc' : analysis.category) as Category)
      : undefined;
    const mergedTags = analysis
      ? Array.from(new Set([...(analysis.tags || []), ...(analysis.materials || [])])).slice(0, 12)
      : undefined;

    const embeddingText = buildCrumbEmbeddingText({
      title,
      category: resolvedCategory,
      item_type: analysis?.item_type,
      brand: analysis?.brand,
      colors: analysis?.colors,
      aesthetic: analysis?.aesthetic,
      tags: mergedTags,
      source_domain: sourceDomain,
    });
    const embeddingVec = await generateEmbedding(embeddingText, 'RETRIEVAL_DOCUMENT');
    const vectorLiteral = embeddingVec ? formatVectorLiteral(embeddingVec) : null;

    // 5. Persist enriched crumb row (via token-verified RPC when running without cookies/service-role)
    const isSuccess = !!analysis;
    const finalStatus = isSuccess ? 'ready' : 'failed';
    const resolvedPrice =
      (typeof analysis?.price === 'number' && Number.isFinite(analysis.price) ? analysis.price : null) ??
      parseNumericPrice(pageMeta?.price) ??
      parseNumericPrice(title);

    if (tokenHash) {
      const { error: rpcError } = await supabase.rpc('update_crumb_enrichment_with_token', {
        p_token_hash: tokenHash,
        p_crumb_id: crumbId,
        p_image_url: finalStorageUrl,
        p_original_image_url: chosenSourceUrl,
        p_width: width,
        p_height: height,
        p_blur_data_url: blurDataUrl,
        p_source_domain: sourceDomain,
        p_status: finalStatus,
        p_category: resolvedCategory ?? null,
        p_item_type: analysis?.item_type ?? null,
        p_brand: analysis?.brand ?? null,
        p_colors: analysis?.colors ?? null,
        p_aesthetic: analysis?.aesthetic ?? null,
        p_tags: mergedTags ?? null,
        p_embedding: vectorLiteral,
        p_enrichment_error: aiErrorMsg,
        p_price: resolvedPrice,
      });

      if (rpcError) {
        console.error('[lib/enrichment] Token RPC update error:', rpcError.message);
      }
    } else {
      const { data: existingAttempts } = await supabase
        .from('crumbs')
        .select('enrichment_attempts')
        .eq('id', crumbId)
        .maybeSingle();

      const nextAttempts = (existingAttempts?.enrichment_attempts || 0) + 1;

      const updateData: Record<string, unknown> = {
        image_url: finalStorageUrl,
        original_image_url: chosenSourceUrl,
        width,
        height,
        blur_data_url: blurDataUrl,
        source_domain: sourceDomain,
        status: finalStatus,
        enrichment_attempts: nextAttempts,
        enrichment_error: aiErrorMsg,
        last_enriched_at: new Date().toISOString(),
        ...(resolvedPrice !== null ? { price: resolvedPrice } : {}),
        ...(vectorLiteral ? { embedding: vectorLiteral } : {}),
        ...(analysis
          ? {
              category: resolvedCategory,
              item_type: analysis.item_type,
              brand: analysis.brand,
              colors: analysis.colors,
              aesthetic: analysis.aesthetic,
              tags: mergedTags,
            }
          : {}),
      };

      const { error: updateError } = await supabase
        .from('crumbs')
        .update(updateData)
        .eq('id', crumbId);

      if (updateError) {
        console.error('[lib/enrichment] Failed to update crumb row:', updateError.message);
      }
    }

    // 6. Link to user-created custom board only if AI explicitly placed it there
    if (analysis && userCustomCategories.includes(analysis.category.toLowerCase().trim())) {
      await linkToCollection(supabase, userId, crumbId, analysis.category, 'custom');
    }
  } catch (fatalErr) {
    const errText = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
    console.error('[lib/enrichment] Fatal enrichment error:', fatalErr);
    if (tokenHash) {
      await supabase.rpc('update_crumb_enrichment_with_token', {
        p_token_hash: tokenHash,
        p_crumb_id: crumbId,
        p_image_url: null,
        p_original_image_url: null,
        p_width: null,
        p_height: null,
        p_blur_data_url: null,
        p_source_domain: null,
        p_status: 'failed',
        p_enrichment_error: errText,
      });
    } else {
      await supabase
        .from('crumbs')
        .update({ status: 'failed', enrichment_error: errText, last_enriched_at: new Date().toISOString() })
        .eq('id', crumbId);
    }
  }
}
