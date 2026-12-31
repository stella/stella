import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  billingCodes,
  rateEntries,
  rateTables,
  timeEntries,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updateFirmBillingCode from "@/api/handlers/billing-codes/firm/update";
import updateBillingCode from "@/api/handlers/billing-codes/update";
import createTimeEntry from "@/api/handlers/time-entries/create";
import updateTimeEntry from "@/api/handlers/time-entries/update";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { waitUntilBlockingAny } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const GENERAL = cents(10_000);
const RESEARCH = cents(30_000);

const refusedWith = (message: string) => ({
  code: 409,
  response: {
    code: "billing_code_referenced",
    message,
    hint: "Add a new code with that name instead. The label, sort order and active flag of this one can still change.",
  },
});
const REFUSED = refusedWith("This code keeps its name because rates use it");
const FIRM_REFUSED = refusedWith(
  "A firm-wide activity code keeps its name because rates in any matter may use it",
);

type Fixture = Parameters<Parameters<typeof withTimeEntryWorkflow>[1]>[0];
type CodeScope = "matter" | "organization";
type CodeFields = {
  code?: string;
  label?: string;
  active?: boolean;
  sortOrder?: number;
};
type NewCode = { code: string; type?: "activity" | "task" };

const seed = async (
  { db, organizationId, workspaceId, userId, context }: Fixture,
  scope: CodeScope,
) => {
  const rateTableId = createSafeId<"rateTable">();
  await db.insert(rateTables).values({
    id: rateTableId,
    organizationId,
    workspaceId,
    name: "Matter rates",
    scope: "matter",
    isDefault: true,
    currency: "EUR",
  });
  const line = {
    workspaceId,
    rateTableId,
    effectiveFrom: "2026-01-01",
  };
  await db.insert(rateEntries).values({
    ...line,
    id: createSafeId<"rateEntry">(),
    userId,
    hourlyRate: GENERAL,
  });
  const rateFor = (activityCodeId: SafeId<"billingCode">) => ({
    ...line,
    id: createSafeId<"rateEntry">(),
    activityCodeId,
    hourlyRate: RESEARCH,
  });
  const addCode = async ({ code, type = "activity" }: NewCode) => {
    const id = createSafeId<"billingCode">();
    await db.insert(billingCodes).values({
      id,
      organizationId,
      workspaceId: scope === "matter" ? workspaceId : null,
      scope,
      type,
      code,
      label: code,
    });
    return id;
  };
  const addPricedCode = async (code: string) => {
    const id = await addCode({ code });
    await db.insert(rateEntries).values(rateFor(id));
    return id;
  };
  const readCode = async (id: SafeId<"billingCode">) =>
    (
      await db
        .select({
          code: billingCodes.code,
          label: billingCodes.label,
          active: billingCodes.active,
          sortOrder: billingCodes.sortOrder,
        })
        .from(billingCodes)
        .where(eq(billingCodes.id, id))
    ).at(0) ?? panic("The code is gone");
  const change = async (
    id: SafeId<"billingCode">,
    fields: CodeFields,
  ): Promise<unknown> => {
    const attempt = context("PATCH", "owner");
    const body = { id, ...fields };
    return scope === "matter"
      ? await updateBillingCode.handler(
          createTestHandlerContext<
            Parameters<typeof updateBillingCode.handler>[0]
          >({ ...attempt, body }),
        )
      : await updateFirmBillingCode.handler(
          createTestHandlerContext<
            Parameters<typeof updateFirmBillingCode.handler>[0]
          >({
            ...attempt,
            // The caller opens no matter, so the matter's rates stay unseen.
            safeDb: createSafeDb(
              markRlsDatabase(db),
              [],
              organizationId,
              userId,
            ),
            body,
          }),
        );
  };
  const readEntry = async (id: SafeId<"timeEntry">) =>
    (
      await db
        .select({ rate: timeEntries.rateAtEntry, day: timeEntries.dateWorked })
        .from(timeEntries)
        .where(eq(timeEntries.id, id))
    ).at(0) ?? panic("The entry is gone");
  const record = async (activityCode: string) => {
    const attempt = context("PUT", "owner");
    attempt.request.headers.set("Idempotency-Key", Bun.randomUUIDv7());
    await createTimeEntry.handler(
      createTestHandlerContext<Parameters<typeof createTimeEntry.handler>[0]>({
        ...attempt,
        body: v.parse(createTimeEntry.config.body, {
          dateWorked: "2026-01-05",
          timezoneId: "Europe/Prague",
          durationMinutes: 60,
          narrative: "Reviewed lease terms",
          activityCode,
        }),
      }),
    );
    const [entry] = await db
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .where(eq(timeEntries.activityCode, activityCode));
    return entry?.id ?? panic("The entry was not recorded");
  };
  const moveDay = async (id: SafeId<"timeEntry">) => {
    await updateTimeEntry.handler(
      createTestHandlerContext<Parameters<typeof updateTimeEntry.handler>[0]>({
        ...context("PATCH", "owner"),
        body: v.parse(updateTimeEntry.config.body, {
          id,
          dateWorked: "2026-01-06",
          timezoneId: "Europe/Prague",
        }),
      }),
    );
    return await readEntry(id);
  };
  return {
    addCode,
    addPricedCode,
    rateFor,
    readCode,
    change,
    record,
    readEntry,
    moveDay,
  };
};

