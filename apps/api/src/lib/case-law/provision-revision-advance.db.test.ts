import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { createSafeId } from "@/api/lib/branded-types";
import type {
  ProvisionRevisionAdvanceCommand,
  ProvisionRevisionAdvanceDb,
} from "@/api/lib/case-law/provision-revision-advance";
import {
  parseProvisionRevisionAdvanceArguments,
  runProvisionRevisionAdvance,
} from "@/api/lib/case-law/provision-revision-advance";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.execute(sql`
    INSERT INTO case_law_provision_extraction_scopes (country, language, status, generation)
    VALUES ('CZE', 'cs', 'active', 1)
    ON CONFLICT ON CONSTRAINT case_law_provision_extraction_scopes_pkey
    DO UPDATE SET status = 'active', generation = case_law_provision_extraction_scopes.generation + 1
  `);
  await db.execute(sql`INSERT INTO case_law_provision_repair_cursors (name, completed_at)
    VALUES ('state-seed', now()), ('scope-bootstrap', now())
    ON CONFLICT (name) DO UPDATE SET completed_at = now()`);
});
afterAll(async () => await client.close());

const ENGINE = "a".repeat(64);
const PROFILE = "b".repeat(64);

const argv = (
  revision: number,
  minCurrent: number,
  { apply = false, engine = ENGINE } = {},
): string[] => [
  "--jurisdiction",
  "CZE",
  "--revision",
  String(revision),
  "--min-current",
  String(minCurrent),
  "--engine-input-digest",
  engine,
  "--profile-digest",
  PROFILE,
  "--projection-revision",
  "1",
  ...(apply ? ["--apply"] : []),
];

const parsed = (args: readonly string[]): ProvisionRevisionAdvanceCommand => {
  const result = parseProvisionRevisionAdvanceArguments(args);
  if (Result.isError(result)) {
    throw new TypeError(`Expected valid arguments: ${result.error.message}`);
  }
  return result.value;
};

const refusedArguments = (args: readonly string[]): string => {
  const result = parseProvisionRevisionAdvanceArguments(args);
  if (!Result.isError(result)) {
    throw new TypeError("Expected the arguments to be refused");
  }
  return result.error.message.split("\n").at(0) ?? "";
};

/** The read-only door's shape: every transaction is READ ONLY. */
const readOnlyDb: ProvisionRevisionAdvanceDb = {
  transaction: async (fn) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      return await fn(tx);
    }),
};
const writeDb: ProvisionRevisionAdvanceDb = {
  transaction: async (fn) => await db.transaction(fn),
};

const run = async (args: readonly string[]) => {
  const lines: string[] = [];
  const command = parsed(args);
  const outcome = await Result.tryPromise(
    async () =>
      await runProvisionRevisionAdvance(command, {
        db: command.apply ? writeDb : readOnlyDb,
        write: (line) => {
          lines.push(line);
        },
      }),
  );
  return {
    lines,
    error: Result.isError(outcome) ? String(outcome.error.cause) : null,
  };
};

const rows = async (query: SQL) => (await db.execute(query)).rows;

const stored = async () => ({
  registry: await rows(sql`SELECT revision, engine_input_digest AS engine
    FROM case_law_provision_extraction_revisions_registry
    WHERE jurisdiction = 'CZE' ORDER BY revision`),
  revision:
    await rows(sql`SELECT desired_revision AS desired, min_current_revision AS "minCurrent"
    FROM case_law_provision_extraction_revisions WHERE jurisdiction = 'CZE'`),
});

const clock = async () =>
  await rows(
    sql`SELECT availability FROM read_case_law_provision_pending('CZE', 'cs', ARRAY[]::text[])`,
  );

