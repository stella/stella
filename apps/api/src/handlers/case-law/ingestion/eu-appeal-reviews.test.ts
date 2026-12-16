import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import fc from "fast-check";

import type { DecisionReviewLink } from "@stll/api-contract/case-law-reviews";
import {
  noticeTitleLabel,
  parseEcjNotice,
} from "@stll/case-law-parsers/eu-ecj-notice";
import {
  DECISION_SECTION_TYPES,
  type DecisionSectionType,
} from "@stll/legal-ast/document-types";
import { assertProperty } from "@stll/property-testing";

import { logger } from "@/api/lib/observability/logger";

import { bareCitationKey } from "./citation-extractor";
import { planEuReviews } from "./eu-appeal-reviews";
import { celexToCaseNumber } from "./eu-case-number";
import {
  planDecisionReviews,
  reviewExtractionVersionOf,
} from "./review-extractors";
import {
  CASE_LAW_REVIEW_EXTRACTION_VERSION,
  REVIEW_EXTRACTION_VERSIONS,
} from "./review-outcomes";

const RELATION_TAG = {
  confirms: "CONFIRMS",
  declaresVoid: "DECLARES_VOID",
  amends: "AMENDS",
} as const;
type Relation = keyof typeof RELATION_TAG;

const relation = (kind: Relation, key: string) =>
  `<CASE-LAW_${RELATION_TAG[kind]}_RESOURCE_LEGAL><SAMEAS><URI><TYPE>celex</TYPE><IDENTIFIER>${key}</IDENTIFIER></URI></SAMEAS></CASE-LAW_${RELATION_TAG[kind]}_RESOURCE_LEGAL>`;
const workOf = (celex: string, body = "") =>
  `<NOTICE type="branch"><WORK><RESOURCE_LEGAL_ID_CELEX><VALUE>${celex}</VALUE></RESOURCE_LEGAL_ID_CELEX>${body}</WORK></NOTICE>`;

type Notice = {
  celex: string;
  relations?: readonly (readonly [Relation, string])[];
  codes?: readonly string[];
  title?: readonly string[];
  caseIdentifier?: readonly string[];
};

/** The metadata the adapter stores for a notice: parsed relations and facts. */
const metadataOf = ({
  celex,
  relations = [],
  codes = [],
  title = [],
  caseIdentifier = [],
}: Notice) => ({
  celex,
  reviewRelations: parseEcjNotice(
    workOf(celex, relations.map(([kind, key]) => relation(kind, key)).join("")),
  ).reviewRelations,
  procedureType: codes.map((code) => ({ code })),
  title: title.flatMap((record) => noticeTitleLabel(record) ?? []),
  noticeTitle: [...title],
  caseIdentifier: [...caseIdentifier],
});

type Section = { type: DecisionSectionType; text: string };
const plan = (notice: Notice, sections: readonly Section[] = []) =>
  planDecisionReviews({
    country: "EU",
    sections: sections.map((section, index) => ({
      ...section,
      index,
      title: null,
    })),
    metadata: metadataOf(notice),
  });
const outcomes = (notice: Notice) =>
  plan(notice)?.map(({ reviewedCaseNumber, outcome, evidenceStatus }) => ({
    reviewedCaseNumber,
    outcome,
    evidenceStatus,
  }));

const docketOf = (celex: string) => {
  const read = celexToCaseNumber(celex);
  return read.type === "docket" ? read.docket : panic(`No docket: ${celex}`);
};

const APPEAL = "62021CJ0042";
const RULING = "62017TJ0814";

