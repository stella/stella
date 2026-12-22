import { expect, test } from "bun:test";

import { provisionInText } from "@/lib/statutes/provision-link";

const cited = { anchorId: "arti_65-para_1", day: "2027-04-01" };

test("a wording already read is linked by its own anchor", () => {
  expect(
    provisionInText({
      ...cited,
      read: { anchorId: "arti_65~2", citedAnchorId: "arti_65~2-para_1" },
    }),
  ).toEqual({ hash: "arti_65~2-para_1", search: {} });
});

test("an unread one is linked by its number and day", () => {
  expect(provisionInText({ ...cited, read: null })).toEqual({
    hash: "arti_65-para_1",
    search: { wordingDay: "2027-04-01" },
  });
});
