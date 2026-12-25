import { setSystemTime } from "bun:test";
import * as v from "valibot";

import updateNarrative from "@/api/handlers/saved-time-narratives/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withNarratives } from "@/api/tests/helpers/saved-narrative-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateNarrative,
  "rewording a personal narrative keeps its name and language, the owner's other entry and a colleague’s copy",
  async (verify, databaseUrl) => {
    await withNarratives(
      databaseUrl,
      async ({
        context,
        createdAt,
        target,
        other,
        peerId,
        copy,
        read,
        userId,
      }) => {
        const narrative = "Revize smlouvy a dodatku";
        const updatedAt = "2026-12-01T09:00:00.000Z";
        const input = (id: typeof target.id) =>
          createTestHandlerContext<
            Parameters<typeof updateNarrative.handler>[0]
          >({
            ...context("PATCH", "owner", { personalId: id }),
            params: { id },
            body: v.parse(updateNarrative.config.body, { narrative }),
          });
        setSystemTime(new Date(updatedAt));
        try {
          await verify({
            read,
            before: {
              own: new Set([target, other]),
              peer: new Set([copy]),
              events: [],
            },
            refused: input(peerId),
            refusal: {
              code: 404,
              response: { message: "Saved time narrative not found" },
            },
            retry: input(target.id),
            success: {
              id: target.id,
              name: target.name,
              narrative,
              narrativeLanguage: target.narrativeLanguage,
              createdAt: createdAt.toISOString(),
              updatedAt,
            },
            after: {
              own: new Set([{ ...target, narrative }, other]),
              peer: new Set([copy]),
              events: [
                { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
