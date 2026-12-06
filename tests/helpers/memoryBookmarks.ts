import type {
  BookmarksApi,
  BrowserBookmarkNode,
  BrowserKind,
  CreateBookmarkDetails,
  MoveBookmarkDestination,
  UpdateBookmarkChanges,
} from '../../src/adapters/index.js';

function cloneBrowserNode(node: BrowserBookmarkNode): BrowserBookmarkNode {
  return {
    ...node,
    ...(node.children ? { children: node.children.map(cloneBrowserNode) } : {}),
  };
}

/**
 * Spec-accurate in-memory simulation of Chrome / Firefox `bookmarks` API
 * for deterministic adapter & sync-loop roundtrip tests.
 */
export class InMemoryBookmarksApi implements BookmarksApi {
  readonly browserKind: BrowserKind;
  private root: BrowserBookmarkNode;
  private nextId = 100;

  constructor(browserKind: BrowserKind, initialRoot?: BrowserBookmarkNode) {
    this.browserKind = browserKind;
    if (initialRoot) {
      this.root = cloneBrowserNode(initialRoot);
    } else if (browserKind === 'firefox') {
      this.root = {
        id: 'root________',
        title: '',
        type: 'folder',
        children: [
          { id: 'menu________', parentId: 'root________', index: 0, title: 'Bookmarks Menu', type: 'folder', children: [] },
          { id: 'toolbar_____', parentId: 'root________', index: 1, title: 'Bookmarks Toolbar', type: 'folder', children: [] },
          { id: 'unfiled_____', parentId: 'root________', index: 2, title: 'Other Bookmarks', type: 'folder', children: [] },
          { id: 'mobile______', parentId: 'root________', index: 3, title: 'Mobile Bookmarks', type: 'folder', children: [] },
        ],
      };
    } else {
      this.root = {
        id: '0',
        title: '',
        children: [
          { id: '1', parentId: '0', index: 0, title: 'Bookmarks bar', children: [] },
          { id: '2', parentId: '0', index: 1, title: 'Other bookmarks', children: [] },
          { id: '3', parentId: '0', index: 2, title: 'Mobile bookmarks', children: [] },
        ],
      };
    }
  }

  private findWithParent(
    id: string,
    node: BrowserBookmarkNode = this.root,
    parent: BrowserBookmarkNode | null = null
  ): { node: BrowserBookmarkNode; parent: BrowserBookmarkNode | null } | null {
    if (node.id === id) {
      return { node, parent };
    }
    for (const child of node.children ?? []) {
      const hit = this.findWithParent(id, child, node);
      if (hit) return hit;
    }
    return null;
  }

  private reindexChildren(parent: BrowserBookmarkNode): void {
    if (!parent.children) return;
    for (let i = 0; i < parent.children.length; i++) {
      parent.children[i]!.index = i;
      parent.children[i]!.parentId = parent.id;
    }
  }

  async getTree(): Promise<BrowserBookmarkNode[]> {
    return [cloneBrowserNode(this.root)];
  }

  async create(details: CreateBookmarkDetails): Promise<BrowserBookmarkNode> {
    if (this.browserKind === 'chrome' && details.type === 'separator') {
      throw new Error('Separators are not supported in Chrome');
    }
    if (details.url && (details.url.startsWith('javascript:') || details.url.startsWith('data:'))) {
      throw new Error(`Disallowed URL scheme: ${details.url}`);
    }
    const parentId = details.parentId ?? (this.browserKind === 'firefox' ? 'unfiled_____' : '2');
    const found = this.findWithParent(parentId);
    if (!found || !found.node.children) {
      throw new Error(`Parent folder "${parentId}" not found`);
    }
    const id = `${this.browserKind}-${++this.nextId}`;
    const parent = found.node;
    const idx =
      details.index !== undefined
        ? Math.max(0, Math.min(details.index, parent.children!.length))
        : parent.children!.length;

    const isFolder = details.type === 'folder' || (details.url === undefined && details.type !== 'separator');
    const created: BrowserBookmarkNode = {
      id,
      parentId,
      index: idx,
      title: details.title ?? '',
      dateAdded: Date.now(),
      ...(this.browserKind === 'firefox'
        ? { type: details.type ?? (details.url !== undefined ? 'bookmark' : 'folder') }
        : {}),
      ...(details.url !== undefined ? { url: details.url } : {}),
      ...(isFolder ? { children: [] } : {}),
    };
    parent.children!.splice(idx, 0, created);
    this.reindexChildren(parent);
    return cloneBrowserNode(created);
  }

  async update(id: string, changes: UpdateBookmarkChanges): Promise<BrowserBookmarkNode> {
    const found = this.findWithParent(id);
    if (!found) throw new Error(`Node "${id}" not found`);
    if (changes.title !== undefined) found.node.title = changes.title;
    if (changes.url !== undefined) found.node.url = changes.url;
    return cloneBrowserNode(found.node);
  }

  async move(id: string, destination: MoveBookmarkDestination): Promise<BrowserBookmarkNode> {
    const found = this.findWithParent(id);
    if (!found || !found.parent || !found.parent.children) {
      throw new Error(`Node "${id}" not found or cannot be moved`);
    }
    const oldParent = found.parent;
    const oldIdx = oldParent.children!.findIndex((c) => c.id === id);
    const targetParentId = destination.parentId ?? oldParent.id;
    const targetFound = this.findWithParent(targetParentId);
    if (!targetFound || !targetFound.node.children) {
      throw new Error(`Destination parent "${targetParentId}" not found`);
    }
    const targetParent = targetFound.node;

    oldParent.children!.splice(oldIdx, 1);
    const insertIdx =
      destination.index !== undefined
        ? Math.max(0, Math.min(destination.index, targetParent.children!.length))
        : targetParent.children!.length;
    targetParent.children!.splice(insertIdx, 0, found.node);

    this.reindexChildren(oldParent);
    if (targetParent !== oldParent) {
      this.reindexChildren(targetParent);
    }
    return cloneBrowserNode(found.node);
  }

  async remove(id: string): Promise<void> {
    const found = this.findWithParent(id);
    if (!found || !found.parent?.children) throw new Error(`Node "${id}" not found`);
    if (found.node.children && found.node.children.length > 0) {
      throw new Error(`Cannot remove non-empty folder "${id}" with remove()`);
    }
    const idx = found.parent.children.findIndex((c) => c.id === id);
    found.parent.children.splice(idx, 1);
    this.reindexChildren(found.parent);
  }

  async removeTree(id: string): Promise<void> {
    const found = this.findWithParent(id);
    if (!found || !found.parent?.children) throw new Error(`Node "${id}" not found`);
    const idx = found.parent.children.findIndex((c) => c.id === id);
    found.parent.children.splice(idx, 1);
    this.reindexChildren(found.parent);
  }
}
