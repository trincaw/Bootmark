export type ProviderErrorCode =
  | 'AUTH_ERROR'
  | 'FORBIDDEN'
  | 'PUBLIC_REPO_FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | 'INVALID_CONFIG';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status?: number;

  constructor(code: ProviderErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

export function isConflictError(err: unknown): boolean {
  return err instanceof ProviderError && err.code === 'CONFLICT';
}

export interface RepoInfo {
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export type ReadFileResult =
  | {
      status: 'ok';
      content: string;
      sha: string;
      etag?: string;
    }
  | {
      status: 'not_modified';
      etag?: string;
    }
  | {
      status: 'not_found';
    };

export interface WriteFileResult {
  sha: string;
  commitSha?: string;
}

export interface CommitInfo {
  sha: string;
  message: string;
  authorDate: string;
  authorName: string;
}

export interface StorageProvider {
  getRepoInfo(): Promise<RepoInfo>;
  readFile(path: string, etag?: string): Promise<ReadFileResult>;
  writeFile(
    path: string,
    content: string,
    message: string,
    expectedSha?: string | null
  ): Promise<WriteFileResult>;
  listCommits?(path: string, limit?: number): Promise<CommitInfo[]>;
}
