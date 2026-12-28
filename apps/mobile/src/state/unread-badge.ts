/**
 * What the More tab's badge is given for this many unread items. The bar shows
 * any text it gets, even on a badge marked hidden, so at zero there is none.
 * Past two digits the exact number says nothing more.
 */
export const unreadBadge = (
  count: number,
): { children: string } | { hidden: true } =>
  count === 0
    ? { hidden: true }
    : { children: count > 99 ? "99+" : String(count) };
