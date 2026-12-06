export type BrowserKind = 'chrome' | 'firefox';

export interface BrowserBookmarkNode {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  dateAdded?: number;
  type?: 'bookmark' | 'folder' | 'separator';
  children?: BrowserBookmarkNode[];
}

export interface CreateBookmarkDetails {
  parentId?: string;
  index?: number;
  title?: string;
  url?: string;
  type?: 'bookmark' | 'folder' | 'separator';
}

export interface UpdateBookmarkChanges {
  title?: string;
  url?: string;
}

export interface MoveBookmarkDestination {
  parentId?: string;
  index?: number;
}

/**
 * Minimal browser-agnostic interface over `chrome.bookmarks` / `browser.bookmarks`.
 */
export interface BookmarksApi {
  readonly browserKind: BrowserKind;
  getTree(): Promise<BrowserBookmarkNode[]>;
  create(details: CreateBookmarkDetails): Promise<BrowserBookmarkNode>;
  update(id: string, changes: UpdateBookmarkChanges): Promise<BrowserBookmarkNode>;
  move(id: string, destination: MoveBookmarkDestination): Promise<BrowserBookmarkNode>;
  remove(id: string): Promise<void>;
  removeTree(id: string): Promise<void>;
}

/**
 * Detects whether the runtime provides Firefox's `browser.bookmarks` or Chrome's `chrome.bookmarks`
 * and wraps it in `BookmarksApi`.
 */
export function detectBrowserKind(globalObj: Record<string, unknown> = globalThis as Record<string, unknown>): BrowserKind {
  // Firefox exposes `browser.runtime.getBrowserInfo` or `root________` in bookmarks
  const browserNs = globalObj.browser as { runtime?: { getBrowserInfo?: unknown } } | undefined;
  if (browserNs?.runtime?.getBrowserInfo) {
    return 'firefox';
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/\bFirefox\//i.test(ua)) {
    return 'firefox';
  }
  return 'chrome';
}

export function createWebExtensionBookmarksApi(
  rawApi: {
    getTree(): Promise<BrowserBookmarkNode[]>;
    create(details: CreateBookmarkDetails): Promise<BrowserBookmarkNode>;
    update(id: string, changes: UpdateBookmarkChanges): Promise<BrowserBookmarkNode>;
    move(id: string, destination: MoveBookmarkDestination): Promise<BrowserBookmarkNode>;
    remove(id: string): Promise<void>;
    removeTree(id: string): Promise<void>;
  },
  browserKind: BrowserKind = detectBrowserKind()
): BookmarksApi {
  return {
    browserKind,
    getTree: () => rawApi.getTree(),
    create: (details) => {
      if (browserKind === 'chrome') {
        const { type: _omitType, ...chromeDetails } = details;
        return rawApi.create(chromeDetails);
      }
      return rawApi.create(details);
    },
    update: (id, changes) => rawApi.update(id, changes),
    move: (id, destination) => rawApi.move(id, destination),
    remove: (id) => rawApi.remove(id),
    removeTree: (id) => rawApi.removeTree(id),
  };
}
