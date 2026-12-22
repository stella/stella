import { expect, test } from "bun:test";

import { skillFieldChanges } from "./skill-publish.logic";

test("every changed detail is shown with its old and new wording", () => {
  const published = {
    command: "review",
    compatibility: null,
    description: "Old",
    invocation: "auto" as const,
    license: "MIT",
    metadata: { author: "Harbrook" },
    name: "Same",
    slug: "same",
    version: "1",
  };
  expect(
    skillFieldChanges({
      draft: {
        ...published,
        command: null,
        invocation: "manual",
        license: null,
        metadata: { language: "cs", author: "Harbrook" },
      },
      fields: ["license", "command", "invocation", "metadata"],
      invocationLabels: { auto: "When it fits", manual: "Only when asked" },
      published,
    }),
  ).toEqual([
    { baseline: "MIT", field: "license", text: "" },
    { baseline: "review", field: "command", text: "" },
    { baseline: "When it fits", field: "invocation", text: "Only when asked" },
    {
      baseline: "author: Harbrook",
      field: "metadata",
      text: "author: Harbrook\nlanguage: cs",
    },
  ]);
});
