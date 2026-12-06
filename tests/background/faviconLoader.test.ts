import { describe, expect, it } from 'vitest';
import {
  FaviconLoader,
  type TabChangeInfoLike,
  type TabLike,
  type TabsApiLike,
  type WindowLike,
  type WindowsApiLike,
  filterLoadableBookmarkUrls,
} from '../../src/background/faviconLoader.js';

function createFakeTabsApi(options: {
  onCreate?: (
    tab: TabLike,
    url: string,
    emitUpdate: (tabId: number, changeInfo: TabChangeInfoLike, tab?: TabLike) => void,
    emitRemove: (tabId: number) => void
  ) => void;
  failUrls?: Set<string>;
} = {}) {
  let nextTabId = 1;
  const updatedListeners = new Set<
    (tabId: number, changeInfo: TabChangeInfoLike, tab: TabLike) => void
  >();
  const removedListeners = new Set<(tabId: number) => void>();

  const createdCalls: Array<{ url?: string; active?: boolean; windowId?: number }> = [];
  const mutedCalls: Array<{ tabId: number; muted?: boolean }> = [];
  const removedCalls: number[] = [];

  const emitUpdate = (tabId: number, changeInfo: TabChangeInfoLike, tab: TabLike = { id: tabId }) => {
    for (const listener of [...updatedListeners]) {
      listener(tabId, changeInfo, tab);
    }
  };

  const emitRemove = (tabId: number) => {
    for (const listener of [...removedListeners]) {
      listener(tabId);
    }
  };

  const api: TabsApiLike = {
    async create(props) {
      createdCalls.push(props);
      if (props.url && options.failUrls?.has(props.url)) {
        throw new Error(`Cannot open ${props.url}`);
      }
      const tab: TabLike = { id: nextTabId++ };
      setTimeout(() => {
        options.onCreate?.(tab, props.url ?? '', emitUpdate, emitRemove);
      }, 0);
      return tab;
    },
    async update(tabId, props) {
      mutedCalls.push({ tabId, muted: props.muted });
      return { id: tabId };
    },
    async remove(tabId) {
      removedCalls.push(tabId);
      emitRemove(tabId);
    },
    onUpdated: {
      addListener(cb) {
        updatedListeners.add(cb);
      },
      removeListener(cb) {
        updatedListeners.delete(cb);
      },
    },
    onRemoved: {
      addListener(cb) {
        removedListeners.add(cb);
      },
      removeListener(cb) {
        removedListeners.delete(cb);
      },
    },
  };

  return {
    api,
    createdCalls,
    mutedCalls,
    removedCalls,
    getListenerCounts: () => ({
      updated: updatedListeners.size,
      removed: removedListeners.size,
    }),
  };
}

describe('background/faviconLoader', () => {
  it('filters to unique HTTP/HTTPS URLs and discards internal or invalid URLs', () => {
    const filtered = filterLoadableBookmarkUrls([
      ' https://example.com ',
      'http://localhost:3000/docs',
      'https://example.com',
      'chrome://settings',
      'about:config',
      'place:sort=8',
      'file:///etc/hosts',
      'javascript:alert(1)',
      'data:text/html,hi',
      'not a url',
      '',
    ]);

    expect(filtered).toEqual(['https://example.com', 'http://localhost:3000/docs']);
  });

  it('opens muted background tabs in focused normal window, waits for completion, and closes them cleanly', async () => {
    const fake = createFakeTabsApi({
      onCreate: (tab, _url, emitUpdate) => {
        emitUpdate(tab.id!, { status: 'complete' }, { id: tab.id, status: 'complete' });
      },
    });
    const windows: WindowsApiLike = {
      async getAll(): Promise<WindowLike[]> {
        return [
          { id: 10, focused: false, type: 'normal' },
          { id: 42, focused: true, type: 'normal' },
        ];
      },
    };

    const loader = new FaviconLoader({
      tabs: fake.api,
      windows,
      concurrency: 2,
      settleDelayMs: 0,
      tabTimeoutMs: 1000,
    });

    const queued = loader.enqueue([
      'https://a.example',
      'https://b.example',
      'https://a.example',
      'about:blank',
    ]);
    expect(queued).toBe(2);
    await loader.waitForIdle();

    expect(fake.createdCalls).toEqual([
      { url: 'https://a.example', active: false, windowId: 42 },
      { url: 'https://b.example', active: false, windowId: 42 },
    ]);
    expect(fake.mutedCalls).toEqual([
      { tabId: 1, muted: true },
      { tabId: 2, muted: true },
    ]);
    expect(fake.removedCalls).toEqual([1, 2]);
    expect(fake.getListenerCounts()).toEqual({ updated: 0, removed: 0 });
    expect(loader.getPendingCount()).toBe(0);
    expect(loader.isRunning()).toBe(false);
  });

  it('skips opening tabs when no normal browser window is open', async () => {
    const fake = createFakeTabsApi();
    const windows: WindowsApiLike = {
      async getAll() {
        return [];
      },
    };

    const loader = new FaviconLoader({
      tabs: fake.api,
      windows,
      settleDelayMs: 0,
    });

    loader.enqueue(['https://example.com']);
    await loader.waitForIdle();

    expect(fake.createdCalls).toEqual([]);
  });

  it('handles early tab closure, timeouts, and failing URLs without leaking or aborting the queue', async () => {
    const fake = createFakeTabsApi({
      failUrls: new Set(['https://fail.example']),
      onCreate: (tab, url, _emitUpdate, emitRemove) => {
        if (url === 'https://closed-early.example') {
          emitRemove(tab.id!);
        }
        // https://hung.example intentionally emits nothing -> hits tabTimeoutMs
      },
    });

    const loader = new FaviconLoader({
      tabs: fake.api,
      concurrency: 1,
      tabTimeoutMs: 100,
      settleDelayMs: 0,
    });

    loader.enqueue([
      'https://fail.example',
      'https://closed-early.example',
      'https://hung.example',
    ]);
    await loader.waitForIdle();

    expect(fake.createdCalls.map((c) => c.url)).toEqual([
      'https://fail.example',
      'https://closed-early.example',
      'https://hung.example',
    ]);
    // Only the timed-out tab should be removed by FaviconLoader; closed-early was already closed
    expect(fake.removedCalls).toEqual([2]);
    expect(fake.getListenerCounts()).toEqual({ updated: 0, removed: 0 });
  });

  it('respects maxQueueSize and deduplicates against in-flight URLs', async () => {
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const fake = createFakeTabsApi({
      onCreate: (tab, url, emitUpdate) => {
        if (url === 'https://1.example') {
          void firstDone.then(() => {
            emitUpdate(tab.id!, { favIconUrl: 'https://1.example/favicon.ico' });
          });
        } else {
          emitUpdate(tab.id!, { favIconUrl: `${url}/favicon.ico` });
        }
      },
    });

    const loader = new FaviconLoader({
      tabs: fake.api,
      concurrency: 1,
      maxQueueSize: 2,
      settleDelayMs: 0,
      tabTimeoutMs: 1000,
    });

    expect(
      loader.enqueue(['https://1.example', 'https://2.example', 'https://3.example', 'https://4.example'])
    ).toBe(2);

    // Wait a tick so worker starts https://1.example (now in activeSet)
    await Promise.resolve();
    expect(loader.enqueue(['https://1.example'])).toBe(0);

    releaseFirst();
    await loader.waitForIdle();

    expect(fake.createdCalls.map((c) => c.url)).toEqual([
      'https://1.example',
      'https://2.example',
    ]);
  });
});
