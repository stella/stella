import { panic } from "better-result";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import createClause from "@/api/handlers/clauses/create";
import importClauses from "@/api/handlers/clauses/import";
import type { ClauseExportPayload } from "@/api/handlers/clauses/import-export-schema";
import { withClauseCapacity } from "@/api/tests/helpers/clause-capacity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  importClauses,
  "JSON import takes only the remaining clause slot and respects category capacity even with duplicate names",
  async (verify, databaseUrl) => {
    await withClauseCapacity(
      databaseUrl,
      async ({ context, title, body, read, before, created, seededIds }) => {
        const url = "https://example.test/v1/clauses";
        const compete = async () =>
          await createClause.handler(
            createTestHandlerContext<
              Parameters<typeof createClause.handler>[0]
            >({
              ...context(
                "owner",
                undefined,
                new Request(url, { method: "PUT" }),
              ),
              body: v.parse(createClause.config.body, {
                title: "Remedies",
                body: [{ text: "The supplier will cure the breach." }],
              }),
            }),
          );
        const input = (contents: string, competing?: () => Promise<unknown>) =>
          createTestHandlerContext<Parameters<typeof importClauses.handler>[0]>(
            {
              ...context(
                "owner",
                competing,
                new Request(`${url}/import`, { method: "POST" }),
              ),
              body: {
                file: new File([contents], "clauses.json", {
                  type: "application/json",
                }),
              },
            },
          );
        const first = {
          title,
          body,
          description: null,
          usageNotes: null,
          language: null,
          metadata: null,
          categoryName: "Notices",
          categoryPath: null,
        };
        const payload = {
          version: 1,
          exportedAt: "2026-02-01T10:00:00Z",
          clauses: [first, { ...first, title: "Notice periods" }],
        } satisfies ClauseExportPayload;
        // The import reports counts. Bind its generated identity to the version and audit separately.
        const summary = async () => {
          const state = await read();
          return {
            count: state.rows.size,
            notices: [...state.rows]
              .filter((row) => row.title === title)
              .map((row) => ({
                title: row.title,
                body: row.body,
                categoryId: row.categoryId,
              })),
            categories: state.categories,
            versions: state.versions.length,
            events: state.events.length,
          };
        };
        const initial = {
          count: before.rows.size,
          notices: [],
          categories: before.categories,
          versions: 0,
          events: 0,
        };
        await verify({
          read: summary,
          before: initial,
          refused: input("{}"),
          refusal: {
            code: 400,
            response: {
              message: "Invalid clause export format. Expected version 1.",
            },
          },
          retry: input(JSON.stringify(payload), compete),
          success: {
            created: 1,
            skipped: 1,
            errors: [
              `Clause "${title}": imported without a category because the category limit would be exceeded.`,
            ],
            clauseWarnings: [],
          },
          after: {
            ...initial,
            count: before.rows.size + 1,
            notices: [{ title, body, categoryId: null }],
            versions: 1,
            events: 1,
          },
        });
        const saved = await read();
        const notice =
          [...saved.rows].find((row) => row.title === title) ??
          panic("Missing imported clause");
        ok(!seededIds.includes(notice.id));
        deepStrictEqual(saved, created(notice.id));
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
