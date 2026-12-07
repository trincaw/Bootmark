import {
  type BookmarksApi,
  IdMap,
  type SkippedNodeInfo,
  applyTreeOps,
  readCanonicalTree,
} from '../adapters/index.js';
import {
  type BookmarkTree,
  createEmptyTree,
  diffTrees,
  formatDiffSummary,
  isMassDelete,
  mergeTrees,
  parseTree,
  serializeTree,
  treesContentEqual,
} from '../core/index.js';
import {
  ProviderError,
  type StorageProvider,
  isConflictError,
} from '../providers/index.js';
import type {
  BootmarkSettings,
  FirstSyncStrategy,
  PendingSyncConfirmation,
  StateStore,
  SyncState,
} from '../storage/state.js';
import { SyncLock } from './lock.js';

export const BOOKMARKS_FILE_PATH = 'bookmarks.json';
export const META_FILE_PATH = 'meta.json';

export interface SyncRunOptions {
  confirmFirstSync?: boolean;
  confirmMassDelete?: boolean;
  firstSyncStrategy?: FirstSyncStrategy;
  force?: boolean;
}

export interface SyncRunResult {
  outcome:
    | 'unconfigured'
    | 'locked'
    | 'up_to_date'
    | 'synced'
    | 'awaiting_confirmation'
    | 'error';
  summary?: string;
  error?: string;
  state: SyncState;
}

export interface SyncEngineDeps {
  bookmarks: BookmarksApi;
  store: StateStore;
  createProvider: (settings: BootmarkSettings) => StorageProvider;
  lock?: SyncLock;
  now?: () => number;
  idGenerator?: () => string;
  maxConflictRetries?: number;
  onBookmarksLoaded?: (urls: string[]) => void;
}

export class SyncEngine {
  private readonly bookmarks: BookmarksApi;
  private readonly store: StateStore;
  private readonly createProvider: (settings: BootmarkSettings) => StorageProvider;
  private readonly lock: SyncLock;
  private readonly now: () => number;
  private readonly idGenerator?: () => string;
  private readonly maxConflictRetries: number;
  private readonly onBookmarksLoaded?: (urls: string[]) => void;
  private applying = false;

  constructor(deps: SyncEngineDeps) {
    this.bookmarks = deps.bookmarks;
    this.store = deps.store;
    this.createProvider = deps.createProvider;
    this.lock = deps.lock ?? new SyncLock();
    this.now = deps.now ?? (() => Date.now());
    this.idGenerator = deps.idGenerator;
    this.maxConflictRetries = deps.maxConflictRetries ?? 3;
    this.onBookmarksLoaded = deps.onBookmarksLoaded;
  }

  isApplying(): boolean {
    return this.applying;
  }

  async markDirty(): Promise<void> {
    await this.store.updateState({ dirty: true });
  }

