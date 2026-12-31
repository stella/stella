import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";

import { keepsRulingIdentity } from "@/api/lib/case-law/ruling-identity-match";
import { logger } from "@/api/lib/observability/logger";

type Ruling = {
  chamber: number;
  register: string;
  number: number;
  year: number;
  part: string | null;
  ordinal: number | null;
};

const COUNTRIES = {
  CZE: {
    registers: ["Cdo", "Tdo", "Co", "To"],
    docket: ({ chamber, register, number, year }: Ruling) =>
      `${chamber} ${register} ${number}/${year}`,
  },
  SVK: {
    registers: ["Obo", "Cdo", "Co", "To"],
    docket: ({ chamber, register, number, year }: Ruling) =>
      `${chamber}${register}/${number}/${year}`,
  },
} as const;

const PARTS = ["I", "II", "III", "IV"] as const;

/** The parts of a ruling from small ranges, so that near twins are common. */
const rulingOf = (registers: readonly string[]): fc.Arbitrary<Ruling> =>
  fc.record({
    chamber: fc.integer({ min: 1, max: 32 }),
    register: fc.constantFrom(...registers),
    number: fc.integer({ min: 1, max: 9999 }),
    year: fc.integer({ min: 1994, max: 2026 }),
    part: fc.option(fc.constantFrom(...PARTS)),
    ordinal: fc.option(fc.integer({ min: 1, max: 3 })),
  });

/** Changes one thing that makes it another ruling. */
const otherThan = (ruling: Ruling, registers: readonly string[]) =>
  fc.oneof(
    fc
      .integer({ min: 1, max: 32 })
      .filter((chamber) => chamber !== ruling.chamber)
      .map((chamber) => ({ ...ruling, chamber })),
    fc
      .constantFrom(...registers)
      .filter((register) => register !== ruling.register)
      .map((register) => ({ ...ruling, register })),
    fc
      .integer({ min: 1, max: 9999 })
      .filter((number) => number !== ruling.number)
      .map((number) => ({ ...ruling, number })),
    fc
      .integer({ min: 1994, max: 2026 })
      .filter((year) => year !== ruling.year)
      .map((year) => ({ ...ruling, year })),
    fc
      .constantFrom(...PARTS)
      .filter((part) => part !== ruling.part)
      .map((part) => ({ ...ruling, part, ordinal: null })),
    fc.constant({
      ...ruling,
      ordinal: ruling.ordinal === null ? null : ruling.ordinal + 1,
      part: ruling.ordinal === null ? "V" : ruling.part,
    }),
  );

