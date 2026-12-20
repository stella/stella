import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { LIBRARY_COLLECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import setCollections from "@/api/handlers/library/works/collections/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryCollections } from "@/api/tests/helpers/library-collection-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  setCollections,
  "collection replacement validates every selection and consecutive writers each replace the previous set",
  async (verify, databaseUrl) => {
    await withLibraryCollections(
      databaseUrl,
      async ({
        read,
        context,
        pending,
        root,
        child,
        sibling,
        book,
        nested,
        retained,
        before,
        event,
      }) => {
        const workId = book.id;
        const input = (
          collectionIds: SafeId<"libraryCollection">[],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<
            Parameters<typeof setCollections.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/library/works/${workId}/collections`,
                { method: "PUT" },
              ),
              "owner",
              compete,
            ),
            route: "/v1/library/works/:workId/collections",
            params: v.parse(setCollections.config.params, { workId }),
            body: v.parse(setCollections.config.body, { collectionIds }),
          });
        const moved = (from: typeof root.id, to: typeof root.id) => ({
          ...event,
          action: AUDIT_ACTION.UPDATE,
          resourceId: workId,
          changes: { collectionIds: { old: [from], new: [to] } },
        });
        await verify({
          read,
          before,
          refused: input([child.id, createSafeId<"libraryCollection">()]),
          refusal: {
            code: 404,
            response: {
              code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
              message: "One or more library collections were not found",
            },
          },
          retry: input(
            [child.id, child.id],
            async () => await setCollections.handler(input([sibling.id])),
          ),
          success: { workId, collectionIds: [child.id] },
          after: {
            ...before,
            memberships: new Set([
              { workId, collectionId: sibling.id },
              nested,
              retained,
            ]),
            events: new Set([
              moved(root.id, child.id),
              moved(child.id, sibling.id),
            ]),
          },
        });
        deepStrictEqual(await Promise.all(pending), [
          { workId, collectionIds: [sibling.id] },
        ]);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
