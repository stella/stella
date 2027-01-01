import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  aggregateMutationBaseline,
  checkAggregateMutationCoverage,
  verifyAggregateDeclarations,
} from "./check-aggregate-mutations";
import { renderRegistryIndex } from "./db-registry-entries";

const registryDirectory = "apps/api/src/lib/db/aggregate-lock-entries";
const renderFixtureRegistry = (sources: Map<string, string>) =>
  renderRegistryIndex(
    registryDirectory,
    [...sources.keys()]
      .filter((file) => path.posix.dirname(file) === registryDirectory)
      .map((file) => path.posix.basename(file)),
  );

const routes = "apps/api/src/handlers/example/routes.ts";
const owner = "apps/api/src/lib/db/aggregate-mutation-declaration.ts";
const fixture = () =>
  new Map([
    [
      "apps/api/src/lib/db/aggregate-lock-entries/workspace.ts",
      'export default {rank: 1, kind: "row"} as const;',
    ],
    [
      "apps/api/src/lib/api-handlers.ts",
      readFileSync(
        new URL("../apps/api/src/lib/api-handlers.ts", import.meta.url),
        "utf-8",
      ),
    ],
  ]);
/** Verifies every declaration site in the fixture; returns how many it found. */
const verify = (sources: Map<string, string>) => {
  sources.set(
    `${registryDirectory}/registry.gen.ts`,
    renderFixtureRegistry(sources),
  );
  return verifyAggregateDeclarations({
    files: [...sources.keys()],
    load: (file) => sources.get(file),
  });
};
const legacy = (undeclared: readonly string[]) =>
  aggregateMutationBaseline(undeclared).map((entry) => ({
    ...entry,
    reason: "Existing fixture awaits ownership declaration.",
  }));

/** Typed fixture pairs, so destructuring yields strings. */
const pairs = (...items: [string, string][]) => items;

describe("aggregate mutation route coverage", () => {
  test("a planted mutation outside the inventory fails", () => {
    const baseline = legacy(["POST /existing"]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: ["POST /existing", "DELETE /planted"],
        baseline,
        previous: baseline,
      }),
    ).toEqual(["Undeclared aggregate mutation: DELETE /planted"]);
  });

  test("the same handler at another path requires its own row", () => {
    const baseline = legacy(["POST /one/existing"]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: ["POST /one/existing", "POST /two/existing"],
        baseline,
        previous: baseline,
      }),
    ).toEqual(["Undeclared aggregate mutation: POST /two/existing"]);
  });

  test("identical route copies cannot reuse a baseline count", () => {
    const original = ["POST /existing"];
    const changed = ["POST /existing", "POST /existing"];
    const baseline = legacy(original);
    expect(
      checkAggregateMutationCoverage({
        undeclared: changed,
        baseline,
        previous: baseline,
      }),
    ).toEqual([expect.stringContaining("count")]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: changed,
        baseline: legacy(changed),
        previous: baseline,
      }),
    ).toEqual([expect.stringContaining("may only shrink")]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: original,
        baseline,
        previous: legacy(changed),
      }),
    ).toEqual([]);
  });

  test("new baseline rows and changed reasons cannot grandfather a route", () => {
    const undeclared = ["POST /planted"];
    const baseline = legacy(undeclared);
    expect(
      checkAggregateMutationCoverage({ undeclared, baseline, previous: [] }),
    ).toEqual([expect.stringContaining("may only shrink")]);
    expect(
      checkAggregateMutationCoverage({
        undeclared,
        baseline,
        previous: baseline.map((row) => ({
          ...row,
          reason: "Previous reason.",
        })),
      }),
    ).toEqual([expect.stringContaining("may only shrink")]);
  });

  test("removed and declared routes require baseline removal", () => {
    const baseline = legacy(["POST /existing"]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: [],
        baseline,
        previous: baseline,
      }),
    ).toEqual(["Stale aggregate mutation baseline entry: POST /existing"]);
    expect(
      checkAggregateMutationCoverage({
        undeclared: [],
        baseline: [],
        previous: baseline,
      }),
    ).toEqual([]);
  });

  test("generated rows name the method and carry one reason per method", () => {
    expect(
      aggregateMutationBaseline(["PUT /b", "DELETE /a", "PUT /b"]),
    ).toEqual([
      {
        key: "DELETE /a",
        count: 1,
        reason:
          "Existing DELETE route awaits ownership declaration at its route definition.",
      },
      {
        key: "PUT /b",
        count: 2,
        reason:
          "Existing PUT route awaits ownership declaration at its route definition.",
      },
    ]);
  });
});

