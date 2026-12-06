import type { RootId } from '../core/index.js';

export interface SerializedIdMap {
  browserToSync: Record<string, string>;
  syncToBrowser: Record<string, string>;
  /** Tracks canonical RootId when a node is placed in a browser fallback root (e.g. Firefox 'menu' stored under Chrome 'other'). */
  virtualRoots?: Record<string, RootId>;
}

/**
 * Bidirectional `browserId <-> syncId` map persisted in `storage.local`.
 */
export class IdMap {
  private browserToSync = new Map<string, string>();
  private syncToBrowser = new Map<string, string>();
  private virtualRoots = new Map<string, RootId>();

  constructor(data?: SerializedIdMap) {
    if (data) {
      for (const [bId, sId] of Object.entries(data.browserToSync)) {
        this.browserToSync.set(bId, sId);
        this.syncToBrowser.set(sId, bId);
      }
      for (const [sId, bId] of Object.entries(data.syncToBrowser)) {
        if (!this.syncToBrowser.has(sId)) {
          this.syncToBrowser.set(sId, bId);
          this.browserToSync.set(bId, sId);
        }
      }
      if (data.virtualRoots) {
        for (const [sId, rootId] of Object.entries(data.virtualRoots)) {
          this.virtualRoots.set(sId, rootId);
        }
      }
    }
  }

  getSyncId(browserId: string): string | undefined {
    return this.browserToSync.get(browserId);
  }

  getBrowserId(syncId: string): string | undefined {
    return this.syncToBrowser.get(syncId);
  }

  getVirtualRoot(syncId: string): RootId | undefined {
    return this.virtualRoots.get(syncId);
  }

  setVirtualRoot(syncId: string, rootId: RootId | undefined): void {
    if (rootId === undefined) {
      this.virtualRoots.delete(syncId);
    } else {
      this.virtualRoots.set(syncId, rootId);
    }
  }

  set(browserId: string, syncId: string): void {
    const prevSync = this.browserToSync.get(browserId);
    if (prevSync && prevSync !== syncId) {
      this.syncToBrowser.delete(prevSync);
    }
    const prevBrowser = this.syncToBrowser.get(syncId);
    if (prevBrowser && prevBrowser !== browserId) {
      this.browserToSync.delete(prevBrowser);
    }
    this.browserToSync.set(browserId, syncId);
    this.syncToBrowser.set(syncId, browserId);
  }

  deleteBySyncId(syncId: string): void {
    const browserId = this.syncToBrowser.get(syncId);
    if (browserId !== undefined) {
      this.browserToSync.delete(browserId);
      this.syncToBrowser.delete(syncId);
    }
    this.virtualRoots.delete(syncId);
  }

  deleteByBrowserId(browserId: string): void {
    const syncId = this.browserToSync.get(browserId);
    if (syncId !== undefined) {
      this.syncToBrowser.delete(syncId);
      this.browserToSync.delete(browserId);
      this.virtualRoots.delete(syncId);
    }
  }

  /**
   * Removes mappings for browser IDs that no longer exist in the browser tree.
   */
  pruneMissingBrowserIds(presentBrowserIds: ReadonlySet<string>): void {
    for (const [bId, sId] of Array.from(this.browserToSync.entries())) {
      if (!presentBrowserIds.has(bId)) {
        this.browserToSync.delete(bId);
        this.syncToBrowser.delete(sId);
        this.virtualRoots.delete(sId);
      }
    }
  }

  size(): number {
    return this.syncToBrowser.size;
  }

  clone(): IdMap {
    return new IdMap(this.toJSON());
  }

  toJSON(): SerializedIdMap {
    const browserToSync: Record<string, string> = {};
    const syncToBrowser: Record<string, string> = {};
    for (const [bId, sId] of Array.from(this.browserToSync.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      browserToSync[bId] = sId;
    }
    for (const [sId, bId] of Array.from(this.syncToBrowser.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      syncToBrowser[sId] = bId;
    }
    const result: SerializedIdMap = { browserToSync, syncToBrowser };
    if (this.virtualRoots.size > 0) {
      const virtualRoots: Record<string, RootId> = {};
      for (const [sId, rootId] of Array.from(this.virtualRoots.entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )) {
        virtualRoots[sId] = rootId;
      }
      result.virtualRoots = virtualRoots;
    }
    return result;
  }

  static fromJSON(data: SerializedIdMap | null | undefined): IdMap {
    return new IdMap(data ?? undefined);
  }
}
