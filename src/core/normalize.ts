import {
  type BookmarkNode,
  type BookmarkTree,
  ROOT_IDS,
  type RootId,
  SCHEMA_VERSION,
  cloneTree,
  compareSiblingOrder,
  compareStamps,
  getFieldStamp,
  isRootId,
} from './model.js';

export interface UrlNormalizeOptions {
  stripUtmParams?: boolean;
  stripTrailingSlash?: boolean;
  extraTrackingParams?: string[];
}

export interface TreeNormalizeOptions {
  urlOptions?: UrlNormalizeOptions;
  /** Optional fallback parent when repairing orphan/cyclic nodes (defaults to 'other'). */
  fallbackParentId?: RootId;
}

const UNSYNCABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  'place:',
  'about:',
  'chrome:',
  'chrome-extension:',
  'moz-extension:',
  'edge:',
  'opera:',
  'vivaldi:',
  'brave:',
  'javascript:',
  'data:',
  'view-source:',
  'resource:',
  'jar:',
]);

const FIREFOX_ROOT_MAP: Readonly<Record<string, RootId>> = {
  toolbar_____: 'toolbar',
  unfiled_____: 'other',
  menu________: 'menu',
  mobile______: 'mobile',
};

const CHROME_TITLE_ROOT_MAP: Readonly<Record<string, RootId>> = {
  'bookmarks bar': 'toolbar',
  'bookmarks toolbar': 'toolbar',
  'other bookmarks': 'other',
  'other': 'other',
  'bookmarks menu': 'menu',
  'mobile bookmarks': 'mobile',
};

const CHROME_ID_ROOT_MAP: Readonly<Record<string, RootId>> = {
  '1': 'toolbar',
  '2': 'other',
  '3': 'mobile',
};

/**
 * Maps a browser-specific root folder identifier or title to a canonical RootId.
 * Returns `null` if it represents the virtual container root (`0` / `root________`) or is unknown.
 */
export function normalizeRootId(rawId: string, title?: string): RootId | null {
  if (isRootId(rawId)) {
    return rawId;
  }
  const ff = FIREFOX_ROOT_MAP[rawId];
  if (ff) {
    return ff;
  }
  if (rawId === 'root________' || rawId === '0') {
    return null;
  }
  if (title !== undefined) {
    const byTitle = CHROME_TITLE_ROOT_MAP[title.trim().toLowerCase()];
    if (byTitle) {
      return byTitle;
    }
  }
  const byChromeId = CHROME_ID_ROOT_MAP[rawId];
  if (byChromeId) {
    return byChromeId;
  }
  return null;
}

/**
 * Returns true if the URL uses a browser-internal or non-portable scheme that cannot
 * be safely synced across Chrome and Firefox.
 */
export function isUnsyncableUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return UNSYNCABLE_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return true;
  }
}

export function isUnsyncableNode(node: BookmarkNode): boolean {
  if (node.type === 'separator') {
    return true;
  }
  if (node.type === 'bookmark') {
    return node.unsyncable === true || isUnsyncableUrl(node.url ?? '');
  }
  return node.unsyncable === true;
}

/**
 * Opt-in URL normalization: strips `utm_*` (and optional extra tracking params)
 * and/or trailing slashes on HTTP/HTTPS URLs.
 */
export function normalizeUrl(rawUrl: string, options?: UrlNormalizeOptions): string {
  const trimmed = rawUrl.trim();
  if (!options || (!options.stripUtmParams && !options.stripTrailingSlash && !options.extraTrackingParams?.length)) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return trimmed;
  }

  if (options.stripUtmParams || (options.extraTrackingParams && options.extraTrackingParams.length > 0)) {
    const extra = new Set((options.extraTrackingParams ?? []).map((p) => p.toLowerCase()));
    const keysToDelete: string[] = [];
    parsed.searchParams.forEach((_value, key) => {
      const lower = key.toLowerCase();
      if ((options.stripUtmParams && lower.startsWith('utm_')) || extra.has(lower)) {
        keysToDelete.push(key);
      }
    });
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
  }

  if (options.stripTrailingSlash && parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  }

  let result = parsed.toString();
  if (
    options.stripTrailingSlash &&
    parsed.pathname === '/' &&
    !parsed.search &&
    !parsed.hash &&
    result.endsWith('/')
  ) {
    result = result.slice(0, -1);
  }

  return result;
}

