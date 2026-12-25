import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { factoriesWhere } from "@/api/lib/safe-handler-factories";

import {
  isCaseLawPublicReadModule,
  isSchemaModule,
} from "../../../../../.oxlint-plugins/public-case-law-db-boundary.ts";

const REPOSITORY_ROOT = path.join(import.meta.dir, "../../../../..");

const readRootFixture = (relativePath: string) =>
  readFileSync(path.join(REPOSITORY_ROOT, relativePath), "utf-8");

describe("facts the lint rules share with the application", () => {
  test("public case-law boundary recognizes schema modules by repo-relative id", () => {
    const schemaFile = path.join(
      REPOSITORY_ROOT,
      "apps/api/src/db/schema/case-law",
    );

    expect(isSchemaModule("apps/api/src/db/schema")).toBe(true);
    expect(isSchemaModule("apps/api/src/db/schema/case-law")).toBe(true);
    expect(
      isSchemaModule(path.join(REPOSITORY_ROOT, "apps/api/src/db/schema")),
    ).toBe(true);
    expect(isSchemaModule(schemaFile)).toBe(true);
    expect(isSchemaModule("apps/api/src/db/schema-helpers")).toBe(false);
    expect(
      isSchemaModule(path.join(REPOSITORY_ROOT, "apps/api/src/db/root")),
    ).toBe(false);
    expect(
      isSchemaModule(
        path.join(path.dirname(REPOSITORY_ROOT), "apps/api/src/db/schema"),
      ),
    ).toBe(false);
    expect(isSchemaModule(null)).toBe(false);
  });
  test("a module is a public case-law read once it imports the public connection", () => {
    const module = "apps/api/src/handlers/case-law/decisions/read.ts";
    expect(
      isCaseLawPublicReadModule(
        module,
        new Set(["apps/api/src/lib/case-law-public-read-db"]),
      ),
    ).toBe(true);
    expect(isCaseLawPublicReadModule(module, new Set())).toBe(false);
  });

  test("public route files are refused every handler factory with a signed-in context", () => {
    // oxlint.config.ts bans this list; oxlint-public-import-boundaries.test.ts
    // lints a public route file with it.
    expect(
      factoriesWhere(({ context }) => context !== "anonymous").toSorted(),
    ).toEqual([
      "createSafeHandler",
      "createSafeRootHandler",
      "createSafeSessionHandler",
      "createSafeTokenHandler",
    ]);
  });

  test("the redacted-log-key rule pins the logger's own denylist", async () => {
    // The plugin cannot import application code, so it carries a copy of
    // the pattern. Hold the copy equal to the source of truth, or the rule
    // would accept a key the sanitizer drops (or the reverse).
    // Compared as source text: importing the plugin would pull the plugin
    // folder into this package's type program.
    const { SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN: policy } =
      await import("@/api/lib/observability/log-attribute-policy");
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a plugin cannot import application code, and importing the plugin here would pull its folder into this package's type program
    const pluginSource = readRootFixture(
      ".oxlint-plugins/no-redacted-log-attribute-key.ts",
    );

    expect(pluginSource).toContain(
      `export const SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN =\n  /${policy.source}/${policy.flags};`,
    );
  });
  test("the redacted-log-key rule pins the reviewed failure context keys", async () => {
    // Same copy, same reason: the rule rejects a context key the failure
    // owner would drop, so its list must be the owner's list.
    const { FAILURE_CONTEXT_KEYS } =
      await import("@/api/lib/observability/observe-failure");
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a plugin cannot import application code, and importing the plugin here would pull its folder into this package's type program
    const pluginSource = readRootFixture(
      ".oxlint-plugins/no-redacted-log-attribute-key.ts",
    );
    const listed = FAILURE_CONTEXT_KEYS.map((key) => `  "${key}",`).join("\n");

    expect(pluginSource).toContain(
      `export const FAILURE_CONTEXT_KEYS = [\n${listed}\n];`,
    );
  });
  test("no reviewed failure context key is one the logger drops", async () => {
    const { FAILURE_CONTEXT_KEYS } =
      await import("@/api/lib/observability/observe-failure");
    const { SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN } =
      await import("@/api/lib/observability/log-attribute-policy");

    expect(
      FAILURE_CONTEXT_KEYS.filter((key) =>
        SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN.test(key),
      ),
    ).toEqual([]);
  });
});
