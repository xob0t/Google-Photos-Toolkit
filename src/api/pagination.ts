import type { PaginatedPage } from '../types';

/** Google can return empty pages. Follow their tokens as long as they advance. */
export function getNextPageId(
  page: PaginatedPage<unknown> | null | undefined,
  requestedPageId: string | null | undefined,
  seen: Set<string>
): string | undefined {
  const next = page?.nextPageId;
  if (next) {
    if (seen.has(next)) throw new Error('Google returned a repeated page token');
    seen.add(next);
  } else if (requestedPageId && !page?.items?.length) {
    // Without a next token we cannot skip a missing continuation safely.
    throw new Error('A page came back empty in the middle of the list');
  }
  return next;
}
