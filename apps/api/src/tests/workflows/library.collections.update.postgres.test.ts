import { setSystemTime } from "bun:test";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { LIBRARY_COLLECTION_CYCLE_CODE } from "@stll/api-contract/library";

import updateCollection from "@/api/handlers/library/collections/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryCollections } from "@/api/tests/helpers/library-collection-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateCollection,
  "opposite collection moves admit one parent change and preserve all book memberships",
  async (verify, databaseUrl) => {
    await withLibraryCollections(
      databaseUrl,
      async ({
        read,
        before,
        context,
        event,
        root,
        child,
        sibling,
        pending,
        createdAt,
        organizationId,
      }) => {
        const input = ({
          collectionId,
          parentId,
          compete,
        }: {
          collectionId: typeof root.id;
          parentId: typeof root.id;
          compete?: () => Promise<unknown>;
        }) =>
          createTestHandlerContext<
            Parameters<typeof updateCollection.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/library/collections/${collectionId}`,
                { method: "PATCH" },
              ),
              "owner",
              compete,
            ),
            route: "/v1/library/collections/:collectionId",
            params: { collectionId },
            body: v.parse(updateCollection.config.body, { parentId }),
          });
        const cycle = {
          code: LIBRARY_COLLECTION_CYCLE_CODE,
          message:
            "A collection cannot be moved inside itself or its descendant",
        };
        const moved = { ...root, parentId: sibling.id };
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        setSystemTime(updatedAt);
        try {
          await verify({
            read,
            before,
            refused: input({ collectionId: root.id, parentId: child.id }),
            refusal: { code: 400, response: cycle },
            retry: input({
              collectionId: root.id,
              parentId: sibling.id,
              compete: async () =>
                await updateCollection.handler(
                  input({ collectionId: sibling.id, parentId: root.id }),
                ),
            }),
            success: {
              ...moved,
              createdAt,
              updatedAt,
              color: null,
              organizationId,
              createdBy: event.userId,
            },
            after: {
              ...before,
              collections: new Set([moved, child, sibling]),
              events: new Set([
                {
                  ...event,
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: root.id,
                  changes: {
                    updated: {
                      old: { name: root.name, parentId: null },
                      new: { name: root.name, parentId: sibling.id },
                    },
                  },
                },
              ]),
            },
          });
          deepStrictEqual(
            (await Promise.all(pending)).map((result) => unwrapStatus(result)),
            [{ code: 400, value: cycle }],
          );
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
