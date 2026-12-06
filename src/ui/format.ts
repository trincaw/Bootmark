import type { SyncStatus } from '../storage/state.js';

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
