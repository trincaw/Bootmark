import type { PendingSyncConfirmation, SyncStatus } from '../storage/state.js';

export interface FirstSyncChoiceCopy {
  overview: string;
  pullRemoteHint: string;
  pushLocalHint: string;
  mergeHint: string;
}

export function formatFirstSyncChoiceCopy(c: PendingSyncConfirmation): FirstSyncChoiceCopy {
  const localCount = c.localCount ?? 0;
  const remoteCount = c.remoteCount ?? 0;
  return {
    overview: `Local: ${localCount} item(s) · Remote: ${remoteCount} item(s)`,
    pullRemoteHint: `Deletes ${localCount} local item(s) and pulls ${remoteCount} remote item(s).`,
    pushLocalHint:
      c.remoteExists === false
        ? `Keeps ${localCount} local item(s) and uploads them to GitHub.`
        : `Keeps ${localCount} local item(s) and overwrites ${remoteCount} remote item(s).`,
    mergeHint: `Combines both (+${c.added} added locally, ~${c.conflicts} conflict(s)).`,
  };
}

export function formatSyncStatusLabel(status: SyncStatus, dirty: boolean): string {
  switch (status) {
    case 'unconfigured':
      return 'Not configured';
    case 'syncing':
      return 'Syncing…';
    case 'awaiting_confirmation':
      return 'Needs confirmation';
    case 'error':
      return 'Sync error';
    case 'idle':
      return dirty ? 'Pending changes' : 'Synced';
  }
}

export function getSyncStatusBadgeTone(status: SyncStatus, dirty: boolean): 'ok' | 'warn' | 'error' {
  if (status === 'error') {
    return 'error';
  }
  if (status === 'awaiting_confirmation' || status === 'unconfigured' || dirty) {
    return 'warn';
  }
  return 'ok';
}

export function formatRelativeTime(timestamp: number | null, now = Date.now()): string {
  if (!timestamp) return 'Never';
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(timestamp).toLocaleDateString();
}