test("an outcome comes only from the relation to the ruling and the procedure codes", () => {
  const rows: [
    NonNullable<Notice["relations"]>,
    string[],
    DecisionReviewLink["outcome"],
    DecisionReviewLink["evidenceStatus"],
  ][] = [
    [
      [["declaresVoid", RULING]],
      [],
      "set_aside_in_whole_or_part",
      "metadata_only",
    ],
    [
      [["declaresVoid", RULING]],
      ["PVOI=OB"],
      "set_aside_in_whole_or_part",
      "metadata_only",
    ],
    [
      [["declaresVoid", RULING]],
      ["PVOI=RF", "PVOI=OB"],
      "set_aside_in_whole_or_part",
      "metadata_only",
    ],
    [
      [["declaresVoid", RULING]],
      ["PVOI=NL", "PVOI=OB"],
      "set_aside_in_whole_or_part",
      "metadata_only",
    ],
    [
      [["declaresVoid", RULING]],
      ["ANNU"],
      "set_aside_in_whole_or_part",
      "metadata_only",
    ],
    [[["declaresVoid", RULING]], ["PVOI=NL"], "unknown", "conflict"],
    [[["declaresVoid", RULING]], ["PVOI=RF", "PVOI=NL"], "unknown", "conflict"],
    [[["declaresVoid", RULING]], ["REEX=RI", "PVOI=NL"], "unknown", "conflict"],
    [[["declaresVoid", RULING]], ["PVOI=RF"], "unknown", "conflict"],
    [[["declaresVoid", RULING]], ["PVOI=RF", "PVOI=RI"], "unknown", "conflict"],
    [[["confirms", RULING]], ["PVOI=RF"], "upheld", "metadata_only"],
    [
      [["confirms", RULING]],
      ["ANNU", "PVOI=RI", "PVOI=RF"],
      "upheld",
      "metadata_only",
    ],
    [[["confirms", RULING]], ["REEX=RF"], "upheld", "metadata_only"],
    // Upheld needs a code that agrees; a bare relation says too little.
    [[["confirms", RULING]], [], "unknown", "metadata_only"],
    [[["confirms", RULING]], ["PVOI"], "unknown", "metadata_only"],
    [[["confirms", RULING]], ["PVOI=NL"], "unknown", "metadata_only"],
    [
      [["confirms", RULING]],
      ["PVOI=RF", "PVOI=NL"],
      "unknown",
      "metadata_only",
    ],
    [[["confirms", RULING]], ["PVOI=OB"], "unknown", "conflict"],
    [[["confirms", RULING]], ["PVOI=RF", "PVOI=OB"], "unknown", "conflict"],
    // A second kind on the docket, or amendment alone, is no answer.
    [
      [
        ["confirms", RULING],
        ["declaresVoid", RULING],
      ],
      ["PVOI=OB"],
      "unknown",
      "metadata_only",
    ],
    [
      [
        ["confirms", RULING],
        ["amends", RULING],
      ],
      ["PVOI=RF"],
      "unknown",
      "metadata_only",
    ],
    [[["amends", RULING]], ["PVOI=OB"], "unknown", "metadata_only"],
    // An unknown result in any code settles nothing.
    [
      [["declaresVoid", RULING]],
      ["PVOI=OB", "PVOI=XX"],
      "unknown",
      "metadata_only",
    ],
    [
      [["confirms", RULING]],
      ["PVOI=RF", "ANNU=ZZ"],
      "unknown",
      "metadata_only",
    ],
    [[["confirms", RULING]], ["PVOI=RF", "PVOI="], "unknown", "metadata_only"],
  ];
  for (const [relations, codes, outcome, evidenceStatus] of rows) {
    expect({
      relations,
      codes,
      read: outcomes({ celex: APPEAL, relations, codes }),
    }).toEqual({
      relations,
      codes,
      read: [{ reviewedCaseNumber: "T-814/17", outcome, evidenceStatus }],
    });
  }
});

test("each related ruling is answered by its own relation, and distinct acts on one docket are never chosen between", () => {
  expect(
    outcomes({
      celex: APPEAL,
      relations: [
        ["declaresVoid", "62019TJ0001"],
        ["confirms", "62019TJ0002"],
      ],
      codes: ["PVOI=OB"],
    }),
  ).toEqual([
    {
      reviewedCaseNumber: "T-2/19",
      outcome: "unknown",
      evidenceStatus: "conflict",
    },
    {
      reviewedCaseNumber: "T-1/19",
      outcome: "set_aside_in_whole_or_part",
      evidenceStatus: "metadata_only",
    },
  ]);
  const twoActs = plan({
    celex: APPEAL,
    relations: [
      ["declaresVoid", "62019TJ0001"],
      ["declaresVoid", "62019TO0001"],
    ],
    codes: ["PVOI=OB"],
  });
  expect(twoActs).toEqual([
    expect.objectContaining({
      reviewedCaseNumber: "T-1/19",
      reviewedCitationKey: bareCitationKey("T-1/19"),
      outcome: "unknown",
    }),
  ]);
  // Relations to Court of Justice acts or other works are no review.
  expect(
    plan({
      celex: APPEAL,
      relations: [["declaresVoid", "62019CJ0001"]],
      codes: ["PVOI=OB"],
    }),
  ).toEqual([]);
});

