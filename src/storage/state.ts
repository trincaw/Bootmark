import type { SerializedIdMap, SkippedNodeInfo } from '../adapters/index.js';
import type { BookmarkTree, UrlNormalizeOptions } from '../core/index.js';

export interface StorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface BootmarkSettings {
  repo: string;
  branch: string;
  token: string;
  deviceId: string;
  deviceName: string;
  syncIntervalMinutes: number;
  allowPublicRepo: boolean;
  massDeleteThreshold: number;
  loadBookmarkIcons: boolean;
  urlNormalizeOptions: UrlNormalizeOptions;
}

export type FirstSyncStrategy = 'pull_remote' | 'push_local' | 'merge';

export interface PendingSyncConfirmation {
  reason: 'first_sync' | 'mass_delete';
  createdAt: number;
  added: number;
  deleted: number;
  updated: number;
  conflicts: number;
  deleteRatio: number;
  baseCount: number;
  summary: string;
  localCount?: number;
  remoteCount?: number;
  remoteExists?: boolean;
}

export interface UndoBackup {
  createdAt: number;
  localTree: BookmarkTree;
  baseTree: BookmarkTree | null;
  idMap: SerializedIdMap;
}

export type SyncStatus =
  | 'unconfigured'
  | 'idle'
  | 'syncing'
  | 'error'
  | 'awaiting_confirmation';

export interface SyncState {
  baseTree: BookmarkTree | null;
  idMap: SerializedIdMap;
  remoteEtag: string | null;
  remoteSha: string | null;
  metaSha: string | null;
  dirty: boolean;
  lastSyncAt: number | null;
  lastStatus: SyncStatus;
  lastError: string | null;
  lastSummary: string | null;
  skippedNodes: SkippedNodeInfo[];
  pendingConfirmation: PendingSyncConfirmation | null;
  firstSyncStrategy: FirstSyncStrategy | null;
  backupSnapshot: UndoBackup | null;
}

const SETTINGS_KEY = 'bootmark_settings';
const STATE_KEY = 'bootmark_state';

export function createDefaultSettings(deviceId: string, deviceName = 'Browser'): BootmarkSettings {
  return {
    repo: '',
    branch: '',
    token: '',
    deviceId,
    deviceName,
    syncIntervalMinutes: 3,
    allowPublicRepo: false,
    massDeleteThreshold: 0.2,
    loadBookmarkIcons: true,
    urlNormalizeOptions: {
      stripUtmParams: false,
      stripTrailingSlash: false,
    },
  };
}

export function createDefaultSyncState(): SyncState {
  return {
    baseTree: null,
    idMap: { browserToSync: {}, syncToBrowser: {} },
    remoteEtag: null,
    remoteSha: null,
    metaSha: null,
    dirty: false,
    lastSyncAt: null,
    lastStatus: 'unconfigured',
    lastError: null,
    lastSummary: null,
    skippedNodes: [],
    pendingConfirmation: null,
    firstSyncStrategy: null,
    backupSnapshot: null,
  };
}

export function inferDefaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const browser = /\bFirefox\//i.test(ua)
    ? 'Firefox'
    : /\bEdg\//i.test(ua)
      ? 'Edge'
      : 'Chrome';
  const os = /\bMac/i.test(ua)
    ? 'macOS'
    : /\bWindows/i.test(ua)
      ? 'Windows'
      : /\bLinux/i.test(ua)
        ? 'Linux'
        : 'Device';
  return `${browser}/${os}`;
}

/**
 * Local-only persistence store (strictly `storage.local`, never `storage.sync`).
 */
export class StateStore {
  private readonly storage: StorageAreaLike;
  private readonly idGenerator: () => string;

  constructor(storage: StorageAreaLike, idGenerator: () => string = () => crypto.randomUUID()) {
    this.storage = storage;
    this.idGenerator = idGenerator;
  }

  async getSettings(): Promise<BootmarkSettings> {
    const raw = await this.storage.get(SETTINGS_KEY);
    const saved = raw[SETTINGS_KEY] as Partial<BootmarkSettings> | undefined;
    if (!saved || !saved.deviceId) {
      const defaults = createDefaultSettings(this.idGenerator(), inferDefaultDeviceName());
      const merged: BootmarkSettings = {
        ...defaults,
        ...saved,
        deviceId: saved?.deviceId || defaults.deviceId,
        deviceName: saved?.deviceName || defaults.deviceName,
        urlNormalizeOptions: {
          ...defaults.urlNormalizeOptions,
          ...saved?.urlNormalizeOptions,
        },
      };
      await this.storage.set({ [SETTINGS_KEY]: merged });
      return merged;
    }

    const defaults = createDefaultSettings(saved.deviceId, saved.deviceName ?? 'Browser');
    return {
      ...defaults,
      ...saved,
      syncIntervalMinutes: Math.max(1, Math.min(5, Math.round(saved.syncIntervalMinutes ?? 3))),
      massDeleteThreshold: Math.max(
        0.05,
        Math.min(1, Number.isFinite(saved.massDeleteThreshold) ? saved.massDeleteThreshold! : 0.2)
      ),
      urlNormalizeOptions: {
        ...defaults.urlNormalizeOptions,
        ...saved.urlNormalizeOptions,
      },
    };
  }

  async saveSettings(patch: Partial<BootmarkSettings>): Promise<BootmarkSettings> {
    const current = await this.getSettings();
    const next: BootmarkSettings = {
      ...current,
      ...patch,
      deviceId: current.deviceId,
      repo: (patch.repo ?? current.repo).trim(),
      branch: (patch.branch ?? current.branch).trim(),
      token: (patch.token ?? current.token).trim(),
      deviceName: (patch.deviceName ?? current.deviceName).trim() || current.deviceName,
      syncIntervalMinutes: Math.max(
        1,
        Math.min(5, Math.round(patch.syncIntervalMinutes ?? current.syncIntervalMinutes))
      ),
      massDeleteThreshold: Math.max(
        0.05,
        Math.min(1, patch.massDeleteThreshold ?? current.massDeleteThreshold)
      ),
      loadBookmarkIcons: patch.loadBookmarkIcons ?? current.loadBookmarkIcons,
      urlNormalizeOptions: {
        ...current.urlNormalizeOptions,
        ...patch.urlNormalizeOptions,
      },
    };
    await this.storage.set({ [SETTINGS_KEY]: next });
    return next;
  }

  async getState(): Promise<SyncState> {
    const raw = await this.storage.get(STATE_KEY);
    const saved = raw[STATE_KEY] as Partial<SyncState> | undefined;
    const defaults = createDefaultSyncState();
    if (!saved) {
      return defaults;
    }
    return {
      ...defaults,
      ...saved,
      idMap: saved.idMap ?? defaults.idMap,
      skippedNodes: saved.skippedNodes ?? [],
      firstSyncStrategy: saved.firstSyncStrategy ?? null,
    };
  }

  async updateState(patch: Partial<SyncState>): Promise<SyncState> {
    const current = await this.getState();
    const next: SyncState = {
      ...current,
      ...patch,
    };
    await this.storage.set({ [STATE_KEY]: next });
    return next;
  }

  async resetSyncState(): Promise<SyncState> {
    const fresh = createDefaultSyncState();
    await this.storage.set({ [STATE_KEY]: fresh });
    return fresh;
  }
}
