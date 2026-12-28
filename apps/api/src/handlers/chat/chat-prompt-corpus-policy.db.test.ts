import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { EMPTY_AST } from "@stll/legal-ast/document-types";

import { databaseRelations } from "@/api/db/database-relations";
import type { SafeDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  buildActiveDecisionSection,
  buildActiveStatuteSection,
} from "@/api/handlers/chat/chat-prompt";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { loadCourtParagraphNumbers } from "@/api/lib/case-law/court-paragraph-numbers";
import { fitPromptParts } from "@/api/lib/chat/prompt-parts";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { readStoredVersionAst } from "@/api/lib/legal-search/legislation-version-blocks";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type {
  LegislationPublicReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { EMPTY_FENCE, wholeSections } from "@/api/tests/helpers/whole-prompt";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const POLICIES = [
  { name: "legacy", descriptor: null, expected: "available" },
  {
    name: "open",
    descriptor: {
      license: "public-domain",
      attribution: null,
      allowsRedistribution: true,
      allowsDerivedAi: true,
    },
    expected: "available",
  },
  {
    name: "no-ai",
    descriptor: {
      license: "restricted",
      attribution: null,
      allowsRedistribution: true,
      allowsDerivedAi: false,
    },
    expected: "withheld",
  },
  {
    name: "private",
    descriptor: {
      license: "restricted",
      attribution: null,
      allowsRedistribution: false,
      allowsDerivedAi: true,
    },
    expected: "absent",
  },
] as const satisfies readonly {
  name: string;
  descriptor: CorpusSourceDescriptor | null;
  expected: string;
}[];
const COUNTRIES = ["CZE", "SVK", "POL", "DEU"] as const;
const admittedIn = (countries: readonly string[], country: string) =>
  countries.includes(country);
// Decisions and statutes each follow their own domain's public admission.
const fixtures = COUNTRIES.flatMap((country) =>
  POLICIES.map((policy) => ({
    name: `${policy.name}-${country}`,
    country,
    descriptor: policy.descriptor,
    decisionExpected: admittedIn(PUBLIC_CASE_LAW_COUNTRIES, country)
      ? policy.expected
      : ("absent" as const),
    statuteExpected: admittedIn(PUBLIC_LEGISLATION_COUNTRIES, country)
      ? policy.expected
      : ("absent" as const),
    decisionId: createSafeId<"caseLawDecision">(),
    caseSourceId: createSafeId<"caseLawSource">(),
    statuteId: createSafeId<"legislationDocument">(),
    statuteSourceId: createSafeId<"legislationSource">(),
  })),
);
const listingId = createSafeId<"caseLawDecision">();
const unavailableCountryId = createSafeId<"caseLawDecision">();
const WORDING = "Distinct corpus wording must obey the source permission.";
// Anchors count every block: `p-3` is the court's paragraph 7.
const NUMBERED_AST = {
  version: 1,
  source: { system: "", documentId: "", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "h-1",
      anchorId: "h-1",
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "Reasons" }],
      plainText: "Reasons",
    },
    {
      id: "p-3",
      anchorId: "p-3",
      type: "paragraph",
      number: 7,
      inlines: [{ type: "text", text: WORDING }],
      plainText: WORDING,
    },
  ],
} satisfies DocumentAst;
const tenantDb: SafeDb = () =>
  panic("Anonymous corpus prompts must not read tenant data");
