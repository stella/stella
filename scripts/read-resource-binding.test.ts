import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { readDeclarations } from "./check-mutation-query-invalidation";
import { createHandlerTableReads } from "./handler-table-reads";
import { inspectMutationQuerySources } from "./mutation-query-census";
import { readBindingProblems, routeKey } from "./read-resource-binding";
import type { TableResource } from "./table-resources";

const schema = {
  names: new Map([
    ["entities", "entities"],
    ["contacts", "contacts"],
    ["fields", "fields"],
    ["auditLogs", "audit_logs"],
  ]),
  relations: new Map([
    [
      "entities",
      new Map([
        ["fields", "fields"],
        ["client", "contacts"],
      ]),
    ],
  ]),
};

const BASE_FILES: Readonly<Record<string, string>> = {
  "packages/api-contract/package.json": JSON.stringify({
    exports: { ".": "./src/index.ts" },
  }),
  "packages/api-contract/src/index.ts": 'export const PREFIX = "/v1";',
  "apps/api/src/db/schema.ts": `
export const entities = p.pgTable("entities", {});
export const contacts = p.pgTable("contacts", {});
export const fields = p.pgTable("fields", {});
export const auditLogs = p.pgTable("audit_logs", {});
`,
  "apps/api/src/api-routes.ts": `
import { PREFIX } from "@stll/api-contract";
import { mattersRoute } from "@/api/matters/routes";
export const apiRoutes = mount([mount([mattersRoute], { prefix: PREFIX })]);
`,
  "apps/api/src/matters/routes.ts": `
import listMatter from "./list";
export const mattersRoute = routes(
  { "/:matterId": { GET: listMatter } },
  { prefix: "/matters" },
);
`,
};

/** What the handler of `GET /v1/matters/:matterId` reads. */
const readsOf = (
  files: Readonly<Record<string, string>>,
  passedThrough: ReadonlySet<string> = new Set(),
) => {
  const all = { ...BASE_FILES, ...files };
  const walker = createHandlerTableReads({
    source: (file) => all[file],
    schema,
    passedThrough,
  });
  const handler =
    walker.routeHandlers().at(0) ?? panic("The fixture serves no route");
  const { tables, unreadable } = walker.readsOf(handler);
  return {
    route: `${handler.method} ${handler.path}`,
    tables: [...tables.keys()].toSorted(),
    unreadable: unreadable.map(({ reason }) => reason),
  };
};

const LIST = "apps/api/src/matters/list.ts";
const readsOfHandler = (body: string) =>
  readsOf({
    [LIST]: `
import { auditLogs, contacts, entities, fields } from "@/api/db/schema";
const listMatter = createSafeHandler({}, async ({ tx, options }) => { ${body} });
export default listMatter;
`,
  });

describe("the tables a handler reads", () => {
  test("a route is found under every prefix it is mounted at", () => {
    expect(readsOfHandler("return null;")).toEqual({
      route: "GET /v1/matters/:matterId",
      tables: [],
      unreadable: [],
    });
  });

  test("a selected and a joined table are read, a written one is not", () => {
    expect(
      readsOfHandler(`
        await tx.insert(auditLogs).values({});
        await tx.update(fields).set({}).where(eq(fields.id, contacts.id));
        return tx.select().from(entities).innerJoin(contacts, eq(contacts.id, entities.id));
      `).tables,
    ).toEqual(["contacts", "entities"]);
  });

  test("a table handed to a function is read", () => {
    expect(readsOfHandler('return alias(entities, "parent");').tables).toEqual([
      "entities",
    ]);
  });

  test("the relational query API reads what `with` loads, at every depth", () => {
    expect(
      readsOf({
        [LIST]: `
const WITH_FIELDS = { fields: true };
const listMatter = createSafeHandler({}, async ({ tx }) =>
  tx.query.entities.findMany({ with: { ...WITH_FIELDS, client: { columns: {} } } }));
export default listMatter;
`,
      }),
    ).toMatchObject({
      tables: ["contacts", "entities", "fields"],
      unreadable: [],
    });
    expect(
      readsOfHandler("return tx.query.entities.findMany({ with: options });")
        .unreadable,
    ).toEqual(["the relations of a query on entities"]);
  });

  test("functions are followed across modules, re-exports and lazy imports", () => {
    expect(
      readsOf({
        [LIST]: `
import { readClient } from "@/api/lib/names";
const listMatter = createSafeHandler({}, async ({ tx }) => {
  const { readFields } = await import("@/api/lib/fields");
  return [readClient(tx), readFields(tx)];
});
export default listMatter;
`,
        "apps/api/src/lib/names.ts":
          'export { readClientName as readClient } from "./client";',
        "apps/api/src/lib/client.ts": `
import { contacts, entities } from "@/api/db/schema";
export const readClientName = (tx) => tx.select().from(contacts);
export const readUnrelated = (tx) => tx.select().from(entities);
`,
        "apps/api/src/lib/fields.ts": `
import { fields } from "@/api/db/schema";
export const readFields = (tx) => tx.select().from(fields);
`,
      }).tables,
    ).toEqual(["contacts", "fields"]);
  });

  test("raw SQL is read by its table names", () => {
    expect(
      readsOfHandler(
        `return tx.execute(sql\`select extract(epoch from now()) from \${entities} e join audit_logs a on true -- from contacts\\n\`);`,
      ),
    ).toMatchObject({ tables: ["auditLogs", "entities"], unreadable: [] });
    expect(
      readsOfHandler("await tx.execute(sql`delete from contacts`);").tables,
    ).toEqual([]);
  });

  test("raw SQL whose source is unknown is reported", () => {
    for (const body of [
      `return sql\`select * from \${sql.raw(options.name)}\`;`,
      "return sql`select * from matter_rows(1)`;",
      "return ((text) => sql.raw(text))(options.text);",
    ]) {
      expect(readsOfHandler(body).unreadable).toHaveLength(1);
    }
  });

  test("a module that only decides access is not followed", () => {
    const files = {
      [LIST]: `
import { mayOpen } from "@/api/lib/access";
export default createSafeHandler({}, async ({ tx }) => mayOpen(tx));
`,
      "apps/api/src/lib/access.ts": `
import { contacts } from "@/api/db/schema";
export const mayOpen = (tx) => tx.select().from(contacts);
`,
    };
    expect(readsOf(files).tables).toEqual(["contacts"]);
    expect(
      readsOf(files, new Set(["apps/api/src/lib/access.ts"])).tables,
    ).toEqual([]);
  });
});

