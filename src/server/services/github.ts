import { db } from "@/server/db";

export class GitHubRateLimitError extends Error {
  public readonly resetAtMs: number;
  public readonly endpoint: string;

  constructor(resetAtMs: number, endpoint: string) {
    super(`GitHub rate limit exceeded for ${endpoint}. Reset at ${new Date(resetAtMs).toISOString()}`);
    this.name = "GitHubRateLimitError";
    this.resetAtMs = resetAtMs;
    this.endpoint = endpoint;
  }
}

export class GitHubApiError extends Error {
  public readonly status: number;
  public readonly endpoint: string;

  constructor(status: number, endpoint: string, message?: string) {
    super(message ?? `GitHub API error ${status} for ${endpoint}`);
    this.name = "GitHubApiError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

const GENERATED_FILE_PATTERNS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  ".min.js",
  "dist/",
  "build/",
  "node_modules/",
  ".generated.",
  ".d.ts",
];

function isGeneratedFile(filename: string): boolean {
  return GENERATED_FILE_PATTERNS.some((pattern) => filename.includes(pattern));
}

export async function githubFetch(
  url: string,
  options: RequestInit = {},
  maxRetries = 3,
): Promise<Response> {
  const endpoint = new URL(url).pathname;

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, options);

    if (response.ok) {
      return response;
    }

    const status = response.status;
    const retryAfter = response.headers.get("retry-after");
    const rateLimitRemaining = response.headers.get("x-ratelimit-remaining");
    const rateLimitReset = response.headers.get("x-ratelimit-reset");

    const isRateLimited =
      (status === 403 || status === 429) &&
      (rateLimitRemaining === "0" || retryAfter !== null);

    if (isRateLimited) {
      let waitMs: number;

      if (retryAfter !== null) {
        waitMs = Math.max(0, parseInt(retryAfter, 10) * 1000);
      } else if (rateLimitReset !== null) {
        waitMs = Math.max(0, parseInt(rateLimitReset, 10) * 1000 - Date.now());
      } else {
        waitMs = 60_000;
      }

      waitMs += 1000;

      if (waitMs <= 15_000) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      const resetAtMs = Date.now() + waitMs;
      throw new GitHubRateLimitError(resetAtMs, endpoint);
    }

    const isTransientServerError = [500, 502, 503, 504].includes(status);

    if (isTransientServerError && attempt < maxRetries) {
      const backoffMs = 1000 * Math.pow(2, attempt) + Math.random() * 500;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      continue;
    }

    const isClientError = status >= 400 && status < 500;

    if (isClientError) {
      throw new GitHubApiError(status, endpoint);
    }

    throw new GitHubApiError(status, endpoint);
  }
}

export interface GitHubPullRequestFile {
  sha: string;
  filename: string;
  status:
    | "added"
    | "removed"
    | "modified"
    | "renamed"
    | "copied"
    | "changed"
    | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

export interface GitHubUser {
  login: string;
  avatar_url: string;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  title: string;
  state: "open" | "closed";
  html_url: string;
  user: GitHubUser;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  draft: boolean;
  head: {
    ref: string;
    sha: string;
  };
  base: {
    ref: string;
    sha: string;
  };
  additions: number;
  deletions: number;
  changed_files: number;
}

export interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  description: string | null;
  language: string | null;
  stargazers_count: number;
  updated_at: string;
}

export async function getGitHubAccessToken(
  userId: string,
): Promise<string | null> {
  const account = await db.account.findFirst({
    where: {
      userId,
      providerId: "github",
    },
    select: {
      accessToken: true,
    },
  });

  return account?.accessToken ?? null;
}

export async function fetchGitHubRepos(
  accessToken: string,
): Promise<GitHubRepo[]> {
  const repos: GitHubRepo[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const response = await githubFetch(
      `https://api.github.com/user/repos?per_page=${perPage}&page=${page}&sort=updated`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github.v3+json",
        },
      },
    );

    const data = (await response.json()) as GitHubRepo[];
    repos.push(...data);
    if (data.length < perPage) break;
    page++;
  }

  return repos;
}

export async function fetchPullRequests(
  accessToken: string,
  owner: string,
  repo: string,
  state: "open" | "closed" | "all" = "open",
): Promise<GitHubPullRequest[]> {
  const response = await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls?state=${state}&per_page=30&sort=updated&direction=desc`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );

  const pulls = (await response.json()) as GitHubPullRequest[];

  // The list endpoint doesn't include additions/deletions/changed_files,
  // so we fetch each PR individually to get those stats.
  const detailed = await Promise.all(
    pulls.map((pr) => fetchPullRequest(accessToken, owner, repo, pr.number)),
  );

  return detailed;
}

export async function fetchPullRequest(
  accessToken: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GitHubPullRequest> {
  const response = await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );

  return (await response.json()) as GitHubPullRequest;
}

export async function fetchPullRequestFiles(
  accessToken: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GitHubPullRequestFile[]> {
  const files: GitHubPullRequestFile[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const response = await githubFetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=${perPage}&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github.v3+json",
        },
      },
    );

    const data = (await response.json()) as GitHubPullRequestFile[];
    files.push(...data);

    if (data.length < perPage) break;
    page++;
  }

  return files;
}