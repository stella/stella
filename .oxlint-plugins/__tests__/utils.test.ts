import { describe, expect, test } from "bun:test";

import {
  canonicalModuleId,
  everyNode,
  getCalleeName,
  getPropertyName,
  isMemberAccess,
  isTestFile,
  memberPropertyName,
  moduleMatches,
  someNode,
  staticStringValue,
} from "../utils.ts";

const IMPORTER = "apps/api/src/lib/entities/query-entities.ts";

test("subtree search stops at a match, ignores parents and visits shared children once", () => {
  let reads = 0;
  const leaf = { type: "Identifier", range: [2, 3] };
  const branch = {
    type: "ReturnStatement",
    range: [1, 4],
    parent: { type: "BlockStatement", range: [0, 5] },
    get argument() {
      reads += 1;
      return leaf;
    },
  };
  expect(someNode([branch], (node) => node === branch)).toBe(true);
  expect(reads).toBe(0);
  expect(everyNode([branch, branch]).map((node) => node.type)).toEqual([
    branch.type,
    leaf.type,
  ]);
  expect(someNode(branch, (node) => node.type === "BlockStatement")).toBe(
    false,
  );
});

describe("canonicalModuleId", () => {
  test("resolves relative specifiers against the importing file", () => {
    expect(canonicalModuleId("../escape-like", IMPORTER)).toBe(
      "apps/api/src/lib/escape-like",
    );
    expect(canonicalModuleId("./filters.ts", IMPORTER)).toBe(
      "apps/api/src/lib/entities/filters",
    );
  });

  test("expands the api alias from any app", () => {
    expect(canonicalModuleId("@/api/lib/escape-like", IMPORTER)).toBe(
      "apps/api/src/lib/escape-like",
    );
    expect(
      canonicalModuleId("@/api/lib/escape-like", "apps/web/src/a.ts"),
    ).toBe("apps/api/src/lib/escape-like");
  });

  test("expands the app-local alias to the importing app", () => {
    expect(canonicalModuleId("@/lib/fetch", "apps/web/src/routes/a.tsx")).toBe(
      "apps/web/src/lib/fetch",
    );
  });

  test.each([
    "@/api/lib/../mcp/./write-tool-authority.ts",
    "@/api/mcp//write-tool-authority.ts",
    "../../mcp//./write-tool-authority.ts",
  ])("normalizes equivalent repository path spelling %s", (specifier) => {
    expect(canonicalModuleId(specifier, IMPORTER)).toBe(
      "apps/api/src/mcp/write-tool-authority",
    );
  });

  test("normalizes the importing app's alias path", () => {
    expect(
      canonicalModuleId("@/lib/../lib//fetch.ts", "apps/web/src/routes/a.tsx"),
    ).toBe("apps/web/src/lib/fetch");
  });

  test("drops a trailing index and leaves packages alone", () => {
    expect(canonicalModuleId("./db/index.ts", IMPORTER)).toBe(
      "apps/api/src/lib/entities/db",
    );
    expect(canonicalModuleId("nanoid/non-secure", IMPORTER)).toBe(
      "nanoid/non-secure",
    );
  });
});

describe("moduleMatches", () => {
  test("accepts an exact id or a predicate", () => {
    expect(moduleMatches("drizzle-orm", "drizzle-orm", null)).toBe(true);
    expect(moduleMatches("drizzle-orm", "drizzle-orm/pg-core", null)).toBe(
      false,
    );
    expect(
      moduleMatches((id) => id.startsWith("nanoid"), "nanoid/non-secure", null),
    ).toBe(true);
  });

  test("hands a predicate the specifier as written", () => {
    const written = (_id: string, source: string | null) =>
      source === "./tests/index.ts";
    expect(
      moduleMatches(written, "apps/api/src/tests", "./tests/index.ts"),
    ).toBe(true);
    expect(moduleMatches(written, "apps/api/src/tests", null)).toBe(false);
  });
});

describe("isTestFile", () => {
  test("matches test file names and test directories", () => {
    expect(isTestFile("apps/api/src/a.test.ts")).toBe(true);
    expect(isTestFile("apps/api/src/tests/helpers.ts")).toBe(true);
    expect(isTestFile("packages/x/__tests__/a.ts")).toBe(true);
    expect(isTestFile("apps/api/src/latest/a.ts")).toBe(false);
  });
});

describe("memberPropertyName", () => {
  const range: [number, number] = [0, 0];
  const member = (property: object, computed: boolean) => ({
    type: "MemberExpression",
    range,
    computed,
    object: { type: "Identifier", name: "el", range },
    property: { ...property, range },
  });

  test("reads dotted, string and plain template keys", () => {
    expect(
      memberPropertyName(member({ type: "Identifier", name: "a" }, false)),
    ).toBe("a");
    expect(
      memberPropertyName(member({ type: "Literal", value: "b" }, true)),
    ).toBe("b");
    const template = {
      type: "TemplateLiteral",
      expressions: [],
      quasis: [
        { type: "TemplateElement", range, value: { cooked: "c", raw: "c" } },
      ],
    };
    expect(memberPropertyName(member(template, true))).toBe("c");
  });

  test("returns null for a dynamic key", () => {
    expect(
      memberPropertyName(member({ type: "Identifier", name: "key" }, true)),
    ).toBeNull();
  });
});

describe("wrapper-aware AST helpers", () => {
  const range: [number, number] = [0, 0];
  const ident = (name: string) => ({ type: "Identifier", name, range });
  const lit = (value: string) => ({ type: "Literal", value, range });
  const wrap = (type: string, expression: object) => ({
    type,
    expression,
    range,
  });

  test("staticStringValue and getPropertyName unwrap transparent wrappers and templates", () => {
    const asConst = wrap("TSAsExpression", lit("jsonb"));
    const template = {
      type: "TemplateLiteral",
      range,
      expressions: [],
      quasis: [
        {
          type: "TemplateElement",
          range,
          value: { cooked: "items", raw: "items" },
        },
      ],
    };
    expect(staticStringValue(asConst)).toBe("jsonb");
    expect(getPropertyName(asConst)).toBe("jsonb");
    expect(getPropertyName(template)).toBe("items");
  });

  test("isMemberAccess and getCalleeName unwrap chains, assertions, and static computed keys", () => {
    const member = {
      type: "MemberExpression",
      range,
      computed: true,
      object: wrap("TSNonNullExpression", ident("Result")),
      property: lit("tryPromise"),
    };
    const chained = wrap("ChainExpression", member);
    expect(isMemberAccess(chained, "Result", "tryPromise")).toBe(true);
    expect(getCalleeName(chained)).toBe("Result.tryPromise");
  });
});
