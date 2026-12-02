import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { anchorProvisionCitation } from "./provision-citation-resolve";

/**
 * Czech and Slovak publisher anchors, well formed and not, with the citation
 * each read back to (or null) when recorded. A change to how anchors are
 * read must keep every one, the nulls included: an anchor a profile could
 * not read before must not start naming a provision.
 */
const records = v.parse(
  v.array(
    v.object({
      jurisdiction: v.picklist(["CZE", "SVK"]),
      anchor: v.string(),
      workIdentifier: v.string(),
      readBack: v.nullable(v.string()),
    }),
  ),
  JSON.parse(
    readFileSync(
      new URL(
        "__fixtures__/provision-anchor-readback-frozen.json",
        import.meta.url,
      ),
      "utf-8",
    ),
  ),
);

describe("Czech and Slovak anchor read-back", () => {
  test("reads every recorded anchor as recorded, unreadable ones included", () => {
    expect(records.filter(({ readBack }) => readBack === null)).toHaveLength(
      22,
    );
    const differing = records.flatMap(({ readBack, ...input }) =>
      anchorProvisionCitation(input) === readBack ? [] : [input.anchor],
    );
    expect(differing).toEqual([]);
  });
});