describe("arguments", () => {
  test("a run without --apply is a dry run", () => {
    expect(parsed(argv(2, 1))).toEqual({
      jurisdiction: "CZE",
      revision: 2,
      minCurrent: 1,
      engineInputDigest: ENGINE,
      profileDigest: PROFILE,
      projectionRevision: 1,
      apply: false,
    });
    expect(parsed(argv(2, 1, { apply: true })).apply).toBe(true);
  });

  test("malformed input is refused before any database work", () => {
    expect(refusedArguments(argv(1, 2))).toBe(
      "--min-current must not exceed --revision",
    );
    expect(refusedArguments(argv(1, 1, { engine: "A".repeat(64) }))).toBe(
      "--engine-input-digest must be 64 lowercase hex characters",
    );
    expect(
      refusedArguments(["--jurisdiction", "XXX", ...argv(1, 1).slice(2)]),
    ).toBe("--jurisdiction must be a case-law jurisdiction, got: XXX");
    expect(refusedArguments([...argv(1, 1), "--force"])).toBe(
      'Unknown argument "--force"',
    );
    expect(refusedArguments(argv(1, 1).slice(2))).toBe(
      "--jurisdiction is required",
    );
  });
});

describe("advance", () => {
  test("a dry run prints the plan and writes nothing", async () => {
    const { lines, error } = await run(argv(1, 1));
    expect(error).toBeNull();
    expect(lines.at(0)).toBe(
      "CURRENT jurisdiction=CZE desired=null min_current=null changed_at=null",
    );
    expect(lines.at(1)).toStartWith(
      "REGISTRY revision=1 status=absent-would-insert",
    );
    expect(lines).toContain("RESULT desired=1 min_current=1");
    expect(lines.at(-1)).toBe("DRY_RUN apply=false");
    expect(await stored()).toEqual({ registry: [], revision: [] });
  });

  test("apply registers and advances in one transaction; the clock stays available", async () => {
    expect((await run(argv(1, 1, { apply: true }))).error).toBeNull();
    expect(await clock()).toEqual([{ availability: "available" }]);

    const plan = await run(argv(2, 1));
    expect(plan.lines.at(0)).toMatch(
      /^CURRENT jurisdiction=CZE desired=1 min_current=1 changed_at=/u,
    );
    expect(
      plan.lines.some((line) =>
        line.startsWith("CURSOR name=state-seed completed_at="),
      ),
    ).toBe(true);

    const applied = await run(argv(2, 1, { apply: true }));
    expect(applied.error).toBeNull();
    expect(applied.lines.at(-1)).toMatch(
      /^APPLIED desired=2 min_current=1 changed_at=/u,
    );
    expect(await stored()).toEqual({
      registry: [
        { revision: 1, engine: ENGINE },
        { revision: 2, engine: ENGINE },
      ],
      revision: [{ desired: 2, minCurrent: 1 }],
    });
    expect(await clock()).toEqual([{ availability: "available" }]);
  });

  test("a different tuple for a registered revision or a decrease is refused without writing", async () => {
    const before = await stored();
    const mismatch = await run(
      argv(2, 1, { apply: true, engine: "c".repeat(64) }),
    );
    expect(mismatch.error).toMatch(
      /registered for CZE with a different tuple/u,
    );
    expect(mismatch.lines.at(1)).toStartWith(
      "REGISTRY revision=2 status=registered-differs",
    );
    const decrease = await run(argv(1, 1, { apply: true }));
    expect(decrease.error).toMatch(
      /desired revision never decreases \(now 2\)/u,
    );
    expect(await stored()).toEqual(before);
  });

  test("a floor raise that would strand an unqueued extraction is refused", async () => {
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    await db.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name)
      VALUES (${sourceId}, 'provision-revision-advance', 'Test source')`);
    await db.execute(sql`INSERT INTO case_law_decisions (id, source_id, court, case_number,
        metadata, content_hash, decision_date, country, language)
      VALUES (${decisionId}, ${sourceId}, 'Court', '1', '{}'::jsonb, ${"d".repeat(64)},
        '2020-03-01', 'CZE', 'cs')`);
    await db.execute(sql`UPDATE case_law_provision_extractions
      SET due_at = NULL, generation = 1, outcome = 'extracted_zero', published_at = now(),
        published_input_digest = desired_input_digest, published_jurisdiction = 'CZE',
        published_revision = 1, published_projection_digest = sha256('projection'::bytea),
        row_count = 0, rows_digest = ${"e".repeat(64)}
      WHERE decision_id = ${decisionId}`);
    const before = await stored();

    const raise = await run(argv(2, 2, { apply: true }));
    expect(raise.error).toMatch(
      /1 extractions published below revision 2 have no queued work/u,
    );
    expect(raise.lines).toContain("STRANDED below_floor_unqueued=1");
    expect(await stored()).toEqual(before);
  });
});
