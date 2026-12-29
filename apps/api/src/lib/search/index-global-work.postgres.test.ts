import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { createMembershipScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { TS_HEADLINE_CONFIG } from "@/api/lib/search/highlight";
import {
  searchGlobalAggregations,
  searchGlobalFacet,
  searchGlobalHits,
} from "@/api/lib/search/index-global";
import type { GlobalSearchQuery } from "@/api/lib/search/index-global";
import { readSearchPreview } from "@/api/lib/search/preview";
import {
  buildPlainSearchTsQuery,
  buildSearchTsQuery,
} from "@/api/lib/search/query";
import { searchTitleTierSql } from "@/api/lib/search/search-ranking";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

/**
 * The embedded test database declares `unaccent` IMMUTABLE, so it folds the
 * typed text while planning and would hide the work measured here.
 */
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: every search is explained and answered, before and after the office grows.
setDefaultTimeout(120_000);

/** The one search no document answers. */
const ABSENT_WORD = "zzqxkvbor";
const SEARCHES = [
  "smlouva",
  "smlouva soud",
  "smluova soud",
  '"náhradní plnění"',
  "Hedvika Ostrolucká",
  "Příloha žaloby",
  "rozsudek 10.pdf",
  "quokkovina",
  ABSENT_WORD,
] as const;
/** Quotes, operators, other scripts and lengths a person can type. */
const TYPED_TEXTS = [
  "Žaloba Přehled.pdf",
  "zaloba prehled",
  "ZALOBA",
  "zalboa prehled",
  '"Žaloba Přehled"',
  "žaloba -přehled",
  "Article 1.2",
  "O'Brien 'quoted' \\'",
  "a & b | !c:*",
  "the of and",
  "--- !!!",
  "´",
  "عقد",
  "strasse",
  "%_\\",
  "a".repeat(2900),
  "žaloba přehled ".repeat(60),
];
const PAGE_SIZE = 5;
const FACETS = ["workspace", "editor", "mimeType"] as const;
const OPEN_DOCUMENTS = 300;
const CLOSED_DOCUMENTS = 600;

/** Every word a search looks for, as a document or a matter holds it. */
const SEARCHED_TEXT =
  "smlouva soud náhradní plnění Hedvika Ostrolucká příloha žaloby rozsudek 10 pdf quokkovina zzqxkvbor";

type PlanNode = Record<string, unknown>;

const childrenOf = (node: PlanNode): PlanNode[] => {
  const children = node["Plans"];
  return isUnknownArray(children) ? children.filter(isRecord) : [];
};

const nodesOf = (node: PlanNode): PlanNode[] => [
  node,
  ...childrenOf(node).flatMap(nodesOf),
];

const numberOf = (node: PlanNode, name: string): number => {
  const value = node[name];
  return typeof value === "number" ? value : 0;
};

const planOf = (result: unknown): PlanNode => {
  const row = executedRows(result).at(0);
  const document = isRecord(row) ? row["QUERY PLAN"] : undefined;
  const root = isUnknownArray(document) ? document.at(0) : undefined;
  return isRecord(root) && isRecord(root["Plan"])
    ? root["Plan"]
    : panic("Could not decode the search plan");
};

const TYPED_TEXT_WORK = /\b(?:plain|phrase|websearch_)?to_tsquery\(/u;
/** A query parsed beforehand: comparing with it is no work on the text. */
const PARSED_QUERY = /'(?:[^']|'')*'::tsquery/gu;

/** One value from no table: a statement of its own, or a statement's first step. */
const isTypedTextValue = (node: PlanNode) =>
  (node["Parent Relationship"] === undefined ||
    node["Parent Relationship"] === "InitPlan") &&
  node["Node Type"] === "Result" &&
  childrenOf(node).length === 0;

/** Where a plan handles the typed text more often than once. */
const repeatedTypedText = (plan: PlanNode, typed: string): string[] =>
  nodesOf(plan).flatMap((node) => {
    if (isTypedTextValue(node)) {
      return numberOf(node, "Actual Loops") > 1
        ? [`${String(node["Subplan Name"])} ran again`]
        : [];
    }
    const { Plans: _children, ...own } = node;
    return Object.entries(own)
      .filter(([, value]) => {
        const text = JSON.stringify(value).replaceAll(PARSED_QUERY, "");
        return TYPED_TEXT_WORK.test(text) || text.includes(typed);
      })
      .map(([name]) => `${String(node["Node Type"])}: ${name}`);
  });

