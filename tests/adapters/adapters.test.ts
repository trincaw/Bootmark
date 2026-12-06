import { describe, expect, it } from 'vitest';
import {
  IdMap,
  applyTreeOps,
  buildRootMapping,
  createWebExtensionBookmarksApi,
  listAvailableCanonicalRoots,
  readCanonicalTree,
  resolveBrowserRootId,
} from '../../src/adapters/index.js';
import { treesContentEqual, validateTree } from '../../src/core/index.js';
import { InMemoryBookmarksApi } from '../helpers/memoryBookmarks.js';

describe('adapters (idMap, roots, treeMapper, applyOps)', () => {
  it('maps Chrome and Firefox roots accurately and handles virtual menu fallback', async () => {
    const chromeApi = new InMemoryBookmarksApi('chrome');
    const firefoxApi = new InMemoryBookmarksApi('firefox');

    const chromeMap = buildRootMapping(await chromeApi.getTree());
    expect(listAvailableCanonicalRoots(chromeMap)).toEqual(['toolbar', 'other', 'mobile']);
    expect(resolveBrowserRootId('toolbar', chromeMap)).toBe('1');
    expect(resolveBrowserRootId('menu', chromeMap)).toBe('2'); // falls back to Other bookmarks

    const ffMap = buildRootMapping(await firefoxApi.getTree());
    expect(listAvailableCanonicalRoots(ffMap)).toEqual(['toolbar', 'other', 'menu', 'mobile']);
    expect(resolveBrowserRootId('menu', ffMap)).toBe('menu________');
  });

  it('persists and prunes IdMap cleanly', () => {
    const map = new IdMap();
    map.set('b1', 's1');
    map.set('b2', 's2');
    map.setVirtualRoot('s2', 'menu');
    expect(map.size()).toBe(2);
    expect(map.getSyncId('b1')).toBe('s1');
    expect(map.getBrowserId('s2')).toBe('b2');
    expect(map.getVirtualRoot('s2')).toBe('menu');

    // Reassigning b1 to s3 removes old mapping
    map.set('b1', 's3');
    expect(map.getBrowserId('s1')).toBeUndefined();
    expect(map.getSyncId('b1')).toBe('s3');

    const restored = IdMap.fromJSON(map.toJSON());
    expect(restored.getSyncId('b1')).toBe('s3');
    expect(restored.getVirtualRoot('s2')).toBe('menu');

    restored.pruneMissingBrowserIds(new Set(['b1']));
    expect(restored.size()).toBe(1);
    expect(restored.getBrowserId('s2')).toBeUndefined();

    restored.deleteBySyncId('s3');
    expect(restored.size()).toBe(0);
  });

  it('roundtrips Chrome <-> Canonical <-> Firefox including folders, moves, reorders, and deletes', async () => {
    const chrome = new InMemoryBookmarksApi('chrome');
    const folder = await chrome.create({ parentId: '1', title: 'Work' });
    await chrome.create({ parentId: folder.id, title: 'GitHub', url: 'https://github.com' });
    await chrome.create({ parentId: '1', title: 'Docs', url: 'https://developer.mozilla.org' });
    await chrome.create({ parentId: '2', title: 'Reading', url: 'https://example.com/read' });

    let seq = 0;
    const chromeRead = readCanonicalTree(await chrome.getTree(), {
      idMap: new IdMap(),
      deviceId: 'chrome-dev',
      now: 1000,
      idGenerator: () => `uuid-${++seq}`,
    });

    expect(validateTree(chromeRead.tree)).toEqual([]);
    expect(Object.keys(chromeRead.tree.nodes)).toHaveLength(4);

    // Apply onto a brand-new Firefox instance
    const firefox = new InMemoryBookmarksApi('firefox');
    const appliedToFf = await applyTreeOps(firefox, chromeRead.tree, { idMap: new IdMap() });
    expect(appliedToFf.skipped).toEqual([]);
    expect(appliedToFf.appliedOpsCount).toBeGreaterThanOrEqual(4);

    const ffRead = readCanonicalTree(await firefox.getTree(), {
      idMap: appliedToFf.idMap,
      deviceId: 'ff-dev',
      now: 2000,
      baseTree: chromeRead.tree,
    });
    expect(treesContentEqual(chromeRead.tree, ffRead.tree)).toBe(true);

    // Now test new-device path matching (no idMap!) on a third browser with identical structure
    const chrome2 = new InMemoryBookmarksApi('chrome');
    const f2 = await chrome2.create({ parentId: '1', title: 'Work' });
    await chrome2.create({ parentId: f2.id, title: 'GitHub', url: 'https://github.com' });
    await chrome2.create({ parentId: '1', title: 'Docs', url: 'https://developer.mozilla.org' });
    await chrome2.create({ parentId: '2', title: 'Reading', url: 'https://example.com/read' });

    const matchedRead = readCanonicalTree(await chrome2.getTree(), {
      idMap: new IdMap(),
      deviceId: 'chrome-2',
      now: 3000,
      matchTree: chromeRead.tree,
      idGenerator: () => `unmatched-${++seq}`,
    });
    // Every single node should have matched existing syncIds without creating new UUIDs!
    expect(treesContentEqual(matchedRead.tree, chromeRead.tree)).toBe(true);
  });

  it('keeps Firefox separators and place: URLs in canonical tree, skips them on Chrome, and preserves menu virtual root', async () => {
    const firefox = new InMemoryBookmarksApi('firefox');
    await firefox.create({ parentId: 'menu________', title: 'Menu Link', url: 'https://menu.example' });
    await firefox.create({ parentId: 'toolbar_____', type: 'separator' });
    await firefox.create({ parentId: 'toolbar_____', title: 'Most Visited', url: 'place:sort=8' });
    await firefox.create({ parentId: 'toolbar_____', title: 'Normal', url: 'https://normal.example' });

    let seq = 0;
    const ffRead = readCanonicalTree(await firefox.getTree(), {
      idMap: new IdMap(),
      deviceId: 'ff-1',
      now: 1000,
      idGenerator: () => `ff-${++seq}`,
    });
    expect(Object.keys(ffRead.tree.nodes)).toHaveLength(4);

    const chrome = new InMemoryBookmarksApi('chrome');
    const applyRes = await applyTreeOps(chrome, ffRead.tree, { idMap: new IdMap() });

    // Separator and place: skipped on Chrome, while Menu Link and Normal applied!
    expect(applyRes.skipped).toHaveLength(2);
    expect(applyRes.skipped.map((s) => s.type).sort()).toEqual(['bookmark', 'separator']);

    const chromeReadBack = readCanonicalTree(await chrome.getTree(), {
      idMap: applyRes.idMap,
      deviceId: 'chrome-1',
      now: 2000,
      baseTree: ffRead.tree,
    });
    // Virtual root preserved Menu Link under 'menu' even though Chrome stored it in '2' (Other bookmarks)
    const menuNode = Object.values(chromeReadBack.tree.nodes).find((n) => n.title === 'Menu Link');
    expect(menuNode?.parentId).toBe('menu');
  });

  it('applies updates, moves, reorders, and deletions cleanly', async () => {
    const chrome = new InMemoryBookmarksApi('chrome');
    const b1 = await chrome.create({ parentId: '1', title: 'A', url: 'https://a.com' });
    const b2 = await chrome.create({ parentId: '1', title: 'B', url: 'https://b.com' });
    const f1 = await chrome.create({ parentId: '1', title: 'Folder' });
    await chrome.create({ parentId: f1.id, title: 'Inside', url: 'https://inside.com' });

    let seq = 0;
    const initial = readCanonicalTree(await chrome.getTree(), {
      idMap: new IdMap(),
      deviceId: 'c1',
      now: 100,
      idGenerator: () => `id-${++seq}`,
    });

    const target = structuredClone(initial.tree);
    const idA = initial.idMap.getSyncId(b1.id)!;
    const idB = initial.idMap.getSyncId(b2.id)!;
    const idF = initial.idMap.getSyncId(f1.id)!;

    // Rename A, swap order B before A, delete Folder + child
    target.nodes[idA]!.title = 'A Updated';
    target.nodes[idA]!.url = 'https://a2.com';
    target.nodes[idA]!.index = 1;
    target.nodes[idB]!.index = 0;
    for (const [id, n] of Object.entries(target.nodes)) {
      if (id === idF || n.parentId === idF) {
        delete target.nodes[id];
      }
    }

    const res = await applyTreeOps(chrome, target, { idMap: initial.idMap });
    const after = readCanonicalTree(await chrome.getTree(), {
      idMap: res.idMap,
      deviceId: 'c1',
      now: 200,
      baseTree: target,
    });

    expect(treesContentEqual(after.tree, target)).toBe(true);
    expect(after.tree.nodes[idB]!.index).toBe(0);
    expect(after.tree.nodes[idA]!.index).toBe(1);
    expect(after.tree.nodes[idA]!.title).toBe('A Updated');
  });

  it('wraps raw WebExtension API stripping Chrome-unsupported type property on create', async () => {
    const calls: unknown[] = [];
    const wrapped = createWebExtensionBookmarksApi(
      {
        getTree: async () => [],
        create: async (details) => {
          calls.push(details);
          return { id: '9', title: details.title ?? '', url: details.url };
        },
        update: async (id, changes) => ({ id, title: changes.title ?? '' }),
        move: async (id) => ({ id, title: '' }),
        remove: async () => {},
        removeTree: async () => {},
      },
      'chrome'
    );

    await wrapped.create({ parentId: '1', title: 'Test', url: 'https://test.com', type: 'bookmark' });
    expect(calls[0]).toEqual({ parentId: '1', title: 'Test', url: 'https://test.com' });
  });

  it('reports newly created and URL-updated bookmarks in loadedBookmarkUrls without folders, duplicates, or title-only edits', async () => {
    const chrome = new InMemoryBookmarksApi('chrome');
    const b1 = await chrome.create({ parentId: '1', title: 'Keep', url: 'https://keep.example' });
    const b2 = await chrome.create({ parentId: '1', title: 'RenameOnly', url: 'https://rename.example' });

    let seq = 0;
    const initial = readCanonicalTree(await chrome.getTree(), {
      idMap: new IdMap(),
      deviceId: 'c1',
      now: 100,
      idGenerator: () => `id-${++seq}`,
    });

    const target = structuredClone(initial.tree);
    const idB1 = initial.idMap.getSyncId(b1.id)!;
    const idB2 = initial.idMap.getSyncId(b2.id)!;

    // Update b1 URL, update b2 title only, add a new folder + two bookmarks with duplicate URL
    target.nodes[idB1]!.url = 'https://keep.example/updated';
    target.nodes[idB2]!.title = 'Renamed';
    target.nodes['new-folder'] = {
      id: 'new-folder',
      type: 'folder',
      parentId: 'toolbar',
      index: 2,
      title: 'Folder',
      dateAdded: 200,
      updatedAt: 200,
      updatedBy: 'c2',
    };
    target.nodes['new-1'] = {
      id: 'new-1',
      type: 'bookmark',
      parentId: 'new-folder',
      index: 0,
      title: 'Added 1',
      url: 'https://added.example/one',
      dateAdded: 200,
      updatedAt: 200,
      updatedBy: 'c2',
    };
    target.nodes['new-2'] = {
      id: 'new-2',
      type: 'bookmark',
      parentId: 'new-folder',
      index: 1,
      title: 'Added Duplicate',
      url: 'https://added.example/one',
      dateAdded: 200,
      updatedAt: 200,
      updatedBy: 'c2',
    };

    const res = await applyTreeOps(chrome, target, { idMap: initial.idMap });
    expect(res.loadedBookmarkUrls).toEqual([
      'https://keep.example/updated',
      'https://added.example/one',
    ]);
  });
});