  async testConnection(override?: Partial<BootmarkSettings>): Promise<{
    ok: boolean;
    fullName?: string;
    isPrivate?: boolean;
    defaultBranch?: string;
    error?: string;
  }> {
    const saved = await this.store.getSettings();
    const settings: BootmarkSettings = {
      ...saved,
      ...override,
      repo: (override?.repo ?? saved.repo).trim(),
      token: (override?.token ?? saved.token).trim(),
      branch: (override?.branch ?? saved.branch).trim(),
    };
    try {
      const provider = this.createProvider(settings);
      const info = await provider.getRepoInfo();
      if (!info.isPrivate && !settings.allowPublicRepo) {
        return {
          ok: false,
          fullName: info.fullName,
          isPrivate: info.isPrivate,
          defaultBranch: info.defaultBranch,
          error: `Repository "${info.fullName}" is public. Bootmark refuses public repos unless explicitly overridden.`,
        };
      }
      return {
        ok: true,
        fullName: info.fullName,
        isPrivate: info.isPrivate,
        defaultBranch: info.defaultBranch,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async cancelConfirmation(): Promise<SyncState> {
    const current = await this.store.getState();
    return this.store.updateState({
      pendingConfirmation: null,
      firstSyncStrategy: null,
      lastStatus: current.baseTree ? 'idle' : 'idle',
      lastError: null,
    });
  }

  async undoLastSync(): Promise<SyncRunResult> {
    const lockRes = await this.lock.withLock(async () => {
      const state = await this.store.getState();
      if (!state.backupSnapshot) {
        return {
          outcome: 'error' as const,
          error: 'No backup snapshot available to undo.',
          state,
        };
      }

      this.applying = true;
      let applyRes;
      try {
        applyRes = await applyTreeOps(this.bookmarks, state.backupSnapshot.localTree, {
          idMap: IdMap.fromJSON(state.backupSnapshot.idMap),
        });
      } finally {
        this.applying = false;
      }

      const nextState = await this.store.updateState({
        baseTree: state.backupSnapshot.baseTree,
        idMap: applyRes.idMap.toJSON(),
        dirty: true,
        lastStatus: 'idle',
        lastError: null,
        lastSummary: 'Undid last sync locally',
        skippedNodes: applyRes.skipped,
        pendingConfirmation: null,
        backupSnapshot: null,
      });

      if (applyRes.loadedBookmarkUrls.length > 0) {
        const settings = await this.store.getSettings();
        if (settings.loadBookmarkIcons) {
          this.onBookmarksLoaded?.(applyRes.loadedBookmarkUrls);
        }
      }

      return {
        outcome: 'synced' as const,
        summary: 'Undid last sync locally',
        state: nextState,
      };
    });

    if (!lockRes.acquired) {
      return {
        outcome: 'locked',
        error: 'Sync is already in progress.',
        state: await this.store.getState(),
      };
    }
    return lockRes.value;
  }

  async sync(options: SyncRunOptions = {}): Promise<SyncRunResult> {
    const lockRes = await this.lock.withLock(() => this.runSyncCycle(options));
    if (!lockRes.acquired) {
      return {
        outcome: 'locked',
        error: 'Sync lock timeout: another sync is currently running.',
        state: await this.store.getState(),
      };
    }
    return lockRes.value;
  }

  private async runSyncCycle(options: SyncRunOptions): Promise<SyncRunResult> {
    const settings = await this.store.getSettings();
    let state = await this.store.getState();

    if (!settings.repo || !settings.token) {
      state = await this.store.updateState({
        lastStatus: 'unconfigured',
        lastError: null,
      });
      return { outcome: 'unconfigured', state };
    }

    state = await this.store.updateState({
      lastStatus: 'syncing',
      lastError: null,
    });

    try {
      const provider = this.createProvider(settings);

      // Safety: refuse public repositories unless explicitly overridden
      const repoInfo = await provider.getRepoInfo();
      if (!repoInfo.isPrivate && !settings.allowPublicRepo) {
        throw new ProviderError(
          'PUBLIC_REPO_FORBIDDEN',
          `Refusing to sync with public repository "${repoInfo.fullName}". Make the repo private or enable the explicit override in Options.`
        );
      }

      const initialEtag =
        options.force || state.baseTree === null ? undefined : (state.remoteEtag ?? undefined);
      const remoteRead = await provider.readFile(BOOKMARKS_FILE_PATH, initialEtag);

      let currentRemote: BookmarkTree;
      let currentRemoteSha: string | null;
      let currentRemoteEtag: string | null;
      let remoteUnchanged = false;

      if (remoteRead.status === 'not_modified') {
        remoteUnchanged = true;
        currentRemote = state.baseTree ?? createEmptyTree();
        currentRemoteSha = state.remoteSha;
        currentRemoteEtag = remoteRead.etag ?? state.remoteEtag;
      } else if (remoteRead.status === 'not_found') {
        currentRemote = createEmptyTree();
        currentRemoteSha = null;
        currentRemoteEtag = null;
      } else {
        currentRemote = parseTree(remoteRead.content);
        currentRemoteSha = remoteRead.sha;
        currentRemoteEtag = remoteRead.etag ?? null;
      }

      const baseTree = state.baseTree ?? createEmptyTree();
      const isFirstSync = state.baseTree === null;
      const effectiveFirstSyncStrategy: FirstSyncStrategy | undefined = isFirstSync
        ? (options.firstSyncStrategy ??
          state.firstSyncStrategy ??
          (options.confirmFirstSync ? 'merge' : undefined))
        : undefined;
      const matchTree =
        effectiveFirstSyncStrategy === 'pull_remote' ||
        effectiveFirstSyncStrategy === 'push_local'
          ? null
          : (state.baseTree ?? currentRemote);

      let localRead = readCanonicalTree(await this.bookmarks.getTree(), {
        idMap: IdMap.fromJSON(state.idMap),
        deviceId: settings.deviceId,
        now: this.now(),
        baseTree: state.baseTree,
        matchTree,
        urlOptions: settings.urlNormalizeOptions,
        idGenerator: this.idGenerator,
      });

      // Fast skip: neither remote nor local changed relative to base
      const nothingChanged =
        !state.dirty &&
        state.baseTree !== null &&
        treesContentEqual(localRead.tree, state.baseTree) &&
        (remoteUnchanged || treesContentEqual(currentRemote, state.baseTree));

      if (nothingChanged) {
        const nextState = await this.store.updateState({
          remoteSha: currentRemoteSha,
          remoteEtag: currentRemoteEtag,
          lastStatus: 'idle',
          lastError: null,
          pendingConfirmation: null,
        });
        return { outcome: 'up_to_date', state: nextState };
      }

      // First-sync dry-run preview before touching local or remote bookmarks
      const localCount = Object.keys(localRead.tree.nodes).length;
      const remoteCount = Object.keys(currentRemote.nodes).length;
      const hasExistingData = remoteCount > 0 || localCount > 0;
      if (isFirstSync && hasExistingData && !effectiveFirstSyncStrategy) {
        const previewMerge = mergeTrees(createEmptyTree(), localRead.tree, currentRemote);
        const localDiff = diffTrees(localRead.tree, previewMerge.tree);
        const confirmation: PendingSyncConfirmation = {
          reason: 'first_sync',
          createdAt: this.now(),
          added: localDiff.stats.addedCount,
          deleted: localDiff.stats.deletedCount,
          updated: localDiff.stats.updatedCount,
          conflicts: previewMerge.conflicts.length,
          deleteRatio: localDiff.stats.deleteRatio,
          baseCount: localDiff.stats.baseCount,
          localCount,
          remoteCount,
          remoteExists: currentRemoteSha !== null,
          summary: `Local: ${localCount} item(s) · Remote: ${remoteCount} item(s) (+${localDiff.stats.addedCount} / ~${previewMerge.conflicts.length} conflicts)`,
        };
        const nextState = await this.store.updateState({
          lastStatus: 'awaiting_confirmation',
          pendingConfirmation: confirmation,
          lastError: null,
        });
        return { outcome: 'awaiting_confirmation', state: nextState };
      }

      // Apply chosen first-sync strategy or 3-way merge + bounded CAS push retry loop
      let backupSaved = false;
      let latestSkipped: SkippedNodeInfo[] = [];
      let latestIdMap = localRead.idMap;
      let finalTree: BookmarkTree = localRead.tree;
      let pushSummary = 'no changes';
      const loadedBookmarkUrls = new Set<string>();

      for (let attempt = 0; attempt <= this.maxConflictRetries; attempt++) {
        let conflictsCount = 0;
        if (effectiveFirstSyncStrategy === 'push_local') {
          finalTree = localRead.tree;
        } else if (effectiveFirstSyncStrategy === 'pull_remote') {
          finalTree = currentRemote;
        } else {
          const merged = mergeTrees(baseTree, localRead.tree, currentRemote);
          finalTree = merged.tree;
          conflictsCount = merged.conflicts.length;
        }

        const localDiff = diffTrees(localRead.tree, finalTree);
        const remoteDiff = diffTrees(currentRemote, finalTree);

        // Mass-delete guard (skipped when user explicitly chose replace-local or replace-remote on first sync)
        const skipMassDeleteGuard =
          options.confirmMassDelete ||
          effectiveFirstSyncStrategy === 'pull_remote' ||
          effectiveFirstSyncStrategy === 'push_local';
        if (!skipMassDeleteGuard) {
          const localMassDelete = isMassDelete(localDiff, {
            threshold: settings.massDeleteThreshold,
          });
          const remoteMassDelete = isMassDelete(remoteDiff, {
            threshold: settings.massDeleteThreshold,
          });
          if (localMassDelete || remoteMassDelete) {
            const offending = localMassDelete ? localDiff : remoteDiff;
            const confirmation: PendingSyncConfirmation = {
              reason: 'mass_delete',
              createdAt: this.now(),
              added: localDiff.stats.addedCount,
              deleted: offending.stats.deletedCount,
              updated: localDiff.stats.updatedCount,
              conflicts: conflictsCount,
              deleteRatio: offending.stats.deleteRatio,
              baseCount: offending.stats.baseCount,
              summary: `Would delete ${offending.stats.deletedCount} of ${offending.stats.baseCount} items (${Math.round(offending.stats.deleteRatio * 100)}%)`,
            };
            const nextState = await this.store.updateState({
              lastStatus: 'awaiting_confirmation',
              pendingConfirmation: confirmation,
              lastError: null,
            });
            return { outcome: 'awaiting_confirmation', state: nextState };
          }
        }

        if (effectiveFirstSyncStrategy !== 'push_local') {
          // Save backup before mutating local browser bookmarks
          if (!backupSaved) {
            await this.store.updateState({
              backupSnapshot: {
                createdAt: this.now(),
                localTree: localRead.tree,
                baseTree: state.baseTree,
                idMap: localRead.idMap.toJSON(),
              },
            });
            backupSaved = true;
          }

          // Apply target tree locally (fresh idMap on initial pull_remote so all pre-existing local nodes are removed)
          const applyIdMap =
            effectiveFirstSyncStrategy === 'pull_remote' && attempt === 0
              ? new IdMap()
              : latestIdMap;
          this.applying = true;
          try {
            const applyRes = await applyTreeOps(this.bookmarks, finalTree, {
              idMap: applyIdMap,
            });
            latestIdMap = applyRes.idMap;
            latestSkipped = applyRes.skipped;
            for (const url of applyRes.loadedBookmarkUrls) {
              loadedBookmarkUrls.add(url);
            }
          } finally {
            this.applying = false;
          }
        }

        // Push to remote if target differs from remote (or remote didn't exist yet)
        const needsPush =
          effectiveFirstSyncStrategy === 'pull_remote'
            ? currentRemoteSha === null
            : currentRemoteSha === null || !treesContentEqual(finalTree, currentRemote);

        const remoteSummary = formatDiffSummary(remoteDiff);
        pushSummary =
          effectiveFirstSyncStrategy === 'pull_remote'
            ? formatDiffSummary(localDiff)
            : !needsPush
              ? formatDiffSummary(localDiff)
              : remoteSummary;

        if (!needsPush) {
          break;
        }

        const commitMsg = `Bootmark sync (${remoteSummary}) from ${settings.deviceName}`;

        try {
          const writeRes = await provider.writeFile(
            BOOKMARKS_FILE_PATH,
            serializeTree(finalTree),
            commitMsg,
            currentRemoteSha
          );
          currentRemoteSha = writeRes.sha;
          currentRemoteEtag = null; // ETag invalidated by our write; next read refreshes

          // Update meta.json best-effort
          await this.writeMetaBestEffort(provider, settings, state.metaSha, remoteSummary, finalTree)
            .then((newMetaSha) => {
              if (newMetaSha) state.metaSha = newMetaSha;
            })
            .catch(() => {});
          break;
        } catch (err) {
          if (isConflictError(err) && attempt < this.maxConflictRetries) {
            const refreshed = await provider.readFile(BOOKMARKS_FILE_PATH);
            if (refreshed.status === 'ok') {
              currentRemote = parseTree(refreshed.content);
              currentRemoteSha = refreshed.sha;
              currentRemoteEtag = refreshed.etag ?? null;
            } else if (refreshed.status === 'not_found') {
              currentRemote = createEmptyTree();
              currentRemoteSha = null;
              currentRemoteEtag = null;
            }
            if (
              effectiveFirstSyncStrategy !== 'push_local' &&
              effectiveFirstSyncStrategy !== 'pull_remote'
            ) {
              localRead = readCanonicalTree(await this.bookmarks.getTree(), {
                idMap: latestIdMap,
                deviceId: settings.deviceId,
                now: this.now(),
                baseTree: state.baseTree,
                matchTree: currentRemote,
                urlOptions: settings.urlNormalizeOptions,
                idGenerator: this.idGenerator,
              });
            }
            continue;
          }
          throw err;
        }
      }

      // Save new base ONLY after both apply and push succeed
      const completedState = await this.store.updateState({
        baseTree: finalTree,
        idMap: latestIdMap.toJSON(),
        remoteSha: currentRemoteSha,
        remoteEtag: currentRemoteEtag,
        metaSha: state.metaSha,
        dirty: false,
        lastSyncAt: this.now(),
        lastStatus: 'idle',
        lastError: null,
        lastSummary: pushSummary,
        skippedNodes: latestSkipped,
        pendingConfirmation: null,
        firstSyncStrategy: null,
      });

      if (settings.loadBookmarkIcons && loadedBookmarkUrls.size > 0) {
        this.onBookmarksLoaded?.([...loadedBookmarkUrls]);
      }

      return {
        outcome: 'synced',
        summary: pushSummary,
        state: completedState,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errorState = await this.store.updateState({
        lastStatus: 'error',
        lastError: message,
      });
      return {
        outcome: 'error',
        error: message,
        state: errorState,
      };
    }
  }

  private async writeMetaBestEffort(
    provider: StorageProvider,
    settings: BootmarkSettings,
    knownMetaSha: string | null,
    summary: string,
    tree: BookmarkTree
  ): Promise<string | null> {
    let sha = knownMetaSha;
    if (!sha) {
      const existing = await provider.readFile(META_FILE_PATH);
      if (existing.status === 'ok') {
        sha = existing.sha;
      }
    }
    const metaPayload = JSON.stringify(
      {
        schemaVersion: tree.schemaVersion,
        updatedAt: new Date(this.now()).toISOString(),
        lastDeviceId: settings.deviceId,
        lastDeviceName: settings.deviceName,
        nodeCount: Object.keys(tree.nodes).length,
        lastSummary: summary,
      },
      null,
      2
    ) + '\n';

    const res = await provider.writeFile(
      META_FILE_PATH,
      metaPayload,
      `Update meta.json (${summary})`,
      sha
    );
    return res.sha;
  }
}
