import { describe, expect, it } from 'vitest';
import {
  formatFirstSyncChoiceCopy,
  formatRelativeTime,
  formatSyncStatusLabel,
  getSyncStatusBadgeTone,
} from '../../src/ui/format.js';

describe('ui/client helpers', () => {
  it('formats sync status labels cleanly', () => {
    expect(formatSyncStatusLabel('unconfigured', false)).toBe('Not configured');
    expect(formatSyncStatusLabel('syncing', true)).toBe('Syncing…');
    expect(formatSyncStatusLabel('awaiting_confirmation', false)).toBe('Needs confirmation');
    expect(formatSyncStatusLabel('error', false)).toBe('Sync error');
    expect(formatSyncStatusLabel('idle', true)).toBe('Pending changes');
    expect(formatSyncStatusLabel('idle', false)).toBe('Synced');
  });

  it('maps sync status and dirty flag to badge tones', () => {
    expect(getSyncStatusBadgeTone('error', false)).toBe('error');
    expect(getSyncStatusBadgeTone('error', true)).toBe('error');
    expect(getSyncStatusBadgeTone('unconfigured', false)).toBe('warn');
    expect(getSyncStatusBadgeTone('awaiting_confirmation', false)).toBe('warn');
    expect(getSyncStatusBadgeTone('idle', true)).toBe('warn');
    expect(getSyncStatusBadgeTone('idle', false)).toBe('ok');
    expect(getSyncStatusBadgeTone('syncing', false)).toBe('ok');
  });

  it('formats relative timestamps cleanly', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(null, now)).toBe('Never');
    expect(formatRelativeTime(now - 3_000, now)).toBe('Just now');
    expect(formatRelativeTime(now - 45_000, now)).toBe('45s ago');
    expect(formatRelativeTime(now - 12 * 60_000, now)).toBe('12m ago');
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe('3h ago');
  });

  it('formats first-sync approach copy with local and remote counts', () => {
    const existingRemote = formatFirstSyncChoiceCopy({
      reason: 'first_sync',
      createdAt: 1000,
      added: 4,
      deleted: 0,
      updated: 0,
      conflicts: 1,
      deleteRatio: 0,
      baseCount: 10,
      localCount: 10,
      remoteCount: 4,
      remoteExists: true,
      summary: 'Local: 10 item(s) · Remote: 4 item(s)',
    });
    expect(existingRemote.overview).toBe('Local: 10 item(s) · Remote: 4 item(s)');
    expect(existingRemote.pullRemoteHint).toContain('Deletes 10 local item(s)');
    expect(existingRemote.pullRemoteHint).toContain('pulls 4 remote item(s)');
    expect(existingRemote.pushLocalHint).toContain('overwrites 4 remote item(s)');
    expect(existingRemote.mergeHint).toContain('+4 added locally');
    expect(existingRemote.mergeHint).toContain('1 conflict(s)');

    const newRepo = formatFirstSyncChoiceCopy({
      reason: 'first_sync',
      createdAt: 1000,
      added: 0,
      deleted: 0,
      updated: 0,
      conflicts: 0,
      deleteRatio: 0,
      baseCount: 5,
      localCount: 5,
      remoteCount: 0,
      remoteExists: false,
      summary: 'Local: 5 item(s) · Remote: 0 item(s)',
    });
    expect(newRepo.pushLocalHint).toContain('uploads them to GitHub');
  });
});
