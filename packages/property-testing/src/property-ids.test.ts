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
    'fixture.test.ts: cannot resolve the property id (expected "alpha", its enclosing test title); use a string literal or a single module-level const',
  );
});

test("never resolves a constant whose name is bound anywhere else in the file", () => {
  const expected =
    'fixture.test.ts: cannot resolve the property id (expected "alpha", its enclosing test title); use a string literal or a single module-level const';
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
    'fixture.test.ts: cannot resolve the property id (expected "alpha", its enclosing test title); use a string literal or a single module-level const',
  );
  expect(errorOf(`check("alpha", property);`)).toBe(
    'fixture.test.ts: cannot resolve the enclosing test title of property id "alpha"; use a string literal or a single module-level const',
  );
});

const HINT = "use a string literal or a single module-level const";

test("resolves ids and titles through type assertions and parentheses", () => {
  expect(
    idsOf(`
    const ID = "alpha" as const;
    const BETA = ("beta" satisfies string);
    test(ID, () => { check(ID, property); });
    test(BETA!, () => { check(<string>"beta", property); });
  `),
  ).toEqual(["alpha", "beta"]);
  expect(
    errorOf(`
    const ID = "alpha" as const;
    test("beta", () => { check(ID, property); });
  `),
  ).toBe(
    'fixture.test.ts: property id "alpha" must equal its enclosing test title "beta"',
  );
});

test("recognises namespace imports of the property-testing module and bun:test", () => {
  const namespaced = (body: string): string => `
    import * as bun from "bun:test";
    import * as pt from "@stll/property-testing";
    import { assertProperty } from "../../property-testing/src/index";
    ${body}
  `;
  const read = (body: string) =>
    readPropertyIds("packages/a/src/a.test.ts", namespaced(body));
  expect([
    ...read(`
    bun.test("alpha", () => { pt.assertProperty("alpha", property); });
    bun.it.skip("beta", () => { pt["assertProperty"]("beta", property); });
    bun.test("gamma", () => { assertProperty("gamma", property); });
  `).unwrap(),
  ]).toEqual(["alpha", "beta", "gamma"]);
  const mismatch = read(
    `bun.test("alpha", () => { pt.assertProperty("beta", property); });`,
  );
  expect(mismatch.isErr() ? mismatch.error.message : "").toBe(
    'packages/a/src/a.test.ts: property id "beta" must equal its enclosing test title "alpha"',
  );
});

test("resolves titles through Bun modifiers, conditional factories and tables", () => {
  expect(
    idsOf(`
    test.skip("a", () => { check("a", property); });
    test.only("b", () => { check("b", property); });
    test.todo("c", () => { check("c", property); });
    test.failing("d", () => { check("d", property); });
    test.if(enabled)("e", () => { check("e", property); });
    test.skipIf(disabled)("f", () => { check("f", property); });
    test.todoIf(disabled)("g", () => { check("g", property); });
    example.skipIf(disabled)("h", () => { check("h", property); });
    describe.skip("outer", () => { test.each(rows)("i %s", () => { check("i %s", property); }); });
    describe.if(enabled)("outer", () => { example("j", async function () { await check("j", property); }); });
  `),
  ).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i %s", "j"]);
  expect(
    errorOf(`test.if(enabled)("e", () => { check("f", property); });`),
  ).toBe(
    'fixture.test.ts: property id "f" must equal its enclosing test title "e"',
  );
});

test("reports every assertProperty use it cannot resolve instead of skipping it", () => {
  expect(
    errorOf(`test(\`case \${n}\`, () => { check("case 1", property); });`),
  ).toBe(
    `fixture.test.ts: cannot resolve the enclosing test title of property id "case 1"; ${HINT}`,
  );
  expect(errorOf(`test(title, () => { check(title, property); });`)).toBe(
    `fixture.test.ts: cannot resolve the property id or its enclosing test title; ${HINT}`,
  );
  expect(
    errorOf(`test("alpha", run); function run() { check("alpha", property); }`),
  ).toBe(
    `fixture.test.ts: cannot resolve the enclosing test title of property id "alpha"; ${HINT}`,
  );
  expect(
    errorOf(
      `const run = check; test("alpha", () => { run("alpha", property); });`,
    ),
  ).toBe(
    'fixture.test.ts: cannot resolve a reference to "check"; call assertProperty directly with a string id',
  );
  const namespaced = readPropertyIds(
    "fixture.test.ts",
    `
    import { test } from "bun:test";
    import * as pt from "@stll/property-testing";
    test("alpha", () => { const run = pt.assertProperty; pt[name]("alpha", property); run(); });
  `,
  );
  expect(
    namespaced.isErr() ? namespaced.error.message.split("\n") : [],
  ).toEqual([
    'fixture.test.ts: cannot resolve a reference to "pt.assertProperty"; call assertProperty directly with a string id',
    'fixture.test.ts: cannot resolve a reference to "pt.[…]"; call assertProperty directly with a string id',
  ]);
  expect(
    idsOf(`
    const helpers = { check: 1 };
    test("alpha", () => { helpers.check; check("alpha", property); });
  `),
  ).toEqual(["alpha"]);
});

