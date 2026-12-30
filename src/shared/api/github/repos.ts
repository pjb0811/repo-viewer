import 'server-only';

import { GithubApiError, encodePath, githubRequest } from './request';

export interface GithubRepository {
  owner: string;
  name: string;
  isPrivate: boolean;
  description: string | null;
  defaultBranch: string;
  pushedAt: string | null;
}

export interface GithubEntry {
  path: string;
  name: string;
  kind: 'file' | 'directory';
}

interface RepositoryResponse {
  name: string;
  owner: { login: string };
  private: boolean;
  description: string | null;
  default_branch: string;
  pushed_at: string | null;
}

const PAGE_SIZE = 100;

const toRepository = (repo: RepositoryResponse): GithubRepository => ({
  owner: repo.owner.login,
  name: repo.name,
  isPrivate: repo.private,
  description: repo.description,
  defaultBranch: repo.default_branch,
  pushedAt: repo.pushed_at,
});

// Reads every page of a list endpoint that wraps its items in `key`.
const readAllPages = async <T>(
  path: string,
  accessToken: string,
  key: string,
): Promise<T[]> => {
  const items: T[] = [];

  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const response = await githubRequest(
      `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`,
      accessToken,
    );
    const body = (await response.json()) as Record<string, T[]>;
    const batch = body[key] ?? [];

    items.push(...batch);

    if (batch.length < PAGE_SIZE) {
      return items;
    }
  }
};

/**
 * The repositories the user can reach through the App's installations, most
 * recently pushed first. A user access token sees only the repositories that
 * the App is installed on and the user can access.
 */
export const listRepositories = async (accessToken: string) => {
  const installations = await readAllPages<{ id: number }>(
    '/user/installations',
    accessToken,
    'installations',
  );
  const lists = await Promise.all(
    installations.map(({ id }) =>
      readAllPages<RepositoryResponse>(
        `/user/installations/${id}/repositories`,
        accessToken,
        'repositories',
      ),
    ),
  );

  return lists
    .flat()
    .map(toRepository)
    .sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
};

export const getRepository = async (
  accessToken: string,
  owner: string,
  repo: string,
) => {
  const response = await githubRequest(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    accessToken,
  );

  return toRepository((await response.json()) as RepositoryResponse);
};

/** The commit SHA that `ref` (a branch, tag or SHA) points to. */
export const resolveCommit = async (
  accessToken: string,
  owner: string,
  repo: string,
  ref: string,
) => {
  const response = await githubRequest(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    accessToken,
    'application/vnd.github.sha',
  );

  return (await response.text()).trim();
};

interface TreeResponse {
  tree: { path: string; type: string }[];
  truncated: boolean;
}

/**
 * The entries of one directory at `sha`, directories first. Submodules are
 * left out because their contents live in another repository.
 *
 * Reads the Git Trees API, which lists every entry of a directory; the Contents
 * API stops at 1,000 (#12). A `path` that names a file gives no entries.
 */
export const listDirectory = async (
  accessToken: string,
  owner: string,
  repo: string,
  sha: string,
  path: string,
): Promise<GithubEntry[]> => {
  // `{commit}:{path}` names the directory's tree without walking its parents.
  const treeSha = path ? `${sha}:${encodePath(path)}` : sha;
  let body: TreeResponse;

  try {
    const response = await githubRequest(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${treeSha}`,
      accessToken,
    );

    body = (await response.json()) as TreeResponse;
  } catch (reason) {
    // GitHub answers 422 when the path names a file rather than a tree.
    if (reason instanceof GithubApiError && reason.status === 422) {
      return [];
    }

    throw reason;
  }

  if (body.truncated) {
    console.warn(`GitHub truncated the tree of ${owner}/${repo}:${path}`);
  }

  return body.tree
    .filter(entry => entry.type !== 'commit')
    .map(entry => ({
      path: path ? `${path}/${entry.path}` : entry.path,
      name: entry.path,
      kind: entry.type === 'tree' ? ('directory' as const) : ('file' as const),
    }))
    .sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }

      return a.name.localeCompare(b.name);
    });
};

export interface GithubFile {
  size: number;
  /** The file's content, or `undefined` when it is larger than `maxBytes`. */
  bytes: Uint8Array | undefined;
}

interface ContentResponse {
  type: string;
  size: number;
  encoding?: string;
  content?: string;
}

/**
 * A file at `sha`: its size, and its bytes unless it is larger than
 * `maxBytes`.
 *
 * The object media type gives the size, with the content inlined as base64 only
 * up to 1 MB, so a larger file is not downloaded just to find it too large
 * (#13). Anything GitHub does not inline, such as a symlink, is read raw.
 */
export const readFile = async (
  accessToken: string,
  owner: string,
  repo: string,
  sha: string,
  path: string,
  maxBytes: number,
): Promise<GithubFile> => {
  const url = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(path)}?ref=${sha}`;
  const response = await githubRequest(
    url,
    accessToken,
    'application/vnd.github.object+json',
  );
  const { type, size, encoding, content } =
    (await response.json()) as ContentResponse;

  if (type === 'file' && size > maxBytes) {
    return { size, bytes: undefined };
  }

  if (type === 'file' && encoding === 'base64' && content !== undefined) {
    return { size, bytes: new Uint8Array(Buffer.from(content, 'base64')) };
  }

  const raw = await githubRequest(
    url,
    accessToken,
    'application/vnd.github.raw+json',
  );
  const bytes = new Uint8Array(await raw.arrayBuffer());

  return {
    size: bytes.length,
    bytes: bytes.length > maxBytes ? undefined : bytes,
  };
};
