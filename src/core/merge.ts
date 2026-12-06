import {
  type BookmarkNode,
  type BookmarkTree,
  type FieldStamps,
  type LwwStamp,
  type RootId,
  SCHEMA_VERSION,
  cloneNode,
  cloneStamp,
  compareStamps,
  getFieldStamp,
  isRootId,
  maxStamp,
} from './model.js';
import { normalizeSiblingIndices, repairParentLinks } from './normalize.js';

export type ConflictResolution = 'local' | 'remote';
export type ConflictField = 'title' | 'url' | 'parentId' | 'index';

export interface MergeConflict {
  nodeId: string;
  field: ConflictField;
  baseValue: unknown;
  localValue: unknown;
  remoteValue: unknown;
  winner: ConflictResolution;
  winningValue: unknown;
}

export interface MergeStats {
  addedFromLocal: number;
  addedFromRemote: number;
  deletedFromLocal: number;
  deletedFromRemote: number;
  resurrectedByEdit: number;
  conflictsResolved: number;
  cyclesBroken: number;
}

export interface MergeOptions {
  /** Fallback root when breaking cycles or repairing missing parents (default 'other'). */
  fallbackParentId?: RootId;
}

export interface MergeResult {
  tree: BookmarkTree;
  conflicts: MergeConflict[];
  stats: MergeStats;
}

const MUTABLE_FIELDS: readonly ConflictField[] = ['title', 'url', 'parentId', 'index'];

/**
 * Returns true if `side` made a substantive edit relative to `base`
 * (ignoring passive `index` shifts caused solely by sibling insertions/deletions).
 */
export function hasSubstantiveEdit(base: BookmarkNode, side: BookmarkNode): boolean {
  if (side.type !== base.type) return true;
  if (side.title !== base.title) return true;
  if (side.url !== base.url) return true;
  if (side.parentId !== base.parentId) return true;
  if (
    side.index !== base.index &&
    compareStamps(getFieldStamp(side, 'index'), getFieldStamp(base, 'index')) > 0
  ) {
    return true;
  }
  return false;
}

function resolveField<K extends ConflictField>(
  nodeId: string,
  field: K,
  base: BookmarkNode | undefined,
  local: BookmarkNode,
  remote: BookmarkNode,
  conflicts: MergeConflict[]
): { value: BookmarkNode[K]; stamp: LwwStamp } {
  const vl = local[field];
  const vr = remote[field];
  const sl = getFieldStamp(local, field);
  const sr = getFieldStamp(remote, field);

  if (vl === vr) {
    return { value: vl, stamp: maxStamp(sl, sr) };
  }

  if (base !== undefined) {
    const vb = base[field];
    if (vl === vb && vr !== vb) {
      return { value: vr, stamp: cloneStamp(sr) };
    }
    if (vr === vb && vl !== vb) {
      return { value: vl, stamp: cloneStamp(sl) };
    }
  }

  const cmp = compareStamps(sl, sr);
  let winner: ConflictResolution;
  if (cmp > 0) {
    winner = 'local';
  } else if (cmp < 0) {
    winner = 'remote';
  } else {
    // Symmetric deterministic tiebreaker when stamps are completely identical
    winner = String(vl ?? '') >= String(vr ?? '') ? 'local' : 'remote';
  }

  const winningValue = winner === 'local' ? vl : vr;
  const winningStamp = winner === 'local' ? cloneStamp(sl) : cloneStamp(sr);

  conflicts.push({
    nodeId,
    field,
    baseValue: base?.[field],
    localValue: vl,
    remoteValue: vr,
    winner,
    winningValue,
  });

  return { value: winningValue, stamp: winningStamp };
}

function mergeNodeVersions(
  base: BookmarkNode | undefined,
  local: BookmarkNode,
  remote: BookmarkNode,
  conflicts: MergeConflict[]
): BookmarkNode {
  const stamps: FieldStamps = {};
  const titleRes = resolveField(local.id, 'title', base, local, remote, conflicts);
  const urlRes = resolveField(local.id, 'url', base, local, remote, conflicts);
  const parentRes = resolveField(local.id, 'parentId', base, local, remote, conflicts);
  const indexRes = resolveField(local.id, 'index', base, local, remote, conflicts);

  stamps.title = titleRes.stamp;
  if (local.type === 'bookmark') {
    stamps.url = urlRes.stamp;
  }
  stamps.parentId = parentRes.stamp;
  stamps.index = indexRes.stamp;

  let bestStamp = titleRes.stamp;
  for (const s of [urlRes.stamp, parentRes.stamp, indexRes.stamp]) {
    bestStamp = maxStamp(bestStamp, s);
  }

  const merged: BookmarkNode = {
    id: local.id,
    type: local.type,
    parentId: parentRes.value,
    index: indexRes.value,
    title: local.type === 'separator' ? '' : titleRes.value,
    dateAdded: Math.min(local.dateAdded, remote.dateAdded),
    updatedAt: bestStamp.ts,
    updatedBy: bestStamp.deviceId,
    stamps,
  };

  if (local.type === 'bookmark' && urlRes.value !== undefined) {
    merged.url = urlRes.value;
  }
  if (local.unsyncable || remote.unsyncable) {
    const unsyncable =
      local.url === merged.url && remote.url === merged.url
        ? Boolean(local.unsyncable || remote.unsyncable)
        : Boolean(local.url === merged.url ? local.unsyncable : remote.unsyncable);
    if (unsyncable) {
      merged.unsyncable = true;
    }
  }

  return merged;
}

