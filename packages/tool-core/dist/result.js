/** Builds the error branch of a ToolResult. Pure. */
export function fail(code, message, extra = {}) {
    return { ok: false, error: { code, message, ...extra } };
}
