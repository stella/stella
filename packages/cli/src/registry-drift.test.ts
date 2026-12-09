import { describe, expect, test } from "bun:test";

import { generatedRouteMap } from "./generated/route-map.js";
import type { RegistryDelta } from "./registry-cache.js";
import { removedCommandError } from "./registry-drift.js";
import { commandUnavailableMessage } from "./unavailable-command.js";

const delta = (over: Partial<RegistryDelta> = {}): RegistryDelta => ({
  added: [],
  removed: [],
  changed: [],
  ...over,
});

describe("removedCommandError", () => {
  test("names the command and its missing tool", () => {
    const message = removedCommandError({
      argv: ["matter", "list", "--json"],
      baked: generatedRouteMap,
      delta: delta({ removed: ["list_matters"] }),
    });
    expect(message).toBe(
      `${commandUnavailableMessage({ type: "unknown-to-server", command: "matter list" })}\n`,
    );
  });

  for (const access of ["read", "write"] as const) {
    test(`a ${access} capability depends only on its executor`, () => {
      const leaf = {
        kind: "capability-leaf",
        spec: {
          commandPath: ["operation"],
          capabilityId: "a.operation",
          access,
          flags: [],
          inputOnly: [],
          paginated: false,
          destructive: false,
          inputSchema: { type: "object" },
        },
      } as const;
      const baked = { kind: "route", children: { operation: leaf } } as const;
      const removed = `${access}_capability`;
      expect(
        removedCommandError({
          argv: ["operation"],
          baked,
          delta: delta({ removed: [removed] }),
        }),
      ).toContain("unknown");
      expect(
        removedCommandError({
          argv: ["operation"],
          baked,
          delta: delta({
            removed: [
              access === "read" ? "write_capability" : "read_capability",
            ],
          }),
        }),
      ).toBeUndefined();
    });
  }

  test("drift that does not touch this command stays silent", () => {
    expect(
      removedCommandError({
        argv: ["matter", "list"],
        baked: generatedRouteMap,
        delta: delta({ removed: ["save_clause"], changed: ["list_matters"] }),
      }),
    ).toBeUndefined();
    expect(
      removedCommandError({
        argv: ["matter"],
        baked: generatedRouteMap,
        delta: delta({ removed: ["list_matters"] }),
      }),
    ).toBeUndefined();
  });

  test("a validated live schema change does not imply protocol incompatibility", () => {
    expect(
      removedCommandError({
        argv: ["matter", "list"],
        baked: generatedRouteMap,
        delta: delta({ changed: ["list_matters"] }),
      }),
    ).toBeUndefined();
  });

  test("an unknown command path is stricli's to report, not this", () => {
    expect(
      removedCommandError({
        argv: ["nonsense", "list"],
        baked: generatedRouteMap,
        delta: delta({ removed: ["list_matters"] }),
      }),
    ).toBeUndefined();
  });
});

test("inherited object properties never resolve as retired command bindings", () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    expect(
      removedCommandError({
        argv: [name],
        baked: generatedRouteMap,
        delta: { added: [], changed: [], removed: ["list_matters"] },
      }),
    ).toBeUndefined();
  }
});
