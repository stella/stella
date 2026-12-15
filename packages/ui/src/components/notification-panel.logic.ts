type HistoryItem = { id: string | number; readAt: string | null };
type NotificationFilter = "all" | "unread";

type HistoryInput<T extends HistoryItem> = {
  errorMessage: string | null;
  filter: NotificationFilter;
  hasOlder: boolean;
  items: readonly T[] | null;
};

/** A partial page cannot establish an empty inbox. */
const notificationHistory = <T extends HistoryItem>({
  errorMessage,
  filter,
  hasOlder,
  items,
}: HistoryInput<T>) => {
  if (errorMessage !== null) {
    return { type: "error", message: errorMessage } as const;
  }
  if (items === null) {
    return { type: "loading" } as const;
  }
  const visible =
    filter === "unread" ? items.filter((item) => item.readAt === null) : items;
  if (visible.length > 0) {
    return { type: "rows", items: visible } as const;
  }
  if (hasOlder) {
    return { type: "more" } as const;
  }
  return { type: "empty", filter } as const;
};

export { notificationHistory };
export type { HistoryItem, NotificationFilter };