/**
 * Ensures every surviving node's ancestor folders exist by resurrecting deleted
 * parent folders from `local`, `remote`, or `base` (when a child survived via add/edit).
 */
function resurrectMissingAncestors(
  mergedNodes: Record<string, BookmarkNode>,
  base: BookmarkTree,
  local: BookmarkTree,
  remote: BookmarkTree,
  fallbackParentId: RootId,
  stats: MergeStats
): void {
  const ids = Object.keys(mergedNodes).sort();
  for (const id of ids) {
    let cur = mergedNodes[id];
    const visited = new Set<string>([id]);

    while (cur && !isRootId(cur.parentId)) {
      const parentId = cur.parentId;
      if (visited.has(parentId)) {
        // Cycle will be broken by repairParentLinks
        break;
      }
      visited.add(parentId);

      const existing = mergedNodes[parentId];
      if (existing) {
        if (existing.type !== 'folder') {
          cur.parentId = fallbackParentId;
          break;
        }
        cur = existing;
        continue;
      }

      const candidate =
        local.nodes[parentId] ?? remote.nodes[parentId] ?? base.nodes[parentId];
      if (candidate && candidate.type === 'folder') {
        const resurrected = cloneNode(candidate);
        mergedNodes[parentId] = resurrected;
        stats.resurrectedByEdit++;
        cur = resurrected;
      } else {
        cur.parentId = fallbackParentId;
        break;
      }
    }
  }
}

/**
 * State-based 3-way merge of `base`, `local`, and `remote` BookmarkTrees.
 *
 * Rules:
 * - Change on one side only: take it.
 * - Same field changed on both: last-writer-wins by timestamp, `deviceId` as tiebreaker.
 * - Delete vs edit: edit wins (and required ancestor folders are resurrected).
 * - Ordering: deterministic best-effort; sibling indices normalized to `0..n-1`.
 */
export function mergeTrees(
  base: BookmarkTree,
  local: BookmarkTree,
  remote: BookmarkTree,
  options?: MergeOptions
): MergeResult {
  const fallbackParentId = options?.fallbackParentId ?? 'other';
  const allIds = Array.from(
    new Set([
      ...Object.keys(base.nodes),
      ...Object.keys(local.nodes),
      ...Object.keys(remote.nodes),
    ])
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const mergedNodes: Record<string, BookmarkNode> = {};
  const conflicts: MergeConflict[] = [];
  const stats: MergeStats = {
    addedFromLocal: 0,
    addedFromRemote: 0,
    deletedFromLocal: 0,
    deletedFromRemote: 0,
    resurrectedByEdit: 0,
    conflictsResolved: 0,
    cyclesBroken: 0,
  };

  for (const id of allIds) {
    const b = base.nodes[id];
    const l = local.nodes[id];
    const r = remote.nodes[id];

    if (!b && l && !r) {
      mergedNodes[id] = cloneNode(l);
      stats.addedFromLocal++;
    } else if (!b && !l && r) {
      mergedNodes[id] = cloneNode(r);
      stats.addedFromRemote++;
    } else if (!b && l && r) {
      mergedNodes[id] = mergeNodeVersions(undefined, l, r, conflicts);
    } else if (b && !l && !r) {
      // Deleted on both sides
    } else if (b && l && !r) {
      if (hasSubstantiveEdit(b, l)) {
        mergedNodes[id] = cloneNode(l);
        stats.resurrectedByEdit++;
      } else {
        stats.deletedFromRemote++;
      }
    } else if (b && !l && r) {
      if (hasSubstantiveEdit(b, r)) {
        mergedNodes[id] = cloneNode(r);
        stats.resurrectedByEdit++;
      } else {
        stats.deletedFromLocal++;
      }
    } else if (b && l && r) {
      mergedNodes[id] = mergeNodeVersions(b, l, r, conflicts);
    }
  }

  resurrectMissingAncestors(mergedNodes, base, local, remote, fallbackParentId, stats);
  stats.cyclesBroken = repairParentLinks(mergedNodes, fallbackParentId);
  normalizeSiblingIndices(mergedNodes);
  stats.conflictsResolved = conflicts.length;

  return {
    tree: {
      schemaVersion: SCHEMA_VERSION,
      nodes: mergedNodes,
    },
    conflicts,
    stats,
  };
}

export { MUTABLE_FIELDS };
