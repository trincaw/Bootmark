import {
  type BookmarkNode,
  type BookmarkTree,
  type LwwStamp,
  type NodeType,
  SCHEMA_VERSION,
  nodesContentEqual,
} from './model.js';
import { normalizeTree } from './normalize.js';

export class BookmarkParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BookmarkParseError';
  }
}

export interface SerializeOptions {
  /** Normalize the tree before serializing (defaults to true). */
  normalize?: boolean;
  /** Pretty-print with 2-space indentation for clean git diffs (defaults to true). */
  pretty?: boolean;
}

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<NodeType>([
  'bookmark',
  'folder',
  'separator',
]);

function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Recursively transforms objects so keys are inserted in lexicographical order,
 * omitting properties whose value is `undefined`.
 */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareKeys)) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = sortKeysDeep(prop);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministically serializes any JSON-compatible value with sorted object keys.
 */
export function canonicalStringify(value: unknown, pretty = false): string {
  const sorted = sortKeysDeep(value);
  return pretty ? JSON.stringify(sorted, null, 2) + '\n' : JSON.stringify(sorted);
}

/**
 * Serializes a BookmarkTree to deterministic JSON with sorted keys.
 */
export function serializeTree(tree: BookmarkTree, options?: SerializeOptions): string {
  const shouldNormalize = options?.normalize ?? true;
  const pretty = options?.pretty ?? true;
  const target = shouldNormalize ? normalizeTree(tree) : tree;
  return canonicalStringify(target, pretty);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseStamp(value: unknown, context: string): LwwStamp {
  if (!isPlainObject(value)) {
    throw new BookmarkParseError(`Invalid stamp at ${context}: expected object`);
  }
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) {
    throw new BookmarkParseError(`Invalid stamp.ts at ${context}`);
  }
  if (typeof value.deviceId !== 'string') {
    throw new BookmarkParseError(`Invalid stamp.deviceId at ${context}`);
  }
  return { ts: value.ts, deviceId: value.deviceId };
}

function parseNode(key: string, raw: unknown): BookmarkNode {
  if (!isPlainObject(raw)) {
    throw new BookmarkParseError(`Node "${key}" must be an object`);
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new BookmarkParseError(`Node "${key}" is missing a valid string id`);
  }
  if (raw.id !== key) {
    throw new BookmarkParseError(`Node key "${key}" does not match node.id "${raw.id}"`);
  }
  if (typeof raw.type !== 'string' || !VALID_NODE_TYPES.has(raw.type)) {
    throw new BookmarkParseError(`Node "${key}" has invalid type "${String(raw.type)}"`);
  }
  if (typeof raw.parentId !== 'string' || raw.parentId.length === 0) {
    throw new BookmarkParseError(`Node "${key}" is missing a valid parentId`);
  }
  if (typeof raw.index !== 'number' || !Number.isFinite(raw.index) || raw.index < 0) {
    throw new BookmarkParseError(`Node "${key}" has invalid index`);
  }
  if (typeof raw.title !== 'string') {
    throw new BookmarkParseError(`Node "${key}" is missing a string title`);
  }
  if (raw.type === 'bookmark' && (typeof raw.url !== 'string' || raw.url.length === 0)) {
    throw new BookmarkParseError(`Bookmark "${key}" must have a non-empty string url`);
  }
  if (raw.type !== 'bookmark' && raw.url !== undefined) {
    throw new BookmarkParseError(`Non-bookmark "${key}" must not have a url`);
  }
  if (typeof raw.dateAdded !== 'number' || !Number.isFinite(raw.dateAdded)) {
    throw new BookmarkParseError(`Node "${key}" has invalid dateAdded`);
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    throw new BookmarkParseError(`Node "${key}" has invalid updatedAt`);
  }
  if (typeof raw.updatedBy !== 'string') {
    throw new BookmarkParseError(`Node "${key}" has invalid updatedBy`);
  }

  const node: BookmarkNode = {
    id: raw.id,
    type: raw.type as NodeType,
    parentId: raw.parentId,
    index: raw.index,
    title: raw.title,
    dateAdded: raw.dateAdded,
    updatedAt: raw.updatedAt,
    updatedBy: raw.updatedBy,
  };

  if (typeof raw.url === 'string') {
    node.url = raw.url;
  }
  if (typeof raw.unsyncable === 'boolean') {
    node.unsyncable = raw.unsyncable;
  }
  if (raw.stamps !== undefined) {
    if (!isPlainObject(raw.stamps)) {
      throw new BookmarkParseError(`Node "${key}" stamps must be an object`);
    }
    const stamps: NonNullable<BookmarkNode['stamps']> = {};
    for (const field of ['title', 'url', 'parentId', 'index'] as const) {
      if (raw.stamps[field] !== undefined) {
        stamps[field] = parseStamp(raw.stamps[field], `${key}.stamps.${field}`);
      }
    }
    if (Object.keys(stamps).length > 0) {
      node.stamps = stamps;
    }
  }

  return node;
}

/**
 * Parses and validates JSON into a normalized BookmarkTree.
 */
export function parseTree(json: string): BookmarkTree {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new BookmarkParseError(`Malformed JSON: ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new BookmarkParseError('BookmarkTree root must be a JSON object');
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new BookmarkParseError(
      `Unsupported schemaVersion: ${String(parsed.schemaVersion)}`
    );
  }
  if (!isPlainObject(parsed.nodes)) {
    throw new BookmarkParseError('BookmarkTree.nodes must be an object');
  }

  const nodes: Record<string, BookmarkNode> = {};
  for (const [key, value] of Object.entries(parsed.nodes)) {
    nodes[key] = parseNode(key, value);
  }

  return normalizeTree({
    schemaVersion: SCHEMA_VERSION,
    nodes,
  });
}

/**
 * Exact canonical equality (including metadata/stamps after normalization).
 */
export function treesEqual(a: BookmarkTree, b: BookmarkTree): boolean {
  return serializeTree(a, { pretty: false }) === serializeTree(b, { pretty: false });
}

/**
 * Content equality ignoring timestamps, updatedBy, and field stamps.
 */
export function treesContentEqual(a: BookmarkTree, b: BookmarkTree): boolean {
  const keysA = Object.keys(a.nodes).sort(compareKeys);
  const keysB = Object.keys(b.nodes).sort(compareKeys);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (let i = 0; i < keysA.length; i++) {
    const id = keysA[i]!;
    if (id !== keysB[i]) {
      return false;
    }
    if (!nodesContentEqual(a.nodes[id]!, b.nodes[id]!)) {
      return false;
    }
  }
  return true;
}
