import {
  ProviderError,
  type ReadFileResult,
  type RepoInfo,
  type StorageProvider,
  type WriteFileResult,
} from '../../src/providers/index.js';

interface StoredFile {
  content: string;
  sha: string;
  etag: string;
}

/**
 * In-memory StorageProvider simulating GitHub Contents API with ETag 304s,
 * CAS sha checks (409 on mismatch), and private/public repo checks.
 */
export class InMemoryGitHubRepo implements StorageProvider {
  isPrivate = true;
  fullName = 'alice/bookmarks';
  defaultBranch = 'main';
  private files = new Map<string, StoredFile>();
  private rev = 0;
  /** Optional hook run right before writeFile commits, to simulate concurrent writers & 409 conflicts. */
  onBeforeWrite?: (path: string, attemptContent: string) => void;

  seedFile(path: string, content: string): string {
    const rev = ++this.rev;
    const sha = `sha-${rev}`;
    const etag = `"etag-${rev}"`;
    this.files.set(path, { content, sha, etag });
    return sha;
  }

  getRawContent(path: string): string | undefined {
    return this.files.get(path)?.content;
  }

  async getRepoInfo(): Promise<RepoInfo> {
    return {
      fullName: this.fullName,
      isPrivate: this.isPrivate,
      defaultBranch: this.defaultBranch,
    };
  }

  async readFile(path: string, etag?: string): Promise<ReadFileResult> {
    const file = this.files.get(path);
    if (!file) {
      return { status: 'not_found' };
    }
    if (etag && etag === file.etag) {
      return { status: 'not_modified', etag: file.etag };
    }
    return {
      status: 'ok',
      content: file.content,
      sha: file.sha,
      etag: file.etag,
    };
  }

  async writeFile(
    path: string,
    content: string,
    _message: string,
    expectedSha?: string | null
  ): Promise<WriteFileResult> {
    this.onBeforeWrite?.(path, content);
    const existing = this.files.get(path);
    if (existing) {
      if (!expectedSha || expectedSha !== existing.sha) {
        throw new ProviderError('CONFLICT', `409 Conflict for ${path}`, 409);
      }
    } else if (expectedSha) {
      throw new ProviderError('CONFLICT', `409 Conflict: ${path} does not exist`, 409);
    }

    const rev = ++this.rev;
    const sha = `sha-${rev}`;
    const etag = `"etag-${rev}"`;
    this.files.set(path, { content, sha, etag });
    return { sha, commitSha: `commit-${rev}` };
  }
}