describe.each(Object.entries(COUNTRIES))("%s", (country, source) => {
  const { registers, docket } = source;
  const printed = (ruling: Ruling, caseNumber = docket(ruling)) => ({
    country,
    court: country === "CZE" ? "Nejvyšší soud" : "Najvyšší súd",
    caseNumber:
      ruling.part === null ? caseNumber : `${caseNumber} - ${ruling.part}.`,
    decisionDate: "2026-12-01",
    ecli:
      ruling.ordinal === null
        ? null
        : `ECLI:XX:C:${ruling.year}:${ruling.number}.${ruling.ordinal}`,
  });

  test("printed parts survive storage normalization", async () => {
    await assertProperty(
      "printed parts survive storage normalization",
      fc.property(
        rulingOf(registers),
        rulingOf(registers),
        (ruling, joined) => {
          const base = docket(ruling);
          const stored = printed({ ...ruling, part: "I" });
          const incoming = { ...stored, caseNumber: base };
          for (const label of [
            base,
            `${base}-33`,
            `${base}, ${docket(joined)}`,
          ]) {
            for (const tail of [" - I.", " I.", " (I)"]) {
              const printedCaseNumber = label + tail;
              expect(
                keepsRulingIdentity(stored, incoming, { printedCaseNumber }),
              ).toBe(true);
              expect(
                keepsRulingIdentity(
                  { ...stored, caseNumber: printedCaseNumber },
                  incoming,
                  { printedCaseNumber: label + tail.replace("I", "II") },
                ),
              ).toBe(false);
            }
          }
          const pair = { ...stored, caseNumber: `${base} - I., II.` };
          expect(
            keepsRulingIdentity(pair, incoming, {
              printedCaseNumber: `${base} - II., I.`,
            }),
          ).toBe(true);
          expect(
            keepsRulingIdentity(pair, incoming, {
              printedCaseNumber: `${base} - II., III.`,
            }),
          ).toBe(true);
          expect(
            keepsRulingIdentity(pair, incoming, {
              printedCaseNumber: `${base} - III., IV.`,
            }),
          ).toBe(false);
        },
      ),
    );
  });

  test("ruling differences require stated evidence", async () => {
    await assertProperty(
      "ruling differences require stated evidence",
      fc.property(
        rulingOf(registers).chain((stored) =>
          fc.tuple(fc.constant(stored), otherThan(stored, registers)),
        ),
        ([stored, other]) => {
          const before = printed(stored);
          const after = printed(other);
          const missingPart =
            docket(stored) === docket(other) &&
            stored.part === null &&
            other.part !== null;
          expect(keepsRulingIdentity(before, after)).toBe(missingPart);
          expect(
            keepsRulingIdentity(before, {
              ...after,
              caseNumber: `${after.caseNumber}, ${docket(stored)}`,
            }),
          ).toBe(missingPart);
        },
      ),
    );
  });

  test("the same ruling is kept in each spelling", async () => {
    await assertProperty(
      "the same ruling is kept in each spelling",
      fc.property(
        rulingOf(registers),
        rulingOf(registers),
        fc.integer({ min: 1, max: 999 }),
        (ruling, joined, sheet) => {
          const stored = printed(ruling);
          for (const caseNumber of [
            stored.caseNumber.toUpperCase(),
            stored.caseNumber.replaceAll(" ", "  "),
            stored.caseNumber.replaceAll(" ", "\u{A0}"),
          ]) {
            expect(keepsRulingIdentity(stored, { ...stored, caseNumber })).toBe(
              true,
            );
          }
          const whole = printed({ ...ruling, part: null });
          for (const caseNumber of [
            `${whole.caseNumber}-${sheet}`,
            `${whole.caseNumber}, ${docket(joined)}`,
          ]) {
            const longer = { ...whole, caseNumber };
            expect(keepsRulingIdentity(whole, longer)).toBe(true);
            expect(keepsRulingIdentity(longer, whole)).toBe(true);
          }
        },
      ),
    );
  });
});

const spelling = fc.record({
  short: fc.boolean(),
  form: fc.constantFrom(
    "bare",
    "sheet",
    "spaced",
    "shared",
    "split",
    "Tz",
    "Ob",
    "Ns",
    "Pl. ÚS",
    "II. ÚS",
  ),
  separator: fc.constantFrom(", ", "; "),
});
type Spelling = typeof spelling extends fc.Arbitrary<infer T> ? T : never;
const publish = (
  { short, form, separator }: Spelling,
  { number = 498, part = "I", counter = 1 } = {},
) => {
  const year = short ? "97" : "1997";
  const base = `25 Co ${number}/${year}`;
  const tail = part && ` - ${part}.`;
  const additional = `25 Co 500/${year}${tail}`;
  const listed = `${base}${separator}${form} 2/${year}`;
  const label = {
    bare: base,
    sheet: `${base}-33`,
    spaced: `${base} - 33`,
    shared: `25 Co ${number}, 499, 500/${year}`,
    split: base,
    Ob: listed,
    Ns: listed,
    "Pl. ÚS": listed,
    "II. ÚS": listed,
    Tz: listed,
  }[form];
  return {
    country: "CZE",
    court: "Nejvyšší soud",
    decisionDate: "1999-01-01",
    caseNumber: form === "split" ? base : label + tail,
    metadata: { additionalCaseNumbers: form === "split" ? [additional] : [] },
    ecli: `ECLI:CZ:NS:1999:25.CO.498.${year}.${counter}`,
  };
};

test("publisher spellings preserve a ruling", async () => {
  await assertProperty(
    "publisher spellings preserve a ruling",
    fc.property(
      spelling,
      spelling,
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (a, b, left, right, dated) => {
        const decisionDate = dated ? "1999-01-01" : null;
        expect(
          keepsRulingIdentity(
            { ...publish(a, { part: left ? "I" : "" }), decisionDate },
            publish(b, { part: right ? "I" : "" }),
            { decisionDate },
          ),
        ).toBe(true);
      },
    ),
  );
});

