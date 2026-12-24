import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { fileComparisonOptions } from "./file-comparison-query";
import type { ReviewedFile } from "./skill-changes.logic";

const file: ReviewedFile = {
  change: "changed",
  content: { type: "text", chars: 6, changedLines: null },
  key: "notes",
  path: "notes.md",
  previousPath: null,
  version: "1",
};

test("the texts of another version are never kept under the one asked for", async () => {
  const client = new QueryClient();
  let outdated = 0;
  const options = (version: string) =>
    fileComparisonOptions(
      {
        comparisonKey: ({ key, version: listed }) => [key, listed],
        load: async () =>
          await Promise.resolve({ after: "new", before: "old", version }),
        onOutdated: async () => {
          outdated += 1;
          await Promise.resolve();
        },
      },
      file,
    );
  const refused = await client
    .query({ ...options("2"), retry: false })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(Error);
  expect(outdated).toBe(1);
  expect(client.getQueryData(options("2").queryKey)).toBeUndefined();

  await client.query({ ...options("1"), retry: false });
  expect(client.getQueryData(options("1").queryKey)).toHaveLength(1);
  client.clear();
});