const tables: Record<string, TableResource> = {
  entities: { type: "announced", resource: "entity" },
  contacts: { type: "announced", resource: "contact" },
  auditLogs: { type: "unannounced", reason: "The log reads when it opens." },
};
const route = routeKey("GET", "/v1/matters/:matterId");

const problemsOf = (declaration: string, read: readonly string[]) => {
  const sources = [
    {
      file: "apps/web/src/matters.ts",
      text: `
import { queryOptions } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { api } from "@/lib/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const matterOptions = (id: string) => resourceQueryOptions(
  queryOptions({
    queryKey: ["matter", id],
    queryFn: async () => await api.matters({ matterId: id }).get(),
  }),
  ${declaration}
);
`,
    },
  ];
  const declarations = readDeclarations(
    inspectMutationQuerySources(sources),
    sources,
  );
  expect(declarations.map(({ routes }) => routes)).toEqual([[route]]);
  return declarations.flatMap((item) =>
    readBindingProblems({
      declaration: item,
      handlers: new Map([[route, "the handler"]]),
      readsOf: () => ({
        tables: new Map(
          read.map((table) => [table, { table, file: "get.ts", line: 3 }]),
        ),
        unreadable: [],
      }),
      tables,
    }).map(({ key }) => key),
  );
};

describe("a read declaration against its handler", () => {
  const scope = 'scope: { type: "organization", organizationId: id }';

  test("each announced table needs its resource type", () => {
    const declared = `{ resources: [RESOURCE_TYPE.ENTITY], ${scope} },`;
    expect(problemsOf(declared, ["entities", "auditLogs"])).toEqual([]);
    expect(problemsOf(declared, ["entities", "contacts"])).toEqual([
      "lacks contact",
    ]);
  });

  test("a resource named for the organization counts", () => {
    expect(
      problemsOf(
        `{ resources: [RESOURCE_TYPE.ENTITY], ${scope}, organizationReads: { organizationId: id, resources: [RESOURCE_TYPE.CONTACT] } },`,
        ["entities", "contacts"],
      ),
    ).toEqual([]);
  });

  test("an independent read of an announced table is a finding", () => {
    expect(problemsOf('{ type: "independent" },', ["entities"])).toEqual([
      "lacks entity",
    ]);
  });

  test("a table without an entry is a finding", () => {
    expect(problemsOf('{ type: "independent" },', ["fields"])).toEqual([
      "unmapped fields",
    ]);
  });

  test("a reason beside the declaration stands for one resource, while it is true", () => {
    const declared = `
  // Not refreshed by contact: the client is shown as it was filed.
  { resources: [RESOURCE_TYPE.ENTITY], ${scope} },`;
    expect(problemsOf(declared, ["entities", "contacts"])).toEqual([]);
    expect(problemsOf(declared, ["entities"])).toEqual(["stale contact"]);
  });

  test("a read that stays as it was asked is left alone", () => {
    const sources = [
      {
        file: "apps/web/src/answers.ts",
        text: `
import { queryOptions } from "@tanstack/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const answerOptions = () => resourceQueryOptions(
  queryOptions({ queryKey: ["answer"], queryFn: async () => null }),
  { type: "no-live-refresh" },
);
`,
      },
    ];
    expect(
      readDeclarations(inspectMutationQuerySources(sources), sources),
    ).toEqual([]);
  });
});