test("the five rulings read from the Court's data", () => {
  const read = (notice: Notice) =>
    plan(notice)?.map(
      ({
        reviewedCaseNumber,
        reviewedCitationKey,
        outcome,
        evidenceStatus,
      }) => ({
        reviewedCaseNumber,
        reviewedCitationKey,
        outcome,
        evidenceStatus,
      }),
    );
  const setAside = (docket: string, key: string) => [
    {
      reviewedCaseNumber: docket,
      reviewedCitationKey: key,
      outcome: "set_aside_in_whole_or_part" as const,
      evidenceStatus: "metadata_only" as const,
    },
  ];
  // C-108/26 RX: a review without a relation, its ruling named in the title.
  expect(
    read({
      celex: "62026CJ0108",
      codes: ["PREJ", "REEX"],
      title: [
        "Judgment of the Court (Second Chamber) of 8 October 2026.#Review of the judgment of the General Court of the European Union of 21 January 2026, D (Air traffic management decision) (T‑134/25, EU:T:2026:35) – Reference for a preliminary ruling – Air transport#Case C-108/26 RX.",
      ],
    }),
  ).toEqual([
    {
      reviewedCaseNumber: "T-134/25",
      reviewedCitationKey: "ECLI:EU:T:2026:35",
      outcome: "unknown",
      evidenceStatus: "metadata_only",
    },
  ]);
  // C-611/22 P, C-883/19 P, C-362/19 P: declared void. The first two set
  // the ruling aside in part and in whole; the data does not tell which.
  expect(
    read({
      celex: "62022CJ0611",
      relations: [["declaresVoid", "62021TJ0227"]],
      codes: ["ANNU=RF", "ANNU=OB", "ANNU=RI", "PVOI=OB"],
    }),
  ).toEqual(setAside("T-227/21", "62021TJ0227"));
  expect(
    read({
      celex: "62019CJ0883",
      relations: [["declaresVoid", "62017TJ0105"]],
      codes: ["ANNU", "PVOI=RF", "PVOI=RI", "PVOI=OB"],
    }),
  ).toEqual(setAside("T-105/17", "62017TJ0105"));
  expect(
    read({
      celex: "62019CJ0362",
      relations: [["declaresVoid", "62016TJ0865"]],
      codes: ["ANNU", "PVOI=OB"],
    }),
  ).toEqual(setAside("T-865/16", "62016TJ0865"));
  // C-540/23 P: confirmed, the appeal dismissed.
  expect(
    read({
      celex: "62023CJ0540",
      relations: [["confirms", "62021TJ0201"]],
      codes: ["ANNU", "PVOI=RF"],
    }),
  ).toEqual([
    {
      reviewedCaseNumber: "T-201/21",
      reviewedCitationKey: "62021TJ0201",
      outcome: "upheld",
      evidenceStatus: "metadata_only",
    },
  ]);
});

test("without a relation only a review by its form links, and only the single ruling its title names", () => {
  const title = (text: string) => [`Judgment of the Court.#${text}`];
  const named =
    "Review of the judgment of the General Court (T-134/25, EU:T:2026:35)";
  const reviewNotice = (notice: Omit<Notice, "celex">) =>
    plan({ celex: "62026CJ0108", ...notice });
  expect(reviewNotice({ codes: ["REEX"], title: title(named) })).toEqual([
    expect.objectContaining({
      reviewedCaseNumber: "T-134/25",
      outcome: "unknown",
    }),
  ]);
  // The docket's form decides no link, and beside a code no role is known for
  // neither does the title.
  expect(
    reviewNotice({ title: title(named), caseIdentifier: ["C-108/26 RX"] }),
  ).toEqual([]);
  expect(
    reviewNotice({ codes: ["REEX", "TAXE"], title: title(named) }),
  ).toEqual([]);
  // A docket whose year is printed in full is the same docket.
  expect(
    reviewNotice({
      codes: ["REEX"],
      title: title(named.replace("T-134/25", "T-0134/2025")),
    }),
  ).toEqual(reviewNotice({ codes: ["REEX"], title: title(named) }));
  // No docket, one no register holds, several dockets, or several ECLIs:
  // nothing to link.
  for (const text of [
    "Review of the judgment of the General Court",
    "Review (T-0/25, EU:T:2026:35)",
    "Review (T-134/88)",
    "Review (T-12345/25)",
    "Review (T-0/25 and T-134/25, EU:T:2026:35)",
    "Review (T-134/25 and T-135/25, EU:T:2026:35)",
    "Review (T-134/25, EU:T:2026:35, EU:T:2026:36)",
  ]) {
    expect(reviewNotice({ codes: ["REEX"], title: title(text) })).toEqual([]);
  }
  // The ECLI is the ruling's only where the title prints it with the docket.
  for (const [text, key] of [
    ["Review (T-134/25, EU:T:2026:35)", "ECLI:EU:T:2026:35"],
    ["Review (T-134/25, ECLI:EU:T:2026:35)", "ECLI:EU:T:2026:35"],
    ["Review (T-134/25, not published, EU:T:2026:35)", "ECLI:EU:T:2026:35"],
    ["Review (T-134/25) following EU:T:2026:36", "t-134/25"],
    ["Review (T-134/25)#Conflict with EU:T:2026:36", "t-134/25"],
  ] as const) {
    expect({
      text,
      plan: reviewNotice({ codes: ["REEX"], title: title(text) }),
    }).toEqual({
      text,
      plan: [expect.objectContaining({ reviewedCitationKey: key })],
    });
  }
  // An appeal without a relation links nothing, whatever its title names.
  for (const celex of ["62026CJ0108", "62019CJ0362"]) {
    expect(
      plan({
        celex,
        codes: ["PVOI=OB"],
        title: title(`Appeal (T-865/16, EU:T:2019:113)#Case C-362/19 P.`),
        caseIdentifier: ["C-362/19 P"],
      }),
    ).toEqual([]);
  }
  // Orders beside an appeal or review review no ruling, even with a relation.
  for (const form of [
    "P-DEP",
    "P-REC",
    "P-INT",
    "P-REV",
    "P(R)",
    "P(I)",
    "RX-REC",
    "-DEP",
    // Every dash a docket is printed with: hyphen, minus sign, en dash.
    "P‐DEP",
    "P−REC",
    "RX–II–INT",
  ]) {
    expect({
      form,
      plan: plan({
        celex: "62019CO0362",
        relations: [["confirms", "62016TJ0865"]],
        codes: ["PVOI=RF"],
        caseIdentifier: [`C-362/19 ${form}`.replace(" -", "-")],
      }),
    }).toEqual({ form, plan: [] });
  }
  // The own docket itself printed with a minus sign or a hyphen.
  for (const own of ["C−362/19", "C‐362/19"]) {
    expect(
      plan({
        celex: "62019CO0362",
        relations: [["confirms", "62016TJ0865"]],
        codes: ["PVOI=RF"],
        caseIdentifier: [`${own} P-DEP`],
      }),
    ).toEqual([]);
  }
});

