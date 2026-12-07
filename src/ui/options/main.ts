import { browser } from 'wxt/browser';
import type { StatusPayload } from '../../background/messages.js';
import type {
  BootmarkSettings,
  FirstSyncStrategy,
  PendingSyncConfirmation,
  SyncState,
} from '../../storage/state.js';
import {
  formatFirstSyncChoiceCopy,
  formatRelativeTime,
  formatSyncStatusLabel,
  getSyncStatusBadgeTone,
  sendBackgroundMessage,
} from '../client.js';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

let activePending: PendingSyncConfirmation | null = null;
let lastPromptKey: string | null = null;
let canChooseInitialStrategy = false;
let setupTabInitialized = false;

function setSetupTab(mode: 'import' | 'export'): void {
  const isImport = mode === 'import';
  const importTab = el<HTMLButtonElement>('setup-tab-import');
  const exportTab = el<HTMLButtonElement>('setup-tab-export');
  importTab.classList.toggle('active', isImport);
  exportTab.classList.toggle('active', !isImport);
  importTab.setAttribute('aria-selected', String(isImport));
  exportTab.setAttribute('aria-selected', String(!isImport));
  el<HTMLDivElement>('setup-import-panel').classList.toggle('hidden', !isImport);
  el<HTMLDivElement>('setup-export-panel').classList.toggle('hidden', isImport);
}

function getSelectedConfirmStrategy(): FirstSyncStrategy | undefined {
  const checked = document.querySelector<HTMLInputElement>(
    'input[name="opt-confirm-strategy"]:checked'
  );
  return (checked?.value as FirstSyncStrategy | undefined) ?? undefined;
}

function clearConfirmStrategySelection(): void {
  document
    .querySelectorAll<HTMLInputElement>('input[name="opt-confirm-strategy"]')
    .forEach((input) => {
      input.checked = false;
    });
}

function collectInitialStrategy(): FirstSyncStrategy | null {
  const checked = document.querySelector<HTMLInputElement>(
    'input[name="opt-initial-strategy"]:checked'
  );
  if (!checked || checked.value === 'ask') {
    return null;
  }
  return checked.value as FirstSyncStrategy;
}

function applyInitialStrategySelection(strategy: FirstSyncStrategy | null): void {
  const value = strategy ?? 'ask';
  const target = document.querySelector<HTMLInputElement>(
    `input[name="opt-initial-strategy"][value="${value}"]`
  );
  if (target) {
    target.checked = true;
  }
}

function populateSettingsFields(settings: BootmarkSettings): void {
  el<HTMLInputElement>('repo-input').value = settings.repo;
  el<HTMLInputElement>('branch-input').value = settings.branch;
  el<HTMLInputElement>('token-input').value = settings.token;
  el<HTMLInputElement>('device-name-input').value = settings.deviceName;
  el<HTMLInputElement>('device-id-input').value = settings.deviceId;
  el<HTMLInputElement>('interval-input').value = String(settings.syncIntervalMinutes);
  el<HTMLInputElement>('mass-delete-input').value = String(
    Math.round(settings.massDeleteThreshold * 100)
  );
  el<HTMLInputElement>('load-icons-input').checked = settings.loadBookmarkIcons;
  el<HTMLInputElement>('allow-public-input').checked = settings.allowPublicRepo;
  el<HTMLInputElement>('strip-utm-input').checked = Boolean(
    settings.urlNormalizeOptions.stripUtmParams
  );
  el<HTMLInputElement>('strip-slash-input').checked = Boolean(
    settings.urlNormalizeOptions.stripTrailingSlash
  );

  if (!setupTabInitialized) {
    setSetupTab(settings.repo && settings.token ? 'export' : 'import');
    setupTabInitialized = true;
  }
}

