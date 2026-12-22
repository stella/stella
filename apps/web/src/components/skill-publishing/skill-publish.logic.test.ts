import { expect, test } from "bun:test";

import { skillFieldChanges } from "./skill-publish.logic";

test("a changed detail is compared by its wording, the others are named", () => {
  expect(
    skillFieldChanges({
      changes: { fields: ["license", "command", "description"] },
      draft: { command: null, description: "New wording", name: "Same" },
      published: { command: "review", description: "Old", name: "Same" },
    }),
  ).toEqual({
    compared: [
      { baseline: "review", field: "command", text: "" },
      { baseline: "Old", field: "description", text: "New wording" },
    ],
    named: ["license"],
  });
});
