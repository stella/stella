import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  isObjectLiteralProperty,
  type ObjectExpression,
  type ObjectProperty,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { TABLE_RETENTION } from "@/api/db/retention";

import { collectRetentionWrites } from "./registration-retention-census";

const apiRoot = path.resolve(import.meta.dirname, "../../..");
const repoRoot = path.resolve(apiRoot, "../..");

const exemptRouteFiles = () => {
  const config = parseSource(
    "oxlint.config.ts",
    readFileSync(path.join(repoRoot, "oxlint.config.ts"), "utf-8"),
  );
  const keyText = (property: Pick<ObjectProperty, "key">) =>
    config.sourceText.slice(property.key.start, property.key.end);
  const entry = (node: ObjectExpression, name: string) =>
    node.properties.find(
      (property): property is ObjectProperty =>
        isObjectLiteralProperty(property, node) &&
        !property.shorthand &&
        !property.method &&
        !property.computed &&
        keyText(property) === name,
    );
  const files: string[] = [];
  walk(config.program, (node) => {
    if (node.type !== "ObjectExpression") {
      return;
    }
    const rules = entry(node, "rules");
    if (rules?.value.type !== "ObjectExpression") {
      return;
    }
    const exempt = rules.value.properties.some(
      (property) =>
        property.type === "Property" &&
        !property.shorthand &&
        !property.computed &&
        property.key.type === "Literal" &&
        property.key.value ===
          "require-safe-route-handlers/require-safe-route-handlers" &&
        property.value.type === "Literal" &&
        property.value.value === "off",
    );
    const paths = exempt ? entry(node, "files") : undefined;
    if (paths?.value.type !== "ArrayExpression") {
      return;
    }
    for (const item of paths.value.elements) {
      if (
        item?.type === "Literal" &&
        typeof item.value === "string" &&
        item.value.startsWith("apps/api/src/handlers/")
      ) {
        files.push(item.value.slice("apps/api/".length));
      }
    }
  });
  return files;
};