function renderSyncState(state: SyncState): void {
  const statusLabel = formatSyncStatusLabel(state.lastStatus, state.dirty);
  const badge = el<HTMLSpanElement>('opt-status-badge');
  badge.textContent = statusLabel;
  badge.className = `badge ${getSyncStatusBadgeTone(state.lastStatus, state.dirty)}`;

  el<HTMLSpanElement>('opt-status-label').textContent = statusLabel;
  el<HTMLSpanElement>('opt-last-sync').textContent = formatRelativeTime(state.lastSyncAt);
  el<HTMLSpanElement>('opt-last-summary').textContent = state.lastSummary ?? '—';

  const firstLaunchSection = el<HTMLElement>('first-launch-section');
  canChooseInitialStrategy = state.baseTree === null && !state.pendingConfirmation;
  if (canChooseInitialStrategy) {
    applyInitialStrategySelection(state.firstSyncStrategy);
    firstLaunchSection.classList.remove('hidden');
  } else {
    firstLaunchSection.classList.add('hidden');
  }

  const confirmBox = el<HTMLDivElement>('opt-confirm-box');
  const confirmChoices = el<HTMLDivElement>('opt-first-sync-choices');
  const confirmBtn = el<HTMLButtonElement>('opt-confirm-btn');
  const cancelBtn = el<HTMLButtonElement>('opt-cancel-btn');
  activePending = state.pendingConfirmation;

  if (state.pendingConfirmation) {
    const c = state.pendingConfirmation;
    const promptKey = `${c.reason}:${c.createdAt}`;
    if (c.reason === 'first_sync') {
      if (lastPromptKey !== promptKey) {
        clearConfirmStrategySelection();
        lastPromptKey = promptKey;
      }
      const copy = formatFirstSyncChoiceCopy(c);
      el<HTMLElement>('opt-confirm-title').textContent = 'Choose first sync approach';
      el<HTMLElement>('opt-confirm-detail').textContent = copy.overview;
      el<HTMLSpanElement>('opt-choice-pull-hint').textContent = copy.pullRemoteHint;
      el<HTMLSpanElement>('opt-choice-push-hint').textContent = copy.pushLocalHint;
      el<HTMLSpanElement>('opt-choice-merge-hint').textContent = copy.mergeHint;
      confirmChoices.classList.remove('hidden');
      confirmBtn.textContent = 'Apply & Sync';
      confirmBtn.disabled = state.lastStatus === 'syncing' || !getSelectedConfirmStrategy();
    } else {
      lastPromptKey = promptKey;
      confirmChoices.classList.add('hidden');
      el<HTMLElement>('opt-confirm-title').textContent =
        'Mass-delete safety guard triggered';
      el<HTMLElement>('opt-confirm-detail').textContent = c.summary;
      confirmBtn.textContent = 'Confirm & Sync';
      confirmBtn.disabled = state.lastStatus === 'syncing';
    }
    cancelBtn.disabled = state.lastStatus === 'syncing';
    confirmBox.classList.remove('hidden');
  } else {
    lastPromptKey = null;
    confirmChoices.classList.add('hidden');
    confirmBox.classList.add('hidden');
  }

  el<HTMLButtonElement>('opt-sync-btn').disabled = state.lastStatus === 'syncing';
  el<HTMLButtonElement>('opt-undo-btn').disabled =
    !state.backupSnapshot || state.lastStatus === 'syncing';

  const skippedList = el<HTMLUListElement>('opt-skipped-list');
  const skippedEmpty = el<HTMLParagraphElement>('opt-skipped-empty');
  if (state.skippedNodes.length > 0) {
    skippedEmpty.classList.add('hidden');
    skippedList.classList.remove('hidden');
    skippedList.replaceChildren(
      ...state.skippedNodes.map((n) => {
        const li = document.createElement('li');
        li.textContent = `${n.title || n.type} (${n.url ?? n.type}) — ${n.reason}`;
        return li;
      })
    );
  } else {
    skippedEmpty.classList.remove('hidden');
    skippedList.classList.add('hidden');
  }
}

function populateForm(payload: StatusPayload): void {
  populateSettingsFields(payload.settings);
  renderSyncState(payload.state);
}

function collectSettings(): Partial<BootmarkSettings> {
  const interval = Number.parseInt(el<HTMLInputElement>('interval-input').value, 10);
  const thresholdPct = Number.parseFloat(el<HTMLInputElement>('mass-delete-input').value);
  return {
    repo: el<HTMLInputElement>('repo-input').value.trim(),
    branch: el<HTMLInputElement>('branch-input').value.trim(),
    token: el<HTMLInputElement>('token-input').value.trim(),
    deviceName: el<HTMLInputElement>('device-name-input').value.trim(),
    syncIntervalMinutes: Number.isFinite(interval) ? interval : 3,
    massDeleteThreshold: Number.isFinite(thresholdPct) ? thresholdPct / 100 : 0.2,
    loadBookmarkIcons: el<HTMLInputElement>('load-icons-input').checked,
    allowPublicRepo: el<HTMLInputElement>('allow-public-input').checked,
    urlNormalizeOptions: {
      stripUtmParams: el<HTMLInputElement>('strip-utm-input').checked,
      stripTrailingSlash: el<HTMLInputElement>('strip-slash-input').checked,
    },
  };
}