if (!databaseUrl || !runPostgres) {
  describe.skip("the name of an activity code (postgres)", () => {
    test("requires the Postgres test configuration", () =>
      expect(true).toBe(true));
  });
} else {
  const withCodes = async (
    scope: CodeScope,
    run: (
      codes: Awaited<ReturnType<typeof seed>>,
      fixture: Fixture,
    ) => Promise<void>,
  ) =>
    await withTimeEntryWorkflow(databaseUrl, async (fixture) => {
      const codes = await seed(fixture, scope);
      try {
        await run(codes, fixture);
      } finally {
        await fixture.db
          .delete(rateEntries)
          .where(eq(rateEntries.workspaceId, fixture.workspaceId));
      }
    });

  describe.each([
    { scope: "matter", refusal: REFUSED },
    { scope: "organization", refusal: FIRM_REFUSED },
  ] as const)(
    "the name of a $scope activity code with a rate (postgres)",
    ({ scope, refusal }) => {
      test("stays, and recorded time keeps the code's rate on another day", async () => {
        await withCodes(
          scope,
          async ({ addPricedCode, readCode, change, record, moveDay }) => {
            const id = await addPricedCode("A104");
            const entry = await record("A104");
            const before = await readCode(id);
            expect(await change(id, { code: "R1", label: "Other" })).toEqual(
              refusal,
            );
            expect(await readCode(id)).toEqual(before);
            expect(await moveDay(entry)).toEqual({
              rate: RESEARCH,
              day: "2026-01-06",
            });
          },
        );
      });

      test.each(["a104", "A104 "])(
        "stays when only capitals or spaces would change (%p)",
        async (code) => {
          await withCodes(
            scope,
            async ({ addPricedCode, readCode, change }) => {
              const id = await addPricedCode("A104");
              expect(await change(id, { code })).toEqual(refusal);
              expect((await readCode(id)).code).toBe("A104");
            },
          );
        },
      );

      test("does not hold back its label, order or whether it is offered", async () => {
        await withCodes(scope, async ({ addPricedCode, readCode, change }) => {
          const id = await addPricedCode("A104");
          const fields = {
            code: "A104",
            label: "Research",
            active: false,
            sortOrder: 3,
          };
          expect(await change(id, fields)).toEqual({ id });
          expect(await readCode(id)).toEqual(fields);
        });
      });
    },
  );

  describe("the name of a code without a rate (postgres)", () => {
    test("changes in a matter, and its recorded time has the general rate before and after", async () => {
      await withCodes(
        "matter",
        async ({ addCode, readCode, change, record, readEntry, moveDay }) => {
          const id = await addCode({ code: "A104" });
          const entry = await record("A104");
          expect((await readEntry(entry)).rate).toBe(GENERAL);
          expect(await change(id, { code: "R1" })).toEqual({ id });
          expect((await readCode(id)).code).toBe("R1");
          expect((await moveDay(entry)).rate).toBe(GENERAL);
        },
      );
    });

    test("stays when the rate is saved in the same moment", async () => {
      await withCodes(
        "matter",
        async ({ addCode, rateFor, readCode, change }) => {
          const id = await addCode({ code: "A104" });
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const { sql: observer } = openClient();
            const { sql: savingSession, db: savingDb } = openClient();
            const [session] = await savingSession<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid`;
            const savingPid = session?.pid ?? panic("No session");
            const inserted = Promise.withResolvers<undefined>();
            const commit = Promise.withResolvers<undefined>();
            const saving = savingDb.transaction(async (tx) => {
              await tx.insert(rateEntries).values(rateFor(id));
              inserted.resolve(undefined);
              await commit.promise;
            });
            await Promise.race([inserted.promise, saving]);
            const renaming = change(id, { code: "R1" });
            const waited = await waitUntilBlockingAny(observer, savingPid);
            commit.resolve(undefined);
            await saving;
            expect(await renaming).toEqual(REFUSED);
            expect(waited).toBe(true);
          });
          expect((await readCode(id)).code).toBe("A104");
        },
      );
    });

    test("changes for a firm-wide task code, which no rate can name", async () => {
      await withCodes("organization", async ({ addCode, readCode, change }) => {
        const id = await addCode({ code: "L110", type: "task" });
        expect(await change(id, { code: "L120" })).toEqual({ id });
        expect((await readCode(id)).code).toBe("L120");
      });
    });
  });
}
