import { describe, expect, it } from 'vitest';
import { formatRelativeTime, formatSyncStatusLabel } from '../../src/ui/format.js';

describe('ui/client helpers', () => {
  it('formats sync status labels cleanly', () => {
    expect(formatSyncStatusLabel('unconfigured', false)).toBe('Not configured');
    expect(formatSyncStatusLabel('syncing', true)).toBe('Syncing…');
    expect(formatSyncStatusLabel('awaiting_confirmation', false)).toBe('Needs confirmation');
    expect(formatSyncStatusLabel('error', false)).toBe('Sync error');
    expect(formatSyncStatusLabel('idle', true)).toBe('Pending changes');
    expect(formatSyncStatusLabel('idle', false)).toBe('Synced');
  });

  it('formats relative timestamps cleanly', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(null, now)).toBe('Never');
    expect(formatRelativeTime(now - 3_000, now)).toBe('Just now');
    expect(formatRelativeTime(now - 45_000, now)).toBe('45s ago');
    expect(formatRelativeTime(now - 12 * 60_000, now)).toBe('12m ago');
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe('3h ago');
  });
});
