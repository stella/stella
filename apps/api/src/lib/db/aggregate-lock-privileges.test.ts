import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { stella } from "@/api/db/rls";
import {
  aggregateFences,
  aggregateRecorder,
  OWNER_LOCKED_TABLES_OUTSIDE_CENSUS,
} from "@/api/tests/fixtures/aggregate-lock-order";

import { AGGREGATE_LOCKS, withAggregateLock } from "./aggregate-lock";
import type { AggregateLockHolder } from "./aggregate-lock-definition";
import policyCensus from "./role-policy-census.json" with { type: "json" };
import roleCensus from "./role-privilege-census.json" with { type: "json" };

const ROW_LOCK_CLAUSE = /\bFOR (?:UPDATE|NO KEY UPDATE|SHARE|KEY SHARE)\b/u;
const LOCKED_TABLE = /\bFROM "public"\."(?<table>[^"]+)"/u;

// The census lists a role's privileges only beyond PUBLIC's, so the role can
// also use whatever PUBLIC holds.
const applicationPrivileges = new Set([
  ...(roleCensus.roles.find(({ role }) => role === stella.name)?.privileges ??
    []),
  ...roleCensus.public,
]);

// Row-locking clauses need UPDATE on the table or on at least one column,
// as PostgreSQL resolves it for the role (`EFFECTIVE`).
const applicationHasUpdate = (table: string) =>
  applicationPrivileges.has(`table:public.${table}:UPDATE:EFFECTIVE`) ||
  [...applicationPrivileges].some(
    (privilege) =>
      privilege.startsWith(`column:public.${table}.`) &&
      privilege.endsWith(":UPDATE:EFFECTIVE"),
  );

type RowSecurity = { enabled: boolean; forced: boolean };
type TablePolicy = Pick<
  (typeof policyCensus)[number],
  "command" | "permissive" | "roles" | "using"
>;

const ROW_SECURITY =
  /^table:public\.(?<table>[^:]+):RLS_(?<fact>ENABLED|FORCED):(?<value>true|false)$/u;

const rowSecurity = new Map<string, RowSecurity>();
for (const line of [
  ...roleCensus.public,
  ...roleCensus.roles.flatMap(({ privileges }) => privileges),
]) {
  const { table, fact, value } = ROW_SECURITY.exec(line)?.groups ?? {};
  if (table === undefined) {
    continue;
  }
  const known = rowSecurity.get(table) ?? { enabled: false, forced: false };
  rowSecurity.set(table, {
    enabled: fact === "ENABLED" ? value === "true" : known.enabled,
    forced: fact === "FORCED" ? value === "true" : known.forced,
  });
}

// A lock reads the row under the SELECT policies and takes it under the
// UPDATE policies.
const LOCK_COMMANDS = ["SELECT", "UPDATE"] as const;

type RowSecurityRefusesOptions = {
  holder: AggregateLockHolder;
  security: RowSecurity;
  policies: readonly TablePolicy[];
};

/**
 * Whether row security leaves every row out of the holder's lock. PostgreSQL
 * raises no error for it, so the refusal reads as "no such row". The owner of
 * a table is held to its policies only where row security is forced.
 */
const rowSecurityRefusesEveryRow = ({
  holder,
  security,
  policies,
}: RowSecurityRefusesOptions) => {
  if (!security.enabled || (holder === "owner" && !security.forced)) {
    return false;
  }
  return LOCK_COMMANDS.some((command) => {
    const applied = policies.filter(
      (policy) =>
        (policy.command === command || policy.command === "ALL") &&
        policy.roles.some(
          (role) =>
            role === "public" ||
            (holder === "application" && role === stella.name),
        ),
    );
    return (
      applied.some(
        ({ permissive, using }) =>
          permissive === "RESTRICTIVE" && using === "false",
      ) ||
      !applied.some(
        ({ permissive, using }) =>
          permissive === "PERMISSIVE" && using !== "false",
      )
    );
  });
};

const refusesEveryRow = (holder: AggregateLockHolder, table: string) =>
  rowSecurityRefusesEveryRow({
    holder,
    security:
      rowSecurity.get(table) ??
      panic(`The census records no row security for public.${table}`),
    policies: policyCensus.filter(
      (policy) => policy.schema === "public" && policy.table === table,
    ),
  });

const applicationCanLock = (table: string) =>
  applicationHasUpdate(table) && !refusesEveryRow("application", table);

