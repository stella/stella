import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";

import { browserOperations } from "@stll/api-contract/operations";

import { apiRoutes } from "@/api/api-routes";

test("each browser contract owns exactly one mounted operation and its schemas", () => {
  const keys = new Set<string>();
  for (const operation of browserOperations) {
    const { method, path } = operation;
    const key = `${method} ${path}`;
    expect(keys.has(key), key).toBe(false);
    keys.add(key);
    const matches = apiRoutes.filter(
      (entry) => entry.method === method && entry.path === path,
    );
    expect(matches, key).toHaveLength(1);
    const [mounted] = matches;
    ok(mounted, key);
    const { config } = mounted.definition;
    const declared: Readonly<Record<string, unknown>> = operation;
    for (const slot of [
      "params",
      "query",
      "body",
      "headers",
      "response",
      "responseMediaType",
      "encodeJsonFile",
    ] as const) {
      expect(Object.is(config[slot], declared[slot]), `${key} ${slot}`).toBe(
        true,
      );
    }
    if ("transport" in operation) {
      expect(config["transport"], key).toMatchObject(operation.transport);
    }
    const names = path
      .split("/")
      .filter((segment) => segment.startsWith(":"))
      .map((segment) => segment.slice(1));
    expect(new Set(names).size, key).toBe(names.length);
    expect(
      new Set(
        "params" in operation ? Object.keys(operation.params.entries) : [],
      ),
      key,
    ).toEqual(new Set(names));
  }
});
