import { expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import {
  hitInReadingLanguage,
  mcpCaseLawReadingLanguages,
} from "@/api/mcp/case-law-reading-languages";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const organizationPractising = (
  practiceJurisdictions: { countryCode: string; isPrimary: boolean }[] | null,
) => ({
  organizationId: toSafeId<"organization">("org_1"),
  scopedDb: createScopedDbMock({
    query: {
      organizationSettings: {
        findFirst: async () =>
          practiceJurisdictions === null
            ? undefined
            : { practiceJurisdictions },
      },
    },
  }).scopedDb,
});

test("an agent reads its own language, its organization's, then English", async () => {
  const czechPractice = organizationPractising([
    { countryCode: "SK", isPrimary: false },
    { countryCode: "CZ", isPrimary: true },
  ]);
  expect(await mcpCaseLawReadingLanguages(czechPractice)).toEqual([
    "cs",
    "sk",
    "en",
  ]);
  expect(await mcpCaseLawReadingLanguages(czechPractice, "de")).toEqual([
    "de",
    "cs",
    "sk",
    "en",
  ]);
  // No settings stored: English alone.
  expect(
    await mcpCaseLawReadingLanguages(organizationPractising(null)),
  ).toEqual(["en"]);
});

test("a hit stands as the first version its caller reads, the matched one among equals", () => {
  const version = (id: string, language: string) => ({
    id,
    caseNumber: "C-901/17",
    caseNumberType: "neutral-citation" as const,
    court: "Court of Justice",
    decisionDate: "2018-09-20",
    language,
    slug: `c-901-17-${language}`,
  });
  const hit = {
    decisionId: "pl-version",
    caseNumber: "C-901/17",
    caseNumberType: "case-number" as const,
    court: "Court of Justice",
    decisionDate: "2018-09-20",
    language: "pl",
    slug: "c-901-17-pl",
    sourceUrl: "https://example.test/pl",
    headline: "matched in Polish",
    languageAlternates: [
      version("pl-version", "pl"),
      version("cs-version", "cs"),
      version("en-version", "en"),
    ],
  };
  expect(hitInReadingLanguage(hit, ["cs", "en"])).toMatchObject({
    decisionId: "cs-version",
    caseNumberType: "neutral-citation",
    language: "cs",
    slug: "c-901-17-cs",
    // The alternates carry no publisher link; the snippet stays the match.
    sourceUrl: null,
    headline: "matched in Polish",
  });
  expect(hitInReadingLanguage(hit, ["de", "en"]).decisionId).toBe("en-version");
  // Neither the caller's languages nor English held: the hit stays matched.
  const polishOnly = {
    ...hit,
    languageAlternates: [version("pl-version", "pl")],
  };
  expect(hitInReadingLanguage(polishOnly, ["de", "en"])).toBe(polishOnly);
  expect(hitInReadingLanguage(hit, null)).toBe(hit);
});
