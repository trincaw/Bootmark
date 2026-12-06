import { type BookmarkNode, type BookmarkTree } from './model.js';

export type MutableField = 'title' | 'url' | 'parentId' | 'index';

export interface AddChange {
  kind: 'add';
  id: string;
  node: BookmarkNode;
}

export interface DeleteChange {
  kind: 'delete';
  id: string;
  node: BookmarkNode;
}

export interface UpdateChange {
  kind: 'update';
  id: string;
  before: BookmarkNode;
  after: BookmarkNode;
  changedFields: MutableField[];
}

export type NodeChange = AddChange | DeleteChange | UpdateChange;

export interface DiffStats {
  addedCount: number;
  deletedCount: number;
  updatedCount: number;
  baseCount: number;
  deleteRatio: number;
}

export interface TreeDiff {
  changes: NodeChange[];
  added: AddChange[];
  deleted: DeleteChange[];
  updated: UpdateChange[];
  stats: DiffStats;
}

export interface MassDeleteOptions {
  /** Fraction (0..1) of base nodes deleted above which confirmation is required (default 0.2). */
  threshold?: number;
  /** Minimum number of nodes in base before the ratio check triggers (default 5). */
  minBaseCount?: number;
}

function getChangedFields(before: BookmarkNode, after: BookmarkNode): MutableField[] {
  const fields: MutableField[] = [];
  if (before.title !== after.title) fields.push('title');
  if (before.url !== after.url) fields.push('url');
  if (before.parentId !== after.parentId) fields.push('parentId');
  if (before.index !== after.index) fields.push('index');
  return fields;
}

/**
 * Computes a deterministic node-level diff between two BookmarkTrees (`from` -> `to`).
 */
export function diffTrees(from: BookmarkTree, to: BookmarkTree): TreeDiff {
  const allIds = Array.from(
    new Set([...Object.keys(from.nodes), ...Object.keys(to.nodes)])
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const changes: NodeChange[] = [];
  const added: AddChange[] = [];
  const deleted: DeleteChange[] = [];
  const updated: UpdateChange[] = [];

  for (const id of allIds) {
    const before = from.nodes[id];
    const after = to.nodes[id];

    if (!before && after) {
      const change: AddChange = { kind: 'add', id, node: after };
      changes.push(change);
      added.push(change);
    } else if (before && !after) {
      const change: DeleteChange = { kind: 'delete', id, node: before };
      changes.push(change);
      deleted.push(change);
    } else if (before && after) {
      const changedFields = getChangedFields(before, after);
      if (changedFields.length > 0) {
        const change: UpdateChange = {
          kind: 'update',
          id,
          before,
          after,
          changedFields,
        };
        changes.push(change);
        updated.push(change);
      }
    }
  }

  const baseCount = Object.keys(from.nodes).length;
  const deletedCount = deleted.length;
  const deleteRatio = baseCount === 0 ? 0 : deletedCount / baseCount;

  return {
    changes,
    added,
    deleted,
    updated,
    stats: {
      addedCount: added.length,
      deletedCount,
      updatedCount: updated.length,
      baseCount,
      deleteRatio,
    },
  };
}

/**
 * Checks whether a diff deletes more than `threshold` (default 20%) of the base tree.
 */
export function isMassDelete(diff: TreeDiff, options?: MassDeleteOptions): boolean {
  const threshold = options?.threshold ?? 0.2;
  const minBaseCount = options?.minBaseCount ?? 5;
  return diff.stats.baseCount >= minBaseCount && diff.stats.deleteRatio > threshold;
}

/**
 * Formats a concise human-readable diff summary such as "+3 -1 ~2".
 */
export function formatDiffSummary(diff: TreeDiff): string {
  const parts: string[] = [];
  if (diff.stats.addedCount > 0) parts.push(`+${diff.stats.addedCount}`);
  if (diff.stats.deletedCount > 0) parts.push(`-${diff.stats.deletedCount}`);
  if (diff.stats.updatedCount > 0) parts.push(`~${diff.stats.updatedCount}`);
  return parts.length > 0 ? parts.join(' ') : 'no changes';
}
