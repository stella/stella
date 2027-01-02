/** Every act, decision and book here is invented. */
import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { createStatutePath } from "@stll/api-contract/statute-route";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import { createSafeId } from "@/api/lib/branded-types";

import type { ActProvisionsReader } from "./cited-acts";
import { extractLibraryRevisionCitations } from "./extract-citations";
import { ingestParsedMarkdown } from "./ingest-markdown";
import { readMarkdownBook } from "./markdown-book";
import {
  type CorpusNamedLaw,
  corpusNamedLawKey,
  type HeldLaw,
  type HeldLawReader,
} from "./stated-citations";

const READER = "https://reader.example";
const HELD = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
const MISSING = "https://www.e-sbirka.cz/eli/cz/sb/2090/13";
const HELD_ECLI = "ECLI:CZ:NS:2090:1.TDO.1.2090.1";
const DECISION_ID = "11111111-1111-4111-8111-111111111111";
const READER_ACT = `${READER}${createStatutePath({ country: "cze", slug: "vymysleny-zakon" })}`;

const readActProvisions: ActProvisionsReader = async ({ eli, citedOn }) => {
  await Promise.resolve();
  if (!eli.endsWith("/2090/12")) {
    return Result.ok({ type: "not_held" });
  }
  return Result.ok(
    citedOn < "2090-01-01"
      ? { type: "no_text_on_date" }
      : {
          type: "provisions",
          anchors: new Set(["par_1", "par_2", "par_2-odst_1"]),
          // A part of the act is missing, and § 4 may be in it.
          absenceOf: (anchor) => (anchor === "par_4" ? "unknown" : "absent"),
        },
  );
};

const heldLawOf = (law: CorpusNamedLaw): HeldLaw | null => {
  if (law.type === "decision" && law.ecli === HELD_ECLI) {
    return { type: "decision", decisionId: DECISION_ID };
  }
  return law.type === "reader_act" && law.route.slug === "vymysleny-zakon"
    ? { type: "act", eli: HELD, date: null }
    : null;
};

const readHeldLaws: HeldLawReader = async (laws) => {
  await Promise.resolve();
  const held = new Map<string, HeldLaw>();
  for (const law of laws) {
    const found = heldLawOf(law);
    if (found !== null) {
      held.set(corpusNamedLawKey(law), found);
    }
  }
  return Result.ok(held);
};

const extract = async (
  source: string,
  cutoff: string | null = "2091-01-01",
) => {
  const book = readMarkdownBook(
    new TextEncoder().encode(source),
    new Set([READER]),
  ).unwrap();
  const { sections } = ingestParsedMarkdown(book).unwrap();
  const occurrences = await extractLibraryRevisionCitations({
    sections: sections.map((section) => ({
      ...section,
      id: createSafeId<"librarySection">(),
    })),
    workKind: "commentary",
    workPrimaryActEli: "eli/cz/sb/2090/12",
    editionPrimaryActEliOverride: null,
    jurisdiction: "CZE",
    language: "cs",
    editorialCutoffDate: cutoff,
    extractedAt: Temporal.Instant.from("2092-01-01T12:00:00Z"),
    readActProvisions,
    readHeldLaws,
    readerOrigins: new Set([READER]),
  });
  return { book, occurrences: occurrences.unwrap() };
};

