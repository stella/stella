import { expect, test } from "bun:test";

import {
  firstNotificationPage,
  notificationSnapshot,
} from "./notification-history";

test("the newest server total survives paging regardless of visible rows", () => {
  const pages = [
    { items: ["new"], unreadCount: 37 },
    { items: ["older", "oldest"], unreadCount: 39 },
  ];
  expect(notificationSnapshot(pages)).toEqual({
    items: ["new", "older", "oldest"],
    unreadCount: 37,
  });
  expect(notificationSnapshot([])).toEqual({ items: [], unreadCount: 0 });
});

test("repeated refreshes retain only the original first page and cursor together", () => {
  const history = {
    pages: ["new", "older"],
    pageParams: [null, "cursor"],
  };
  const head = firstNotificationPage(history);
  expect(head).toEqual({ pages: ["new"], pageParams: [null] });
  expect(firstNotificationPage(head)).toEqual(head);
  expect(history.pages).toHaveLength(2);
  expect(history.pageParams).toHaveLength(2);
  const empty = { pages: [], pageParams: [] };
  expect(firstNotificationPage(empty)).toEqual(empty);
});
