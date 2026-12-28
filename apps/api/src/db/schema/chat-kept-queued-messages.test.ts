import { expect, test } from "bun:test";
import { getColumns } from "drizzle-orm";

import { chatKeptQueuedMessages, chatQueuedMessages } from "@/api/db/schema";

// `endQueuedMessagesOnTx` moves every column; its list is checked against the
// queue's columns by type.
test("a kept queued message has every column of a queued one, of the same type", () => {
  const shapeOf = (
    columns: Record<
      string,
      { name: string; notNull: boolean; getSQLType: () => string }
    >,
  ) =>
    Object.fromEntries(
      Object.entries(columns).map(([key, column]) => [
        key,
        {
          name: column.name,
          notNull: column.notNull,
          type: column.getSQLType(),
        },
      ]),
    );
  const { id: messageId, ...queued } = shapeOf(getColumns(chatQueuedMessages));
  const {
    id: _own,
    messageId: keptMessageId,
    endedAt: _endedAt,
    filesOnRemove: _filesOnRemove,
    ...kept
  } = shapeOf(getColumns(chatKeptQueuedMessages));
  expect(kept).toEqual(queued);
  expect({ ...keptMessageId, name: "id" }).toEqual({
    ...messageId,
    name: "id",
  });
});
