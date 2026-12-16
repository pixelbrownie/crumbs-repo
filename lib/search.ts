import type { Crumb } from '@/types/crumb';

type SearchableCrumb = Pick<
  Crumb,
  'title' | 'brand' | 'item_type' | 'category' | 'source_domain' | 'tags' | 'colors' | 'aesthetic'
>;

/** Returns true if any crumb text or enrichment metadata matches the query. */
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
