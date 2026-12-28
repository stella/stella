import { panic, TaggedError } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import { MATTER_VISIBILITIES } from "@stll/api-contract/matter-visibility";
import { WORKSPACE_STATUSES } from "@stll/api-contract/workspace-status";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member, organization, user } from "@/api/db/auth-schema";
import { workspaceMembers, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";

/**
 * `stella_authorized_workspace_ids` answers exactly what the rule says, starts
 * from the member's own assignments under every plan, and keeps the security
 * attributes the row policies rely on.
 */

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const PROPERTY_TIMEOUT_MS = 240_000;
const CREATED_AT = new Date("2026-12-27T00:00:00.000Z");

class FixtureRollback extends TaggedError("FixtureRollback")<{
  message: string;
}> {}

type Tx = Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0];

/** Runs `check` on rows that never leave its transaction. */
const inRolledBackTransaction = async (
  db: GatedTestDb,
  check: (tx: Tx) => Promise<void>,
) => {
  const rollback = new FixtureRollback({
    message: "Roll back the access fixture",
  });
  expect(
    await rejectionOf(
      db.transaction(async (tx) => {
        await check(tx);
        throw rollback;
      }),
    ),
  ).toBe(rollback);
};

/**
 * The rule as three plain reads, kept only as this test's oracle: an
 * assignment, a management role, an internal role.
 */
const RULE_BRANCHES = {
  assignment: `
    SELECT w.id, w.status::text
    FROM public.member m
    JOIN public.workspace_members wm
      ON wm.user_id = m.user_id
    JOIN public.workspaces w
      ON w.id = wm.workspace_id
     AND w.organization_id = m.organization_id
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_user_id`,
  managementRole: `
    SELECT w.id, w.status::text
    FROM public.member m
    JOIN public.workspaces w
      ON w.organization_id = m.organization_id
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_user_id
      AND m.role IN ('owner', 'admin')
      AND (
        w.visibility IN ('admins_and_assigned', 'all_members')
        OR (w.visibility IS NULL AND w.client_id IS NOT NULL)
      )`,
  internalRole: `
    SELECT w.id, w.status::text
    FROM public.member m
    JOIN public.workspaces w
      ON w.organization_id = m.organization_id
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_user_id
      AND m.role IN ('owner', 'admin', 'member', 'intern')
      AND w.visibility = 'all_members'`,
} as const;
type RuleBranch = keyof typeof RULE_BRANCHES;
const BRANCHES = [
  "assignment",
  "managementRole",
  "internalRole",
] as const satisfies readonly RuleBranch[];