let client: Awaited<ReturnType<typeof createTestPglite>>;
let caseLawDb: CaseLawPublicReadDb;
let legislationDb: LegislationPublicReadDb;
let revokeStatuteAi: () => Promise<void>;
let restoreOpenFixture: () => Promise<void>;
let setStatuteText: (
  id: SafeId<"legislationDocument">,
  fulltext: string,
) => Promise<void>;
let setDecisionAst: (
  id: SafeId<"caseLawDecision">,
  documentAst: DocumentAst,
) => Promise<void>;
let setStatuteAst: (
  id: SafeId<"legislationDocument">,
  documentAst: DocumentAst | typeof EMPTY_AST | null,
) => Promise<void>;
/** Structure no reader can read: the block lacks its inlines. */
const UNREADABLE_AST = asTestRaw<DocumentAst>({
  version: 1,
  blocks: [{ id: "p", anchorId: "p", type: "paragraph" }],
});
beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client, relations: databaseRelations });
    const readCases = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(
        db,
        async (tx) =>
          await fn({
            select: tx.select.bind(tx),
            execute: () => panic("This corpus prompt does not execute raw SQL"),
          }),
      );
    caseLawDb = Object.assign(readCases, caseLawPublicReadDb);
    const readStatutes = async <T>(
      fn: (tx: LegislationReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(
        db,
        async (tx) =>
          await fn({
            select: tx.select.bind(tx),
            execute: () => panic("This corpus prompt does not execute raw SQL"),
          }),
      );
    legislationDb = Object.assign(readStatutes, legislationPublicReadDb);
    for (const fixture of fixtures) {
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: fixture.caseSourceId,
          adapterKey: fixture.name,
          descriptor: fixture.descriptor,
        }),
      );
      await db.insert(caseLawDecisions).values({
        id: fixture.decisionId,
        sourceId: fixture.caseSourceId,
        caseNumber: fixture.name,
        country: fixture.country,
        court: "Court",
        language: "cs",
        fulltext: WORDING,
        documentAst: NUMBERED_AST,
      });
      await db.insert(legislationSources).values({
        id: fixture.statuteSourceId,
        adapterKey: fixture.name,
        name: fixture.name,
        descriptor: fixture.descriptor,
      });
      await db.insert(legislationDocuments).values({
        id: fixture.statuteId,
        sourceId: fixture.statuteSourceId,
        eli: `test/${fixture.name}`,
        title: fixture.name,
        country: fixture.country,
        language: "cs",
        fulltext: WORDING,
        status: "current",
        documentAst: EMPTY_AST,
      });
    }
    const open =
      fixtures.find((fixture) => fixture.name === "open-CZE") ??
      panic("Open fixture missing");
    setStatuteAst = async (id, documentAst) => {
      await db
        .update(legislationDocuments)
        .set({ documentAst })
        .where(eq(legislationDocuments.id, id));
    };
    setStatuteText = async (id, fulltext) => {
      await db
        .update(legislationDocuments)
        .set({ fulltext })
        .where(eq(legislationDocuments.id, id));
    };
    setDecisionAst = async (id, documentAst) => {
      await db
        .update(caseLawDecisions)
        .set({ documentAst })
        .where(eq(caseLawDecisions.id, id));
    };
    restoreOpenFixture = async () => {
      await setDecisionAst(open.decisionId, NUMBERED_AST);
      await setStatuteAst(open.statuteId, EMPTY_AST);
      await setStatuteText(open.statuteId, WORDING);
      await db
        .update(legislationSources)
        .set({ descriptor: open.descriptor })
        .where(eq(legislationSources.id, open.statuteSourceId));
    };
    revokeStatuteAi = async () => {
      await db
        .update(legislationSources)
        .set({
          descriptor: {
            license: "restricted",
            attribution: null,
            allowsRedistribution: true,
            allowsDerivedAi: false,
          },
        })
        .where(eq(legislationSources.id, open.statuteSourceId));
    };
    await db.insert(caseLawDecisions).values([
      {
        id: listingId,
        sourceId: open.caseSourceId,
        caseNumber: "unpublished listing",
        country: "CZE",
        court: "Court",
        language: "cs",
        fulltext: WORDING,
        metadata: { _stellaPartialObservation: { isListingOnly: true } },
      },
      {
        id: unavailableCountryId,
        sourceId: open.caseSourceId,
        caseNumber: "unpublished country",
        country: "XAA",
        court: "Court",
        language: "xx",
        fulltext: WORDING,
      },
    ]);
  },
  { timeout: 120_000 },
);
// Tests rewrite the open pair; each starts from the one that was seeded.
beforeEach(async () => await restoreOpenFixture());
afterAll(async () => await client.close());
test.each(fixtures)(
  "active corpus prompts enforce $name source policy",
  async (fixture) => {
    const organizationId =
      fixture.decisionExpected === "available"
        ? undefined
        : toSafeId<"organization">("org-corpus-policy");
    const userId =
      fixture.decisionExpected === "available"
        ? undefined
        : toSafeId<"user">("user-corpus-policy");
    const decision = await buildActiveDecisionSection({
      activeDecision: { decisionId: fixture.decisionId },
      caseLawDb,
      organizationId,
      safeDb: tenantDb,
      userId,
    });
    const statute = await buildActiveStatuteSection({
      activeStatute: { documentId: fixture.statuteId },
      legislationDb,
      organizationId,
      safeDb: tenantDb,
      userId,
    });
    const fallbackAst = await readStoredVersionAst({
      surface: "search",
      legislationDb,
      id: fixture.statuteId,
      purpose: "derived-ai",
    });
    expect(fallbackAst).toEqual(
      fixture.statuteExpected === "available" ? EMPTY_AST : null,
    );
    for (const [prompt, expected] of [
      [wholeSections(decision.unwrap().parts), fixture.decisionExpected],
      [wholeSections(statute.unwrap()), fixture.statuteExpected],
    ] as const) {
      switch (expected) {
        case "available":
          expect(prompt).toContain(WORDING);
          expect(prompt).not.toContain("does not permit derived AI");
          break;
        case "withheld":
          expect(prompt).toContain(fixture.name);
          expect(prompt).toContain("does not permit derived AI");
          expect(prompt).not.toContain(WORDING);
          break;
        case "absent":
          expect(prompt).toBe("");
          break;
        default:
          expected satisfies never;
          panic("Unhandled source policy fixture");
      }
    }
  },
);
test("client-provided active decision ids cannot disclose unpublished or missing decisions", async () => {
  for (const decisionId of [
    listingId,
    unavailableCountryId,
    createSafeId<"caseLawDecision">(),
  ]) {
    const prompt = await buildActiveDecisionSection({
      activeDecision: { decisionId },
      caseLawDb,
      organizationId: undefined,
      safeDb: tenantDb,
      userId: undefined,
    });
    expect(wholeSections(prompt.unwrap().parts)).toBe("");
  }
});

