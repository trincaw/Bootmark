import { describe, expect, it } from 'vitest';
import {
  type BookmarkNode,
  type BookmarkTree,
  ROOT_IDS,
  SCHEMA_VERSION,
  cloneNode,
  cloneStamp,
  cloneTree,
  compareSiblingOrder,
  compareStamps,
  createEmptyTree,
  getChildren,
  getFieldStamp,
  getMatchKey,
  getPathSegments,
  isRootId,
  maxStamp,
  nodesContentEqual,
  validateTree,
} from '../../src/core/index.js';

function makeNode(overrides: Partial<BookmarkNode> & { id: string }): BookmarkNode {
  const type = overrides.type ?? 'bookmark';
  const base: BookmarkNode = {
    id: overrides.id,
    type,
    parentId: overrides.parentId ?? 'toolbar',
    index: overrides.index ?? 0,
    title: overrides.title ?? `Node ${overrides.id}`,
    dateAdded: overrides.dateAdded ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    updatedBy: overrides.updatedBy ?? 'dev-a',
  };
  if (type === 'bookmark') {
    base.url = overrides.url ?? `https://example.com/${overrides.id}`;
  } else if (overrides.url !== undefined) {
    base.url = overrides.url;
  }
  if (overrides.stamps !== undefined) {
    base.stamps = overrides.stamps;
  }
  if (overrides.unsyncable !== undefined) {
    base.unsyncable = overrides.unsyncable;
  }
  return base;
}

