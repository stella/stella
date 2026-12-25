import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { announcedAudiences } from "./announced-audiences";
import { readDeclarations } from "./check-mutation-query-invalidation";
import { ApiModules } from "./handler-modules";
import { createHandlerTableReads } from "./handler-table-reads";
import { inspectMutationQuerySources } from "./mutation-query-census";
import { readBindingProblems, routeKey } from "./read-resource-binding";
import type { TableResource } from "./table-resources";

const schema = {
  functions: new Map([["matter_clients", "SELECT id FROM public.contacts"]]),
  names: new Map([
    ["entities", "entities"],
    ["contacts", "contacts"],
    ["fields", "fields"],
    ["auditLogs", "audit_logs"],
    ["user", "user"],
    ["member", "member"],
    ["workspaceMembers", "workspace_members"],
  ]),
  relations: new Map([
    [
      "entities",
      new Map([
        ["fields", "fields"],
        ["client", "contacts"],
        ["owner", "user"],
      ]),
    ],
    ["workspaceMembers", new Map([["user", "user"]])],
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
export const user = p.pgTable("user", {});
export const member = p.pgTable("member", {});
export const workspaceMembers = p.pgTable("workspace_members", {});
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

type WalkerNames = Partial<
  Pick<
    Parameters<typeof createHandlerTableReads>[0],
    "passedThrough" | "peopleChecks" | "namesTaken" | "readAs"
  >
>;

/** What the handler of `GET /v1/matters/:matterId` reads. */
const readsOf = (
  files: Readonly<Record<string, string>>,
  {
    passedThrough = new Set(),
    peopleChecks = new Set(),
    namesTaken = [],
    readAs = new Map(),
  }: WalkerNames = {},
) => {
  const all = { ...BASE_FILES, ...files };
  const walker = createHandlerTableReads({
    source: (file) => all[file],
    schema,
    passedThrough,
    peopleChecks,
    namesTaken,
    readAs,
  });
  const handler =
    walker.routeHandlers().at(0) ?? panic("The fixture serves no route");
  const { tables, unreadable } = walker.readsOf(handler);
  return {
    route: `${handler.method} ${handler.path}`,
    tables: [...tables.keys()].toSorted(),
    unreadable: unreadable.map(({ reason }) => reason),
    undeclared: walker.undeclared(),
  };
};

const LIST = "apps/api/src/matters/list.ts";
const readsOfHandler = (body: string) =>
  readsOf({
    [LIST]: `
import { auditLogs, contacts, entities, fields, member, user, workspaceMembers } from "@/api/db/schema";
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
      undeclared: [],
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

  test.each([
    ["from", "sql`SELECT 1 FROM contacts`"],
    ["join", "sql`SELECT 1 FROM entities e LEFT JOIN contacts c ON true`"],
    ["update", `sql\`UPDATE contacts SET name = \${name}\``],
    ["using", "sql`DELETE FROM fields USING contacts WHERE true`"],
    ["a template part", `sql\`SELECT 1 FROM \${contacts}\``],
    ["a raw part", `sql\`SELECT 1 FROM \${sql.raw("contacts")}\``],
    ["an identifier", `sql\`SELECT 1 FROM \${sql.identifier("contacts")}\``],
    ["a raw statement", 'sql.raw("SELECT 1 FROM contacts")'],
    ["a raw template", `sql.raw(\`SELECT \${column} FROM contacts\`)`],
    ["a tagged raw text", "sql.raw(String.raw`SELECT 1 FROM contacts`)"],
    [
      "a joined list",
      `sql.raw(ids.map((id) => \`SELECT \${id} FROM contacts\`).join(" UNION "))`,
    ],
    ["a stored function", `sql\`SELECT 1 FROM matter_clients(\${id})\``],
  ])("raw SQL that names a table through %s reads it", (_, statement) => {
    const { tables, unreadable } = readsOfHandler(
      `return tx.execute(${statement});`,
    );
    expect(tables).toContain("contacts");
    expect(unreadable).toEqual([]);
  });

  test("a text handed to raw SQL is read where it is written", () => {
    expect(
      readsOfHandler(
        `const where = (condition: string) => sql\`WHERE \${sql.raw(condition)}\`;
        return where("id IN (SELECT id FROM contacts)");`,
      ),
    ).toMatchObject({ tables: ["contacts"], unreadable: [] });
  });

  test("a raw part that names no source is no unknown table", () => {
    expect(
      readsOfHandler(
        `const cast = (type: string) => sql\`\${ids}::\${sql.raw(type)}[]\`; return cast(text);`,
      ),
    ).toMatchObject({ tables: [], unreadable: [] });
  });

  test("a source named by a parameter is each table its type lists", () => {
    expect(
      readsOfHandler(
        `const count = (table: "contacts" | "fields") => sql\`SELECT 1 FROM \${sql.raw(table)}\`; return count(which);`,
      ),
    ).toMatchObject({ tables: ["contacts", "fields"], unreadable: [] });
  });

  test.each([
    ["from", `sql\`SELECT 1 FROM \${sql.raw(table)}\``],
    ["join", `sql\`SELECT 1 FROM fields JOIN \${sql.raw(table)} ON true\``],
    ["update", `sql\`UPDATE \${sql.identifier(table)} SET a = 1\``],
    ["a raw template", `sql.raw(\`SELECT 1 FROM \${table}\`)`],
    [
      "a raw template within another",
      `sql\`SELECT 1 \${sql.raw(\`FROM \${table}\`)}\``,
    ],
    ["a raw statement", "sql.raw(statement)"],
    ["an unknown function", `sql\`SELECT 1 FROM matter_notes(\${id})\``],
  ])("raw SQL it cannot read through %s is reported", (_, statement) => {
    expect(
      readsOfHandler(`return tx.execute(${statement});`).unreadable,
    ).toHaveLength(1);
  });

  test("prose is no SQL", () => {
    expect(
      readsOfHandler(`return \`The count dates from \${day}\`;`),
    ).toMatchObject({ tables: [], unreadable: [] });
  });

  test.each([
    [
      "joined to what it lists",
      ["entities"],
      "tx.select({ name: user.name }).from(entities).leftJoin(user, eq(user.id, entities.ownerId))",
    ],
    [
      "joined as members of the organization",
      ["entities"],
      `tx.select({ name: user.name }).from(entities)
        .innerJoin(member, and(eq(member.userId, entities.ownerId), eq(member.organizationId, id)))
        .innerJoin(user, eq(user.id, member.userId))`,
    ],
    [
      "looked up by the ids it holds",
      [],
      "tx.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))",
    ],
    [
      "a relation that selects a name",
      ["entities"],
      "tx.query.entities.findMany({ with: { owner: { columns: { id: true, name: true } } } })",
    ],
  ])("a person is only named when %s", (_, tables, query) => {
    expect(readsOfHandler(`return ${query};`)).toMatchObject({
      unreadable: [],
      tables,
    });
  });

  test.each([
    [
      "a list of members",
      "member",
      "tx.select({ id: member.userId }).from(member).where(eq(member.organizationId, id))",
    ],
    [
      "a list of people by membership",
      "user",
      `tx.select({ name: user.name }).from(member).innerJoin(user, eq(user.id, member.userId))
        .where(eq(member.organizationId, id))`,
    ],
    [
      "the people of a matter",
      "user",
      "tx.select({ name: user.name }).from(workspaceMembers).innerJoin(user, eq(user.id, workspaceMembers.userId))",
    ],
    [
      "the people of a matter by relation",
      "user",
      "tx.query.workspaceMembers.findMany({ with: { user: { columns: { id: true, name: true } } } })",
    ],
    [
      "a role beside a name",
      "member",
      `tx.select({ role: member.role }).from(entities)
        .innerJoin(member, eq(member.userId, entities.ownerId))`,
    ],
    [
      "a role by id",
      "member",
      "tx.select({ role: member.role }).from(member).where(inArray(member.userId, ids))",
    ],
    [
      "whole rows of a relation",
      "user",
      "tx.query.entities.findMany({ with: { owner: true } })",
    ],
    [
      "one name read and one list",
      "user",
      `[tx.select({ name: user.name }).from(entities).leftJoin(user, eq(user.id, entities.ownerId)),
        tx.select({ name: user.name }).from(user)]`,
    ],
  ])("%s is a read of people", (_, table, query) => {
    expect(readsOfHandler(`return ${query};`).tables).toContain(table);
  });

  test("a named access check hides its people and nothing else", () => {
    const files = {
      [LIST]: `
import { contacts, member } from "@/api/db/schema";
const mayOpen = (tx) => tx.select({ role: member.role }).from(member).innerJoin(contacts, on);
const listMatter = createSafeHandler({}, async ({ tx }) => mayOpen(tx));
export default listMatter;
`,
    };
    expect(readsOf(files).tables).toEqual(["contacts", "member"]);
    expect(
      readsOf(files, { peopleChecks: new Set([`${LIST}#mayOpen`]) }).tables,
    ).toEqual(["contacts"]);
  });

  test.each([
    ["names alone", "ReadonlySet<string>", []],
    ["more than names", "ReadonlyMap<string, Tool>", ["contacts"]],
    ["names it waited for", "Promise<ReadonlySet<string>>", ["contacts"]],
  ])("a read that takes %s from the tools", (_, returned, expected) => {
    const files = {
      [LIST]: `
import { contacts } from "@/api/db/schema";
const buildTools = () => ({ find: (tx) => tx.select().from(contacts) });
const toolNames = (): ${returned} => new Set(Object.keys(buildTools()));
const listMatter = createSafeHandler({}, async () => toolNames());
export default listMatter;
`,
    };
    expect(
      readsOf(files, {
        namesTaken: [{ by: `${LIST}#toolNames`, from: `${LIST}#buildTools` }],
      }).tables,
    ).toEqual(expected);
  });

  test("a table that stands for another one is read in its place", () => {
    const files = {
      [LIST]: `
import { contacts, fields } from "@/api/db/schema";
export default createSafeHandler({}, async ({ tx }) => tx.select().from(fields).innerJoin(contacts, on));
`,
    };
    expect(
      readsOf(files, {
        readAs: new Map([[LIST, new Map([["contacts", "entities"]])]]),
      }).tables,
    ).toEqual(["entities", "fields"]);
  });

  test("a stop names one declaration, and must exist", () => {
    const files = {
      [LIST]: `
import { contacts, entities } from "@/api/db/schema";
const TOOLS = [(tx) => tx.select().from(contacts)];
const readMatter = (tx) => tx.select().from(entities);
const listMatter = createSafeHandler({}, async ({ tx }) => [TOOLS.length, readMatter(tx)]);
export default listMatter;
`,
    };
    expect(readsOf(files).tables).toEqual(["contacts", "entities"]);
    expect(
      readsOf(files, {
        passedThrough: new Set([`${LIST}#TOOLS`, `${LIST}#GONE`]),
      }),
    ).toMatchObject({ tables: ["entities"], undeclared: [`${LIST}#GONE`] });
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
      readsOf(files, { passedThrough: new Set(["apps/api/src/lib/access.ts"]) })
        .tables,
    ).toEqual([]);
  });
});