test("only the act's own designation says which form of its docket it is", () => {
  const read = (notice: Omit<Notice, "celex" | "relations">) =>
    plan({
      celex: "62019CJ0362",
      relations: [["confirms", "62016TJ0865"]],
      codes: ["PVOI=RF"],
      ...notice,
    });
  const linked = [expect.objectContaining({ reviewedCaseNumber: "T-865/16" })];
  const subject = "Judgment of the Court.#Costs taxed in C-362/19 P-DEP#";
  // The subject cites the costs order; the act is the appeal itself.
  expect(
    read({
      title: [`${subject}Case C-362/19 P.`],
      caseIdentifier: ["C-362/19 P"],
    }),
  ).toEqual(linked);
  expect(read({ title: [`${subject}Case C-362/19 P.`] })).toEqual(linked);
  // The designation alone says it, with or without a case identifier.
  for (const caseIdentifier of [[], ["C-362/19"]]) {
    for (const end of ["", "#", "# "]) {
      expect(
        read({
          title: [`Order of the Court.#Costs#Case C-362/19 P-DEP.${end}`],
          caseIdentifier,
        }),
      ).toEqual([]);
    }
  }
  // A title without parts marks no end of its subject, wherever that cites the
  // costs order; it says the form only where it is a designation alone.
  for (const title of [
    "Judgment on the appeal after the costs order in Case C-362/19 P-DEP",
    "Costs taxed in C-362/19 P-DEP.",
    "C-362/19 P-DEP and the appeal in Case C-362/19 P.",
    "#Costs taxed in C-362/19 P-DEP#",
  ]) {
    for (const caseIdentifier of [[], ["C-362/19 P"]]) {
      expect({
        title,
        plan: read({ title: [title], caseIdentifier }),
      }).toEqual({ title, plan: linked });
    }
  }
  for (const title of ["Case C-362/19 P-DEP.", "C-362/19 P-DEP"]) {
    expect({ title, plan: read({ title: [title] }) }).toEqual({
      title,
      plan: [],
    });
  }
  // A subject citing a review on the docket makes the act no review.
  expect(
    plan({
      celex: "62026CJ0108",
      title: [
        "Judgment.#After C-108/26 RX, T-134/25, EU:T:2026:35#Case C-108/26.",
      ],
    }),
  ).toEqual([]);
});

test("only a whole, well-formed branch notice of this very work may state that it reviews nothing", () => {
  const celex = APPEAL;
  const intact = workOf(celex, relation("confirms", RULING));
  const read = (xml: string) =>
    planDecisionReviews({
      country: "EU",
      sections: [],
      metadata: { celex, reviewRelations: parseEcjNotice(xml).reviewRelations },
    });
  expect(read(intact)).toEqual([
    expect.objectContaining({ reviewedCaseNumber: "T-814/17" }),
  ]);
  expect(read(workOf(celex))).toEqual([]);
  // Any damage reads like a missing notice: no edge deleted, no stamp.
  const value = `<VALUE>${celex}</VALUE></RESOURCE_LEGAL_ID_CELEX>`;
  const damaged = [
    "",
    "   ",
    "not xml at all",
    `<NOTICE type="branch"/>`,
    `<NOTICE type="branch"><WORK/></NOTICE>`,
    `<NOTICE type="branch"><EXPRESSION/></NOTICE>`,
    `<WORK><RESOURCE_LEGAL_ID_CELEX>${value}</WORK>`,
    workOf("62021CJ0043"),
    workOf(RULING, relation("confirms", RULING)),
    `<NOTICE type="branch"><EXPRESSION>${workOf(celex)}</EXPRESSION></NOTICE>`,
    intact.replace(` type="branch"`, ` type="identifier"`),
    intact.replace(` type="branch"`, ""),
    intact.replace("</NOTICE>", "</NOTICE><NOTICE/>"),
    intact.replace("</NOTICE>", "</NOTICE>trailing"),
    `${intact}${intact}`,
    intact.replace(value, () => `${value}<CASE-LAW_CONFIRMS_RESOURCE_LEGAL>`),
    intact.replace(value, () => `${value}<BROKEN attr=1>`),
    intact.replace(value, () => `${value}&unknown;`),
    intact.replace("</WORK>", "</WORK></WORK>"),
    intact.replace(value, () => `${value}<A></B>`),
    intact.replace("<SAMEAS>", "<SAMEAS><"),
    `<NOTICE type="branch"><WORK>${workOf(celex).slice(22)}`,
    workOf(celex, "<WORK/>").replace(
      "</WORK></NOTICE>",
      "</WORK><WORK/></NOTICE>",
    ),
  ];
  for (let length = 0; length < intact.length; length += 1) {
    damaged.push(intact.slice(0, length));
  }
  for (const xml of damaged) {
    expect({ xml, plan: read(xml) }).toEqual({ xml, plan: null });
  }
  // Metadata without the notice's fields is unread too.
  expect(
    planDecisionReviews({ country: "EU", sections: [], metadata: { celex } }),
  ).toBeNull();
});

