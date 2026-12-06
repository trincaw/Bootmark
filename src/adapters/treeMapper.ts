import {
  type BookmarkNode,
  type BookmarkTree,
  type FieldStamps,
  type LwwStamp,
  type NodeType,
  type RootId,
  SCHEMA_VERSION,
  type UrlNormalizeOptions,
  getFieldStamp,
  getMatchKey,
  isRootId,
  isUnsyncableUrl,
  normalizeTree,
  normalizeUrl,
} from '../core/index.js';
import type { BrowserBookmarkNode } from './browserBookmarks.js';
import { IdMap } from './idMap.js';
import { type RootMapping, buildRootMapping } from './roots.js';

export interface ReadTreeOptions {
  idMap: IdMap;
  deviceId: string;
  now?: number;
  /** Last synced base tree, used to preserve unchanged field stamps and detect local changes. */
  baseTree?: BookmarkTree | null;
  /** Reference tree (e.g. remote on first sync) used for path-based matching when idMap has no entry. */
  matchTree?: BookmarkTree | null;
  urlOptions?: UrlNormalizeOptions;
  idGenerator?: () => string;
}

export interface ReadTreeResult {
  tree: BookmarkTree;
  idMap: IdMap;
  rootMapping: RootMapping;
  presentBrowserIds: Set<string>;
}

function defaultIdGenerator(): string {
  return crypto.randomUUID();
}

function inferBrowserNodeType(node: BrowserBookmarkNode): NodeType {
  if (node.type === 'separator') return 'separator';
  if (node.type === 'bookmark') return 'bookmark';
  if (node.type === 'folder') return 'folder';
  return node.url !== undefined ? 'bookmark' : 'folder';
}

function buildMatchPool(tree: BookmarkTree | null | undefined): Map<string, string[]> {
  const pool = new Map<string, string[]>();
  if (!tree) return pool;
  for (const id of Object.keys(tree.nodes).sort()) {
    const node = tree.nodes[id]!;
    const key = getMatchKey(tree, node);
    if (!key) continue;
    const list = pool.get(key);
    if (list) {
      list.push(id);
    } else {
      pool.set(key, [id]);
    }
  }
  return pool;
}

function computeStamps(
  node: Omit<BookmarkNode, 'updatedAt' | 'updatedBy' | 'stamps'>,
  baseNode: BookmarkNode | undefined,
  now: number,
  deviceId: string
): { updatedAt: number; updatedBy: string; stamps: FieldStamps } {
  const fresh: LwwStamp = { ts: now, deviceId };
  if (!baseNode) {
    const createdTs = node.dateAdded || now;
    const createdStamp: LwwStamp = { ts: createdTs, deviceId };
    const stamps: FieldStamps = {
      title: { ...createdStamp },
      parentId: { ...createdStamp },
      index: { ...createdStamp },
    };
    if (node.type === 'bookmark') {
      stamps.url = { ...createdStamp };
    }
    return { updatedAt: createdTs, updatedBy: deviceId, stamps };
  }

  const titleStamp =
    node.title === baseNode.title ? { ...getFieldStamp(baseNode, 'title') } : { ...fresh };
  const parentStamp =
    node.parentId === baseNode.parentId
      ? { ...getFieldStamp(baseNode, 'parentId') }
      : { ...fresh };
  const indexStamp =
    node.index === baseNode.index ? { ...getFieldStamp(baseNode, 'index') } : { ...fresh };

  const stamps: FieldStamps = {
    title: titleStamp,
    parentId: parentStamp,
    index: indexStamp,
  };

  let best = titleStamp;
  if (parentStamp.ts > best.ts || (parentStamp.ts === best.ts && parentStamp.deviceId > best.deviceId)) {
    best = parentStamp;
  }
  if (indexStamp.ts > best.ts || (indexStamp.ts === best.ts && indexStamp.deviceId > best.deviceId)) {
    best = indexStamp;
  }

  if (node.type === 'bookmark') {
    const urlStamp =
      node.url === baseNode.url ? { ...getFieldStamp(baseNode, 'url') } : { ...fresh };
    stamps.url = urlStamp;
    if (urlStamp.ts > best.ts || (urlStamp.ts === best.ts && urlStamp.deviceId > best.deviceId)) {
      best = urlStamp;
    }
  }

  return {
    updatedAt: best.ts,
    updatedBy: best.deviceId,
    stamps,
  };
}

/**
 * Converts a browser bookmark tree (`bookmarks.getTree()`) into a canonical `BookmarkTree`,
 * reconciling `browserId <-> syncId` mappings (and matching by `(path, type, title, url)` on new devices).
 */
