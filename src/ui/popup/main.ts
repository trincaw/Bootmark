import { browser } from 'wxt/browser';
import type { StatusPayload } from '../../background/messages.js';
import type { FirstSyncStrategy, PendingSyncConfirmation } from '../../storage/state.js';
import {
  formatFirstSyncChoiceCopy,
  formatRelativeTime,
  formatSyncStatusLabel,
  sendBackgroundMessage,
} from '../client.js';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

let activePending: PendingSyncConfirmation | null = null;
let lastPromptKey: string | null = null;

function getSelectedStrategy(): FirstSyncStrategy | undefined {
  const checked = document.querySelector<HTMLInputElement>(
    'input[name="popup-first-sync"]:checked'
  );
  return (checked?.value as FirstSyncStrategy | undefined) ?? undefined;
}

function clearStrategySelection(): void {
  document
    .querySelectorAll<HTMLInputElement>('input[name="popup-first-sync"]')
    .forEach((input) => {
      input.checked = false;
    });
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

  const setupBanner = el<HTMLDivElement>('setup-banner');
  if (state.lastStatus === 'unconfigured') {
    setupBanner.classList.remove('hidden');
  } else {
    setupBanner.classList.add('hidden');
  }

  const errorBanner = el<HTMLDivElement>('error-banner');
  if (state.lastError) {
    errorBanner.textContent = state.lastError;
    errorBanner.classList.remove('hidden');
  } else {
    errorBanner.classList.add('hidden');
  }

  const confirmBox = el<HTMLDivElement>('confirm-box');
  const choicesBox = el<HTMLDivElement>('first-sync-choices');
  const confirmBtn = el<HTMLButtonElement>('confirm-sync-btn');
  const cancelBtn = el<HTMLButtonElement>('cancel-sync-btn');
  activePending = state.pendingConfirmation;

  if (state.pendingConfirmation) {
    const c = state.pendingConfirmation;
    const promptKey = `${c.reason}:${c.createdAt}`;
    if (c.reason === 'first_sync') {
      if (lastPromptKey !== promptKey) {
        clearStrategySelection();
        lastPromptKey = promptKey;
      }
      const copy = formatFirstSyncChoiceCopy(c);
      el<HTMLDivElement>('confirm-title').textContent = 'Choose first sync approach';
      el<HTMLDivElement>('confirm-detail').textContent = copy.overview;
      el<HTMLSpanElement>('choice-pull-hint').textContent = copy.pullRemoteHint;
      el<HTMLSpanElement>('choice-push-hint').textContent = copy.pushLocalHint;
      el<HTMLSpanElement>('choice-merge-hint').textContent = copy.mergeHint;
      choicesBox.classList.remove('hidden');
      confirmBtn.textContent = 'Apply & Sync';
      confirmBtn.disabled = state.lastStatus === 'syncing' || !getSelectedStrategy();
    } else {
      lastPromptKey = promptKey;
      choicesBox.classList.add('hidden');
      el<HTMLDivElement>('confirm-title').textContent = 'Mass-delete safety guard triggered';
      el<HTMLDivElement>('confirm-detail').textContent =
        `${c.summary} (local changes preview before applying)`;
      confirmBtn.textContent = 'Confirm & Sync';
      confirmBtn.disabled = state.lastStatus === 'syncing';
    }
    cancelBtn.disabled = state.lastStatus === 'syncing';
    confirmBox.classList.remove('hidden');
  } else {
    lastPromptKey = null;
    choicesBox.classList.add('hidden');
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

  document
    .querySelectorAll<HTMLInputElement>('input[name="popup-first-sync"]')
    .forEach((radio) => {
      radio.addEventListener('change', () => {
        if (activePending?.reason === 'first_sync') {
          el<HTMLButtonElement>('confirm-sync-btn').disabled = !getSelectedStrategy();
        }
      });
    });

  el<HTMLButtonElement>('sync-now-btn').addEventListener('click', async () => {
    const btn = el<HTMLButtonElement>('sync-now-btn');
    btn.disabled = true;
    const res = await sendBackgroundMessage({ type: 'SYNC_NOW' });
    if ('status' in res && res.status) renderStatus(res.status);
  });

  el<HTMLButtonElement>('confirm-sync-btn').addEventListener('click', async () => {
    const strategy = activePending?.reason === 'first_sync' ? getSelectedStrategy() : undefined;
    if (activePending?.reason === 'first_sync' && !strategy) {
      return;
    }
    el<HTMLButtonElement>('confirm-sync-btn').disabled = true;
    el<HTMLButtonElement>('cancel-sync-btn').disabled = true;
    const res = await sendBackgroundMessage({
      type: 'CONFIRM_SYNC',
      ...(strategy ? { strategy } : {}),
    });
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