const tables: Record<string, TableResource> = {
  entities: { type: "announced", resource: "entity" },
  contacts: { type: "announced", resource: "contact" },
  auditLogs: { type: "unannounced", reason: "The log reads when it opens." },
  user: { type: "announced", resource: "user" },
};
const audiencesOf = (files: Readonly<Record<string, string>>) => {
  const source = (file: string) => files[file];
  return announcedAudiences({
    api: new ApiModules(source),
    files: Object.keys(files),
    source,
  });
};
const audiences = audiencesOf({
  "apps/api/src/handlers/sets.ts": `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { ACCOUNT } from "./account";
export const matter = workspaceResourceSetUpdates([RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.CONTACT]);
export const book = organizationResourceSetUpdates(RESOURCE_TYPE.CONTACT);
export const account = userResourceSetUpdates(ACCOUNT);
`,
  "apps/api/src/handlers/account.ts": `
import { RESOURCE_TYPE } from "@stll/api-contract";
export const ACCOUNT = [RESOURCE_TYPE.USER] as const;
`,
});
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
      audiences,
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

  test("a matter's read names what only the organization's events carry for the organization", () => {
    const matter = 'scope: { type: "workspace", workspaceId: id }';
    const matters = 'scope: { type: "workspace-set", workspaceIds: [id] }';
    const people =
      "organizationReads: { organizationId: id, resources: [RESOURCE_TYPE.USER] }";
    const either =
      'scope: id ? { type: "workspace", workspaceId: id } : { type: "organization", organizationId: id }';
    for (const place of [matter, matters, either]) {
      expect(
        problemsOf(
          `{ resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER], ${place} },`,
          ["entities", "user"],
        ),
      ).toEqual(["unheard user"]);
      expect(
        problemsOf(
          `{ resources: [RESOURCE_TYPE.ENTITY], ${place}, ${people} },`,
          ["entities", "user"],
        ),
      ).toEqual([]);
    }
    expect(
      problemsOf(
        `{ resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.USER], ${scope} },`,
        ["entities", "user"],
      ),
    ).toEqual([]);
  });

  test("a matter's read names a type carried by both kinds of event in both lists", () => {
    const matter = 'scope: { type: "workspace", workspaceId: id }';
    const contacts =
      "organizationReads: { organizationId: id, resources: [RESOURCE_TYPE.CONTACT] }";
    const read = ["entities", "contacts"];
    expect(
      problemsOf(
        `{ resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.CONTACT], ${matter} },`,
        read,
      ),
    ).toEqual(["unheard contact"]);
    expect(
      problemsOf(
        `{ resources: [RESOURCE_TYPE.ENTITY], ${matter}, ${contacts} },`,
        read,
      ),
    ).toEqual(["unheard contact"]);
    expect(
      problemsOf(
        `{ resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.CONTACT], ${matter}, ${contacts} },`,
        read,
      ),
    ).toEqual([]);
  });

  test("a reason stands for the organization's events of a type the matter hears itself", () => {
    const declared = (resource: string, reads: string) => `
  // Organization events left out for ${resource}: the client is shown as it was filed.
  { resources: [RESOURCE_TYPE.ENTITY, ${reads}], scope: { type: "workspace", workspaceId: id } },`;
    expect(
      problemsOf(declared("contact", "RESOURCE_TYPE.CONTACT"), [
        "entities",
        "contacts",
      ]),
    ).toEqual([]);
    expect(problemsOf(declared("contact", ""), ["entities"])).toEqual([
      "stale organization contact",
    ]);
    expect(
      problemsOf(declared("user", "RESOURCE_TYPE.USER"), ["entities", "user"]),
    ).toEqual(["unheard user", "stale organization user"]);
  });

  test("an announcement whose type cannot be read is refused", () => {
    expect(() =>
      audiencesOf({
        "apps/api/src/handlers/sets.ts":
          "export const announce = (type) => broadcastWorkspaceResourceSetUpdated(id, type);",
      }),
    ).toThrow("Name the resource type where it is announced");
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
