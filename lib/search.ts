import type { Crumb } from '@/types/crumb';

export interface SearchFilters {
  brands: string[];
  categories: string[];
  product_types: string[];
  keywords: string[];
  max_price: number | null;
  min_price: number | null;
}

type SearchableCrumb = Pick<
  Crumb,
  'title' | 'brand' | 'item_type' | 'category' | 'source_domain' | 'tags' | 'colors' | 'aesthetic' | 'price'
>;

/** Extracts a numeric price from a number or currency string (e.g. "Rs.2,499.00" -> 2499). */
export function parseNumericPrice(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw !== 'string') return null;

  const cleaned = raw.replace(/,/g, '');
  const match = cleaned.match(/(?:rs\.?|inr|usd|eur|gbp|\$|₹|€|£)\s*(\d+(?:\.\d{1,2})?)/i) ||
    cleaned.match(/\b(\d{2,7}(?:\.\d{1,2})?)\b/);

  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** Returns true if any crumb text or enrichment metadata matches a single query string. */
export function matchesCrumbQuery(crumb: SearchableCrumb, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;

  const fields = [
    crumb.title,
    crumb.brand,
    crumb.item_type,
    crumb.category,
    crumb.source_domain,
    ...(crumb.tags || []),
    ...(crumb.colors || []),
    ...(crumb.aesthetic || []),
  ];

  return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes(q));
}

/** Evaluates structured LLM search filters against a single saved crumb. */
export function matchesStructuredFilters(
  crumb: SearchableCrumb,
  filters: SearchFilters
): boolean {
  // 1. Brands filter
  if (filters.brands.length > 0) {
    const crumbBrand = (crumb.brand || '').toLowerCase();
    const crumbTitle = (crumb.title || '').toLowerCase();
    const crumbDomain = (crumb.source_domain || '').toLowerCase();
    const brandMatched = filters.brands.some((b) => {
      const target = b.toLowerCase();
      return (
        (crumbBrand && crumbBrand === target) ||
        crumbTitle.includes(target) ||
        crumbDomain.includes(target.replace(/[^a-z0-9]/g, ''))
      );
    });
    if (!brandMatched) return false;
  }

  // 2. Categories filter
  if (filters.categories.length > 0) {
    const rawCat = (crumb.category || 'misc').toLowerCase().trim();
    const normCat = rawCat === 'curios' ? 'misc' : rawCat;
    const catMatched = filters.categories.some((c) => c.toLowerCase().trim() === normCat);
    if (!catMatched) return false;
  }

  // 3. Product types filter
  if (filters.product_types.length > 0) {
    const itemType = (crumb.item_type || '').toLowerCase();
    const title = (crumb.title || '').toLowerCase();
    const tags = (crumb.tags || []).map((t) => t.toLowerCase());
    const typeMatched = filters.product_types.some((pt) => {
      const target = pt.toLowerCase();
      return (
        (itemType && (itemType === target || itemType.includes(target) || target.includes(itemType))) ||
        title.includes(target) ||
        tags.some((t) => t.includes(target))
      );
    });
    if (!typeMatched) return false;
  }

  // 4. Price bounds filter
  if (filters.min_price !== null || filters.max_price !== null) {
    const effectivePrice = crumb.price ?? parseNumericPrice(crumb.title);
    if (effectivePrice === null) return false;
    if (filters.min_price !== null && effectivePrice < filters.min_price) return false;
    if (filters.max_price !== null && effectivePrice > filters.max_price) return false;
  }

  // 5. Keywords filter (any keyword matches text/metadata)
  if (filters.keywords.length > 0) {
    const keywordMatched = filters.keywords.some((kw) => matchesCrumbQuery(crumb, kw));
    if (!keywordMatched) return false;
  }

  return true;
}
