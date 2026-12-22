/**
 * Rate-limit handling of the real Octokit with both plugins, only fetch
 * stubbed (#436). github.test.ts mocks the plugins, so it cannot see which of
 * them retries.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { getOctokit } from "./github.js";
import { resolveErrorCode } from "./errors.js";

vi.mock("./logger.js", () => ({ warn: vi.fn(), debug: vi.fn() }));

function stubFetch(
  status: number,
  headers: Record<string, string>,
  body: object,
) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const inSeconds = (s: number) => String(Math.floor(Date.now() / 1000) + s);
const spent = () => ({
  "x-ratelimit-remaining": "0",
  "x-ratelimit-reset": inSeconds(3000),
});
const octokit = getOctokit("rate-limit-token");
const rest = () => octokit.request("GET /repos/o/r");
const graphql = () => octokit.graphql("query { viewer { login } }");

describe("a rate limit with a distant reset", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["403", 403, spent, { message: "API rate limit exceeded" }, rest, 50],
    ["429", 429, spent, { message: "API rate limit exceeded" }, rest, 50],
    [
      "secondary 429",
      429,
      () => ({ "retry-after": "600" }),
      { message: "You have exceeded a secondary rate limit" },
      rest,
      10,
    ],
    [
      "GraphQL 200",
      200,
      spent,
      { data: null, errors: [{ type: "RATE_LIMITED", message: "limit" }] },
      graphql,
      50,
    ],
    [
      "GraphQL 200 in the form the throttling plugin does not know",
      200,
      spent,
      {
        errors: [
          {
            type: "RATE_LIMIT",
            code: "graphql_rate_limit",
            message: "API rate limit already exceeded for user ID 1.",
          },
        ],
      },
      graphql,
      50,
    ],
  ] as const)(
    "%s: fails after one request and names the reset time",
    async (_name, status, headers, body, call, minutes) => {
      const fetchMock = stubFetch(status, headers(), body);
      const err = await call().then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err?.message).toMatch(
        new RegExp(`resets at \\d\\d:\\d\\d:\\d\\d \\(in ${minutes} min\\)`),
      );
      expect(resolveErrorCode(err)).toBe("RATE_LIMITED");
    },
  );

  it("leaves other errors alone", async () => {
    stubFetch(403, {}, { message: "Resource not accessible" });
    const err = await rest().catch((e: unknown) => e as Error);
    expect((err as Error).message).toMatch(/^Resource not accessible/);
  });
});
