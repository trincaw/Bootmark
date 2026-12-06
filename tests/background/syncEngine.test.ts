import { describe, expect, it, vi } from 'vitest';
import { readCanonicalTree, IdMap } from '../../src/adapters/index.js';
import { SyncScheduler } from '../../src/background/scheduler.js';
import { BOOKMARKS_FILE_PATH, SyncEngine } from '../../src/background/syncEngine.js';
import { treesContentEqual } from '../../src/core/index.js';
import { StateStore } from '../../src/storage/state.js';
import { InMemoryBookmarksApi } from '../helpers/memoryBookmarks.js';
import { InMemoryGitHubRepo } from '../helpers/memoryProvider.js';
import { InMemoryStorageArea } from '../helpers/memoryStorage.js';

function makeDevice(
  kind: 'chrome' | 'firefox',
  repo: InMemoryGitHubRepo,
  deviceName: string,
  onBookmarksLoaded?: (urls: string[]) => void
) {
  const bookmarks = new InMemoryBookmarksApi(kind);
  let seq = 0;
  const store = new StateStore(new InMemoryStorageArea(), () => `${deviceName}-dev-id`);
  const engine = new SyncEngine({
    bookmarks,
    store,
    createProvider: () => repo,
    idGenerator: () => `${deviceName}-node-${++seq}`,
    now: () => Date.now(),
    onBookmarksLoaded,
  });
  return { bookmarks, store, engine };
}

