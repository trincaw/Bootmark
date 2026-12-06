import {
  type BookmarkNode,
  type BookmarkTree,
  ROOT_IDS,
  type RootId,
  isRootId,
  isUnsyncableUrl,
} from '../core/index.js';
import type { BookmarksApi, BrowserBookmarkNode, BrowserKind } from './browserBookmarks.js';
import { IdMap } from './idMap.js';
import { type RootMapping, buildRootMapping, resolveBrowserRootId } from './roots.js';

export interface SkippedNodeInfo {
  syncId: string;
  title: string;
  url?: string;
  type: BookmarkNode['type'];
  reason: string;
}

export interface ApplyOpsResult {
  idMap: IdMap;
  appliedOpsCount: number;
  skipped: SkippedNodeInfo[];
  loadedBookmarkUrls: string[];
}

export interface ApplyOpsOptions {
  idMap: IdMap;
}

const CHROME_BLOCKED_PROTOCOLS = new Set(['place:', 'moz-extension:', 'about:']);
const FIREFOX_BLOCKED_PROTOCOLS = new Set(['chrome:', 'chrome-extension:', 'edge:', 'brave:']);

export function getUnsyncableReasonForBrowser(
  node: BookmarkNode,
  browserKind: BrowserKind
): string | null {
  if (node.type === 'separator') {
    return browserKind === 'chrome' ? 'Separators are not supported in Chrome' : null;
  }
  if (node.type !== 'bookmark') {
    return null;
  }
  const url = (node.url ?? '').trim();
  if (!url) {
    return 'Empty bookmark URL';
  }
  try {
    const proto = new URL(url).protocol.toLowerCase();
    if (proto === 'javascript:' || proto === 'data:') {
      return `Protocol "${proto}" is blocked by browser bookmark APIs`;
    }
    if (browserKind === 'chrome' && CHROME_BLOCKED_PROTOCOLS.has(proto)) {
      return `Firefox-only protocol "${proto}" skipped on Chrome`;
    }
    if (browserKind === 'firefox' && FIREFOX_BLOCKED_PROTOCOLS.has(proto)) {
      return `Chromium-only protocol "${proto}" skipped on Firefox`;
    }
    if (isUnsyncableUrl(url) && browserKind === 'chrome' && proto !== 'chrome:') {
      return `Unsyncable protocol "${proto}" skipped on Chrome`;
    }
  } catch {
    return 'Invalid bookmark URL';
  }
  return null;
}

interface IndexedBrowserNode {
  node: BrowserBookmarkNode;
  parentId: string;
  index: number;
}

function indexBrowserTree(treeRoots: BrowserBookmarkNode[]): Map<string, IndexedBrowserNode> {
  const map = new Map<string, IndexedBrowserNode>();
  const visit = (node: BrowserBookmarkNode, parentId: string, index: number): void => {
    map.set(node.id, { node, parentId, index });
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) {
        visit(node.children[i]!, node.id, i);
      }
    }
  };
  for (const root of treeRoots) {
    visit(root, '', 0);
  }
  return map;
}

/**
 * Returns nodes in topological order (parents before children).
 */
function topologicalSortNodes(tree: BookmarkTree): BookmarkNode[] {
  const result: BookmarkNode[] = [];
  const childrenMap = new Map<string, BookmarkNode[]>();

  for (const rootId of ROOT_IDS) {
    childrenMap.set(rootId, []);
  }
  for (const node of Object.values(tree.nodes)) {
    let list = childrenMap.get(node.parentId);
    if (!list) {
      list = [];
      childrenMap.set(node.parentId, list);
    }
    list.push(node);
  }
  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.index - b.index || (a.id < b.id ? -1 : 1));
  }

  const queue: BookmarkNode[] = [];
  for (const rootId of ROOT_IDS) {
    const children = childrenMap.get(rootId);
    if (children) queue.push(...children);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    result.push(current);
    if (current.type === 'folder') {
      const children = childrenMap.get(current.id);
      if (children) queue.push(...children);
    }
  }

  return result;
}

function resolveTargetBrowserParent(
  node: BookmarkNode,
  mapping: RootMapping,
  idMap: IdMap
): string | null {
  if (isRootId(node.parentId)) {
    return resolveBrowserRootId(node.parentId, mapping);
  }
  return idMap.getBrowserId(node.parentId) ?? null;
}