/** Every physical shape a registered aggregate locks, one acquisition each. */
const fences = () => {
  const registered = aggregateFences();
  const workspaceMemberCleanup = {
    aggregate: "memberCleanup",
    id: {
      type: "workspace-member",
      id: "member-claim",
      workspaceId: registered.workspace.id.id,
    },
    mode: "update",
  } as const;
  return [...Object.values(registered), workspaceMemberCleanup];
};

const lockedTables = async (fence: ReturnType<typeof fences>[number]) => {
  const { tx, statements } = aggregateRecorder();
  await withAggregateLock({ ...fence, tx });
  return statements
    .filter(({ sql }) => ROW_LOCK_CLAUSE.test(sql))
    .map(
      ({ sql }) =>
        LOCKED_TABLE.exec(sql)?.groups?.["table"] ??
        `unparsed row lock: ${sql}`,
    );
};

describe("aggregate row locks and the application role's grants", () => {
  test("the census records the application role", () => {
    expect(applicationPrivileges.size).toBeGreaterThan(0);
  });

  test("a granted table whose policies refuse every update is not lockable", () => {
    expect(applicationHasUpdate("document_processing_runs")).toBe(true);
    expect(applicationCanLock("document_processing_runs")).toBe(false);
    expect(applicationCanLock("entities")).toBe(true);
  });

  const refusing = {
    command: "ALL",
    permissive: "PERMISSIVE",
    roles: ["public"],
    using: "false",
  };
  const open = { ...refusing, using: "true" };
  test.each([
    {
      name: "a forced table with a false policy refuses its owner",
      holder: "owner",
      security: { enabled: true, forced: true },
      policies: [refusing],
      refused: true,
    },
    {
      name: "a forced table whose policies name other roles refuses its owner",
      holder: "owner",
      security: { enabled: true, forced: true },
      policies: [{ ...open, roles: [stella.name] }],
      refused: true,
    },
    {
      name: "a table that does not force row security admits its owner",
      holder: "owner",
      security: { enabled: true, forced: false },
      policies: [refusing],
      refused: false,
    },
    {
      name: "a table without row security admits the application",
      holder: "application",
      security: { enabled: false, forced: false },
      policies: [refusing],
      refused: false,
    },
    {
      name: "a false SELECT policy refuses the application",
      holder: "application",
      security: { enabled: true, forced: false },
      policies: [
        { ...refusing, command: "SELECT" },
        { ...open, command: "UPDATE" },
      ],
      refused: true,
    },
    {
      name: "open SELECT and UPDATE policies admit the application",
      holder: "application",
      security: { enabled: true, forced: true },
      policies: [
        { ...open, command: "SELECT" },
        { ...open, command: "UPDATE" },
      ],
      refused: false,
    },
  ] as const)("$name", ({ holder, security, policies, refused }) => {
    expect(
      rowSecurityRefusesEveryRow({
        holder,
        security,
        policies: policies.map((policy) => ({
          ...policy,
          roles: [...policy.roles],
        })),
      }),
    ).toBe(refused);
  });

  test("every row aggregate locks a table its declared holder can lock", async () => {
    const acquisitions = await Promise.all(
      fences().map(async (fence) => ({
        aggregate: fence.aggregate,
        tables: await lockedTables(fence),
      })),
    );
    const problems: string[] = [];
    const outsideCensus = new Set<string>();
    for (const fence of acquisitions) {
      const definition = AGGREGATE_LOCKS[fence.aggregate];
      const { tables } = fence;
      if (definition.kind === "advisory") {
        if (tables.length > 0) {
          problems.push(
            `${fence.aggregate} is advisory but row-locks ${tables.join(", ")}`,
          );
        }
        continue;
      }
      if (tables.length === 0) {
        problems.push(`${fence.aggregate} is a row aggregate but locks no row`);
      }
      for (const table of tables) {
        const lockable = applicationCanLock(table);
        if (definition.holder === "application" && !lockable) {
          problems.push(
            `${fence.aggregate} locks public.${table}, where role ${stella.name} has no UPDATE or its policies refuse every row; declare holder "owner"`,
          );
        }
        if (definition.holder === "owner" && !rowSecurity.has(table)) {
          outsideCensus.add(table);
        } else if (
          definition.holder === "owner" &&
          refusesEveryRow("owner", table)
        ) {
          problems.push(
            `${fence.aggregate} locks public.${table}, whose forced row security refuses its owner every row`,
          );
        }
        if (definition.holder === "owner" && lockable) {
          problems.push(
            `${fence.aggregate} declares holder "owner" but role ${stella.name} can lock public.${table}; declare holder "application"`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
    expect([...outsideCensus].toSorted()).toEqual(
      OWNER_LOCKED_TABLES_OUTSIDE_CENSUS.toSorted(),
    );
  });
});
