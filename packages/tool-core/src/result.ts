import type { Anchor, CriticalRule, ToolErrorCode } from "./schemas.js";

export interface ToolIssue {
  /** Dotted field path, or "" for the root. */
  readonly path: string;
  readonly message: string;
}

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly issues?: readonly ToolIssue[];
  readonly matched_rule?: CriticalRule;
  readonly anchor?: Anchor;
}

export type ToolResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ToolError };

/** Builds the error branch of a ToolResult. Pure. */
export function fail(
  code: ToolErrorCode,
  message: string,
  extra: Partial<Omit<ToolError, "code" | "message">> = {},
): { readonly ok: false; readonly error: ToolError } {
  return { ok: false, error: { code, message, ...extra } };
}
