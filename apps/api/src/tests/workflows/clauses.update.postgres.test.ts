import { setSystemTime } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import getClause from "@/api/handlers/clauses/get";
import updateClause from "@/api/handlers/clauses/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateClause,
  "a stale clause edit conflicts, a retried autosave keeps its edit time, and publishing it adds one readable version",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, actorUserId, read, before, target }) => {
        const url = `https://example.test/v1/clauses/${target.id}`;
        const params = { clauseId: target.id };
        const body = [
          { text: "Two years.", runs: [{ text: "Two years.", bold: true }] },
        ];
        const input = (
          expectedBody: typeof target.body,
          snapshotVersion = false,
          version = target.updatedAt,
        ) =>
          createTestHandlerContext<Parameters<typeof updateClause.handler>[0]>({
            ...context("owner", new Request(url, { method: "POST" })),
            params,
            body: v.parse(updateClause.config.body, {
              expectedUpdatedAt: version.toISOString(),
              body,
              expectedBody,
              snapshotVersion,
            }),
          });
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        const publishedAt = new Date("2026-01-02T11:00:00Z");
        const event = {
          userId: actorUserId,
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
          resourceId: target.id,
        };
        const success = {
          id: target.id,
          title: target.title,
          categoryId: target.categoryId,
          currentVersion: 1,
          updatedAt,
        };
        let requestTime = updatedAt;
        try {
          await verify({
            read,
            before,
            refused: input([{ text: "Outdated terms." }]),
            refusal: {
              code: 409,
              response: {
                message:
                  "Clause body changed. Reload the clause before saving again.",
              },
            },
            retry: () => {
              const version =
                requestTime === updatedAt ? target.updatedAt : updatedAt;
              setSystemTime(requestTime);
              requestTime = new Date("2026-01-02T10:05:00Z");
              return input(target.body, false, version);
            },
            replay: "same-success",
            success,
            after: {
              ...before,
              clauses: {
                ...before.clauses,
                [target.id]: {
                  ...target,
                  body,
                  updatedBy: actorUserId,
                  updatedAt,
                },
              },
              events: [event],
            },
          });

          // The working copy already matches, but the latest version still differs.
          setSystemTime(publishedAt);
          const publish = async (version: Date) =>
            await updateClause.handler(input(body, true, version));
          const published = await publish(updatedAt);
          deepStrictEqual(published, {
            ...success,
            currentVersion: 2,
            updatedAt: publishedAt,
          });
          const saved = await read();
          deepStrictEqual(saved.events, [event, event]);
          deepStrictEqual(
            saved.versions.map((row) => row.version),
            [1, 2],
          );
          deepStrictEqual(saved.versions.at(1)?.body, body);
          setSystemTime(new Date("2026-01-02T11:05:00Z"));
          deepStrictEqual(await publish(publishedAt), published);
          deepStrictEqual(await read(), saved);
          const detail = await getClause.handler(
            createTestHandlerContext<Parameters<typeof getClause.handler>[0]>({
              ...context("owner", new Request(url)),
              params,
            }),
          );
          ok("id" in detail);
          deepStrictEqual(detail.body, body);
          deepStrictEqual(detail.updatedAt, publishedAt);
          deepStrictEqual(detail.currentVersion, 2);
          deepStrictEqual(
            detail.versions.map((row) => row.version),
            [2, 1],
          );
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
