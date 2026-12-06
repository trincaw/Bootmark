import { browser } from 'wxt/browser';
import type { StatusPayload } from '../../background/messages.js';
import {
  formatRelativeTime,
  formatSyncStatusLabel,
  sendBackgroundMessage,
} from '../client.js';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function renderStatus(payload: StatusPayload): void {
  const { settings, state } = payload;

  const badge = el<HTMLSpanElement>('status-badge');
  badge.textContent = formatSyncStatusLabel(state.lastStatus, state.dirty);
  badge.className = 'badge';
  if (state.lastStatus === 'error') {
    badge.classList.add('error');
  } else if (
    state.lastStatus === 'awaiting_confirmation' ||
    state.lastStatus === 'unconfigured' ||
    state.dirty
  ) {
    badge.classList.add('warn');
  } else {
    badge.classList.add('ok');
  }

  el<HTMLSpanElement>('repo-label').textContent = settings.repo || 'Not set';
  el<HTMLSpanElement>('last-sync-label').textContent = formatRelativeTime(state.lastSyncAt);
  el<HTMLSpanElement>('summary-label').textContent = state.lastSummary ?? '—';

  const errorBanner = el<HTMLDivElement>('error-banner');
  if (state.lastError) {
    errorBanner.textContent = state.lastError;
    errorBanner.classList.remove('hidden');
  } else {
    errorBanner.classList.add('hidden');
  }

  const confirmBox = el<HTMLDivElement>('confirm-box');
  if (state.pendingConfirmation) {
    const c = state.pendingConfirmation;
    el<HTMLDivElement>('confirm-title').textContent =
      c.reason === 'first_sync'
        ? 'First-sync dry-run preview'
        : 'Mass-delete safety guard triggered';
    el<HTMLDivElement>('confirm-detail').textContent =
      `${c.summary} (local changes preview before applying)`;
    confirmBox.classList.remove('hidden');
  } else {
    confirmBox.classList.add('hidden');
  }

  const skippedBox = el<HTMLDetailsElement>('skipped-box');
  const skippedList = el<HTMLUListElement>('skipped-list');
  if (state.skippedNodes.length > 0) {
    el<HTMLElement>('skipped-summary').textContent =
      `${state.skippedNodes.length} skipped item(s)`;
    skippedList.replaceChildren(
      ...state.skippedNodes.map((item) => {
        const li = document.createElement('li');
        li.textContent = `${item.title || item.type} — ${item.reason}`;
        return li;
      })
    );
    skippedBox.classList.remove('hidden');
  } else {
    skippedBox.classList.add('hidden');
  }

  const syncBtn = el<HTMLButtonElement>('sync-now-btn');
  syncBtn.disabled =
    state.lastStatus === 'syncing' || state.lastStatus === 'unconfigured';

  const undoBtn = el<HTMLButtonElement>('undo-btn');
  undoBtn.disabled = !state.backupSnapshot || state.lastStatus === 'syncing';
}

async function refresh(): Promise<void> {
  const res = await sendBackgroundMessage({ type: 'GET_STATUS' });
  if (res.ok && 'status' in res) {
    renderStatus(res.status);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void refresh();

  el<HTMLButtonElement>('sync-now-btn').addEventListener('click', async () => {
    const btn = el<HTMLButtonElement>('sync-now-btn');
    btn.disabled = true;
    const res = await sendBackgroundMessage({ type: 'SYNC_NOW' });
    if ('status' in res && res.status) renderStatus(res.status);
  });

  el<HTMLButtonElement>('confirm-sync-btn').addEventListener('click', async () => {
    const res = await sendBackgroundMessage({ type: 'CONFIRM_SYNC' });
    if ('status' in res && res.status) renderStatus(res.status);
  });

  el<HTMLButtonElement>('cancel-sync-btn').addEventListener('click', async () => {
    const res = await sendBackgroundMessage({ type: 'CANCEL_CONFIRMATION' });
    if ('status' in res && res.status) renderStatus(res.status);
  });

  el<HTMLButtonElement>('undo-btn').addEventListener('click', async () => {
    const res = await sendBackgroundMessage({ type: 'UNDO_LAST_SYNC' });
    if ('status' in res && res.status) renderStatus(res.status);
  });

  el<HTMLButtonElement>('options-btn').addEventListener('click', () => {
    void browser.runtime.openOptionsPage();
  });
});
