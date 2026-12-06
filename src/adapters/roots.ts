import { ROOT_IDS, type RootId, normalizeRootId } from '../core/index.js';
import type { BrowserBookmarkNode } from './browserBookmarks.js';

export interface RootMapping {
  browserToCanonical: Map<string, RootId>;
  canonicalToBrowser: Partial<Record<RootId, string>>;
  /** Fallback browser root ID (typically 'other' or 'toolbar') when a canonical root does not exist on this browser (e.g. 'menu' on Chrome). */
  fallbackBrowserRootId: string | null;
}

/**
 * Inspects the browser root tree returned by `bookmarks.getTree()` and builds
 * bidirectional mappings between browser root IDs and canonical `RootId`s.
 */
export function buildRootMapping(treeRoots: BrowserBookmarkNode[]): RootMapping {
  const browserToCanonical = new Map<string, RootId>();
  const canonicalToBrowser: Partial<Record<RootId, string>> = {};

  const top = treeRoots[0];
  const candidates = top?.children && top.children.length > 0 ? top.children : treeRoots;

  for (const node of candidates) {
    const canonical = normalizeRootId(node.id, node.title);
    if (canonical && !canonicalToBrowser[canonical]) {
      canonicalToBrowser[canonical] = node.id;
      browserToCanonical.set(node.id, canonical);
    }
  }

  const fallbackBrowserRootId =
    canonicalToBrowser.other ??
    canonicalToBrowser.toolbar ??
    canonicalToBrowser.menu ??
    canonicalToBrowser.mobile ??
    null;

  return {
    browserToCanonical,
    canonicalToBrowser,
    fallbackBrowserRootId,
  };
}

/**
 * Resolves the browser root ID for a canonical `RootId`, falling back to
 * `fallbackBrowserRootId` if the browser does not have that root natively
 * (e.g., `menu` on Chrome).
 */
export function resolveBrowserRootId(
  canonicalRoot: RootId,
  mapping: RootMapping
): string | null {
  return mapping.canonicalToBrowser[canonicalRoot] ?? mapping.fallbackBrowserRootId;
}

export function listAvailableCanonicalRoots(mapping: RootMapping): RootId[] {
  return ROOT_IDS.filter((r) => mapping.canonicalToBrowser[r] !== undefined);
}
