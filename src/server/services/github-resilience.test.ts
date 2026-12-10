import { beforeEach, describe, expect, it, vi } from "vitest";

import { GitHubApiError, GitHubRateLimitError, githubFetch } from "@/server/services/github";

const mockFetch = vi.fn();
global.fetch = mockFetch;

beforeEach(() => {
  vi.resetAllMocks();
  mockFetch.mockReset();
});

function createMockResponse(
  ok: boolean,
  status: number,
  headers: Record<string, string> = {},
  jsonData: unknown = {},
): Response {
  const headerEntries = Object.entries(headers);
  return {
    ok,
    status,
    headers: {
      get: vi.fn((key: string) => {
        const entry = headerEntries.find(([k]) => k.toLowerCase() === key.toLowerCase());
        return entry ? entry[1] : null;
      }),
      has: vi.fn((key: string) =>
        headerEntries.some(([k]) => k.toLowerCase() === key.toLowerCase()),
      ),
    },
    json: vi.fn().mockResolvedValue(jsonData),
    text: vi.fn().mockResolvedValue(JSON.stringify(jsonData)),
  } as unknown as Response;
}

describe("githubFetch", () => {
  it("returns response on success", async () => {
    mockFetch.mockResolvedValue(
      createMockResponse(true, 200, {}, { data: "test" }),
    );

    const response = await githubFetch("https://api.github.com/test");
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ data: "test" });
  });

  it("retries on 503 with exponential backoff", async () => {
    mockFetch
      .mockResolvedValueOnce(createMockResponse(false, 503, {}, {}))
      .mockResolvedValueOnce(createMockResponse(true, 200, {}, { data: "success" }));

    const response = await githubFetch("https://api.github.com/test", {}, 3);
    expect(response.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries on 502, 504, 500", async () => {
    for (const status of [502, 504, 500]) {
      mockFetch.mockReset();
      mockFetch
        .mockResolvedValueOnce(createMockResponse(false, status, {}, {}))
        .mockResolvedValueOnce(createMockResponse(true, 200, {}, { data: "success" }));

      const response = await githubFetch("https://api.github.com/test", {}, 3);
      expect(response.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }
  });

  it("throws GitHubRateLimitError when rate limited with retry-after", async () => {
    mockFetch.mockResolvedValue(
      createMockResponse(false, 429, { "retry-after": "20" }, {}),
    );

    await expect(
      githubFetch("https://api.github.com/test", {}, 3),
    ).rejects.toThrow(GitHubRateLimitError);

    try {
      await githubFetch("https://api.github.com/test", {}, 3);
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubRateLimitError);
      expect((error as GitHubRateLimitError).resetAtMs).toBeGreaterThan(Date.now());
      expect((error as GitHubRateLimitError).endpoint).toBe("/test");
    }
  });

  it("throws GitHubRateLimitError when x-ratelimit-remaining is 0", async () => {
    const resetTime = Math.floor((Date.now() + 60_000) / 1000);
    mockFetch.mockResolvedValue(
      createMockResponse(
        false,
        403,
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetTime) },
        {},
      ),
    );

    await expect(
      githubFetch("https://api.github.com/test", {}, 3),
    ).rejects.toThrow(GitHubRateLimitError);

    try {
      await githubFetch("https://api.github.com/test", {}, 3);
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubRateLimitError);
      expect((error as GitHubRateLimitError).resetAtMs).toBeGreaterThan(Date.now());
    }
  });

  it("sleeps and retries if waitMs <= 15000 (retry-after small)", async () => {
    const sleep = vi.spyOn(global, "setTimeout").mockImplementation((cb) => {
      cb();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });

    mockFetch
      .mockResolvedValueOnce(createMockResponse(false, 429, { "retry-after": "2" }, {}))
      .mockResolvedValueOnce(createMockResponse(true, 200, {}, { data: "success" }));

    const response = await githubFetch("https://api.github.com/test", {}, 3);
    expect(response.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    sleep.mockRestore();
  });

  it("throws GitHubApiError for non-retriable 4xx errors (401)", async () => {
    mockFetch.mockResolvedValue(
      createMockResponse(false, 401, {}, { message: "Unauthorized" }),
    );

    await expect(
      githubFetch("https://api.github.com/test", {}, 3),
    ).rejects.toThrow(GitHubApiError);

    try {
      await githubFetch("https://api.github.com/test", {}, 3);
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubApiError);
      expect((error as GitHubApiError).status).toBe(401);
      expect((error as GitHubApiError).endpoint).toBe("/test");
    }
  });

  it("throws GitHubApiError for non-retriable 4xx errors (404)", async () => {
    mockFetch.mockResolvedValue(
      createMockResponse(false, 404, {}, { message: "Not Found" }),
    );

    await expect(
      githubFetch("https://api.github.com/test", {}, 3),
    ).rejects.toThrow(GitHubApiError);
  });

  it("throws GitHubApiError for non-retriable 4xx errors (422)", async () => {
    mockFetch.mockResolvedValue(
      createMockResponse(false, 422, {}, { message: "Unprocessable" }),
    );

    await expect(
      githubFetch("https://api.github.com/test", {}, 3),
    ).rejects.toThrow(GitHubApiError);
  });

  it("throws GitHubApiError after max retries on 5xx", async () => {
    const sleep = vi.spyOn(global, "setTimeout").mockImplementation((cb) => {
      cb();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });

    mockFetch.mockResolvedValue(createMockResponse(false, 503, {}, {}));

    await expect(
      githubFetch("https://api.github.com/test", {}, 2),
    ).rejects.toThrow(GitHubApiError);

    expect(mockFetch).toHaveBeenCalledTimes(3); // initial + 2 retries

    sleep.mockRestore();
  });

  it("includes endpoint in error messages", async () => {
    mockFetch.mockResolvedValue(createMockResponse(false, 404, {}, {}));

    try {
      await githubFetch("https://api.github.com/repos/owner/repo/pulls/1", {}, 3);
    } catch (error) {
      expect((error as GitHubApiError).endpoint).toBe("/repos/owner/repo/pulls/1");
    }
  });

  it("uses exponential backoff with jitter for retries", async () => {
    const sleep = vi.spyOn(global, "setTimeout").mockImplementation((cb, ms) => {
      expect(ms).toBeGreaterThanOrEqual(1000);
      cb();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });

    mockFetch
      .mockResolvedValueOnce(createMockResponse(false, 503, {}, {}))
      .mockResolvedValueOnce(createMockResponse(false, 503, {}, {}))
      .mockResolvedValueOnce(createMockResponse(true, 200, {}, { data: "success" }));

    await githubFetch("https://api.github.com/test", {}, 3);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    sleep.mockRestore();
  });
});

describe("GitHubRateLimitError", () => {
  it("has correct properties", () => {
    const resetAtMs = Date.now() + 60_000;
    const error = new GitHubRateLimitError(resetAtMs, "/test/endpoint");
    expect(error.name).toBe("GitHubRateLimitError");
    expect(error.resetAtMs).toBe(resetAtMs);
    expect(error.endpoint).toBe("/test/endpoint");
    expect(error.message).toContain("/test/endpoint");
    expect(error.message).toContain(new Date(resetAtMs).toISOString());
  });
});

describe("GitHubApiError", () => {
  it("has correct properties", () => {
    const error = new GitHubApiError(404, "/test/endpoint", "Custom message");
    expect(error.name).toBe("GitHubApiError");
    expect(error.status).toBe(404);
    expect(error.endpoint).toBe("/test/endpoint");
    expect(error.message).toBe("Custom message");
  });

  it("uses default message when not provided", () => {
    const error = new GitHubApiError(500, "/test/endpoint");
    expect(error.message).toBe("GitHub API error 500 for /test/endpoint");
  });
});