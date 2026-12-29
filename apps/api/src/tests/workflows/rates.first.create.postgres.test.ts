import { expect } from "bun:test";
import { eq } from "drizzle-orm";

import { rateEntries, rateTables } from "@/api/db/schema";
import first from "@/api/handlers/rates/first/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  firstRateTerms as terms,
  withUnpricedMatter,
} from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  first,
  "the first matter rate and both audits commit together and replay once",
  async (verify, databaseUrl) => {
    await withUnpricedMatter(
      databaseUrl,
      async ({ context, userId, scopedRead, readEvents, workspaceId }) => {
        const input = (
          person: typeof userId,
          role: "owner" | "intern" = "owner",
        ) =>
          createTestHandlerContext<Parameters<typeof first.handler>[0]>({
            ...context("PUT", role, "/first"),
            body: { ...terms, userId: person },
          });
        const audit = (events: Awaited<ReturnType<typeof readEvents>>) => ({
          eventCount: events.length,
          events: new Set(events),
        });
        const read = async () =>
          await scopedRead(async (tx) => ({
            tables: await tx
              .select({
                id: rateTables.id,
                currency: rateTables.currency,
                isDefault: rateTables.isDefault,
              })
              .from(rateTables)
              .where(eq(rateTables.workspaceId, workspaceId)),
            lines: await tx
              .select({
                id: rateEntries.id,
                rateTableId: rateEntries.rateTableId,
                userId: rateEntries.userId,
                hourlyRate: rateEntries.hourlyRate,
                effectiveFrom: rateEntries.effectiveFrom,
                effectiveTo: rateEntries.effectiveTo,
                activityCodeId: rateEntries.activityCodeId,
              })
              .from(rateEntries)
              .where(eq(rateEntries.workspaceId, workspaceId)),
            ...audit(await readEvents(tx)),
          }));
        const before: Awaited<ReturnType<typeof read>> = {
          tables: [],
          lines: [],
          ...audit([]),
        };
        expect(await first.handler(input(userId, "intern"))).toMatchObject({
          code: 403,
          response: { code: "forbidden" },
        });
        expect(await read()).toEqual(before);
        await verify({
          read,
          before,
          refused: input(mintAuthProviderId<"user">()),
          refusal: {
            code: 400,
            response: {
              code: "rate_entry_user_not_member",
              message: "User is not a member of this organization",
            },
          },
          retry: () => input(userId),
          replay: "stored-response",
          seededIds: [],
          createdPair: {
            keys: ["rateTableId", "rateEntryId"],
            state: (table, line) => ({
              tables: [
                { id: table, currency: terms.currency, isDefault: true },
              ],
              lines: [
                {
                  id: line,
                  rateTableId: table,
                  userId,
                  hourlyRate: cents(terms.hourlyRate),
                  effectiveFrom: terms.effectiveFrom,
                  effectiveTo: null,
                  activityCodeId: null,
                },
              ],
              eventCount: 2,
              events: new Set(
                [table, line].map((resourceId) => ({
                  action: AUDIT_ACTION.CREATE,
                  resourceId,
                  userId,
                })),
              ),
            }),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
