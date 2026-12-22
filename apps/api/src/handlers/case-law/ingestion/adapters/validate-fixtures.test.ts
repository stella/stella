/**
 * Fixture validation tests.
 *
 * Asserts that saved adapter fixtures still match the
 * expected IngestionResult shape. Catches schema drift
 * when a source API changes its response format.
 *
 * Run after `update-adapter-fixtures.ts` to verify the new
 * fixtures are valid. Also runs in CI to catch fixtures that
 * no longer parse correctly. How old they are is not checked
 * here: the nightly run reports that
 * (`src/tests/case-law/page-fixtures.ts`).
 */

import { describe, expect, test } from "bun:test";

import {
  type RawIngestionResult,
  toPlainTextIngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { assertReaderAcceptsAst } from "@stll/case-law-parsers/parser-reader-guard";
import { DAY_IN_MS } from "@stll/time";

import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import {
  currentPageFilename,
  loadPageFixtures,
  PAGE_FIXTURE_MAX_AGE_DAYS,
  PAGE_FIXTURE_WARNING_AGE_DAYS,
  pageFixtureAlerts,
} from "@/api/tests/case-law/page-fixtures";
import { ukFclFixture } from "@/api/tests/helpers/case-law-enrolled-fixtures";

/** Validate a single IngestionResult has required fields. */
const validateDecision = (
  raw: RawIngestionResult,
  index: number,
  adapter: string,
): void => {
  const prefix = `${adapter}[${index}]`;
  const d = toPlainTextIngestionResult(
    raw,
    metadataUrlSchemaForAdapter(adapter),
  ).unwrap(prefix);

  assertReaderAcceptsAst(d.documentAst);

  // Required fields
  expect(d.caseNumber, `${prefix}.caseNumber`).toBeTruthy();
  expect(d.court, `${prefix}.court`).toBeTruthy();
  expect(d.country, `${prefix}.country`).toMatch(/^[A-Z]{2,3}$/u);
  expect(d.language, `${prefix}.language`).toMatch(/^[a-z]{2}$/u);
  expect(d.rawHash, `${prefix}.rawHash`).toHaveLength(64);
  expect(typeof d.metadata, `${prefix}.metadata type`).toBe("object");

  // Date format if present
  if (d.decisionDate) {
    expect(d.decisionDate, `${prefix}.decisionDate`).toMatch(
      /^\d{4}-\d{2}-\d{2}$/u,
    );
  }

  // ECLI format if present
  if (d.ecli) {
    expect(d.ecli, `${prefix}.ecli`).toMatch(/^ECLI:/u);
  }

  // URL format if present
  if (d.sourceUrl) {
    expect(d.sourceUrl, `${prefix}.sourceUrl`).toMatch(/^https?:\/\//u);
  }

  if (d.documentUrl) {
    expect(d.documentUrl, `${prefix}.documentUrl`).toMatch(/^https?:\/\//u);
  }
};

describe("fixture validation", () => {
  test("all page fixtures have valid shape", async () => {
    const fixtures = await loadPageFixtures();

    expect(
      fixtures.length,
      "No page fixtures found. Run update-adapter-fixtures.ts first.",
    ).toBeGreaterThan(0);

    for (const { filename, data } of fixtures) {
      // Fixture metadata
      expect(data.adapter, `${filename}.adapter`).toBeTruthy();
      expect(data.recordedAt, `${filename}.recordedAt`).toMatch(
        /^\d{4}-\d{2}-\d{2}/u,
      );
      expect(data.page, `${filename}.page`).toBeDefined();
      expect(
        Array.isArray(data.page.decisions),
        `${filename}.page.decisions is array`,
      ).toBe(true);

      // At least one decision
      expect(
        data.page.decisions.length,
        `${filename} has decisions`,
      ).toBeGreaterThan(0);

      // Validate each decision
      for (let i = 0; i < data.page.decisions.length; i++) {
        const decision = data.page.decisions[i];
        if (!decision) {
          continue;
        }
        validateDecision(decision, i, data.adapter);
      }

      console.log(`  ${filename}: ${data.page.decisions.length} decisions OK`);
    }
  });

  test("a refresh covers only its own adapter and expires independently of the parser recording", async () => {
    const fixtures = await loadPageFixtures();
    const [original, other] = fixtures.filter(
      ({ filename }) => !filename.includes("/"),
    );
    if (!original || !other) {
      throw new TypeError("Expected distinct recorded publishers");
    }
    const now = new Date("2026-10-01T00:00:00Z");
    const recordedAt = new Date(
      now.getTime() - PAGE_FIXTURE_MAX_AGE_DAYS * DAY_IN_MS,
    ).toISOString();
    const pinned = [original, other].map(({ filename, data }) => ({
      filename,
      data: { ...data, recordedAt },
    }));
    const refresh = {
      filename: currentPageFilename(original.data.adapter),
      data: { ...original.data, recordedAt: now.toISOString() },
    };
    for (const inventory of [
      [...pinned, refresh],
      [refresh, ...pinned],
    ]) {
      expect(
        pageFixtureAlerts(inventory, now).map(({ filename }) => filename),
      ).toEqual([other.filename]);
      expect(
        pageFixtureAlerts(
          inventory,
          new Date(now.getTime() + PAGE_FIXTURE_MAX_AGE_DAYS * DAY_IN_MS),
        ).map(({ filename }) => filename),
      ).toEqual([other.filename, refresh.filename]);
    }
    expect(pageFixtureAlerts(pinned, now)).toHaveLength(2);
  });

  test("a fixture turns due for re-recording on its maximum age, not a day before", async () => {
    const fixtures = await loadPageFixtures();
    expect(fixtures.length).toBeGreaterThan(0);

    for (const fixture of fixtures) {
      const recorded = new Date(fixture.data.recordedAt).getTime();
      const at = (days: number) => new Date(recorded + days * DAY_IN_MS);
      expect(
        pageFixtureAlerts([fixture], at(PAGE_FIXTURE_WARNING_AGE_DAYS - 1)),
      ).toEqual([]);
      for (const days of [
        PAGE_FIXTURE_WARNING_AGE_DAYS,
        PAGE_FIXTURE_MAX_AGE_DAYS - 1,
      ]) {
        expect(
          pageFixtureAlerts([fixture], at(days)).map(({ level }) => level),
        ).toEqual(["warning"]);
      }
      expect(
        pageFixtureAlerts([fixture], at(-1)).map(({ level }) => level),
      ).toEqual(["error"]);
      expect(
        pageFixtureAlerts([fixture], at(PAGE_FIXTURE_MAX_AGE_DAYS)),
      ).toEqual([
        {
          filename: fixture.filename,
          adapter: fixture.data.adapter,
          ageDays: PAGE_FIXTURE_MAX_AGE_DAYS,
          level: "error",
        },
      ]);
    }
  });
});

test("synthetic UK fixture has the common decision shape", async () => {
  // Building the decision replaces the global fetch with the fixture's.
  const originalFetch = globalThis.fetch;
  try {
    validateDecision(await ukFclFixture().buildDecision(), 0, "uk-fcl");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