const typedTextValues = (plan: PlanNode) =>
  nodesOf(plan).filter(
    (node) =>
      isTypedTextValue(node) &&
      TYPED_TEXT_WORK.test(JSON.stringify(node["Output"])),
  ).length;

describe.skipIf(!enabled)("the work of a matter search (postgres)", () => {
  const { db, cleanUp } = openGatedTestDatabase(
    process.env["DATABASE_URL"] ?? panic("The suite requires DATABASE_URL"),
    { max: 1 },
  );
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const colleagueId = mintAuthProviderId<"user">();
  const openMatterIds = Array.from({ length: 12 }, () =>
    createSafeId<"workspace">(),
  );
  const closedMatterIds = Array.from({ length: 12 }, () =>
    createSafeId<"workspace">(),
  );
  const documentIds: string[] = [];

  const uuids = (ids: readonly string[]) =>
    sql`ARRAY[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::uuid[]`;

  const seedMatters = async (
    ids: readonly string[],
    access: "open" | "closed",
  ) => {
    await db.execute(sql`INSERT INTO workspaces (id, organization_id, name, reference)
      SELECT id, ${organizationId}, 'Matter ' || n, ${access}::text || '-' || n
      FROM unnest(${uuids(ids)}) WITH ORDINALITY matters(id, n)`);
    await db.execute(sql`INSERT INTO properties (id, workspace_id, name, status, content, tool)
      SELECT gen_random_uuid(), id, 'File', 'fresh', '{"version":1,"type":"file"}'::jsonb,
        '{"version":1,"type":"manual-input"}'::jsonb
      FROM unnest(${uuids(ids)}) matters(id)`);
    if (access === "closed") {
      // An assigned-only matter needs its assigned members first.
      await db.execute(sql`INSERT INTO workspace_members (id, workspace_id, user_id)
        SELECT gen_random_uuid(), id, ${colleagueId} FROM unnest(${uuids(ids)}) matters(id)`);
      await db.execute(sql`UPDATE workspaces SET visibility = ${MATTER_VISIBILITY.assignedOnly}
        WHERE id = ANY(${uuids(ids)})`);
    } else {
      // Without a visibility a matter opens to its assigned members only.
      await db.execute(sql`UPDATE workspaces SET visibility = ${MATTER_VISIBILITY.allMembers}
        WHERE id = ANY(${uuids(ids)})`);
    }
    await db.execute(sql`INSERT INTO workspace_search_documents
      (workspace_id, organization_id, title, searchable_text, tsv, updated_at)
      SELECT id, ${organizationId}, 'Matter ' || n, ${SEARCHED_TEXT}::text,
        to_tsvector('public.stella_unaccent', ${SEARCHED_TEXT}::text),
        TIMESTAMPTZ '2026-01-01 00:00:00+00' + n * interval '1 day'
      FROM unnest(${uuids(ids)}) WITH ORDINALITY matters(id, n)`);
  };

  const seedDocuments = async (
    matterIds: readonly string[],
    count: number,
    access: "open" | "closed",
  ) => {
    const ids = Array.from({ length: count }, () => createSafeId<"entity">());
    const versionIds = ids.map(() => createSafeId<"entityVersion">());
    if (access === "open") {
      documentIds.push(...ids);
    }
    const series = sql`FROM unnest(${uuids(ids)}, ${uuids(versionIds)})
      WITH ORDINALITY documents(id, version_id, n)`;
    const matter = sql`(${uuids(matterIds)})[1 + n % ${matterIds.length}::integer]`;
    await db.execute(sql`INSERT INTO entities (id, workspace_id, kind, name, last_edited_by)
      SELECT id, ${matter}, 'document', 'Document ' || n,
        (ARRAY[${userId}, ${colleagueId}]::text[])[1 + n % 2] ${series}`);
    await db.execute(sql`INSERT INTO entity_versions (id, workspace_id, entity_id)
      SELECT version_id, ${matter}, id ${series}`);
    await db.execute(sql`UPDATE entities e SET current_version_id = version_id
      ${series} WHERE e.id = documents.id`);
    await db.execute(sql`INSERT INTO fields (id, workspace_id, property_id, entity_version_id, content)
      SELECT gen_random_uuid(), p.workspace_id, p.id, documents.version_id,
        jsonb_build_object('type', 'file', 'version', 1, 'mimeType',
          (ARRAY[${PDF_MIME_TYPE}, ${DOCX_MIME_TYPE}, 'text/plain']::text[])[1 + n % 3])
      ${series} JOIN properties p ON p.workspace_id = ${matter}`);
    const body =
      access === "closed"
        ? sql`${SEARCHED_TEXT}::text`
        : sql`concat_ws(' ', 'zápis ' || n,
          CASE WHEN n % 5 < 2 THEN 'smlouva o dílo' END,
          CASE WHEN n % 5 = 0 THEN 'rozhodl soud' END,
          CASE WHEN n % 10 = 3 THEN 'náhradní plnění' END,
          CASE WHEN n % 50 = 10 THEN 'Hedvika Ostrolucká' END,
          CASE WHEN n % 50 = 20 THEN 'quokkovina' END)`;
    const title =
      access === "closed"
        ? sql`${SEARCHED_TEXT}::text`
        : sql`CASE n % 4 WHEN 0 THEN 'Smlouva ' || n || '.docx'
            WHEN 1 THEN 'Příloha žaloby ' || n ELSE 'rozsudek ' || n || '.pdf' END`;
    await db.execute(sql`INSERT INTO search_documents
      (entity_id, organization_id, workspace_id, kind, title, searchable_text, tsv, updated_at)
      SELECT id, ${organizationId}, matter_id, 'document', title, body,
        to_tsvector('public.stella_unaccent', title || ' ' || body),
        TIMESTAMPTZ '2026-01-01 00:00:00+00' + (n % 7) * interval '1 day'
      FROM (SELECT id, n, ${matter} AS matter_id, ${title} AS title, ${body} AS body ${series}) d`);
    await expectDocumentsToOpen(access);
  };

  /** Searches that find nothing would agree on any answer and rank no title. */
  const expectDocumentsToOpen = async (access: "open" | "closed") => {
    const present = SEARCHES.filter((text) => text !== ABSENT_WORD);
    const foundBy = async (
      reader: ScopedDb,
      matterIds: SafeId<"workspace">[],
    ) => {
      const found: string[] = [];
      for (const text of present) {
        // db-await-in-loop: one connection serves the suite
        const { hits } = (
          await searchGlobalHits(
            queryOf(text, {
              selectedWorkspaceIds: matterIds,
              types: ["document"],
            }),
            { scopedDb: reader },
          )
        ).unwrap();
        if (hits.length > 0) {
          found.push(text);
        }
      }
      return found;
    };
    if (access === "open") {
      expect(await foundBy(scopedDb, openMatterIds)).toEqual(present);
      return;
    }
    expect(await foundBy(scopedDb, closedMatterIds)).toEqual([]);
    expect(await foundBy(colleagueDb, closedMatterIds)).toEqual(present);
  };

  beforeAll(async () => {
    await db.insert(user).values(
      [userId, colleagueId].map((id) => ({
        id,
        name: `Editor ${id}`,
        email: `${id}@example.test`,
      })),
    );
    await db.insert(organization).values({
      id: organizationId,
      name: "Search work office",
      slug: organizationId,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await recordNewOrganizationAccessState(db, {
      organizationId,
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    await db.insert(member).values(
      [userId, colleagueId].map((id) => ({
        id: mintAuthProviderIdValue(),
        userId: id,
        organizationId,
        role: "member",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      })),
    );
    await seedMatters(openMatterIds, "open");
    await seedDocuments(openMatterIds, OPEN_DOCUMENTS, "open");
  });

  afterAll(() => {
    documentIds.length = 0;
  });

  cleanUp(async () => {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(inArray(user.id, [userId, colleagueId]));
  });

  const scopedDb: ScopedDb = createMembershipScopedDb(markRlsDatabase(db), {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId,
  });
  const colleagueDb: ScopedDb = createMembershipScopedDb(markRlsDatabase(db), {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId: colleagueId,
  });

  /** Explains each statement in its own scope, right before it runs. */
  const explaining = (plans: PlanNode[]): ScopedDb => {
    const explained: ScopedDb = async (read) =>
      await scopedDb(
        async (tx) =>
          await read(
            new Proxy(tx, {
              get: (target, property) => {
                if (property === "execute") {
                  return async (query: SQL, ...rest: unknown[]) => {
                    plans.push(
                      planOf(
                        await target.execute(
                          sql`EXPLAIN (ANALYZE, VERBOSE, TIMING OFF, FORMAT JSON) ${query}`,
                        ),
                      ),
                    );
                    const answer: unknown = await Reflect.apply(
                      target.execute,
                      target,
                      [query, ...rest],
                    );
                    return answer;
                  };
                }
                const value: unknown = Reflect.get(target, property, target);
                return typeof value === "function"
                  ? (...args: readonly unknown[]): unknown =>
                      Reflect.apply(value, target, args)
                  : value;
              },
            }),
          ),
      );
    return explained;
  };

  const queryOf = (
    text: string,
    filters: Partial<GlobalSearchQuery> = {},
  ): GlobalSearchQuery => ({
    query: text,
    organizationId,
    userId,
    // Every matter, closed ones included: the row policies decide.
    accessibleWorkspaceIds: [...openMatterIds, ...closedMatterIds],
    selectedWorkspaceIds: [],
    types: [],
    grantedScopes: undefined,
    editedByUserIds: [],
    mimeTypes: [],
    limit: PAGE_SIZE,
    ...filters,
  });

  type Reading = { name: string; answer: unknown; plans: PlanNode[] };

  /** Two pages, the counts, each facet and a preview of one search. */
  const readSearch = async (query: GlobalSearchQuery): Promise<Reading[]> => {
    const readings: Reading[] = [];
    const read = async <T>(
      name: string,
      run: (tracked: ScopedDb) => Promise<T>,
    ): Promise<T> => {
      const plans: PlanNode[] = [];
      const answer = await run(explaining(plans));
      readings.push({ name, answer, plans });
      return answer;
    };
    const first = await read("first page", async (tracked) =>
      (await searchGlobalHits(query, { scopedDb: tracked })).unwrap(),
    );
    const { nextCursor } = first;
    if (nextCursor !== null) {
      await read("second page", async (tracked) =>
        (
          await searchGlobalHits(
            { ...query, cursor: nextCursor },
            { scopedDb: tracked },
          )
        ).unwrap(),
      );
    }
    await read(
      "counts",
      async (tracked) =>
        await searchGlobalAggregations(query, { scopedDb: tracked }),
    );
    for (const facet of FACETS) {
      // db-await-in-loop: one connection serves the suite
      await read(
        `${facet} facet`,
        async (tracked) =>
          await searchGlobalFacet(
            { ...query, facet, limit: 20, search: "" },
            tracked,
          ),
      );
    }
    return readings;
  };

  const readAllSearches = async () => {
    const readings: Reading[] = [];
    for (const text of SEARCHES) {
      for (const [label, filters] of [
        ["all", {}],
        ["chosen matters", { selectedWorkspaceIds: openMatterIds.slice(0, 5) }],
        ["filtered", { editedByUserIds: [userId], mimeTypes: [PDF_MIME_TYPE] }],
      ] as const) {
        // db-await-in-loop: one connection serves the suite
        for (const reading of await readSearch(queryOf(text, filters))) {
          readings.push({
            ...reading,
            name: `${text}, ${label}, ${reading.name}`,
          });
        }
      }
      const plans: PlanNode[] = [];
      // db-await-in-loop: one connection serves the suite
      const preview = await readSearchPreview(
        {
          query: text,
          resultId: documentIds.at(9) ?? panic("No seeded document"),
          type: "document",
          organizationId,
          userId,
          accessibleWorkspaceIds: openMatterIds,
        },
        explaining(plans),
      );
      readings.push({
        name: `${text}, preview`,
        answer: preview.unwrap(),
        plans,
      });
    }
    return readings;
  };

  test("the typed text is parsed once per statement", async () => {
    const repeated: string[] = [];
    let parsed = 0;
    for (const text of SEARCHES) {
      // db-await-in-loop: one connection serves the suite
      for (const { name, plans } of await readSearch(queryOf(text))) {
        for (const plan of plans) {
          parsed += typedTextValues(plan);
          repeated.push(
            ...repeatedTypedText(plan, text).map(
              (place) => `${text}, ${name}, ${place}`,
            ),
          );
        }
      }
    }
    expect(repeated).toEqual([]);
    expect(parsed).toBeGreaterThan(0);
  });

  test("documents of other matters change no answer", async () => {
    const answersOf = (readings: readonly Reading[]) =>
      readings.map(({ name, answer }) => ({ name, answer }));

    const before = await readAllSearches();
    await seedMatters(closedMatterIds, "closed");
    await seedDocuments(closedMatterIds, CLOSED_DOCUMENTS, "closed");

    expect(answersOf(await readAllSearches())).toEqual(answersOf(before));
  });

  test("a parsed text answers the same when it is handed on as a value", async () => {
    const bodies = sql.join(
      TYPED_TEXTS.map((body) => sql`${body}`),
      sql`, `,
    );
    // PostgreSQL may group a chain of ORs differently when it reads its own
    // text back, so the answers are compared and not the two queries.
    const answersTo = async (query: SQL) =>
      executedRows(
        await db.execute(sql`SELECT body, tsv @@ query AS matches,
          ts_rank(tsv, query) AS rank,
          ts_headline('public.stella_unaccent'::regconfig, body, query, ${TS_HEADLINE_CONFIG}) AS headline
          FROM (SELECT body, to_tsvector('public.stella_unaccent', body) AS tsv, (${query}) AS query
            FROM unnest(ARRAY[${bodies}]::text[]) typed(body)) documents`),
      );
    for (const typed of TYPED_TEXTS) {
      const parsed = buildSearchTsQuery(typed);
      // db-await-in-loop: one connection serves the suite
      const text = executedRows(
        await db.execute(sql`SELECT (${parsed})::text AS parsed`),
      ).at(0);
      const value = isRecord(text) ? text["parsed"] : undefined;
      const direct = await answersTo(parsed);
      expect(direct, typed).toHaveLength(TYPED_TEXTS.length);
      expect(await answersTo(sql`${value}::tsquery`), typed).toEqual(direct);
    }
  });

  test("a title's tier follows its definition for every kind of typed text", async () => {
    const titles = [
      "Žaloba Přehled.pdf",
      "zaloba prehled",
      "Žaloba Přehled - poznámky.docx",
      "Přehled o žalobě",
      "Article 1.2",
      "Notes on Article 1.2",
      "The of and",
      "عقد الإيجار",
      "Łódź — Straße №5",
      "   ",
      "",
      "a".repeat(3000),
    ];
    for (const typed of TYPED_TEXTS) {
      const folded = (value: SQL) =>
        sql`lower(unaccent(arabic_normalize(${value})))`;
      const typedValue = sql`${typed.trim()}::text`;
      // db-await-in-loop: one connection serves the suite
      const rows = executedRows(
        await db.execute(sql`SELECT title,
          ${searchTitleTierSql(sql`title`, typed)} AS tier,
          CASE
            WHEN ${folded(sql`title`)} = ${folded(typedValue)} THEN 4
            WHEN starts_with(${folded(sql`title`)}, regexp_replace(${folded(typedValue)}, '\\.(pdf|docx?)$', '')) THEN 3
            WHEN to_tsvector('simple', unaccent(arabic_normalize(title))) @@ ${buildPlainSearchTsQuery(typed)} THEN 2
            ELSE 1
          END AS expected
          FROM unnest(ARRAY[${sql.join(
            titles.map((title) => sql`${title}`),
            sql`, `,
          )}]::text[]) titles(title)`),
      ).filter(isRecord);
      expect(rows, typed).toHaveLength(titles.length);
      expect(
        rows.map(({ title, tier }) => ({ title, tier })),
        typed,
      ).toEqual(rows.map(({ title, expected }) => ({ title, tier: expected })));
    }
  });
});
