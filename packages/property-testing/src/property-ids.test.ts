import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkPropertyIdFiles,
  isPropertyIdCheckedFile,
  readPropertyIds,
} from "./property-ids";

const fixture = (body: string): string => `
  import { describe, test, it as example } from "bun:test";
  import { assertProperty as check } from "@stll/property-testing";
  ${body}
`;

const idsOf = (body: string): string[] => [
  ...readPropertyIds("fixture.test.ts", fixture(body)).unwrap(),
];

const errorOf = (body: string): string => {
  const result = readPropertyIds("fixture.test.ts", fixture(body));
  expect(result.isErr()).toBe(true);
  return result.isErr() ? result.error.message : "";
};

test("accepts ids equal to their enclosing test titles", () => {
  expect(
    idsOf(`
    test("alpha", () => { check("alpha", property); });
    example(\`beta\`, async () => { await check("beta", property); });
  `),
  ).toEqual(["alpha", "beta"]);
});

test("names the offending id and the expected title on a mismatch", () => {
  expect(
    errorOf(`
    test("renders every line", () => { check("pdf-page-lines: renders every line", property); });
  `),
  ).toBe(
    'fixture.test.ts: property id "pdf-page-lines: renders every line" must equal its enclosing test title "renders every line"',
  );
});

test("reports every violation in a file", () => {
  expect(
    errorOf(`
    test("alpha", () => { check("a", property); });
    test("beta", () => { check("b", property); });
  `).split("\n"),
  ).toEqual([
    'fixture.test.ts: property id "a" must equal its enclosing test title "alpha"',
    'fixture.test.ts: property id "b" must equal its enclosing test title "beta"',
  ]);
});

test("resolves ids and titles named by module-level string constants", () => {
  expect(
    idsOf(`
    const ALPHA = "alpha";
    export const BETA = \`beta\`;
    test(ALPHA, () => { check(ALPHA, property); });
    test("beta", () => { check(BETA, property); });
  `),
  ).toEqual(["alpha", "beta"]);
  expect(
    errorOf(`
    let ALPHA = "alpha";
    test("alpha", () => { check(ALPHA, property); });
  `),
  ).toBe(
    'fixture.test.ts: property id must be the string constant "alpha" (its enclosing test title)',
  );
});

test("never resolves a constant whose name is bound anywhere else in the file", () => {
  const expected =
    'fixture.test.ts: property id must be the string constant "alpha" (its enclosing test title)';
  for (const shadow of [
    `test("alpha", () => { const ID = "beta"; check(ID, property); });`,
    `test("alpha", () => { check(ID, property); }); const helper = (ID) => ID;`,
    `test("alpha", () => { check(ID, property); }); try {} catch (ID) {}`,
    `test("alpha", () => { check(ID, property); }); const { a: [ID = ""] } = data;`,
    `test("alpha", () => { check(ID, property); }); function f(...ID) {}`,
    `test("alpha", () => { check(ID, property); }); class ID {}`,
    `test("alpha", () => { check(ID, property); }); namespace ID {}`,
    `test("alpha", () => { check(ID, property); }); namespace ID.Inner {}`,
    `test("alpha", () => { check(ID, property); }); import ID = Other.ID;`,
  ]) {
    expect(errorOf(`const ID = "alpha";\n${shadow}`)).toBe(expected);
  }
  expect(
    errorOf(`
    import { ID } from "./ids";
    const ID = "alpha";
    test("alpha", () => { check(ID, property); });
  `),
  ).toBe(expected);
  for (const typeOnly of [
    `import type { ID } from "./types";`,
    `import { type ID } from "./types";`,
    `import type ID = require("./types");`,
    `declare module "ID" {}`,
  ]) {
    expect(
      idsOf(`
      ${typeOnly}
      const ID = "alpha";
      test("alpha", () => { check(ID, property); });
    `),
    ).toEqual(["alpha"]);
  }
  expect(
    idsOf(`
    const ID = "alpha";
    const OTHER = "beta";
    test("alpha", () => { const value = OTHER; check(ID, property); });
  `),
  ).toEqual(["alpha"]);
});

