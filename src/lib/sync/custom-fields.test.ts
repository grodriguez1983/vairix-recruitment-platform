/**
 * Pins the request shape for `/v1/custom-fields`.
 *
 * Teamtailor's `/v1/custom-fields` endpoint rejects
 * `filter[updated-at]` with HTTP 400 (observed 2026-06-05, same
 * behavior as `/v1/uploads` which was probed 2026-05-18). The syncer
 * therefore does a full scan on every run — the catalog is tiny
 * (typically ≤ 50 rows), so iterating it all is cheap and avoids the
 * `sort + shouldStop` workaround that `/v1/uploads` needs.
 *
 * If someone tries to "optimize" by reintroducing the filter, this
 * test will fail loudly.
 */
import { describe, expect, it } from 'vitest';

import { customFieldsSyncer } from './custom-fields';

describe('customFieldsSyncer.buildInitialRequest', () => {
  it('hits /custom-fields with page[size] only on first run', () => {
    const req = customFieldsSyncer.buildInitialRequest(null);
    expect(req.path).toBe('/custom-fields');
    expect(req.params).toEqual({ 'page[size]': '30' });
  });

  it('ignores the cursor — TT 400s on filter[updated-at] for this endpoint', () => {
    const req = customFieldsSyncer.buildInitialRequest('2026-05-18T17:07:00.128+00:00');
    expect(req.params).not.toHaveProperty('filter[updated-at][from]');
    expect(req.params).toEqual({ 'page[size]': '30' });
  });
});
