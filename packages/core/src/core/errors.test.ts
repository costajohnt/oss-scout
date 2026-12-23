import { describe, it, expect } from "vitest";
import {
  OssScoutError,
  ConfigurationError,
  ValidationError,
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  resolveErrorCode,
} from "./errors.js";

function withStatus(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

describe("Custom Error Hierarchy", () => {
  describe("OssScoutError", () => {
    it("has correct name, code, and message", () => {
      const err = new OssScoutError("base error", "TEST_CODE");
      expect(err.name).toBe("OssScoutError");
      expect(err.code).toBe("TEST_CODE");
      expect(err.message).toBe("base error");
    });

    it("is an instance of Error", () => {
      const err = new OssScoutError("test", "TEST");
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(OssScoutError);
    });
  });

  describe("ConfigurationError", () => {
    it("has correct name, code, and message", () => {
      const err = new ConfigurationError("missing config");
      expect(err.name).toBe("ConfigurationError");
      expect(err.code).toBe("CONFIGURATION_ERROR");
      expect(err.message).toBe("missing config");
    });

    it("is an instance of OssScoutError and Error", () => {
      const err = new ConfigurationError("test");
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(OssScoutError);
      expect(err).toBeInstanceOf(ConfigurationError);
    });
  });

  describe("ValidationError", () => {
    it("has correct name, code, and message", () => {
      const err = new ValidationError("invalid URL");
      expect(err.name).toBe("ValidationError");
      expect(err.code).toBe("VALIDATION_ERROR");
      expect(err.message).toBe("invalid URL");
    });

    it("is an instance of OssScoutError and Error", () => {
      const err = new ValidationError("test");
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(OssScoutError);
      expect(err).toBeInstanceOf(ValidationError);
    });
  });

  describe("instanceof checks across hierarchy", () => {
    it("all error types are instances of Error", () => {
      const errors = [
        new OssScoutError("test", "TEST"),
        new ConfigurationError("test"),
        new ValidationError("test"),
      ];
      for (const err of errors) {
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(OssScoutError);
      }
    });

    it("subtypes are not instances of each other", () => {
      const configErr = new ConfigurationError("test");
      const validationErr = new ValidationError("test");

      expect(configErr).not.toBeInstanceOf(ValidationError);
      expect(validationErr).not.toBeInstanceOf(ConfigurationError);
    });
  });
});

describe("errorMessage", () => {
  it("extracts message from Error instances", () => {
    expect(errorMessage(new Error("something broke"))).toBe("something broke");
  });

  it("extracts message from custom error subclasses", () => {
    expect(errorMessage(new ValidationError("bad input"))).toBe("bad input");
  });

  it("converts string to string", () => {
    expect(errorMessage("string error")).toBe("string error");
  });

  it('converts null to "null"', () => {
    expect(errorMessage(null)).toBe("null");
  });

  it('converts undefined to "undefined"', () => {
    expect(errorMessage(undefined)).toBe("undefined");
  });

  it("converts number to string", () => {
    expect(errorMessage(42)).toBe("42");
  });
});

describe("getHttpStatusCode", () => {
  it("extracts numeric status from error-like objects", () => {
    expect(getHttpStatusCode({ status: 404 })).toBe(404);
    expect(getHttpStatusCode({ status: 500, message: "fail" })).toBe(500);
  });

  it("returns undefined for non-numeric status", () => {
    expect(getHttpStatusCode({ status: "not a number" })).toBeUndefined();
  });

  it("returns undefined for NaN and Infinity status", () => {
    expect(getHttpStatusCode({ status: NaN })).toBeUndefined();
    expect(getHttpStatusCode({ status: Infinity })).toBeUndefined();
  });

  it("returns undefined for objects without status", () => {
    expect(getHttpStatusCode(new Error("no status"))).toBeUndefined();
    expect(getHttpStatusCode({ code: 404 })).toBeUndefined();
  });

  it("returns undefined for null and undefined", () => {
    expect(getHttpStatusCode(null)).toBeUndefined();
    expect(getHttpStatusCode(undefined)).toBeUndefined();
  });

  it("returns undefined for primitives", () => {
    expect(getHttpStatusCode("string")).toBeUndefined();
    expect(getHttpStatusCode(42)).toBeUndefined();
  });
});

describe("isRateLimitError", () => {
  it.each([
    [429, "anything", true],
    [403, "API rate limit exceeded", true],
    [403, "You have exceeded a secondary rate limit", true],
    [403, "You have triggered an abuse detection mechanism", true],
    [403, "Forbidden: resource not accessible", false],
    [500, "Internal server error", false],
  ])("status %s with message %j classifies as %s", (status, msg, expected) => {
    expect(isRateLimitError(withStatus(msg, status))).toBe(expected);
  });

  it("returns false for an error with no status", () => {
    expect(isRateLimitError(new Error("no status at all"))).toBe(false);
  });

  it("classifies a status-less GraphQL RATE_LIMITED response error", () => {
    const err = Object.assign(new Error("API rate limit exceeded"), {
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    });
    expect(isRateLimitError(err)).toBe(true);
    expect(() => rethrowIfFatal(err)).toThrow();
  });

  it("does not treat other GraphQL errors as rate limits", () => {
    const err = Object.assign(new Error("Could not resolve"), {
      errors: [{ type: "NOT_FOUND" }],
    });
    expect(isRateLimitError(err)).toBe(false);
  });

  it("classifies the error @octokit/plugin-throttling throws for a GraphQL rate limit (errors under .data)", () => {
    // The plugin rethrows the response body as `.data`: no top-level
    // `errors`, no `status`.
    const err = Object.assign(new Error("GraphQL Rate Limit Exceeded"), {
      response: { status: 200, headers: {}, data: {} },
      data: { data: { r0: null }, errors: [{ type: "RATE_LIMITED" }] },
    });
    expect(isRateLimitError(err)).toBe(true);
    expect(() => rethrowIfFatal(err)).toThrow();
  });

  it("does not treat an error whose .data.errors has only other types as a rate limit", () => {
    const err = Object.assign(new Error("Could not resolve"), {
      data: { data: { r0: null }, errors: [{ type: "NOT_FOUND" }] },
    });
    expect(isRateLimitError(err)).toBe(false);
  });
});

describe("resolveErrorCode", () => {
  it("returns CONFIGURATION for ConfigurationError", () => {
    expect(resolveErrorCode(new ConfigurationError("missing setup"))).toBe(
      "CONFIGURATION",
    );
  });

  it("returns VALIDATION for ValidationError", () => {
    expect(resolveErrorCode(new ValidationError("bad url"))).toBe("VALIDATION");
  });

  it("returns AUTH_REQUIRED for 401 status", () => {
    const err = Object.assign(new Error("Unauthorized"), { status: 401 });
    expect(resolveErrorCode(err)).toBe("AUTH_REQUIRED");
  });

  it("returns RATE_LIMITED for 429 status", () => {
    const err = Object.assign(new Error("Too many requests"), { status: 429 });
    expect(resolveErrorCode(err)).toBe("RATE_LIMITED");
  });

  it("returns RATE_LIMITED for 403 with rate limit message", () => {
    const err = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
    });
    expect(resolveErrorCode(err)).toBe("RATE_LIMITED");
  });

  it("returns RATE_LIMITED for 403 with abuse detection message", () => {
    const err = Object.assign(
      new Error("You have triggered an abuse detection mechanism"),
      {
        status: 403,
      },
    );
    expect(resolveErrorCode(err)).toBe("RATE_LIMITED");
  });

  it("returns RATE_LIMITED for the GraphQL limit, which carries no HTTP status (#431)", () => {
    const err = Object.assign(new Error("GraphQL Rate Limit Exceeded"), {
      data: { errors: [{ type: "RATE_LIMITED" }] },
    });
    expect(resolveErrorCode(err)).toBe("RATE_LIMITED");
  });

  it("returns AUTH_REQUIRED for 403 without rate limit message", () => {
    const err = Object.assign(new Error("Resource not accessible"), {
      status: 403,
    });
    expect(resolveErrorCode(err)).toBe("AUTH_REQUIRED");
  });

  it("returns NOT_FOUND for 404 status", () => {
    const err = Object.assign(new Error("Not Found"), { status: 404 });
    expect(resolveErrorCode(err)).toBe("NOT_FOUND");
  });

  it("returns NETWORK for connection errors", () => {
    expect(
      resolveErrorCode(new Error("getaddrinfo ENOTFOUND api.github.com")),
    ).toBe("NETWORK");
    expect(resolveErrorCode(new Error("connect ECONNREFUSED"))).toBe("NETWORK");
    expect(resolveErrorCode(new Error("connect ETIMEDOUT"))).toBe("NETWORK");
    expect(resolveErrorCode(new Error("fetch failed"))).toBe("NETWORK");
  });

  it("returns UNKNOWN for unrecognized errors", () => {
    expect(resolveErrorCode(new Error("something unexpected"))).toBe("UNKNOWN");
    expect(resolveErrorCode("string error")).toBe("UNKNOWN");
    expect(resolveErrorCode(42)).toBe("UNKNOWN");
    expect(resolveErrorCode(null)).toBe("UNKNOWN");
  });
});
