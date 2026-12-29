import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { chooseRenderings } from "./rendering-sets";
import { COURTLISTENER_TEXT_FORMATS } from "./select";
import type { OpinionType } from "./vocabulary";

const writing = ({
  id,
  type = "040dissent",
  author = "",
  format = "xml_harvard",
}: {
  id: string;
  type?: OpinionType;
  author?: string;
  format?: string;
}) => ({
  row: { id, author_id: author, author_str: "" },
  type,
  format,
});

test("citation format wins within each author's writing regardless of publisher order", async () => {
  await assertProperty(
    "citation format wins within each author's writing regardless of publisher order",
    fc.property(
      fc.constantFrom(
        ...COURTLISTENER_TEXT_FORMATS.filter(
          (x) => x !== "html_with_citations",
        ),
      ),
      fc.boolean(),
      (format, reverse) => {
        const rows = [
          writing({ id: "1", author: "8" }),
          writing({
            id: "2",
            author: "9",
            format,
          }),
          writing({
            id: "3",
            author: "9",
            format: "html_with_citations",
          }),
          writing({ id: "4", type: "030concurrence", author: "9", format }),
        ];
        const choices = chooseRenderings(reverse ? rows.toReversed() : rows);
        expect(choices.get("1")?.outcome).toBe("shown");
        expect(choices.get("2")).toMatchObject({
          outcome: "other-edition",
          primaryId: "3",
        });
        expect(choices.get("3")?.outcome).toBe("shown");
        expect(choices.get("4")?.outcome).toBe("shown");
      },
    ),
  );
});

test("anonymous separate writings never fold into one another", () => {
  const rows = [
    writing({ id: "1" }),
    writing({ id: "2", format: "html_with_citations" }),
  ];
  expect(
    [...chooseRenderings(rows).values()].map(({ outcome }) => outcome),
  ).toEqual(["shown", "shown"]);
});

test("a combined row yields only to a principal writing", () => {
  const combined = writing({ id: "1", type: "010combined" });
  const dissent = writing({ id: "2" });
  expect(
    [...chooseRenderings([combined, dissent]).values()].map((x) => x.outcome),
  ).toEqual(["shown", "shown"]);
  const lead = writing({ id: "3", type: "020lead" });
  expect(chooseRenderings([combined, dissent, lead]).get("1")).toMatchObject({
    primaryId: "3",
    outcome: "other-edition",
    reason: "separate",
  });
});