test.each([
  ["a held act", `[x](${HELD})`, "resolved", null, null],
  [
    "a held provision",
    `[x](${HELD}#par_2-odst_1)`,
    "resolved",
    null,
    "par_2-odst_1",
  ],
  ["the reader's page", `[x](${READER_ACT}#par_1)`, "resolved", null, "par_1"],
  [
    "a missing act",
    `[x](${MISSING}#par_1)`,
    "unresolved",
    "act_not_held",
    "par_1",
  ],
  [
    "a missing provision",
    `[x](${HELD}#par_3)`,
    "unresolved",
    "provision_not_found",
    "par_3",
  ],
  [
    "a provision that may be in a missing part",
    `[x](${HELD}#par_4)`,
    "unresolved",
    "not_checked",
    "par_4",
  ],
  [
    "a day without a text",
    `[x](${HELD}/2089-01-01#par_1)`,
    "unresolved",
    "no_text_on_date",
    "par_1",
  ],
  [
    "a missing reader page",
    `[x](${READER_ACT}-2)`,
    "unresolved",
    "act_not_held",
    null,
  ],
  [
    "an EU act",
    "[x](http://data.europa.eu/eli/reg/2016/679/oj#art_6)",
    "resolved",
    "not_checked",
    "art_6",
  ],
  [
    "another publisher",
    "[x](https://laws.example/eli/xx/2090/1)",
    "unresolved",
    "not_checked",
    null,
  ],
  [
    "an unreadable address",
    "[x](https://www.e-sbirka.cz/nic)",
    "unresolved",
    "address_not_understood",
    null,
  ],
  ["a held decision", `[x](ecli:${HELD_ECLI})`, "resolved", null, null],
  [
    "a missing decision",
    "[x](ecli:ECLI:CZ:NS:2090:9.TDO.9.2090.1)",
    "unresolved",
    "decision_not_held",
    null,
  ],
  ["a key and a place", "[@vz, § 2 odst. 1]", "resolved", null, "par_2-odst_1"],
  [
    "a key and an unknown place",
    "[@vz, s. 45]",
    "unresolved",
    "address_not_understood",
    null,
  ],
  [
    "a statute without an address",
    "[@bez, § 1]",
    "unresolved",
    "address_not_understood",
    null,
  ],
  [
    "an unlisted key",
    "[@nikde, § 1]",
    "unresolved",
    "reference_not_found",
    null,
  ],
] as const)("%s", async (_, link, status, reason, anchor) => {
  const { occurrences } = await extract(
    `---
references:
  - {id: vz, type: legislation, title: Vymyšlený zákon, URL: "${HELD}"}
  - {id: bez, type: legislation, title: Zákon bez adresy}
---

Podle ${link} platí.`,
  );
  expect(
    occurrences.map((found) => ({
      origin: found.origin,
      status: found.resolutionStatus,
      reason: found.resolutionReason,
      anchor: found.targetProvisionAnchor,
    })),
  ).toEqual([{ origin: "stated", status, reason, anchor }]);
});

test("a cited book is text, not a link to the law", async () => {
  const { occurrences } = await extract(
    "---\nreferences: [{id: kniha, type: book, title: Vzorová kniha}]\n---\n\nSrov. [@kniha, s. 4].",
  );
  expect(occurrences).toEqual([]);
});

test("the day comes from the link, then from the book, then from today", async () => {
  const daysOf = async (cutoff: string | null) =>
    (
      await extract(
        `Viz [a](${HELD}#par_1) a [b](${HELD}/2090-07-01#par_1).`,
        cutoff,
      )
    ).occurrences.map(({ appliedOn, temporalBasis }) => [
      appliedOn,
      temporalBasis,
    ]);
  expect(await daysOf("2091-01-01")).toEqual([
    ["2091-01-01", "editorial_cutoff"],
    ["2090-07-01", "explicit_version"],
  ]);
  expect(await daysOf(null)).toEqual([
    ["2092-01-01", "unknown"],
    ["2090-07-01", "explicit_version"],
  ]);
});

test("a heading comments on the link it states, else on what it prints", async () => {
  const relations = async (source: string) =>
    (await extract(source)).occurrences.map(({ rawText, relation, origin }) => [
      rawText,
      relation,
      origin,
    ]);
  expect(await relations(`# [Úvod](${HELD}#par_2) k § 1\n\nText.`)).toEqual([
    ["§ 1", "cites", "detected"],
    ["Úvod", "comments_on", "stated"],
  ]);
  expect(await relations("# § 1 Úvod\n\nText.")).toEqual([
    ["§ 1", "comments_on", "detected"],
  ]);
});

test("a file links its headings to its own act, and to none it states unreadably", async () => {
  const actsOf = async (commentsOn: string) =>
    (
      await extract(
        `---\ncomments-on: ${commentsOn}\n---\n\n# § 1 Úvod\n\nPodle § 2.`,
      )
    ).occurrences.map(({ rawText, targetEli, resolutionStatus }) => [
      rawText,
      targetEli,
      resolutionStatus,
    ]);
  const acts = await actsOf(MISSING);
  expect(acts.map(([text]) => text)).toEqual(["§ 1", "§ 2"]);
  for (const [, eli] of acts) {
    expect(eli).toContain("/2090/13");
  }
  // The act of the edition is held and has both sections: linking them to it
  // would be a guess against what the author wrote.
  for (const [, eli, status] of await actsOf("sbírka, svazek 7")) {
    expect(eli).toBeNull();
    expect(status).not.toBe("resolved");
  }
});