const createOracle = async (
  tx: Tx,
  name: string,
  branches: readonly RuleBranch[],
) => {
  await tx.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION pg_temp.${name}(p_organization_id text, p_user_id text)
      RETURNS TABLE (workspace_id uuid, workspace_status text)
      LANGUAGE sql STABLE
      AS $$ ${branches.map((branch) => RULE_BRANCHES[branch]).join(" UNION ")} $$
    `),
  );
};

const FIRMS = 2;
const PEOPLE = 5;

const matterArbitrary = fc.record({
  firm: fc.nat(FIRMS - 1),
  visibility: fc.option(fc.constantFrom(...MATTER_VISIBILITIES), { nil: null }),
  client: fc.boolean(),
  status: fc.constantFrom(...WORKSPACE_STATUSES),
  // The schema assigns members of the matter's firm only; the others are left
  // out when the rows are written. A person of both firms may be assigned in
  // either.
  assigned: fc.uniqueArray(fc.nat(PEOPLE - 1), { maxLength: PEOPLE }),
});
/** Each person's role in each firm, if any. */
const seatsArbitrary = fc.array(
  fc.array(
    fc.option(fc.constantFrom(...ORGANIZATION_ROLE_NAMES), { nil: null }),
    { minLength: FIRMS, maxLength: FIRMS },
  ),
  { minLength: PEOPLE, maxLength: PEOPLE },
);

/**
 * Who leaves the first firm, with the role they hold there. A firm's last
 * owner has to stay, so it is never an owner.
 */
const leaverArbitrary = fc.record({
  person: fc.nat(PEOPLE - 1),
  role: fc.constantFrom(
    ...ORGANIZATION_ROLE_NAMES.filter((role) => role !== "owner"),
  ),
});

const answerSchema = v.object({
  answer: v.array(v.string()),
  rule: v.array(v.string()),
  without_assignment: v.array(v.string()),
  without_management_role: v.array(v.string()),
  without_internal_role: v.array(v.string()),
});

/** Every row a function returns for one person, in order, repeats included. */
const rowsOf = (name: string) =>
  sql.raw(`COALESCE((
    SELECT array_agg(a.workspace_id::text || ' ' || a.workspace_status ORDER BY a.workspace_id, a.workspace_status)
    FROM ${name}(asked.organization_id, asked.user_id) a
  ), ARRAY[]::text[])`);

const planNodeSchema = v.looseObject({
  "Node Type": v.string(),
  "Relation Name": v.optional(v.string()),
  "CTE Name": v.optional(v.string()),
  "Index Cond": v.optional(v.string(), ""),
  "Actual Loops": v.number(),
  "Actual Rows": v.number(),
  "Rows Removed by Filter": v.optional(v.number(), 0),
  "Rows Removed by Index Recheck": v.optional(v.number(), 0),
  Plans: v.optional(v.array(v.unknown()), []),
});
type PlanNode = v.InferOutput<typeof planNodeSchema>;

const planNodes = (node: unknown): PlanNode[] => {
  const plan = v.parse(planNodeSchema, node);
  return [plan, ...plan.Plans.flatMap(planNodes)];
};

const rowsRead = (nodes: readonly PlanNode[], relation: string) =>
  nodes
    .filter((node) => node["Relation Name"] === relation)
    .reduce(
      (sum, node) =>
        sum +
        node["Actual Loops"] *
          (node["Actual Rows"] +
            node["Rows Removed by Filter"] +
            node["Rows Removed by Index Recheck"]),
      0,
    );

/**
 * How many assignments a plan reads, in one scan or many, how many matters its
 * assignment branch reads, and the index conditions of that branch that name
 * the firm: null when no branch starts from the member's assignments. Rows a
 * scan reads and filters out count.
 */
const planWork = (root: unknown) => {
  const nodes = planNodes(root);
  const branch = nodes
    .filter((node) => node["Node Type"] === "Append")
    .flatMap(({ Plans }) => Plans.map(planNodes))
    .find((inBranch) =>
      inBranch.some((node) => node["CTE Name"] === "assigned"),
    );
  return {
    assignmentsRead: rowsRead(nodes, "workspace_members"),
    assignedMatters:
      branch === undefined
        ? null
        : {
            read: rowsRead(branch, "workspaces"),
            scansByFirm: branch
              .map((node) => node["Index Cond"])
              .filter((condition) => condition.includes("organization_id")),
          },
  };
};

/**
 * The assignment branch reads the same matters whichever way the server is
 * told to join and to read an index.
 */
const PLANNER_SETTINGS = (
  ["force_generic_plan", "force_custom_plan"] as const
).flatMap((mode) => [
  { mode, nestedLoops: "on", indexScans: "on" },
  { mode, nestedLoops: "off", indexScans: "on" },
  { mode, nestedLoops: "on", indexScans: "off" },
]);

/** Matters each person of the plan fixture is assigned to. */
const ASSIGNED = 2000;
const SMALL_FIRMS = 3000;

const requireDatabaseUrl = () =>
  process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");

describe.skipIf(!enabled)("the matter access function", () => {
  // timeout: every generated firm is its own PostgreSQL transaction.
  test(
    "the matter access function returns what the rule returns for every person and firm",
    async () => {
      await withGatedTestClients(
        requireDatabaseUrl(),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          const told = new Set<RuleBranch>();
          await assertProperty(
            "the matter access function returns what the rule returns for every person and firm",
            fc.asyncProperty(
              seatsArbitrary,
              fc.array(matterArbitrary, { minLength: 1, maxLength: 10 }),
              leaverArbitrary,
              async (generatedSeats, matters, leaver) => {
                const seats = generatedSeats.map((roles, person) =>
                  person === leaver.person ? roles.with(0, leaver.role) : roles,
                );
                await inRolledBackTransaction(db, async (tx) => {
                  const firms = Array.from({ length: FIRMS }, () => ({
                    id: mintAuthProviderId<"organization">(),
                    clientId: createSafeId<"contact">(),
                  }));
                  const people = seats.map(() => mintAuthProviderId<"user">());
                  const firmAt = (index: number) =>
                    firms.at(index) ?? panic("generated firm");
                  const personAt = (index: number) =>
                    people.at(index) ?? panic("generated person");
                  await tx.insert(organization).values(
                    firms.map(({ id }) => ({
                      id,
                      name: "Access fixture",
                      slug: id,
                      createdAt: CREATED_AT,
                    })),
                  );
                  await tx.insert(user).values(
                    people.map((id) => ({
                      id,
                      name: "Access person",
                      email: `${id}@example.test`,
                    })),
                  );
                  for (const { id } of firms) {
                    // db-await-in-loop: the owner of the access state records one firm at a time.
                    await recordNewOrganizationAccessState(tx, {
                      organizationId: id,
                      now: CREATED_AT,
                    });
                  }
                  const memberships = seats.flatMap((roles, person) =>
                    roles.flatMap((role, firm) =>
                      role === null
                        ? []
                        : [
                            {
                              id: mintAuthProviderIdValue(),
                              organizationId: firmAt(firm).id,
                              userId: personAt(person),
                              role,
                              createdAt: CREATED_AT,
                            },
                          ],
                    ),
                  );
                  if (memberships.length > 0) {
                    await tx.insert(member).values(memberships);
                  }
                  await insertOwnerContacts(
                    tx,
                    firms.map(({ id, clientId }) => ({
                      id: clientId,
                      organizationId: id,
                      type: "person" as const,
                      displayName: "Access client",
                    })),
                  );
                  const stored = matters.map((matter) => ({
                    ...matter,
                    id: createSafeId<"workspace">(),
                  }));
                  await tx.insert(workspaces).values(
                    stored.map(({ id, firm, visibility, client, status }) => ({
                      id,
                      organizationId: firmAt(firm).id,
                      clientId: client ? firmAt(firm).clientId : null,
                      name: "Access matter",
                      reference: id,
                      visibility,
                      status,
                    })),
                  );
                  const assignments = stored.flatMap(({ id, firm, assigned }) =>
                    assigned
                      .filter(
                        (person) => (seats[person]?.[firm] ?? null) !== null,
                      )
                      .map((person) => ({
                        workspaceId: id,
                        userId: personAt(person),
                      })),
                  );
                  if (assignments.length > 0) {
                    await tx.insert(workspaceMembers).values(assignments);
                  }

                  await createOracle(tx, "rule", BRANCHES);
                  for (const dropped of BRANCHES) {
                    // db-await-in-loop: one oracle per branch, on the one connection of the transaction.
                    await createOracle(
                      tx,
                      `without_${dropped.toLowerCase()}`,
                      BRANCHES.filter((branch) => branch !== dropped),
                    );
                  }
                  const askedFirms = [
                    ...firms.map(({ id }) => id),
                    mintAuthProviderId<"organization">(),
                    null,
                  ];
                  const askedPeople = [
                    ...people,
                    mintAuthProviderId<"user">(),
                    null,
                  ];
                  const compare = async () => {
                    const answers = v.parse(
                      v.array(answerSchema),
                      executedRows(
                        await tx.execute(sql`
                      SELECT ${rowsOf("public.stella_authorized_workspace_ids")} AS answer,
                        ${rowsOf("pg_temp.rule")} AS rule,
                        ${rowsOf("pg_temp.without_assignment")} AS without_assignment,
                        ${rowsOf("pg_temp.without_managementrole")} AS without_management_role,
                        ${rowsOf("pg_temp.without_internalrole")} AS without_internal_role
                      FROM (VALUES ${sql.join(
                        askedFirms.flatMap((firm) =>
                          askedPeople.map(
                            (person) => sql`(${firm}::text, ${person}::text)`,
                          ),
                        ),
                        sql`, `,
                      )}) asked (organization_id, user_id)
                    `),
                      ),
                    );
                    expect(answers).toHaveLength(
                      askedFirms.length * askedPeople.length,
                    );
                    for (const row of answers) {
                      expect(row.answer).toEqual(row.rule);
                      const partial = {
                        assignment: row.without_assignment,
                        managementRole: row.without_management_role,
                        internalRole: row.without_internal_role,
                      } satisfies Record<RuleBranch, string[]>;
                      for (const branch of BRANCHES) {
                        if (partial[branch].length !== row.rule.length) {
                          told.add(branch);
                        }
                      }
                    }
                  };
                  await compare();

                  // One person leaves the first firm. The schema takes their
                  // assignments along, so none can outlive the membership. A
                  // matter for assigned people alone opens first, as it needs
                  // someone.
                  const { id: left } = firmAt(0);
                  const person = personAt(leaver.person);
                  await tx
                    .update(workspaces)
                    .set({ visibility: "all_members" })
                    .where(
                      and(
                        eq(workspaces.organizationId, left),
                        inArray(
                          workspaces.id,
                          tx
                            .select({ id: workspaceMembers.workspaceId })
                            .from(workspaceMembers)
                            .where(eq(workspaceMembers.userId, person)),
                        ),
                      ),
                    );
                  expect(
                    await tx
                      .delete(member)
                      .where(
                        and(
                          eq(member.organizationId, left),
                          eq(member.userId, person),
                        ),
                      )
                      .returning({ role: member.role }),
                  ).toEqual([{ role: leaver.role }]);
                  expect(
                    await tx
                      .select({ id: workspaceMembers.id })
                      .from(workspaceMembers)
                      .innerJoin(
                        workspaces,
                        eq(workspaces.id, workspaceMembers.workspaceId),
                      )
                      .where(
                        and(
                          eq(workspaces.organizationId, left),
                          eq(workspaceMembers.userId, person),
                        ),
                      )
                      .limit(1),
                  ).toEqual([]);
                  await compare();
                });
              },
            ),
            { numRuns: 40 },
          );
          // The generated firms notice each branch when it alone is missing.
          expect([...told].toSorted()).toEqual([...BRANCHES].toSorted());
        },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  test("reads the member's assignments and their matters alone, under a stored and a fresh plan", async () => {
    await withGatedTestClients(requireDatabaseUrl(), async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      await inRolledBackTransaction(db, async (tx) => {
        const firm = mintAuthProviderId<"organization">();
        // Firms of one matter each beside one with many matters and long
        // assignment lists: on average a firm then has fewer matters than any
        // list of keys, which favours reading by the firm.
        await tx.execute(sql`
          INSERT INTO organization (id, name, slug, created_at)
          SELECT ${firm} || suffix, 'Access fixture', ${firm} || suffix, ${CREATED_AT.toISOString()}::timestamptz
          FROM (SELECT '' AS suffix UNION ALL SELECT '-' || n FROM generate_series(1, ${SMALL_FIRMS}) n) firms
        `);
        await recordNewOrganizationAccessState(tx, {
          organizationId: firm,
          now: CREATED_AT,
        });
        await tx.execute(sql`
          INSERT INTO "user" (id, name, email)
          SELECT ${firm} || '-p' || n, 'Access person', ${firm} || '-p' || n || '@example.test'
          FROM generate_series(1, 10) n
        `);
        await tx.execute(sql`
          INSERT INTO member (id, organization_id, user_id, role, created_at)
          SELECT ${firm} || '-m' || n, ${firm}, ${firm} || '-p' || n, 'member', ${CREATED_AT.toISOString()}::timestamptz
          FROM generate_series(1, 10) n
        `);
        await tx.execute(sql`
          INSERT INTO workspaces (id, organization_id, name, reference, visibility)
          SELECT md5(${firm} || '-w' || n)::uuid, ${firm} || CASE WHEN n > 3000 THEN '-' || (n - 3000) ELSE '' END,
            'Access matter', 'r' || n, 'admins_and_assigned'
          FROM generate_series(1, ${3000 + SMALL_FIRMS}) n
        `);
        await tx.execute(sql`
          INSERT INTO workspace_members (id, workspace_id, user_id)
          SELECT gen_random_uuid(), md5(${firm} || '-w' || (1 + (p * 97 + k) % 3000))::uuid, ${firm} || '-p' || p
          FROM generate_series(1, 10) p, generate_series(1, ${ASSIGNED}) k
        `);
        await tx.execute(sql`ANALYZE member, workspaces, workspace_members`);

        const source = v.parse(
          v.tuple([v.object({ source: v.string() })]),
          executedRows(
            await tx.execute(sql`
              SELECT p.prosrc AS source FROM pg_catalog.pg_proc p
              WHERE p.oid = 'public.stella_authorized_workspace_ids(text, text)'::regprocedure
            `),
          ),
        )[0].source;
        const work: ReturnType<typeof planWork>[] = [];
        for (const { mode, nestedLoops, indexScans } of PLANNER_SETTINGS) {
          // db-await-in-loop: one planner setting after the other on the one connection.
          await tx.execute(
            sql`SELECT set_config('plan_cache_mode', ${mode}, true), set_config('enable_nestloop', ${nestedLoops}, true), set_config('enable_indexscan', ${indexScans}, true)`,
          );
          // db-await-in-loop: prepared anew, so no setting reuses the plan of the one before.
          await tx.execute(
            sql.raw(
              `PREPARE member_matters (text, text) AS ${source
                .replaceAll("p_organization_id", () => "$1")
                .replaceAll("p_user_id", () => "$2")}`,
            ),
          );
          const [explained] = v.parse(
            v.tuple([
              v.object({
                "QUERY PLAN": v.tuple([v.looseObject({ Plan: v.unknown() })]),
              }),
            ]),
            executedRows(
              // db-await-in-loop: the plan of the settings above.
              await tx.execute(
                sql.raw(
                  `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) EXECUTE member_matters ('${firm}', '${firm}-p1')`,
                ),
              ),
            ),
          );
          work.push(planWork(explained["QUERY PLAN"][0].Plan));
          // db-await-in-loop: the name is free for the next setting.
          await tx.execute(sql`DEALLOCATE member_matters`);
        }
        expect(work).toEqual(
          PLANNER_SETTINGS.map(() => ({
            assignmentsRead: ASSIGNED,
            assignedMatters: { read: ASSIGNED, scansByFirm: [] },
          })),
        );
      });
    });
  });

  test("keeps its security attributes, its settings and its grants", async () => {
    await withGatedTestClients(requireDatabaseUrl(), async ({ openClient }) => {
      const { db } = openClient();
      expect(
        executedRows(
          await db.execute(sql`
            SELECT p.prosecdef AS definer, p.provolatile::text AS volatility,
              p.proleakproof AS leakproof, p.proparallel::text AS parallel,
              p.proisstrict AS strict, l.lanname::text AS language,
              p.proconfig AS config,
              p.proowner = view_rel.relowner AS owned_like_the_view,
              pg_catalog.pg_get_function_result(p.oid) AS result,
              (
                SELECT array_agg(
                  COALESCE(grantee.rolname::text, 'PUBLIC') || ' ' || acl.privilege_type
                  ORDER BY grantee.rolname::text
                )
                FROM pg_catalog.aclexplode(p.proacl) acl
                LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee
                WHERE acl.grantee <> p.proowner
              ) AS grants
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_language l ON l.oid = p.prolang
            CROSS JOIN pg_catalog.pg_class view_rel
            WHERE p.oid = 'public.stella_authorized_workspace_ids(text, text)'::regprocedure
              AND view_rel.oid = 'public.stella_authorized_workspaces'::regclass
          `),
        ),
      ).toEqual([
        {
          definer: true,
          volatility: "s",
          leakproof: false,
          parallel: "u",
          strict: false,
          language: "sql",
          config: [
            "search_path=pg_catalog, pg_temp",
            "plan_cache_mode=force_generic_plan",
          ],
          owned_like_the_view: true,
          result: "TABLE(workspace_id uuid, workspace_status text)",
          grants: ["stella EXECUTE", "stella_correspondence_source EXECUTE"],
        },
      ]);
    });
  });
});
