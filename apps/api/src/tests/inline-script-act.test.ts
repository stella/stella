import { expect, test } from "bun:test";

import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import { selectStatuteProvisions } from "@/api/handlers/chat/active-statute-selection.logic";
import { readProvision } from "@/api/handlers/legislation/provision-text";
import { statuteTermFields } from "@/api/lib/legal-search/statute-defined-terms";
import { buildStatuteOutline } from "@/api/mcp/statute-outline";
import { searchStatuteProvisions } from "@/api/mcp/statute-provision-search";
import { toPlainCorpusText } from "@/api/mcp/tool-utils";

import { scriptAct } from "./inline-script-act";

const { blocks } = scriptAct;
const table = "10^6\t222Rn\t10^-6\t10^2,6";
const definition = "Aktivita 10^-6 Bq při 10^x−1 (dále jen „mez aktivity“).";
const expectProvision = (text: string | null) => {
  for (const part of ["§ 5a", table, definition, "CO2 plyn3) 2026 3)"]) {
    expect(text).toContain(part);
  }
};
test("read_statute retains the publisher's surrounding text and each cell", () => {
  const fulltext = ["Předpis", ...blocks.map((block) => block.plainText)].join(
    "\n",
  );
  const text = toPlainCorpusText({ blocks, fulltext, projection: "law" });
  expect(text).toStartWith("Předpis\n");
  expectProvision(text);
  expect(text).toContain("Čl. 18^3a");
  expect(blocks.at(-1)?.plainText).toBe("Čl. 183a");
});
test("read_statute query finds the signed power and shows the formula", () => {
  const result = searchStatuteProvisions({
    after: 0,
    blocks,
    language: "cs",
    limit: 5,
    query: "10⁻⁶ Bq",
    snippetChars: 120,
  });
  expect(result.provisions.at(0)?.snippet).toContain("10^x−1");
});
test("read_statute_provisions retains the table under § 5a", () => {
  const read = readProvision(
    { blocks, scheme: E_SBIRKA_ANCHORS },
    { anchorId: "par_5a", day: "2026-01-01" },
  );
  expect(read.type).toBe("found");
  if (read.type === "found") {
    expectProvision(read.reading.body.text);
  }
});
test("statute outline separates a raised article number", () => {
  expect(
    buildStatuteOutline(blocks, E_SBIRKA_ANCHORS, 10).outline.at(-1)?.text,
  ).toBe("Čl. 18^3a");
});
test("defined terms recognize their served wording", () => {
  expect(
    statuteTermFields({
      blocks,
      language: "cs",
      provisionAnchor: "par_5a",
      text: definition,
    }).definesTerms?.at(0)?.term,
  ).toBe("mez aktivity");
});
test("active statute selection preserves the wording in chat", () => {
  expectProvision(
    selectStatuteProvisions({
      blocks,
      annotatedAnchorIds: [],
      maxChars: 5000,
      scheme: E_SBIRKA_ANCHORS,
    }).text,
  );
});

test("the full act can carry rendered digits while its blocks already carry carets", () => {
  const fulltext = "Úvod\n106\t222Rn\t10−6\t102,6\nZávěr";
  expect(
    toPlainCorpusText({
      blocks: blocks.slice(2, 3),
      fulltext,
      projection: "law",
    }),
  ).toBe(`Úvod\n${table}\nZávěr`);
});
