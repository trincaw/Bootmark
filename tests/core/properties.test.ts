import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type BookmarkNode,
  type BookmarkTree,
  ROOT_IDS,
  SCHEMA_VERSION,
  cloneTree,
  createEmptyTree,
  isRootId,
  mergeTrees,
  normalizeTree,
  parseTree,
  serializeTree,
  treesEqual,
  validateTree,
} from '../../src/core/index.js';

type SimOp =
  | { kind: 'addBookmark'; title: string; url: string; atStart: boolean }
  | { kind: 'addFolder'; title: string; atStart: boolean }
  | { kind: 'addSeparator' }
  | { kind: 'editTitle'; targetIdx: number; title: string }
  | { kind: 'editUrl'; targetIdx: number; url: string }
  | { kind: 'moveFolder'; targetIdx: number; destIdx: number }
  | { kind: 'reorder'; targetIdx: number; newPos: number }
  | { kind: 'deleteSubtree'; targetIdx: number };

function collectFolderIds(tree: BookmarkTree): string[] {
  const folders: string[] = [...ROOT_IDS];
  for (const id of Object.keys(tree.nodes).sort()) {
    if (tree.nodes[id]!.type === 'folder') {
      folders.push(id);
    }
  }
  return folders;
}

function isDescendant(tree: BookmarkTree, candidateId: string, ancestorId: string): boolean {
  let cur: string | undefined = candidateId;
  const seen = new Set<string>();
  while (cur && !isRootId(cur)) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = tree.nodes[cur]?.parentId;
  }
  return false;
}

function bumpStamp(node: BookmarkNode, field: 'title' | 'url' | 'parentId' | 'index', ts: number, deviceId: string) {
  node.stamps = node.stamps ?? {};
  node.stamps[field] = { ts, deviceId };
  node.updatedAt = ts;
  node.updatedBy = deviceId;
}

function applySimOp(
  tree: BookmarkTree,
  op: SimOp,
  deviceId: string,
  ts: number,
  nextId: () => string
): BookmarkTree {
  const next = cloneTree(tree);
  const nodeIds = Object.keys(next.nodes).sort();
  const folderIds = collectFolderIds(next);

  switch (op.kind) {
    case 'addBookmark': {
      const id = nextId();
      const parentId = folderIds[0] ?? 'toolbar';
      const siblings = Object.values(next.nodes).filter((n) => n.parentId === parentId);
      const index = op.atStart ? 0 : siblings.length;
      if (op.atStart) {
        for (const s of siblings) s.index += 1;
      }
      const stamp = { ts, deviceId };
      next.nodes[id] = {
        id,
        type: 'bookmark',
        parentId,
        index,
        title: op.title,
        url: op.url,
        dateAdded: ts,
        updatedAt: ts,
        updatedBy: deviceId,
        stamps: { title: stamp, url: stamp, parentId: stamp, index: stamp },
      };
      break;
    }
    case 'addFolder': {
      const id = nextId();
      const parentId = folderIds[Math.min(folderIds.length - 1, 1)] ?? 'toolbar';
      const siblings = Object.values(next.nodes).filter((n) => n.parentId === parentId);
      const index = op.atStart ? 0 : siblings.length;
      if (op.atStart) {
        for (const s of siblings) s.index += 1;
      }
      const stamp = { ts, deviceId };
      next.nodes[id] = {
        id,
        type: 'folder',
        parentId,
        index,
        title: op.title,
        dateAdded: ts,
        updatedAt: ts,
        updatedBy: deviceId,
        stamps: { title: stamp, parentId: stamp, index: stamp },
      };
      break;
    }
    case 'addSeparator': {
      const id = nextId();
      const parentId = 'menu';
      const siblings = Object.values(next.nodes).filter((n) => n.parentId === parentId);
      const stamp = { ts, deviceId };
      next.nodes[id] = {
        id,
        type: 'separator',
        parentId,
        index: siblings.length,
        title: '',
        dateAdded: ts,
        updatedAt: ts,
        updatedBy: deviceId,
        unsyncable: true,
        stamps: { title: stamp, parentId: stamp, index: stamp },
      };
      break;
    }
    case 'editTitle': {
      if (nodeIds.length === 0) break;
      const target = next.nodes[nodeIds[op.targetIdx % nodeIds.length]!]!;
      if (target.type === 'separator') break;
      target.title = op.title;
      bumpStamp(target, 'title', ts, deviceId);
      break;
    }
    case 'editUrl': {
      const bookmarks = nodeIds.filter((id) => next.nodes[id]!.type === 'bookmark');
      if (bookmarks.length === 0) break;
      const target = next.nodes[bookmarks[op.targetIdx % bookmarks.length]!]!;
      target.url = op.url;
      bumpStamp(target, 'url', ts, deviceId);
      break;
    }
    case 'moveFolder': {
      if (nodeIds.length === 0) break;
      const target = next.nodes[nodeIds[op.targetIdx % nodeIds.length]!]!;
      const validDests = folderIds.filter(
        (fid) => fid !== target.id && !isDescendant(next, fid, target.id)
      );
      if (validDests.length === 0) break;
      const dest = validDests[op.destIdx % validDests.length]!;
      const destSiblings = Object.values(next.nodes).filter((n) => n.parentId === dest);
      target.parentId = dest;
      target.index = destSiblings.length;
      bumpStamp(target, 'parentId', ts, deviceId);
      bumpStamp(target, 'index', ts, deviceId);
      break;
    }
    case 'reorder': {
      if (nodeIds.length === 0) break;
      const target = next.nodes[nodeIds[op.targetIdx % nodeIds.length]!]!;
      const siblings = Object.values(next.nodes).filter((n) => n.parentId === target.parentId);
      target.index = op.newPos % Math.max(1, siblings.length + 1);
      bumpStamp(target, 'index', ts, deviceId);
      break;
    }
    case 'deleteSubtree': {
      if (nodeIds.length === 0) break;
      const rootVictim = nodeIds[op.targetIdx % nodeIds.length]!;
      const toDelete = new Set<string>([rootVictim]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const id of Object.keys(next.nodes)) {
          const n = next.nodes[id]!;
          if (!toDelete.has(id) && toDelete.has(n.parentId)) {
            toDelete.add(id);
            changed = true;
          }
        }
      }
      for (const id of toDelete) {
        delete next.nodes[id];
      }
      break;
    }
  }

  return normalizeTree(next);
}

