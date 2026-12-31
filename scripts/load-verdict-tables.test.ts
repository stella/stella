import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import type { CallExpression, Expression, ObjectProperty } from "oxc-parser";

import roleCensus from "../apps/api/src/lib/db/role-privilege-census.json" with { type: "json" };

const ROOT = path.resolve(import.meta.dir, "..");
const READER = "createDatabaseLoadVerdictReader";
const INDICATOR_ROLE = "stella_ingestion";

/**
 * The callers whose table the ingestion role may not read, so the load check
 * holds every run of them. An entry must leave with its cause: it no longer
 * matches once the role may read the table or the caller names another load.
 */
const HELD_CALLERS = [
  {
    file: "apps/api/src/lib/scheduler/tasks/skill-law-watch.ts",
    // The change queue, which the ingestion role only appends to.
    table: "legislation_work_changes",
  },
];

const readable = new Set([
  ...(roleCensus.roles.find(({ role }) => role === INDICATOR_ROLE)
    ?.privileges ?? []),
  ...roleCensus.public,
]);
const canRead = (table: string) =>
  readable.has(`table:public.${table}:SELECT:EFFECTIVE`);

type NamedLoad =
  | { type: "table"; table: string }
  | { type: "ordinary-saves" }
  | { type: "unread" };

const keyOf = ({ key }: Pick<ObjectProperty, "key">) =>
  key.type === "Identifier" ? key.name : undefined;

/** Whether a spread is written out in place and says nothing about a table. */
const leavesTheLoad = (spread: Expression): boolean => {
  if (spread.type === "ParenthesizedExpression") {
    return leavesTheLoad(spread.expression);
  }
  if (spread.type === "ConditionalExpression") {
    return leavesTheLoad(spread.consequent) && leavesTheLoad(spread.alternate);
  }
  return (
    spread.type === "ObjectExpression" &&
    spread.properties.every(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        keyOf(property) === "readEbsSignal",
    )
  );
};

/** What a call says about the table its work contends on. */
const namedLoad = ({ arguments: [options] }: CallExpression): NamedLoad => {
  if (options?.type !== "ObjectExpression") {
    return { type: "unread" };
  }
  const properties = options.properties.filter(
    (property) => property.type === "Property",
  );
  // A spread or a computed key can name another table than the one beside it.
  const spread = options.properties.filter(
    (property) => property.type === "SpreadElement",
  );
  if (
    properties.some(({ computed }) => computed) ||
    !spread.every(({ argument }) => leavesTheLoad(argument))
  ) {
    return { type: "unread" };
  }
  const table = properties.find(
    (property) => keyOf(property) === "tableName",
  )?.value;
  if (table?.type === "Literal" && typeof table.value === "string") {
    return { type: "table", table: table.value };
  }
  const contention = properties.find(
    (property) => keyOf(property) === "tableContention",
  )?.value;
  return table === undefined &&
    contention?.type === "MemberExpression" &&
    contention.property.type === "Identifier" &&
    contention.property.name === "ORDINARY_SAVES"
    ? { type: "ordinary-saves" }
    : { type: "unread" };
};

const loadsNamedIn = (file: string, source: string): NamedLoad[] => {
  const loads: NamedLoad[] = [];
  let otherUses = 0;
  new Visitor({
    CallExpression: (node) => {
      if (node.callee.type === "Identifier" && node.callee.name === READER) {
        loads.push(namedLoad(node));
        otherUses -= 1;
      }
    },
    Identifier: ({ name }) => {
      otherUses += name === READER ? 1 : 0;
    },
    ImportSpecifier: ({ imported, local }) => {
      if (keyOf({ key: imported }) === READER && local.name === READER) {
        otherUses -= 2;
      }
    },
    // `const { reader } = await import(...)` keeps the name.
    ObjectPattern: ({ properties }) => {
      otherUses -=
        2 *
        properties.filter(
          (property) =>
            property.type === "Property" &&
            property.shorthand &&
            keyOf(property) === READER,
        ).length;
    },
  }).visit(parseSync(file, source).program);
  // Under another name, a call could ask about a table nobody reads here.
  return otherUses === 0 ? loads : [...loads, { type: "unread" }];
};

