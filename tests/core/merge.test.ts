import { describe, expect, it } from 'vitest';
import {
  type BookmarkNode,
  type BookmarkTree,
  SCHEMA_VERSION,
  cloneTree,
  createEmptyTree,
  hasSubstantiveEdit,
  mergeTrees,
  treesEqual,
  validateTree,
} from '../../src/core/index.js';

function bm(
  id: string,
  overrides: Partial<BookmarkNode> = {}
): BookmarkNode {
  return {
    id,
    type: overrides.type ?? 'bookmark',
    parentId: overrides.parentId ?? 'toolbar',
    index: overrides.index ?? 0,
    title: overrides.title ?? `Title ${id}`,
    url:
      overrides.type === 'folder' || overrides.type === 'separator'
        ? undefined
        : (overrides.url ?? `https://example.com/${id}`),
    dateAdded: overrides.dateAdded ?? 100,
    updatedAt: overrides.updatedAt ?? 100,
    updatedBy: overrides.updatedBy ?? 'dev-0',
    stamps: overrides.stamps,
    unsyncable: overrides.unsyncable,
  };
}

describe('core/merge', () => {
  it('takes disjoint additions and deletions from each side', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', { index: 0 }),
        b: bm('b', { index: 1 }),
        c: bm('c', { index: 2 }),
      },
    };
    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', { index: 0 }),
        c: bm('c', { index: 1 }),
        d: bm('d', { index: 2, updatedAt: 200, updatedBy: 'dev-l' }),
      },
    };
    const remote: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', { index: 0 }),
        b: bm('b', { index: 1 }),
        e: bm('e', { index: 2, updatedAt: 250, updatedBy: 'dev-r' }),
      },
    };

    const res = mergeTrees(base, local, remote);
    expect(validateTree(res.tree)).toEqual([]);
    expect(Object.keys(res.tree.nodes).sort()).toEqual(['a', 'd', 'e']);
    expect(res.stats.addedFromLocal).toBe(1);
    expect(res.stats.addedFromRemote).toBe(1);
    expect(res.stats.deletedFromLocal).toBe(1);
    expect(res.stats.deletedFromRemote).toBe(1);

    const rev = mergeTrees(base, remote, local);
    expect(treesEqual(res.tree, rev.tree)).toBe(true);
  });

  it('merges non-conflicting field changes on the same node', () => {
    const baseNode = bm('a', {
      title: 'Old Title',
      url: 'https://old.example',
      stamps: {
        title: { ts: 10, deviceId: 'd0' },
        url: { ts: 10, deviceId: 'd0' },
        parentId: { ts: 10, deviceId: 'd0' },
        index: { ts: 10, deviceId: 'd0' },
      },
    });
    const base: BookmarkTree = { schemaVersion: SCHEMA_VERSION, nodes: { a: baseNode } };

    const local: BookmarkTree = cloneTree(base);
    local.nodes.a!.title = 'New Title';
    local.nodes.a!.stamps!.title = { ts: 20, deviceId: 'd1' };

    const remote: BookmarkTree = cloneTree(base);
    remote.nodes.a!.url = 'https://new.example';
    remote.nodes.a!.stamps!.url = { ts: 15, deviceId: 'd2' };

    const res = mergeTrees(base, local, remote);
    expect(res.conflicts).toEqual([]);
    expect(res.tree.nodes.a!.title).toBe('New Title');
    expect(res.tree.nodes.a!.url).toBe('https://new.example');
    expect(treesEqual(res.tree, mergeTrees(base, remote, local).tree)).toBe(true);
  });

  it('resolves same-field conflicts with LWW timestamp and deviceId tiebreaker', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { a: bm('a', { title: 'Base' }) },
    };

    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', {
          title: 'Local',
          updatedAt: 500,
          updatedBy: 'dev-a',
        }),
      },
    };
    const remoteNewer: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', {
          title: 'Remote',
          updatedAt: 600,
          updatedBy: 'dev-0',
        }),
      },
    };
    const res1 = mergeTrees(base, local, remoteNewer);
    expect(res1.tree.nodes.a!.title).toBe('Remote');
    expect(res1.conflicts).toHaveLength(1);
    expect(res1.conflicts[0]!.winner).toBe('remote');

    // Equal timestamp: deviceId tiebreaker ('dev-b' > 'dev-a')
    const remoteTie: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', {
          title: 'Remote Tie',
          updatedAt: 500,
          updatedBy: 'dev-b',
        }),
      },
    };
    const res2 = mergeTrees(base, local, remoteTie);
    expect(res2.tree.nodes.a!.title).toBe('Remote Tie');
    expect(treesEqual(res2.tree, mergeTrees(base, remoteTie, local).tree)).toBe(true);

    // Identical timestamp and deviceId: deterministic value tiebreaker
    const remoteExactTie: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', {
          title: 'Zebra',
          updatedAt: 500,
          updatedBy: 'dev-a',
        }),
      },
    };
    const res3a = mergeTrees(base, local, remoteExactTie);
    const res3b = mergeTrees(base, remoteExactTie, local);
    expect(res3a.tree.nodes.a!.title).toBe('Zebra');
    expect(treesEqual(res3a.tree, res3b.tree)).toBe(true);
  });

  it('gives edit precedence over delete (both directions)', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', { title: 'Orig A' }),
        b: bm('b', { title: 'Orig B', index: 1 }),
      },
    };
    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        // deleted 'a', edited 'b'
        b: bm('b', { title: 'Edited B', index: 0, updatedAt: 200, updatedBy: 'd1' }),
      },
    };
    const remote: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        // edited 'a', deleted 'b'
        a: bm('a', { title: 'Edited A', index: 0, updatedAt: 200, updatedBy: 'd2' }),
      },
    };

    const res = mergeTrees(base, local, remote);
    expect(Object.keys(res.tree.nodes).sort()).toEqual(['a', 'b']);
    expect(res.tree.nodes.a!.title).toBe('Edited A');
    expect(res.tree.nodes.b!.title).toBe('Edited B');
    expect(res.stats.resurrectedByEdit).toBe(2);
    expect(treesEqual(res.tree, mergeTrees(base, remote, local).tree)).toBe(true);
  });

  it('does not treat passive sibling index shifts as an edit against deletion', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', { index: 0, stamps: { index: { ts: 10, deviceId: 'd0' } } }),
      },
    };
    const localDeleted: BookmarkTree = createEmptyTree();
    const remoteSiblingInserted: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        x: bm('x', { index: 0, updatedAt: 50, updatedBy: 'd2' }),
        a: bm('a', { index: 1, stamps: { index: { ts: 10, deviceId: 'd0' } } }),
      },
    };

    expect(hasSubstantiveEdit(base.nodes.a!, remoteSiblingInserted.nodes.a!)).toBe(false);

    const res = mergeTrees(base, localDeleted, remoteSiblingInserted);
    expect(Object.keys(res.tree.nodes)).toEqual(['x']);
    expect(res.tree.nodes.x!.index).toBe(0);
  });

  it('resurrects deleted ancestor folder when a child is added or edited inside it', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: bm('f1', { type: 'folder', index: 0, title: 'Work' }),
        b1: bm('b1', { parentId: 'f1', index: 0, title: 'Docs' }),
      },
    };
    const localDeletedFolder: BookmarkTree = createEmptyTree();
    const remoteAddedChild: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: bm('f1', { type: 'folder', index: 0, title: 'Work' }),
        b1: bm('b1', { parentId: 'f1', index: 0, title: 'Docs' }),
        b2: bm('b2', { parentId: 'f1', index: 1, title: 'New Ticket', updatedAt: 300 }),
      },
    };

    const res = mergeTrees(base, localDeletedFolder, remoteAddedChild);
    expect(validateTree(res.tree)).toEqual([]);
    expect(Object.keys(res.tree.nodes).sort()).toEqual(['b2', 'f1']);
    expect(res.tree.nodes.b2!.parentId).toBe('f1');
    expect(treesEqual(res.tree, mergeTrees(base, remoteAddedChild, localDeletedFolder).tree)).toBe(
      true
    );
  });

  it('breaks concurrent folder move cycles deterministically and keeps trees valid', () => {
    const base: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: bm('f1', { type: 'folder', parentId: 'toolbar', index: 0, title: 'F1' }),
        f2: bm('f2', { type: 'folder', parentId: 'toolbar', index: 1, title: 'F2' }),
      },
    };
    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: bm('f1', {
          type: 'folder',
          parentId: 'f2',
          index: 0,
          title: 'F1',
          stamps: { parentId: { ts: 200, deviceId: 'd1' } },
        }),
        f2: bm('f2', { type: 'folder', parentId: 'toolbar', index: 0, title: 'F2' }),
      },
    };
    const remote: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: bm('f1', { type: 'folder', parentId: 'toolbar', index: 0, title: 'F1' }),
        f2: bm('f2', {
          type: 'folder',
          parentId: 'f1',
          index: 0,
          title: 'F2',
          stamps: { parentId: { ts: 300, deviceId: 'd2' } },
        }),
      },
    };

    const resAB = mergeTrees(base, local, remote);
    const resBA = mergeTrees(base, remote, local);
    expect(validateTree(resAB.tree)).toEqual([]);
    expect(resAB.stats.cyclesBroken).toBe(1);
    expect(treesEqual(resAB.tree, resBA.tree)).toBe(true);
    // Older move (f1 at ts=200) yields to newer move (f2 at ts=300)
    expect(resAB.tree.nodes.f1!.parentId).toBe('other');
    expect(resAB.tree.nodes.f2!.parentId).toBe('f1');
  });

  it('handles concurrent addition of the same node id, separators, and unsyncable flags', () => {
    const base = createEmptyTree();
    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        sep: bm('sep', { type: 'separator', title: '', index: 0, unsyncable: true }),
        same: bm('same', {
          title: 'A',
          url: 'about:config',
          unsyncable: true,
          updatedAt: 100,
          updatedBy: 'd1',
        }),
      },
    };
    const remote: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        same: bm('same', {
          title: 'B',
          url: 'https://b.example',
          updatedAt: 200,
          updatedBy: 'd2',
        }),
      },
    };

    const res = mergeTrees(base, local, remote);
    expect(validateTree(res.tree)).toEqual([]);
    expect(res.tree.nodes.same!.title).toBe('B');
    expect(res.tree.nodes.same!.url).toBe('https://b.example');
    expect(res.tree.nodes.same!.unsyncable).toBeUndefined();
    expect(res.tree.nodes.sep!.type).toBe('separator');
    expect(treesEqual(res.tree, mergeTrees(base, remote, local).tree)).toBe(true);
  });

  it('falls back to fallbackParentId when resurrecting a node whose folder never existed', () => {
    const base = createEmptyTree();
    const local: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        orphan: bm('orphan', { parentId: 'nonexistent-folder', index: 0 }),
      },
    };
    const remote = createEmptyTree();
    const res = mergeTrees(base, local, remote, { fallbackParentId: 'menu' });
    expect(res.tree.nodes.orphan!.parentId).toBe('menu');
    expect(validateTree(res.tree)).toEqual([]);

    // Reparents child when existing parent node turned out not to be a folder
    const nonFolderParentTree: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        notFolder: bm('notFolder', { type: 'bookmark', index: 0 }),
        child: bm('child', { parentId: 'notFolder', index: 0 }),
      },
    };
    const fixed = mergeTrees(createEmptyTree(), nonFolderParentTree, createEmptyTree(), {
      fallbackParentId: 'other',
    });
    expect(fixed.tree.nodes.child!.parentId).toBe('other');
    expect(validateTree(fixed.tree)).toEqual([]);
  });

  it('detects substantive edits across type, title, url, parentId, and stamped index', () => {
    const b = bm('x', {
      title: 'T',
      url: 'https://a.com',
      parentId: 'toolbar',
      index: 0,
      stamps: { index: { ts: 10, deviceId: 'd0' } },
    });
    expect(hasSubstantiveEdit(b, { ...b })).toBe(false);
    expect(hasSubstantiveEdit(b, { ...b, type: 'folder', url: undefined })).toBe(true);
    expect(hasSubstantiveEdit(b, { ...b, title: 'T2' })).toBe(true);
    expect(hasSubstantiveEdit(b, { ...b, url: 'https://b.com' })).toBe(true);
    expect(hasSubstantiveEdit(b, { ...b, parentId: 'other' })).toBe(true);
    expect(
      hasSubstantiveEdit(b, { ...b, index: 2, stamps: { index: { ts: 20, deviceId: 'd1' } } })
    ).toBe(true);
  });
});
