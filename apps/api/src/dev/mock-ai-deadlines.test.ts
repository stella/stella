import { expect, test } from "bun:test";

import { mockDeadlines } from "@/api/dev/mock-ai-deadlines";

test("each dated duty becomes one deadline and other dates none", () => {
  expect(
    mockDeadlines(
      [
        'Document "Workshop lease":',
        "",
        "Signed on 2030-01-05.",
        "The tenant shall return the keys by 2030-03-01.",
      ].join("\n"),
    ),
  ).toEqual([
    {
      label: "Return the keys",
      dueDate: "2030-03-01",
      quote: "shall return the keys by 2030-03-01",
      confidence: 0.9,
    },
  ]);
  expect(mockDeadlines("The tenant shall keep the workshop clean.")).toEqual(
    [],
  );
});