const callers = [
  ...new Bun.Glob("apps/api/{src,scripts}/**/*.ts").scanSync(ROOT),
]
  .filter(
    (file) =>
      !file.endsWith(".test.ts") &&
      !file.startsWith("apps/api/src/tests/") &&
      file !== "apps/api/src/db/backfill-runtime.ts",
  )
  .map((file) => ({
    file,
    source: readFileSync(path.join(ROOT, file), "utf-8"),
  }))
  .filter(({ source }) => source.includes(READER))
  .map(({ file, source }) => ({ file, loads: loadsNamedIn(file, source) }));

type Caller = { file: string; loads: NamedLoad[] };

const heldAmong = (
  among: readonly Caller[],
  isReadable: (table: string) => boolean,
) =>
  among.flatMap(({ file, loads }) =>
    loads.flatMap((load) =>
      load.type === "table" && !isReadable(load.table)
        ? [{ file, table: load.table }]
        : [],
    ),
  );

test("the load check is asked only about tables the ingestion role may read", () => {
  expect(callers.length).toBeGreaterThan(0);
  // A caller this cannot read names its table by a literal, or none at all.
  expect(
    callers
      .filter(
        ({ loads }) =>
          loads.length === 0 || loads.some(({ type }) => type === "unread"),
      )
      .map(({ file }) => file),
  ).toEqual([]);
  expect(heldAmong(callers, canRead)).toEqual(HELD_CALLERS);
});

test("a held caller leaves the list with its cause", () => {
  for (const { file, table } of HELD_CALLERS) {
    const others = HELD_CALLERS.filter((held) => held.file !== file);
    expect(
      heldAmong(callers, (name) => name === table || canRead(name)),
    ).toEqual(others);
    expect(
      heldAmong(
        callers.map((caller) =>
          caller.file === file
            ? { file, loads: [{ type: "ordinary-saves" }] }
            : caller,
        ),
        canRead,
      ),
    ).toEqual(others);
  }
});

test.each([
  [
    '{ tableName: "document_citations" }',
    { type: "table", table: "document_citations" },
  ],
  ["{ tableContention: KIND.ORDINARY_SAVES }", { type: "ordinary-saves" }],
  ["{ tableContention: KIND.SHARED_READ }", { type: "unread" }],
  ["{ tableName }", { type: "unread" }],
  ["options", { type: "unread" }],
  ['{ tableName: "case_law_decisions", ...options }', { type: "unread" }],
  [
    '{ tableName: "case_law_decisions", ...(own ? { tableName: "x" } : {}) }',
    { type: "unread" },
  ],
  [
    '{ tableName: "case_law_decisions", ...(own ? { readEbsSignal } : {}) }',
    { type: "table", table: "case_law_decisions" },
  ],
  [
    '{ tableName: "case_law_decisions", ["table" + "Name"]: "x" }',
    { type: "unread" },
  ],
  [
    '{ tableName: "case_law_decisions", ...(own ? { [readEbsSignal]: "x" } : {}) }',
    { type: "unread" },
  ],
] as const)("a call with %s is read", (options, load) => {
  expect(loadsNamedIn("caller.ts", `${READER}(${options});`)).toEqual([load]);
});

test.each([
  `import { ${READER} as reader } from "./runtime"; reader(options);`,
  `runtime.${READER}(options);`,
  `const reader = ${READER};`,
  `run({ ${READER} });`,
])("a use under another name is not read: %s", (source) => {
  expect(loadsNamedIn("caller.ts", source)).toEqual([{ type: "unread" }]);
});

test.each([
  `import { ${READER} } from "./runtime";`,
  `const { ${READER} } = await import("./runtime");`,
])("a call beside its import is read: %s", (imported) => {
  expect(
    loadsNamedIn(
      "caller.ts",
      `${imported} ${READER}({ tableName: "case_law_decisions" });`,
    ),
  ).toEqual([{ type: "table", table: "case_law_decisions" }]);
});

test("the ingestion role reads no citations of stored documents", () => {
  expect(canRead("document_citations")).toBe(false);
  expect(canRead("case_law_decisions")).toBe(true);
});

test.each([INDICATOR_ROLE, "stella_corpus_sample_reader"])(
  "%s may run the load indicators its read sessions pace on",
  (name) => {
    expect(
      roleCensus.roles.find(({ role }) => role === name)?.privileges,
    ).toContain(
      "function:public.stella_database_load_indicators(target_relation regclass):EXECUTE:EFFECTIVE",
    );
  },
);