/**
 * Applies `targetTree` to the browser bookmarks API:
 * 1. Creates folders before children, updating `idMap`.
 * 2. Creates/updates bookmarks & separators (skipping browser-incompatible nodes).
 * 3. Removes deleted browser nodes.
 * 4. Reconciles parent assignments and sibling indices `0..n-1`.
 */
export async function applyTreeOps(
  api: BookmarksApi,
  targetTree: BookmarkTree,
  options: ApplyOpsOptions
): Promise<ApplyOpsResult> {
  const idMap = options.idMap.clone();
  const initialRoots = await api.getTree();
  const rootMapping = buildRootMapping(initialRoots);
  let browserIndex = indexBrowserTree(initialRoots);

  const rootBrowserIds = new Set<string>();
  for (const root of initialRoots) {
    rootBrowserIds.add(root.id);
    for (const child of root.children ?? []) {
      if (rootMapping.browserToCanonical.has(child.id)) {
        rootBrowserIds.add(child.id);
      }
    }
  }

  const skipped: SkippedNodeInfo[] = [];
  const skippedIds = new Set<string>();
  const loadedBookmarkUrlSet = new Set<string>();
  let appliedOpsCount = 0;

  const orderedNodes = topologicalSortNodes(targetTree);

  // Pass 1: Create/update folders and bookmarks/separators top-down
  for (const node of orderedNodes) {
    if (!isRootId(node.parentId) && skippedIds.has(node.parentId)) {
      skippedIds.add(node.id);
      skipped.push({
        syncId: node.id,
        title: node.title,
        url: node.url,
        type: node.type,
        reason: 'Parent folder was skipped',
      });
      continue;
    }

    const reason = getUnsyncableReasonForBrowser(node, api.browserKind);
    if (reason) {
      skippedIds.add(node.id);
      skipped.push({
        syncId: node.id,
        title: node.title,
        url: node.url,
        type: node.type,
        reason,
      });
      continue;
    }

    const targetParentBrowserId = resolveTargetBrowserParent(node, rootMapping, idMap);
    if (!targetParentBrowserId) {
      skippedIds.add(node.id);
      skipped.push({
        syncId: node.id,
        title: node.title,
        url: node.url,
        type: node.type,
        reason: `Target parent "${node.parentId}" unavailable on ${api.browserKind}`,
      });
      continue;
    }

    if (isRootId(node.parentId) && !rootMapping.canonicalToBrowser[node.parentId]) {
      idMap.setVirtualRoot(node.id, node.parentId);
    } else {
      idMap.setVirtualRoot(node.id, undefined);
    }

    const existingBrowserId = idMap.getBrowserId(node.id);
    const existing = existingBrowserId ? browserIndex.get(existingBrowserId) : undefined;

    if (!existing) {
      try {
        const created = await api.create({
          parentId: targetParentBrowserId,
          title: node.type === 'separator' ? undefined : node.title,
          url: node.type === 'bookmark' ? node.url : undefined,
          type: node.type,
        });
        idMap.set(created.id, node.id);
        browserIndex.set(created.id, {
          node: created,
          parentId: targetParentBrowserId,
          index: created.index ?? 0,
        });
        if (node.type === 'bookmark' && node.url) {
          loadedBookmarkUrlSet.add(node.url);
        }
        appliedOpsCount++;
      } catch (err) {
        skippedIds.add(node.id);
        skipped.push({
          syncId: node.id,
          title: node.title,
          url: node.url,
          type: node.type,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    // Update title / url if changed
    if (node.type !== 'separator') {
      const titleChanged = existing.node.title !== node.title;
      const urlChanged = node.type === 'bookmark' && existing.node.url !== node.url;
      if (titleChanged || urlChanged) {
        try {
          const updated = await api.update(existing.node.id, {
            ...(titleChanged ? { title: node.title } : {}),
            ...(urlChanged ? { url: node.url } : {}),
          });
          existing.node = updated;
          if (urlChanged && node.url) {
            loadedBookmarkUrlSet.add(node.url);
          }
          appliedOpsCount++;
        } catch (err) {
          skippedIds.add(node.id);
          skipped.push({
            syncId: node.id,
            title: node.title,
            url: node.url,
            type: node.type,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  // Pass 2: Delete browser nodes that are not in targetTree (excluding roots and skipped local nodes)
  const activeBrowserIds = new Set<string>();
  for (const node of orderedNodes) {
    if (skippedIds.has(node.id)) continue;
    const bId = idMap.getBrowserId(node.id);
    if (bId) activeBrowserIds.add(bId);
  }

  const toDelete: Array<{ id: string; isFolder: boolean }> = [];
  for (const [bId, entry] of browserIndex.entries()) {
    if (rootBrowserIds.has(bId)) continue;
    if (activeBrowserIds.has(bId)) continue;
    const syncId = idMap.getSyncId(bId);
    // Keep skipped nodes that still exist in targetTree on their originating browser
    if (syncId && skippedIds.has(syncId) && targetTree.nodes[syncId]) {
      continue;
    }
    toDelete.push({
      id: bId,
      isFolder: entry.node.type === 'folder' || (entry.node.url === undefined && entry.node.type !== 'separator'),
    });
  }

  // Delete non-folders first, then folders (removeTree), ignoring already-removed descendants
  toDelete.sort((a, b) => Number(a.isFolder) - Number(b.isFolder));
  const deletedIds = new Set<string>();
  for (const item of toDelete) {
    if (deletedIds.has(item.id)) continue;
    try {
      if (item.isFolder) {
        await api.removeTree(item.id);
      } else {
        await api.remove(item.id);
      }
      deletedIds.add(item.id);
      idMap.deleteByBrowserId(item.id);
      appliedOpsCount++;
    } catch {
      // Descendant may already have been deleted with its parent folder
    }
  }

  // Pass 3: Reconcile parentId moves first
  browserIndex = indexBrowserTree(await api.getTree());
  for (const node of orderedNodes) {
    if (skippedIds.has(node.id)) continue;
    const bId = idMap.getBrowserId(node.id);
    const targetParentBrowserId = resolveTargetBrowserParent(node, rootMapping, idMap);
    if (!bId || !targetParentBrowserId) continue;
    const current = browserIndex.get(bId);
    if (current && current.parentId !== targetParentBrowserId) {
      await api.move(bId, { parentId: targetParentBrowserId });
      appliedOpsCount++;
    }
  }

  // Pass 4: Reconcile sibling indices 0..n-1 per browser parent (always moving backward so indices never shift forward)
  const latestRoots = await api.getTree();
  browserIndex = indexBrowserTree(latestRoots);

  const desiredByBrowserParent = new Map<string, string[]>();
  for (const node of orderedNodes) {
    if (skippedIds.has(node.id)) continue;
    const bId = idMap.getBrowserId(node.id);
    const targetParentBrowserId = resolveTargetBrowserParent(node, rootMapping, idMap);
    if (!bId || !targetParentBrowserId) continue;
    const list = desiredByBrowserParent.get(targetParentBrowserId);
    if (list) {
      list.push(bId);
    } else {
      desiredByBrowserParent.set(targetParentBrowserId, [bId]);
    }
  }

  for (const [browserParentId, desiredOrder] of desiredByBrowserParent.entries()) {
    const parentEntry = browserIndex.get(browserParentId);
    if (!parentEntry?.node.children) continue;
    const currentOrder = parentEntry.node.children.map((c) => c.id);

    for (let targetIdx = 0; targetIdx < desiredOrder.length; targetIdx++) {
      const bId = desiredOrder[targetIdx]!;
      const curIdx = currentOrder.indexOf(bId);
      if (curIdx === -1 || curIdx === targetIdx) continue;
      await api.move(bId, { parentId: browserParentId, index: targetIdx });
      currentOrder.splice(curIdx, 1);
      currentOrder.splice(targetIdx, 0, bId);
      appliedOpsCount++;
    }
  }

  idMap.pruneMissingBrowserIds(new Set(indexBrowserTree(await api.getTree()).keys()));

  return {
    idMap,
    appliedOpsCount,
    skipped,
    loadedBookmarkUrls: [...loadedBookmarkUrlSet],
  };
}