export function readCanonicalTree(
  treeRoots: BrowserBookmarkNode[],
  options: ReadTreeOptions
): ReadTreeResult {
  const now = options.now ?? Date.now();
  const idGen = options.idGenerator ?? defaultIdGenerator;
  const rootMapping = buildRootMapping(treeRoots);
  const nextIdMap = options.idMap.clone();
  const presentBrowserIds = new Set<string>();

  const matchSource = options.matchTree ?? options.baseTree ?? null;
  const matchPool = buildMatchPool(matchSource);
  const usedSyncIds = new Set<string>();

  const nodes: Record<string, BookmarkNode> = {};

  const walk = (
    browserNode: BrowserBookmarkNode,
    canonicalParentId: string,
    pathSegments: string[],
    siblingIndex: number,
    isDirectChildOfBrowserRoot: boolean
  ): void => {
    presentBrowserIds.add(browserNode.id);

    const type = inferBrowserNodeType(browserNode);
    const title = type === 'separator' ? '' : browserNode.title.trim();
    const rawUrl = browserNode.url ?? '';
    const url =
      type === 'bookmark'
        ? options.urlOptions
          ? normalizeUrl(rawUrl, options.urlOptions)
          : rawUrl.trim()
        : undefined;

    // Resolve syncId: existing idMap first, then path-based match, then new UUID
    let syncId = nextIdMap.getSyncId(browserNode.id);
    if (syncId && usedSyncIds.has(syncId)) {
      syncId = undefined;
    }

    // Preserve virtual root (e.g. Firefox 'menu' placed under Chrome 'other' fallback)
    let effectiveParentId = canonicalParentId;
    if (syncId && isDirectChildOfBrowserRoot) {
      const virtualRoot = nextIdMap.getVirtualRoot(syncId);
      if (
        virtualRoot &&
        !rootMapping.canonicalToBrowser[virtualRoot] &&
        canonicalParentId ===
          rootMapping.browserToCanonical.get(rootMapping.fallbackBrowserRootId ?? '')
      ) {
        effectiveParentId = virtualRoot;
      }
    }

    if (!syncId) {
      const effectivePath =
        effectiveParentId !== canonicalParentId && isRootId(effectiveParentId)
          ? [effectiveParentId, ...pathSegments.slice(1)]
          : pathSegments;
      const matchKey = JSON.stringify([effectivePath, type, title, url ?? '']);
      const candidates = matchPool.get(matchKey);
      if (candidates) {
        while (candidates.length > 0) {
          const candidateId = candidates.shift()!;
          if (!usedSyncIds.has(candidateId) && !nextIdMap.getBrowserId(candidateId)) {
            syncId = candidateId;
            break;
          }
        }
      }
    }

    if (!syncId) {
      syncId = idGen();
    }

    usedSyncIds.add(syncId);
    nextIdMap.set(browserNode.id, syncId);
    if (isRootId(effectiveParentId) && !rootMapping.canonicalToBrowser[effectiveParentId]) {
      nextIdMap.setVirtualRoot(syncId, effectiveParentId);
    } else {
      nextIdMap.setVirtualRoot(syncId, undefined);
    }

    const baseNode = options.baseTree?.nodes[syncId];
    const dateAdded = browserNode.dateAdded ?? baseNode?.dateAdded ?? now;
    const isVirtualRootChild =
      isDirectChildOfBrowserRoot && effectiveParentId !== canonicalParentId;
    const partial = {
      id: syncId,
      type,
      parentId: effectiveParentId,
      index: isVirtualRootChild ? siblingIndex : (browserNode.index ?? siblingIndex),
      title,
      url,
      dateAdded,
      unsyncable:
        type === 'separator' || (type === 'bookmark' && isUnsyncableUrl(url ?? ''))
          ? true
          : undefined,
    };

    const stamped = computeStamps(partial, baseNode, now, options.deviceId);
    const fullNode: BookmarkNode = {
      ...partial,
      ...stamped,
    };
    if (fullNode.url === undefined) {
      delete fullNode.url;
    }
    if (fullNode.unsyncable === undefined) {
      delete fullNode.unsyncable;
    }
    nodes[syncId] = fullNode;

    if (type === 'folder' && browserNode.children) {
      const childPath = [...pathSegments, title];
      for (let i = 0; i < browserNode.children.length; i++) {
        walk(browserNode.children[i]!, syncId, childPath, i, false);
      }
    }
  };

  const top = treeRoots[0];
  const rootNodes = top?.children && top.children.length > 0 ? top.children : treeRoots;

  // Track sibling index per canonical parentId so virtual-root items (e.g. 'menu' stored in Chrome 'other')
  // keep contiguous 0..k-1 indices independent of the fallback root's own children.
  const rootSiblingCounts = new Map<string, number>();

  for (const rootNode of rootNodes) {
    const canonicalRoot: RootId | undefined = rootMapping.browserToCanonical.get(rootNode.id);
    if (!canonicalRoot || !rootNode.children) continue;
    presentBrowserIds.add(rootNode.id);
    for (let i = 0; i < rootNode.children.length; i++) {
      const child = rootNode.children[i]!;
      const existingSyncId = nextIdMap.getSyncId(child.id);
      const virtualRoot = existingSyncId ? nextIdMap.getVirtualRoot(existingSyncId) : undefined;
      const effectiveRoot =
        virtualRoot &&
        !rootMapping.canonicalToBrowser[virtualRoot] &&
        canonicalRoot ===
          rootMapping.browserToCanonical.get(rootMapping.fallbackBrowserRootId ?? '')
          ? virtualRoot
          : canonicalRoot;
      const idx = rootSiblingCounts.get(effectiveRoot) ?? 0;
      rootSiblingCounts.set(effectiveRoot, idx + 1);
      walk(child, canonicalRoot, [canonicalRoot], idx, true);
    }
  }

  nextIdMap.pruneMissingBrowserIds(presentBrowserIds);

  return {
    tree: normalizeTree({
      schemaVersion: SCHEMA_VERSION,
      nodes,
    }),
    idMap: nextIdMap,
    rootMapping,
    presentBrowserIds,
  };
}