test("court paragraph numbers load in one gated batch, only for decisions the public may read", async () => {
  const czech = fixtures.filter((fixture) => fixture.country === "CZE");
  const missing = createSafeId<"caseLawDecision">();
  const numbers = await loadCourtParagraphNumbers({
    caseLawDb,
    decisionIds: [
      ...czech.map((fixture) => fixture.decisionId),
      listingId,
      unavailableCountryId,
      missing,
    ],
  });

  // Paragraph numbers name a block of a decision the reader shows, so the
  // redistribution gate decides, not the derived-AI permission.
  expect(numbers).toEqual(
    new Map(
      czech
        .filter((fixture) => fixture.decisionExpected !== "absent")
        .map((fixture) => [fixture.decisionId, new Map([["p-3", 7]])]),
    ),
  );
});

test.each([
  { structure: "unreadable", documentAst: UNREADABLE_AST },
  { structure: "missing", documentAst: null },
])(
  "an open statute whose structure is $structure is quoted from its flat text",
  async ({ documentAst }) => {
    const open =
      fixtures.find((fixture) => fixture.name === "open-CZE") ??
      panic("Open fixture missing");
    await setStatuteAst(open.statuteId, documentAst);
    const section = await buildActiveStatuteSection({
      activeStatute: { documentId: open.statuteId },
      legislationDb,
      organizationId: undefined,
      userId: undefined,
      safeDb: tenantDb,
    });
    expect(wholeSections(section.unwrap())).toContain(WORDING);
    expect(wholeSections(section.unwrap())).toContain(
      "stored as flat text without structure",
    );
    const withoutRoom = fitPromptParts({
      maxChars: 0,
      parts: section.unwrap(),
      separator: "\n\n",
    });
    expect(withoutRoom).not.toContain(WORDING);
    expect(withoutRoom).not.toContain("stored as flat text without structure");
    // It is there and did not fit, which is not the same as having none.
    expect(withoutRoom).toContain("The act's wording did not fit here.");
    expect(withoutRoom).not.toContain("is not available to this chat");
    expect(withoutRoom).not.toMatch(EMPTY_FENCE);
  },
);

