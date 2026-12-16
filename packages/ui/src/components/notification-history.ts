type HistoryPage<T> = { items: readonly T[]; unreadCount: number };

/** Pages arrive newest first. Older pages carry older snapshots of the total. */
export const notificationSnapshot = <T>(pages: readonly HistoryPage<T>[]) => ({
  items: pages.flatMap((page) => page.items),
  unreadCount: pages.at(0)?.unreadCount ?? 0,
});

/** Keep the first cursor paired with its page before a realtime or read refresh. */
export const firstNotificationPage = <Page, Cursor>(history: {
  pages: readonly Page[];
  pageParams: readonly Cursor[];
}) => ({
  pages: history.pages.slice(0, 1),
  pageParams: history.pageParams.slice(0, 1),
});
