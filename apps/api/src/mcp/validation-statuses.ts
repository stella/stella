/**
 * The HTTP statuses a handler refusal without a code answers as
 * `validation_error`. Dependency-free so the ratchet census of refusals that
 * name no field reads the same list the MCP classification uses.
 */
export const VALIDATION_ERROR_STATUSES = [400, 413, 422] as const;
