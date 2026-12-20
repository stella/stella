import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { LIBRARY_COLLECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import createCollection from "@/api/handlers/library/collections/create";
import removeCollection from "@/api/handlers/library/collections/delete";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryCollections } from "@/api/tests/helpers/library-collection-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeCollection,
  "an intern cannot delete a collection and owner removal preserves both books and sibling memberships",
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
        retained,
        before,
        event,
      }) => {
        const collectionId = root.id;
        const addSubcollection = async () =>
          await createCollection.handler(
            createTestHandlerContext<
              Parameters<typeof createCollection.handler>[0]
            >({
              ...context(
                new Request("https://example.test/v1/library/collections", {
                  method: "POST",
                }),
                "owner",
              ),
              route: "/v1/library/collections",
              body: v.parse(createCollection.config.body, {
                name: "Drafts",
                parentId: child.id,
              }),
            }),
          );
        const input = (
          role: "owner" | "intern",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<
            Parameters<typeof removeCollection.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/library/collections/${collectionId}`,
                { method: "DELETE" },
              ),
              role,
              compete,
            ),
            route: "/v1/library/collections/:collectionId",
            params: v.parse(removeCollection.config.params, { collectionId }),
          });
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner", addSubcollection),
          success: { deleted: true, id: collectionId },
          after: {
            ...before,
            collections: new Set([sibling]),
            memberships: new Set([retained]),
            events: new Set([
              {
                ...event,
                action: AUDIT_ACTION.DELETE,
                resourceId: collectionId,
                changes: { deleted: { old: { name: root.name }, new: null } },
              },
            ]),
          },
        });
        deepStrictEqual(
          (await Promise.all(pending)).map((result) => unwrapStatus(result)),
          [
            {
              code: 404,
              value: {
                code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
                message: "Parent library collection not found",
              },
            },
          ],
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