/** Phrases a reader of an operative part would take for an answer. */
const PROSE = [
  "Sets aside the judgment of the General Court",
  "sets aside point 2 of the operative part of the judgment under appeal",
  "Dismisses the appeal",
  "Dismisses the action",
  "annule l'arrêt du Tribunal",
  "rejette le pourvoi",
  "zrušuje rozsudek Tribunálu",
  "zamítá kasační opravný prostředek",
  "Refers the case back to the General Court",
  "Orders the Commission to pay the costs",
  "Case C-362/19 P",
  "Case C-108/26 RX",
  "C-362/19 P-DEP",
  "(T-865/16, EU:T:2019:113)",
  "(T‑134/25, EU:T:2026:35)",
  "T-1/19",
  "T-2/19 and T-3/19",
  "EU:T:2020:1",
  "62019TJ0001",
  "Review of the judgment of the General Court",
  "#",
];
const prose = fc
  .array(fc.oneof(fc.constantFrom(...PROSE), fc.string()), { maxLength: 6 })
  .map((parts) => parts.join(" "));
const TARGETS = ["62019TJ0001", "62019TJ0002", "62019TO0002", "62019CJ0003"];
const CODES = [
  "PVOI",
  "PVOI=OB",
  "PVOI=RF",
  "PVOI=RI",
  "PVOI=NL",
  "PVOI=XX",
  "REEX",
  "REEX=OB",
  "REEX=RF",
  "ANNU",
  "ANNU=OB",
  "ANNU=RF",
  "PREJ",
  "MANQ=ZZ",
];
const notices = fc.record({
  celex: fc.constantFrom(APPEAL, "62026CJ0108", "62019CO0362", RULING),
  relations: fc.uniqueArray(
    fc.tuple(
      fc.constantFrom<Relation>("confirms", "declaresVoid", "amends"),
      fc.constantFrom(...TARGETS),
    ),
    { maxLength: 5, selector: ([kind, key]) => `${kind}:${key}` },
  ),
  codes: fc.uniqueArray(fc.constantFrom(...CODES), { maxLength: 4 }),
  title: fc.array(prose, { maxLength: 2 }),
  caseIdentifier: fc.array(prose, { maxLength: 2 }),
});
const sections = fc.array(
  fc.record({
    type: fc.constantFrom(...DECISION_SECTION_TYPES),
    text: prose,
  }),
  { maxLength: 4 },
);

/**
 * The rule as the lead stated it, written apart from the planner: the
 * outcome for one ruling from the kinds of relation to it and the codes.
 */
const expectedOutcome = (
  kinds: ReadonlySet<Relation>,
  codes: readonly string[],
) => {
  const results = codes.flatMap((code) => {
    const [family, result] = code.split("=");
    return result === undefined ? [] : [{ family, result }];
  });
  if (
    results.some(({ result }) => !["OB", "RF", "RI", "NL"].includes(result))
  ) {
    return "unknown";
  }
  const appeal = results
    .filter(({ family }) => family === "PVOI" || family === "REEX")
    .map(({ result }) => result);
  const dismissed =
    appeal.length > 0 &&
    appeal.every((result) => result === "RF" || result === "RI");
  // Declared void: set aside only where a result says the appeal succeeded
  // or the notice records no result at all.
  if (
    kinds.size === 1 &&
    kinds.has("declaresVoid") &&
    (appeal.includes("OB") || appeal.length === 0)
  ) {
    return "set_aside_in_whole_or_part";
  }
  if (kinds.size === 1 && kinds.has("confirms") && dismissed) {
    return "upheld";
  }
  return "unknown";
};