test("publisher spellings preserve stated contradictions", async () => {
  await assertProperty(
    "publisher spellings preserve stated contradictions",
    fc.property(spelling, spelling, (a, b) => {
      const prior = publish(a);
      const alternate = publish({ ...a, short: !a.short, form: "bare" });
      const copies = {
        ...prior,
        caseNumber: publish({ ...a, form: "bare" }, { part: "" }).caseNumber,
        metadata: { caseNumber: alternate.caseNumber },
        identifiers: [
          {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            value: alternate.caseNumber.replaceAll(" ", "  "),
          },
        ],
      };
      expect(
        keepsRulingIdentity(
          copies,
          publish({ ...b, form: "bare" }, { part: "II" }),
        ),
      ).toBe(false);
      expect(keepsRulingIdentity(prior, publish(b, { number: 497 }))).toBe(
        false,
      );
      expect(keepsRulingIdentity(prior, publish(b, { counter: 2 }))).toBe(
        false,
      );
      if (a.form !== "split" && b.form !== "split") {
        expect(keepsRulingIdentity(prior, publish(b, { part: "II" }))).toBe(
          false,
        );
      }
    }),
  );
});

const ruling = (caseNumber: string) => ({
  country: "CZE",
  court: "Nejvyšší soud",
  decisionDate: "2021-06-10",
  caseNumber,
});

test.each([
  ["spaced sheet", "6 Tdo 1/2021-33", "6 Tdo 1/2021 - 33"],
  ["spaced en dash", "6 Tdo 1/2021-33", "6 Tdo 1/2021 – 33"],
  ["letter first", "6 Tdo 1/2021", "6 Tdo 1/2021, Tz 2/2021"],
  ["constitutional senate", "I. ÚS 1/2021", "I. ÚS 1/2021, II. ÚS 2/2021"],
  ["shared year", "25 Co 498/97", "25 Co 498, 499, 500/97"],
])("%s retains a trailing part", (_, base, label) => {
  const prior = ruling(`${label} - I.`);
  expect(keepsRulingIdentity(ruling(`${base} - I.`), prior)).toBe(true);
  expect(keepsRulingIdentity(prior, ruling(`${label} - II.`))).toBe(false);
});

test("cz-ns can split a joined listing on refresh", () => {
  const listing = ruling("6 Tdo 1/2021, 6 Tdo 2/2021 - I.");
  expect(
    keepsRulingIdentity(listing, {
      ...ruling("6 Tdo 1/2021"),
      metadata: { additionalCaseNumbers: ["6 Tdo 2/2021 - I."] },
    }),
  ).toBe(true);
});

test("a primary CDON ECLI retains its counter across century spellings", () => {
  const row = ruling("2 Cdon 1548/1997");
  const prior = { ...row, ecli: "ECLI:CZ:NS:1999:2.CDON.1548.97.1" };
  const next = { ...row, ecli: "ECLI:CZ:NS:1999:2.CDON.1548.1997.1" };
  expect(keepsRulingIdentity(prior, next)).toBe(true);
  expect(keepsRulingIdentity(next, prior)).toBe(true);
  expect(
    keepsRulingIdentity(prior, {
      ...next,
      ecli: "ECLI:CZ:NS:1999:2.CDON.1548.1997.2",
    }),
  ).toBe(false);
});

