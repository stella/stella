/**
 * A slug one decision gives up while another asks for it, on concurrent
 * connections. The slug index orders the two writers: the one asking waits
 * on the old index entry until the one giving up ends. If that one commits,
 * the slug is retired and the trigger refuses it as contention, which a
 * writer retries and then reads as retired; if it rolls back, the slug is
 * still held and the ask meets the ordinary slug index.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { CASE_LAW_DECISIONS_SLUG_UIDX } from "@/api/db/online-unique-indexes";
import {
  caseLawDecisionRetiredSlugs,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { CASE_LAW_DECISION_RETIRED_SLUGS_PKEY } from "@/api/handlers/case-law/decisions/retired-slugs";
import { isConcurrentIdentityInsert } from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Client = ReturnType<GatedTestClientScope["openClient"]>;
type ClientTransaction = Parameters<
  Parameters<Client["db"]["transaction"]>[0]
>[0];

const backendPid = async (tx: ClientTransaction) => {
  const pid = (
    await tx.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
  ).at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

const decisionRow = ({
  id,
  sourceId,
  slug,
}: {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  slug: string;
}) => ({
  id,
  sourceId,
  country: "CZE",
  court: "Retired slug fixture court",
  language: "cs",
  caseNumber: `retired-slug-${id}`,
  slug,
});

type Ending = "commit" | "rollback";

class RolledBackError extends Error {
  override name = "RolledBackError";
}

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law retired slugs under concurrent writers (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  /**
   * One decision holding `given`, and a race in which it moves to `kept`
   * while another decision is inserted with `given`; the mover ends as told
   * once the insert is seen waiting on it.
   */
  const raceForGivenSlug = async (ending: Ending) =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      // The insert's lock wait is the point; the test ends it, never a
      // server deadline that can fire while the test is descheduled.
      const open = (): Client =>
        openClient({ connection: { statement_timeout: 0 } });
      const owner = openClient();
      const sourceId = createSafeId<"caseLawSource">();
      const ownerId = createSafeId<"caseLawDecision">();
      const askerId = createSafeId<"caseLawDecision">();
      const given = `given-${ownerId}`;
      const kept = `kept-${ownerId}`;
      await owner.db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: sourceId,
          adapterKey: `retired-slug-${sourceId}`,
          name: "Retired slug fixture source",
        }),
      );
      try {
        await owner.db
          .insert(caseLawDecisions)
          .values(decisionRow({ id: ownerId, sourceId, slug: given }));
        const moverPid = Promise.withResolvers<number>();
        const askerPid = Promise.withResolvers<number>();
        const moved = Promise.withResolvers<undefined>();
        const end = Promise.withResolvers<Ending>();
        const mover = open()
          .db.transaction(async (tx) => {
            moverPid.resolve(await backendPid(tx));
            await tx
              .update(caseLawDecisions)
              .set({ slug: kept })
              .where(eq(caseLawDecisions.id, ownerId));
            moved.resolve(undefined);
            if ((await end.promise) === "rollback") {
              throw new RolledBackError("rolled back by the test");
            }
          })
          .then(() => "committed" as const)
          .catch((error: unknown) =>
            error instanceof RolledBackError
              ? ("rolled back" as const)
              : panic("The slug move failed", { cause: error }),
          );
        await moved.promise;
        const ask = open().db.transaction(async (tx) => {
          askerPid.resolve(await backendPid(tx));
          await tx
            .insert(caseLawDecisions)
            .values(decisionRow({ id: askerId, sourceId, slug: given }));
        });
        await waitForBlockedPid(open().sql, {
          waitingPid: await askerPid.promise,
          holdingPid: await moverPid.promise,
        });
        end.resolve(ending);
        const moveOutcome = await mover;
        const refusal = await rejectionOf(ask);
        const after = {
          retired: (
            await owner.db
              .select({ slug: caseLawDecisionRetiredSlugs.slug })
              .from(caseLawDecisionRetiredSlugs)
              .where(inArray(caseLawDecisionRetiredSlugs.slug, [given, kept]))
          ).map(({ slug }) => slug),
          holders: await owner.db
            .select({ id: caseLawDecisions.id, slug: caseLawDecisions.slug })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId)),
        };
        return { moveOutcome, refusal, ownerId, given, kept, ...after };
      } finally {
        await owner.db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        await owner.db
          .delete(caseLawSources)
          .where(eq(caseLawSources.id, sourceId));
      }
    });

  describe("case-law retired slugs under concurrent writers (postgres)", () => {
    test("a slug given up while another decision asks for it is refused as contention, then reads as retired", async () => {
      const race = await raceForGivenSlug("commit");
      expect(race.moveOutcome).toBe("committed");
      expect(
        isPgConstraintError(
          race.refusal,
          PG_ERROR.UNIQUE_VIOLATION,
          CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
        ),
      ).toBe(true);
      // The writer retries the row, and its retry skips the slug.
      expect(isConcurrentIdentityInsert(race.refusal)).toBe(true);
      expect(race.retired).toEqual([race.given]);
      expect(race.holders).toEqual([{ id: race.ownerId, slug: race.kept }]);
    });

    test("a slug move rolled back while another decision asks for it leaves the slug held, never retired", async () => {
      const race = await raceForGivenSlug("rollback");
      expect(race.moveOutcome).toBe("rolled back");
      expect(
        isPgConstraintError(
          race.refusal,
          PG_ERROR.UNIQUE_VIOLATION,
          CASE_LAW_DECISIONS_SLUG_UIDX,
        ),
      ).toBe(true);
      expect(isConcurrentIdentityInsert(race.refusal)).toBe(false);
      expect(race.retired).toEqual([]);
      expect(race.holders).toEqual([{ id: race.ownerId, slug: race.given }]);
    });
  });
}
