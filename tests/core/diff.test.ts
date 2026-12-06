import { describe, expect, it } from 'vitest';
import {
  type BookmarkNode,
  type BookmarkTree,
  SCHEMA_VERSION,
  diffTrees,
  formatDiffSummary,
  isMassDelete,
} from '../../src/core/index.js';

function bm(id: string, title = `T-${id}`, index = 0, parentId = 'toolbar'): BookmarkNode {
  return {
    id,
    type: 'bookmark',
    parentId,
    index,
    title,
    url: `https://example.com/${id}`,
    dateAdded: 100,
    updatedAt: 100,
    updatedBy: 'd1',
  };
}

describe('core/diff', () => {
  it('detects added, deleted, and updated nodes with field granularity', () => {
    const from: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: bm('a', 'Alpha', 0),
        b: bm('b', 'Beta', 1),
        c: bm('c', 'Gamma', 2),
      },
    };
    const to: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: { ...bm('a', 'Alpha Renamed', 0, 'other'), url: 'https://example.com/a2' },
        b: bm('b', 'Beta', 0),
        d: bm('d', 'Delta', 1),
      },
    };

    const diff = diffTrees(from, to);
    expect(diff.stats).toEqual({
      addedCount: 1,
      deletedCount: 1,
      updatedCount: 2,
      baseCount: 3,
      deleteRatio: 1 / 3,
    });
    expect(diff.added.map((x) => x.id)).toEqual(['d']);
    expect(diff.deleted.map((x) => x.id)).toEqual(['c']);
    expect(diff.updated.map((x) => x.id)).toEqual(['a', 'b']);
    expect(diff.updated[0]!.changedFields).toEqual(['title', 'url', 'parentId']);
    expect(diff.updated[1]!.changedFields).toEqual(['index']);
    expect(formatDiffSummary(diff)).toBe('+1 -1 ~2');
  });

  it('handles empty trees and unchanged trees', () => {
    const empty: BookmarkTree = { schemaVersion: SCHEMA_VERSION, nodes: {} };
    const diff = diffTrees(empty, empty);
    expect(diff.stats.deleteRatio).toBe(0);
    expect(formatDiffSummary(diff)).toBe('no changes');
  });

  it('evaluates mass-delete guard threshold and minimum base count', () => {
    const nodes: Record<string, BookmarkNode> = {};
    for (let i = 0; i < 10; i++) {
      nodes[`n${i}`] = bm(`n${i}`, `N${i}`, i);
    }
    const base: BookmarkTree = { schemaVersion: SCHEMA_VERSION, nodes };

    // 2 deleted out of 10 = 20% (not strictly > 20%)
    const twoDeleted: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: Object.fromEntries(Object.entries(nodes).slice(2)),
    };
    expect(isMassDelete(diffTrees(base, twoDeleted))).toBe(false);

    // 3 deleted out of 10 = 30% (> 20%)
    const threeDeleted: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: Object.fromEntries(Object.entries(nodes).slice(3)),
    };
    expect(isMassDelete(diffTrees(base, threeDeleted))).toBe(true);

    // Small tree (< minBaseCount=5): 2 out of 3 deleted does not trigger by default,
    // but triggers if minBaseCount is set to 0
    const smallBase: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { a: bm('a', 'A', 0), b: bm('b', 'B', 1), c: bm('c', 'C', 2) },
    };
    const smallAfter: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: { a: bm('a', 'A', 0) },
    };
    const smallDiff = diffTrees(smallBase, smallAfter);
    expect(isMassDelete(smallDiff)).toBe(false);
    expect(isMassDelete(smallDiff, { threshold: 0.2, minBaseCount: 0 })).toBe(true);
  });
});
