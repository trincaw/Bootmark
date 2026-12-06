import { describe, expect, it } from 'vitest';
import {
  type BookmarkNode,
  type BookmarkTree,
  SCHEMA_VERSION,
  isUnsyncableNode,
  isUnsyncableUrl,
  normalizeRootId,
  normalizeTree,
  normalizeUrl,
  validateTree,
} from '../../src/core/index.js';

function node(overrides: Partial<BookmarkNode> & { id: string }): BookmarkNode {
  return {
    id: overrides.id,
    type: overrides.type ?? 'bookmark',
    parentId: overrides.parentId ?? 'toolbar',
    index: overrides.index ?? 0,
    title: overrides.title ?? 'Title',
    url: overrides.type === 'folder' || overrides.type === 'separator' ? overrides.url : (overrides.url ?? 'https://example.com'),
    dateAdded: overrides.dateAdded ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    updatedBy: overrides.updatedBy ?? 'dev-a',
    stamps: overrides.stamps,
    unsyncable: overrides.unsyncable,
  };
}

describe('core/normalize', () => {
  it('normalizes canonical, Firefox, and Chrome root identifiers', () => {
    expect(normalizeRootId('toolbar')).toBe('toolbar');
    expect(normalizeRootId('other')).toBe('other');
    expect(normalizeRootId('menu')).toBe('menu');
    expect(normalizeRootId('mobile')).toBe('mobile');

    expect(normalizeRootId('toolbar_____')).toBe('toolbar');
    expect(normalizeRootId('unfiled_____')).toBe('other');
    expect(normalizeRootId('menu________')).toBe('menu');
    expect(normalizeRootId('mobile______')).toBe('mobile');
    expect(normalizeRootId('root________')).toBeNull();

    expect(normalizeRootId('0')).toBeNull();
    expect(normalizeRootId('1', 'Bookmarks bar')).toBe('toolbar');
    expect(normalizeRootId('2', 'Other bookmarks')).toBe('other');
    expect(normalizeRootId('3', 'Mobile bookmarks')).toBe('mobile');
    expect(normalizeRootId('1')).toBe('toolbar');
    expect(normalizeRootId('2')).toBe('other');
    expect(normalizeRootId('3')).toBe('mobile');
    expect(normalizeRootId('custom-id', 'Bookmarks Toolbar')).toBe('toolbar');
    expect(normalizeRootId('custom-id', 'Unknown Folder')).toBeNull();
  });

  it('detects unsyncable URLs and nodes', () => {
    expect(isUnsyncableUrl('https://example.com')).toBe(false);
    expect(isUnsyncableUrl('http://localhost:3000/path')).toBe(false);
    expect(isUnsyncableUrl('file:///home/user/doc.html')).toBe(false);

    expect(isUnsyncableUrl('')).toBe(true);
    expect(isUnsyncableUrl('not a url')).toBe(true);
    expect(isUnsyncableUrl('place:sort=8&maxResults=10')).toBe(true);
    expect(isUnsyncableUrl('about:config')).toBe(true);
    expect(isUnsyncableUrl('chrome://settings')).toBe(true);
    expect(isUnsyncableUrl('moz-extension://uuid/page.html')).toBe(true);
    expect(isUnsyncableUrl('javascript:void(0)')).toBe(true);
    expect(isUnsyncableUrl('data:text/plain,hi')).toBe(true);

    expect(isUnsyncableNode(node({ id: 's', type: 'separator' }))).toBe(true);
    expect(isUnsyncableNode(node({ id: 'b', url: 'about:blank' }))).toBe(true);
    expect(isUnsyncableNode(node({ id: 'b2', url: 'https://a.com' }))).toBe(false);
    expect(isUnsyncableNode(node({ id: 'f', type: 'folder' }))).toBe(false);
    expect(isUnsyncableNode(node({ id: 'f2', type: 'folder', unsyncable: true }))).toBe(true);
  });

  it('normalizes URLs when opt-in options are provided', () => {
    expect(normalizeUrl('  https://example.com/path/?utm_source=x&id=1  ')).toBe(
      'https://example.com/path/?utm_source=x&id=1'
    );

    expect(
      normalizeUrl('https://example.com/path/?utm_source=news&UTM_MEDIUM=email&id=42&fbclid=abc', {
        stripUtmParams: true,
        extraTrackingParams: ['fbclid'],
      })
    ).toBe('https://example.com/path/?id=42');

    expect(
      normalizeUrl('https://example.com/blog/post///?a=1', {
        stripTrailingSlash: true,
      })
    ).toBe('https://example.com/blog/post?a=1');

    expect(
      normalizeUrl('https://example.com/', {
        stripTrailingSlash: true,
      })
    ).toBe('https://example.com');

    // Non-http and invalid URLs remain untouched (except trim)
    expect(
      normalizeUrl('about:config', { stripUtmParams: true, stripTrailingSlash: true })
    ).toBe('about:config');
    expect(
      normalizeUrl('not-a-url', { stripUtmParams: true, stripTrailingSlash: true })
    ).toBe('not-a-url');
  });

  it('normalizes trees, strips folder urls, repairs cycles/orphans, and re-indexes siblings', () => {
    const raw: BookmarkTree = {
      schemaVersion: 0,
      nodes: {
        f1: node({
          id: 'f1',
          type: 'folder',
          parentId: 'f2',
          index: 5,
          title: '  Folder 1  ',
          url: 'https://should-be-removed.com',
          stamps: { parentId: { ts: 10, deviceId: 'd1' } },
        }),
        f2: node({
          id: 'f2',
          type: 'folder',
          parentId: 'f1',
          index: -3,
          title: 'Folder 2',
          stamps: { parentId: { ts: 20, deviceId: 'd2' } },
        }),
        b1: node({
          id: 'b1',
          parentId: 'missing',
          index: 2.7,
          title: '  My Link ',
          url: 'https://example.com/page/?utm_campaign=spring',
        }),
        b2: node({
          id: 'b2',
          parentId: 'other',
          index: 10,
          title: 'Chrome Settings',
          url: 'chrome://settings',
        }),
        sep: node({
          id: 'sep',
          type: 'separator',
          parentId: 'other',
          index: 1,
          title: 'ignored',
        }),
      },
    };

    const normalized = normalizeTree(raw, {
      urlOptions: { stripUtmParams: true, stripTrailingSlash: true },
    });

    expect(normalized.schemaVersion).toBe(SCHEMA_VERSION);
    expect(validateTree(normalized)).toEqual([]);
    // f1 had older parentId stamp (10 < 20), so f1 is broken out of cycle to 'other'
    expect(normalized.nodes.f1!.parentId).toBe('other');
    expect(normalized.nodes.f1!.url).toBeUndefined();
    expect(normalized.nodes.f1!.title).toBe('Folder 1');
    expect(normalized.nodes.f2!.parentId).toBe('f1');

    expect(normalized.nodes.b1!.parentId).toBe('other');
    expect(normalized.nodes.b1!.url).toBe('https://example.com/page');
    expect(normalized.nodes.b1!.unsyncable).toBeUndefined();

    expect(normalized.nodes.b2!.unsyncable).toBe(true);
    expect(normalized.nodes.sep!.title).toBe('');
    expect(normalized.nodes.sep!.unsyncable).toBe(true);

    // Cycle where the second node in lexical order has older stamp (or equal stamp, smaller id)
    const cycleTree: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        z: node({
          id: 'z',
          type: 'folder',
          parentId: 'a',
          stamps: { parentId: { ts: 50, deviceId: 'd1' } },
        }),
        a: node({
          id: 'a',
          type: 'folder',
          parentId: 'z',
          stamps: { parentId: { ts: 10, deviceId: 'd1' } },
        }),
      },
    };
    const fixedCycle = normalizeTree(cycleTree);
    expect(fixedCycle.nodes.a!.parentId).toBe('other');
    expect(fixedCycle.nodes.z!.parentId).toBe('a');
  });
});