test("generated: the notice alone decides, no text moves an outcome, and every version answers alike", () => {
  const generalCourt = (key: string) => /^6\d{4}T[JO]/u.test(key);
  assertProperty(
    "generated: the notice alone decides, no text moves an outcome, and every version answers alike",
    fc.property(
      notices,
      sections,
      sections,
      prose,
      prose,
      (notice, one, other, title, label) => {
        const base = plan(notice, one);
        // Another language version, with other text, gives the same plan.
        expect(plan(notice, other)).toEqual(base);
        const retitled = { ...notice, title: [title], caseIdentifier: [label] };
        const relabelled = plan(retitled, other);
        for (const [read, rows] of [
          [notice, base],
          [retitled, relabelled],
        ] as const) {
          // A generated notice is whole, so it is always read.
          for (const review of rows ?? panic("A whole notice read as unread")) {
            const related = read.relations.filter(
              ([, key]) =>
                generalCourt(key) &&
                docketOf(key) === review.reviewedCaseNumber,
            );
            const kinds = new Set(related.map(([kind]) => kind));
            const keys = new Set(related.map(([, key]) => key));
            // A ruling linked from the title, or one of several acts on a
            // docket, is never answered.
            const expected =
              kinds.size === 0 || keys.size > 1
                ? "unknown"
                : expectedOutcome(kinds, read.codes);
            expect({ read, review: review.outcome }).toEqual({
              read,
              review: expected,
            });
          }
        }
        // Only the case label of an order beside the appeal removes links;
        // otherwise a relation's link and outcome survive any title. A title
        // states the label in the last of its "#" parts, and one of a single
        // part only where it is the label, behind at most one word.
        const labels = (printed: string) => {
          const parts = printed.split("#").filter((part) => part.trim() !== "");
          const last = parts.at(-1) ?? "";
          return parts.length > 1
            ? last.includes("C-362/19 P-DEP")
            : /^\s*(?:[\p{L}.]+\s+)?C-362\/19 P-DEP[\s.]*$/u.test(last);
        };
        const ancillary = (read: Notice) =>
          read.celex === "62019CO0362" &&
          ((read.title ?? []).some(labels) ||
            (read.caseIdentifier ?? []).some((text) =>
              text.includes("C-362/19 P-DEP"),
            ));
        const byRelation = (rows: typeof base) =>
          (rows ?? panic("A whole notice read as unread")).filter(
            ({ reviewedCaseNumber }) =>
              notice.relations.some(
                ([, key]) =>
                  generalCourt(key) && docketOf(key) === reviewedCaseNumber,
              ),
          );
        if (ancillary(notice) === ancillary(retitled)) {
          expect(byRelation(relabelled)).toEqual(byRelation(base));
        }
      },
    ),
    { numRuns: 2000 },
  );
});

test("each extractor stamps its own version under the stream version the guard raises", () => {
  const versions = Object.values(REVIEW_EXTRACTION_VERSIONS);
  expect(
    versions.every((version) => version <= CASE_LAW_REVIEW_EXTRACTION_VERSION),
  ).toBe(true);
  expect(Math.max(...versions)).toBe(CASE_LAW_REVIEW_EXTRACTION_VERSION);
  // An EU change leaves Czech rows current: they keep the stamp of the last
  // stream change that re-read them.
  expect(REVIEW_EXTRACTION_VERSIONS.CZE).toBe(4);
  expect(reviewExtractionVersionOf("CZE")).toBe(REVIEW_EXTRACTION_VERSIONS.CZE);
  expect(reviewExtractionVersionOf("EU")).toBe(REVIEW_EXTRACTION_VERSIONS.EU);
  expect(
    plan({ celex: APPEAL, relations: [["confirms", RULING]] })?.map(
      ({ parserVersion }) => parserVersion,
    ),
  ).toEqual([REVIEW_EXTRACTION_VERSIONS.EU]);
});

/** A recorded Cellar notice, as the adapter stores its facts. */
const recordedMetadata = async (celex: string) => {
  const xml = new TextDecoder().decode(
    Bun.gunzipSync(
      await Bun.file(
        new URL(
          `adapters/__fixtures__/eu-ecj-${celex}.en.notice.xml.gz`,
          import.meta.url,
        ),
      ).bytes(),
    ),
  );
  const facts = parseEcjNotice(xml);
  expect(facts.celex).toEqual([celex]);
  return {
    celex,
    reviewRelations: facts.reviewRelations,
    procedureType: facts.procedureType,
    title: facts.title,
    noticeTitle: facts.noticeTitle,
    caseIdentifier: facts.caseIdentifier,
  };
};
const planRecorded = async (celex: string) =>
  planDecisionReviews({
    country: "EU",
    sections: [],
    metadata: await recordedMetadata(celex),
  })?.map(
    ({
      reviewedCaseNumber,
      reviewedCourt,
      reviewedCitationKey,
      outcome,
      evidenceStatus,
    }) => ({
      reviewedCaseNumber,
      reviewedCourt,
      reviewedCitationKey,
      outcome,
      evidenceStatus,
    }),
  );
const remedyOn = (docket: string, outcome: DecisionReviewLink["outcome"]) => ({
  reviewedCaseNumber: docket,
  reviewedCourt: "Court of Justice" as const,
  reviewedCitationKey: bareCitationKey(docket),
  outcome,
  evidenceStatus: "metadata_only" as const,
});

