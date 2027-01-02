import { describe, it, expect, vi } from "vitest";
import { triageWithSLM, buildTriageInput } from "./slm-triage.js";
import { warn } from "./logger.js";

vi.mock("./logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

const ISSUE = {
  title: "Add a way to escape special characters in repo names",
  labels: ["good first issue"],
  body: "Repo names with `+` get URL-encoded incorrectly. Should fix the encoding pass.",
};

function mockFetchOk(body: unknown): typeof fetch {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

describe("triageWithSLM", () => {
  it("returns null when no model is configured", async () => {
    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "" },
    );
    expect(result).toBeNull();
  });

  it("returns the parsed SLM result on a valid response", async () => {
    const fetchImpl = mockFetchOk({
      message: {
        content: JSON.stringify({
          decision: "pursue",
          confidence: "high",
          reasons: ["small scope", "clear acceptance"],
        }),
      },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toEqual({
      decision: "pursue",
      confidence: "high",
      reasons: ["small scope", "clear acceptance"],
      modelVersion: "gemma4:e4b",
    });
  });

  it("returns null when Ollama returns a non-200 status", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("server error", { status: 500 }),
    ) as unknown as typeof fetch;

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when fetch rejects (e.g. connection refused)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when the response body is not valid JSON", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("not valid json", { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when the model content is not parseable JSON (schema enforcement disagreement)", async () => {
    const fetchImpl = mockFetchOk({
      message: { content: "this is not json" },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when decision is outside the allowed enum", async () => {
    const fetchImpl = mockFetchOk({
      message: {
        content: JSON.stringify({
          decision: "maybe", // invalid
          confidence: "low",
          reasons: ["unsure"],
        }),
      },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when reasons is empty", async () => {
    const fetchImpl = mockFetchOk({
      message: {
        content: JSON.stringify({
          decision: "skip",
          confidence: "high",
          reasons: [],
        }),
      },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("returns null when reasons has more than three entries", async () => {
    const fetchImpl = mockFetchOk({
      message: {
        content: JSON.stringify({
          decision: "skip",
          confidence: "high",
          reasons: ["a", "b", "c", "d"],
        }),
      },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", fetchImpl },
    );

    expect(result).toBeNull();
  });

  it("posts to the configured host", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                decision: "skip",
                confidence: "low",
                reasons: ["x"],
              }),
            },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", host: "http://192.168.1.20:11434", fetchImpl },
    );

    expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      "http://192.168.1.20:11434/api/chat",
    );
  });

  it("uses the default host when host is an empty string", async () => {
    const fetchImpl = mockFetchOk({
      message: {
        content: JSON.stringify({
          decision: "pursue",
          confidence: "high",
          reasons: ["clear scope"],
        }),
      },
    });

    const result = await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "gemma4:e4b", host: "", fetchImpl },
    );

    expect(result).toEqual({
      decision: "pursue",
      confidence: "high",
      reasons: ["clear scope"],
      modelVersion: "gemma4:e4b",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/chat",
      expect.anything(),
    );
  });

  it.each(["http://127.0.0.1:11434/", "http://127.0.0.1:11434//"])(
    "drops trailing slashes from the host %s (#440)",
    async (host) => {
      const fetchImpl = vi.fn(async () => new Response("{}"));
      await triageWithSLM(
        { issue: ISSUE, linkedPRExists: false },
        { model: "m", host, fetchImpl },
      );
      expect(fetchImpl).toHaveBeenCalledWith(
        "http://127.0.0.1:11434/api/chat",
        expect.anything(),
      );
    },
  );

  it("warns once per host and model when triage fails (#440)", async () => {
    vi.mocked(warn).mockClear();
    const fetchImpl = vi.fn(async () => new Response("", { status: 404 }));
    for (const model of ["missing-a", "missing-a", "missing-b"]) {
      await triageWithSLM(
        { issue: ISSUE, linkedPRExists: false },
        { model, fetchImpl },
      );
    }
    expect(vi.mocked(warn).mock.calls.map((c) => c[1])).toEqual([
      expect.stringContaining(
        '"missing-a" at http://127.0.0.1:11434 failed: HTTP 404',
      ),
      expect.stringContaining('"missing-b"'),
    ]);
  });

  it("includes the configured model in the request body", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                decision: "skip",
                confidence: "low",
                reasons: ["x"],
              }),
            },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    await triageWithSLM(
      { issue: ISSUE, linkedPRExists: false },
      { model: "qwen3:4b", fetchImpl },
    );

    const body = JSON.parse(
      (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0][1].body,
    );
    expect(body.model).toBe("qwen3:4b");
    expect(body.format).toBeDefined();
    expect(body.options.temperature).toBe(0.1);
  });
});

describe("buildTriageInput", () => {
  it("flattens issue and linkedPR existence into prompt input", () => {
    const result = buildTriageInput({
      issue: { title: "T", labels: ["L"], body: "B" } as Parameters<
        typeof buildTriageInput
      >[0]["issue"],
      linkedPR: {
        number: 1,
        author: "x",
        state: "open",
        merged: false,
        url: "https://x",
      },
    });
    expect(result).toEqual({
      issue: { title: "T", labels: ["L"], body: "B" },
      linkedPRExists: true,
    });
  });

  it("sets linkedPRExists to false when null", () => {
    const result = buildTriageInput({
      issue: { title: "T", labels: [], body: "" } as Parameters<
        typeof buildTriageInput
      >[0]["issue"],
      linkedPR: null,
    });
    expect(result.linkedPRExists).toBe(false);
  });
});

describe("isAllowedTriageHost (#300)", () => {
  it("allows localhost, loopback, and private-range hosts", async () => {
    const { isAllowedTriageHost } = await import("./slm-triage.js");
    for (const host of [
      "http://localhost:11434",
      "http://127.0.0.1:11434",
      "https://10.0.0.5:11434",
      "http://192.168.1.20:11434",
      "http://172.16.0.1:11434",
      "http://[::1]:11434",
      "http://ollama-box:11434",
      "http://my-server.local:11434",
    ]) {
      expect(isAllowedTriageHost(host), host).toBe(true);
    }
  });

  it("rejects public hosts, bad schemes, and junk", async () => {
    const { isAllowedTriageHost } = await import("./slm-triage.js");
    for (const host of [
      "http://evil.example.com:11434",
      "https://attacker.io/api",
      "http://8.8.8.8:11434",
      "http://172.32.0.1:11434",
      "ftp://127.0.0.1:11434",
      "file:///etc/passwd",
      "not a url",
      "",
    ]) {
      expect(isAllowedTriageHost(host), host).toBe(false);
    }
  });

  it("triageWithSLM fails open (null) on a disallowed host without fetching", async () => {
    const { triageWithSLM } = await import("./slm-triage.js");
    const fetchImpl = vi.fn();
    const result = await triageWithSLM(
      {
        title: "t",
        body: "b",
        labels: [],
        linkedPRExists: false,
      },
      {
        model: "gemma",
        host: "http://evil.example.com",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(result).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