const arbOp: fc.Arbitrary<SimOp> = fc.oneof(
  fc.record({
    kind: fc.constant('addBookmark' as const),
    title: fc.string({ minLength: 1, maxLength: 16 }).map((s) => s.trim() || 'Link'),
    url: fc.webUrl(),
    atStart: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('addFolder' as const),
    title: fc.string({ minLength: 1, maxLength: 12 }).map((s) => s.trim() || 'Folder'),
    atStart: fc.boolean(),
  }),
  fc.constant({ kind: 'addSeparator' as const }),
  fc.record({
    kind: fc.constant('editTitle' as const),
    targetIdx: fc.nat(50),
    title: fc.string({ minLength: 1, maxLength: 16 }).map((s) => s.trim() || 'Renamed'),
  }),
  fc.record({
    kind: fc.constant('editUrl' as const),
    targetIdx: fc.nat(50),
    url: fc.webUrl(),
  }),
  fc.record({
    kind: fc.constant('moveFolder' as const),
    targetIdx: fc.nat(50),
    destIdx: fc.nat(50),
  }),
  fc.record({
    kind: fc.constant('reorder' as const),
    targetIdx: fc.nat(50),
    newPos: fc.nat(20),
  }),
  fc.record({
    kind: fc.constant('deleteSubtree' as const),
    targetIdx: fc.nat(50),
  })
);

