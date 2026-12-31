import { panic } from "better-result";
import { expect, test } from "bun:test";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  parsePlDecisionContent as uncheckedParsePlDecisionContent,
  PL_DECISION_MARKUP,
} from "@stll/case-law-parsers/pl-courts";
import { readPlNcourtContent } from "@stll/case-law-parsers/pl-ncourt";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parsePlDecisionContent = guardParser(uncheckedParsePlDecisionContent);

test.each([
  {
    name: "pl-ncourt-i-c-358-20",
    provisions: ["art. 505^9 k.p.c.", "art. 505^12 § 1^1"],
  },
  { name: "pl-ncourt-v-ca-1439-25", provisions: ["98 § 1^1 k.p.c."] },
])(
  "recorded portal XML keeps provision indices distinct: $name",
  async ({ name, provisions }) => {
    const xml = await Bun.file(
      new URL(`${name}.xml`, PARSER_FIXTURES_DIR),
    ).text();
    const content =
      readPlNcourtContent(xml) ?? panic("Fixture holds no court content");
    const { fulltext } = parsePlDecisionContent({
      caseNumber: "I C 1/20",
      ecli: undefined,
      court: "Sąd Rejonowy",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      documentUrl: undefined,
      content: content.html,
      keywords: [],
      statutes: [],
      documentId: name,
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      markup: PL_DECISION_MARKUP.COMMON_COURT,
    });

    expect(xml).toContain("<xSUPx>");
    for (const provision of provisions) {
      expect(fulltext).toContain(provision);
    }
  },
);
