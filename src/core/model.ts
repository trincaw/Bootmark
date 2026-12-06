export const SCHEMA_VERSION = 1;

export const ROOT_IDS = ['toolbar', 'other', 'menu', 'mobile'] as const;
export type RootId = (typeof ROOT_IDS)[number];

export type NodeType = 'bookmark' | 'folder' | 'separator';

export interface LwwStamp {
  ts: number;
  deviceId: string;
}

export interface FieldStamps {
  title?: LwwStamp;
  url?: LwwStamp;
  parentId?: LwwStamp;
  index?: LwwStamp;
}

export interface BookmarkNode {
  id: string;
  type: NodeType;
  parentId: string;
  index: number;
  title: string;
  url?: string;
  dateAdded: number;
  updatedAt: number;
  updatedBy: string;
  stamps?: FieldStamps;
  unsyncable?: boolean;
}

export interface BookmarkTree {
  schemaVersion: number;
  nodes: Record<string, BookmarkNode>;
}

const ROOT_SET: ReadonlySet<string> = new Set(ROOT_IDS);

export function isRootId(id: string): id is RootId {
  return ROOT_SET.has(id);
}

export function createEmptyTree(): BookmarkTree {
  return {
    schemaVersion: SCHEMA_VERSION,
    nodes: {},
  };
}

export function cloneStamp(stamp: LwwStamp): LwwStamp {
  return { ts: stamp.ts, deviceId: stamp.deviceId };
}

export function cloneNode(node: BookmarkNode): BookmarkNode {
  const copy: BookmarkNode = {
    id: node.id,
    type: node.type,
    parentId: node.parentId,
    index: node.index,
    title: node.title,
    dateAdded: node.dateAdded,
    updatedAt: node.updatedAt,
    updatedBy: node.updatedBy,
  };
  if (node.url !== undefined) {
    copy.url = node.url;
  }
  if (node.unsyncable !== undefined) {
    copy.unsyncable = node.unsyncable;
  }
  if (node.stamps !== undefined) {
    const stamps: FieldStamps = {};
    if (node.stamps.title) stamps.title = cloneStamp(node.stamps.title);
    if (node.stamps.url) stamps.url = cloneStamp(node.stamps.url);
    if (node.stamps.parentId) stamps.parentId = cloneStamp(node.stamps.parentId);
    if (node.stamps.index) stamps.index = cloneStamp(node.stamps.index);
    if (Object.keys(stamps).length > 0) {
      copy.stamps = stamps;
    }
  }
  return copy;
}

export function cloneTree(tree: BookmarkTree): BookmarkTree {
  const nodes: Record<string, BookmarkNode> = {};
  for (const id of Object.keys(tree.nodes).sort()) {
    const node = tree.nodes[id];
    if (node) {
      nodes[id] = cloneNode(node);
    }
  }
  return {
    schemaVersion: tree.schemaVersion,
    nodes,
  };
}

/**
 * Deterministic comparison of two LWW stamps.
 * Returns >0 if `a` is newer than `b`, <0 if `a` is older than `b`, 0 if identical.
 */
export function compareStamps(a: LwwStamp, b: LwwStamp): number {
  if (a.ts !== b.ts) {
    return a.ts - b.ts;
  }
  if (a.deviceId === b.deviceId) {
    return 0;
  }
  return a.deviceId < b.deviceId ? -1 : 1;
}

export function getFieldStamp(node: BookmarkNode, field: keyof FieldStamps): LwwStamp {
  const stamp = node.stamps?.[field];
  if (stamp) {
    return stamp;
  }
  return { ts: node.updatedAt, deviceId: node.updatedBy };
}

export function maxStamp(a: LwwStamp, b: LwwStamp): LwwStamp {
  return compareStamps(a, b) >= 0 ? cloneStamp(a) : cloneStamp(b);
}

/**
 * Deterministic comparator for sibling nodes under the same parent.
 */
export function compareSiblingOrder(a: BookmarkNode, b: BookmarkNode): number {
  if (a.index !== b.index) {
    return a.index - b.index;
  }
  const stampCmp = compareStamps(getFieldStamp(a, 'index'), getFieldStamp(b, 'index'));
  if (stampCmp !== 0) {
    return stampCmp;
  }
  if (a.dateAdded !== b.dateAdded) {
    return a.dateAdded - b.dateAdded;
  }
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
}

/**
 * Returns direct children of `parentId` sorted deterministically.
 */
