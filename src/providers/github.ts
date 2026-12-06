import {
  type CommitInfo,
  ProviderError,
  type ReadFileResult,
  type RepoInfo,
  type StorageProvider,
  type WriteFileResult,
} from './types.js';

export interface GitHubProviderConfig {
  repo: string;
  token: string;
  branch?: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export function parseRepoSlug(slug: string): { owner: string; repo: string } {
  const trimmed = slug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = trimmed.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[\w.-]+$/.test(parts[0]) || !/^[\w.-]+$/.test(parts[1])) {
    throw new ProviderError(
      'INVALID_CONFIG',
      `Invalid GitHub repository "${slug}". Expected "owner/repo".`
    );
  }
  return { owner: parts[0], repo: parts[1] };
}

export function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBase64Utf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Lightweight GitHub REST API storage provider (Contents API + ETag polling + SHA CAS writes).
 */
export class GitHubProvider implements StorageProvider {
  private readonly owner: string;
  private readonly repo: string;
  private readonly token: string;
  private readonly branch?: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: GitHubProviderConfig) {
    const parsed = parseRepoSlug(config.repo);
    if (!config.token.trim()) {
      throw new ProviderError('INVALID_CONFIG', 'GitHub personal access token is required.');
    }
    this.owner = parsed.owner;
    this.repo = parsed.repo;
    this.token = config.token.trim();
    this.branch = config.branch?.trim() || undefined;
    this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra,
    };
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.apiBaseUrl}${path}`;
    let resp: Response;
    try {
      resp = await this.fetchFn(url, init);
    } catch (err) {
      throw new ProviderError(
        'NETWORK_ERROR',
        `Network request to GitHub failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return resp;
  }

  private async throwForErrorStatus(resp: Response, context: string): Promise<never> {
    let apiMsg = resp.statusText || `HTTP ${resp.status}`;
    try {
      const data = (await resp.json()) as { message?: string };
      if (data?.message) {
        apiMsg = data.message;
      }
    } catch {
      // ignore non-JSON error body
    }

    if (resp.status === 401) {
      throw new ProviderError('AUTH_ERROR', `${context}: ${apiMsg}`, 401);
    }
    if (resp.status === 403 || resp.status === 429) {
      const remaining = resp.headers.get('x-ratelimit-remaining');
      if (resp.status === 429 || remaining === '0') {
        throw new ProviderError('RATE_LIMITED', `${context}: ${apiMsg}`, resp.status);
      }
      throw new ProviderError('FORBIDDEN', `${context}: ${apiMsg}`, resp.status);
    }
    if (resp.status === 404) {
      throw new ProviderError('NOT_FOUND', `${context}: ${apiMsg}`, 404);
    }
    if (resp.status === 409 || resp.status === 422) {
      throw new ProviderError('CONFLICT', `${context}: ${apiMsg}`, resp.status);
    }
    throw new ProviderError('INVALID_RESPONSE', `${context} (${resp.status}): ${apiMsg}`, resp.status);
  }

  async getRepoInfo(): Promise<RepoInfo> {
    const resp = await this.request(`/repos/${this.owner}/${this.repo}`, {
      method: 'GET',
      headers: this.headers(),
    });
    if (!resp.ok) {
      await this.throwForErrorStatus(resp, 'Failed to fetch repository metadata');
    }
    const data = (await resp.json()) as {
      full_name?: string;
      private?: boolean;
      default_branch?: string;
    };
    if (typeof data.full_name !== 'string' || typeof data.private !== 'boolean') {
      throw new ProviderError('INVALID_RESPONSE', 'Unexpected repository metadata response.');
    }
    return {
      fullName: data.full_name,
      isPrivate: data.private,
      defaultBranch: data.default_branch ?? 'main',
    };
  }

  async readFile(path: string, etag?: string): Promise<ReadFileResult> {
    const cleanPath = path.replace(/^\/+/, '');
    const query = this.branch ? `?ref=${encodeURIComponent(this.branch)}` : '';
    const extraHeaders: Record<string, string> = {};
    if (etag) {
      extraHeaders['If-None-Match'] = etag;
    }

    const resp = await this.request(
      `/repos/${this.owner}/${this.repo}/contents/${cleanPath}${query}`,
      {
        method: 'GET',
        headers: this.headers(extraHeaders),
      }
    );

    const responseEtag = resp.headers.get('etag') ?? undefined;

    if (resp.status === 304) {
      return { status: 'not_modified', etag: responseEtag ?? etag };
    }
    if (resp.status === 404) {
      return { status: 'not_found' };
    }
    if (!resp.ok) {
      await this.throwForErrorStatus(resp, `Failed to read "${cleanPath}"`);
    }

    const data = (await resp.json()) as {
      sha?: string;
      content?: string;
      encoding?: string;
      size?: number;
    };
    if (typeof data.sha !== 'string') {
      throw new ProviderError('INVALID_RESPONSE', `Missing sha in GitHub response for "${cleanPath}".`);
    }

    let content: string;
    if (typeof data.content === 'string' && data.encoding === 'base64') {
      content = decodeBase64Utf8(data.content);
    } else if (data.sha && (data.size ?? 0) > 0) {
      // Fallback to Git Blobs API for files > 1MB where Contents API omits inline content
      const blobResp = await this.request(
        `/repos/${this.owner}/${this.repo}/git/blobs/${data.sha}`,
        {
          method: 'GET',
          headers: this.headers(),
        }
      );
      if (!blobResp.ok) {
        await this.throwForErrorStatus(blobResp, `Failed to read large blob for "${cleanPath}"`);
      }
      const blobData = (await blobResp.json()) as { content?: string; encoding?: string };
      if (typeof blobData.content !== 'string' || blobData.encoding !== 'base64') {
        throw new ProviderError('INVALID_RESPONSE', `Invalid blob payload for "${cleanPath}".`);
      }
      content = decodeBase64Utf8(blobData.content);
    } else {
      content = '';
    }

    return {
      status: 'ok',
      content,
      sha: data.sha,
      etag: responseEtag,
    };
  }

  async writeFile(
    path: string,
    content: string,
    message: string,
    expectedSha?: string | null
  ): Promise<WriteFileResult> {
    const cleanPath = path.replace(/^\/+/, '');
    const body: Record<string, string> = {
      message,
      content: encodeBase64Utf8(content),
    };
    if (this.branch) {
      body.branch = this.branch;
    }
    if (expectedSha) {
      body.sha = expectedSha;
    }

    const resp = await this.request(
      `/repos/${this.owner}/${this.repo}/contents/${cleanPath}`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      }
    );

    if (!resp.ok) {
      await this.throwForErrorStatus(resp, `Failed to write "${cleanPath}"`);
    }

    const data = (await resp.json()) as {
      content?: { sha?: string };
      commit?: { sha?: string };
    };

    const newSha = data.content?.sha;
    if (typeof newSha !== 'string') {
      throw new ProviderError('INVALID_RESPONSE', `Missing new sha after writing "${cleanPath}".`);
    }

    return {
      sha: newSha,
      commitSha: data.commit?.sha,
    };
  }

  async listCommits(path: string, limit = 20): Promise<CommitInfo[]> {
    const cleanPath = path.replace(/^\/+/, '');
    const params = new URLSearchParams({
      path: cleanPath,
      per_page: String(limit),
    });
    if (this.branch) {
      params.set('sha', this.branch);
    }

    const resp = await this.request(
      `/repos/${this.owner}/${this.repo}/commits?${params.toString()}`,
      {
        method: 'GET',
        headers: this.headers(),
      }
    );
    if (resp.status === 404 || resp.status === 409) {
      return [];
    }
    if (!resp.ok) {
      await this.throwForErrorStatus(resp, `Failed to list commits for "${cleanPath}"`);
    }

    const data = (await resp.json()) as Array<{
      sha: string;
      commit?: {
        message?: string;
        author?: { name?: string; date?: string };
      };
    }>;

    return data.map((c) => ({
      sha: c.sha,
      message: c.commit?.message ?? '',
      authorDate: c.commit?.author?.date ?? '',
      authorName: c.commit?.author?.name ?? '',
    }));
  }
}