test("an unreadable day leaves undated links unchecked until the edition has one", async () => {
  const outcomes = async (cutoff: string | null) =>
    (
      await extract(
        `---\nlaw-as-of: léto 2090\n---\n\nViz [a](${HELD}#par_1) a [b](${HELD}/2090-07-01#par_1).`,
        cutoff,
      )
    ).occurrences.map(({ resolutionReason, appliedOn }) => [
      resolutionReason,
      appliedOn,
    ]);
  expect(await outcomes(null)).toEqual([
    ["not_checked", null],
    [null, "2090-07-01"],
  ]);
  expect(await outcomes("2091-01-01")).toEqual([
    [null, "2091-01-01"],
    [null, "2090-07-01"],
  ]);
});

test("nothing is a citation inside code", async () => {
  const { occurrences } = await extract(
    [
      "Podle § 1 platí, ale `§ 2` je ukázka.",
      "```\n§ 1 zákona č. 13/2090 Sb.\n```",
      "    § 2 zákona č. 13/2090 Sb.",
    ].join("\n\n"),
  );
  expect(occurrences.map(({ rawText }) => rawText)).toEqual(["§ 1"]);
});

const label = fc.constantFrom(
  "§ 1",
  "§ 2 odst. 1",
  "§ 1 zákona č. 13/2090 Sb.",
);
const address = fc.constantFrom(
  HELD,
  `${HELD}#par_1`,
  `${HELD}/2089-01-01#par_9`,
  `${MISSING}#par_1`,
  `ecli:${HELD_ECLI}`,
  "https://www.e-sbirka.cz/nic",
);
const place = fc.constantFrom(
  (link: string) => `Podle § 2 a ${link} zákona č. 13/2090 Sb. platí § 1.`,
  (link: string) => `# ${link} Nadpis`,
  (link: string) => `| Sloupec |\n| --- |\n| ${link} |`,
  (link: string) => `- § 1 a ${link}`,
);

// Every stated link is stored once, with its target or a reason, and nothing
// is guessed over it.
test("library.stated-citations.kept", async () => {
  await assertProperty(
    "library.stated-citations.kept",
    fc.property(
      fc.array(fc.record({ label, address, place }), {
        minLength: 1,
        maxLength: 8,
      }),
      async (links) => {
        const { book, occurrences } = await extract(
          links
            .map((link) => link.place(`[${link.label}](${link.address})`))
            .join("\n\n"),
        );
        const stated = occurrences.filter(({ origin }) => origin === "stated");
        expect(
          stated.map(({ statedAddress, startOffset, blockAnchorId }) => ({
            statedAddress,
            startOffset,
            blockAnchorId,
          })),
        ).toEqual(
          book.links.map(({ target, startOffset, blockAnchorId }) => ({
            statedAddress:
              target.type === "address" ? target.address : panic("No keys"),
            startOffset,
            blockAnchorId,
          })),
        );
        for (const found of stated) {
          expect(
            (found.resolutionStatus === "resolved") !==
              (found.resolutionReason !== null),
          ).toBe(true);
        }
        for (const found of occurrences) {
          for (const link of stated) {
            expect(
              found === link ||
                found.blockAnchorId !== link.blockAnchorId ||
                found.endOffset <= link.startOffset ||
                link.endOffset <= found.startOffset,
            ).toBe(true);
          }
        }
      },
    ),
  );
});

test("every link of the public guide's example is understood", async () => {
  const guide = await Bun.file(
    new URL("../../../../../docs/library-markdown-books.md", import.meta.url),
  ).text();
  const example =
    /```markdown\n([\s\S]*?)\n```/u.exec(guide)?.at(1) ??
    panic("The guide has no example");
  const { book, occurrences } = await extract(example, "2091-01-01");
  const stated = occurrences.filter(({ origin }) => origin === "stated");
  expect(book.description).toMatchObject({
    lawAsOf: { type: "day", day: "2091-01-01" },
    commentsOn: { type: "act" },
    problems: [],
  });
  expect(stated).toHaveLength(6);
  expect(
    stated.flatMap(({ resolutionReason }) => resolutionReason ?? []),
  ).toEqual(["not_checked"]);
});