/**
 * Breaks any parent cycles and reparents orphaned nodes deterministically.
 * Returns the number of cycles broken.
 */
export function repairParentLinks(
  nodes: Record<string, BookmarkNode>,
  fallbackParentId: RootId = 'other'
): number {
  let cyclesBroken = 0;

  // First pass: reparent nodes whose parent does not exist or is not a folder
  for (const id of Object.keys(nodes).sort()) {
    const node = nodes[id];
    if (!node) continue;
    if (isRootId(node.parentId)) continue;
    const parent = nodes[node.parentId];
    if (!parent || parent.type !== 'folder' || node.parentId === id) {
      node.parentId = fallbackParentId;
    }
  }

  // Second pass: detect and deterministically break any remaining cycles
  for (const id of Object.keys(nodes).sort()) {
    const path: string[] = [];
    const indexInPath = new Map<string, number>();
    let cur: string | undefined = id;

    while (cur !== undefined && !isRootId(cur)) {
      const existingIdx = indexInPath.get(cur);
      if (existingIdx !== undefined) {
        const cycleIds = path.slice(existingIdx);
        let victim = nodes[cycleIds[0]!]!;
        for (let i = 1; i < cycleIds.length; i++) {
          const candidate = nodes[cycleIds[i]!]!;
          const cmp = compareStamps(
            getFieldStamp(candidate, 'parentId'),
            getFieldStamp(victim, 'parentId')
          );
          if (cmp < 0 || (cmp === 0 && candidate.id < victim.id)) {
            victim = candidate;
          }
        }
        victim.parentId = fallbackParentId;
        cyclesBroken++;
        break;
      }

      const node: BookmarkNode | undefined = nodes[cur];
      if (!node) {
        break;
      }
      indexInPath.set(cur, path.length);
      path.push(cur);
      cur = node.parentId;
    }
  }

  return cyclesBroken;
}

/**
 * Normalizes sibling `index` values to contiguous `0..n-1` per parent
 * without modifying `stamps.index`.
 */
export function normalizeSiblingIndices(nodes: Record<string, BookmarkNode>): void {
  const groups = new Map<string, BookmarkNode[]>();

  for (const rootId of ROOT_IDS) {
    groups.set(rootId, []);
  }

  for (const node of Object.values(nodes)) {
    let list = groups.get(node.parentId);
    if (!list) {
      list = [];
      groups.set(node.parentId, list);
    }
    list.push(node);
  }

  for (const list of groups.values()) {
    list.sort(compareSiblingOrder);
    for (let i = 0; i < list.length; i++) {
      list[i]!.index = i;
    }
  }
}

/**
 * Produces a clean, structurally valid, canonically indexed copy of a BookmarkTree.
 */
export function normalizeTree(
  tree: BookmarkTree,
  options?: TreeNormalizeOptions
): BookmarkTree {
  const copy = cloneTree(tree);
  copy.schemaVersion = SCHEMA_VERSION;

  for (const id of Object.keys(copy.nodes).sort()) {
    const node = copy.nodes[id]!;
    if (node.type === 'separator') {
      node.title = '';
      delete node.url;
      node.unsyncable = true;
    } else if (node.type === 'folder') {
      delete node.url;
      node.title = node.title.trim();
      if (!node.unsyncable) {
        delete node.unsyncable;
      }
    } else {
      node.title = node.title.trim();
      const rawUrl = node.url ?? '';
      node.url = options?.urlOptions ? normalizeUrl(rawUrl, options.urlOptions) : rawUrl.trim();
      if (isUnsyncableUrl(node.url)) {
        node.unsyncable = true;
      } else {
        delete node.unsyncable;
      }
    }
    if (!Number.isFinite(node.index) || node.index < 0) {
      node.index = 0;
    } else {
      node.index = Math.floor(node.index);
    }
  }

  repairParentLinks(copy.nodes, options?.fallbackParentId ?? 'other');
  normalizeSiblingIndices(copy.nodes);

  return copy;
}
