export interface TabLike {
  id?: number;
  favIconUrl?: string;
  status?: string;
}

export interface TabChangeInfoLike {
  status?: string;
  favIconUrl?: string;
}

export interface TabsApiLike {
  create(createProperties: {
    url?: string;
    active?: boolean;
    windowId?: number;
  }): Promise<TabLike>;
  update(tabId: number, updateProperties: { muted?: boolean }): Promise<TabLike>;
  remove(tabIds: number): Promise<void>;
  onUpdated: {
    addListener(cb: (tabId: number, changeInfo: TabChangeInfoLike, tab: TabLike) => void): void;
    removeListener(cb: (tabId: number, changeInfo: TabChangeInfoLike, tab: TabLike) => void): void;
  };
  onRemoved: {
    addListener(cb: (tabId: number) => void): void;
    removeListener(cb: (tabId: number) => void): void;
  };
}

export interface WindowLike {
  id?: number;
  focused?: boolean;
  type?: string;
}

export interface WindowsApiLike {
  getAll(getInfo?: {
    windowTypes?: Array<'normal' | 'popup' | 'panel' | 'app' | 'devtools'>;
  }): Promise<WindowLike[]>;
}

export interface FaviconLoaderDeps {
  tabs: TabsApiLike;
  windows?: WindowsApiLike;
  concurrency?: number;
  tabTimeoutMs?: number;
  settleDelayMs?: number;
  maxQueueSize?: number;
}

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_TAB_TIMEOUT_MS = 10_000;
const DEFAULT_SETTLE_DELAY_MS = 500;
const DEFAULT_MAX_QUEUE_SIZE = 100;

/**
 * Filters bookmark URLs down to unique HTTP(S) URLs eligible for background
 * icon hydration, preserving insertion order.
 */
export function filterLoadableBookmarkUrls(urls: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        unique.add(trimmed);
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return [...unique];
}

/**
 * Loads browser bookmark icons for newly synced/restored bookmarks by briefly
 * opening muted background tabs in an existing normal window so the browser
 * fetches and caches each page's favicon natively.
 */
export class FaviconLoader {
  private readonly tabs: TabsApiLike;
  private readonly windows?: WindowsApiLike;
  private readonly concurrency: number;
  private readonly tabTimeoutMs: number;
  private readonly settleDelayMs: number;
  private readonly maxQueueSize: number;

  private readonly queue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private readonly activeSet = new Set<string>();
  private drainPromise: Promise<void> | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(deps: FaviconLoaderDeps) {
    this.tabs = deps.tabs;
    this.windows = deps.windows;
    this.concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);
    this.tabTimeoutMs = Math.max(100, deps.tabTimeoutMs ?? DEFAULT_TAB_TIMEOUT_MS);
    this.settleDelayMs = Math.max(0, deps.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS);
    this.maxQueueSize = Math.max(1, deps.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
  }

  getPendingCount(): number {
    return this.queue.length + this.activeSet.size;
  }

  isRunning(): boolean {
    return this.drainPromise !== null;
  }

  /**
   * Enqueues HTTP(S) bookmark URLs for non-blocking background favicon loading.
   * Returns the number of newly queued URLs.
   */
  enqueue(urls: Iterable<string>): number {
    const filtered = filterLoadableBookmarkUrls(urls);
    let added = 0;

    for (const url of filtered) {
      if (this.queue.length >= this.maxQueueSize) {
        break;
      }
      if (this.queuedSet.has(url) || this.activeSet.has(url)) {
        continue;
      }
      this.queue.push(url);
      this.queuedSet.add(url);
      added++;
    }

    if (this.queue.length > 0 && this.drainPromise === null) {
      this.drainPromise = this.drainLoop();
    }

    return added;
  }

  async waitForIdle(): Promise<void> {
    if (this.drainPromise === null && this.queue.length === 0 && this.activeSet.size === 0) {
      return;
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private notifyIdleIfDone(): void {
    if (this.drainPromise === null && this.queue.length === 0 && this.activeSet.size === 0) {
      const resolvers = this.idleResolvers.splice(0);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const workerCount = Math.min(this.concurrency, this.queue.length);
        const workers: Array<Promise<void>> = [];

        for (let i = 0; i < workerCount; i++) {
          workers.push(this.runWorker());
        }

        await Promise.all(workers);
      }
    } finally {
      this.drainPromise = null;
      this.notifyIdleIfDone();
    }
  }

  private async runWorker(): Promise<void> {
    while (this.queue.length > 0) {
      const url = this.queue.shift();
      if (!url) continue;
      this.queuedSet.delete(url);
      this.activeSet.add(url);
      try {
        await this.loadSingleIcon(url);
      } catch {
        // Best-effort: never fail the remaining queue on a single URL error
      } finally {
        this.activeSet.delete(url);
      }
    }
  }

  private async resolveTargetWindowId(): Promise<{ hasNormalWindow: boolean; windowId?: number }> {
    if (!this.windows) {
      return { hasNormalWindow: true };
    }
    try {
      const normalWindows = await this.windows.getAll({ windowTypes: ['normal'] });
      if (normalWindows.length === 0) {
        return { hasNormalWindow: false };
      }
      const preferred =
        normalWindows.find((w) => w.focused && w.id !== undefined) ??
        normalWindows.find((w) => w.id !== undefined);
      return { hasNormalWindow: true, windowId: preferred?.id };
    } catch {
      return { hasNormalWindow: true };
    }
  }

  private async loadSingleIcon(url: string): Promise<void> {
    const targetWindow = await this.resolveTargetWindowId();
    if (!targetWindow.hasNormalWindow) {
      return;
    }

    const created = await this.tabs.create({
      url,
      active: false,
      ...(targetWindow.windowId !== undefined ? { windowId: targetWindow.windowId } : {}),
    });

    const tabId = created.id;
    if (tabId === undefined) {
      return;
    }

    let closedExternally = false;
    const mutePromise = this.tabs.update(tabId, { muted: true }).catch(() => {});
    try {
      // Fast path if the tab already reports a favicon
      if (created.favIconUrl) {
        return;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let settleTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (timeoutTimer !== null) clearTimeout(timeoutTimer);
          if (settleTimer !== null) clearTimeout(settleTimer);
          this.tabs.onUpdated.removeListener(handleUpdated);
          this.tabs.onRemoved.removeListener(handleRemoved);
          resolve();
        };

        const scheduleSettle = (): void => {
          if (this.settleDelayMs <= 0) {
            finish();
            return;
          }
          if (settleTimer !== null) return;
          settleTimer = setTimeout(finish, this.settleDelayMs);
        };

        const handleUpdated = (
          updatedTabId: number,
          changeInfo: TabChangeInfoLike,
          tab: TabLike
        ): void => {
          if (updatedTabId !== tabId) return;
          if (changeInfo.favIconUrl || tab.favIconUrl) {
            finish();
            return;
          }
          if (changeInfo.status === 'complete' || tab.status === 'complete') {
            scheduleSettle();
          }
        };

        const handleRemoved = (removedTabId: number): void => {
          if (removedTabId !== tabId) return;
          closedExternally = true;
          finish();
        };

        this.tabs.onUpdated.addListener(handleUpdated);
        this.tabs.onRemoved.addListener(handleRemoved);
        timeoutTimer = setTimeout(finish, this.tabTimeoutMs);

        if (created.status === 'complete') {
          scheduleSettle();
        }
      });
    } finally {
      await mutePromise;
      if (!closedExternally) {
        await this.tabs.remove(tabId).catch(() => {});
      }
    }
  }
}
