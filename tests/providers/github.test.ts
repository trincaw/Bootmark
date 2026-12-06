import { describe, expect, it, vi } from 'vitest';
import {
  GitHubProvider,
  ProviderError,
  decodeBase64Utf8,
  encodeBase64Utf8,
  isConflictError,
  parseRepoSlug,
} from '../../src/providers/index.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('providers/github', () => {
  it('parses valid repo slugs and rejects invalid ones', () => {
    expect(parseRepoSlug('octocat/bookmarks')).toEqual({ owner: 'octocat', repo: 'bookmarks' });
    expect(parseRepoSlug('https://github.com/octocat/bookmarks.git')).toEqual({
      owner: 'octocat',
      repo: 'bookmarks',
    });
    expect(() => parseRepoSlug('bad-slug')).toThrow(ProviderError);
    expect(() => parseRepoSlug('a/b/c')).toThrow(ProviderError);
    expect(() => new GitHubProvider({ repo: 'octocat/bookmarks', token: '   ' })).toThrow(
      ProviderError
    );
  });

  it('encodes and decodes UTF-8 Base64 losslessly including emojis and multi-byte chars', () => {
    const sample = 'Bootmark — 日本語 & Café 🚀';
    const b64 = encodeBase64Utf8(sample);
    // Simulate GitHub 60-col newline wrapping
    const wrapped = b64.replace(/(.{16})/g, '$1\n');
    expect(decodeBase64Utf8(wrapped)).toBe(sample);
  });

  it('reads repository metadata and detects public vs private repos', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        full_name: 'alice/my-bookmarks',
        private: true,
        default_branch: 'main',
      })
    );

    const provider = new GitHubProvider({
      repo: 'alice/my-bookmarks',
      token: 'ghp_test',
      fetchFn: fetchMock,
    });
    const info = await provider.getRepoInfo();
    expect(info).toEqual({
      fullName: 'alice/my-bookmarks',
      isPrivate: true,
      defaultBranch: 'main',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/alice/my-bookmarks',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer ghp_test',
          'X-GitHub-Api-Version': '2022-11-28',
        }),
      })
    );
  });

  it('supports ETag conditional reads (200, 304, 404) and large blob fallback', async () => {
    const content = '{"schemaVersion":1,"nodes":{}}';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { sha: 'sha-1', content: encodeBase64Utf8(content), encoding: 'base64' },
          200,
          { ETag: '"etag-1"' }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"etag-1"' } }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      // Large file fallback (>1MB)
      .mockResolvedValueOnce(
        jsonResponse({ sha: 'blob-sha-99', content: '', encoding: 'none', size: 1_500_000 }, 200, {
          ETag: '"etag-2"',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({ content: encodeBase64Utf8('{"large":true}'), encoding: 'base64' }, 200)
      );

    const provider = new GitHubProvider({
      repo: 'alice/bm',
      token: 'tok',
      branch: 'main',
      fetchFn: fetchMock,
    });

    const first = await provider.readFile('bookmarks.json');
    expect(first).toEqual({
      status: 'ok',
      content,
      sha: 'sha-1',
      etag: '"etag-1"',
    });

    const second = await provider.readFile('bookmarks.json', '"etag-1"');
    expect(second).toEqual({ status: 'not_modified', etag: '"etag-1"' });
    expect(fetchMock.mock.calls[1]![1]?.headers).toEqual(
      expect.objectContaining({ 'If-None-Match': '"etag-1"' })
    );

    const missing = await provider.readFile('missing.json');
    expect(missing).toEqual({ status: 'not_found' });

    const large = await provider.readFile('bookmarks.json');
    expect(large).toEqual({
      status: 'ok',
      content: '{"large":true}',
      sha: 'blob-sha-99',
      etag: '"etag-2"',
    });
  });

  it('writes files with CAS sha and maps 409/422 to CONFLICT errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ content: { sha: 'sha-2' }, commit: { sha: 'commit-1' } }, 201)
      )
      .mockResolvedValueOnce(jsonResponse({ message: 'bookmarks.json does not match sha' }, 409))
      .mockResolvedValueOnce(jsonResponse({ message: 'Invalid request' }, 422));

    const provider = new GitHubProvider({
      repo: 'alice/bm',
      token: 'tok',
      branch: 'main',
      fetchFn: fetchMock,
    });

    const created = await provider.writeFile('bookmarks.json', '{"a":1}', 'Initial sync');
    expect(created).toEqual({ sha: 'sha-2', commitSha: 'commit-1' });
    const createBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(createBody.sha).toBeUndefined();
    expect(createBody.branch).toBe('main');

    await expect(
      provider.writeFile('bookmarks.json', '{"a":2}', 'Update', 'stale-sha')
    ).rejects.toSatisfy((err: unknown) => isConflictError(err));

    await expect(
      provider.writeFile('bookmarks.json', '{"a":3}', 'Update', 'stale-sha')
    ).rejects.toSatisfy((err: unknown) => isConflictError(err));
  });

  it('maps auth, rate-limit, forbidden, and network errors accurately', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ message: 'Bad credentials' }, 401))
      .mockResolvedValueOnce(
        jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' })
      )
      .mockResolvedValueOnce(jsonResponse({ message: 'Resource not accessible' }, 403))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const provider = new GitHubProvider({
      repo: 'alice/bm',
      token: 'tok',
      fetchFn: fetchMock,
    });

    await expect(provider.getRepoInfo()).rejects.toMatchObject({ code: 'AUTH_ERROR' });
    await expect(provider.getRepoInfo()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(provider.getRepoInfo()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(provider.getRepoInfo()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('lists commit history and handles empty repo 404/409', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse([
          {
            sha: 'c1',
            commit: {
              message: '+2 -1 from Chrome',
              author: { name: 'alice', date: '2026-12-05T12:00:00Z' },
            },
          },
        ])
      )
      .mockResolvedValueOnce(jsonResponse({ message: 'Git Repository is empty.' }, 409));

    const provider = new GitHubProvider({
      repo: 'alice/bm',
      token: 'tok',
      fetchFn: fetchMock,
    });

    const commits = await provider.listCommits('bookmarks.json', 10);
    expect(commits).toEqual([
      {
        sha: 'c1',
        message: '+2 -1 from Chrome',
        authorDate: '2026-12-05T12:00:00Z',
        authorName: 'alice',
      },
    ]);

    expect(await provider.listCommits('bookmarks.json')).toEqual([]);
  });
});
