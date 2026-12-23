import { Result } from "better-result";
/**
 * Live smoke test for the CJEU adapter.
 *
 * Hits real Cellar SPARQL + EUR-Lex endpoints to verify
 * upstream APIs haven't changed. Run nightly in CI via
 * `bun run test:smoke`, the API runner that sets the gate.
 *
 * Its requests are real, so they wait for the publisher's declared interval.
 *
 * Skipped unless SMOKE_TEST=1 is set (to avoid hitting
 * external services on every push).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import {
  euEcjAdapter,
  parseEcjCrawlCursor,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { registerLivePublisherGate } from "@/api/tests/helpers/live-publisher-gate";

const SKIP = process.env["SMOKE_TEST"] !== "1";

/**
 * A small delivery day: few decisions, each in every language, so it still
 * takes more than one page to read.
 */
const SMOKE_DATE = "2024-01-31";
const NEXT_DATE = "2024-02-01";

/**
 * A page settles a bounded number of language variants, so a date is read
 * over several pages. The bound stops a cursor that never leaves the date
 * from walking until the timeout.
 */
const MAX_SMOKE_PAGES = 6;
const ECJ_SMOKE_TIMEOUT_MS = 10 * 60 * 1000;

describe.skipIf(SKIP)("euEcjAdapter smoke (live)", () => {
  beforeAll(() => {
    registerLivePublisherGate();
  });
  afterAll(() => {
    registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
  });

  test(
    "reads a known date to its end, then moves to the next date",
    async () => {
      const decisions: IngestionResult[] = [];
      let cursor = SMOKE_DATE;
      let settledThrough: string | undefined;

      for (let pageIndex = 0; cursor !== NEXT_DATE; pageIndex += 1) {
        expect(pageIndex).toBeLessThan(MAX_SMOKE_PAGES);
        const result = await euEcjAdapter.fetchPage(cursor, {});
        if (!Result.isOk(result)) {
          throw new Error(`Expected Ok, got: ${result.error.message}`);
        }
        const page = result.value;
        decisions.push(...page.decisions);

        if (page.nextCursor === NEXT_DATE) {
          break;
        }
        // Until the date is settled, each page resumes the same date after
        // the last variant it settled, strictly past the previous page's.
        const position = parseEcjCrawlCursor(page.nextCursor ?? "");
        expect(position?.date).toBe(SMOKE_DATE);
        const after = position?.after;
        if (after === undefined) {
          throw new Error(
            `Expected a cursor within ${SMOKE_DATE} or ${NEXT_DATE}, got: ${String(page.nextCursor)}`,
          );
        }
        if (settledThrough !== undefined) {
          expect(after > settledThrough).toBe(true);
        }
        settledThrough = after;
        cursor = `${SMOKE_DATE}:${after}`;
      }

      expect(decisions.length).toBeGreaterThan(0);

      // Resuming within the date never reads a language variant twice.
      const variantKeys = decisions.map((d) => {
        const celex = d.metadata["celex"];
        if (typeof celex !== "string") {
          throw new TypeError(`Expected a CELEX number on ${d.caseNumber}`);
        }
        return `${celex}:${d.language}`;
      });
      expect(new Set(variantKeys).size).toBe(variantKeys.length);

      // Structural checks on each decision
      for (const d of decisions) {
        expect(d.caseNumber).toBeTruthy();
        expect(d.ecli).toMatch(/^ECLI:EU:[CT]:/u);
        expect(d.court).toMatch(/^(?:Court of Justice|General Court)$/u);
        expect(d.country).toBe("EU");
        expect(d.language).toMatch(/^[a-z]{2}$/u);
        expect(d.decisionDate).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
        expect(d.decisionType).toMatch(/^(?:judgment|order|opinion|unknown)$/u);
        expect(d.sourceUrl).toContain("eur-lex");
        expect(d.metadata).toHaveProperty("celex");
        expect(d.rawHash).toHaveLength(64);
      }

      // At least one decision should have fulltext
      const withText = decisions.filter((d) => d.fulltext);
      expect(withText.length).toBeGreaterThan(0);

      console.log(
        `Smoke: ${decisions.length} decisions over the date, ` +
          `${withText.length} with fulltext`,
      );
    },
    { timeout: ECJ_SMOKE_TIMEOUT_MS },
  );
});