test("absent evidence permits a refresh without an unread count", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    expect(
      keepsRulingIdentity(ruling("6 Tdo 1/2021 - I."), ruling("6 Tdo 1/2021"), {
        decisionDate: null,
      }),
    ).toBe(true);
    const stored = ruling("6 Tdo 1/2021");
    const incoming = {
      ...ruling("6 Tdo 1/2021 - II."),
      legacyCaseNumber: stored.caseNumber,
    };
    for (const replayCaseNumber of [
      undefined,
      stored.caseNumber,
      incoming.caseNumber,
    ]) {
      expect(keepsRulingIdentity(stored, incoming, { replayCaseNumber })).toBe(
        true,
      );
    }
    const pair = ruling("6 Tdo 1/2021 - I., II.");
    expect(keepsRulingIdentity(pair, incoming)).toBe(true);
    expect(keepsRulingIdentity(incoming, pair)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("unread and conflicting evidence counts only the kind and source", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    const row = ruling("6 Tdo 1/2021 - I.");
    const next = ruling("6 Tdo 1/2021 - II.");
    const options = { sourceId: "cz-ns" };
    expect(
      keepsRulingIdentity(row, ruling("6 Tdo 1/2021 - II., fragment"), options),
    ).toBe(true);
    expect(
      keepsRulingIdentity(
        { ...row, metadata: { caseNumber: next.caseNumber } },
        next,
        options,
      ),
    ).toBe(true);
    expect(
      keepsRulingIdentity(
        ruling("6 Tdo 1/2021 - I., Tz 2/2021 - II."),
        ruling("6 Tdo 1/2021 - III."),
        options,
      ),
    ).toBe(true);
    const ecli = "ECLI:CZ:NS:2021:6.TDO.1.2021.";
    expect(
      keepsRulingIdentity(
        {
          ...row,
          ecli: `${ecli}1`,
          identifiers: [{ type: "ecli", value: `${ecli}2` }],
        },
        { ...row, ecli: `${ecli}3` },
        options,
      ),
    ).toBe(true);
    expect(
      keepsRulingIdentity(
        row,
        { ...row, ecli: "fragment", court: "unresolved" },
        { ...options, decisionDate: "2021-02-31" },
      ),
    ).toBe(true);
    expect(warn.mock.calls).toEqual(
      ["part", "part", "part", "ecli", "court", "date", "ecli"].map((kind) => [
        "case_law.ingestion.unread_ruling_evidence",
        { ...options, kind, count: 1 },
      ]),
    );
  } finally {
    warn.mockRestore();
  }
});

test("filing year uses the available date or leaves the century absent", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    for (const decisionDate of [null, "1999-05-20"]) {
      const short = { ...ruling("2 Cdon 1548/97"), decisionDate };
      const full = { ...short, caseNumber: "2 Cdon 1548/1997" };
      expect(keepsRulingIdentity(short, full, { decisionDate: null })).toBe(
        true,
      );
      expect(keepsRulingIdentity(full, short, { decisionDate: null })).toBe(
        true,
      );
      expect(
        keepsRulingIdentity(short, ruling("2 Cdon 1548/1998"), {
          decisionDate: null,
        }),
      ).toBe(false);
      expect(
        keepsRulingIdentity(short, ruling("2 Cdon 1548/1897"), {
          decisionDate: null,
        }),
      ).toBe(decisionDate === null);
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("unequal part sets on one side stay unread", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    for (const parts of ["I.", "I., III."]) {
      const stored = {
        ...ruling("6 Tdo 1/2021 - I., II."),
        metadata: { caseNumber: `6 Tdo 1/2021 - ${parts}` },
      };
      expect(keepsRulingIdentity(stored, ruling("6 Tdo 1/2021 - II."))).toBe(
        true,
      );
    }
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [, fields] of warn.mock.calls) {
      expect(fields).toEqual({ kind: "part", count: 1, sourceId: undefined });
    }
  } finally {
    warn.mockRestore();
  }
});

test("equivalent stored docket keys carry part evidence", () => {
  const prior = ruling("2 Cdon 1548/1997");
  const caseNumber = "2 Cdon 1548/97 - I.";
  for (const copy of [
    { metadata: { caseNumber } },
    {
      identifiers: [
        { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
      ],
    },
  ]) {
    expect(
      keepsRulingIdentity(
        { ...prior, ...copy },
        ruling("2 Cdon 1548/1997 - II."),
      ),
    ).toBe(false);
  }
});

test("a reference with an unparsed part remains unread", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    expect(
      keepsRulingIdentity(
        ruling("6 Tdo 1 / 2021 - I., II."),
        ruling("6 Tdo 1/2021 - III."),
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "case_law.ingestion.unread_ruling_evidence",
      { kind: "part", count: 1, sourceId: undefined },
    );
  } finally {
    warn.mockRestore();
  }
});

test("directory court names are checked beside their ids", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    const row = {
      ...ruling("21-123"),
      country: "USA",
      courtId: "scotus",
      court: "Supreme Court of the United States",
    };
    expect(keepsRulingIdentity(row, row)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(
      keepsRulingIdentity(row, { ...row, court: "unresolved", courtId: "ca9" }),
    ).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "case_law.ingestion.unread_ruling_evidence",
      { kind: "court", count: 1, sourceId: undefined },
    );
  } finally {
    warn.mockRestore();
  }
});