test("flat statute text cut in any room marks the cut and never splits a character", async () => {
  const open =
    fixtures.find((fixture) => fixture.name === "open-CZE") ??
    panic("Open fixture missing");
  await setStatuteAst(open.statuteId, null);
  await setStatuteText(open.statuteId, `§${"⚖️😀".repeat(12_000)}`);
  const parts = (
    await buildActiveStatuteSection({
      activeStatute: { documentId: open.statuteId },
      legislationDb,
      organizationId: undefined,
      userId: undefined,
      safeDb: tenantDb,
    })
  ).unwrap();
  for (const maxChars of [Number.POSITIVE_INFINITY, 20_000, 7000, 2777]) {
    const text = fitPromptParts({ maxChars, parts, separator: "\n\n" });
    expect(text).toContain("…[truncated]");
    expect(text.isWellFormed()).toBe(true);
  }
});

test("a first passage longer than the room is cut between characters", async () => {
  const open =
    fixtures.find((fixture) => fixture.name === "open-CZE") ??
    panic("Open fixture missing");
  // One code unit first, so that a cut at an even place falls inside a pair.
  const text = `§${"😀".repeat(9000)}`;
  await setDecisionAst(open.decisionId, {
    ...NUMBERED_AST,
    blocks: [
      {
        id: "p-3",
        anchorId: "p-3",
        type: "paragraph",
        inlines: [{ type: "text", text }],
        plainText: text,
      },
    ],
  });
  const { parts } = (
    await buildActiveDecisionSection({
      activeDecision: { decisionId: open.decisionId },
      caseLawDb,
      organizationId: undefined,
      safeDb: tenantDb,
      userId: undefined,
    })
  ).unwrap();
  for (const maxChars of [
    Number.POSITIVE_INFINITY,
    ...Array.from({ length: 8 }, (_, index) => 4000 + 251 * index),
  ]) {
    const prompt = fitPromptParts({ maxChars, parts, separator: "\n\n" });
    expect(prompt).toContain("😀");
    expect(prompt.isWellFormed()).toBe(true);
  }
});

test("statute fallback withholds wording and marks when AI permission changes between reads", async () => {
  const open =
    fixtures.find((fixture) => fixture.name === "open-CZE") ??
    panic("Open fixture missing");
  let reads = 0;
  const revokeBeforeFallback = async <T>(
    fn: (tx: LegislationReadTransaction) => Promise<T>,
  ) => {
    reads += 1;
    if (reads === 2) {
      await revokeStatuteAi();
    }
    return await legislationDb(fn);
  };
  const changingReader = Object.assign(
    revokeBeforeFallback,
    legislationPublicReadDb,
  );
  const result = await buildActiveStatuteSection({
    activeStatute: { documentId: open.statuteId },
    legislationDb: changingReader,
    organizationId: toSafeId<"organization">("org-corpus-policy"),
    userId: toSafeId<"user">("user-corpus-policy"),
    safeDb: tenantDb,
  });
  expect(reads).toBe(2);
  expect(wholeSections(result.unwrap())).toContain(
    "does not permit derived AI",
  );
  expect(wholeSections(result.unwrap())).not.toContain(WORDING);
});
