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

  it('supports pull_remote on first launch: deletes local, pulls remote, supports undo, and clears strategy', async () => {
    const repo = new InMemoryGitHubRepo();
    const remoteDev = makeDevice('chrome', repo, 'remote-seed');
    await remoteDev.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await remoteDev.bookmarks.create({ parentId: '1', title: 'Remote A', url: 'https://remote-a.example' });
    await remoteDev.bookmarks.create({ parentId: '1', title: 'Remote B', url: 'https://remote-b.example' });
    await remoteDev.engine.sync({ confirmFirstSync: true });

    const localDev = makeDevice('chrome', repo, 'local-dev');
    await localDev.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    for (let i = 0; i < 6; i++) {
      await localDev.bookmarks.create({
        parentId: '1',
        title: `Local ${i}`,
        url: `https://local-${i}.example`,
      });
    }

    // Preview exposes local & remote counts before touching either side
    const preview = await localDev.engine.sync();
    expect(preview.outcome).toBe('awaiting_confirmation');
    expect(preview.state.pendingConfirmation?.reason).toBe('first_sync');
    expect(preview.state.pendingConfirmation?.localCount).toBe(6);
    expect(preview.state.pendingConfirmation?.remoteCount).toBe(2);
    expect(preview.state.pendingConfirmation?.remoteExists).toBe(true);

    // Choose delete local + pull remote (deletes all 6 local items without mass-delete re-prompt)
    const pulled = await localDev.engine.sync({ firstSyncStrategy: 'pull_remote' });
    expect(pulled.outcome).toBe('synced');
    expect(pulled.state.baseTree).not.toBeNull();
    expect(pulled.state.firstSyncStrategy).toBeNull();

    const afterPull = readCanonicalTree(await localDev.bookmarks.getTree(), {
      idMap: IdMap.fromJSON(pulled.state.idMap),
      deviceId: 'local-dev',
    });
    const titles = Object.values(afterPull.tree.nodes).map((n) => n.title).sort();
    expect(titles).toEqual(['Remote A', 'Remote B']);

    // Undo restores all 6 original local bookmarks
    const undone = await localDev.engine.undoLastSync();
    expect(undone.outcome).toBe('synced');
    const afterUndo = readCanonicalTree(await localDev.bookmarks.getTree(), {
      idMap: IdMap.fromJSON(undone.state.idMap),
      deviceId: 'local-dev',
    });
    expect(Object.keys(afterUndo.tree.nodes)).toHaveLength(6);
  });

  it('supports push_local on first launch: deletes remote, keeps local, and handles CAS conflict', async () => {
    const repo = new InMemoryGitHubRepo();
    const seedDev = makeDevice('chrome', repo, 'seed');
    await seedDev.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    for (let i = 0; i < 6; i++) {
      await seedDev.bookmarks.create({
        parentId: '1',
        title: `Old Remote ${i}`,
        url: `https://old-${i}.example`,
      });
    }
    await seedDev.engine.sync({ confirmFirstSync: true });

    const localDev = makeDevice('chrome', repo, 'local-dev');
    await localDev.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await localDev.bookmarks.create({ parentId: '1', title: 'Keep Local', url: 'https://keep.example' });

    // Simulate concurrent remote write during push_local; push_local should still overwrite remote with local only
    let injected = false;
    repo.onBeforeWrite = (path) => {
      if (path === BOOKMARKS_FILE_PATH && !injected) {
        injected = true;
        const existing = JSON.parse(repo.getRawContent(BOOKMARKS_FILE_PATH)!);
        existing.nodes['racy-remote'] = {
          id: 'racy-remote',
          type: 'bookmark',
          parentId: 'toolbar',
          index: 99,
          title: 'Racy Remote',
          url: 'https://racy.example',
          dateAdded: Date.now(),
          updatedAt: Date.now(),
          updatedBy: 'seed',
        };
        repo.seedFile(BOOKMARKS_FILE_PATH, JSON.stringify(existing));
      }
    };

    const pushed = await localDev.engine.sync({ firstSyncStrategy: 'push_local' });
    expect(pushed.outcome).toBe('synced');
    expect(pushed.state.firstSyncStrategy).toBeNull();
    expect(pushed.state.backupSnapshot).toBeNull();

    const remoteJson = JSON.parse(repo.getRawContent(BOOKMARKS_FILE_PATH)!);
    const remoteTitles = Object.values(remoteJson.nodes).map((n: any) => n.title);
    expect(remoteTitles).toEqual(['Keep Local']);

    const localTree = await localDev.bookmarks.getTree();
    expect(localTree[0]!.children![0]!.children!.map((c) => c.title)).toEqual(['Keep Local']);
  });

  it('supports merge on first launch and scheduler first-sync strategy messages', async () => {
    const repo = new InMemoryGitHubRepo();
    const devA = makeDevice('chrome', repo, 'devA');
    await devA.store.saveSettings({ repo: 'alice/bookmarks', token: 'pat' });
    await devA.bookmarks.create({ parentId: '1', title: 'Shared', url: 'https://shared.example' });
    await devA.bookmarks.create({ parentId: '1', title: 'Only A', url: 'https://a.example' });
    await devA.engine.sync({ firstSyncStrategy: 'push_local' });

    const devB = makeDevice('chrome', repo, 'devB');
    const schedulerB = new SyncScheduler({
      engine: devB.engine,
      store: devB.store,
      alarms: {
        create: vi.fn(),
        clear: vi.fn(() => true),
        onAlarm: { addListener: vi.fn() },
      },
      bookmarkEvents: {
        onCreated: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
        onChanged: { addListener: vi.fn() },
        onMoved: { addListener: vi.fn() },
      },
    });

    await devB.bookmarks.create({ parentId: '1', title: 'Shared', url: 'https://shared.example' });
    await devB.bookmarks.create({ parentId: '1', title: 'Only B', url: 'https://b.example' });

    // Save settings without strategy -> SYNC_NOW pauses for decision
    await schedulerB.handleMessage({
      type: 'SAVE_SETTINGS',
      settings: { repo: 'alice/bookmarks', token: 'pat' },
      firstSyncStrategy: null,
    });
    const syncRes = await schedulerB.handleMessage({ type: 'SYNC_NOW' });
    expect(syncRes.ok && 'status' in syncRes && syncRes.status.state.lastStatus).toBe('awaiting_confirmation');

    // Cancel clears pendingConfirmation and strategy
    const cancelRes = await schedulerB.handleMessage({ type: 'CANCEL_CONFIRMATION' });
    expect(cancelRes.ok && 'status' in cancelRes && cancelRes.status.state.pendingConfirmation).toBeNull();

    // Pre-selecting strategy via SAVE_SETTINGS applies on SYNC_NOW and clears afterward
    await schedulerB.handleMessage({
      type: 'SAVE_SETTINGS',
      settings: {},
      firstSyncStrategy: 'merge',
    });
    const mergedRes = await schedulerB.handleMessage({ type: 'SYNC_NOW' });
    expect(mergedRes.ok && 'status' in mergedRes).toBe(true);
    if (mergedRes.ok && 'status' in mergedRes) {
      expect(mergedRes.status.state.lastStatus).toBe('idle');
      expect(mergedRes.status.state.firstSyncStrategy).toBeNull();
      expect(Object.keys(mergedRes.status.state.baseTree!.nodes)).toHaveLength(3);
    }
  });

  it('exports and imports profile setup codes across profiles without overwriting device identity', async () => {
    const repo = new InMemoryGitHubRepo();
    const profile1 = makeDevice('chrome', repo, 'profile1');
    const profile2 = makeDevice('firefox', repo, 'profile2');

    const mkScheduler = (dev: ReturnType<typeof makeDevice>) =>
      new SyncScheduler({
        engine: dev.engine,
        store: dev.store,
        alarms: {
          create: vi.fn(),
          clear: vi.fn(() => true),
          onAlarm: { addListener: vi.fn() },
        },
        bookmarkEvents: {
          onCreated: { addListener: vi.fn() },
          onRemoved: { addListener: vi.fn() },
          onChanged: { addListener: vi.fn() },
          onMoved: { addListener: vi.fn() },
        },
      });

    const scheduler1 = mkScheduler(profile1);
    const scheduler2 = mkScheduler(profile2);

    await profile1.store.saveSettings({
      repo: 'alice/bookmarks',
      branch: 'sync-branch',
      token: 'github_pat_shared_secret',
      deviceName: 'Work Chrome',
      urlNormalizeOptions: { stripUtmParams: true, stripTrailingSlash: true },
    });
    await profile1.bookmarks.create({ parentId: '1', title: 'MDN', url: 'https://developer.mozilla.org' });
    await profile1.engine.sync({ firstSyncStrategy: 'push_local' });

    await profile2.store.saveSettings({ deviceName: 'Home Firefox' });
    const p2Before = await profile2.store.getSettings();

    const exportRes = await scheduler1.handleMessage({
      type: 'EXPORT_SETUP_CODE',
    });
    expect(exportRes.ok).toBe(true);
    if (!exportRes.ok || !('setupCode' in exportRes)) {
      throw new Error('Expected setupCode');
    }

    const badImport = await scheduler2.handleMessage({
      type: 'IMPORT_SETUP_CODE',
      code: `${exportRes.setupCode.slice(0, -4)}AAAA`,
    });
    expect(badImport.ok).toBe(false);

    const importRes = await scheduler2.handleMessage({
      type: 'IMPORT_SETUP_CODE',
      code: exportRes.setupCode,
    });
    expect(importRes.ok).toBe(true);
    if (!importRes.ok || !('status' in importRes)) {
      throw new Error('Expected status');
    }

    expect(importRes.status.settings.repo).toBe('alice/bookmarks');
    expect(importRes.status.settings.branch).toBe('sync-branch');
    expect(importRes.status.settings.token).toBe('github_pat_shared_secret');
    expect(importRes.status.settings.urlNormalizeOptions).toEqual({
      stripUtmParams: true,
      stripTrailingSlash: true,
    });
    // Per-profile identity is preserved
    expect(importRes.status.settings.deviceId).toBe(p2Before.deviceId);
    expect(importRes.status.settings.deviceName).toBe('Home Firefox');
    expect(importRes.status.state.lastStatus).toBe('idle');

    // Profile 2 can sync immediately after importing the setup code
    const syncRes = await scheduler2.handleMessage({
      type: 'SYNC_NOW',
      firstSyncStrategy: 'pull_remote',
    });
    expect(syncRes.ok && 'status' in syncRes && syncRes.status.state.baseTree !== null).toBe(true);
    if (syncRes.ok && 'status' in syncRes) {
      expect(Object.keys(syncRes.status.state.baseTree!.nodes)).toHaveLength(1);
    }

    // Importing a setup code for a different repository resets stale sync state
    const otherExport = await scheduler1.handleMessage({
      type: 'EXPORT_SETUP_CODE',
      settings: { repo: 'alice/other-bookmarks', token: 'pat-other', branch: '' },
    });
    expect(otherExport.ok && 'setupCode' in otherExport).toBe(true);
    if (otherExport.ok && 'setupCode' in otherExport) {
      const switchRes = await scheduler2.handleMessage({
        type: 'IMPORT_SETUP_CODE',
        code: otherExport.setupCode,
      });
      expect(switchRes.ok && 'status' in switchRes).toBe(true);
      if (switchRes.ok && 'status' in switchRes) {
        expect(switchRes.status.settings.repo).toBe('alice/other-bookmarks');
        expect(switchRes.status.settings.branch).toBe('');
        expect(switchRes.status.state.baseTree).toBeNull();
      }
    }
  });
});