const UNSUPPORTED = (form: string): string =>
  `fixture.test.ts: unsupported way to load @stll/property-testing (${form}); import { assertProperty } or a namespace from it`;

test("reports every unsupported way of loading the package", () => {
  const errorIn = (source: string): string => {
    const result = readPropertyIds("fixture.test.ts", source);
    expect(result.isErr()).toBe(true);
    return result.isErr() ? result.error.message : "";
  };
  expect(errorIn(`import pt from "@stll/property-testing";`)).toBe(
    UNSUPPORTED("default import"),
  );
  expect(errorIn(`import pt = require("@stll/property-testing");`)).toBe(
    UNSUPPORTED("import = require"),
  );
  expect(errorIn(`const pt = require("@stll/property-testing");`)).toBe(
    UNSUPPORTED("require()"),
  );
  expect(errorIn(`const pt = await import("@stll/property-testing");`)).toBe(
    UNSUPPORTED("dynamic import()"),
  );
  expect(
    errorIn(`export { assertProperty } from "@stll/property-testing";`),
  ).toBe(UNSUPPORTED("re-export"));
  expect(errorIn(`export * from "@stll/property-testing";`)).toBe(
    UNSUPPORTED("re-export"),
  );
});

test("reports loads through import.meta.require and resolved constants", () => {
  const errorIn = (source: string): string => {
    const result = readPropertyIds("fixture.test.ts", source);
    expect(result.isErr()).toBe(true);
    return result.isErr() ? result.error.message : "";
  };
  expect(
    errorIn(`const pt = import.meta.require("@stll/property-testing");`),
  ).toBe(UNSUPPORTED("require()"));
  expect(
    errorIn(
      `const MOD = "@stll/property-testing" as const;\nconst pt = await import(MOD);`,
    ),
  ).toBe(UNSUPPORTED("dynamic import()"));
  expect(
    errorIn(`const MOD = "@stll/property-testing";\nconst pt = require(MOD);`),
  ).toBe(UNSUPPORTED("require()"));
});

test("ignores type-only imports and type positions", () => {
  expect([
    ...readPropertyIds(
      "fixture.test.ts",
      `
      import { test } from "bun:test";
      import * as pt from "@stll/property-testing";
      import type { assertProperty as typed } from "@stll/property-testing";
      import { type assertProperty as inline, assertProperty } from "@stll/property-testing";
      import type * as types from "@stll/property-testing";
      export type { PropertyFailureRecord } from "@stll/property-testing";
      export { type PropertyFailureRecord as Failure } from "@stll/property-testing";
      type Record = pt.PropertyFailureRecord;
      type Assert = typeof pt.assertProperty;
      const record: pt.PropertyFailureRecord | undefined = undefined;
      declare const typedRun: typeof typed;
      test("alpha", () => { pt.assertProperty("alpha", property as pt.Property<typeof inline>); });
    `,
    ).unwrap(),
  ]).toEqual(["alpha"]);
});

test("recognises every relative spelling of the package entry from inside it", () => {
  for (const source of [".", "./", "./index", "./index.ts", "./index.js"]) {
    const result = readPropertyIds(
      "packages/property-testing/src/a.test.ts",
      `
      import { test } from "bun:test";
      import { assertProperty } from "${source}";
      test("alpha", () => { assertProperty("beta", property); });
    `,
    );
    expect(result.isErr() ? result.error.message : source).toBe(
      'packages/property-testing/src/a.test.ts: property id "beta" must equal its enclosing test title "alpha"',
    );
  }
  expect([
    ...readPropertyIds(
      "packages/property-testing/src/a.test.ts",
      `
      import { test } from "bun:test";
      import { assertProperty } from "./index-helpers";
      test("alpha", () => { assertProperty("beta", property); });
    `,
    ).unwrap(),
  ]).toEqual([]);
});

test("checks only workspace and script test files that can load the package", () => {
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
  ).toBe(true);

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
    // A relative import from outside the package is resolved and checked.
    write(
      "apps/api/src/relative.test.ts",
      `import { test } from "bun:test";\nimport { assertProperty } from "../../../packages/property-testing/src";\ntest("alpha", () => { assertProperty("beta", property); });\n`,
    );
    // No literal `assertProperty` in the file, still read and reported.
    write(
      "apps/api/src/indirect.test.ts",
      `import * as pt from "@stll/property-testing";\npt[name]("x", property);\n`,
    );
    expect(
      checkPropertyIdFiles(root, [
        "apps/api/src/plain.test.ts",
        "apps/api/src/good.test.ts",
        "apps/api/src/bad.test.ts",
        "apps/api/src/helper.ts",
        "apps/api/src/indirect.test.ts",
        "apps/api/src/relative.test.ts",
      ]).map(({ message }) => message),
    ).toEqual([
      'apps/api/src/bad.test.ts: property id "beta" must equal its enclosing test title "alpha"',
      'apps/api/src/indirect.test.ts: cannot resolve a reference to "pt.[…]"; call assertProperty directly with a string id',
      'apps/api/src/relative.test.ts: property id "beta" must equal its enclosing test title "alpha"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
