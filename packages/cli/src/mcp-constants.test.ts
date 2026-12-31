import { expect, test } from "bun:test";

import { EXIT_CODES, resolveMcpErrorCodeExit } from "./mcp-constants.js";

test("an active legal hold uses the conflict exit class", () => {
  expect(resolveMcpErrorCodeExit("legal_hold_active")).toBe(
    EXIT_CODES.conflict,
  );
});

test.each([
  "upstream_unavailable",
  "public_read_timeout",
  "search_index_unavailable",
])("%s uses the server exit class", (code) => {
  expect(resolveMcpErrorCodeExit(code)).toBe(EXIT_CODES.server);
});

test("admission refusals distinguish retryable failures from operator action", () => {
  expect(resolveMcpErrorCodeExit("action_period_exhausted")).toBe(
    EXIT_CODES.usageLimited,
  );
  expect(resolveMcpErrorCodeExit("action_not_enabled")).toBe(
    EXIT_CODES.featureDisabled,
  );
  expect(resolveMcpErrorCodeExit("action_concurrency_busy")).toBe(
    EXIT_CODES.server,
  );
  expect(resolveMcpErrorCodeExit("limiter_store_unavailable")).toBe(
    EXIT_CODES.server,
  );
});

test.each([
  "properties_limit_reached",
  "playbook_scope_unresolved",
  "playbook_document_type_renamed",
  "file_property_type_immutable",
  "property_option_in_use",
])(
  "%s is an issue code; its validation envelope remains correctable",
  (code) => {
    expect(resolveMcpErrorCodeExit(code)).toBeUndefined();
    expect(resolveMcpErrorCodeExit("validation_error")).toBe(
      EXIT_CODES.validation,
    );
  },
);