describe("aggregate declaration sites", () => {
  const imports =
    'import { createSafeHandler } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock";';
  const locked =
    'createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async () => { await withAggregateLock({aggregate: "workspace", id, tx}); })';

  test("files that never name aggregateMutation are not parsed, and infra files are skipped", () => {
    const sources = fixture();
    sources.set(routes, "this is not ( valid source");
    sources.set(owner, "export const aggregateMutation = () => {};");
    expect(verify(sources)).toBe(0);
  });

  test("every handler config declaration is verified, wherever it sits", () => {
    const sources = fixture();
    sources.set(
      routes,
      `${imports} export const route = routes({ "/a": { POST: ${locked} }, "/b": { PUT: ${locked} } });`,
    );
    expect(verify(sources)).toBe(2);
  });

  test("an independent declaration needs a reason and no lock", () => {
    const sources = fixture();
    sources.set(
      routes,
      `${imports} export const handler = createSafeHandler({aggregateMutation: {type: "independent", reason: "Owns one row."}}, async () => {});`,
    );
    expect(verify(sources)).toBe(1);
    sources.set(
      routes,
      `${imports} export const handler = createSafeHandler({aggregateMutation: {type: "independent", reason: ""}}, async () => {});`,
    );
    expect(() => verify(sources)).toThrow(
      "Missing mutation declaration reason",
    );
  });

  test("local const configs with satisfies/as/parens are resolved to their handler factory", () => {
    const sources = fixture();
    sources.set(
      routes,
      `${imports} const config = { aggregateMutation: { type: "aggregate", aggregates: ["workspace"] } } satisfies HandlerConfig; export const handler = createSafeHandler(config, async () => { await withAggregateLock({aggregate: "workspace", id, tx}); });`,
    );
    expect(verify(sources)).toBe(1);
    sources.set(
      routes,
      `${imports} const config = { aggregateMutation: { type: "aggregate", aggregates: ["workspace"] } } satisfies HandlerConfig; export const handler = createSafeHandler(config, async () => {});`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  test("spread, computed, dynamic, mutated, non-const, and unattached declarations fail closed", () => {
    for (const [source, message] of pairs(
      [
        `${imports} export const handler = createSafeHandler({ ...base, aggregateMutation: { type: "independent", reason: "r" } }, async () => {});`,
        "Invalid aggregate mutation config",
      ],
      [
        `${imports} const config = { aggregateMutation: { type: "independent", reason: "r" } }; export const handler = createSafeHandler({ ...config }, async () => {});`,
        "Spread aggregateMutation config is not allowed",
      ],
      [
        `${imports} export const handler = createSafeHandler({ aggregateMutation: { ...decl } }, async () => {});`,
        "Invalid aggregate mutation declaration",
      ],
      [
        `${imports} export const handler = createSafeHandler({ ["aggregateMutation"]: { type: "independent", reason: "r" } }, async () => {});`,
        "Invalid aggregate mutation declaration",
      ],
      [
        `${imports} export const handler = createSafeHandler({ aggregateMutation: decl }, async () => {});`,
        "Invalid aggregate mutation declaration",
      ],
      [
        `${imports} const aggregateMutation = { type: "independent", reason: "r" }; export const handler = createSafeHandler({ aggregateMutation }, async () => {});`,
        "Invalid aggregate mutation declaration",
      ],
      [
        `${imports} let config = { aggregateMutation: { type: "independent", reason: "r" } }; export const handler = createSafeHandler(config, async () => {});`,
        "Aggregate mutation config must be a const binding",
      ],
      [
        `${imports} const config = { aggregateMutation: { type: "independent", reason: "r" } }; export { config };`,
        "Aggregate mutation config must be passed to a handler factory",
      ],
      [
        `${imports} const handler = createSafeHandler({}, async () => {}); handler.config.aggregateMutation = { type: "independent", reason: "r" };`,
        "Declare aggregateMutation statically on handler config",
      ],
      [
        `import { createSafeHandler } from "@/api/lib/other"; export const handler = createSafeHandler({ aggregateMutation: { type: "independent", reason: "r" } }, async () => {});`,
        "Declare aggregateMutation directly on a handler factory config",
      ],
    )) {
      const sources = fixture();
      sources.set(routes, source);
      expect(() => verify(sources)).toThrow(message);
    }
  });

  test("defineEndpoint declarations are verified natively", () => {
    const sources = fixture();
    sources.set(
      "apps/api/src/lib/endpoints.ts",
      "export const defineEndpoint = { public: (config, handler) => ({ config, handler }) };",
    );
    sources.set(
      routes,
      'import { defineEndpoint } from "@/api/lib/endpoints"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock"; export const ok = defineEndpoint.public({ aggregateMutation: { type: "aggregate", aggregates: ["workspace"] } }, async () => { await withAggregateLock({aggregate: "workspace", id, tx}); });',
    );
    expect(verify(sources)).toBe(1);
    sources.set(
      routes,
      'import { defineEndpoint } from "@/api/lib/endpoints"; export const bad = defineEndpoint.public({ aggregateMutation: { type: "aggregate", aggregates: ["workspace"] } }, async () => {});',
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  test("generated indexes and identity files do not become aggregate entries", () => {
    const sources = fixture();
    sources.set(
      `${registryDirectory}/identities.gen.ts`,
      "export type AggregateIdentities = {};",
    );
    sources.set(routes, `${imports} export const route = ${locked};`);
    expect(renderFixtureRegistry(sources)).toContain(
      'import entry0 from "./workspace";',
    );
    expect(verify(sources)).toBe(1);
    for (const name of ["registry.gen", "identities.gen"]) {
      sources.set(
        routes,
        `${imports} export const route = ${locked.replaceAll('"workspace"', () => JSON.stringify(name))};`,
      );
      expect(() => verify(sources)).toThrow("Unknown aggregate registry name");
    }
  });

  test("an unreadable discovered entry fails explicitly", () => {
    const sources = fixture();
    expect(() =>
      verifyAggregateDeclarations({
        files: [...sources.keys()],
        load: (file) =>
          file === `${registryDirectory}/workspace.ts`
            ? undefined
            : sources.get(file),
      }),
    ).toThrow("Missing aggregate registry entry");
  });

  test("an unknown aggregate cannot satisfy a declaration", () => {
    const sources = fixture();
    sources.set(
      routes,
      `${imports} createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["missing"]}}, async () => {});`,
    );
    expect(() => verify(sources)).toThrow("Unknown aggregate registry name");
  });

  test("inline declarations verify their own implementation and owner import", () => {
    const sources = fixture();
    sources.set(routes, `${imports} export const route = ${locked};`);
    expect(verify(sources)).toBe(1);
    sources.set(
      routes,
      `${imports} export const route = ${locked.replace('await withAggregateLock({aggregate: "workspace", id, tx});', "")};`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
    sources.set(
      routes,
      `${imports.replace("@/api/lib/db/aggregate-lock", "@/api/lib/fake-lock")} export const route = ${locked};`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  test.each([
    [
      "createSafeRootHandler",
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, CALLBACK, { authorize: async () => undefined }',
    ],
    [
      "createSafeHandler",
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, CALLBACK, { authorize: async () => undefined }',
    ],
    [
      "createSafeSessionHandler",
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, CALLBACK, { checkAccountOperation: async () => undefined }',
    ],
    [
      "createSafeTokenHandler",
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async () => ({}), CALLBACK',
    ],
  ])(
    "resolves %s implementations from the owning factory contract",
    (factory, args) => {
      const sources = fixture();
      const declaration = `import { ${factory} as create } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock";`;
      const body =
        'async () => { await withAggregateLock({aggregate: "workspace", id, tx}); }';
      const endpoint = (callback: string) => `${declaration}
      export const existing = create(${args.replace("CALLBACK", () => callback)});`;
      sources.set(routes, endpoint(body));
      expect(verify(sources)).toBe(1);
      sources.set(routes, endpoint("async () => {}"));
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    },
  );

  test.each([
    {
      imported: "withInvoiceMatterLocks as acquire",
      body: "await acquire(tx, ids);",
    },
    {
      imported: "lockInvoiceInStatus as acquire",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}});",
    },
    {
      imported: "lockInvoiceInStatus as acquire",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: guarded.value});",
    },
    {
      imported: "lockInvoiceInStatus as acquire",
      body: "await acquire(tx, {invoiceId, workspaceId, status, matterLocks: guarded.value});",
    },
    {
      imported: "withAggregateParentBatch as acquire",
      body: "await acquire({tx, organizationIds: [], workspaceIds: ids, mode: 'no key update'});",
    },
    {
      imported: "withAggregateParentBatch as acquire",
      body: "await acquire({tx, organizationIds: [], 'workspaceIds': [id], mode: 'no key update'});",
    },
  ])(
    "canonical awaited matter batches cover their declared workspace owner: $body",
    ({ imported, body }) => {
      const sources = fixture();
      sources.set(
        "apps/api/src/handlers/example/create.ts",
        `import { createSafeHandler } from "@/api/lib/api-handlers"; import { ${imported} } from "@/api/lib/db/aggregate-lock"; const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async ({safeDb}) => { await safeDb(async (tx) => { ${body} }); }); export default existing;`,
      );
      expect(verify(sources)).toBe(1);
    },
  );

  test.each([
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: undefined});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: null, status: status, matterLocks: {type: 'acquire'}});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}, ...other});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}, [key]: other});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "const acquire = async () => {}; await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/fake-lock",
      body: "await acquire(tx, {invoiceId: invoiceId, workspaceId: workspaceId, status: status, matterLocks: {type: 'acquire'}});",
      imported: "lockInvoiceInStatus as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "acquire(tx, ids);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, []);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, undefined);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire(tx, null);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "const acquire = async () => {}; await acquire(tx, ids);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/fake-lock",
      body: "await acquire(tx, ids);",
      imported: "withInvoiceMatterLocks as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "acquire({tx, workspaceIds: ids});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire({tx, organizationIds: ids});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire({tx, workspaceIds: []});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire({tx, workspaceIds: ids, ...other});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "await acquire({tx, workspaceIds: ids, [key]: []});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/aggregate-lock",
      body: "const acquire = async () => {}; await acquire({tx, workspaceIds: ids});",
      imported: "withAggregateParentBatch as acquire",
    },
    {
      module: "@/api/lib/db/fake-lock",
      body: "await acquire({tx, workspaceIds: ids});",
      imported: "withAggregateParentBatch as acquire",
    },
  ])(
    "refuses unproven matter batch ownership: $module $body",
    ({ module, imported, body }) => {
      const sources = fixture();
      sources.set(
        "apps/api/src/handlers/example/create.ts",
        `import { createSafeHandler } from "@/api/lib/api-handlers"; import { ${imported} } from "${module}"; const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async ({safeDb}) => { await safeDb(async (tx) => { ${body} }); }); export default existing;`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    },
  );

  test.each([
    {
      module: "@/api/db/safe-db",
      joined: true,
      call: "await resultTx(safeDb, async (tx) => { await withInvoiceMatterLocks(tx, ids); });",
    },
    {
      module: "@/api/db/safe-db",
      joined: false,
      call: "resultTx(safeDb, async (tx) => { await withInvoiceMatterLocks(tx, ids); });",
    },
    {
      module: "@/api/db/fake-safe-db",
      joined: false,
      call: "await resultTx(safeDb, async (tx) => { await withInvoiceMatterLocks(tx, ids); });",
    },
    {
      module: "@/api/db/safe-db",
      joined: false,
      call: "const resultTx = async () => {}; await resultTx(safeDb, async (tx) => { await withInvoiceMatterLocks(tx, ids); });",
    },
  ])(
    "a result transaction joins its lock callback only through the actual awaited owner: $module $call",
    ({ module, joined, call }) => {
      const sources = fixture();
      sources.set(
        "apps/api/src/handlers/example/create.ts",
        `import { createSafeRootHandler } from "@/api/lib/api-handlers"; import { resultTx } from "${module}"; import { withInvoiceMatterLocks } from "@/api/lib/db/aggregate-lock"; const existing = createSafeRootHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async function* ({safeDb}) { ${call} }); export default existing;`,
      );
      if (joined) {
        expect(verify(sources)).toBe(1);
      } else {
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    },
  );

  test("a declaration through a local endpoint factory checks the factory's handler", () => {
    const sources = fixture();
    const create = (body: string) =>
      `import { createSafeHandler } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock"; export const createEndpoint = (authorize = defaultAuthorize) => createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async () => { ${body} }); const existing = createEndpoint(); export default existing;`;
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      create('await withAggregateLock({aggregate: "workspace", id, tx});'),
    );
    expect(verify(sources)).toBe(1);
    sources.set("apps/api/src/handlers/example/create.ts", create(""));
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  test("the declared binding is the one whose handler must lock", () => {
    const sources = fixture();
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      'import { createSafeHandler } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock"; export const foo = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async () => {}); const bar = createSafeHandler({}, async () => { await withAggregateLock({aggregate: "workspace", id, tx}); }); export default bar;',
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });
});

describe("declared handler locks", () => {
  test("each declared aggregate is acquired by the exact handler", () => {
    const sources = fixture();
    const prefix =
      'import { createSafeHandler } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock";';
    const config =
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}';
    const suffix = "export default existing;";
    const acquisition =
      'await withAggregateLock({aggregate: "workspace", id, tx});';
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      `${prefix} const existing = createSafeHandler(${config}, async () => { ${acquisition} }); ${suffix}`,
    );
    expect(verify(sources)).toBe(1);
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      `${prefix} const existing = createSafeHandler(${config}, async () => {}); ${suffix}`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      `${prefix} const unrelated = async () => { ${acquisition} }; const existing = createSafeHandler(${config}, async () => {}); ${suffix}`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
    sources.set(
      "apps/api/src/handlers/example/create.ts",
      `${prefix} const existing = createSafeHandler(${config}, async () => { withAggregateLock({aggregate: "workspace", id, tx}); }); ${suffix}`,
    );
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  test("both registered row-lock APIs require trusted awaited acquisitions", () => {
    const module = "apps/api/src/handlers/example/create.ts";
    const setup = fixture;
    const config =
      '{aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}';
    const declaration = "export default existing;";

    for (const api of ["withAggregateLock", "withAggregateRowQuery"]) {
      const options =
        api === "withAggregateLock"
          ? '{aggregate: "workspace", id, mode: "update", tx}'
          : '{aggregate: "workspace", id, mode: "update", tx, select: (tx) => tx.select().from(workspaces)}';
      const acquire = `await acquireRows(${options});`;
      const imports =
        'import { createSafeHandler } from "@/api/lib/api-handlers";';
      const sources = setup();

      sources.set(
        module,
        `${imports} import { ${api} as acquireRows } from "@/api/lib/db/aggregate-lock"; const existing = createSafeHandler(${config}, async () => { ${acquire} }); ${declaration}`,
      );
      expect(verify(sources)).toBe(1);

      sources.set(
        module,
        `${imports} import { ${api} as acquireRows } from "@/api/lib/db/aggregate-lock"; const existing = createSafeHandler(${config}, async () => { acquireRows(${options}); }); ${declaration}`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");

      sources.set(
        module,
        `${imports} import { ${api} as acquireRows } from "@/api/lib/fake-lock"; const existing = createSafeHandler(${config}, async () => { ${acquire} }); ${declaration}`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");

      sources.set(
        module,
        `${imports} import { ${api} as acquireRows } from "@/api/lib/db/aggregate-lock"; const existing = createSafeHandler(${config}, async () => { const acquireRows = async () => {}; await acquireRows(${options}); }); ${declaration}`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    }
  });

  test("detached callbacks cannot cover an aggregate declaration", () => {
    const sources = fixture();
    const imports =
      'import { Result } from "better-result"; import { abortableTx } from "@/api/db/safe-db"; import { createSafeHandler } from "@/api/lib/api-handlers"; import { withAggregateLock, withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";';
    const acquire =
      'async (tx) => { await withAggregateLock({aggregate: "workspace", id, tx}); }';
    const declare = "export default existing;";
    const module = "apps/api/src/handlers/example/create.ts";
    for (const detached of [
      `setTimeout(${acquire}, 0);`,
      `await arbitrary(${acquire});`,
      `safeDb(${acquire});`,
      `abortableTx(safeDb, ${acquire});`,
      `tx.transaction(${acquire});`,
      `await tx.transaction(${acquire});`,
      `withAggregateSavepoint(tx, ${acquire});`,
      `setTimeout(async () => { await withAggregateSavepoint(tx, ${acquire}); }, 0);`,
      `await safeDb(async (tx) => { setTimeout(${acquire}, 0); });`,
    ]) {
      sources.set(
        module,
        `${imports} const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async ({safeDb}) => { ${detached} }); ${declare}`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    }
    for (const joined of [
      `await safeDb(${acquire});`,
      `await abortableTx(safeDb, ${acquire});`,
      `await withAggregateSavepoint(tx, ${acquire});`,
    ]) {
      sources.set(
        module,
        `${imports} const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async ({safeDb}) => { ${joined} }); ${declare}`,
      );
      expect(verify(sources)).toBe(1);
    }
    for (const yielded of [
      `safeDb(${acquire})`,
      `abortableTx(safeDb, ${acquire})`,
      `withAggregateSavepoint(tx, ${acquire})`,
    ]) {
      sources.set(
        module,
        `${imports} const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async function* ({safeDb}) { yield* Result.await(${yielded}); }); ${declare}`,
      );
      expect(verify(sources)).toBe(1);
    }
  });

  test("a lock inside a turn-pings callback's transaction covers the route", () => {
    const sources = fixture();
    const module = "apps/api/src/handlers/example/create.ts";
    const handler = (transaction: string) =>
      `import { Result } from "better-result"; import { createSafeRootHandler } from "@/api/lib/api-handlers"; import { withAggregateLock } from "@/api/lib/db/aggregate-lock"; import { withChatRunPings } from "@/api/lib/chat/chat-run-pings"; const existing = createSafeRootHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async function* ({safeDb}) { const outcome = yield* Result.await(withChatRunPings(async (pings) => await safeDb(async (tx) => { ${transaction} }))); return Result.ok(outcome); }); export default existing;`;
    sources.set(
      module,
      handler(
        'await withAggregateLock({aggregate: "workspace", id, tx}); return 1;',
      ),
    );
    expect(verify(sources)).toBe(1);
    sources.set(module, handler("return 1;"));
    expect(() => verify(sources)).toThrow("must await withAggregateLock");
  });

  describe("one-level calls into same-package lock helpers", () => {
    const module = "apps/api/src/handlers/example/create.ts";
    const service = "apps/api/src/services/example-lock.ts";
    const lockImport =
      'import { withAggregateLock } from "@/api/lib/db/aggregate-lock";';
    const acquisition =
      'await withAggregateLock({aggregate: "workspace", id, tx});';
    const handlerModule = ({
      imports = "",
      body,
      declaration = '{type: "aggregate", aggregates: ["workspace"]}',
    }: {
      imports?: string;
      body: string;
      declaration?: string;
    }) =>
      `import { createSafeHandler } from "@/api/lib/api-handlers"; ${imports} const existing = createSafeHandler({aggregateMutation: ${declaration}}, async ({safeDb}) => { ${body} }); export default existing;`;
    const setup = fixture;

    test("a same-package callee that awaits the helper covers the route", () => {
      const sources = setup();
      sources.set(
        service,
        `${lockImport} export const lockExample = async (tx) => { ${acquisition} };`,
      );
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/example-lock";',
          body: "await safeDb(async (tx) => { await lockExample(tx); });",
        }),
      );
      expect(verify(sources)).toBe(1);
      sources.set(
        module,
        handlerModule({
          imports: `${lockImport} async function lockLocal(tx) { ${acquisition} }`,
          body: "await safeDb(async (tx) => { await lockLocal(tx); });",
        }),
      );
      expect(verify(sources)).toBe(1);
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/example-lock";',
          body: "setTimeout(() => lockExample(tx), 0);",
        }),
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    });

    test("generator handlers reach callees that lock in inline callbacks", () => {
      const sources = setup();
      const generator = (yielded: string) =>
        `import { Result } from "better-result"; import { createSafeHandler } from "@/api/lib/api-handlers"; import { renewExample } from "@/api/services/example-lock"; const existing = createSafeHandler({aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}, async function* () { const renewed = yield* Result.await(${yielded}); return Result.ok(renewed); }); export default existing;`;
      sources.set(
        service,
        `import { Result } from "better-result"; import { rootDb } from "@/api/db/root"; ${lockImport} export const renewExample = async () => { const outcome = await Result.tryPromise({ try: async () => await rootDb.transaction(async (tx) => { const lock = ${acquisition} }) }); return outcome; };`,
      );
      for (const yielded of [
        "await renewExample({ db })",
        "renewExample({ db })",
      ]) {
        sources.set(module, generator(yielded));
        expect(verify(sources)).toBe(1);
      }
      sources.set(
        service,
        `import { rlsDb } from "@/api/db/root"; ${lockImport} export const renewExample = async () => { await rlsDb.transaction(async function (tx) { ${acquisition} }); };`,
      );
      expect(verify(sources)).toBe(1);
      sources.set(
        service,
        `import { rootDb } from "@/api/db/root"; ${lockImport} export const renewExample = async () => { await rootDb.transaction(async (tx) => { await tx.transaction(async (savepoint) => { await withAggregateLock({aggregate: "workspace", id, tx: savepoint}); }); }); };`,
      );
      expect(verify(sources)).toBe(1);
      sources.set(
        service,
        `import { Result } from "better-result"; import { withAggregateLock, withAggregateTransaction } from "@/api/lib/db/aggregate-lock"; export const renewExample = async ({ db }) => { const outcome = await Result.tryPromise({ try: async () => await withAggregateTransaction(db, async (tx) => { const lock = ${acquisition} }) }); return outcome; };`,
      );
      expect(verify(sources)).toBe(1);
      sources.set(
        service,
        `import { abortableTx, safeDbFromScoped } from "@/api/db/safe-db"; ${lockImport} export const renewExample = async ({ value }) => { return await abortableTx(safeDbFromScoped(value.scopedDb), async (tx) => { ${acquisition} }); };`,
      );
      expect(verify(sources)).toBe(1);
      for (const detached of [
        `await value.scopedDb(async (tx) => { ${acquisition} });`,
        `setTimeout(async () => { ${acquisition} }, 0);`,
        `await setTimeout(async () => { ${acquisition} }, 0);`,
        `await runInTransaction(db, async (tx) => { ${acquisition} });`,
        `rootDb.transaction(async (tx) => { ${acquisition} });`,
        `await db.transaction(async (tx) => { ${acquisition} });`,
        `const custom = { transaction: (run) => undefined }; await custom.transaction(async (tx) => { ${acquisition} });`,
        `const rootDb = { transaction: (run) => undefined }; await rootDb.transaction(async (tx) => { ${acquisition} });`,
        `await setTimeout(async (tx) => { await tx.transaction(async (inner) => { ${acquisition} }); }, 0);`,
        `await rootDb.transaction(async (tx) => { const tx2 = tx; await tx2.transaction(async (inner) => { ${acquisition} }); });`,
        `await Result.tryPromise({ try: async (tx = custom) => { await tx.transaction(async () => { ${acquisition} }); } });`,
        `await Result.tryPromise({ try: async (tx) => { await tx.transaction(async () => { ${acquisition} }); } });`,
        `await rootDb.transaction(async (tx = custom) => { await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { tx = custom; await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { [tx] = [custom]; await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { [first, [tx]] = [0, [custom]]; await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { ({ tx } = { tx: custom }); await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { ({ inner: { value: tx } } = source); await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { tx++; await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { for (tx of handles) {} await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (tx) => { const swap = () => { tx = custom; }; swap(); await tx.transaction(async () => { ${acquisition} }); });`,
        `await rootDb.transaction(async (first, tx) => { await tx.transaction(async () => { ${acquisition} }); });`,
        `await Result.tryPromise({ catch: async () => { ${acquisition} } });`,
        `const later = async (tx) => { ${acquisition} };`,
      ]) {
        sources.set(
          service,
          `import { Result } from "better-result"; import { rootDb } from "@/api/db/root"; ${lockImport} export const renewExample = async (db) => { ${detached} };`,
        );
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("shadowed or foreign runners earn no callback credit", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          imports:
            'import { renewExample } from "@/api/services/example-lock";',
          body: "await renewExample({ safeDb: async () => {} });",
        }),
      );
      for (const callee of [
        `${lockImport} export const renewExample = async ({ safeDb }) => { await safeDb(async (tx) => { ${acquisition} }); };`,
        `import { Result } from "better-result"; ${lockImport} export const renewExample = async (Result) => { await Result.tryPromise({ try: async () => { ${acquisition} } }); };`,
        `import { custom } from "@/api/lib/custom-db"; ${lockImport} export const renewExample = async () => { await custom.transaction(async (tx) => { ${acquisition} }); };`,
        `import { abortableTx } from "@/api/db/safe-db"; ${lockImport} export const renewExample = async (abortableTx) => { await abortableTx(db, async (tx) => { ${acquisition} }); };`,
        `import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock"; ${lockImport} export const renewExample = async (tx) => { const withAggregateSavepoint = async () => {}; await withAggregateSavepoint(tx, async (inner) => { ${acquisition} }); };`,
      ]) {
        sources.set(service, callee);
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("a local binding shadowing a locking helper does not count", () => {
      const sources = setup();
      sources.set(
        service,
        `${lockImport} export const lockExample = async (tx) => { ${acquisition} };`,
      );
      const imports =
        'import { lockExample } from "@/api/services/example-lock";';
      for (const body of [
        "const lockExample = async () => {}; await safeDb(async (tx) => { await lockExample(tx); });",
        "await safeDb(async (tx) => { const lockExample = async () => {}; await lockExample(tx); });",
        "await safeDb(async (lockExample) => { await lockExample(tx); });",
        "if (ready) { var lockExample = async () => {}; } await lockExample(tx);",
      ]) {
        sources.set(module, handlerModule({ imports, body }));
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("only never-written const, function or import bindings are trusted", () => {
      const sources = setup();
      const imports = `${lockImport} import { lockExample } from "@/api/services/example-lock";`;
      sources.set(
        service,
        `${lockImport} export const lockExample = async (tx) => { ${acquisition} };`,
      );
      sources.set(
        module,
        handlerModule({
          imports: `${lockImport} let lockLocal = async (tx) => { ${acquisition} }; lockLocal = async () => {};`,
          body: "await safeDb(async (tx) => { await lockLocal(tx); });",
        }),
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
      for (const definition of [
        `${lockImport} export let lockExample = async (tx) => { ${acquisition} };`,
        `${lockImport} export const lockExample = async (tx) => { ${acquisition} }; export function reset() { lockExample = async () => {}; }`,
        `${lockImport} export async function lockExample(tx) { ${acquisition} } lockExample = async () => {};`,
      ]) {
        sources.set(service, definition);
        sources.set(
          module,
          handlerModule({
            imports,
            body: "await safeDb(async (tx) => { await lockExample(tx); });",
          }),
        );
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
      for (const body of [
        `const withAggregateLock = async () => {}; ${acquisition}`,
        `await safeDb(async (tx) => { const withAggregateLock = async () => {}; ${acquisition} });`,
        `({ safeDb } = { safeDb: async () => {} }); await safeDb(async (tx) => { ${acquisition} });`,
      ]) {
        sources.set(module, handlerModule({ imports: lockImport, body }));
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
      sources.set(
        module,
        `import { createSafeHandler } from "@/api/lib/api-handlers"; ${lockImport} let config = {aggregateMutation: {type: "aggregate", aggregates: ["workspace"]}}; const existing = createSafeHandler(config, async ({safeDb}) => { await safeDb(async (tx) => { ${acquisition} }); }); export default existing;`,
      );
      expect(() => verify(sources)).toThrow(
        "Aggregate mutation config must be a const binding",
      );
    });

    test("wrapped const helpers retain their lock ownership", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/example-lock";',
          body: "await safeDb(async (tx) => { await lockExample(tx); });",
        }),
      );
      for (const wrap of [
        (callback: string) => `(${callback})`,
        (callback: string) => `(${callback}) as LockFunction`,
        (callback: string) => `(${callback}) satisfies LockFunction`,
      ]) {
        sources.set(
          service,
          `${lockImport} export const lockExample = ${wrap(`async (tx) => { ${acquisition} }`)};`,
        );
        expect(verify(sources)).toBe(1);
        sources.set(
          service,
          `${lockImport} export const lockExample = ${wrap("async (tx) => {}")};`,
        );
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("direct and followed locks combine to cover the declaration", () => {
      const sources = setup();
      sources.set(
        "apps/api/src/lib/db/aggregate-lock-entries/entity.ts",
        'export default {rank: 2, kind: "row"} as const;',
      );
      const declaration =
        '{type: "aggregate", aggregates: ["workspace", "entity"]}';
      const body =
        'await safeDb(async (tx) => { await withAggregateLock({aggregate: "workspace", id, tx}); await lockEntity(tx); });';
      const imports = `${lockImport} import { lockEntity } from "@/api/services/example-lock";`;
      sources.set(
        service,
        `${lockImport} export const lockEntity = async (tx) => { await withAggregateLock({aggregate: "entity", id, tx}); };`,
      );
      sources.set(module, handlerModule({ imports, body, declaration }));
      expect(verify(sources)).toBe(1);
      sources.set(
        service,
        `${lockImport} export let lockEntity = async (tx) => { await withAggregateLock({aggregate: "entity", id, tx}); };`,
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    });

    test("only the final try property of Result.tryPromise is joined", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          imports:
            'import { renewExample } from "@/api/services/example-lock";',
          body: "await renewExample(options);",
        }),
      );
      const callee = (members: string) =>
        `import { Result } from "better-result"; ${lockImport} export const renewExample = async (options) => { await Result.tryPromise({ ${members} }); };`;
      const locking = `try: async () => { ${acquisition} }`;
      sources.set(service, callee(`...options, ${locking}`));
      expect(verify(sources)).toBe(1);
      for (const members of [
        `${locking}, ...options`,
        `${locking}, try: async () => {}`,
        `${locking}, [key]: async () => {}`,
      ]) {
        sources.set(service, callee(members));
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("methods and class members inside a callee are not joined", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          imports:
            'import { renewExample } from "@/api/services/example-lock";',
          body: "await renewExample(tx);",
        }),
      );
      for (const detached of [
        `const handlers = { async run() { ${acquisition} } };`,
        `class Later { async run() { ${acquisition} } }`,
      ]) {
        sources.set(
          service,
          `${lockImport} export const renewExample = async (tx) => { ${detached} };`,
        );
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("generators and indirect invocations earn no credit", () => {
      const sources = setup();
      const imports =
        'import { lockExample } from "@/api/services/example-lock";';
      for (const [definition, body] of pairs(
        [
          `export async function* lockExample(tx) { ${acquisition} }`,
          "await safeDb(async (tx) => { await lockExample(tx); });",
        ],
        [
          `export const lockExample = async function* (tx) { ${acquisition} };`,
          "await safeDb(async (tx) => { await lockExample(tx); });",
        ],
        [
          `import { rootDb } from "@/api/db/root"; export const lockExample = async () => { await rootDb.transaction(async function* (tx) { ${acquisition} }); };`,
          "await lockExample();",
        ],
        [
          `export const lockExample = async (tx) => { ${acquisition} };`,
          "await safeDb(async (tx) => { await lockExample.call(undefined, tx); });",
        ],
      )) {
        sources.set(service, `${lockImport} ${definition}`);
        sources.set(module, handlerModule({ imports, body }));
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("only directly exported named definitions are followed", () => {
      const sources = setup();
      const body = "await safeDb(async (tx) => { await lockExample(tx); });";
      const locking = `async (tx) => { ${acquisition} }`;
      const named =
        'import { lockExample } from "@/api/services/example-lock";';
      sources.set(
        service,
        `${lockImport} export const lockExample = ${locking};`,
      );
      sources.set(module, handlerModule({ imports: named, body }));
      expect(verify(sources)).toBe(1);
      for (const [definition, imports] of pairs(
        [
          `const lockExample = ${locking}; const noop = async () => {}; export { noop as lockExample };`,
          named,
        ],
        [
          `export const lockExample = ${locking}; export { lockExample as other };`,
          named,
        ],
        [
          `const lockExample = ${locking}; export default lockExample;`,
          'import lockExample from "@/api/services/example-lock";',
        ],
        [
          `export default async function lockExample(tx) { ${acquisition} }`,
          'import lockExample from "@/api/services/example-lock";',
        ],
        [`const lockExample = ${locking}; export = lockExample;`, named],
        [
          `export const lockExample = ${locking};`,
          'import type { lockExample } from "@/api/services/example-lock";',
        ],
        [
          `export const lockExample = ${locking};`,
          'import { type lockExample } from "@/api/services/example-lock";',
        ],
        [
          `export const lockExample = ${locking};`,
          'import * as lockExample from "@/api/services/example-lock";',
        ],
      )) {
        sources.set(service, `${lockImport} ${definition}`);
        sources.set(module, handlerModule({ imports, body }));
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
      sources.set(
        service,
        `${lockImport} export const lockExample = ${locking};`,
      );
      sources.set(
        "apps/api/src/services/barrel.ts",
        'export { lockExample } from "./example-lock";',
      );
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/barrel";',
          body,
        }),
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    });

    test("the helper two levels deep does not cover the route", () => {
      const sources = setup();
      sources.set(
        "apps/api/src/services/example-inner.ts",
        `${lockImport} export const lockInner = async (tx) => { ${acquisition} };`,
      );
      sources.set(
        service,
        'import { lockInner } from "@/api/services/example-inner"; export const lockExample = async (tx) => { await lockInner(tx); };',
      );
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/example-lock";',
          body: "await safeDb(async (tx) => { await lockExample(tx); });",
        }),
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    });

    test("a callee in another package does not count", () => {
      const sources = setup();
      sources.set(
        "packages/locks/package.json",
        JSON.stringify({ exports: { ".": "./src/index.ts" } }),
      );
      sources.set(
        "packages/locks/src/index.ts",
        `${lockImport} export const lockExample = async (tx) => { ${acquisition} };`,
      );
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@stll/locks";',
          body: "await safeDb(async (tx) => { await lockExample(tx); });",
        }),
      );
      expect(() => verify(sources)).toThrow("must await withAggregateLock");
    });

    test("raw SQL locks and bare mentions of the helper do not count", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          imports: 'import { lockExample } from "@/api/services/example-lock";',
          body: "await safeDb(async (tx) => { await lockExample(tx); });",
        }),
      );
      for (const callee of [
        'import { sql } from "drizzle-orm"; export const lockExample = async (tx) => { await tx.execute(sql`SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`); };',
        `${lockImport} export const lockExample = async (tx) => { const lock = withAggregateLock; await lock({aggregate: "workspace", id, tx}); };`,
        'export const lockExample = async (tx) => { await withAggregateLock({aggregate: "workspace", id, tx}); };',
      ]) {
        sources.set(service, callee);
        expect(() => verify(sources)).toThrow("must await withAggregateLock");
      }
    });

    test("a chat's row counts as held by the registry function that records it, alone or behind the hold fence", () => {
      const declaration = '{type: "aggregate", aggregates: ["chatThread"]}';
      const recorder =
        "const retainChatRow = ({ rows, threadId, tx }) => { return rows.length === 1; };";
      const lock = `${recorder} export const lockChat = async ({ threadId, tx }) => { const rows = await tx.execute(threadId); return retainChatRow({ rows, threadId, tx }); };`;
      const registry = "apps/api/src/lib/db/aggregate-lock.ts";
      const holds = "apps/api/src/lib/workspaces/legal-holds/holds.ts";
      const fenced = (body: string) =>
        `import { lockChat } from "@/api/lib/db/aggregate-lock"; export const lockChatBehindFence = async (scope) => { ${body} };`;
      const direct =
        'import { lockChat } from "@/api/lib/db/aggregate-lock"; export const lockExample = async (scope) => { await lockChat(scope); };';
      const behindFence =
        'import { lockChatBehindFence } from "@/api/lib/workspaces/legal-holds/holds"; export const lockExample = async (scope) => { await lockChatBehindFence(scope); };';
      const locked = fenced(
        "const locked = await lockChat(scope); return locked;",
      );
      const sourcesWith = ({
        helper,
        holdsModule = locked,
        rows = lock,
      }: {
        helper: string;
        holdsModule?: string;
        rows?: string;
      }) => {
        const sources = setup();
        sources.set(
          "apps/api/src/lib/db/aggregate-lock-entries/chatThread.ts",
          'export default {rank: 2, kind: "row"} as const;',
        );
        sources.set(registry, rows);
        sources.set(holds, holdsModule);
        sources.set(service, helper);
        sources.set(
          module,
          handlerModule({
            imports:
              'import { lockExample } from "@/api/services/example-lock";',
            body: "await safeDb(async (tx) => { await lockExample({ threadId, tx }); });",
            declaration,
          }),
        );
        return sources;
      };

      expect(verify(sourcesWith({ helper: direct }))).toBe(1);
      expect(verify(sourcesWith({ helper: behindFence }))).toBe(1);

      const reads = `${recorder} export const lockChat = async ({ threadId, tx }) => { const rows = await tx.execute(threadId); return rows.length === 1; };`;
      for (const refused of [
        // The registry's function reads the row and records nothing.
        { helper: direct, rows: reads },
        { helper: behindFence, rows: reads },
        // The fence's owner locks no row, or does not wait for the lock.
        { helper: behindFence, holdsModule: fenced("await fenceOnly(scope);") },
        { helper: behindFence, holdsModule: fenced("void lockChat(scope);") },
        // The helper does not wait for the lock.
        { helper: direct.replace("await lockChat(", "lockChat(") },
        // Another module's function of the same name.
        {
          helper: direct.replace(
            "@/api/lib/db/aggregate-lock",
            "@/api/lib/fake",
          ),
        },
      ]) {
        expect(() => verify(sourcesWith(refused))).toThrow(
          "must await withAggregateLock",
        );
      }
    });

    test("independent declarations keep working", () => {
      const sources = setup();
      sources.set(
        module,
        handlerModule({
          body: "await safeDb(async (tx) => {});",
          declaration:
            '{type: "independent", reason: "Fixture writes no aggregate."}',
        }),
      );
      expect(verify(sources)).toBe(1);
    });
  });
});
