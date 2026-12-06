import type { StorageAreaLike } from '../../src/storage/state.js';

export class InMemoryStorageArea implements StorageAreaLike {
  private data = new Map<string, unknown>();

  async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    if (keys === undefined || keys === null) {
      for (const [k, v] of this.data.entries()) {
        out[k] = structuredClone(v);
      }
      return out;
    }
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      if (this.data.has(k)) {
        out[k] = structuredClone(this.data.get(k));
      }
    }
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) {
      this.data.set(k, structuredClone(v));
    }
  }

  async remove(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      this.data.delete(k);
    }
  }
}