describe('core/properties (fast-check)', () => {
  it('roundtrips any generated tree deterministically through serializeTree/parseTree', () => {
    fc.assert(
      fc.property(fc.array(arbOp, { minLength: 0, maxLength: 25 }), (ops) => {
        let counter = 0;
        let tree = createEmptyTree();
        for (let i = 0; i < ops.length; i++) {
          tree = applySimOp(tree, ops[i]!, 'dev-gen', 1000 + i, () => `n-${++counter}`);
        }
        expect(validateTree(tree)).toEqual([]);

        const json = serializeTree(tree);
        const parsed = parseTree(json);
        expect(treesEqual(tree, parsed)).toBe(true);

        // Reverse key insertion order still serializes identically
        const reversedNodes: Record<string, BookmarkNode> = {};
        for (const id of Object.keys(tree.nodes).reverse()) {
          reversedNodes[id] = tree.nodes[id]!;
        }
        expect(
          serializeTree({ schemaVersion: SCHEMA_VERSION, nodes: reversedNodes })
        ).toBe(json);
      }),
      { numRuns: 75 }
    );
  });

  it('satisfies merge validity and commutativity for concurrent branches from any base', () => {
    fc.assert(
      fc.property(
        fc.array(arbOp, { minLength: 2, maxLength: 15 }),
        fc.array(arbOp, { minLength: 0, maxLength: 15 }),
        fc.array(arbOp, { minLength: 0, maxLength: 15 }),
        (baseOps, localOps, remoteOps) => {
          let counter = 0;
          let ts = 100;
          let base = createEmptyTree();
          for (const op of baseOps) {
            base = applySimOp(base, op, 'dev-0', ++ts, () => `b-${++counter}`);
          }

          let local = cloneTree(base);
          let localCounter = 0;
          for (const op of localOps) {
            local = applySimOp(local, op, 'dev-a', ++ts, () => `la-${++localCounter}`);
          }

          let remote = cloneTree(base);
          let remoteCounter = 0;
          for (const op of remoteOps) {
            remote = applySimOp(remote, op, 'dev-b', ++ts, () => `rb-${++remoteCounter}`);
          }

          const ab = mergeTrees(base, local, remote);
          const ba = mergeTrees(base, remote, local);

          expect(validateTree(ab.tree)).toEqual([]);
          expect(validateTree(ba.tree)).toEqual([]);
          expect(treesEqual(ab.tree, ba.tree)).toBe(true);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('converges all devices to the exact same state across arbitrary multi-device edit + sync schedules', () => {
    const arbScheduleStep = fc.oneof(
      fc.record({
        type: fc.constant('edit' as const),
        deviceIdx: fc.integer({ min: 0, max: 2 }),
        op: arbOp,
      }),
      fc.record({
        type: fc.constant('sync' as const),
        deviceIdx: fc.integer({ min: 0, max: 2 }),
      })
    );

    fc.assert(
      fc.property(
        fc.array(arbOp, { minLength: 1, maxLength: 10 }),
        fc.array(arbScheduleStep, { minLength: 5, maxLength: 45 }),
        (seedOps, steps) => {
          let idSeq = 0;
          let ts = 1000;

          let initial = createEmptyTree();
          for (const op of seedOps) {
            initial = applySimOp(initial, op, 'seed', ++ts, () => `seed-${++idSeq}`);
          }

          let remote = cloneTree(initial);
          const devices = [0, 1, 2].map((i) => ({
            id: `dev-${i}`,
            base: cloneTree(initial),
            local: cloneTree(initial),
          }));

          const syncDevice = (idx: number): boolean => {
            const d = devices[idx]!;
            const merged = mergeTrees(d.base, d.local, remote).tree;
            const remoteChanged = !treesEqual(merged, remote);
            if (remoteChanged) {
              remote = cloneTree(merged);
            }
            d.local = cloneTree(merged);
            d.base = cloneTree(merged);
            return remoteChanged;
          };

          for (const step of steps) {
            if (step.type === 'edit') {
              const d = devices[step.deviceIdx]!;
              d.local = applySimOp(
                d.local,
                step.op,
                d.id,
                ++ts,
                () => `${d.id}-${++idSeq}`
              );
            } else {
              syncDevice(step.deviceIdx);
            }
          }

          // Quiescence phase: keep syncing devices in round-robin until no remote updates occur
          for (let round = 0; round < 6; round++) {
            let anyRemoteChange = false;
            for (let i = 0; i < devices.length; i++) {
              if (syncDevice(i)) {
                anyRemoteChange = true;
              }
            }
            if (!anyRemoteChange && round > 0) {
              break;
            }
          }

          expect(validateTree(remote)).toEqual([]);
          for (const d of devices) {
            expect(validateTree(d.local)).toEqual([]);
            expect(treesEqual(d.local, remote)).toBe(true);
            expect(treesEqual(d.base, remote)).toBe(true);
          }
        }
      ),
      { numRuns: 100 }
    );
  });
});