test("filing year, spacing, prefix and omitted part preserve a ruling", async () => {
  await assertProperty(
    "filing year, spacing, prefix and omitted part preserve a ruling",
    fc.property(
      rulingOf(COUNTRIES.CZE.registers),
      fc.boolean(),
      fc.boolean(),
      (value, left, right) => {
        const base = COUNTRIES.CZE.docket(value);
        const short = base.replace(/\/\d{2}/u, "/");
        const part = value.part ? ` - ${value.part}.` : "";
        for (const decisionDate of [null, "2026-12-01"]) {
          const prior = { ...ruling(base + (left ? part : "")), decisionDate };
          const next = {
            ...ruling(
              `sp. zn. ${short.replaceAll(" ", "  ")}${right ? part : ""}`,
            ),
            decisionDate,
          };
          expect(keepsRulingIdentity(prior, next, { decisionDate })).toBe(true);
          expect(keepsRulingIdentity(next, prior, { decisionDate })).toBe(true);
        }
      },
    ),
  );
});

test.each(["6 Tdo 1/21, 6 Tdo 2/2021", "6 Tdo 1, 2/21"])(
  "only the incomplete docket set is unread for a court correction (%s)",
  (joined) => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const stored = ruling("6 Tdo 1/2021");
      const incoming = {
        ...stored,
        court: "Vrchní soud v Praze",
        caseNumber: joined,
      };
      expect(keepsRulingIdentity(stored, incoming, { mode: "own-court" })).toBe(
        false,
      );
      expect(warn.mock.calls).toEqual([
        [
          "case_law.ingestion.unread_ruling_evidence",
          { sourceId: undefined, kind: "docket", count: 1 },
        ],
      ]);
      expect(
        keepsRulingIdentity(stored, { ...stored, caseNumber: joined }),
      ).toBe(true);
      expect(
        keepsRulingIdentity(
          { ...stored, caseNumber: joined },
          {
            ...incoming,
            caseNumber: "6 Tdo 2/21, 6 Tdo 1/2021",
          },
          { mode: "own-court" },
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  },
);

/** What a stored ruling and a record that corrects its court can state. */
const COURT_CORRECTIONS = [
  {
    differs: "in the second docket of two",
    stored: { caseNumber: "6 Tdo 1/2021, 6 Tdo 2/2021" },
    caseNumber: "6 Tdo 1/2021, 6 Tdo 3/2021",
    unread: "docket",
  },
  {
    differs: "in one of two parts",
    stored: { caseNumber: "6 Tdo 1/2021 - I., II." },
    caseNumber: "6 Tdo 1/2021 - II., III.",
    unread: "part",
  },
  {
    differs: "in the number of parts",
    stored: { caseNumber: "6 Tdo 1/2021 - I., II." },
    caseNumber: "6 Tdo 1/2021 - II.",
    unread: "part",
  },
  {
    differs: "in the part its metadata states with another docket",
    stored: {
      caseNumber: "6 Tdo 1/2021",
      metadata: { caseNumber: "6 Tdo 2/2021 - I." },
    },
    caseNumber: "6 Tdo 1/2021, 6 Tdo 2/2021 - II.",
    unread: null,
  },
  {
    differs: "in the part an identifier states with another docket",
    stored: {
      caseNumber: "6 Tdo 1/2021",
      identifiers: [
        {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          value: "6 Tdo 2/2021 - I.",
        },
      ],
    },
    caseNumber: "6 Tdo 1/2021, 6 Tdo 2/2021 - II.",
    unread: null,
  },
  {
    differs: "in its only docket",
    stored: { caseNumber: "6 Tdo 1/2021" },
    caseNumber: "6 Tdo 2/2021",
    unread: null,
  },
] as const;

test.each(COURT_CORRECTIONS)(
  "a court correction is refused where the record differs $differs",
  ({ stored: stated, caseNumber, unread }) => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const stored = { ...ruling(stated.caseNumber), ...stated };
      const incoming = {
        ...ruling(caseNumber),
        court: "Vrchní soud v Praze",
      };
      const mode = "own-court";
      expect(keepsRulingIdentity(stored, incoming, { mode })).toBe(false);
      // A stated contradiction is no unread evidence.
      expect(warn.mock.calls.map(([, fields]) => fields?.["kind"])).toEqual(
        unread === null ? [] : [unread],
      );
    } finally {
      warn.mockRestore();
    }
  },
);
