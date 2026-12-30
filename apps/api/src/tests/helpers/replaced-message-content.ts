import { panic } from "better-result";
import { is, Param, SQL } from "drizzle-orm";

import { chatMessages } from "@/api/db/schema";

const contentsIn = (value: unknown): unknown[] => {
  if (is(value, Param)) {
    return value.encoder === chatMessages.content ? [value.value] : [];
  }
  return is(value, SQL) ? value.queryChunks.flatMap(contentsIn) : [];
};

/**
 * The content a writer hands to a message's update, for a stand-in database
 * that records what is set. The marks the update keeps from the stored
 * content are the database's part (`stored-message-content.db.test.ts`).
 */
export const replacedMessageContent = (
  values: Record<string, unknown> | undefined,
) => {
  const contents = contentsIn(values?.["content"]);
  return contents.length === 1
    ? contents[0]
    : panic(`The update holds ${contents.length} contents, not one`);
};