test("recorded: a rectification or revision links the ruling on its own docket, the Court recording no relation to it", async () => {
  // C-180/16 P-REC: RECT, no result, and the rectified judgment named only
  // as another work of the case file.
  expect(await planRecorded("62016CO0180")).toEqual([
    remedyOn("C-180/16", "unknown"),
  ]);
  // C-422/16 REC, on a preliminary ruling.
  expect(await planRecorded("62016CO0422")).toEqual([
    remedyOn("C-422/16", "unknown"),
  ]);
  // C-577/18 P-REV: REVI=RI, inadmissible, so the order stands.
  expect(await planRecorded("62018CO0577(01)")).toEqual([
    remedyOn("C-577/18", "upheld"),
  ]);
  // The rectified judgment itself keeps the appeal it decided, and links no
  // ruling of its own court.
  expect(await planRecorded("62016CJ0180")).toEqual([
    {
      reviewedCaseNumber: "T-404/12",
      reviewedCourt: "General Court",
      reviewedCitationKey: "62012TJ0404",
      outcome: "upheld",
      evidenceStatus: "metadata_only",
    },
  ]);
  // A preliminary ruling whose label reads REC with no rectification code.
  expect(await planRecorded("62020CJ0100")).toEqual([]);
});

test("a revision's result decides what the link says of the ruling", () => {
  const revision = (codes: readonly string[]) =>
    plan({
      celex: "62018CO0577(01)",
      codes: ["PVOI", ...codes],
      caseIdentifier: ["C-577/18 P-REV"],
    })?.map(({ outcome }) => outcome);
  expect(revision(["REVI=RF"])).toEqual(["upheld"]);
  expect(revision(["REVI=RI"])).toEqual(["upheld"]);
  expect(revision(["REVI=OB"])).toEqual(["set_aside_in_whole_or_part"]);
  expect(revision(["REVI"])).toEqual(["unknown"]);
  expect(revision(["REVI=NL"])).toEqual(["unknown"]);
  expect(revision(["REVI=RF", "REVI=OB"])).toEqual(["unknown"]);
  // A rectification on the same docket outranks it and records no result.
  expect(revision(["REVI=RF", "RECT"])).toEqual(["unknown"]);
});