describe('core/model', () => {
  it('identifies canonical root IDs', () => {
    for (const root of ROOT_IDS) {
      expect(isRootId(root)).toBe(true);
    }
    expect(isRootId('unknown')).toBe(false);
    expect(isRootId('')).toBe(false);
  });

  it('creates an empty tree with current schemaVersion', () => {
    const tree = createEmptyTree();
    expect(tree.schemaVersion).toBe(SCHEMA_VERSION);
    expect(tree.nodes).toEqual({});
    expect(validateTree(tree)).toEqual([]);
  });

  it('deep-clones stamps, nodes, and trees without sharing references', () => {
    const s = { ts: 50, deviceId: 'd1' };
    const sCopy = cloneStamp(s);
    sCopy.ts = 99;
    expect(s.ts).toBe(50);

    const node = makeNode({
      id: 'n1',
      unsyncable: true,
      stamps: {
        title: { ts: 10, deviceId: 'd1' },
        url: { ts: 11, deviceId: 'd1' },
        parentId: { ts: 12, deviceId: 'd1' },
        index: { ts: 13, deviceId: 'd1' },
      },
    });
    const nodeCopy = cloneNode(node);
    nodeCopy.title = 'Changed';
    nodeCopy.stamps!.title!.ts = 999;
    expect(node.title).toBe('Node n1');
    expect(node.stamps!.title!.ts).toBe(10);

    // Empty stamps object is omitted on clone
    const nodeEmptyStamps = makeNode({ id: 'n2', type: 'folder', stamps: {} });
    expect(cloneNode(nodeEmptyStamps).stamps).toBeUndefined();

    const tree: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { n1: node, n2: nodeEmptyStamps },
    };
    const treeCopy = cloneTree(tree);
    treeCopy.nodes.n1!.title = 'Mutated';
    expect(tree.nodes.n1!.title).toBe('Node n1');
  });

  it('compares LWW stamps deterministically by ts then deviceId', () => {
    expect(compareStamps({ ts: 10, deviceId: 'a' }, { ts: 20, deviceId: 'a' })).toBeLessThan(0);
    expect(compareStamps({ ts: 20, deviceId: 'a' }, { ts: 10, deviceId: 'z' })).toBeGreaterThan(0);
    expect(compareStamps({ ts: 10, deviceId: 'a' }, { ts: 10, deviceId: 'b' })).toBeLessThan(0);
    expect(compareStamps({ ts: 10, deviceId: 'b' }, { ts: 10, deviceId: 'a' })).toBeGreaterThan(0);
    expect(compareStamps({ ts: 10, deviceId: 'a' }, { ts: 10, deviceId: 'a' })).toBe(0);

    expect(maxStamp({ ts: 10, deviceId: 'a' }, { ts: 10, deviceId: 'b' })).toEqual({
      ts: 10,
      deviceId: 'b',
    });
    expect(maxStamp({ ts: 15, deviceId: 'a' }, { ts: 10, deviceId: 'b' })).toEqual({
      ts: 15,
      deviceId: 'a',
    });
  });

  it('falls back to updatedAt/updatedBy when field stamp is absent', () => {
    const n = makeNode({
      id: 'n1',
      updatedAt: 500,
      updatedBy: 'dev-x',
      stamps: { title: { ts: 600, deviceId: 'dev-y' } },
    });
    expect(getFieldStamp(n, 'title')).toEqual({ ts: 600, deviceId: 'dev-y' });
    expect(getFieldStamp(n, 'url')).toEqual({ ts: 500, deviceId: 'dev-x' });
  });

  it('orders siblings deterministically and retrieves children', () => {
    const a = makeNode({ id: 'a', index: 1, dateAdded: 200 });
    const b = makeNode({ id: 'b', index: 0, dateAdded: 300, updatedAt: 1000, updatedBy: 'dev-a' });
    const c = makeNode({
      id: 'c',
      index: 0,
      dateAdded: 100,
      stamps: { index: { ts: 500, deviceId: 'dev-a' } },
    });
    const d = makeNode({ id: 'd', index: 0, dateAdded: 100, updatedAt: 500, updatedBy: 'dev-a' });
    const e = makeNode({ id: 'e', index: 0, dateAdded: 100, updatedAt: 1000, updatedBy: 'dev-b' });
    const f = makeNode({ id: 'f', index: 0, dateAdded: 50, updatedAt: 500, updatedBy: 'dev-a' });

    const tree: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { a, b, c, d, e, f },
    };
    const children = getChildren(tree, 'toolbar');
    // index 0 first: ts=500 (f by dateAdded 50, then c/d by id), then ts=1000 (b dev-a, e dev-b), then index 1 (a)
    expect(children.map((n) => n.id)).toEqual(['f', 'c', 'd', 'b', 'e', 'a']);
    expect(compareSiblingOrder(a, a)).toBe(0);
  });

  it('computes path segments and match keys, returning null on orphans or cycles', () => {
    const f1 = makeNode({ id: 'f1', type: 'folder', parentId: 'toolbar', title: 'Dev' });
    const f2 = makeNode({ id: 'f2', type: 'folder', parentId: 'f1', title: 'Docs' });
    const b1 = makeNode({
      id: 'b1',
      parentId: 'f2',
      title: 'MDN',
      url: 'https://developer.mozilla.org',
    });
    const orphan = makeNode({ id: 'orphan', parentId: 'missing' });
    const cyc1 = makeNode({ id: 'cyc1', type: 'folder', parentId: 'cyc2' });
    const cyc2 = makeNode({ id: 'cyc2', type: 'folder', parentId: 'cyc1' });

    const tree: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { f1, f2, b1, orphan, cyc1, cyc2 },
    };

    expect(getPathSegments(tree, 'b1')).toEqual(['toolbar', 'Dev', 'Docs']);
    expect(getMatchKey(tree, b1)).toBe(
      JSON.stringify([['toolbar', 'Dev', 'Docs'], 'bookmark', 'MDN', 'https://developer.mozilla.org'])
    );
    expect(getMatchKey(tree, f1)).toBe(JSON.stringify([['toolbar'], 'folder', 'Dev', '']));
    expect(getPathSegments(tree, 'nonexistent')).toBeNull();
    expect(getPathSegments(tree, 'orphan')).toBeNull();
    expect(getMatchKey(tree, cyc1)).toBeNull();
  });

  it('compares node content ignoring stamps and timestamps', () => {
    const n1 = makeNode({ id: 'n1', updatedAt: 100, updatedBy: 'a' });
    const n2 = makeNode({ id: 'n1', updatedAt: 999, updatedBy: 'b' });
    const n3 = makeNode({ id: 'n1', title: 'Different' });
    expect(nodesContentEqual(n1, n2)).toBe(true);
    expect(nodesContentEqual(n1, n3)).toBe(false);
  });

  it('validates all BookmarkTree invariants and reports violations', () => {
    const valid: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        f1: makeNode({ id: 'f1', type: 'folder', parentId: 'toolbar', index: 0 }),
        b1: makeNode({ id: 'b1', parentId: 'f1', index: 0 }),
      },
    };
    expect(validateTree(valid)).toEqual([]);

    const badSchema: BookmarkTree = { schemaVersion: 99, nodes: {} };
    expect(validateTree(badSchema)).toContain('Unsupported schemaVersion: 99');

    const badNodes: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        wrongKey: makeNode({ id: 'actualId', index: -1 }),
        toolbar: makeNode({ id: 'toolbar', type: 'folder', url: 'https://bad.com', index: 0 }),
        missingUrl: { ...makeNode({ id: 'missingUrl', index: 1 }), url: '' },
        missingParent: makeNode({ id: 'missingParent', parentId: 'ghost', index: 0 }),
        childOfBookmark: makeNode({ id: 'childOfBookmark', parentId: 'missingUrl', index: 0 }),
        c1: makeNode({ id: 'c1', type: 'folder', parentId: 'c2', index: 0 }),
        c2: makeNode({ id: 'c2', type: 'folder', parentId: 'c1', index: 0 }),
        gap: makeNode({ id: 'gap', parentId: 'other', index: 2 }),
      },
    };
    const errors = validateTree(badNodes);
    expect(errors.some((e) => e.includes('does not match node.id'))).toBe(true);
    expect(errors.some((e) => e.includes('Invalid node id: "toolbar"'))).toBe(true);
    expect(errors.some((e) => e.includes('must not have a url'))).toBe(true);
    expect(errors.some((e) => e.includes('missing a non-empty url'))).toBe(true);
    expect(errors.some((e) => e.includes('invalid index'))).toBe(true);
    expect(errors.some((e) => e.includes('missing parent'))).toBe(true);
    expect(errors.some((e) => e.includes('is not a folder'))).toBe(true);
    expect(errors.some((e) => e.includes('Cycle detected'))).toBe(true);
    expect(errors.some((e) => e.includes('non-contiguous child indices'))).toBe(true);
  });
});
