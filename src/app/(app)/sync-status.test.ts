/**
 * Unit tests for the relative-time formatter used by the header
 * sync chip. Adversarial focus: clock-skew (future timestamps),
 * invalid input, boundary buckets (60s, 1h, 24h).
 */
import { describe, expect, it } from 'vitest';

import { formatRelativeTime } from './sync-status';

const NOW = new Date('2026-06-05T12:00:00Z');

describe('formatRelativeTime', () => {
  it('renders null as "never"', () => {
    expect(formatRelativeTime(null, NOW)).toBe('never');
  });

  it('renders unparseable input as "unknown"', () => {
    expect(formatRelativeTime('not-a-date', NOW)).toBe('unknown');
  });

  it('returns "just now" for diffs under 60 seconds', () => {
    expect(formatRelativeTime('2026-06-05T11:59:31Z', NOW)).toBe('just now');
  });

  it('rounds up to the nearest minute under 1 hour', () => {
    expect(formatRelativeTime('2026-06-05T11:48:00Z', NOW)).toBe('12 min ago');
  });

  it('switches to hours past 60 minutes', () => {
    expect(formatRelativeTime('2026-06-05T09:00:00Z', NOW)).toBe('3 h ago');
  });

  it('switches to days past 24 hours', () => {
    expect(formatRelativeTime('2026-06-03T12:00:00Z', NOW)).toBe('2 d ago');
  });

  it('clamps future timestamps (clock skew) to "just now"', () => {
    expect(formatRelativeTime('2026-06-05T12:05:00Z', NOW)).toBe('just now');
  });
});
