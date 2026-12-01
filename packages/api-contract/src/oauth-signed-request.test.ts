import { describe, expect, test } from "bun:test";

import { authorizationRequestOf } from "./oauth-signed-request";

describe("authorizationRequestOf", () => {
  test("keeps the client's parameters, repeated ones included, in order", () => {
    const signed = new URLSearchParams([
      ["client_id", "client-123"],
      ["resource", "https://api.example.test/mcp"],
      ["resource", "https://api.example.test/files"],
      ["exp", "1700000000"],
      ["ba_iat", "1699999400000"],
      ["ba_pl", "session-1"],
      ["ba_param", "client_id"],
      ["ba_param", "resource"],
      ["state", "s1"],
      ["sig", "abc123"],
    ]);
    expect([...authorizationRequestOf(signed.toString())]).toEqual([
      ["client_id", "client-123"],
      ["resource", "https://api.example.test/mcp"],
      ["resource", "https://api.example.test/files"],
      ["state", "s1"],
    ]);
  });
});