describe("handler retention declarations", () => {
  test("every collected table has a declaration", () => {
    for (const declaration of Object.values(TABLE_RETENTION)) {
      if ("boundedBy" in declaration) {
        expect(declaration.boundedBy.trim()).not.toBe("");
        continue;
      }
      expect(declaration.ttlColumn.trim()).not.toBe("");
      expect(declaration.sweeper.trim()).not.toBe("");
    }
    const names = new Set<string>();
    for (const name of new Bun.Glob("src/**/*.{ts,tsx}").scanSync({
      cwd: apiRoot,
    })) {
      if (
        name.includes("/tests/") ||
        name.endsWith(".test.ts") ||
        name.endsWith(".test.tsx")
      ) {
        continue;
      }
      names.add(name);
    }
    const routes = exemptRouteFiles();
    expect(routes.length).toBeGreaterThan(0);
    const result = collectRetentionWrites({
      sources: {
        has: (name) => names.has(name),
        get: (name) =>
          names.has(name)
            ? readFileSync(path.join(apiRoot, name), "utf-8")
            : undefined,
      },
      roots: [...names].filter((name) => name.startsWith("src/handlers/")),
      routeFiles: routes,
      declarations: new Set(Object.keys(TABLE_RETENTION)),
    });
    expect(result.tables).toContain("agent_registration");
    expect(result.issues).toEqual([]);
  });

  test("follows imported callbacks and table aliases", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/routes.ts",
          'import { callback } from "./callback"; router.post(PATH, callback);',
        ],
        [
          "src/handlers/callback.ts",
          'import { records as target } from "../db/schema"; export const callback = () => db.insert(target).values({});',
        ],
        ["src/db/schema.ts", 'export const records = pgTable("records", {});'],
      ]),
      roots: ["src/handlers/routes.ts"],
      routeFiles: ["src/handlers/routes.ts"],
      declarations: new Set(["records"]),
    });
    expect(result).toEqual({ tables: ["records"], issues: [] });
  });

  test("requires a declaration for a new table", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'const records = pgTable("records", {}); createSafePublicHandler({}, () => db.insert(records).values({}));',
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.tables).toEqual(["records"]);
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: missing retention declaration for records",
    ]);
  });

  test("finds a factory that arrives through a default import", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'import publicHandler from "./factory"; const records = pgTable("records", {}); publicHandler({}, () => db.insert(records).values({}));',
        ],
        [
          "src/handlers/factory.ts",
          "const alias = createSafePublicHandler; export default alias;",
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: missing retention declaration for records",
    ]);
  });

  test.each([
    {
      where: "in a call",
      source:
        "createSafePublic\\u0048andler({}, () => db.insert(records).values({}));",
    },
    {
      where: "in an import",
      source:
        'import { "createSafePublic\\x48andler" as handler } from "api"; handler({}, () => db.insert(records).values({}));',
    },
  ])("finds a factory whose name holds an escape $where", ({ source }) => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          `const records = pgTable("records", {}); ${source}`,
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: missing retention declaration for records",
    ]);
  });

  test("requires resolvable table targets", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          "createSafeTokenHandler({}, () => db.insert(selectTable()).values({}));",
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: unresolved insert target selectTable()",
    ]);
  });

  test("excludes session callbacks and retains other callbacks", () => {
    const cases = [
      {
        route: "router.guard({ validateSession: true }).post(PATH, callback)",
        tables: [],
      },
      {
        route: "router.post(PATH, callback, { validateAuth: true })",
        tables: [],
      },
      {
        route:
          "router.guard({ validateAuth: true }).guard({ validateAuth: false }).post(PATH, callback)",
        tables: ["records"],
      },
      {
        route:
          "router.guard({ validateAuth: true }).post(PATH, callback, { validateAuth: false })",
        tables: ["records"],
      },
    ];
    for (const { route, tables } of cases) {
      const result = collectRetentionWrites({
        sources: new Map([
          [
            "src/handlers/routes.ts",
            `const records = pgTable("records", {}); const callback = () => db.insert(records); ${route};`,
          ],
        ]),
        roots: ["src/handlers/routes.ts"],
        routeFiles: ["src/handlers/routes.ts"],
        declarations: new Set(["records"]),
      });
      expect(result).toEqual({ tables, issues: [] });
    }
  });

  test("follows reexports and aliased public factories", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        ["src/handlers/routes.ts", 'export { route } from "./route-core";'],
        [
          "src/handlers/route-core.ts",
          'import { callback } from "./callback"; export const route = router.post(PATH, callback);',
        ],
        [
          "src/handlers/callback.ts",
          'import { records } from "../db/schema"; export const callback = () => db.insert(records);',
        ],
        [
          "src/handlers/public.ts",
          'import { createSafePublicHandler as createPublic } from "external"; import { records } from "../db/schema"; createPublic({}, () => db.insert(records));',
        ],
        ["src/db/schema.ts", 'export { rows as records } from "./tables";'],
        ["src/db/tables.ts", 'export const rows = pgTable("records", {});'],
      ]),
      roots: ["src/handlers/routes.ts", "src/handlers/public.ts"],
      routeFiles: ["src/handlers/routes.ts"],
      declarations: new Set(["records"]),
    });
    expect(result).toEqual({ tables: ["records"], issues: [] });
  });

  test("requires resolvable repository imports", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'import { callback } from "./missing"; createSafePublicHandler({}, callback);',
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts:callback: unresolved import",
    ]);
  });

  test.each(["file", "json", "text"])(
    "treats %s loader imports as data while following the callback's writes",
    (loader) => {
      const result = collectRetentionWrites({
        sources: new Map([
          [
            "src/handlers/fixture.ts",
            'import { callback } from "./helpers"; createSafePublicHandler({}, callback);',
          ],
          [
            "src/handlers/helpers.ts",
            `import asset from "./asset.svg" with { type: "${loader}" }; import { records } from "../db/schema"; export const callback = () => { render(asset); return db.insert(records); };`,
          ],
          [
            "src/db/schema.ts",
            'export const records = pgTable("records", {});',
          ],
        ]),
        roots: ["src/handlers/fixture.ts"],
        routeFiles: [],
        declarations: new Set(),
      });
      expect(result).toEqual({
        tables: ["records"],
        issues: [
          "src/handlers/helpers.ts: missing retention declaration for records",
        ],
      });
    },
  );

  test("follows namespace helpers and callback aliases", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'import * as helpers from "./helpers"; const callback = helpers.callback; createSafePublicHandler({}, callback);',
        ],
        [
          "src/handlers/helpers.ts",
          'import * as tables from "../db/schema"; export const callback = () => store.write(); const store = { write: () => db.insert(tables.records) };',
        ],
        ["src/db/schema.ts", 'export const records = pgTable("records", {});'],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(["records"]),
    });
    expect(result).toEqual({ tables: ["records"], issues: [] });
  });

  test("requires declarations for SQL insert targets", () => {
    const interpolationStart = "$";
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          `createSafePublicHandler({}, () => db.execute(sql\`INSERT INTO records (id) VALUES (${interpolationStart}{value})\`));`,
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result).toEqual({
      tables: ["records"],
      issues: [
        "src/handlers/fixture.ts: missing retention declaration for records",
      ],
    });
  });

  test("requires resolvable SQL insert targets", () => {
    const interpolationStart = "$";
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          `createSafePublicHandler({}, () => db.execute(sql\`INSERT INTO ${interpolationStart}{selectTable()} (id) VALUES (${interpolationStart}{value})\`));`,
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: unresolved insert target selectTable()",
    ]);
  });

  test("requires resolvable imported bindings", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'import { callback } from "./helpers"; createSafePublicHandler({}, callback);',
        ],
        ["src/handlers/helpers.ts", "export const ready = true;"],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts:callback: unresolved imported binding",
    ]);
  });

  test("requires resolvable namespace callback selection", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'import * as helpers from "./helpers"; createSafePublicHandler({}, helpers[operation]);',
        ],
        ["src/handlers/helpers.ts", "export const callback = () => undefined;"],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: unresolved namespace access helpers[operation]",
    ]);
  });

  test("requires declarations for raw SQL insert targets", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          'const statement = sql.raw("INSERT INTO records (id) VALUES (1)"); createSafePublicHandler({}, () => db.execute(statement));',
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: missing retention declaration for records",
    ]);
  });

  test("requires resolvable raw SQL commands", () => {
    const result = collectRetentionWrites({
      sources: new Map([
        [
          "src/handlers/fixture.ts",
          "const statement = sql.raw(makeStatement()); createSafePublicHandler({}, () => db.execute(statement));",
        ],
      ]),
      roots: ["src/handlers/fixture.ts"],
      routeFiles: [],
      declarations: new Set(),
    });
    expect(result.issues).toEqual([
      "src/handlers/fixture.ts: unresolved SQL command",
    ]);
  });
});
