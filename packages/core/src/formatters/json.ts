/**
 * JSON output formatter for oss-scout CLI.
 */

import type { ErrorCode } from "../core/errors.js";

interface JsonOutput<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  errorCode?: ErrorCode;
  timestamp: string;
}

/**
 * JSON.stringify replacer for results that leave the library. Drops the
 * CONTRIBUTING.md text kept on vetted candidates for the AI-policy scan: whole
 * files written by strangers cost an agent tokens and can carry prompt
 * injection (#412). The object itself is not changed.
 */
export function omitRawContent(key: string, value: unknown): unknown {
  return key === "rawContent" ? undefined : value;
}

export function formatJsonSuccess<T>(data: T): string {
  const output: JsonOutput<T> = {
    success: true,
    data,
    timestamp: new Date().toISOString(),
  };
  return JSON.stringify(output, omitRawContent, 2);
}

export function formatJsonError(error: string, errorCode?: ErrorCode): string {
  const output: JsonOutput = {
    success: false,
    error,
    errorCode,
    timestamp: new Date().toISOString(),
  };
  return JSON.stringify(output, null, 2);
}
