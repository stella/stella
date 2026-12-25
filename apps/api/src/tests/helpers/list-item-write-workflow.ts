import { eq } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import { entities, legalListItems, legalLists } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withMatterWrite } from "@/api/tests/helpers/matter-write-workflow";

type MatterWrite = Parameters<Parameters<typeof withMatterWrite>[1]>[0];

const prepare = async (matter: MatterWrite) => {
  const { scopedDb, listId, userId, workspaceId, audits } = matter;
  const otherListId = createSafeId<"legalList">();
  const fact = (position: string) => ({
    entityId: createSafeId<"entity">(),
    listId,
    sectionId: null,
    position,
    description: null,
    reviewStatus: "unreviewed" as const,
  });
  const item = fact("a");
  const beside = fact("b");
  await scopedDb(async (tx) => {
    await tx.insert(legalLists).values({
      id: otherListId,
      workspaceId,
      name: "Rent schedule",
      createdBy: userId,
    });
    await tx.insert(entities).values(
      [item, beside].map(({ entityId, position }) => ({
        id: entityId,
        workspaceId,
        kind: "task" as const,
        listItemType: LIST_ITEM_TYPE.FACT,
        name: `Fact ${position}`,
        createdBy: userId,
      })),
    );
    await tx
      .insert(legalListItems)
      .values(
        [item, beside].map((row) => ({ ...row, workspaceId, addedBy: userId })),
      );
  });
  const items = async () =>
    new Set(
      await scopedDb(
        async (tx) =>
          await tx
            .select({
              entityId: legalListItems.entityId,
              listId: legalListItems.listId,
              sectionId: legalListItems.sectionId,
              position: legalListItems.position,
              description: legalListItems.description,
              reviewStatus: legalListItems.reviewStatus,
            })
            .from(legalListItems)
            .where(eq(legalListItems.workspaceId, workspaceId)),
      ),
    );
  return {
    ...matter,
    otherListId,
    item,
    beside,
    items,
    itemEvents: async () => await audits(AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM),
    /** The one record a write to `item` leaves. */
    itemEvent: { id: item.entityId, action: AUDIT_ACTION.UPDATE, userId },
  };
};

/** Two facts on the matter's list, beside a list that holds none. */
export const withListItemWrite = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
  route: Parameters<typeof withMatterWrite>[2],
) =>
  await withMatterWrite(
    databaseUrl,
    async (matter) => await run(await prepare(matter)),
    route,
  );
