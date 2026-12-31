import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import {
  byActivity,
  openedDocuments,
  rememberDocument,
} from "./document-recency";

test("opening a document moves it ahead of older edits, without duplicating paged results", () => {
  const client = new QueryClient();
  rememberDocument(client, "first", "a");
  expect(openedDocuments(client, "second").size).toBe(0);
  expect(openedDocuments(new QueryClient(), "first").size).toBe(0);
  const old = { entityId: "a", updated: "2020-01-01T00:00:00Z" };
  const edited = { entityId: "b", updated: "2021-01-01T00:00:00Z" };
  const latest = { entityId: "c", updated: "2100-01-01T00:00:00Z" };
  expect(
    byActivity(
      [old, edited, latest, old],
      openedDocuments(client, "first"),
      (item) => item.updated,
    ),
  ).toEqual([latest, old, edited]);
});