describe('background/syncEngine + scheduler', () => {
  it('syncs bookmarks between Chrome and Firefox with first-sync preview, ETag skip, and undo', async () => {
    const repo = new InMemoryGitHubRepo();
    const chrome = makeDevice('chrome', repo, 'chrome');
    const firefox = makeDevice('firefox', repo, 'firefox');

    await chrome.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat-1' });
    await firefox.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat-2' });

    await chrome.bookmarks.create({ parentId: '1', title: 'MDN', url: 'https://developer.mozilla.org' });
    await chrome.bookmarks.create({ parentId: '1', title: 'GitHub', url: 'https://github.com' });

    // First sync triggers dry-run preview without modifying remote
    const preview = await chrome.engine.sync();
    expect(preview.outcome).toBe('awaiting_confirmation');
    expect(preview.state.pendingConfirmation?.reason).toBe('first_sync');
    expect(repo.getRawContent(BOOKMARKS_FILE_PATH)).toBeUndefined();

    // Confirm first sync
    const firstSync = await chrome.engine.sync({ confirmFirstSync: true });
    expect(firstSync.outcome).toBe('synced');
    expect(repo.getRawContent(BOOKMARKS_FILE_PATH)).toBeDefined();

    // Second sync sees unchanged remote (and captures ETag), third sync gets 304 Not Modified
    const readSpy = vi.spyOn(repo, 'readFile');
    const secondSync = await chrome.engine.sync();
    expect(secondSync.outcome).toBe('up_to_date');
    const thirdSync = await chrome.engine.sync();
    expect(thirdSync.outcome).toBe('up_to_date');
    expect(await readSpy.mock.results[1]!.value).toMatchObject({ status: 'not_modified' });
    readSpy.mockRestore();

    // Firefox adds a bookmark, triggers first-sync preview showing +2 from Chrome
    await firefox.bookmarks.create({ parentId: 'toolbar_____', title: 'Firefox', url: 'https://mozilla.org' });
    const ffPreview = await firefox.engine.sync();
    expect(ffPreview.outcome).toBe('awaiting_confirmation');
    expect(ffPreview.state.pendingConfirmation?.added).toBe(2);

    const ffSync = await firefox.engine.sync({ confirmFirstSync: true });
    expect(ffSync.outcome).toBe('synced');

    // Chrome syncs again to pick up Firefox's bookmark
    const chromePull = await chrome.engine.sync();
    expect(chromePull.outcome).toBe('synced');

    const chromeFinal = readCanonicalTree(await chrome.bookmarks.getTree(), {
      idMap: IdMap.fromJSON((await chrome.store.getState()).idMap),
      deviceId: 'c',
    });
    const ffFinal = readCanonicalTree(await firefox.bookmarks.getTree(), {
      idMap: IdMap.fromJSON((await firefox.store.getState()).idMap),
      deviceId: 'f',
    });
    expect(Object.keys(chromeFinal.tree.nodes)).toHaveLength(3);
    expect(treesContentEqual(chromeFinal.tree, ffFinal.tree)).toBe(true);

    // Undo last sync on Chrome reverts local bookmarks back to 2 items
    const undone = await chrome.engine.undoLastSync();
    expect(undone.outcome).toBe('synced');
    const chromeReverted = readCanonicalTree(await chrome.bookmarks.getTree(), {
      idMap: IdMap.fromJSON((await chrome.store.getState()).idMap),
      deviceId: 'c',
    });
    expect(Object.keys(chromeReverted.tree.nodes)).toHaveLength(2);
  });

  it('refuses to sync to a public repository unless explicitly overridden', async () => {
    const repo = new InMemoryGitHubRepo();
    repo.isPrivate = false;
    const dev = makeDevice('chrome', repo, 'chrome');
    await dev.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });

    const res = await dev.engine.sync({ confirmFirstSync: true });
    expect(res.outcome).toBe('error');
    expect(res.error).toContain('public repository');

    const testConn = await dev.engine.testConnection();
    expect(testConn.ok).toBe(false);

    await dev.store.saveSettings({ allowPublicRepo: true });
    const resAllowed = await dev.engine.sync({ confirmFirstSync: true });
    expect(resAllowed.outcome).toBe('synced');
  });

  it('triggers mass-delete guard when >20% of bookmarks would be deleted and allows explicit confirm', async () => {
    const repo = new InMemoryGitHubRepo();
    const dev1 = makeDevice('chrome', repo, 'dev1');
    const dev2 = makeDevice('chrome', repo, 'dev2');
    await dev1.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await dev2.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });

    for (let i = 0; i < 6; i++) {
      await dev1.bookmarks.create({ parentId: '1', title: `Link ${i}`, url: `https://ex.com/${i}` });
    }
    await dev1.engine.sync({ confirmFirstSync: true });
    await dev2.engine.sync({ confirmFirstSync: true });

    // dev1 deletes 3 out of 6 (50% > 20%) and pushes
    const tree1 = await dev1.bookmarks.getTree();
    const toolbarItems = tree1[0]!.children![0]!.children!;
    for (let i = 0; i < 3; i++) {
      await dev1.bookmarks.remove(toolbarItems[i]!.id);
    }
    const dev1Delete = await dev1.engine.sync({ confirmMassDelete: true });
    expect(dev1Delete.outcome).toBe('synced');

    // dev2 syncs -> mass-delete guard pauses before deleting 50% of local bookmarks
    const guard = await dev2.engine.sync();
    expect(guard.outcome).toBe('awaiting_confirmation');
    expect(guard.state.pendingConfirmation?.reason).toBe('mass_delete');

    const confirmed = await dev2.engine.sync({ confirmMassDelete: true });
    expect(confirmed.outcome).toBe('synced');
    const dev2Tree = await dev2.bookmarks.getTree();
    expect(dev2Tree[0]!.children![0]!.children).toHaveLength(3);
  });

  it('handles 409 CAS push conflicts by refetching, re-merging, and retrying', async () => {
    const repo = new InMemoryGitHubRepo();
    const dev1 = makeDevice('chrome', repo, 'dev1');
    const dev2 = makeDevice('chrome', repo, 'dev2');
    await dev1.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await dev2.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });

    await dev1.bookmarks.create({ parentId: '1', title: 'Base', url: 'https://base.com' });
    await dev1.engine.sync({ confirmFirstSync: true });
    await dev2.engine.sync({ confirmFirstSync: true });

    await dev1.bookmarks.create({ parentId: '1', title: 'From Dev1', url: 'https://d1.com' });
    await dev2.bookmarks.create({ parentId: '1', title: 'From Dev2', url: 'https://d2.com' });

    // Inject concurrent write from dev2 right before dev1 pushes!
    let injected = false;
    repo.onBeforeWrite = (path) => {
      if (path === BOOKMARKS_FILE_PATH && !injected) {
        injected = true;
        // Simulate dev2 having already pushed a newer bookmarks.json
        const existing = JSON.parse(repo.getRawContent(BOOKMARKS_FILE_PATH)!);
        existing.nodes['dev2-extra'] = {
          id: 'dev2-extra',
          type: 'bookmark',
          parentId: 'toolbar',
          index: 1,
          title: 'Concurrent Dev2',
          url: 'https://concurrent.example',
          dateAdded: Date.now(),
          updatedAt: Date.now(),
          updatedBy: 'dev2',
        };
        repo.seedFile(BOOKMARKS_FILE_PATH, JSON.stringify(existing));
      }
    };

    const res = await dev1.engine.sync();
    expect(res.outcome).toBe('synced');
    const finalJson = JSON.parse(repo.getRawContent(BOOKMARKS_FILE_PATH)!);
    expect(Object.keys(finalJson.nodes)).toContain('dev2-extra');
    expect(Object.values(finalJson.nodes).some((n: any) => n.title === 'From Dev1')).toBe(true);
  });

  it('wires scheduler listeners, alarm scheduling, and message handlers', async () => {
    const repo = new InMemoryGitHubRepo();
    const dev = makeDevice('chrome', repo, 'sched');

    const createdListeners: Array<() => void> = [];
    const alarmListeners: Array<(alarm: { name: string }) => void> = [];
    const alarmsCreated: Array<{ name: string; info: unknown }> = [];

    const scheduler = new SyncScheduler({
      engine: dev.engine,
      store: dev.store,
      alarms: {
        create: (name, info) => {
          alarmsCreated.push({ name, info });
        },
        clear: () => true,
        onAlarm: { addListener: (cb) => alarmListeners.push(cb) },
      },
      bookmarkEvents: {
        onCreated: { addListener: (cb) => createdListeners.push(cb) },
        onRemoved: { addListener: vi.fn() },
        onChanged: { addListener: vi.fn() },
        onMoved: { addListener: vi.fn() },
      },
      debounceMs: 1000,
    });

    scheduler.registerListeners();
    const saveRes = await scheduler.handleMessage({
      type: 'SAVE_SETTINGS',
      settings: { repo: 'alice/bookmarks', token: 'pat', syncIntervalMinutes: 4 },
    });
    expect(saveRes.ok).toBe(true);
    expect(alarmsCreated.some((a) => a.name === 'bootmark-periodic-sync')).toBe(true);

    const connRes = await scheduler.handleMessage({ type: 'TEST_CONNECTION' });
    expect(connRes.ok).toBe(true);

    const statusRes = await scheduler.handleMessage({ type: 'GET_STATUS' });
    expect(statusRes.ok).toBe(true);
  });

  it('notifies onBookmarksLoaded when new bookmarks are synced or restored, and respects loadBookmarkIcons setting', async () => {
    const repo = new InMemoryGitHubRepo();
    const loadedBatches: string[][] = [];
    const dev1 = makeDevice('chrome', repo, 'dev1');
    const dev2 = makeDevice('chrome', repo, 'dev2', (urls) => loadedBatches.push(urls));

    await dev1.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await dev2.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });

    await dev1.bookmarks.create({ parentId: '1', title: 'One', url: 'https://one.example' });
    await dev1.engine.sync({ confirmFirstSync: true });

    // dev2 pulls One -> onBookmarksLoaded triggered
    const pull1 = await dev2.engine.sync({ confirmFirstSync: true });
    expect(pull1.outcome).toBe('synced');
    expect(loadedBatches).toEqual([['https://one.example']]);

    // Subsequent sync with no new bookmarks does not trigger onBookmarksLoaded
    await dev2.engine.sync();
    expect(loadedBatches).toHaveLength(1);

    // Disable loadBookmarkIcons and pull another bookmark -> not triggered
    await dev2.store.saveSettings({ loadBookmarkIcons: false });
    await dev1.bookmarks.create({ parentId: '1', title: 'Two', url: 'https://two.example' });
    await dev1.engine.sync();
    await dev2.engine.sync();
    expect(loadedBatches).toHaveLength(1);

    // Re-enable loadBookmarkIcons, delete remotely, pull deletion, then undo -> restores Two and triggers icon load
    await dev2.store.saveSettings({ loadBookmarkIcons: true });
    const tree1 = await dev1.bookmarks.getTree();
    const twoNode = tree1[0]!.children![0]!.children!.find((n) => n.url === 'https://two.example')!;
    await dev1.bookmarks.remove(twoNode.id);
    await dev1.engine.sync({ confirmMassDelete: true });
    await dev2.engine.sync({ confirmMassDelete: true });
    await dev2.engine.undoLastSync();
    expect(loadedBatches).toEqual([['https://one.example'], ['https://two.example']]);
  });
});
