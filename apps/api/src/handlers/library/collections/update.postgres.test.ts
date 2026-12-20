import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryCollections } from "@/api/tests/helpers/library-collection-workflow";

import updateCollection from "./update";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("library collection updates", () => {
  test("a rename started during a collection move preserves the new parent and audits the committed path", async () => {
    const databaseUrl =
      process.env["DATABASE_URL"] ?? panic("PostgreSQL profile required");
    await withLibraryCollections(
      databaseUrl,
      async ({
        read,
        context,
        root,
        child,
        sibling,
        before,
        event,
        pending,
      }) => {
        const collectionId = child.id;
        const input = (
          body: v.InferInput<typeof updateCollection.config.body>,
          compete?: () => Promise<unknown>,
        ) =>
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
            params: v.parse(updateCollection.config.params, { collectionId }),
            body: v.parse(updateCollection.config.body, body),
          });
        const moved = { ...child, parentId: sibling.id };
        const renamed = { ...moved, name: "Commercial contracts" };
        const moving = await updateCollection.handler(
          input(
            { parentId: sibling.id },
            async () =>
              await updateCollection.handler(input({ name: renamed.name })),
          ),
        );
        expect(moving).toMatchObject(moved);
        const [renaming] = await Promise.all(pending);
        expect(renaming).toMatchObject(renamed);
        const update = {
          ...event,
          resourceId: collectionId,
          action: AUDIT_ACTION.UPDATE,
        };
        const original = { name: child.name, parentId: root.id };
        const intermediate = { name: child.name, parentId: sibling.id };
        expect(await read()).toEqual({
          ...before,
          collections: new Set([root, renamed, sibling]),
          events: new Set([
            {
              ...update,
              changes: { updated: { old: original, new: intermediate } },
            },
            {
              ...update,
              changes: {
                updated: {
                  old: intermediate,
                  new: { name: renamed.name, parentId: sibling.id },
                },
              },
            },
          ]),
        });
      },
    );
  });
});