test("resolves titles inside nested describe blocks", () => {
  expect(
    idsOf(`
    describe("outer", () => {
      describe("inner", () => {
        test("alpha", () => { check("alpha", property); });
      });
    });
  `),
  ).toEqual(["alpha"]);
  expect(
    errorOf(`
    describe("outer", () => {
      test("alpha", () => { check("outer alpha", property); });
    });
  `),
  ).toBe(
    'fixture.test.ts: property id "outer alpha" must equal its enclosing test title "alpha"',
  );
});

test("uses the table title for test.each and its modifiers", () => {
  expect(
    idsOf(`
    test.each([1, 2])("case %p", () => { check("case %p", property); });
    test.skip.each([1])("skipped %p", () => { check("skipped %p", property); });
  `),
  ).toEqual(["case %p", "skipped %p"]);
  expect(
    errorOf(`
    test.each([1, 2])("case %p", () => { check("case 1", property); });
  `),
  ).toBe(
    'fixture.test.ts: property id "case 1" must equal its enclosing test title "case %p"',
  );
});

test("rejects duplicate, dynamic and unenclosed ids", () => {
  expect(
    errorOf(`
    test("alpha", () => { check("alpha", property); });
    test("alpha", () => { check("alpha", property); });
  `),
  ).toBe('fixture.test.ts: duplicate property id "alpha"');
  expect(
    errorOf(`
    test("alpha", () => { check(name, property); });
  `),
  ).toBe(
    'fixture.test.ts: property id must be the string constant "alpha" (its enclosing test title)',
  );
  expect(errorOf(`check("alpha", property);`)).toBe(
    'fixture.test.ts: property id "alpha" has no enclosing test with a constant title',
  );
});

test("checks only workspace and script test files that call assertProperty", () => {
  expect(isPropertyIdCheckedFile("apps/api/src/a.test.ts")).toBe(true);
  expect(isPropertyIdCheckedFile("packages/ui/src/a.test.tsx")).toBe(true);
  expect(isPropertyIdCheckedFile("apps/api/src/a.ts")).toBe(false);
  expect(isPropertyIdCheckedFile("scripts/a.test.ts")).toBe(true);
  expect(isPropertyIdCheckedFile("scripts/a.ts")).toBe(false);
  expect(
    isPropertyIdCheckedFile("packages/ui/node_modules/x/src/a.test.ts"),
  ).toBe(false);
  expect(
    isPropertyIdCheckedFile("packages/property-testing/src/a.test.ts"),
  ).toBe(false);

  const root = mkdtempSync(path.join(tmpdir(), "property-ids-"));
  try {
    mkdirSync(path.join(root, "apps/api/src"), { recursive: true });
    const write = (file: string, body: string): void => {
      writeFileSync(path.join(root, file), body);
    };
    write(
      "apps/api/src/plain.test.ts",
      `import { test } from "bun:test";\ntest("x", () => { run("y"); });\n`,
    );
    write(
      "apps/api/src/good.test.ts",
      fixture(`test("alpha", () => { check("alpha", property); });`),
    );
    write(
      "apps/api/src/bad.test.ts",
      fixture(`test("alpha", () => { check("beta", property); });`),
    );
    write("apps/api/src/helper.ts", fixture(`check("beta", property);`));
    expect(
      checkPropertyIdFiles(root, [
        "apps/api/src/plain.test.ts",
        "apps/api/src/good.test.ts",
        "apps/api/src/bad.test.ts",
        "apps/api/src/helper.ts",
      ]).map(({ message }) => message),
    ).toEqual([
      'apps/api/src/bad.test.ts: property id "beta" must equal its enclosing test title "alpha"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
