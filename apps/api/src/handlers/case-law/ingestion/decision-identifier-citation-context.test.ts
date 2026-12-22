import { panic } from "better-result";
import { expect, test } from "bun:test";

import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";

import {
  CITATION_CONTEXT_HEAP_COST,
  readCitationContext,
} from "./decision-identifier-citation-context";

const capacity = LIMITS.caseLawDecisionSectionCacheMaxHeapBytes;
const cost = CITATION_CONTEXT_HEAP_COST;

const contextFixture = (index: number) => {
  const paragraph = `Ve věci § 12, ${String(index)}. záznam 🧾\n`;
  if (index % 2 === 0) {
    const copies = 800;
    const fulltext = `Výrok:\n${paragraph}`.repeat(copies);
    return {
      wire: JSON.stringify({ sections: null, fulltext }),
      charge:
        cost.citationRow +
        Buffer.byteLength(fulltext) * cost.fulltextWireByte +
        (2 * copies + 1) * cost.fulltextLine,
    };
  }
  const sections = Array.from({ length: 60 }, (_, section) => ({
    index: section,
    type: "argumentation",
    title: `Odůvodnění ${String(section)}`,
    text: paragraph.repeat(12),
  }));
  return {
    wire: JSON.stringify({ sections, fulltext: null }),
    charge:
      cost.citationRow +
      Buffer.byteLength(JSON.stringify(sections)) * cost.sectionWireByte +
      sections.length * cost.section,
  };
};

test("citation context page near its charge limit fits the section cache heap limit", () => {
  const wires: string[] = [];
  let charged = 0;
  for (let index = 0; index < 500; index++) {
    const { wire, charge } = contextFixture(index);
    if (charged + charge > capacity) {
      break;
    }
    charged += charge;
    wires.push(wire);
  }
  expect(charged).toBeGreaterThan(capacity * 0.9);
  expect(charged).toBeLessThanOrEqual(capacity);

  readCitationContext(null, "Výrok:\nOdůvodnění.");
  Bun.gc(true);
  const baseline = process.memoryUsage().heapUsed;
  let peak = baseline;
  const rows = wires.map((wire): Record<string, unknown> => {
    const row: unknown = JSON.parse(wire);
    return isRecord(row) ? row : panic("Invalid citation context fixture");
  });
  const contexts = rows.map((row) => {
    const context = readCitationContext(row["sections"], row["fulltext"]);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    return context;
  });

  // Both the original decoded page and the segmented output stay live.
  // Sample retained memory after a collection, just as for the baseline.
  Bun.gc(true);
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  expect(rows.some(({ fulltext }) => typeof fulltext === "string")).toBe(true);
  expect(rows.some(({ sections }) => Array.isArray(sections))).toBe(true);
  expect(contexts.at(0)).toHaveLength(800);
  expect(contexts.at(1)).toHaveLength(60);
  expect(peak - baseline).toBeGreaterThan(0);
  expect(peak - baseline).toBeLessThan(capacity);
});
