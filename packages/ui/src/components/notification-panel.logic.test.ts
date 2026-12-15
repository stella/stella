import { expect, test } from "bun:test";

import { notificationHistory } from "./notification-panel.logic";

const seen = { id: 11, readAt: "2026-08-03T02:01:00Z" };
const first = { id: 12, readAt: null };
const next = { id: 10, readAt: null };
const page = {
  items: [first, seen, next],
  filter: "all",
  hasOlder: false,
  errorMessage: null,
} as const;

test("filtering preserves page order and row identity", () => {
  expect(notificationHistory(page)).toEqual({
    type: "rows",
    items: page.items,
  });
  const result = notificationHistory({ ...page, filter: "unread" });
  expect(result).toEqual({ type: "rows", items: [first, next] });
  if (result.type === "rows") {
    expect(result.items.at(0)).toBe(first);
  }
});

test("older pages and errors never yield a false empty state", () => {
  for (const filter of ["all", "unread"] as const) {
    const input = { ...page, filter, items: filter === "all" ? [] : [seen] };
    expect(notificationHistory(input)).toEqual({ type: "empty", filter });
    expect(notificationHistory({ ...input, hasOlder: true })).toEqual({
      type: "more",
    });
    for (const items of [input.items, page.items]) {
      expect(
        notificationHistory({ ...input, items, errorMessage: "Unavailable" }),
      ).toEqual({ type: "error", message: "Unavailable" });
    }
  }
});

test("the first request must settle before either filter can report an empty history", () => {
  for (const filter of ["all", "unread"] as const) {
    const pending = { ...page, filter, items: null };
    expect(notificationHistory(pending)).toEqual({ type: "loading" });
    expect(
      notificationHistory({ ...pending, errorMessage: "Offline" }),
    ).toEqual({ type: "error", message: "Offline" });
    expect(notificationHistory({ ...pending, items: [] })).toEqual({
      type: "empty",
      filter,
    });
  }
});
