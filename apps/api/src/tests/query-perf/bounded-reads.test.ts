import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  BOUNDED_READ_CASES,
  boundedReadViolations,
  type BoundedReadWork,
  measureBoundedRead,
} from "./bounded-reads";
import { dropRetainedQueryPerfFixture, withQueryPerfFixture } from "./fixture";
import { migratedTemplateOf, queryPerfDatabaseName } from "./profiles";
import {
  seedSkewedFixture,
  SKEW_SCALES,
  type SkewScale,
} from "./skewed-fixture";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";

/** The seeded fixture at `scale`, kept while its cases copy it. */
const seededName = (databaseUrl: string, scale: SkewScale) =>
  `${queryPerfDatabaseName("work_meter", migratedTemplateOf(databaseUrl))}_${String(scale)}x`;

/**
 * Every case at `scale`, each on its own copy of one seeded fixture. A read
 * marks the index entries of dead versions it passes and later reads skip
 * them, so a case measured after another over the same entries (a shared
 * boundary row is enough) would touch fewer. The seed reads none of its rows
 * once it made them dead, so each case is the first read of its copy and
 * its count does not depend on which cases ran before it.
 */
const measureAtScale = async (databaseUrl: string, scale: SkewScale) => {
  const name = seededName(databaseUrl, scale);
  const measured = await (async () => {
    const fixture = await withQueryPerfFixture({
      databaseUrl,
      profileId: "work_meter",
      timeoutMs: 90_000,
      retainAs: name,
      run: async (database) => await seedSkewedFixture(database, scale),
    });
    const works: BoundedReadWork[] = [];
    for (const readCase of BOUNDED_READ_CASES) {
      // db-await-in-loop: each case copies the seeded fixture, one after the other.
      works.push(
        await withQueryPerfFixture({
          databaseUrl,
          profileId: "work_meter",
          timeoutMs: 90_000,
          template: name,
          run: async (database) =>
            await measureBoundedRead(database, readCase, fixture),
        }),
      );
    }
    return works;
  })()
    .then((works) => ({ status: "fulfilled", works }) as const)
    .catch((error: unknown) => ({ status: "rejected", error }) as const);
  const dropped = await dropRetainedQueryPerfFixture({
    databaseUrl,
    name,
    profileId: "work_meter",
  })
    .then(() => ({ status: "fulfilled" }) as const)
    .catch((error: unknown) => ({ status: "rejected", error }) as const);
  if (measured.status === "rejected" && dropped.status === "rejected") {
    // Both failures name what to fix: the measurement, and the kept seed
    // database a later run drops before it seeds again.
    throw new AggregateError(
      [measured.error, dropped.error],
      `bounded reads at ${String(scale)}x failed and dropping ${name} failed`,
    );
  }
  if (measured.status === "rejected") {
    throw measured.error;
  }
  if (dropped.status === "rejected") {
    throw dropped.error;
  }
  return measured.works;
};

const DECISIONS = "public.case_law_decisions";

const probe = {
  id: "probe",
  relation: DECISIONS,
  run: async () => await Promise.resolve([]),
  expectedRows: 10,
  unitBudget: 10,
};

const indexRead = (table: string, entriesRead: number): BoundedReadWork => ({
  id: probe.id,
  scale: 1,
  rows: probe.expectedRows,
  touched: entriesRead,
  relations: [
    {
      kind: "index",
      relation: `${table}_pkey`,
      table,
      entriesRead,
      touched: entriesRead,
    },
  ],
});

const atBothScales = (work: BoundedReadWork) => ({
  base: work,
  scaled: { ...work, scale: 4 as const },
});

describe("bounded read assertions", () => {
  test("an index read of the declared table counts as touching it", () => {
    expect(
      boundedReadViolations(probe, atBothScales(indexRead(DECISIONS, 12))),
    ).toEqual([]);
  });

  test("a read that touched only another table fails", () => {
    expect(
      boundedReadViolations(
        probe,
        atBothScales(indexRead("public.case_law_sources", 12)),
      ),
    ).toEqual([
      "probe at 1x touched nothing of public.case_law_decisions, only public.case_law_sources_pkey",
      "probe at 4x touched nothing of public.case_law_decisions, only public.case_law_sources_pkey",
    ]);
  });

  test("a misspelled declared relation fails", () => {
    expect(
      boundedReadViolations(
        { ...probe, relation: "public.case_law_decision" },
        atBothScales(indexRead(DECISIONS, 12)),
      ),
    ).toHaveLength(2);
    expect(
      boundedReadViolations(
        { ...probe, relation: "case_law_decisions" },
        atBothScales(indexRead(DECISIONS, 12)),
      ),
    ).toHaveLength(2);
  });

  test("a read that touched nothing fails", () => {
    const nothing = { ...indexRead(DECISIONS, 0), relations: [] };
    expect(boundedReadViolations(probe, atBothScales(nothing))).toEqual([
      "probe at 1x touched no rows",
      "probe at 1x touched nothing of public.case_law_decisions",
      "probe at 4x touched no rows",
      "probe at 4x touched nothing of public.case_law_decisions",
    ]);
  });
});

describe.skipIf(!enabled)(
  "bounded reads on a skewed population (postgres)",
  () => {
    // timeout: two fixture builds, a copy per case and scale, and every measurement share it.
    test("each bounded read touches the rows of its page at 1x and at 4x", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL");
      const measured = new Map<SkewScale, readonly BoundedReadWork[]>();
      for (const scale of SKEW_SCALES) {
        // db-await-in-loop: each scale seeds its own fixture, one after the other.
        measured.set(scale, await measureAtScale(databaseUrl, scale));
      }
      console.info("bounded-read-work", JSON.stringify([...measured]));
      const violations = BOUNDED_READ_CASES.flatMap((readCase) => {
        const [base, scaled] = SKEW_SCALES.map(
          (scale) =>
            measured.get(scale)?.find(({ id }) => id === readCase.id) ??
            panic(`Missing ${readCase.id} at ${String(scale)}x`),
        );
        return base === undefined || scaled === undefined
          ? panic(`Missing ${readCase.id}`)
          : boundedReadViolations(readCase, { base, scaled });
      });
      expect(violations).toEqual([]);
    }, 300_000);
  },
);
