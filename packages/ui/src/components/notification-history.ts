type HistoryPage<T> = { items: readonly T[]; unreadCount: number };

/**
 * Pages arrive newest first. Older pages carry older snapshots of the total,
 * and may repeat an item an earlier page holds when its newest news was
 * deleted in between; the earlier row stays.
 */
export const notificationSnapshot = <T>(
  pages: readonly HistoryPage<T>[],
  itemKey: (item: T) => string,
) => {
  const seen = new Set<string>();
  const items = pages
    .flatMap((page) => page.items)
    .filter((item) => {
      const key = itemKey(item);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  return { items, unreadCount: pages.at(0)?.unreadCount ?? 0 };
};

/** Keep the first cursor paired with its page before a realtime or read refresh. */
export const firstNotificationPage = <Page, Cursor>(history: {
  pages: readonly Page[];
  pageParams: readonly Cursor[];
}) => ({
  pages: history.pages.slice(0, 1),
  pageParams: history.pageParams.slice(0, 1),
});