function showFeedback(text: string, isError = false): void {
  const box = el<HTMLDivElement>('feedback-banner');
  box.textContent = text;
  box.className = isError ? 'banner error' : 'banner';
  box.classList.remove('hidden');
}

document.addEventListener('DOMContentLoaded', async () => {
  const initial = await sendBackgroundMessage({ type: 'GET_STATUS' });
  if (initial.ok && 'status' in initial) {
    populateForm(initial.status);
  } else if (!initial.ok) {
    showFeedback(initial.error, true);
  }

  browser.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.bootmark_state) {
      return;
    }
    void sendBackgroundMessage({ type: 'GET_STATUS' }).then((res) => {
      if (res.ok && 'status' in res) {
        renderSyncState(res.status.state);
      }
    });
  });

  document
    .querySelectorAll<HTMLInputElement>('input[name="opt-confirm-strategy"]')
    .forEach((radio) => {
      radio.addEventListener('change', () => {
        if (activePending?.reason === 'first_sync') {
          el<HTMLButtonElement>('opt-confirm-btn').disabled = !getSelectedConfirmStrategy();
        }
      });
    });

  el<HTMLFormElement>('settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const res = await sendBackgroundMessage({
      type: 'SAVE_SETTINGS',
      settings: collectSettings(),
      ...(canChooseInitialStrategy ? { firstSyncStrategy: collectInitialStrategy() } : {}),
    });
    if (res.ok && 'status' in res) {
      populateForm(res.status);
      showFeedback('Settings saved to local storage.');
    } else if (!res.ok) {
      showFeedback(res.error, true);
    }
  });

  el<HTMLButtonElement>('test-conn-btn').addEventListener('click', async () => {
    showFeedback('Testing GitHub connection…');
    const res = await sendBackgroundMessage({
      type: 'TEST_CONNECTION',
      settings: collectSettings(),
    });
    if (res.ok && 'connection' in res) {
      const c = res.connection;
      if (c.ok) {
        showFeedback(
          `Connected to ${c.fullName} (${c.isPrivate ? 'private' : 'PUBLIC'}, default branch: ${c.defaultBranch}).`
        );
      } else {
        showFeedback(c.error ?? 'Connection check failed.', true);
      }
    } else if (!res.ok) {
      showFeedback(res.error, true);
    }
  });

  el<HTMLButtonElement>('opt-sync-btn').addEventListener('click', async () => {
    const syncBtn = el<HTMLButtonElement>('opt-sync-btn');
    syncBtn.disabled = true;
    try {
      const initialStrategy = canChooseInitialStrategy ? collectInitialStrategy() : undefined;
      const saveRes = await sendBackgroundMessage({
        type: 'SAVE_SETTINGS',
        settings: collectSettings(),
        ...(canChooseInitialStrategy ? { firstSyncStrategy: initialStrategy ?? null } : {}),
      });
      if (!saveRes.ok) {
        showFeedback(saveRes.error, true);
        return;
      }

      const res = await sendBackgroundMessage({
        type: 'SYNC_NOW',
        ...(initialStrategy ? { firstSyncStrategy: initialStrategy } : {}),
      });
      if (res.ok && 'status' in res) {
        populateForm(res.status);
        if (res.status.state.lastError) {
          showFeedback(res.status.state.lastError, true);
        } else if (res.status.state.pendingConfirmation?.reason === 'first_sync') {
          showFeedback('Choose a first-sync approach above to complete your initial sync.');
        } else {
          showFeedback(
            `Sync state: ${res.status.state.lastStatus} (${res.status.state.lastSummary ?? 'up to date'})`
          );
        }
      } else if (!res.ok) {
        if (res.status) {
          populateForm(res.status);
        }
        showFeedback(res.error, true);
      }
    } finally {
      syncBtn.disabled = false;
    }
  });

  el<HTMLButtonElement>('opt-confirm-btn').addEventListener('click', async () => {
    const strategy =
      activePending?.reason === 'first_sync' ? getSelectedConfirmStrategy() : undefined;
    if (activePending?.reason === 'first_sync' && !strategy) {
      return;
    }
    el<HTMLButtonElement>('opt-confirm-btn').disabled = true;
    el<HTMLButtonElement>('opt-cancel-btn').disabled = true;
    const res = await sendBackgroundMessage({
      type: 'CONFIRM_SYNC',
      ...(strategy ? { strategy } : {}),
    });
    if (res.ok && 'status' in res) {
      populateForm(res.status);
      if (res.status.state.lastError) {
        showFeedback(res.status.state.lastError, true);
      } else {
        showFeedback('Confirmed sync completed.');
      }
    } else if (!res.ok) {
      if (res.status) {
        populateForm(res.status);
      }
      showFeedback(res.error, true);
    }
  });

  el<HTMLButtonElement>('opt-cancel-btn').addEventListener('click', async () => {
    const res = await sendBackgroundMessage({ type: 'CANCEL_CONFIRMATION' });
    if (res.ok && 'status' in res) {
      populateForm(res.status);
      showFeedback('Pending sync cancelled.');
    } else if (!res.ok) {
      showFeedback(res.error, true);
    }
  });

  el<HTMLButtonElement>('opt-undo-btn').addEventListener('click', async () => {
    const res = await sendBackgroundMessage({ type: 'UNDO_LAST_SYNC' });
    if (res.ok && 'status' in res) {
      populateForm(res.status);
      showFeedback('Restored local bookmarks from pre-sync backup.');
    } else if (!res.ok) {
      showFeedback(res.error, true);
    }
  });

  el<HTMLButtonElement>('setup-tab-import').addEventListener('click', () => {
    setSetupTab('import');
  });

  el<HTMLButtonElement>('setup-tab-export').addEventListener('click', () => {
    setSetupTab('export');
  });

  el<HTMLButtonElement>('export-code-btn').addEventListener('click', async () => {
    const btn = el<HTMLButtonElement>('export-code-btn');
    btn.disabled = true;
    btn.textContent = 'Generating…';
    try {
      const res = await sendBackgroundMessage({
        type: 'EXPORT_SETUP_CODE',
        settings: collectSettings(),
      });
      if (res.ok && 'setupCode' in res) {
        el<HTMLTextAreaElement>('export-code-output').value = res.setupCode;
        el<HTMLDivElement>('export-output-wrap').classList.remove('hidden');
        showFeedback(
          'Setup code generated. Treat it like a password and paste it into your next profile.'
        );
      } else if (!res.ok) {
        showFeedback(res.error, true);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate Setup Code';
    }
  });

  el<HTMLButtonElement>('copy-setup-code-btn').addEventListener('click', async () => {
    const output = el<HTMLTextAreaElement>('export-code-output');
    if (!output.value) return;
    try {
      await navigator.clipboard.writeText(output.value);
    } catch {
      output.select();
      document.execCommand('copy');
    }
    showFeedback('Setup code copied to clipboard.');
  });

  el<HTMLButtonElement>('clear-setup-code-btn').addEventListener('click', () => {
    el<HTMLTextAreaElement>('export-code-output').value = '';
    el<HTMLDivElement>('export-output-wrap').classList.add('hidden');
  });

  el<HTMLButtonElement>('import-code-btn').addEventListener('click', async () => {
    const codeInput = el<HTMLTextAreaElement>('import-code-input');
    const code = codeInput.value;

    if (!code.trim()) {
      showFeedback('Paste a setup code first.', true);
      return;
    }

    const btn = el<HTMLButtonElement>('import-code-btn');
    btn.disabled = true;
    btn.textContent = 'Applying…';
    try {
      const res = await sendBackgroundMessage({
        type: 'IMPORT_SETUP_CODE',
        code,
      });
      if (res.ok && 'status' in res) {
        codeInput.value = '';
        populateForm(res.status);
        showFeedback(
          'Setup code applied and settings saved! Choose your initial sync approach below or click "Save & Sync Now".'
        );
      } else if (!res.ok) {
        showFeedback(res.error, true);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Apply Setup Code';
    }
  });
});
