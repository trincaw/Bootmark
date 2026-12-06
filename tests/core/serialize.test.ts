import { describe, expect, it } from 'vitest';
import {
  BookmarkParseError,
  type BookmarkTree,
  SCHEMA_VERSION,
  canonicalStringify,
  parseTree,
  serializeTree,
  sortKeysDeep,
  treesContentEqual,
  treesEqual,
} from '../../src/core/index.js';

describe('core/serialize', () => {
  it('sorts object keys deterministically regardless of insertion order', () => {
    const a = { z: 1, a: { d: 4, b: [3, { y: 2, x: 1 }], c: undefined } };
    const b = { a: { c: undefined, b: [3, { x: 1, y: 2 }], d: 4 }, z: 1 };

    expect(sortKeysDeep(a)).toEqual(sortKeysDeep(b));
    expect(canonicalStringify(a)).toBe(canonicalStringify(b));
    expect(canonicalStringify(a)).toBe('{"a":{"b":[3,{"x":1,"y":2}],"d":4},"z":1}');
    expect(canonicalStringify({ b: 1, a: 2 }, true)).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });

  it('serializes and parses BookmarkTree deterministically', () => {
    const tree1: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        b: {
          id: 'b',
          type: 'bookmark',
          parentId: 'toolbar',
          index: 1,
          title: 'Two',
          url: 'https://two.example',
          dateAdded: 200,
          updatedAt: 200,
          updatedBy: 'd1',
        },
        a: {
          id: 'a',
          type: 'bookmark',
          parentId: 'toolbar',
          index: 0,
          title: 'One',
          url: 'https://one.example',
          dateAdded: 100,
          updatedAt: 100,
          updatedBy: 'd1',
          stamps: {
            title: { ts: 100, deviceId: 'd1' },
          },
        },
      },
    };

    const tree2: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: tree1.nodes.a!,
        b: tree1.nodes.b!,
      },
    };

    const json1 = serializeTree(tree1);
    const json2 = serializeTree(tree2);
    expect(json1).toBe(json2);

    const parsed = parseTree(json1);
    expect(treesEqual(tree1, parsed)).toBe(true);

    // serializeTree with normalize: false preserves raw order
    const rawCompact = serializeTree(tree1, { normalize: false, pretty: false });
    expect(rawCompact.startsWith('{"nodes":{"a":')).toBe(true);
  });

  it('compares trees by exact equality and by content equality', () => {
    const t1: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: {
          id: 'a',
          type: 'bookmark',
          parentId: 'toolbar',
          index: 0,
          title: 'One',
          url: 'https://one.example',
          dateAdded: 100,
          updatedAt: 100,
          updatedBy: 'd1',
        },
      },
    };
    const t2: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {
        a: {
          ...t1.nodes.a!,
          updatedAt: 999,
          updatedBy: 'd2',
        },
      },
    };
    const t3: BookmarkTree = {
      schemaVersion: SCHEMA_VERSION,
      nodes: {},
    };

    expect(treesEqual(t1, t2)).toBe(false);
    expect(treesContentEqual(t1, t2)).toBe(true);
    expect(treesContentEqual(t1, t3)).toBe(false);
    expect(
      treesContentEqual(t1, {
        schemaVersion: SCHEMA_VERSION,
        nodes: { b: { ...t1.nodes.a!, id: 'b' } },
      })
    ).toBe(false);
    expect(
      treesContentEqual(t1, {
        schemaVersion: SCHEMA_VERSION,
        nodes: { a: { ...t1.nodes.a!, title: 'Changed' } },
      })
    ).toBe(false);
  });

  it('throws BookmarkParseError on malformed or invalid payloads', () => {
    const baseNode = {
      id: 'n1',
      type: 'bookmark',
      parentId: 'toolbar',
      index: 0,
      title: 'T',
      url: 'https://a.com',
      dateAdded: 1,
      updatedAt: 1,
      updatedBy: 'd',
    };

    const invalidInputs: string[] = [
      '{not json',
      '[]',
      JSON.stringify({ schemaVersion: 2, nodes: {} }),
      JSON.stringify({ schemaVersion: 1, nodes: [] }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: null } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, id: '' } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, id: 'other' } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, type: 'tag' } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, parentId: '' } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, index: -1 } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, title: 123 } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, url: '' } } }),
      JSON.stringify({
        schemaVersion: 1,
        nodes: { n1: { ...baseNode, type: 'folder', url: 'https://a.com' } },
      }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, dateAdded: 'x' } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, updatedAt: null } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, updatedBy: 42 } } }),
      JSON.stringify({ schemaVersion: 1, nodes: { n1: { ...baseNode, stamps: 'bad' } } }),
      JSON.stringify({
        schemaVersion: 1,
        nodes: { n1: { ...baseNode, stamps: { title: 'bad' } } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        nodes: { n1: { ...baseNode, stamps: { title: { ts: 'bad', deviceId: 'd' } } } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        nodes: { n1: { ...baseNode, stamps: { title: { ts: 1, deviceId: 9 } } } },
      }),
    ];

    for (const bad of invalidInputs) {
      expect(() => parseTree(bad)).toThrow(BookmarkParseError);
    }

    // Valid unsyncable + stamps roundtrip
    const validWithMeta = JSON.stringify({
      schemaVersion: 1,
      nodes: {
        n1: {
          ...baseNode,
          url: 'about:config',
          unsyncable: true,
          stamps: { title: { ts: 5, deviceId: 'd1' } },
        },
      },
    });
    const parsed = parseTree(validWithMeta);
    expect(parsed.nodes.n1!.unsyncable).toBe(true);
    expect(parsed.nodes.n1!.stamps?.title).toEqual({ ts: 5, deviceId: 'd1' });
  });
});