export function getChildren(tree: BookmarkTree, parentId: string): BookmarkNode[] {
  const children: BookmarkNode[] = [];
  for (const node of Object.values(tree.nodes)) {
    if (node.parentId === parentId) {
      children.push(node);
    }
  }
  children.sort(compareSiblingOrder);
  return children;
}

/**
 * Computes the ancestor path segments from a canonical root down to the node's parent folder.
 * Returns `null` if the node is orphaned or in a cycle.
 */
export function getPathSegments(tree: BookmarkTree, nodeId: string): string[] | null {
  const node = tree.nodes[nodeId];
  if (!node) {
    return null;
  }
  const segments: string[] = [];
  const visited = new Set<string>([nodeId]);
  let currentParentId = node.parentId;

  while (!isRootId(currentParentId)) {
    if (visited.has(currentParentId)) {
      return null;
    }
    visited.add(currentParentId);
    const parent = tree.nodes[currentParentId];
    if (!parent || parent.type !== 'folder') {
      return null;
    }
    segments.push(parent.title);
    currentParentId = parent.parentId;
  }

  segments.push(currentParentId);
  segments.reverse();
  return segments;
}

/**
 * Builds a deterministic matching key `(folderPath, type, title, url)` used on new devices
 * without an existing browserId <-> syncId map.
 */
export function getMatchKey(tree: BookmarkTree, node: BookmarkNode): string | null {
  const path = getPathSegments(tree, node.id);
  if (!path) {
    return null;
  }
  return JSON.stringify([path, node.type, node.title, node.url ?? '']);
}

/**
 * Checks whether two nodes have identical user-visible content (ignoring stamps/timestamps).
 */
export function nodesContentEqual(a: BookmarkNode, b: BookmarkNode): boolean {
  return (
    a.id === b.id &&
    a.type === b.type &&
    a.parentId === b.parentId &&
    a.index === b.index &&
    a.title === b.title &&
    a.url === b.url &&
    (a.unsyncable ?? false) === (b.unsyncable ?? false)
  );
}

/**
 * Validates structural and field invariants of a BookmarkTree.
 * Returns an empty array if valid, or a list of human-readable violation messages.
 */
export function validateTree(tree: BookmarkTree): string[] {
  const errors: string[] = [];

  if (tree.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion: ${String(tree.schemaVersion)}`);
  }

  const childrenByParent = new Map<string, BookmarkNode[]>();

  for (const [key, node] of Object.entries(tree.nodes)) {
    if (key !== node.id) {
      errors.push(`Node key "${key}" does not match node.id "${node.id}"`);
    }
    if (!node.id || isRootId(node.id)) {
      errors.push(`Invalid node id: "${node.id}"`);
    }
    if (node.type === 'bookmark') {
      if (typeof node.url !== 'string' || node.url.length === 0) {
        errors.push(`Bookmark "${node.id}" is missing a non-empty url`);
      }
    } else if (node.url !== undefined) {
      errors.push(`Non-bookmark "${node.id}" (${node.type}) must not have a url`);
    }
    if (!Number.isInteger(node.index) || node.index < 0) {
      errors.push(`Node "${node.id}" has invalid index: ${String(node.index)}`);
    }

    if (!isRootId(node.parentId)) {
      const parent = tree.nodes[node.parentId];
      if (!parent) {
        errors.push(`Node "${node.id}" references missing parent "${node.parentId}"`);
      } else if (parent.type !== 'folder') {
        errors.push(`Node "${node.id}" parent "${node.parentId}" is not a folder`);
      }
    }

    const list = childrenByParent.get(node.parentId);
    if (list) {
      list.push(node);
    } else {
      childrenByParent.set(node.parentId, [node]);
    }
  }

  // Verify no cycles and every node reaches a canonical root
  for (const id of Object.keys(tree.nodes)) {
    const visited = new Set<string>([id]);
    let cur = tree.nodes[id]?.parentId;
    while (cur !== undefined && !isRootId(cur)) {
      if (visited.has(cur)) {
        errors.push(`Cycle detected involving node "${id}"`);
        break;
      }
      visited.add(cur);
      cur = tree.nodes[cur]?.parentId;
    }
  }

  // Verify contiguous 0..n-1 indices per parent
  for (const [parentId, children] of childrenByParent.entries()) {
    const indices = children.map((c) => c.index).sort((a, b) => a - b);
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] !== i) {
        errors.push(
          `Parent "${parentId}" has non-contiguous child indices: [${indices.join(', ')}]`
        );
        break;
      }
    }
  }

  return errors;
}