test("a remedy whose code names no kind is kept and logged with its codes, never its text", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    // An application to supplement a ruling, a known remedy without a kind.
    expect(plan({ celex: "62020CO0100(03)", codes: ["OMST=RF"] })).toEqual([
      expect.objectContaining({ reviewedCaseNumber: "C-100/20" }),
    ]);
    expect(warn.mock.calls).toEqual([
      [
        "case_law.eu_review.unclassified_remedy",
        { celex: "62020CO0100(03)", codes: "OMST" },
      ],
    ]);
    // An unknown code links nothing, whatever form the docket is printed
    // with, and is logged.
    for (const caseIdentifier of [[], ["C-42/21 P TO"], ["C-42/21 P-REC"]]) {
      warn.mockClear();
      expect(
        plan({ celex: APPEAL, codes: ["PVOI", "TIER=RI"], caseIdentifier }),
      ).toEqual([]);
      expect(warn.mock.calls).toEqual([
        [
          "case_law.eu_review.unknown_procedure_code",
          { celex: APPEAL, codes: "TIER" },
        ],
      ]);
    }
    // Beside a code that names the remedy, the link stands and the unknown
    // code is logged all the same; so it is beside the Court's own relation.
    for (const notice of [
      { celex: "62020CO0100(02)", codes: ["RECT", "TIER"] },
      {
        celex: APPEAL,
        codes: ["PVOI=RF", "TIER"],
        relations: [["confirms", RULING]],
      },
    ] satisfies Notice[]) {
      warn.mockClear();
      expect(plan(notice)).toHaveLength(1);
      expect(warn.mock.calls).toEqual([
        [
          "case_law.eu_review.unknown_procedure_code",
          { celex: notice.celex, codes: "TIER" },
        ],
      ]);
    }
    warn.mockClear();
    // A remedy label with only known codes links and logs nothing.
    expect(
      plan({
        celex: "62020CJ0100",
        codes: ["PREJ"],
        caseIdentifier: ["C-100/20 REC"],
      }),
    ).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("third-party proceedings by their own number are a remedy whatever their codes and labels say", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const thirdPartyActs: readonly Notice[] = [
      { celex: "62019CT0012" },
      { celex: "62019CT0012(01)", codes: ["PVOI=RF"] },
      { celex: "62019CT0012", codes: ["TIER=RI", "ANNU"] },
      // A label that would exclude an order beside the appeal.
      { celex: "62019CT0012", caseIdentifier: ["C-12/19 P-DEP"] },
      {
        celex: "62019CT0012",
        relations: [["confirms", "62017TJ0001"]],
      },
    ];
    for (const act of thirdPartyActs) {
      warn.mockClear();
      expect(plan(act)).toEqual([
        expect.objectContaining({
          reviewedCaseNumber: "C-12/19",
          reviewedCourt: "Court of Justice",
          outcome: "unknown",
        }),
      ]);
      expect(warn.mock.calls).toEqual([
        ...(act.codes?.includes("TIER=RI") === true
          ? [
              [
                "case_law.eu_review.unknown_procedure_code",
                { celex: act.celex, codes: "TIER" },
              ],
            ]
          : []),
        [
          "case_law.eu_review.unclassified_remedy",
          {
            celex: act.celex,
            codes: (act.codes ?? [])
              .map((code) => code.split("=")[0])
              .join(","),
          },
        ],
      ]);
    }
    warn.mockClear();
    // Other documents of the Court, and other courts' numbers, link nothing.
    for (const celex of ["62019CC0012", "62019CV0012", "62019TT0012"]) {
      expect(plan({ celex, codes: ["TIER=RI"] })).toEqual([]);
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("an act whose CELEX number names no case is refused with the reason, never read as reviewing nothing", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    for (const [celex, reason] of [
      ["60000CT0000", "impossible"],
      ["60000CJ0001", "impossible"],
      ["62019C0012", "malformed"],
      ["32024R0001", "malformed"],
    ] as const) {
      const metadata = metadataOf({ celex, codes: ["RECT"] });
      expect(planEuReviews({ metadata })).toEqual({ type: "refused", reason });
      warn.mockClear();
      // Stored links are kept: the writer is handed no evidence.
      expect(plan({ celex, codes: ["RECT"] })).toBeNull();
      expect(warn.mock.calls).toEqual([
        ["case_law.eu_review.celex_refused", { celex, reason }],
      ]);
    }
    // A relation to a number no case has links nothing, and is logged.
    warn.mockClear();
    expect(
      plan({ celex: APPEAL, relations: [["confirms", "60000TJ0001"]] }),
    ).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [
        "case_law.eu_review.relation_refused",
        { celex: "60000TJ0001", reason: "impossible" },
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
});

const REMEDY_CODES = [
  "RECT",
  "REVI",
  "REVI=OB",
  "REVI=RF",
  "REVI=RI",
  "OMST",
  "OMST=RF",
  "TIER",
  "PVOI",
  "PVOI=RF",
  "PREJ",
  "ANNU",
];
const REMEDY_LABELS = [
  "C-362/19 P-REC",
  "C-362/19 P-REV",
  "C-362/19 P-INT",
  "C-362/19 REC",
  "C-362/19 P TO",
  "C-362/19 P-DEP",
  "C-362/19 P",
  "C-363/19 P-REC",
];

/**
 * The remedy rule as the lead stated it, written apart from the planner: a
 * rectification or revision code links the own docket; a kindless remedy
 * code links it too, outcome unknown; anything else, a docket's form
 * included, links no Court of Justice ruling.
 */
const expectedRemedy = (codes: readonly string[]) => {
  const families = codes.map((code) => code.split("=")[0]);
  if (families.includes("RECT")) {
    return "unknown";
  }
  if (families.includes("REVI")) {
    const results = new Set(
      codes
        .filter((code) => code.startsWith("REVI="))
        .map((code) => code.slice(5)),
    );
    if (results.size !== 1) {
      return "unknown";
    }
    if (results.has("OB")) {
      return "set_aside_in_whole_or_part";
    }
    return "upheld";
  }
  return families.includes("OMST") ? "unknown" : null;
};

test("generated: a Court of Justice act links its own docket exactly when its codes make it a remedy", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    assertProperty(
      "generated: a Court of Justice act links its own docket exactly when its codes make it a remedy",
      fc.property(
        fc.uniqueArray(fc.constantFrom(...REMEDY_CODES), { maxLength: 4 }),
        fc.array(fc.constantFrom(...REMEDY_LABELS), { maxLength: 2 }),
        fc.boolean(),
        (codes, caseIdentifier, related) => {
          warn.mockClear();
          const rows =
            plan({
              celex: "62019CO0362",
              codes,
              caseIdentifier,
              relations: related ? [["confirms", "62019TJ0001"]] : [],
            }) ?? panic("A whole notice read as unread");
          const remedies = rows.filter(
            ({ reviewedCourt }) => reviewedCourt === "Court of Justice",
          );
          const expected = expectedRemedy(codes);
          expect({ codes, caseIdentifier, remedies }).toEqual({
            codes,
            caseIdentifier,
            remedies:
              expected === null
                ? []
                : [
                    expect.objectContaining({
                      reviewedCaseNumber: "C-362/19",
                      outcome: expected,
                    }),
                  ],
          });
          // An unknown code never passes in silence, whatever is beside it.
          expect(
            warn.mock.calls.filter(
              ([event]) =>
                event === "case_law.eu_review.unknown_procedure_code",
            ),
          ).toHaveLength(codes.includes("TIER") ? 1 : 0);
          // A remedy reviews no General Court ruling beside it.
          if (expected !== null) {
            expect(rows).toHaveLength(1);
          }
        },
      ),
      { numRuns: 2000 },
    );
  } finally {
    warn.mockRestore();
  }
});
