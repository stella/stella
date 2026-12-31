import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { auditLogs } from "@/api/db/schema";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";

/** Move the last item to the front, advancing the original first item one
 * place per write. Its position counts saves even for unaudited taxonomies. */
export const orderScenario = (
  { database }: EntityWorkflow,
  firstId: string,
  rows: () => Promise<{ id: string; position: number }[]>,
  save: (body: { expectedOrder: string; ids: string[] }) => Promise<unknown>,
) => {
  const events = async () =>
    await database.$count(auditLogs, eq(auditLogs.resourceId, firstId));
  return {
    read: async () => ({ rows: await rows(), events: await events() }),
    countWrites: async () =>
      (await rows()).find((row) => row.id === firstId)?.position ??
      panic("Original item disappeared"),
    open: async () => (await rows()).map((row) => row.id),
    write: async (value: string, opened: string[]) => {
      const last = opened.at(-1) ?? panic("Empty list");
      const ids = [last, ...opened.slice(0, -1)];
      // The competing orders disagree about the tail.
      if (value === "two of two" || value === "stale save") {
        ids.splice(-2, 2, ...ids.slice(-2).toReversed());
      }
      return await save({ expectedOrder: opened.join(","), ids });
    },
  };
};
