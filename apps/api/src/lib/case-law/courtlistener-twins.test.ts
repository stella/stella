import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type {
  ParagraphNote,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";

import {
  compareTwinCandidates as compareWith,
  detectCourtListenerTwins as detectWith,
  TWIN_DETECTOR_VERSION,
  TWIN_THRESHOLDS,
  twinBodyOfAst,
  twinBodyText,
  twinCandidatesOf,
  type TwinClusterInput,
  type TwinDetection,
  twinShingles,
  type TwinShinglesOf,
  type TwinTextFingerprint,
  twinTextFingerprint,
} from "@/api/lib/case-law/courtlistener-twins";
import {
  shingleHashes,
  SIGNATURE_LENGTH,
} from "@/api/lib/uploads/near-duplicates/minhash";

const VOCABULARY = (
  "court appeal judgment district plaintiff defendant contract statute evidence " +
  "jury trial verdict motion dismiss reverse affirm remand error record finding " +
  "question law fact damages injury property title deed lease tenant landlord " +
  "railroad carrier freight shipment tariff rate commission order petition review " +
  "agency board authority hearing notice due process clause amendment section " +
  "provision intent purpose construction meaning words plain ordinary sense rule " +
  "doctrine precedent holding dictum opinion dissent concurrence majority justice " +
  "circuit panel bench counsel argument brief claim defense burden proof standard " +
  "discretion abuse clearly erroneous de novo summary material genuine issue " +
  "party witness testimony exhibit document letter agreement payment debt interest"
).split(" ");

/**
 * Deterministic pseudo-opinion text: the same seed gives the same text. It
 * names the default caption's respondent, as a real opinion names its parties.
 */
const opinion = (seed: number, words: number): string => {
  let state = seed;
  const out: string[] = ["metropolitan"];
  for (let index = 1; index < words; index++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    out.push(VOCABULARY[state % VOCABULARY.length] ?? "court");
  }
  return out.join(" ");
};

/** Another publisher's copy: page labels, an OCR misread, a caption line. */
const republished = (text: string): string =>
  `Opinion of the Court. ${text
    .split(" ")
    .map((word, index) => {
      if (index % 250 === 0) {
        return `*${String(1290 + index)} ${word}`;
      }
      return index % 400 === 0 ? "■" : word;
    })
    .join(" ")}`;

const firstWords = (text: string, words: number): string =>
  text.split(" ").slice(0, words).join(" ");

/**
 * The text and body each test cluster was fingerprinted from, for exact
 * shingles.
 */
const sourceText = new WeakMap<
  TwinClusterInput,
  { readonly text: string; readonly body: string }
>();

/**
 * A test cluster. `text` is its stored text; `body` its running text without
 * caption and front matter, the whole text unless a test sets it.
 */
const cluster = (
  clusterId: string,
  {
    body,
    ...overrides
  }: Partial<Omit<TwinClusterInput, "text">> & {
    text: string | TwinTextFingerprint;
    body?: string;
  },
): TwinClusterInput => {
  const input: TwinClusterInput = {
    caseName: "Doe Manufacturing Company of Tennessee v. Metropolitan Haulage",
    citationKeys: ["130f3d731"],
    clusterId,
    courtFamily: "ca6",
    dateFiled: "1997-11-05",
    docketNumber: "No. 96-5612",
    publisherSource: "R",
    ...overrides,
    text:
      typeof overrides.text === "string"
        ? twinTextFingerprint(overrides.text, body ?? overrides.text)
        : overrides.text,
  };
  if (typeof overrides.text === "string") {
    sourceText.set(input, {
      body: body ?? overrides.text,
      text: overrides.text,
    });
  }
  return input;
};

/** Hand-built fingerprints have no text, so their shingles are unavailable. */
const shinglesOf: TwinShinglesOf = (input) => {
  const source = sourceText.get(input);
  return source === undefined ? null : twinShingles(source.text, source.body);
};

const compareTwinCandidates = (
  left: TwinClusterInput,
  right: TwinClusterInput,
) => compareWith(left, right, shinglesOf);

const detectCourtListenerTwins = (clusters: readonly TwinClusterInput[]) =>
  detectWith(clusters, shinglesOf);

const candidateSetsOf = (...args: Parameters<typeof twinCandidatesOf>) =>
  twinCandidatesOf(...args).sets;

/** `text` with every `every`-th word replaced, which breaks the shingles over it. */
const edited = (text: string, every: number): string =>
  text
    .split(" ")
    .map((word, index) =>
      index % every === every - 1 ? `variant${index}` : word,
    )
    .join(" ");

/**
 * Two hand-built signatures agreeing in `equalSlots` of the slots, so the
 * Jaccard estimate is exactly `equalSlots / SIGNATURE_LENGTH`.
 */
const signaturePair = (
  equalSlots: number,
): [TwinTextFingerprint, TwinTextFingerprint] => {
  const left = Uint32Array.from(
    { length: SIGNATURE_LENGTH },
    (_, slot) => slot,
  );
  const right = left.map((value, slot) =>
    slot < equalSlots ? value : value + 1000,
  );
  return [
    {
      kind: "long",
      shingleCount: 1000,
      signature: left,
      textDigest: "a".repeat(64),
    },
    {
      kind: "long",
      shingleCount: 1000,
      signature: right,
      textDigest: "b".repeat(64),
    },
  ];
};

const LONG = opinion(7, 900);
const OTHER = opinion(11, 900);
/** An order naming its petitioner, as most entries of an order list do. */
const DENIED =
  "Greater Peoria Aviation Company. Petition for writ of certiorari denied.";

describe("compareTwinCandidates", () => {
  test("one opinion under two publishers' captions is a twin", () => {
    const verdict = compareTwinCandidates(
      cluster("748783", { text: LONG }),
      cluster("7056021", {
        caseName: "Doe Mfg. Co. of Tennessee v. Metropolitan Haulage",
        publisherSource: "U",
        text: republished(LONG),
      }),
    );
    expect(verdict.kind).toBe("twin");
    expect(verdict.evidence.containmentExact ?? 0).toBeGreaterThanOrEqual(
      TWIN_THRESHOLDS.containment,
    );
  });

  test("a drifted filing date still matches when the text is the same", () => {
    const verdict = compareTwinCandidates(
      cluster("1", { dateFiled: "1958-11-18", text: LONG }),
      cluster("2", {
        dateFiled: "1958-10-22",
        publisherSource: "U",
        text: republished(LONG),
      }),
    );
    expect(verdict).toMatchObject({
      evidence: { dateGapDays: 27 },
      kind: "twin",
    });
  });

  test("two cases on one page with similar captions are kept apart by their text", () => {
    // Shared citation, date and most caption words, different opinions.
    const verdict = compareTwinCandidates(
      cluster("1", {
        caseName: "Louisville Trust Co. v. Louisville, E. & St. L. R. Co.",
        publisherSource: "U",
        text: LONG,
      }),
      cluster("2", {
        caseName:
          "New York Security & Trust Co. v. Louisville, E. & St. L. R. Co.",
        text: OTHER,
      }),
    );
    expect(verdict).toMatchObject({ kind: "refused", reason: "distinct-text" });
  });

  test("the estimate alone never proves containment", () => {
    // Every slot agrees, yet with no text behind the fingerprints nothing is counted.
    const [left] = signaturePair(SIGNATURE_LENGTH);
    const verdict = compareTwinCandidates(
      cluster("1", { text: left }),
      cluster("2", { publisherSource: "U", text: left }),
    );
    expect(verdict.evidence.containment).toBe(1);
    expect(verdict).toMatchObject({
      evidence: { containmentExact: null },
      kind: "refused",
      reason: "text-unavailable",
    });
  });

  // One word in 60 replaced: about 92% of the shorter copy's shingles survive.
  const BASE = opinion(23, 3000);
  const CLOSE = edited(BASE, 60);

  test("copies just over the threshold are twins on the counted shingles", () => {
    const verdict = compareTwinCandidates(
      cluster("1", { text: BASE }),
      cluster("2", { publisherSource: "U", text: CLOSE }),
    );
    expect(verdict.kind).toBe("twin");
    const exact = verdict.evidence.containmentExact ?? 0;
    expect(exact).toBeGreaterThanOrEqual(TWIN_THRESHOLDS.containment);
    expect(exact).toBeLessThan(TWIN_THRESHOLDS.sameSourceContainment);
  });

  test("one publisher's two clusters need closer text than two publishers' copies", () => {
    expect(
      compareTwinCandidates(
        cluster("1", { text: BASE }),
        cluster("2", { text: CLOSE }),
      ),
    ).toMatchObject({
      evidence: { sameSource: true },
      reason: "distinct-text",
    });
    expect(
      compareTwinCandidates(
        cluster("1", { text: BASE }),
        cluster("2", { text: BASE }),
      ),
    ).toMatchObject({ evidence: { containmentExact: 1 }, kind: "twin" });
  });

  test("copies counted under the threshold are refused", () => {
    // One word in 30: about 84% of the shingles survive.
    const verdict = compareTwinCandidates(
      cluster("1", { text: BASE }),
      cluster("2", { publisherSource: "U", text: edited(BASE, 30) }),
    );
    expect(verdict).toMatchObject({ kind: "refused", reason: "distinct-text" });
    expect(verdict.evidence.containmentExact ?? 1).toBeLessThan(
      TWIN_THRESHOLDS.containment,
    );
  });

  // One word in 45 of 1500: the estimate's lower bound clears the bar, the
  // counted containment does not.
  const NEAR = opinion(251, 1500);
  const NEAR_EDIT = edited(NEAR, 45);

  test("a lower bound over the bar never merges copies counted under it", () => {
    const verdict = compareTwinCandidates(
      cluster("1", { text: NEAR }),
      cluster("2", { publisherSource: "U", text: NEAR_EDIT }),
    );
    expect(verdict.evidence.containmentLowerBound ?? 0).toBeGreaterThanOrEqual(
      TWIN_THRESHOLDS.containment,
    );
    expect(verdict.evidence.containmentExact ?? 1).toBeLessThan(
      TWIN_THRESHOLDS.containment,
    );
    expect(verdict).toMatchObject({ kind: "refused", reason: "distinct-text" });
  });

  test("shingles of another text never stand in for the fingerprinted one", () => {
    const left = cluster("1", { text: NEAR });
    const right = cluster("2", { publisherSource: "U", text: NEAR_EDIT });
    // Each substitute would count as a twin; a changed word or two keeps
    // most fingerprint slots but never the text digest.
    const restored = NEAR_EDIT.split(" ")
      .map((word, index) =>
        index === 44 || index === 89 ? NEAR.split(" ")[index] : word,
      )
      .join(" ");
    for (const substitute of [NEAR, restored]) {
      expect(
        compareTwinCandidates(
          cluster("1", { text: NEAR }),
          cluster("2", { publisherSource: "U", text: substitute }),
        ).kind,
      ).toBe(substitute === NEAR ? "twin" : "refused");
      const verdict = compareWith(left, right, (input) =>
        input === left
          ? twinShingles(NEAR, NEAR)
          : twinShingles(substitute, substitute),
      );
      expect(verdict).toMatchObject({
        kind: "refused",
        reason: "text-mismatch",
      });
    }
  });

  test("a look-alike object never stands in for counted shingles", () => {
    const left = cluster("1", { text: NEAR });
    const right = cluster("2", { publisherSource: "U", text: NEAR });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the forgery a cast lets through is what the runtime brand check must refuse
    const forged = {
      belongsTo: () => true,
      bodyNamesPartyOf: () => true,
      containedIn: () => 1,
      size: 1000,
    } as unknown as NonNullable<ReturnType<typeof twinShingles>>;
    expect(compareWith(left, right, () => forged)).toMatchObject({
      reason: "text-mismatch",
    });
  });

  test("the length rule reads the counted sets, not the fingerprint's counts", () => {
    // An excerpt's text behind the full text's signature and count.
    const excerpt = firstWords(NEAR, 400);
    const full = twinTextFingerprint(NEAR, NEAR);
    const short = twinTextFingerprint(excerpt, excerpt);
    if (full.kind !== "long" || short.kind !== "long") {
      throw new Error("Both texts must be long");
    }
    const left = cluster("1", { text: NEAR });
    const right = cluster("2", {
      publisherSource: "U",
      text: { ...full, textDigest: short.textDigest },
    });
    expect(
      compareWith(left, right, (input) =>
        input === left
          ? twinShingles(NEAR, NEAR)
          : twinShingles(excerpt, excerpt),
      ),
    ).toMatchObject({ reason: "lopsided-length" });
  });

  test("a text naming no party of its caption never proves its case", () => {
    // An order list: every case on the page carries the same text.
    const list = Array.from(
      { length: 14 },
      (_, index) => `531 U.S. ${String(1080 + index)};`,
    ).join(" ");
    const orderList = `${list} Petitions for rehearing denied.`;
    const named = `Metropolitan Haulage, ${orderList}`;
    const long = (text: string) =>
      compareTwinCandidates(
        cluster("1", { text }),
        cluster("2", { publisherSource: "U", text }),
      );
    expect(twinTextFingerprint(orderList, orderList).kind).toBe("long");
    expect(long(orderList)).toMatchObject({
      evidence: { containmentExact: 1 },
      reason: "text-names-no-party",
    });
    expect(long(named).kind).toBe("twin");
    // Copies filed on different days could be two cases' pages: an opinion
    // that names no party proves nothing there either.
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    const drifted = (first: string, second: string) =>
      compareTwinCandidates(
        cluster("1", { text: first }),
        cluster("2", {
          dateFiled: "1997-12-01",
          publisherSource: "U",
          text: second,
        }),
      );
    expect(drifted(unnamed, unnamed)).toMatchObject({
      reason: "text-names-no-party",
    });
    expect(
      drifted(`Metropolitan ${unnamed}`, `Metropolitan ${unnamed}`).kind,
    ).toBe("twin");
    // Both texts are checked: a named copy cannot vouch for an unnamed one.
    for (const [first, second] of [
      [`Metropolitan ${unnamed}`, unnamed],
      [unnamed, `Metropolitan ${unnamed}`],
    ] as const) {
      expect(drifted(first, second)).toMatchObject({
        reason: "text-names-no-party",
      });
    }
    // Words every caption of a kind shares name no case.
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: "Appeal of Smith", text: DENIED }),
        cluster("2", {
          caseName: "Appeal of Smith",
          publisherSource: "U",
          text: "Appeal denied by the court.",
        }),
      ).kind,
    ).toBe("refused");
    const appeal = (text: string) =>
      compareTwinCandidates(
        cluster("1", { caseName: "Appeal of Smith", text }),
        cluster("2", {
          caseName: "Appeal of Smith",
          publisherSource: "U",
          text,
        }),
      );
    expect(appeal("Appeal dismissed.")).toMatchObject({
      reason: "text-names-no-party",
    });
    // A generic party ("State") names no case.
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: "State v. Doe", text: `State ${unnamed}` }),
        cluster("2", {
          caseName: "State v. Doe",
          dateFiled: "1997-12-01",
          publisherSource: "U",
          text: `State ${unnamed}`,
        }),
      ),
    ).toMatchObject({ reason: "text-names-no-party" });
    const short = (text: string) =>
      compareTwinCandidates(
        cluster("1", { caseName: "Steenburgh v. House", text }),
        cluster("2", {
          caseName: "Steenburgh v. House",
          publisherSource: "U",
          text,
        }),
      );
    expect(short("Agree to dismiss appeal. No opinion.")).toMatchObject({
      reason: "text-names-no-party",
    });
    expect(short("Steenburgh v. House. Appeal dismissed.").kind).toBe("twin");
  });

  // A pair where only party evidence can merge: one copy prints no docket.
  const partyPair = (
    caseName: string,
    left: { text: string; body: string },
    right: { text: string; body: string } = left,
  ) => {
    const verdict = compareTwinCandidates(
      cluster("1", { ...left, caseName }),
      cluster("2", {
        ...right,
        caseName,
        docketNumber: null,
        publisherSource: "U",
      }),
    );
    return verdict.kind === "twin" ? "twin" : verdict.reason;
  };
  // Long and prose-rich enough to be an opinion, short enough for properties.
  const UNNAMED = opinion(5, 240).replace("metropolitan ", "");

  test("a copy's own caption and front matter never name its party", () => {
    for (const caseName of [
      "Kovar v. Lindqvist",
      "State of Texas v. Smith",
      "Commonwealth of Pennsylvania v. Williams",
      "City of Chicago v. Brown",
    ]) {
      // The caption printed above the opinion is stored text, not body.
      const printed = {
        body: UNNAMED,
        text: `${caseName}. Argued March 3. ${UNNAMED}`,
      };
      expect(partyPair(caseName, printed)).toBe("no-party-no-docket");
    }
    // The opinion naming its private party is the evidence.
    const named = (word: string) => ({
      body: `${word} ${UNNAMED}`,
      text: `${word} ${UNNAMED}`,
    });
    expect(partyPair("Kovar v. Lindqvist", named("Lindqvist"))).toBe("twin");
    expect(partyPair("State of Texas v. Smith", named("Smith"))).toBe("twin");
    // Each copy's body must name the other's party: a named copy cannot
    // vouch for one whose body names nobody.
    for (const [left, right] of [
      [named("Lindqvist"), { body: UNNAMED, text: `Lindqvist ${UNNAMED}` }],
      [{ body: UNNAMED, text: `Lindqvist ${UNNAMED}` }, named("Lindqvist")],
    ] as const) {
      expect(partyPair("Kovar v. Lindqvist", left, right)).toBe(
        "no-party-no-docket",
      );
    }
  });

  test("a sovereign, an office, an agency or an unnamed party names no case", () => {
    // The one word of each caption the body prints: shared by many cases.
    for (const [caseName, word] of [
      ["State of Texas v. Smith", "Texas"],
      ["Commonwealth of Pennsylvania v. Williams", "Pennsylvania"],
      ["City of Chicago v. Brown", "Chicago"],
      ["State v. John Doe", "John"],
      ["United States v. One 1985 Mercedes", "One"],
      ["United States v. One 1985 Mercedes", "Mercedes"],
      ["In re Grand Jury Proceedings", "Jury"],
      ["Smith v. Warden", "Warden"],
      ["Williams & another v. Commonwealth", "another"],
      ["NLRB v. Local 3, Intl. Bhd. of Elec. Workers", "Electrical"],
      ["NLRB v. Local 3, Intl. Bhd. of Elec. Workers", "NLRB"],
      ["National Labor Relations Board v. Local Union", "Labor"],
      ["Smith v. Commissioner of Internal Revenue", "Revenue"],
      ["Texas v. Smith", "Texas"],
      ["Jones v. Brown, Warden", "Brown"],
    ] as const) {
      const body = `${word} ${UNNAMED}`;
      expect(partyPair(caseName, { body, text: body })).toBe(
        "no-party-no-docket",
      );
    }
    // The private party of the same captions is evidence.
    for (const [caseName, word] of [
      ["Smith v. Warden", "Smith"],
      ["Williams & another v. Commonwealth", "Williams"],
      ["Smith v. Commissioner of Internal Revenue", "Smith"],
      ["In re Kovar", "Kovar"],
      ["Jones v. Brown, Warden", "Jones"],
    ] as const) {
      const body = `${word} ${UNNAMED}`;
      expect(partyPair(caseName, { body, text: body })).toBe("twin");
    }
  });

  test("a plain-text opinion's untagged caption, docket, court and counsel lines are not its body", () => {
    const prose = `${UNNAMED.split(" ").slice(0, 60).join(" ")}.`;
    // Made-up names in the layout of a plain-text appellate opinion.
    const head = [
      "118 F.3d 938",
      "Ernesto KOVAR, Plaintiff-Appellee,\nv.\nJohn LINDQVIST, individually and as a Town of Zokavu Police Officer, Daniel Quorel, individually and as a Town of Zokavu Police Officer, Town of Zokavu, and Police Chief William Minib, Defendants-Appellants.",
      "No. 848, Docket 96-2392.",
      "United States Court of Appeals, Second Circuit.",
      "Argued Jan. 22, 1997.\nDecided July 8, 1997.",
      "John Nicholas Tashrel, New York City (Donald J. Kavu, Tashrel & Tashrel, New York City, on the brief), for Plaintiff-Appellee.",
      "Before: KAREL and ZOVU, Circuit Judges.",
      "KAREL, Circuit Judge:",
      "1",
    ];
    expect(twinBodyText([...head, prose, "Affirmed."])).toBe(
      `${prose}\n\nAffirmed.`,
    );
    // Without running prose there is no body: an order names no party.
    expect(twinBodyText(head)).toBe("");
    expect(
      twinBodyText(["Kovar v. Lindqvist.", "Petition for review denied."]),
    ).toBe("");
    // Two copies printing the caption above an opinion that names nobody.
    const caseName = "Kovar v. Lindqvist";
    const paragraphs = [...head, prose, UNNAMED];
    const text = paragraphs.join("\n\n");
    expect(partyPair(caseName, { body: twinBodyText(paragraphs), text })).toBe(
      "no-party-no-docket",
    );
    // The opinion naming its party in its own sentences is evidence.
    const naming = [...head, `Lindqvist appeals. ${prose}`, UNNAMED];
    expect(
      partyPair(caseName, {
        body: twinBodyText(naming),
        text: naming.join("\n\n"),
      }),
    ).toBe("twin");
  });

  test("a planned AST's body leaves out its tagged caption, front matter, apparatus and notes", () => {
    const prose = `${UNNAMED.split(" ").slice(0, 60).join(" ")}.`;
    let id = 0;
    const paragraph = (
      plainText: string,
      extra: { role?: ParagraphRole; note?: ParagraphNote } = {},
    ) => {
      id += 1;
      return {
        anchorId: `p${String(id)}`,
        id: `p${String(id)}`,
        inlines: [{ text: plainText, type: "text" as const }],
        plainText,
        type: "paragraph" as const,
        ...extra,
      };
    };
    const syllabus = `Lindqvist ${prose}`;
    const blocks = [
      paragraph("KOVAR v. LINDQVIST", { role: "parties" }),
      paragraph("No. 96-5612.", { role: "case-number" }),
      paragraph("Argued March 3, 1997.", { role: "front-matter" }),
      paragraph(syllabus, { role: "syllabus" }),
      paragraph(syllabus, { role: "headnotes" }),
      paragraph(`For Lindqvist: ${prose}`, { role: "counsel" }),
      paragraph("Before KAREL and ZOVU.", { role: "panel" }),
      paragraph(prose),
      paragraph(`Lindqvist ${prose}`, {
        note: { label: "1", type: "footnote" },
      }),
      paragraph(UNNAMED, { role: "holding" }),
    ];
    expect(twinBodyOfAst({ blocks })).toBe(`${prose}\n\n${UNNAMED}`);
    expect(twinBodyOfAst(null)).toBe("");
  });

  // A made-up name: syllables no list or test vocabulary holds.
  const madeUpName = fc
    .array(
      fc.constantFrom("zo", "ka", "vu", "rel", "min", "tash", "quo", "ib"),
      {
        minLength: 3,
        maxLength: 4,
      },
    )
    .map((parts) => {
      const word = parts.join("");
      return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
    });
  // A caption side every case of a sovereign, office, agency or unnamed
  // party carries, around a made-up place or office holder.
  const genericSideAround = (place: fc.Arbitrary<string>) =>
    fc
      .tuple(
        fc.constantFrom(
          "City of #",
          "# County",
          "County of #",
          "State of #",
          "Commonwealth of #",
          "People of the State of #",
          "Town of #",
          "# Township",
          "Village of #",
          "Borough of #",
          "# Parish",
          "Board of Education of #",
          "# Housing Authority",
          "Warden, # State Prison",
          "#, Warden",
          "#, Sheriff of # County",
          "#, Secretary of State",
          "#, Director, Department of Corrections",
          "# County Department of Social Services",
          "One 1985 # Automobile",
          "$10,000 in United States Currency",
          "Local 3, Brotherhood of # Workers",
        ),
        place,
      )
      .map(([template, name]) => template.replaceAll("#", () => name));
  const genericSide = fc.oneof(
    genericSideAround(madeUpName),
    fc.constantFrom(
      "United States",
      "United States of America",
      "Commissioner of Internal Revenue",
      "Secretary of Health and Human Services",
      "Director, Office of Workers' Compensation Programs",
      "National Labor Relations Board",
      "NLRB",
      "EEOC",
      "Securities and Exchange Commission",
      "John Doe",
      "Jane Roe",
      "John Doe & another",
      "Texas",
      "Pennsylvania",
    ),
  );
  const genericCaption = fc.oneof(
    fc
      .tuple(genericSide, genericSide)
      .map(([first, second]) => `${first} v. ${second}`),
    fc.constantFrom(
      "In re Grand Jury Proceedings",
      "In re Grand Jury Subpoena",
      "In re Search Warrant",
      "In re Application of the United States",
    ),
  );

  test("a caption of sovereigns, offices, agencies and unnamed parties never proves its case", () => {
    assertProperty(
      "a caption of sovereigns, offices, agencies and unnamed parties never proves its case",
      fc.property(genericCaption, (caseName) => {
        // Even a body printing every caption word twice names no case.
        const body = `${caseName}. ${UNNAMED} ${caseName}.`;
        expect(partyPair(caseName, { body, text: body })).toBe(
          "no-party-no-docket",
        );
      }),
      { numRuns: 200 },
    );
  });

  test("a private party beside a generic one is evidence only where the other body names it", () => {
    assertProperty(
      "a private party beside a generic one is evidence only where the other body names it",
      fc.property(
        // "Jackson v. City of Jackson": the two sides may share the name.
        madeUpName.chain((name) =>
          fc.tuple(
            fc.constant(name),
            fc.oneof(genericSide, genericSideAround(fc.constant(name))),
          ),
        ),
        fc.boolean(),
        ([name, generic], first) => {
          const caseName = first
            ? `${name} v. ${generic}`
            : `${generic} v. ${name}`;
          const caption = `${caseName}. ${UNNAMED}`;
          // Named only in the caption line: no evidence.
          expect(partyPair(caseName, { body: UNNAMED, text: caption })).toBe(
            "no-party-no-docket",
          );
          // The generic side's words in the body: no evidence.
          const genericOnly = `${generic} ${UNNAMED}`;
          expect(
            partyPair(caseName, { body: genericOnly, text: genericOnly }),
          ).toBe("no-party-no-docket");
          // The private party named in the body: evidence, unless the name is
          // the generic side's as well.
          const named = `${name} ${UNNAMED}`;
          const isShared = generic.split(/[ ,]+/u).includes(name);
          expect(partyPair(caseName, { body: named, text: named })).toBe(
            isShared ? "no-party-no-docket" : "twin",
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  test("a long opinion filed the same day under one docket number proves its case without naming a party", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    const pair = (
      first: string,
      second: string,
      { dateFiled = "1997-11-05", publisherSource = "U" } = {},
    ) =>
      compareTwinCandidates(
        cluster("1", { text: first }),
        cluster("2", { dateFiled, publisherSource, text: second }),
      );
    // Identical, contained, and one publisher's two clusters of one text.
    expect(pair(unnamed, unnamed)).toMatchObject({
      evidence: { containmentExact: 1, dateGapDays: 0 },
      kind: "twin",
    });
    expect(pair(unnamed, firstWords(unnamed, 800))).toMatchObject({
      evidence: { containmentExact: 1 },
      kind: "twin",
    });
    expect(pair(unnamed, unnamed, { publisherSource: "R" }).kind).toBe("twin");
    // One day apart is already apart.
    expect(pair(unnamed, unnamed, { dateFiled: "1997-11-06" })).toMatchObject({
      evidence: { dateGapDays: 1 },
      reason: "text-names-no-party",
    });
    // Copies counted over the bar but short of identical merge too; copies
    // under it stay refused on their text.
    const unnamedBase = BASE.replace("metropolitan ", "");
    const close = pair(unnamedBase, edited(unnamedBase, 60));
    expect(close.kind).toBe("twin");
    expect(close.evidence.containmentExact ?? 0).toBeGreaterThanOrEqual(
      TWIN_THRESHOLDS.containment,
    );
    expect(close.evidence.containmentExact ?? 1).toBeLessThan(1);
    const under = pair(unnamedBase, edited(unnamedBase, 30));
    expect(under).toMatchObject({ reason: "distinct-text" });
    // Refused on the counted shingles, not before them by the screen.
    expect(under.evidence.containmentExact).not.toBeNull();
    expect(under.evidence.containmentExact ?? 1).toBeLessThan(
      TWIN_THRESHOLDS.containment,
    );
  });

  test("an order list stays an order below the prose-word bound, same day or not", () => {
    expect(TWIN_THRESHOLDS.orderProseWords).toBe(50);
    // An order list: citations and a disposition, 4 distinct prose words.
    const list = `${Array.from(
      { length: 14 },
      (_, index) => `531 U.S. ${String(1080 + index)};`,
    ).join(" ")} Petitions for rehearing denied.`;
    /** Distinct letter-only words: "qxaa", "qxba", ... */
    const fillers = (count: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          `qx${String.fromCodePoint(97 + (index % 26))}${String.fromCodePoint(97 + Math.floor(index / 26))}`,
      ).join(" ");
    const withProse = (words: number) => `${list} ${fillers(words - 4)}`;
    const compare = (first: string, second: string, publisherSource = "U") =>
      compareTwinCandidates(
        cluster("1", { publisherSource: "U", text: first }),
        cluster("2", { publisherSource, text: second }),
      );
    const sameSource = (text: string) => compare(text, text);
    expect(twinTextFingerprint(list, list).kind).toBe("long");
    expect(sameSource(list)).toMatchObject({
      evidence: { containmentExact: 1, sameSource: true },
      reason: "text-names-no-party",
    });
    expect(sameSource(withProse(49))).toMatchObject({
      reason: "text-names-no-party",
    });
    expect(sameSource(withProse(50)).kind).toBe("twin");
    // Each side is measured: an order-sized copy beside a fuller one is an order.
    expect(compare(withProse(50), withProse(49), "R")).toMatchObject({
      evidence: { containmentExact: 1, sameSource: false },
      reason: "text-names-no-party",
    });
    expect(compare(withProse(49), withProse(50), "R")).toMatchObject({
      reason: "text-names-no-party",
    });
    // A disposition repeated down the list counts once.
    expect(
      sameSource(`${list}${" rehearing denied".repeat(60)}`),
    ).toMatchObject({ reason: "text-names-no-party" });
    // A hyphenated or line-broken word is one word, not two.
    expect(sameSource(`${withProse(48)} court martial`).kind).toBe("twin");
    expect(sameSource(`${withProse(48)} court-martial`)).toMatchObject({
      reason: "text-names-no-party",
    });
    expect(sameSource(`${withProse(48)} juris-\ndiction`)).toMatchObject({
      reason: "text-names-no-party",
    });
    // Numbers and one- or two-letter abbreviations are not prose: 120
    // distinct numbers beside them still leave the list order-sized.
    const citations = Array.from(
      { length: 60 },
      (_, index) =>
        `${String(600 + index)} U.S. ${String(1080 + index)} N.Y. 2d`,
    ).join(" ");
    expect(sameSource(`${list} ${citations}`)).toMatchObject({
      reason: "text-names-no-party",
    });
    // A Unicode hyphen or a soft hyphen joins a word as "-" does.
    expect(sameSource(`${withProse(48)} court\u2010martial`)).toMatchObject({
      reason: "text-names-no-party",
    });
    expect(sameSource(`${withProse(48)} juris\u00ADdiction`)).toMatchObject({
      reason: "text-names-no-party",
    });
    // A dash separates two words where a hyphen joins one.
    expect(sameSource(`${withProse(48)} question\u2014whether`).kind).toBe(
      "twin",
    );
  });

  test("one long text under dockets sharing no number is two cases", () => {
    const pair = (left: string | null, right: string | null, text = LONG) =>
      compareTwinCandidates(
        cluster("1", { docketNumber: left, text }),
        cluster("2", {
          docketNumber: right,
          publisherSource: "U",
          text: republished(text),
        }),
      );
    // Companion dockets: the opinion names its party, the dockets differ,
    // also where a year, term, office or division part is shared.
    for (const [left, right] of [
      ["No. 96-5612", "No. 96-5613"],
      ["No. 96 C 5612", "No. 96 C 5613"],
      ["1:96-cv-01234", "1:96-cv-01235"],
      ["No. 45, September Term, 1997", "No. 46, September Term, 1997"],
      // A thousands comma is not a second docket.
      ["No. 18,935", "No. 18,936"],
      // One calendar number, two dockets: the dockets decide.
      ["No. 160, Docket 30630", "No. 160, Docket 30631"],
      // Separate series under one number.
      ["CR 96-123", "CA 96-123"],
      // Separators keep their place.
      ["No. 1-234", "No. 12-34"],
      // Two counters of one number.
      ["16374_1", "16374_2"],
      ["96-5612_1 (GK)", "No. 96-5612_2"],
    ] as const) {
      expect(pair(left, right)).toMatchObject({ reason: "docket-differs" });
    }
    // A consolidated caption holds the other copy's number.
    expect(pair("Nos. 96-5612, 96-5613", "96-5613").kind).toBe("twin");
    expect(pair("Nos. 96-5612 and 96-5613", "No. 96-5612").kind).toBe("twin");
    // Printing differs, the number does not.
    for (const [left, right] of [
      ["Docket No. 96-05612", "96-5612"],
      ["No. 96\u20135612", "96-5612"],
      ["No. 96 5612", "96-5612"],
      ["No. 18,935", "18,935"],
      ["99-2496 (GK)", "No. 99-2496"],
      ["No. 160, Docket 30630", "Docket 30630"],
      ["16374_1", "No. 16374_1"],
      // A short number is not read as a year.
      ["No. 19-67", "Nos. 19-67, 19-1234"],
    ] as const) {
      expect(pair(left, right).kind).toBe("twin");
    }
    // Words, a term or a year are no number; unless both sides carry a
    // number, the dockets do not decide.
    for (const [left, right] of [
      ["No. 96-5612", null],
      [null, "No. 96-5612"],
      ["No. 96-5612", "Docket No."],
      ["September Term, 1997", "September Term, 1997"],
    ] as const) {
      expect(pair(left, right).kind).toBe("twin");
    }
    // Short orders keep their own rule: equal text naming the party, caption and date.
    const order =
      "Metropolitan Haulage. Petition for writ of certiorari denied.";
    expect(
      compareTwinCandidates(
        cluster("1", { docketNumber: null, text: order }),
        cluster("2", {
          docketNumber: "No. 96-5613",
          publisherSource: "U",
          text: order,
        }),
      ).kind,
    ).toBe("twin");
  });

  // A docket number as [series, prefix, main]; a printing of it adds a label,
  // a separator, leading zeros, the series' case, the judge's initials and a
  // term or date.
  // Mains from 1600 to 2099 are drawn as often as the rest: they look like
  // years and are live docket numbers.
  const docketNumber = fc.tuple(
    fc.constantFrom("", "CR", "CV", "Civ", "A", "Misc"),
    fc.option(fc.integer({ min: 1, max: 99 }), { nil: null }),
    fc.oneof(
      fc.integer({ min: 1, max: 99_999 }),
      fc.integer({ min: 1600, max: 2099 }),
    ),
  );
  // The one term of a docket, printed before the number, after it, on both
  // sides ("1997, No. 45, Oct. 1997") or not at all.
  const YEAR = 1997;
  const printing = fc.record({
    lead: fc.constantFrom(
      "",
      `${YEAR}, `,
      `Oct. T., ${YEAR}, `,
      `A.D. ${YEAR}, `,
      `O.T. ${YEAR}, `,
      `October Term, ${YEAR}, `,
    ),
    label: fc.constantFrom("", "No. ", "Nos. ", "Docket No. ", "Case No. "),
    separator: fc.constantFrom("-", "\u2013", "\u2014", "\u2212", " "),
    zeros: fc.integer({ min: 0, max: 2 }),
    lower: fc.boolean(),
    initials: fc.constantFrom("", " (GK)", " (JMF)"),
    date: fc.constantFrom(
      "",
      `, October Term, ${YEAR}`,
      `, Oct. ${YEAR}`,
      `, Oct. Session ${YEAR}`,
      `, ${YEAR}`,
      `, October Term, ${YEAR}-98`,
    ),
  });
  type Printing = typeof printing extends fc.Arbitrary<infer T> ? T : never;
  // A bare trailing year is a date only after a single "No."; after a bare
  // number or "Nos." it may be a second number.
  const SINGLE_NUMBER_LABELS = new Set(["No. ", "Docket No. ", "Case No. "]);
  const printable = ({ label, date }: Printing) =>
    date !== ", 1997" || SINGLE_NUMBER_LABELS.has(label);
  const print = (
    [series, prefix, main]: readonly [string, number | null, number],
    { lead, label, separator, zeros, lower, initials, date }: Printing,
  ) => {
    const number = `${"0".repeat(zeros)}${main}`;
    const seriesLead =
      series === "" ? "" : `${lower ? series.toLowerCase() : series} `;
    const body = prefix === null ? number : `${prefix}${separator}${number}`;
    return `${lead}${label}${seriesLead}${body}${initials}${date}`;
  };
  /** A main number equal to the printed year would be the year itself. */
  const notTheYear = (number: readonly [string, number | null, number]) =>
    number[2] !== YEAR;
  /** "No. 96 1997" is number 96 and its year; only "96-1997" is one number. */
  const isOneNumber = (
    [, prefix, main]: readonly [string, number | null, number],
    { separator, zeros }: Printing,
  ) =>
    prefix === null ||
    separator !== " " ||
    zeros > 0 ||
    main < 1700 ||
    main > 2099;
  /**
   * Without a label, "1839" and "1997, 1839" may be a year, which tells no two
   * dockets apart.
   */
  const mayBeYear = (
    [series, prefix, main]: readonly [string, number | null, number],
    { lead, label, date }: Printing,
  ) =>
    prefix === null &&
    label === "" &&
    main >= 1700 &&
    main <= 2099 &&
    (lead === `${YEAR}, ` || `${series}${lead}${date}` === "");
  const dockets = (left: string, right: string) =>
    compareTwinCandidates(
      cluster("1", { docketNumber: left, text: LONG }),
      cluster("2", {
        docketNumber: right,
        publisherSource: "U",
        text: republished(LONG),
      }),
    );

  test("two printings of one docket number are one docket", () => {
    assertProperty(
      "two printings of one docket number are one docket",
      fc.property(docketNumber, printing, printing, (number, left, right) => {
        fc.pre(printable(left) && printable(right) && notTheYear(number));
        fc.pre(isOneNumber(number, left) && isOneNumber(number, right));
        expect(dockets(print(number, left), print(number, right)).kind).toBe(
          "twin",
        );
      }),
      { numRuns: 100 },
    );
  });

  test("two different docket numbers are two dockets, however printed", () => {
    assertProperty(
      "two different docket numbers are two dockets, however printed",
      fc.property(
        docketNumber,
        docketNumber,
        printing,
        printing,
        (one, other, left, right) => {
          // Other digits, or one number in two series ("CR 5", "Misc. 5"); a
          // number printed with and without its series may be one docket.
          const seriesOf = ([series]: typeof one) =>
            series.toLowerCase().replace("civ", "cv");
          fc.pre(
            one.slice(1).join("|") !== other.slice(1).join("|") ||
              (one[0] !== "" &&
                other[0] !== "" &&
                seriesOf(one) !== seriesOf(other)),
          );
          // "Nos. 45-46" may name two dockets, 45 and 46.
          fc.pre(left.label !== "Nos. " && right.label !== "Nos. ");
          fc.pre(printable(left) && printable(right));
          fc.pre(notTheYear(one) && notTheYear(other));
          fc.pre(isOneNumber(one, left) && isOneNumber(other, right));
          // Both sides print the same year before, after or around the
          // number: the shape of one court's term.
          const sameDate = { ...right, lead: left.lead, date: left.date };
          fc.pre(printable(sameDate));
          fc.pre(!mayBeYear(one, left) && !mayBeYear(other, sameDate));
          expect(
            dockets(print(one, left), print(other, sameDate)),
          ).toMatchObject({
            reason: "docket-differs",
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  test("forms that may be one docket make a candidate and never evidence", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    for (const [left, right] of [
      ["Civ. A. No. 95-123", "95-123"],
      ["1:96-cv-01234", "96-cv-1234"],
      ["Misc. No. 12", "12"],
      ["Nos. 45-46", "No. 45"],
      ["Nos. 76-1214 to 76-1221", "76-1218"],
      ["Nos. 1214-16", "1215"],
      ["30630_1", "No. 160, Docket 30630"],
      ["16374_1", "No. 16374"],
      ["No. 160, Docket 30630", "160"],
      ["2003-5120", "03-5120"],
      ["97-3150WA", "97-3150"],
      ["Crim. No. 943", "943"],
      ["No. 18,935", "18935"],
      ["529CD16", "529 CD 2016"],
      ["Consol. 91-11-00825", "Consolidated Court No. 91-11-00825"],
      ["Civil No. 11-cv-388-JL", "CV-11-388-JL"],
      [
        "Bankruptcy No. 07 C 396; Adversary No. 03 A 03888",
        "Bankruptcy No. 07 C 396. Adversary No. 03 A 03888",
      ],
    ] as const) {
      const pair = (text: string) =>
        [
          cluster("1", { docketNumber: left, text }),
          cluster("2", { docketNumber: right, publisherSource: "U", text }),
        ] as const;
      const both = pair(unnamed);
      expect([left, right, candidateSetsOf(both).length > 0]).toEqual([
        left,
        right,
        true,
      ]);
      const verdict = compareTwinCandidates(...both);
      // The two bankruptcy captions print the same numbers, so they are
      // evidence; the rest differ as printed.
      expect([left, verdict.kind === "twin" ? "twin" : verdict.reason]).toEqual(
        [left, left.startsWith("Bankr") ? "twin" : "no-party-no-docket"],
      );
      // A party named in both texts still proves the case.
      expect(compareTwinCandidates(...pair(LONG)).kind).toBe("twin");
    }
    for (const [left, right] of [
      ["1:96-cv-01234", "2:96-cv-01234"],
      ["CR 96-123", "CA 96-123"],
      ["Misc. No. 12", "Orig. No. 12"],
      ["No. 160, Docket 30630", "No. 160, Docket 30655"],
      ["Nos. 76-1214 to 76-1221", "76-1222"],
      ["1997-45", "1998-45"],
      ["529 CD 2016", "529 CD 2015"],
      ["96-2016", "96-16"],
      // 1785 is the number here, not the year that closes one.
      ["2017AP85", "2017AP1785"],
    ] as const) {
      expect(dockets(left, right)).toMatchObject({ reason: "docket-differs" });
    }
  });

  // Texts naming no party: only equal docket numbers make the pair a twin.
  const byDocketAlone = (left: string, right: string) => {
    const text = opinion(5, 900).replace("metropolitan ", "");
    const verdict = compareTwinCandidates(
      cluster("1", { docketNumber: left, text }),
      cluster("2", { docketNumber: right, publisherSource: "U", text }),
    );
    return verdict.kind === "twin" ? "twin" : verdict.reason;
  };

  test("a series mark after a comma and a thousands comma are part of the number", () => {
    for (const [left, right, outcome] of [
      ["No. 12, Civil", "No. 12, Criminal", "docket-differs"],
      ["No. 96-123, CR", "No. 96-123, CA", "docket-differs"],
      ["12, MAL", "12, EAL", "docket-differs"],
      ["Congressional, 5072", "Indian Depredations, 5072", "docket-differs"],
      ["No. 9, Orig.", "No. 9", "no-party-no-docket"],
      ["Nos. 8, 9, Orig.", "No. 8", "no-party-no-docket"],
      ["18,935", "18-935", "no-party-no-docket"],
      ["Nos. 12,13", "No. 12-13", "docket-differs"],
      ["No. 9, Orig.", "9, Orig.", "twin"],
      // Two numbers, and words that are no series.
      ["Nos. 12, 13", "No. 12", "twin"],
      ["Nos. 12, 13", "No. 13", "twin"],
      ["Nos. 12, 13", "No. 12-13", "docket-differs"],
      ["No. 45, September Term, 1997", "No. 45", "twin"],
      ["Nos. 12, 13, etc.", "No. 12", "twin"],
    ] as const) {
      expect([left, right, byDocketAlone(left, right)]).toEqual([
        left,
        right,
        outcome,
      ]);
    }
  });

  const expectOutcomes = (
    pairs: readonly (readonly [left: string, right: string, outcome: string])[],
  ) => {
    for (const [left, right, outcome] of pairs) {
      expect([left, right, byDocketAlone(left, right)]).toEqual([
        left,
        right,
        outcome,
      ]);
    }
  };

  test("a series in parentheses reads as printed without them, initials do not", () => {
    expectOutcomes([
      ["No. 96-123 (CR)", "No. 96-123 (CA)", "docket-differs"],
      ["No. 12 (Civil)", "No. 12 (Criminal)", "docket-differs"],
      ["No. 96-123 (C.R.)", "No. 96-123 CR", "twin"],
      ["No. 96-123 (CR)", "No. 96-123", "no-party-no-docket"],
      ["No. 96-123 (GK)", "No. 96-123 (JMF)", "twin"],
      ["No. 96-123 (GK)", "No. 96-123", "twin"],
      ["No. 96-123 (G.K.)", "No. 96-123 (RMU/GK)", "twin"],
      ["07-2430-cv(L), 07-2548-cv(XAP)", "07-2430-cv", "twin"],
      ["96 (Civ.) 123", "96 Civ. 123", "twin"],
    ]);
  });

  test("words in parentheses that are no known series still tell dockets apart", () => {
    expectOutcomes([
      ["No. 96-123 (Civ. A.)", "No. 96-123 (Crim. A.)", "docket-differs"],
      ["No. 96-123 (Civil Action)", "No. 96-123", "no-party-no-docket"],
      ["No. 96-123 (Prob.)", "No. 96-123", "no-party-no-docket"],
      ["No. 96-123 (MDL)", "No. 96-123", "no-party-no-docket"],
      ["No. 12 (Boston)", "No. 12 (Chicago)", "docket-differs"],
      ["No. 96-123 (Civ. A.)", "No. 96-123, Civ. A.", "twin"],
    ]);
  });

  test("a series in parentheses after a list belongs to its last number alone", () => {
    expectOutcomes([
      [
        "Case Nos. (Criminal) 86-264, 86-265",
        "No. 86-265",
        "no-party-no-docket",
      ],
      ["Case No. (Law) 5604", "Case No. (Chancery) 5604", "docket-differs"],
      ["Nos. 12, 13 (Civil)", "No. 12", "no-party-no-docket"],
      ["Nos. 12, 13 (Civil)", "No. 13", "no-party-no-docket"],
      // 12 may share the mark or not; 13 stands beside it.
      ["Nos. 12, 13 (Civil)", "No. 12 (Criminal)", "no-party-no-docket"],
      ["Nos. 12, 13 (Civil)", "No. 12 (Civil)", "no-party-no-docket"],
      ["Nos. 12, 13 (Civil)", "No. 13 (Civil)", "twin"],
      ["Nos. 12, 13 (Civil)", "No. 13 (Criminal)", "docket-differs"],
      ["Nos. 12, 13 (Civil)", "Nos. 12, 13 (Civil)", "twin"],
      ["Nos. 12, 13 (Civil)", "Nos. 12, 13, Civil", "no-party-no-docket"],
    ]);
  });

  test("a word before a list's first digits belongs to its first number alone", () => {
    expectOutcomes([
      ["Nos. WD 42384, 44724", "WD 42384", "twin"],
      ["Nos. WD 42384, 44724", "No. 44724", "no-party-no-docket"],
      ["Nos. WD 42384, 44724", "WD 44724", "no-party-no-docket"],
      ["Civ. A. 88-3202, 90-2762", "Civ. A. No. 88-3202", "twin"],
      ["Civ. A. 88-3202, 90-2762", "No. 90-2762", "no-party-no-docket"],
      ["Civ. A. 88-3202, 90-2762", "Civ. A. No. 90-2762", "no-party-no-docket"],
      ["Civ. A. 88-3202, 90-2762", "Crim. 90-2762", "no-party-no-docket"],
      ["ASBCA No. 61987, 62188", "No. 62188", "no-party-no-docket"],
      ["ASBCA No. 61987, 62188", "ASBCA No. 62188", "no-party-no-docket"],
      ["No. CS03-07134, 03-22072", "CS03-22072", "no-party-no-docket"],
      // An entry with words of its own starts another list.
      ["CR 12, CA 13, 14", "CA 13", "twin"],
      ["CR 12, CA 13, 14", "CA 14", "no-party-no-docket"],
      ["CR 12, CA 13, 14", "CR 14", "no-party-no-docket"],
      // A word of the date leads no number.
      ["No. 12, Oct. 1997, 13", "No. 13", "twin"],
      ["September Term 1997, No. 45", "No. 45", "twin"],
    ]);
  });

  test("a number of a list takes no prefix and no missing part from its neighbour", () => {
    expectOutcomes([
      ["C-415, 416; 079660", "079660", "no-party-no-docket"],
      ["C-415, 416; 079660", "C-079660", "no-party-no-docket"],
      ["C-415, 416; 079660", "C-416", "no-party-no-docket"],
      ["C-415, 416; 079660", "C-415", "twin"],
      ["Dockets 75-7061, 7092", "No. 7092", "no-party-no-docket"],
      ["Dockets 75-7061, 7092", "No. 75-7061", "twin"],
      ["Dockets 7092, 75-7061", "No. 7092", "no-party-no-docket"],
      // A range, a counter and a thousands comma are no second part.
      ["Nos. 5, 7092-95", "No. 5", "twin"],
      ["Nos. 5, 16374_1", "No. 5", "twin"],
      ["Nos. 935, 18,936", "No. 935", "twin"],
      // A range may lack the prefix its neighbour prints.
      ["Dockets 75-7061, 7092-95", "Nos. 7092-95", "no-party-no-docket"],
      ["Nos. 19077-0-II; 19185-7-II", "19077-0-II, 19185-7-II", "twin"],
    ]);
  });

  test("two runs under a plural label are a range or a number, and neither is proof", () => {
    expectOutcomes([
      ["Nos. 45-46", "No. 45-46", "no-party-no-docket"],
      ["Nos. 45-46", "Nos. 45-46", "no-party-no-docket"],
      ["Nos. 45-46", "No. 45", "no-party-no-docket"],
      ["Nos. 45-46", "Nos. 45, 46", "no-party-no-docket"],
      ["Nos. 45-46", "Nos. 45, 46, 47", "no-party-no-docket"],
      ["Nos. 12, 45-46", "No. 46", "no-party-no-docket"],
      ["Dockets 45-46", "Docket 45-46", "no-party-no-docket"],
      // A slash or a space may stand for a comma.
      ["Nos. 45/46", "No. 45-46", "no-party-no-docket"],
      ["Nos. 45 46", "No. 45-46", "no-party-no-docket"],
      ["Nos. 45/52", "Nos. 45, 52", "no-party-no-docket"],
      ["Nos. 45/52", "No. 46", "docket-differs"],
      ["Nos. 75-7061/7062", "Nos. 75-7061, 75-7062", "no-party-no-docket"],
      ["Nos. 1214/16", "No. 1216", "no-party-no-docket"],
      ["No. 45/46", "No. 45-46", "twin"],
      // Its neighbour's shape says nothing of it.
      ["Nos. 11409-11, 27722-11", "No. 11409-11", "no-party-no-docket"],
      ["Nos. 11409-11, 27722-11", "No. 27722-11", "twin"],
      // No reading of one is a reading of the other.
      ["Nos. 45-46", "No. 47", "docket-differs"],
      ["Nos. 45-46", "Nos. 45, 47", "docket-differs"],
      // One number, a range in words, and runs too far apart for a range.
      ["No. 45-46", "45-46", "twin"],
      ["Nos. 45 to 47", "Nos. 45 to 47", "twin"],
      ["Nos. 45 to 47", "No. 46", "no-party-no-docket"],
      ["Nos. 96-1234, 96-1235", "No. 96-1235", "twin"],
      ["Nos. 96-cv-120, 96-cv-121", "No. 96-cv-121", "twin"],
    ]);
  });

  test("a comma lists two numbers unless exactly three digits follow it", () => {
    expectOutcomes([
      ["Nos. 14807,14808", "No. 14808", "twin"],
      ["Nos. 14807,14808", "No. 14809", "docket-differs"],
      ["14807,14808", "No. 14807", "twin"],
      ["97-1306,97-1361", "No. 97-1361", "twin"],
      ["Nos. 13,346,13,382", "Nos. 13,346, 13,382", "no-party-no-docket"],
      ["Nos. 4467 y 4480", "No. 4480", "twin"],
      ["No. Y-125", "Y-125", "twin"],
      // "18,935" is one number, and under a plural label one or two.
      ["No. 70,604", "70,604", "twin"],
      ["No. 70,604", "No. 70604", "no-party-no-docket"],
      ["No. 70,604", "No. 604", "docket-differs"],
      ["Nos. 70,604", "No. 70604", "no-party-no-docket"],
      ["Nos. 70,604", "No. 604", "no-party-no-docket"],
      ["Nos. 140,142 and 143", "No. 142", "no-party-no-docket"],
      ["Nos. 140,142 and 143", "No. 141", "docket-differs"],
    ]);
  });

  test("a comma lists numbers alike with and without a space after it", () => {
    // Three digits after a comma may close a thousands group.
    const listed = fc
      .tuple(
        fc.option(fc.integer({ min: 10, max: 99 }), { nil: null }),
        fc.integer({ min: 1, max: 99_999 }),
      )
      .filter(([prefix, main]) => prefix !== null || String(main).length !== 3)
      .map(([prefix, main]) =>
        prefix === null ? String(main) : `${prefix}-${main}`,
      );
    assertProperty(
      "a comma lists numbers alike with and without a space after it",
      fc.property(
        fc.constantFrom("", "No. ", "Nos. ", "Docket Nos. ", "Civil Nos. "),
        fc.array(listed, { minLength: 2, maxLength: 5 }),
        listed,
        (label, numbers, other) => {
          const [close, spaced] = [",", ", "].map(
            (comma) => `${label}${numbers.join(comma)}`,
          );
          if (close === undefined || spaced === undefined) {
            return panic("Two printings were mapped");
          }
          for (const number of [...numbers, other]) {
            const single = `No. ${number}`;
            expect([close, single, byDocketAlone(close, single)]).toEqual([
              close,
              single,
              byDocketAlone(spaced, single),
            ]);
          }
          return undefined;
        },
      ),
      { numRuns: 200 },
    );
  });

  test("a heading holds until the next label, also over a number with its own lead", () => {
    expectOutcomes([
      ["Civil Nos. 12, A-13", "A-13", "no-party-no-docket"],
      ["Civil Nos. 12, A-13", "No. A-13", "no-party-no-docket"],
      ["Civil Nos. 12, A-13", "Civil No. A-13", "no-party-no-docket"],
      ["Civil Nos. 12, A-13, 14", "No. A-13", "no-party-no-docket"],
      ["Civil Nos. 12, A-13", "Civil No. 12", "twin"],
      ["Civil No. 12, A-13", "A-13", "no-party-no-docket"],
      ["(Civil) Nos. 12, A-13", "A-13", "no-party-no-docket"],
      ["Civil, Nos. 12, A-13", "A-13", "no-party-no-docket"],
      ["Civil Nos., A-12, B-13", "B-13", "no-party-no-docket"],
      // A word after the last number may belong to those before it.
      ["Nos. 12, A-13 (Civil)", "No. 12", "no-party-no-docket"],
      ["Nos. 12, A-13 Civil", "No. 12", "no-party-no-docket"],
      // The next label ends it, and a label alone heads nothing.
      ["Civil Nos. 12, 13, No. A-14", "A-14", "twin"],
      ["Nos. 12, A-13", "A-13", "twin"],
      ["Nos. CR-12, CV-13", "CV-13", "twin"],
    ]);
  });

  test("a term belongs to the numbers of its own label", () => {
    expectOutcomes([
      [
        "No. 33 September Term 2001; Nos. 45, 1997",
        "No. 1997",
        "no-party-no-docket",
      ],
      [
        "No. 33 September Term 2001; Nos. 45, 1997",
        "No. 45, 1997",
        "no-party-no-docket",
      ],
      ["Nos. 45 September Term 2001, 1997", "No. 1997", "no-party-no-docket"],
      [
        "September Term 2001, No. 33, Nos. 45, 1997",
        "No. 1997",
        "no-party-no-docket",
      ],
      // Before or after all the numbers of the label, it is their term.
      ["Nos. 45, 1997, September Term 2001", "No. 1997", "twin"],
      ["September Term 2001, Nos. 45, 1997", "No. 1997", "twin"],
      [
        "No. 33 September Term 2001; Nos. 45, 1997, September Term 2002",
        "No. 1997",
        "twin",
      ],
    ]);
  });

  test("a number beside a year that may be a calendar number proves nothing", () => {
    expectOutcomes([
      ["1997, Docket No. 45", "1998, Docket No. 45", "no-party-no-docket"],
      ["1997, Docket No. 45", "1997, Docket No. 45", "no-party-no-docket"],
      ["1997, Docket No. 45", "No. 45", "no-party-no-docket"],
      ["1997, Docket No. 45", "No. 45, 1997", "no-party-no-docket"],
      ["1997, Docket No. 45", "1997, Docket No. 46", "docket-differs"],
      // A calendar number that is no year leaves the docket its term.
      ["No. 160, Docket 30630", "No. 161, Docket 30630", "twin"],
    ]);
  });

  test("calendar numbers beside a plural docket label do not count", () => {
    expectOutcomes([
      ["Nos. 100, 101, Dockets 23707, 23708", "No. 100", "no-party-no-docket"],
      ["Nos. 100, 101, Dockets 23707, 23708", "No. 101", "no-party-no-docket"],
      ["No. 100, Docket 23707", "No. 100", "no-party-no-docket"],
      ["Dockets 23707, 23708, Nos. 100, 101", "No. 101", "no-party-no-docket"],
      ["Dockets 23707, 23708, Nos. 100, 101", "No. 23708", "twin"],
      [
        "Nos. 100, 101, Dockets 23707, 23708",
        "Nos. 100, 101, Dockets 23707, 23708",
        "twin",
      ],
    ]);
  });

  test("a plural label is a label and no series", () => {
    expectOutcomes([
      ["Nos. 100, 101, Dockets 23707, 23708", "23708", "twin"],
      ["Nos. 100, 101, Dockets 23707, 23708", "Docket 23707", "twin"],
      [
        "Nos. 100, 101, Dockets 23707, 23708",
        "Nos. 100, 101, Dockets 23807, 23808",
        "docket-differs",
      ],
      ["Cases 12 and 13", "No. 13", "twin"],
    ]);
  });

  test("a word before a list's label belongs to every number of it", () => {
    expectOutcomes([
      ["Civil Nos. 12, 13", "No. 12", "no-party-no-docket"],
      ["Civil Nos. 12, 13", "No. 13", "no-party-no-docket"],
      ["Civil Nos. 12 and 13", "No. 13", "no-party-no-docket"],
      ["Civil Nos. 12, 13", "Civil No. 13", "twin"],
      ["Civil Nos. 12, 13", "Criminal No. 13", "docket-differs"],
      // The next label ends the list.
      ["Civil Nos. 12, 13, Criminal No. 14", "Criminal No. 14", "twin"],
      ["Civil Nos. 12, 13, Criminal No. 14", "Civil No. 14", "docket-differs"],
      ["Civil Nos. 12, 13, No. 14", "No. 14", "twin"],
      ["Case Nos. 12, 13", "No. 13", "twin"],
    ]);
  });

  test("a term before a number of its year stays a mark", () => {
    expectOutcomes([
      ["January Term, 1997-123", "July Term, 1997-123", "docket-differs"],
      ["January Term, 1997-123", "January Term, 1997-124", "docket-differs"],
      ["January Term, 1997-123", "January Term, 1997-123", "twin"],
      ["January Term, 1997-45", "July Term, 1997-45", "docket-differs"],
      ["January Term, 1997 CV 123", "July Term, 1997 CV 123", "docket-differs"],
      // A term's two years prove nothing; two runs that may be such years
      // only tell dockets apart.
      ["October Term, 1997-98", "October Term, 1997-98", "no-party-no-docket"],
      ["October Term, 1997-99", "October Term, 1997-99", "no-party-no-docket"],
      ["No. 5, October Term, 1999-00", "No. 5", "twin"],
    ]);
  });

  test("a month after a comma reads as without it, unless it dates a year", () => {
    expectOutcomes([
      ["No. 12, Mar", "No. 12, May", "docket-differs"],
      ["No. 12 Mar", "No. 12 May", "docket-differs"],
      ["No. 12, Mar", "No. 12 Mar", "twin"],
      ["No. 12, Mar", "No. 12", "no-party-no-docket"],
      ["No. 12, Mar, 1997", "No. 12", "twin"],
    ]);
  });

  test("a term after a comma reads as without it, unless it dates a year", () => {
    expectOutcomes([
      ["No. 12, January Term", "No. 12, July Term", "docket-differs"],
      ["No. 12 January Term", "No. 12 July Term", "docket-differs"],
      ["No. 12, January Term", "No. 12 January Term", "twin"],
      ["No. 12, January Term", "No. 12", "no-party-no-docket"],
      ["No. 12, January Term, 1997", "No. 12", "twin"],
      ["Jan. T., 1921, No. 12", "No. 12", "twin"],
      [
        "41, September Term, 1988. No. 95, September Term, 1988",
        "No. 41",
        "twin",
      ],
    ]);
  });

  test("dockets that differ by a series mark or a comma are never one certain number", () => {
    const mark = fc.constantFrom(
      "",
      "January Term",
      "July Term",
      "Mar",
      "May",
      "CR",
      "CA",
      "Civil",
      "Misc.",
      "Orig.",
      "MAL",
      "EAL",
    );
    const separator = fc.constantFrom(", ", "; ", ",");
    const list = fc.array(fc.integer({ min: 1, max: 1599 }), {
      minLength: 1,
      maxLength: 3,
    });
    assertProperty(
      "dockets that differ by a series mark or a comma are never one certain number",
      fc.property(
        list,
        mark,
        mark,
        separator,
        fc.boolean(),
        fc.integer({ min: 1000, max: 999_999 }),
        (numbers, one, other, between, leads, thousands) => {
          const marked = (word: string) => {
            const printed = `Nos. ${numbers.join(", ")}`;
            if (word === "") {
              return printed;
            }
            return leads
              ? `${word}${between}${printed}`
              : `${printed}${between}${word}`;
          };
          expect(byDocketAlone(marked(one), marked(one))).toBe("twin");
          if (one !== other) {
            expect(byDocketAlone(marked(one), marked(other))).not.toBe("twin");
          }
          // Each number of an unmarked list is one of its own.
          for (const number of numbers) {
            expect(byDocketAlone(marked(""), `No. ${number}`)).toBe("twin");
          }
          const high = Math.floor(thousands / 1000);
          const low = String(thousands % 1000).padStart(3, "0");
          expect(
            byDocketAlone(`No. ${high},${low}`, `No. ${high}-${low}`),
          ).not.toBe("twin");
        },
      ),
      { numRuns: 100 },
    );
  });

  test("a mark belongs to the number it stands beside, and to a list only as its heading", () => {
    // Two or four digits after a year may be the term's second year.
    const yearPrefixed = fc
      .tuple(
        fc.integer({ min: 1900, max: 2099 }),
        fc.oneof(
          fc.integer({ min: 100, max: 999 }),
          fc.integer({ min: 10_000, max: 99_999 }),
        ),
      )
      // "Nos. 1900-901" may be the dockets from 1900 to 1901.
      .filter(([year, number]) => number >= 10_000 || number <= year % 1000)
      .map(([year, number]) => `${year}-${number}`);
    const plain = fc.integer({ min: 1, max: 999 }).map(String);
    const numbers = fc.oneof(
      fc.uniqueArray(plain, { minLength: 1, maxLength: 3 }),
      fc.uniqueArray(yearPrefixed, { minLength: 1, maxLength: 3 }),
    );
    const mark = fc.constantFrom(
      "CR",
      "CA",
      "Civil",
      "Criminal",
      "Civ. A.",
      "Crim. A.",
      "Prob.",
      "Civil Action",
      "Boston",
      "New York",
      "January Term",
      "July Term",
    );
    const placed = fc.constantFrom(
      "comma",
      "parentheses",
      "lead",
      "lead-parentheses",
      "before-label",
      "before-one-label",
      "after-label",
      "no-label",
    );
    const isBeforeDigits = (place: string) =>
      ["before-label", "before-one-label", "after-label", "no-label"].includes(
        place,
      );
    type MarkPlace = typeof placed extends fc.Arbitrary<infer T> ? T : never;
    /** Whether the mark is printed for the number at `at` of `size`. */
    const isMarked = (
      place: MarkPlace,
      label: string,
      { at, size }: { at: number; size: number },
    ) => {
      switch (place) {
        case "before-label":
          return true;
        case "lead":
          return label === "Nos. " || at === 0;
        case "comma":
        case "parentheses":
          return at === size - 1;
        case "lead-parentheses":
        case "before-one-label":
        case "after-label":
        case "no-label":
          return at === 0;
        default:
          place satisfies never;
          return panic("Unknown place of a mark");
      }
    };
    assertProperty(
      "a mark belongs to the number it stands beside, and to a list only as its heading",
      fc.property(
        numbers,
        mark,
        mark,
        placed,
        placed,
        fc.constantFrom("", "Nos. "),
        (list, one, other, onePlace, otherPlace, label) => {
          const marked = (
            word: string,
            place: MarkPlace,
            among: readonly string[] = list,
          ) => {
            const printed = `${label}${among.join(", ")}`;
            switch (place) {
              case "comma":
                return `${printed}, ${word}`;
              case "parentheses":
                return `${printed} (${word})`;
              case "lead":
                return `${word}, ${printed}`;
              case "lead-parentheses":
                return `(${word}) ${printed}`;
              case "before-label":
                return `${word} Nos. ${among.join(", ")}`;
              case "before-one-label":
                return `${word} No. ${among.join(", ")}`;
              case "after-label":
                return `Nos. ${word} ${among.join(", ")}`;
              case "no-label":
                return `${word} ${among.join(", ")}`;
              default:
                place satisfies never;
                return panic("Unknown place of a mark");
            }
          };
          // A word before the first digits is read before each number, the
          // others after it: the same word in both places proves nothing. In a
          // list the place also says which numbers carry it.
          if (
            onePlace === otherPlace ||
            (list.length === 1 &&
              isBeforeDigits(onePlace) === isBeforeDigits(otherPlace))
          ) {
            expect(
              byDocketAlone(marked(one, onePlace), marked(one, otherPlace)),
            ).toBe("twin");
          }
          for (const [at, number] of list.entries()) {
            const [whole, alone] = [
              marked(one, onePlace),
              marked(one, onePlace, [number]),
            ];
            // "January Term 1997-123" dates its number, so two such terms differ.
            const isOwnTerm = one.endsWith("Term") && number.includes("-");
            const unmarked = isOwnTerm
              ? ["no-party-no-docket", "docket-differs"]
              : ["no-party-no-docket"];
            const outcomes = isMarked(onePlace, label, {
              at,
              size: list.length,
            })
              ? ["twin"]
              : unmarked;
            expect(
              outcomes.map((outcome) => [whole, alone, outcome]),
            ).toContainEqual([whole, alone, byDocketAlone(whole, alone)]);
          }
          if (one !== other) {
            expect(
              byDocketAlone(marked(one, onePlace), marked(other, otherPlace)),
            ).not.toBe("twin");
          }
          for (const number of list) {
            expect(
              byDocketAlone(marked(one, onePlace), `No. ${number}`),
            ).not.toBe("twin");
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("a mark in parentheses stays with its own number, in any order", () => {
    expectOutcomes([
      [
        "No. 12 (CR), No. 13 (CA)",
        "No. 13 (CR), No. 12 (CA)",
        "docket-differs",
      ],
      ["No. 12 (CR), No. 13 (CA)", "No. 13 (CA), No. 12 (CR)", "twin"],
      ["Nos. 12 (CR), 13 (CA)", "No. 13 (CA), No. 12 (CR)", "twin"],
      ["No. 12 (CR), No. 13 (CA)", "No. 13 (CA)", "twin"],
      ["No. 12 (CR), No. 13 (CA)", "No. 13 (CR)", "docket-differs"],
      // A bare number beside a marked one may share the mark or not.
      ["Nos. 12 (CR), 13", "No. 13", "no-party-no-docket"],
      ["Nos. 12 (CR), 13", "No. 13 (CR)", "no-party-no-docket"],
      // Under a label of its own the mark is that number's alone.
      ["No. 12, No. 13 (CR)", "No. 12", "twin"],
      ["No. 12, No. 13 (CR)", "No. 12 (CR)", "no-party-no-docket"],
      ["No. 12, No. 13 (CR)", "No. 12, No. 13 (CR)", "twin"],
      ["No. 12, No. 13 (CR)", "No. 13 (CR)", "twin"],
      ["Nos. 12 (CR), 13", "Nos. 12 (CR), 13", "twin"],
    ]);
  });

  test("a mark between numbers belongs to neither for certain", () => {
    expectOutcomes([
      ["12, Civil, 13", "13, Civil", "no-party-no-docket"],
      ["12, Civil, 13", "12, Civil", "no-party-no-docket"],
      ["12, Civil, 13", "No. 13", "no-party-no-docket"],
      [
        "Civil, No. 12, Criminal, No. 13",
        "No. 12, Civil, No. 13, Criminal",
        "no-party-no-docket",
      ],
      ["No. 12, No. 13, Civil", "No. 12", "twin"],
      ["No. 12, No. 13, Civil", "No. 13, Civil", "twin"],
      ["No. 45, Boston 1997", "No. 45, Chicago 1997", "docket-differs"],
    ]);
  });

  test("a number after the docket list tells two dockets apart", () => {
    expectOutcomes([
      [
        "Dockets 23707, No. 23708",
        "Dockets 23707, No. 23709",
        "docket-differs",
      ],
      ["Docket 23707, No. 23708", "Docket 23707, No. 23709", "docket-differs"],
      ["Docket 23707, 23708", "Docket 23707, 23709", "docket-differs"],
      ["Dockets 23707, No. 23708", "No. 23708", "no-party-no-docket"],
      ["Dockets 23707, No. 23708", "Docket 23707", "twin"],
    ]);
  });

  test("a lead or a trailing series reaches bare numbers only", () => {
    expectOutcomes([
      ["CR 12, 13-CA", "CR 13-CA", "no-party-no-docket"],
      ["CR 12, 13-CA", "13-CA", "no-party-no-docket"],
      ["CR 12-CA, 13", "CR 13", "no-party-no-docket"],
      ["12-CA, 13", "No. 13", "no-party-no-docket"],
      ["12, 13-CA", "No. 12", "no-party-no-docket"],
      ["12-CA, 13-CR", "13-CR", "twin"],
      ["CR 12, 13-CA", "CR 12, 13-CA", "no-party-no-docket"],
      ["Nos. 5, 12 to 15", "No. 5", "twin"],
    ]);
  });

  test("a list whose words may belong to several numbers is no evidence, not even of itself", () => {
    const series = fc.constantFrom("CR", "CA", "Misc", "Civil");
    const number = fc.integer({ min: 1, max: 999 });
    assertProperty(
      "a list whose words may belong to several numbers is no evidence, not even of itself",
      fc.property(
        series,
        fc.constantFrom("", "No. ", "Nos. "),
        fc.array(fc.tuple(number, fc.option(series, { nil: null })), {
          maxLength: 2,
        }),
        fc.tuple(number, series),
        fc.nat(),
        (lead, label, others, marked, draw) => {
          // At least two numbers, one of them with a word of its own.
          const rest = others.length === 0 ? [[7, null] as const] : others;
          const docket = rest
            .toSpliced(draw % (rest.length + 1), 0, marked)
            .map(([digits, word]) =>
              word === null ? String(digits) : `${digits}-${word}`,
            )
            .join(", ");
          const printed = `${lead} ${label}${docket}`;
          expect([printed, byDocketAlone(printed, printed)]).toEqual([
            printed,
            "no-party-no-docket",
          ]);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("a term reads the same with and without its comma", () => {
    expectOutcomes([
      ["January Term 1997-123", "January Term, 1997-123", "twin"],
      ["January Term 1997-123", "July Term, 1997-123", "docket-differs"],
      ["January Term No. 12", "No. 12, January Term", "twin"],
    ]);
  });

  test("two digits after a term's year may be its last year", () => {
    expectOutcomes([
      ["January Term, 1999-01", "January Term, 1999-01", "no-party-no-docket"],
      ["January Term 1999-01", "January Term 1999-01", "no-party-no-docket"],
      ["January Term, 1997-45", "January Term, 1997-45", "no-party-no-docket"],
      ["January Term, 1999-01", "January Term, 1999-02", "no-party-no-docket"],
      // The first year is the term's in either reading.
      ["January Term, 1999-01", "July Term, 1999-01", "docket-differs"],
      ["January Term, 1999-001", "January Term, 1999-001", "twin"],
    ]);
  });

  test("one number in two terms is two dockets: Maryland numbers its cases anew every term", () => {
    const pairs = [
      ["No. 45, September Term, 1997", "No. 45, September Term, 1998"],
      ["No. 45 September Term, 1997", "No. 45 September Term, 1998"],
      ["No. 45, Sept. Term 1997", "No. 45, September Term, 1998"],
      ["September Term, 1997, No. 45", "No. 45, September Term, 1998"],
      [
        "Misc. Docket AG, No. 85, September Term, 2006",
        "Misc. Docket AG, No. 85, September Term, 2007",
      ],
      // The month alone, and a date that names no term.
      ["No. 45, January Term, 1997", "No. 45, July Term, 1997"],
      ["No. 5, Oct. 1997", "No. 5, Nov. 1997"],
      ["No. 45, 1997", "No. 45, 1998"],
      ["No. 45, October Term, 1997-98", "No. 45, October Term, 1998-99"],
      // Each number keeps its own term.
      [
        "No. 1, September Term, 1997, No. 2, September Term, 1998",
        "No. 1, September Term, 1998, No. 2, September Term, 1997",
      ],
      [
        "September Term, 1997, No. 1, September Term, 1998, No. 2",
        "September Term, 1998, No. 1, September Term, 1997, No. 2",
      ],
      // A term beside no number.
      ["October Term, 1997", "October Term, 1998"],
      ["October Term, 1997", "No. 45, October Term, 1998"],
    ] as const;
    expectOutcomes(
      pairs.map(([left, right]) => [left, right, "docket-differs"]),
    );
    // A party named in both texts does not outweigh it.
    for (const [left, right] of pairs) {
      expect([left, right, dockets(left, right)]).toMatchObject([
        left,
        right,
        { reason: "docket-differs" },
      ]);
    }
  });

  test("a term is one wherever it stands, and never part of the number", () => {
    expectOutcomes([
      ["1997, No. 45", "No. 45, 1998", "docket-differs"],
      ["1997 No. 45", "No. 45, 1998", "docket-differs"],
      ["1997, No. 45", "1998, No. 45", "docket-differs"],
      ["No. 45 (2016)", "No. 45, 2017", "docket-differs"],
      [
        "No. 45 September Term 1997",
        "No. 45 September Term 1998",
        "docket-differs",
      ],
      ["No. 45 September Term 1997", "No. 45, September Term, 1997", "twin"],
      ["No. 45 Sept. Term of 1997", "September Term, 1997, No. 45", "twin"],
      ["1997 September Term, No. 45", "No. 45, September Term, 1997", "twin"],
      ["No. 45 (September Term 1997)", "No. 45, September Term, 1997", "twin"],
      ["No. 45 (2016)", "No. 45, 2016", "twin"],
      ["No. 45 (2016)", "No. 45", "twin"],
      ["1997 No. 45", "No. 45", "twin"],
      ["No. 45 Oct. 1997, No. 46 Oct. 1997", "No. 46, Oct. 1997", "twin"],
      // One term between two labels may be either's.
      ["41, September Term, 1988. No. 95", "No. 41", "no-party-no-docket"],
      [
        "41, September Term, 1988. No. 95",
        "No. 41, September Term, 1989",
        "no-party-no-docket",
      ],
      // Two terms for one number: which one dates it is not said.
      ["1997, No. 45, 1998", "No. 45, 1998", "no-party-no-docket"],
      ["1997, No. 45, 1998", "1997, No. 45, 1998", "no-party-no-docket"],
      // Without a label the year is a date or a number, so the term is open.
      ["45, 1997", "No. 45, 1998", "no-party-no-docket"],
      ["45, 1997", "No. 45, 1997", "no-party-no-docket"],
      ["45, 1997", "45 1997", "no-party-no-docket"],
      // A plain year after the number is its term, with a comma or without.
      ["No. 45 1997", "No. 45, 1997", "twin"],
      ["No. 45,1997", "No. 45, 1997", "twin"],
      ["No. 45 1997", "No. 45, 1998", "docket-differs"],
      ["No. 45 1997", "No. 45", "twin"],
      ["No. 45 1997", "1997, No. 45", "twin"],
      ["No. 45 1997 No. 46 1998", "No. 46, 1998", "twin"],
      // After a series it is the number, and before one its prefix.
      ["529 CD 2016", "529 CD 2017", "docket-differs"],
      ["2008AP1845", "2008AP2045", "docket-differs"],
      ["No. 1997-45", "No. 45, 1997", "docket-differs"],
      // In a list it may be one more number or the term of those before it.
      ["Nos. 45, 46, 1997", "Nos. 45, 46 1997", "no-party-no-docket"],
      ["Nos. 45, 46, 1997", "No. 46, 1998", "no-party-no-docket"],
      ["Nos. 45, 46, 1997", "No. 1997", "no-party-no-docket"],
      ["Nos. 45, 1997, 46", "No. 1997", "no-party-no-docket"],
      ["Nos. 1839, 1997", "No. 1997", "no-party-no-docket"],
      ["Nos. 45, 1997", "Nos. 45, 1997", "no-party-no-docket"],
      ["Nos. 45, 1997", "Nos. 45, 1998", "no-party-no-docket"],
      ["Nos. 45, 1997", "Nos. 46, 1997", "docket-differs"],
      ["No. 45, CR 1997", "No. 45", "no-party-no-docket"],
      // A run of the 1700s is the last number of a labelled list, not a second
      // term; without a label it may still be either.
      ["Nos. 12, 15, 1741", "No. 1741", "twin"],
      ["Nos. 12, 15, 1741", "No. 12, September Term, 2003", "twin"],
      [
        "Nos. 12, 15, 1741",
        "12, 15, 1741 September Term, 2003",
        "no-party-no-docket",
      ],
    ]);
  });

  test("a term reads the same in any position", () => {
    const MONTHS = ["January", "Mar.", "Sept.", "October"] as const;
    const places = fc.constantFrom(
      "leading",
      "leading-inline",
      "trailing",
      "inline",
      "parentheses",
      "year-first",
    );
    type Place = typeof places extends fc.Arbitrary<infer T> ? T : never;
    type Term = { readonly month: string | null; readonly year: number };
    const printAt = (
      numbers: readonly number[],
      { month, year }: Term,
      place: Place,
    ) => {
      const list = `${numbers.length > 1 ? "Nos." : "No."} ${numbers.join(", ")}`;
      // Without a month the term is the year alone.
      const term = month === null ? `${year}` : `${month} Term ${year}`;
      switch (place) {
        case "leading":
          return `${term}, ${list}`;
        case "leading-inline":
          return `${term} ${list}`;
        case "trailing":
          return `${list}, ${term}`;
        case "inline":
          return `${list} ${term}`;
        case "parentheses":
          return `${list} (${term})`;
        case "year-first":
          return month === null
            ? `${term}, ${list}`
            : `${year} ${month} Term, ${list}`;
        default:
          place satisfies never;
          return panic("Unknown place of a term");
      }
    };
    /** A year alone after a list may be one more number of it. */
    const isOpen = (
      numbers: readonly number[],
      month: string | null,
      place: Place,
    ) =>
      numbers.length > 1 &&
      month === null &&
      (place === "trailing" || place === "inline");
    const year = fc.integer({ min: 1800, max: 2099 });
    assertProperty(
      "a term reads the same in any position",
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 1599 }), {
          minLength: 1,
          maxLength: 3,
        }),
        fc.option(fc.constantFrom(...MONTHS), { nil: null }),
        fc.uniqueArray(year, { minLength: 2, maxLength: 2 }),
        places,
        places,
        (numbers, month, [one = 0, other = 0], onePlace, otherPlace) => {
          const left = printAt(numbers, { month, year: one }, onePlace);
          const same = printAt(numbers, { month, year: one }, otherPlace);
          const changed = printAt(numbers, { month, year: other }, otherPlace);
          const saysNothing =
            isOpen(numbers, month, onePlace) ||
            isOpen(numbers, month, otherPlace);
          expect([left, same, byDocketAlone(left, same)]).toEqual([
            left,
            same,
            saysNothing ? "no-party-no-docket" : "twin",
          ]);
          expect([left, changed, byDocketAlone(left, changed)]).toEqual([
            left,
            changed,
            saysNothing ? "no-party-no-docket" : "docket-differs",
          ]);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("a term printed in other words, or by one copy only, tells nothing apart", () => {
    expectOutcomes([
      ["No. 45, Sept. Term, 1997", "No. 45, September Term 1997", "twin"],
      ["No. 45, September Term, 1997", "No. 45, 1997", "twin"],
      ["No. 45, October Term, 1997-98", "No. 45, October Term, 1997", "twin"],
      ["No. 45, September Term, 1997", "No. 45", "twin"],
      ["October Term, 1997", "No. 45", "no-party-no-docket"],
      [
        "No. 1, September Term, 1997, No. 2, September Term, 1998",
        "No. 2, September Term, 1998",
        "twin",
      ],
    ]);
  });

  test("dockets whose terms disagree are never one", () => {
    const MONTHS = [
      ["January", "Jan."],
      ["March", "Mar."],
      ["September", "Sept."],
      ["October", "Oct."],
    ] as const;
    const term = fc.record({
      month: fc.nat({ max: MONTHS.length - 1 }),
      year: fc.integer({ min: 1800, max: 2099 }),
    });
    const style = fc.record({
      isLeading: fc.boolean(),
      isShort: fc.boolean(),
      sitting: fc.constantFrom(" Term, ", " Term ", " Session, "),
    });
    type Term = typeof term extends fc.Arbitrary<infer T> ? T : never;
    type Style = typeof style extends fc.Arbitrary<infer T> ? T : never;
    type Numbered = { readonly number: number; readonly term: Term };
    const printNumbered = (
      numbers: readonly Numbered[],
      { isLeading, isShort, sitting }: Style,
    ) =>
      numbers
        .map(({ number, term: { month, year } }) => {
          const name = MONTHS[month]?.[isShort ? 1 : 0] ?? "";
          const dated = `${name}${sitting}${year}`;
          return isLeading
            ? `${dated}, No. ${number}`
            : `No. ${number}, ${dated}`;
        })
        .join(", ");
    assertProperty(
      "dockets whose terms disagree are never one",
      fc.property(
        fc.uniqueArray(
          fc.record({ number: fc.integer({ min: 1, max: 999 }), term }),
          { minLength: 1, maxLength: 3, selector: ({ number }) => number },
        ),
        fc.nat(),
        term,
        style,
        style,
        (numbers, draw, other, one, two) => {
          const docket = printNumbered(numbers, one);
          const sameDocket = printNumbered(numbers, two);
          expect([
            docket,
            sameDocket,
            byDocketAlone(docket, sameDocket),
          ]).toEqual([docket, sameDocket, "twin"]);
          const at = draw % numbers.length;
          const { month, year } = numbers[at]?.term ?? other;
          fc.pre(month !== other.month || year !== other.year);
          const changed = numbers.map((each, nth) =>
            nth === at ? { ...each, term: other } : each,
          );
          const otherDocket = printNumbered(changed, two);
          expect([
            docket,
            otherDocket,
            byDocketAlone(docket, otherDocket),
          ]).toEqual([docket, otherDocket, "docket-differs"]);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("a label word in parentheses is a mark", () => {
    expectOutcomes([
      ["No. 12 (Appeal)", "No. 12 (Case)", "docket-differs"],
      ["No. 12 (Appeal)", "No. 12", "no-party-no-docket"],
      ["No. 12 (Appeal)", "No. 12 (Appeal)", "twin"],
      // A word printed twice beside its one number says nothing more.
      ["No. 12 (Misc), Misc", "No. 12, Misc", "twin"],
      // One more word on one copy is no contradiction, and no proof either.
      ["No. 12 (Misc), Civil", "No. 12, Civil", "no-party-no-docket"],
      ["96 (Appeal) 123", "96-123", "no-party-no-docket"],
    ]);
  });

  test("a docket with one fact changed is never proven the same docket", () => {
    // A docket as lists of numbers: what each list and number prints.
    // "Appeal" is a label where it stands alone and a mark in parentheses.
    const LABEL = "Appeal";
    const series = fc.constantFrom("CR", "CA", "Misc", "Civil");
    const maybeSeries = fc.option(series, { nil: null });
    const maybeEnclosed = fc.option(fc.oneof(series, fc.constant(LABEL)), {
      nil: null,
    });
    const number = fc.integer({ min: 1, max: 999 }).map(String);
    const entry = fc.record({
      inParentheses: maybeEnclosed,
      number,
      trailing: maybeSeries,
    });
    const list = fc.record({
      entries: fc.array(entry, { minLength: 1, maxLength: 3 }),
      label: fc.constantFrom("No. ", "Nos. ", "Docket ", "Dockets "),
      lead: maybeSeries,
      leadAfterLabel: fc.boolean(),
      mark: maybeSeries,
    });
    const docket = fc.record({
      isLabelled: fc.boolean(),
      lists: fc.array(list, { minLength: 1, maxLength: 3 }),
    });
    type Docket = typeof docket extends fc.Arbitrary<infer T> ? T : never;
    const printed = ({ isLabelled, lists }: Docket) =>
      lists
        .flatMap(({ entries, label, lead, leadAfterLabel, mark }, at) => {
          const word = lead === null ? "" : `${lead} `;
          const shownLabel = isLabelled || at > 0 ? label : "";
          const opening = leadAfterLabel
            ? `${shownLabel}${word}`
            : `${word}${shownLabel}`;
          return [
            ...entries.map(
              ({ inParentheses, number: digits, trailing }, nth) =>
                (nth === 0 ? opening : "") +
                digits +
                (trailing === null ? "" : `-${trailing}`) +
                (inParentheses === null ? "" : ` (${inParentheses})`),
            ),
            ...(mark === null ? [] : [mark]),
          ];
        })
        .join(", ");
    /** What a list of one number says, however often it prints a word. */
    const factsOf = ({ entries, lead, mark }: Docket["lists"][number]) =>
      [
        ...new Set([
          lead,
          mark,
          ...entries.flatMap(({ inParentheses, number: digits, trailing }) => [
            inParentheses,
            digits,
            trailing,
          ]),
        ]),
      ]
        .filter((each) => each !== null)
        .toSorted()
        .join(" ");
    /** Calendar numbers before the first docket label are no evidence. */
    const isCalendar = ({ isLabelled, lists }: Docket, at: number) => {
      const isDocket = ({ label }: Docket["lists"][number], nth: number) =>
        label.startsWith("Docket") && (isLabelled || nth > 0);
      const first = lists.findIndex(isDocket);
      return first !== -1 && at < first;
    };
    assertProperty(
      "a docket with one fact changed is never proven the same docket",
      fc.property(
        docket,
        fc.nat(),
        fc.nat(),
        fc.constantFrom("number", "trailing", "parentheses", "lead", "mark"),
        fc.record({ beside: maybeSeries, enclosed: maybeEnclosed }),
        (original, listDraw, entryDraw, fact, { beside, enclosed }) => {
          const at = listDraw % original.lists.length;
          const changed = structuredClone(original);
          const before = original.lists[at];
          const target = changed.lists[at];
          if (before === undefined || target === undefined) {
            return panic("The drawn list is missing");
          }
          const chosen = target.entries[entryDraw % target.entries.length];
          if (chosen === undefined) {
            return panic("The drawn entry is missing");
          }
          switch (fact) {
            case "number":
              // No drawn number has five digits.
              chosen.number = `98${chosen.number.padStart(3, "0")}`;
              break;
            case "trailing":
              chosen.trailing = beside;
              break;
            case "parentheses":
              chosen.inParentheses = enclosed;
              break;
            case "lead":
              target.lead = beside;
              break;
            case "mark":
              target.mark = beside;
              break;
            default:
              fact satisfies never;
              return panic("Unknown fact of a docket");
          }
          const [left, right] = [printed(original), printed(changed)];
          fc.pre(left !== right && !isCalendar(original, at));
          // A word printed twice beside its one number is no changed fact.
          fc.pre(
            target.entries.length > 1 || factsOf(before) !== factsOf(target),
          );
          // One number printed twice may keep its other printing.
          const digits = original.lists.flatMap(({ entries }) =>
            entries.map((each) => each.number),
          );
          fc.pre(new Set(digits).size === digits.length);
          expect([left, right, byDocketAlone(left, right)]).not.toEqual([
            left,
            right,
            "twin",
          ]);
          return undefined;
        },
      ),
      { numRuns: 500 },
    );
  });

  test("numbers labelled one by one prove the same docket in any order", () => {
    const series = fc.constantFrom("CR", "CA", "Misc", "Civil", "Appeal");
    const entries = fc.uniqueArray(
      fc.tuple(fc.integer({ min: 1, max: 999 }), series),
      { minLength: 2, maxLength: 4, selector: ([number]) => number },
    );
    const printLabelled = (
      numbers: readonly (readonly [number, string])[],
      place: "lead" | "parentheses",
    ) =>
      numbers
        .map(([number, word]) =>
          place === "lead"
            ? `${word} No. ${number}`
            : `No. ${number} (${word})`,
        )
        .join(", ");
    assertProperty(
      "numbers labelled one by one prove the same docket in any order",
      fc.property(
        entries.chain((numbers) =>
          fc.tuple(
            fc.constant(numbers),
            fc.shuffledSubarray(numbers, { minLength: numbers.length }),
          ),
        ),
        fc.constantFrom("lead", "parentheses"),
        ([numbers, shuffled], place) => {
          // "Appeal No. 12" is a label, "(Appeal)" a mark.
          fc.pre(
            place === "parentheses" ||
              numbers.every(([, word]) => word !== "Appeal"),
          );
          const docket = printLabelled(numbers, place);
          expect(byDocketAlone(docket, printLabelled(shuffled, place))).toBe(
            "twin",
          );
          // The same numbers and series, paired another way.
          const paired = numbers.map(
            ([number], at) => [number, numbers.at(at - 1)?.[1] ?? ""] as const,
          );
          if (paired.some(([, word], at) => word !== numbers[at]?.[1])) {
            expect(
              byDocketAlone(docket, printLabelled(paired, place)),
            ).not.toBe("twin");
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("a term without a number is no docket", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    for (const term of [
      "Jan. T., 1921",
      "A.D. 1997",
      "O.T. 1997",
      "October Term, 1997-98",
      "October Term 1997-98",
      "September Term, 1997",
    ]) {
      const pair = [
        cluster("1", { docketNumber: term, text: unnamed }),
        cluster("2", {
          docketNumber: term,
          publisherSource: "U",
          text: unnamed,
        }),
      ] as const;
      expect([term, compareTwinCandidates(...pair)]).toMatchObject([
        term,
        { kind: "refused", reason: "no-party-no-docket" },
      ]);
    }
  });

  test("captions alike but for the private party are two cases", () => {
    const caption = (name: string) =>
      `In re Disciplinary Proceedings Against ${name}`;
    const pair = (left: string, right: string, text: string, days = "05") =>
      compareTwinCandidates(
        cluster("1", { caseName: left, text }),
        cluster("2", {
          caseName: right,
          dateFiled: `1997-11-${days}`,
          docketNumber: null,
          publisherSource: "U",
          text,
        }),
      );
    const text = `disciplinary proceedings against Smith and Jones ${LONG}`;
    for (const days of ["05", "28"]) {
      expect(
        pair(caption("Smith"), caption("Jones"), text, days),
      ).toMatchObject({ kind: "refused", reason: "party-differs" });
      expect(pair(caption("Smith"), caption("Smith"), text, days).kind).toBe(
        "twin",
      );
    }
    // Surnames that are common words prove no case, and still tell two apart.
    expect(
      pair(caption("Price"), caption("Long"), `price and long ${LONG}`),
    ).toMatchObject({ kind: "refused", reason: "party-differs" });
    // One caption naming fewer of the same parties is no conflict, nor is a
    // party abbreviated in a two-sided caption.
    for (const [left, right] of [
      [caption("Smith"), caption("Smith and Harlan")],
      ["Smith v. Jones Faculty Association", "Smith v. Jones Faculty Ass'n"],
    ] as const) {
      expect(pair(left, right, text).kind).toBe("twin");
    }
    // A common word names no case, in its long form and its abbreviation.
    for (const word of [
      "Against",
      "Case",
      "Disciplinary",
      "Duces",
      "Education",
      "Federal",
      "First",
      "General",
      "Nat",
      "National",
      "Price",
      "Sealed Case",
    ]) {
      expect([
        word,
        pair(`In re ${word}`, `In re ${word}`, `${word} ${LONG}`),
      ]).toMatchObject([
        word,
        { kind: "refused", reason: "no-party-no-docket" },
      ]);
    }
  });

  test("a pair whose dockets do not differ always shares a candidate set", () => {
    const printed = fc.option(fc.tuple(docketNumber, printing), { nil: null });
    assertProperty(
      "a pair whose dockets do not differ always shares a candidate set",
      fc.property(printed, printed, fc.boolean(), (left, right, oneNumber) => {
        fc.pre(left === null || printable(left[1]));
        fc.pre(right === null || printable(right[1]));
        // Half the pairs print one number twice, which random draws rarely do.
        const rightNumber =
          oneNumber && left !== null && right !== null ? left[0] : right?.[0];
        const pair = [
          cluster("1", {
            docketNumber: left === null ? null : print(...left),
            text: LONG,
          }),
          cluster("2", {
            docketNumber:
              right === null || rightNumber === undefined
                ? null
                : print(rightNumber, right[1]),
            publisherSource: "U",
            text: republished(LONG),
          }),
        ] as const;
        const verdict = compareTwinCandidates(...pair);
        // Only a refusal for differing dockets may leave a pair out. A pair
        // printing two numbers shares two sets.
        expect(
          candidateSetsOf(pair).length > 0 ||
            (verdict.kind === "refused" && verdict.reason === "docket-differs"),
        ).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  test("a wide range shares a candidate set with every docket it may hold", () => {
    const docket = fc
      .record({
        from: fc.integer({ min: 10_000, max: 10_200 }),
        ranges: fc.constantFrom(1, 1, 2, 25),
        shape: fc.constantFrom("number", "range", "range-in-words", "list"),
        width: fc.integer({ min: 1, max: 400 }),
      })
      .map(({ from, ranges, shape, width }) => {
        const to = from + width;
        switch (shape) {
          case "number":
            return `No. ${from}`;
          case "range":
            return `Nos. ${Array.from({ length: ranges }, (_, at) => `${from + 1000 * at}-${to + 1000 * at}`).join(", ")}`;
          case "range-in-words":
            return `Nos. ${from} to ${to}`;
          case "list":
            return `Nos. ${from}, ${to}`;
          default:
            shape satisfies never;
            return panic("Unknown shape of a docket");
        }
      });
    assertProperty(
      "a wide range shares a candidate set with every docket it may hold",
      fc.property(docket, docket, (left, right) => {
        const pair = [
          cluster("1", { docketNumber: left, text: LONG }),
          cluster("2", {
            docketNumber: right,
            publisherSource: "U",
            text: republished(LONG),
          }),
        ] as const;
        const verdict = compareTwinCandidates(...pair);
        const isDiffering =
          verdict.kind === "refused" && verdict.reason === "docket-differs";
        expect([left, right, candidateSetsOf(pair).length > 0]).toEqual([
          left,
          right,
          !isDiffering,
        ]);
      }),
      { numRuns: 300 },
    );
  });

  test("a four-digit docket number is a number, and a year only beside a term", () => {
    for (const [left, right] of [
      ["No. 1839", "No. 1840"],
      ["Misc. No. 1997", "Misc. No. 1998"],
      ["Nos. 1839, 1840", "Nos. 1841, 1842"],
      ["No. 2099", "No. 1600"],
    ] as const) {
      expect(dockets(left, right)).toMatchObject({ reason: "docket-differs" });
    }
    for (const [left, right] of [
      ["No. 1839", "1839"],
      ["Nos. 1839, 1840", "No. 1840"],
      ["Misc. No. 1997", "Misc. No. 01997"],
      ["No. 45, Jan. Session 1839", "No. 45"],
    ] as const) {
      expect(dockets(left, right).kind).toBe("twin");
    }
    // A term alone is no number on either side.
    expect(dockets("October Term, 1997", "October Term, 1997").kind).toBe(
      "twin",
    );
    // The second docket of a term is still a number.
    expect(
      dockets("No. 1839, October Term 1997", "No. 1840, October Term 1997"),
    ).toMatchObject({ reason: "docket-differs" });
    // A year is read from its own entry's context, not from a term word
    // elsewhere in the string, and a shared year is no shared number.
    for (const [left, right] of [
      ["1839, September Term, 1997", "1840, September Term, 1997"],
      ["No. 45, 1997", "No. 46, 1997"],
      ["No. 45; 1997", "No. 46; 1997"],
      ["No. 45, Spring 1997", "No. 46, Spring 1997"],
      ["No. 5, Oct. 1997", "No. 6, Oct. 1997"],
    ] as const) {
      expect(dockets(left, right)).toMatchObject({ reason: "docket-differs" });
    }
    expect(dockets("Nos. 1839, 1840, January Term 1850", "No. 1840").kind).toBe(
      "twin",
    );
  });

  test("a run that may be a year or a number never proves one docket", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    const sameDay = (left: string, right: string) =>
      compareTwinCandidates(
        cluster("1", { docketNumber: left, text: unnamed }),
        cluster("2", {
          docketNumber: right,
          publisherSource: "U",
          text: unnamed,
        }),
      );
    for (const [left, right, reason] of [
      ["No. 45, 1997", "No. 46, 1997", "docket-differs"],
      ["MAR 1839", "MAR 1839", "no-party-no-docket"],
      // Such runs keep nothing apart either: one copy may print its number
      // where the other prints its year.
      ["1839, 1997", "1840, 1997", "no-party-no-docket"],
      ["1839, 1997", "1839, 1998", "no-party-no-docket"],
      ["1839, 1997", "No. 1839", "no-party-no-docket"],
      ["MAR 1839", "MAR 1840", "no-party-no-docket"],
      // A bare four-digit docket may be a year standing in for a number.
      ["1999", "1999", "no-party-no-docket"],
      ["1999", "2000", "no-party-no-docket"],
      ["1999", "No. 1999", "no-party-no-docket"],
      ["1999", "No. 45", "no-party-no-docket"],
    ] as const) {
      const verdict = sameDay(left, right);
      expect(verdict.kind === "twin" ? "twin" : verdict.reason).toBe(reason);
    }
    expect(sameDay("No. 1839", "No. 1839").kind).toBe("twin");
  });

  test("a label with two readings proves nothing, and a docket differs only where every reading does", () => {
    /** One way to read a docket: its numbers, each with its year, and its years. */
    type Reading = {
      readonly numbers: readonly {
        readonly name: string;
        readonly year: number | null;
      }[];
      readonly years: readonly number[];
    };
    type Docket = {
      readonly text: string;
      readonly readings: readonly Reading[];
      /** What its labels with one reading say; null where each has several. */
      readonly sure: Reading | null;
    };
    const readingOf = (
      names: readonly (number | string)[],
      dated: number | null = null,
    ): Reading => ({
      numbers: names.map((name) => ({ name: String(name), year: dated })),
      years: dated === null ? [] : [dated],
    });
    const joined = (one: Reading, other: Reading): Reading => ({
      numbers: [...one.numbers, ...other.numbers],
      years: [...one.years, ...other.years],
    });
    const number = fc.integer({ min: 10, max: 13 });
    const year = fc.integer({ min: 1997, max: 1999 });
    const docket = fc
      .record({
        first: number,
        second: number,
        shape: fc.constantFrom(
          "one",
          "dated",
          "compound",
          "list",
          "list-year",
          "long-list-year",
          "range",
          "lone-year",
          "year-before-docket",
          "two-labels",
        ),
        term: year,
        otherTerm: year,
      })
      .map(({ first, otherTerm, second, shape, term }): Docket => {
        const last = first + second;
        const sureDocket = (sure: Reading, text: string): Docket => ({
          readings: [sure],
          sure,
          text,
        });
        switch (shape) {
          case "one":
            return sureDocket(readingOf([first]), `No. ${first}`);
          case "dated":
            return sureDocket(
              readingOf([first], term),
              `No. ${first}, ${term}`,
            );
          case "compound":
            return sureDocket(
              readingOf([`${first}-${last}`]),
              `No. ${first}-${last}`,
            );
          case "list":
            return sureDocket(
              readingOf([first, last]),
              `Nos. ${first}, ${last}`,
            );
          case "list-year":
            return {
              readings: [readingOf([first], term), readingOf([first, term])],
              sure: null,
              text: `Nos. ${first}, ${term}`,
            };
          case "long-list-year":
            return {
              readings: [
                readingOf([first, last], term),
                joined(readingOf([first]), readingOf([last], term)),
                readingOf([first, last, term]),
              ],
              sure: null,
              text: `Nos. ${first}, ${last}, ${term}`,
            };
          case "range":
            return {
              readings: [
                readingOf([`${first}-${last}`]),
                readingOf(
                  Array.from({ length: second + 1 }, (_, at) => first + at),
                ),
              ],
              sure: null,
              text: `Nos. ${first}-${last}`,
            };
          case "lone-year":
            return {
              readings: [readingOf([term]), { numbers: [], years: [term] }],
              sure: null,
              text: String(term),
            };
          case "year-before-docket":
            return {
              readings: [readingOf([first], term), readingOf([first])],
              sure: null,
              text: `${term}, Docket No. ${first}`,
            };
          case "two-labels": {
            const own = readingOf([last], otherTerm);
            return {
              readings: [
                joined(own, readingOf([first], term)),
                joined(own, readingOf([first, term])),
              ],
              sure: own,
              text: `No. ${last} September Term ${otherTerm}; Nos. ${first}, ${term}`,
            };
          }
          default:
            shape satisfies never;
            return panic("Unknown shape of a docket");
        }
      });
    const isWithin = (part: Reading, whole: Reading) =>
      part.numbers.every((one) =>
        whole.numbers.some(
          (other) =>
            one.name === other.name &&
            (one.year === null ||
              other.year === null ||
              one.year === other.year),
        ),
      );
    const mayBeOne = (one: Reading, other: Reading) =>
      (one.years.length === 0 ||
        other.years.length === 0 ||
        one.years.some((each) => other.years.includes(each))) &&
      (isWithin(one, other) || isWithin(other, one));
    assertProperty(
      "a label with two readings proves nothing, and a docket differs only where every reading does",
      fc.property(docket, docket, (left, right) => {
        const outcome = byDocketAlone(left.text, right.text);
        const mayAgree = left.readings.some((one) =>
          right.readings.some((other) => mayBeOne(one, other)),
        );
        const printed = [left.text, right.text];
        if (mayAgree) {
          expect([...printed, outcome]).not.toEqual([
            ...printed,
            "docket-differs",
          ]);
        }
        const isProvable =
          mayAgree &&
          left.sure !== null &&
          right.sure !== null &&
          mayBeOne(left.sure, right.sure);
        if (!isProvable) {
          expect([...printed, outcome]).not.toEqual([...printed, "twin"]);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("a year printed before the number is shared by its term and proves no docket", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    const sameDay = (left: string, right: string, text = unnamed) => {
      const verdict = compareTwinCandidates(
        cluster("1", { docketNumber: left, text }),
        cluster("2", { docketNumber: right, publisherSource: "U", text }),
      );
      return verdict.kind === "twin" ? "twin" : verdict.reason;
    };
    for (const [left, right] of [
      ["1997, No. 45", "1997, No. 46"],
      ["Jan. T., 1921, No. 123", "Jan. T., 1921, No. 124"],
      ["A.D. 1997, No. 45", "A.D. 1997, No. 46"],
      ["O.T. 1997, No. 45", "O.T. 1997, No. 46"],
      ["No. 45, October Term, 1997-98", "No. 46, October Term, 1997-98"],
      ["1997, No. 45, Oct. 1997", "1997, No. 46, Oct. 1997"],
    ] as const) {
      // Without a party named, and with one named alike: two dockets.
      expect(sameDay(left, right)).toBe("docket-differs");
      expect(sameDay(left, right, `Metropolitan ${unnamed}`)).toBe(
        "docket-differs",
      );
    }
    // One docket printed with its year before, after or not at all.
    for (const [left, right] of [
      ["1997, No. 45", "No. 45, 1997"],
      ["1997, No. 45", "No. 45"],
      ["Jan. T., 1921, No. 123", "No. 123"],
      ["No. 45, October Term, 1997-98", "No. 45"],
    ] as const) {
      expect(sameDay(left, right)).toBe("twin");
    }
  });

  test("a copy without a docket number never bridges two numbered dockets", () => {
    const citation = { citationKeys: ["10 Pa. 1"] };
    const detection = detectCourtListenerTwins([
      cluster("1", {
        ...citation,
        docketNumber: null,
        publisherSource: "U",
        text: LONG,
      }),
      cluster("2", {
        ...citation,
        docketNumber: "No. 1839",
        publisherSource: "C",
        text: republished(LONG),
      }),
      cluster("3", {
        ...citation,
        docketNumber: "No. 1840",
        publisherSource: "R",
        text: LONG,
      }),
    ]);
    expect(detection.groups).toEqual([]);
    // 2 and 3 are no candidate pair; as members of one group they are
    // compared, and their dockets refuse the group.
    expect(detection.refusedPairs).toEqual([]);
    expect(plain(detection)).toMatchObject({
      refusedGroups: [
        { clusterIds: ["1", "2", "3"], reason: "not-every-pair-matches" },
      ],
    });
  });

  test("one short order entered under two dockets is two cases' orders", () => {
    const order =
      "Metropolitan Haulage. Petition for writ of certiorari denied.";
    const pair = (left: string | null, right: string | null) =>
      compareTwinCandidates(
        cluster("1", { docketNumber: left, text: order }),
        cluster("2", {
          docketNumber: right,
          publisherSource: "U",
          text: order,
        }),
      );
    expect(pair("No. 96-5612", "No. 96-5613")).toMatchObject({
      reason: "docket-differs",
    });
    expect(pair("No. 1839", "No. 1840")).toMatchObject({
      reason: "docket-differs",
    });
    expect(pair("No. 96-5612", "96-5612").kind).toBe("twin");
    // The order names its party, which is the evidence where a number is missing.
    expect(pair(null, "No. 96-5613").kind).toBe("twin");
  });

  test("contained same-day text without a party named needs a docket both copies share", () => {
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    const pair = (
      left: string | null,
      right: string | null,
      text = unnamed,
      publisherSource = "U",
    ) =>
      compareTwinCandidates(
        cluster("1", { docketNumber: left, text }),
        cluster("2", { docketNumber: right, publisherSource, text }),
      );
    for (const [left, right] of [
      [null, "No. 96-5612"],
      ["No. 96-5612", null],
      [null, null],
      ["Docket No.", "No. 96-5612"],
      ["September Term, 1997", "September Term, 1997"],
    ] as const) {
      expect(pair(left, right)).toMatchObject({
        evidence: { containmentExact: 1, dateGapDays: 0 },
        reason: "no-party-no-docket",
      });
      // One publisher's two clusters too.
      expect(pair(left, right, unnamed, "R")).toMatchObject({
        reason: "no-party-no-docket",
      });
      // A party named in both texts is the evidence a missing number is not.
      expect(pair(left, right, `Metropolitan ${unnamed}`).kind).toBe("twin");
    }
    expect(pair("No. 96-5612", "96-5612").kind).toBe("twin");
    expect(pair("No. 96-5612", "No. 96-5613")).toMatchObject({
      reason: "docket-differs",
    });
  });

  test("the twin texts own their shingle size and long-text bound", () => {
    expect(TWIN_THRESHOLDS.shingleWords).toBe(5);
    expect(TWIN_THRESHOLDS.longTextMinWords).toBe(50);
    const words = (count: number) => opinion(3, count);
    expect(twinTextFingerprint(words(49), "").kind).toBe("short");
    const long = twinTextFingerprint(words(50), "");
    expect(long).toMatchObject({ kind: "long" });
    // 50 words hold 46 five-word shingles; repeated shingles count once.
    expect(twinShingles(words(50), "")?.size).toBe(
      new Set(
        Array.from({ length: 46 }, (_, start) =>
          firstWords(words(50).split(" ").slice(start).join(" "), 5),
        ),
      ).size,
    );
    expect(twinShingles(words(49), "")).toBeNull();
  });

  // A text, and a cut and edited copy of it: [seed, length, every, cut].
  const copyPair = fc.tuple(
    fc.integer({ min: 1, max: 10_000 }),
    fc.integer({ min: 400, max: 1500 }),
    fc.integer({ min: 25, max: 400 }),
    fc.integer({ min: 0, max: 300 }),
  );
  const compareCopy = ([seed, length, every, cut]: [
    number,
    number,
    number,
    number,
  ]) => {
    const left = opinion(seed, length);
    const right = edited(firstWords(left, length - cut), every);
    const verdict = compareTwinCandidates(
      cluster("1", { text: left }),
      cluster("2", { publisherSource: "U", text: right }),
    );
    return { left, right, verdict };
  };

  test("generated copy pairs mostly reach the shingle count", () => {
    // Guards the property below against a domain that the screen refuses outright.
    const reached = fc
      .sample(copyPair, { numRuns: 60, seed: 20_261_209 })
      .filter(
        (pair) => compareCopy(pair).verdict.evidence.containmentExact !== null,
      );
    expect(reached.length).toBeGreaterThanOrEqual(15);
  });

  test("the counted containment is the share of the smaller copy's shingles in the larger", () => {
    const words = (text: string) =>
      Array.from(
        foldSearchMatchText(text).matchAll(/[\p{L}\p{N}]+/gu),
        ([word]) => word,
      );
    const shingleSet = (text: string) => {
      const list = words(text);
      return new Set(
        Array.from({ length: Math.max(0, list.length - 4) }, (_, index) =>
          list.slice(index, index + 5).join(" "),
        ),
      );
    };
    assertProperty(
      "the counted containment is the share of the smaller copy's shingles in the larger",
      fc.property(copyPair, (pair) => {
        const { left, right, verdict } = compareCopy(pair);
        if (verdict.evidence.containmentExact === null) {
          return;
        }
        const [small, large] = [shingleSet(left), shingleSet(right)].toSorted(
          (a, b) => a.size - b.size,
        );
        const shared = [...(small ?? [])].filter((shingle) =>
          large?.has(shingle),
        ).length;
        expect(verdict.evidence.containmentExact).toBeCloseTo(
          shared / (small?.size ?? 1),
          9,
        );
        expect(verdict.kind === "twin").toBe(
          shared / (small?.size ?? 1) >= TWIN_THRESHOLDS.containment,
        );
      }),
      { numRuns: 60 },
    );
  });

  test("two shingles that share a hash are never counted as shared text", () => {
    // "<lead> amadrarg" and "<lead> ascpondq" share one 32-bit shingle hash.
    const lead = "qaaaaer qaaaaes qaaaaet qaaaaeu";
    // 50 distinct words; one interior word differs, so 41 of 46 shingles are shared.
    const text = (word: string) =>
      [
        "metropolitan",
        ...Array.from({ length: 15 }, (_, index) => `filler${String(index)}`),
        lead,
        word,
        ...Array.from({ length: 29 }, (_, index) => `closing${String(index)}`),
      ].join(" ");
    const leftHashes = shingleHashes(text("amadrarg")) ?? new Set<number>();
    const rightHashes = shingleHashes(text("ascpondq")) ?? new Set<number>();
    // Counted by hash, the pair would share 42 of 46 and clear the bar.
    expect(
      [...leftHashes].filter((hash) => rightHashes.has(hash)),
    ).toHaveLength(42);
    const verdict = compareTwinCandidates(
      cluster("1", { text: text("amadrarg") }),
      cluster("2", { publisherSource: "U", text: text("ascpondq") }),
    );
    expect(verdict).toMatchObject({ kind: "refused", reason: "distinct-text" });
    // The pair passes the screen, so the refusal comes from the count itself.
    expect(verdict.evidence.containmentExact ?? 0).toBeCloseTo(41 / 46, 9);
  });

  test("two orders of one case under one publisher are not twins", () => {
    const verdict = compareTwinCandidates(
      cluster("1", {
        dateFiled: "2014-10-08",
        publisherSource: "U",
        text: LONG,
      }),
      cluster("2", {
        dateFiled: "2014-10-10",
        publisherSource: "U",
        text: LONG,
      }),
    );
    expect(verdict).toMatchObject({
      kind: "refused",
      reason: "same-source-date-differs",
    });
  });

  test("a combined or missing publisher code counts as the same publisher", () => {
    expect(
      compareTwinCandidates(
        cluster("1", {
          dateFiled: "2014-10-08",
          publisherSource: "RU",
          text: LONG,
        }),
        cluster("2", {
          dateFiled: "2014-10-10",
          publisherSource: "u",
          text: LONG,
        }),
      ),
    ).toMatchObject({ reason: "same-source-date-differs" });
    expect(
      compareTwinCandidates(
        cluster("1", {
          dateFiled: "2014-10-08",
          publisherSource: "",
          text: LONG,
        }),
        cluster("2", { dateFiled: "2014-10-18", text: LONG }),
      ),
    ).toMatchObject({ reason: "same-source-date-differs" });
  });

  test("short orders match only on equal text, date and caption from two publishers", () => {
    const name = "Greater Peoria Aviation Company v. Civil Aeronautics Board";
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, text: DENIED }),
        cluster("2", { caseName: name, publisherSource: "U", text: DENIED }),
      ).kind,
    ).toBe("twin");
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, text: "Motion to dismiss granted." }),
        cluster("2", { caseName: name, publisherSource: "U", text: DENIED }),
      ),
    ).toMatchObject({ kind: "refused", reason: "short-text-differs" });
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, text: DENIED }),
        cluster("2", {
          caseName:
            "Greater Rockford Aviation Company v. Civil Aeronautics Board",
          publisherSource: "U",
          text: DENIED,
        }),
      ),
    ).toMatchObject({ kind: "refused", reason: "short-name-differs" });
    // The reversed-caption pair of a cert denial filed six days apart.
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, dateFiled: "2004-12-30", text: DENIED }),
        cluster("2", {
          caseName: name,
          dateFiled: "2005-01-05",
          publisherSource: "U",
          text: DENIED,
        }),
      ),
    ).toMatchObject({ kind: "refused", reason: "short-text-differs" });
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, publisherSource: "U", text: DENIED }),
        cluster("2", { caseName: name, publisherSource: "U", text: DENIED }),
      ),
    ).toMatchObject({ kind: "refused", reason: "short-same-source" });
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: name, text: "" }),
        cluster("2", { caseName: name, publisherSource: "U", text: "" }),
      ),
    ).toMatchObject({ kind: "refused", reason: "short-text-differs" });
  });

  test("two petitioners against one respondent never share a caption", () => {
    for (const [left, right] of [
      ["Smith v. United States", "Jones v. United States"],
      [
        "Smith v. Commissioner of Internal Revenue",
        "Jones v. Commissioner of Internal Revenue",
      ],
      ["United States v. Smith", "United States v. Jones"],
    ] as const) {
      expect(
        compareTwinCandidates(
          cluster("1", { caseName: left, courtFamily: "scotus", text: DENIED }),
          cluster("2", {
            caseName: right,
            courtFamily: "scotus",
            publisherSource: "U",
            text: DENIED,
          }),
        ),
      ).toMatchObject({ kind: "refused", reason: "name-differs" });
    }
    // A one-word caption against a two-sided one is compared symmetrically.
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: "In re Smith", text: LONG }),
        cluster("2", {
          caseName: "Smith v. Board of Education",
          publisherSource: "U",
          text: LONG,
        }),
      ),
    ).toMatchObject({ kind: "refused", reason: "name-differs" });
    // Publishers may list the parties in either order.
    expect(
      compareTwinCandidates(
        cluster("1", { caseName: "Harlan v. Okafor", text: `Harlan ${LONG}` }),
        cluster("2", {
          caseName: "Chidi Okafor v. Ruth Harlan",
          publisherSource: "U",
          text: `Harlan ${LONG}`,
        }),
      ).kind,
    ).toBe("twin");
  });

  test("a copy holding a fraction of the other's text is refused", () => {
    const verdict = compareTwinCandidates(
      cluster("1", { text: LONG }),
      cluster("2", { publisherSource: "U", text: firstWords(LONG, 120) }),
    );
    expect(verdict).toMatchObject({
      kind: "refused",
      reason: "lopsided-length",
    });
  });

  test("a long and a short copy are never compared as one text", () => {
    const verdict = compareTwinCandidates(
      cluster("1", { text: LONG }),
      cluster("2", { publisherSource: "U", text: "Judgment affirmed." }),
    );
    expect(verdict).toMatchObject({
      kind: "refused",
      reason: "mixed-length-class",
    });
  });

  test("court, caption and a real calendar date are each required", () => {
    const base = cluster("1", { text: LONG });
    expect(
      compareTwinCandidates(
        base,
        cluster("2", { courtFamily: "ca5", text: LONG }),
      ),
    ).toMatchObject({ reason: "court-differs" });
    expect(
      compareTwinCandidates(base, cluster("2", { caseName: null, text: LONG })),
    ).toMatchObject({ reason: "name-absent" });
    expect(
      compareTwinCandidates(
        base,
        cluster("2", { caseName: "Roe v. Smith", text: LONG }),
      ),
    ).toMatchObject({ reason: "name-differs" });
    expect(
      compareTwinCandidates(
        base,
        cluster("2", { dateFiled: null, text: LONG }),
      ),
    ).toMatchObject({ reason: "date-absent" });
    expect(
      compareTwinCandidates(
        cluster("1", { dateFiled: "2020-03-02", text: LONG }),
        cluster("2", {
          dateFiled: "2020-02-31",
          publisherSource: "U",
          text: LONG,
        }),
      ),
    ).toMatchObject({ reason: "date-absent" });
    expect(
      compareTwinCandidates(
        base,
        cluster("2", {
          dateFiled: "1998-11-05",
          publisherSource: "U",
          text: LONG,
        }),
      ),
    ).toMatchObject({ reason: "date-gap" });
  });

  test("a malformed fingerprint stops the run instead of matching", () => {
    const empty: TwinTextFingerprint = {
      kind: "long",
      shingleCount: 0,
      signature: new Uint32Array(0),
      textDigest: "",
    };
    expect(() =>
      compareTwinCandidates(
        cluster("1", { text: empty }),
        cluster("2", { publisherSource: "U", text: empty }),
      ),
    ).toThrow("malformed text fingerprint");
  });
});

/** Groups keep their state private; compare them as twin map lines. */
const plain = (detection: TwinDetection) => ({
  ...detection,
  groups: detection.groups.map((group) => group.toJSON()),
});

describe("twinCandidatesOf", () => {
  const input = (
    clusterId: string,
    docketNumber: string | null,
    citationKeys: readonly string[] = ["540us960"],
    courtFamily = "scotus",
  ) => ({ citationKeys, clusterId, courtFamily, docketNumber });

  test("a block's clusters are grouped by the docket numbers they print", () => {
    expect(
      candidateSetsOf([
        input("1", "No. 03-1001"),
        input("2", "03-1001"),
        input("3", "Nos. 03-1001, 03-1002"),
        input("4", "No. 03-1002"),
        input("5", "No. 03-1003"),
        // Another court's page of the same citation.
        input("6", "No. 03-1003", ["540us960"], "ca5"),
      ]),
    ).toEqual([
      {
        citationKey: "540us960",
        clusterIds: ["1", "2", "3"],
        courtFamily: "scotus",
        docketNumber: "3-1001",
      },
      {
        citationKey: "540us960",
        clusterIds: ["3", "4"],
        courtFamily: "scotus",
        docketNumber: "3-1002",
      },
    ]);
  });

  test("a cluster printing no docket number keeps its block whole", () => {
    expect(
      candidateSetsOf([
        input("1", "No. 03-1001"),
        input("2", "No. 03-1002"),
        input("3", null),
        input("4", "October Term, 2003"),
      ]),
    ).toEqual([
      {
        citationKey: "540us960",
        clusterIds: ["1", "2", "3", "4"],
        courtFamily: "scotus",
        docketNumber: null,
      },
    ]);
  });

  test("two docket sets of sizes a and b split a * b pairs", () => {
    const inputs = [
      ...["1", "2", "3"].map((id) => input(id, "No. 03-1001")),
      ...["4", "5", "6", "7"].map((id) => input(id, "No. 03-1002")),
      // Another court's block, listed first by code unit.
      input("8", "No. 1", ["5 So. 2d 1"], "ala"),
      input("9", "No. 2", ["5 So. 2d 1"], "ala"),
      // A copy printing no number is a candidate of every other.
      input("10", "No. 7", ["9 F.2d 9"], "ca5"),
      input("11", null, ["9 F.2d 9"], "ca5"),
    ];
    const split = twinCandidatesOf(inputs).docketSplitPairs;
    expect(split).toEqual({ byCourt: { ala: 1, scotus: 12 }, total: 13 });
    expect(Object.keys(split.byCourt)).toEqual(["ala", "scotus"]);
  });

  test("a pair skipped inside a set is counted like a pair no set holds", () => {
    const splitOf = (...printed: (string | null)[]) =>
      twinCandidatesOf(
        printed.map((docketNumber, at) => input(String(at + 1), docketNumber)),
      ).docketSplitPairs.total;
    // A copy without a number links the block; the numbered pair still differs.
    expect(splitOf("71-1352", "22", null)).toBe(1);
    expect(splitOf("71-1352", "22", "23", null, null)).toBe(3);
    // A shared year beside two numbers.
    expect(splitOf("1997, No. 45", "1997, No. 46")).toBe(1);
    expect(splitOf("Nos. 1, 2", "Nos. 1, 3")).toBe(1);
  });

  test("a docket field holding the reporter page splits the pair", () => {
    // ca5, 1971: one copy's docket field holds the page of 446 F.2d 22, the
    // other copy prints the real docket.
    expect(
      twinCandidatesOf([
        input("298076", "71-1352", ["446 F.2d 22"], "ca5"),
        input("298077", "22", ["446 F.2d 22"], "ca5"),
      ]).docketSplitPairs,
    ).toEqual({ byCourt: { ca5: 1 }, total: 1 });
  });

  /** Dockets that differ, agree, agree only in form, or print no number. */
  const blockRow = fc.record({
    citationKeys: fc.subarray(["k1", "k2", "k3"], { minLength: 1 }),
    courtFamily: fc.constantFrom("scotus", "ca5"),
    docketNumber: fc.constantFrom(
      null,
      "October Term, 1997",
      "No. 1",
      "No. 2",
      "No. 3",
      "Nos. 1, 2",
      "Nos. 2, 3",
      "Nos. 1-3",
      "Misc. No. 1",
      "Orig. No. 1",
      "1997",
      "1997, No. 1",
      "1997, No. 2",
      "No. 1, Docket 30630",
      "30630_1",
      "1:96-cv-0001",
      "2:96-cv-0001",
      "96-1",
      "No. 1, September Term, 1997",
      "September Term 1998, No. 1",
      "CR 1, 2-CA",
      "CR 2",
    ),
  });
  // One text for every generated cluster, fingerprinted and shingled once.
  const sharedText = twinTextFingerprint(LONG, LONG);
  const sharedShingles = twinShingles(LONG, LONG);
  const blockClusters = fc
    .array(blockRow, { minLength: 2, maxLength: 14 })
    .map((rows) =>
      rows.map((fields, index) =>
        cluster(String(index + 1), {
          ...fields,
          publisherSource: index % 2 === 0 ? "R" : "U",
          text: sharedText,
        }),
      ),
    );
  /** Every pair sharing a court and a citation, with how many citations. */
  const blockPairsOf = (inputs: readonly TwinClusterInput[]) =>
    inputs.flatMap((left, at) =>
      inputs.slice(at + 1).flatMap((right) => {
        const shared = left.citationKeys.filter((key) =>
          right.citationKeys.includes(key),
        ).length;
        return left.courtFamily === right.courtFamily && shared > 0
          ? [{ left, right, shared }]
          : [];
      }),
    );
  /** The verdict's own word on two dockets: every other field is alike. */
  const areDifferentDockets = (
    left: TwinClusterInput,
    right: TwinClusterInput,
  ) => {
    const verdict = compareWith(left, right, () => sharedShingles);
    return verdict.kind === "refused" && verdict.reason === "docket-differs";
  };

  test("no pair of a block leaves it without a line, a group or a count", () => {
    assertProperty(
      "no pair of a block leaves it without a line, a group or a count",
      fc.property(blockClusters, (inputs) => {
        const detection = detectWith(inputs, () => sharedShingles);
        const named = [
          ...detection.refusedPairs.map(({ left, right }) => [left, right]),
          ...detection.refusedGroups.map(({ clusterIds }) => clusterIds),
          ...detection.groups.map((group) => [
            group.canonicalClusterId,
            ...group.retiredClusterIds,
          ]),
        ];
        let counted = 0;
        for (const { left, right, shared } of blockPairsOf(inputs)) {
          const isNamed = named.some(
            (ids) =>
              ids.includes(left.clusterId) && ids.includes(right.clusterId),
          );
          const differs = areDifferentDockets(left, right);
          expect(isNamed || differs).toBe(true);
          counted += differs ? shared : 0;
        }
        expect(twinCandidatesOf(inputs).docketSplitPairs.total).toBe(counted);
      }),
      { numRuns: 300 },
    );
  });

  test("the split count is every pair of a block whose dockets differ", () => {
    assertProperty(
      "the split count is every pair of a block whose dockets differ",
      fc.property(blockClusters, (inputs) => {
        const expected = new Map<string, number>();
        for (const { left, right, shared } of blockPairsOf(inputs)) {
          if (areDifferentDockets(left, right)) {
            expected.set(
              left.courtFamily,
              (expected.get(left.courtFamily) ?? 0) + shared,
            );
          }
        }
        const counted = twinCandidatesOf(inputs).docketSplitPairs;
        expect(counted.byCourt).toEqual(
          Object.fromEntries(
            [...expected.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1)),
          ),
        );
        expect(counted.total).toBe(
          [...expected.values()].reduce((sum, n) => sum + n, 0),
        );
      }),
      { numRuns: 300 },
    );
  });

  test("a block's dockets are compared in linear work", () => {
    const limit = TWIN_THRESHOLDS.maxBlockSize;
    const shape = fc.constantFrom<(at: number) => string | null>(
      (at) => `No. 03-${at}`,
      // Pairs and triples of one number, and consolidated dockets in a chain.
      (at) => `${at % 2 === 0 ? "CR" : "No."} 03-${Math.floor(at / 3)}`,
      (at) => `Nos. 03-${at}, 03-${at + 1}`,
      // One number printed in many ways that read the same.
      (at) => `No. ${"0".repeat(at % 90)}12 (${at % 2 === 0 ? "GK" : "JMF"})`,
      (at) => `No. ${at}, September Term, ${1900 + (at % 100)}`,
      (at) => (at % 10 === 0 ? null : `No. ${at}`),
      // One number beside another word each time.
      (at) => `No. 12 (Port ${at})`,
    );
    assertProperty(
      "a block's dockets are compared in linear work",
      fc.property(
        fc.array(shape, { minLength: 1, maxLength: 3 }),
        // Every pair of so many clusters is well over the bound below.
        fc.integer({ min: 4 * limit, max: 5 * limit }),
        (shapes, size) => {
          let compared = 0;
          const { sets } = twinCandidatesOf(
            Array.from({ length: size }, (_, at) =>
              input(String(at + 1), shapes[at % shapes.length]?.(at) ?? null),
            ),
            () => {
              compared += 1;
            },
          );
          expect(compared).toBeLessThanOrEqual(limit * size);
          // Each cluster in a few sets, never a set per pair.
          expect(
            sets.reduce((sum, { clusterIds }) => sum + clusterIds.length, 0),
          ).toBeLessThanOrEqual(4 * size);
        },
      ),
      { numRuns: 20 },
    );
  });

  test("dockets that read the same are compared once, an order list never", () => {
    const limit = TWIN_THRESHOLDS.maxBlockSize;
    const sizesOf = (sets: ReturnType<typeof candidateSetsOf>) =>
      sets.map(({ clusterIds, docketNumber }) => ({
        docketNumber,
        size: clusterIds.length,
      }));
    const blockOf = (size: number, print: (at: number) => string | null) => {
      let compared = 0;
      const { docketSplitPairs, oversized, sets } = twinCandidatesOf(
        Array.from({ length: size }, (_, at) =>
          input(String(at + 1), print(at)),
        ),
        () => {
          compared += 1;
        },
      );
      return {
        compared,
        oversized: sizesOf(oversized),
        sets: sizesOf(sets),
        split: docketSplitPairs.total,
      };
    };
    const printings = (at: number) =>
      `${at % 2 === 0 ? "No. " : ""}${"0".repeat(at % 50)}12${at % 3 === 0 ? " (GK)" : ""}`;
    expect(blockOf(limit, printings)).toEqual({
      compared: 0,
      oversized: [],
      sets: [{ docketNumber: "12", size: limit }],
      split: 0,
    });
    // More than the limit under one docket, one number or none.
    for (const [docketNumber, print] of [
      ["12", printings],
      [null, () => "September Term, 1997"],
      ["12", (at: number) => `No. 12 (Port ${at})`],
      [
        null,
        (at: number) =>
          `${at % 2 === 0 ? "March" : "May"} Term, ${1700 + Math.floor(at / 2)}`,
      ],
    ] as const) {
      expect(blockOf(limit + 1, print)).toEqual({
        compared: 0,
        oversized: [{ docketNumber, size: limit + 1 }],
        sets: [],
        split: 0,
      });
    }
    // At the limit every pair is compared: 400 ports are 400 dockets.
    expect(blockOf(limit, (at) => `No. 12 (Port ${at})`)).toEqual({
      compared: (limit * (limit - 1)) / 2,
      oversized: [],
      sets: [],
      split: (limit * (limit - 1)) / 2,
    });
  });

  test("equal dockets are candidates however many others their block holds", () => {
    const limit = TWIN_THRESHOLDS.maxBlockSize;
    const series = fc.constantFrom<(at: number) => string | null>(
      (at) => `No. 12 (Port ${at})`,
      (at) => `No. 12, September Term, ${1700 + at}`,
      (at) => (at % 2 === 0 ? `Term, ${1600 + at}` : `No. ${at + 1000}`),
      (at) => (at % 100 === 0 ? null : `No. 12-${at}`),
      (at) => `No. ${at + 1000}`,
      (at) => `Nos. 12, ${at + 1000}`,
    );
    const isInOne = (
      sets: ReturnType<typeof candidateSetsOf>,
      pair: readonly string[],
    ) =>
      sets.some(({ clusterIds }) =>
        pair.every((id) => clusterIds.includes(id)),
      );
    assertProperty(
      "equal dockets are candidates however many others their block holds",
      fc.property(
        series,
        fc.integer({ min: limit - 5, max: limit + 60 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 5 }),
        (print, size, draws) => {
          const page = Array.from({ length: size }, (_, at) =>
            input(String(at + 1), print(at)),
          );
          const copies = draws.map((draw, nth) =>
            input(String(9001 + nth), print(draw % size)),
          );
          // Dockets no other cluster of the block reads, each printed twice.
          const others = [
            input("8001", "No. 99"),
            input("8002", "99"),
            input("8003", "September Term 1997"),
            input("8004", "Sept. Term, 1997"),
          ];
          const all = [...page, ...copies, ...others];
          const { docketSplitPairs, oversized, sets } = twinCandidatesOf(all);
          expect(isInOne(sets, ["8001", "8002"])).toBe(true);
          expect(isInOne(sets, ["8003", "8004"])).toBe(true);
          for (const [nth, draw] of draws.entries()) {
            expect(
              isInOne(sets, [String((draw % size) + 1), String(9001 + nth)]),
            ).toBe(true);
          }
          for (const { clusterIds } of sets) {
            expect(clusterIds.length).toBeLessThanOrEqual(limit);
          }
          // Every other pair is a candidate, counted or in a component.
          const held = oversized.flatMap(({ clusterIds }) => clusterIds);
          expect(new Set(held).size).toBe(held.length);
          const pairsIn = (count: number) => (count * (count - 1)) / 2;
          const heldPairs = oversized
            .map(({ clusterIds }) => pairsIn(clusterIds.length))
            .reduce((sum, count) => sum + count, 0);
          expect(docketSplitPairs.total).toBeGreaterThanOrEqual(0);
          expect(docketSplitPairs.total + heldPairs).toBeLessThanOrEqual(
            pairsIn(all.length),
          );
          for (const { clusterIds } of oversized) {
            expect(clusterIds.length).toBeGreaterThan(limit);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  test("a component's candidate sets are the edition's sets inside it", () => {
    const row = fc.record({
      citationKeys: fc.subarray(["k1", "k2", "k3", "k4"], { minLength: 1 }),
      courtFamily: fc.constantFrom("scotus", "ca5"),
      docketNumber: fc.constantFrom(
        null,
        "No. 1",
        "No. 2",
        "Nos. 1, 2",
        "No. 3",
        "1997",
        "October Term, 1997",
      ),
    });
    assertProperty(
      "a component's candidate sets are the edition's sets inside it",
      fc.property(fc.array(row, { minLength: 2, maxLength: 14 }), (rows) => {
        const inputs = rows.map((fields, index) => ({
          ...fields,
          clusterId: String(index + 1),
        }));
        const sets = candidateSetsOf(inputs);
        // Components: the clusters linked through the sets.
        const component = new Map(
          inputs.map(({ clusterId }) => [clusterId, clusterId]),
        );
        const root = (id: string): string => {
          const up = component.get(id) ?? id;
          return up === id ? id : root(up);
        };
        for (const { clusterIds } of sets) {
          for (const id of clusterIds) {
            component.set(root(id), root(clusterIds[0] ?? id));
          }
        }
        const roots = new Set(inputs.map(({ clusterId }) => root(clusterId)));
        for (const at of roots) {
          expect(
            candidateSetsOf(
              inputs.filter(({ clusterId }) => root(clusterId) === at),
            ),
          ).toEqual(
            sets.filter(({ clusterIds }) => root(clusterIds[0] ?? "") === at),
          );
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("detectCourtListenerTwins", () => {
  test("a Harvard copy within the size tolerance is canonical", () => {
    const detection = detectCourtListenerTwins([
      cluster("300", { publisherSource: "C", text: LONG }),
      cluster("200", { publisherSource: "U", text: firstWords(LONG, 880) }),
      cluster("100", { text: LONG }),
    ]);
    expect(plain(detection)).toMatchObject({
      groups: [
        {
          canonicalClusterId: "200",
          detectorVersion: TWIN_DETECTOR_VERSION,
          retiredClusterIds: ["100", "300"],
        },
      ],
    });
    expect(detection.groups[0]?.pairs).toHaveLength(3);
  });

  test("a much shorter Harvard copy retires into the fuller copy", () => {
    const detection = detectCourtListenerTwins([
      cluster("300", { publisherSource: "C", text: LONG }),
      cluster("200", { publisherSource: "U", text: firstWords(LONG, 760) }),
      cluster("100", { text: LONG }),
    ]);
    expect(plain(detection)).toMatchObject({
      groups: [
        { canonicalClusterId: "100", retiredClusterIds: ["200", "300"] },
      ],
    });
  });

  test("copies joined only through a third one are compared directly", () => {
    // 1 and 3 share no citation; 2 carries both.
    const detection = detectCourtListenerTwins([
      cluster("1", { citationKeys: ["x1"], publisherSource: "U", text: LONG }),
      cluster("2", { citationKeys: ["x1", "x2"], text: LONG }),
      cluster("3", { citationKeys: ["x2"], publisherSource: "C", text: LONG }),
    ]);
    expect(detection.groups.map((group) => group.retiredClusterIds)).toEqual([
      ["2", "3"],
    ]);
  });

  test("a chain whose ends share no citation and do not match is refused whole", () => {
    // 1~2 and 2~3 are candidates; 1 and 3 are compared only as group members.
    const detection = detectCourtListenerTwins([
      cluster("1", {
        citationKeys: ["x1"],
        dateFiled: "1990-01-01",
        publisherSource: "U",
        text: LONG,
      }),
      cluster("2", {
        citationKeys: ["x1", "x2"],
        dateFiled: "1990-04-11",
        text: LONG,
      }),
      cluster("3", {
        citationKeys: ["x2"],
        dateFiled: "1990-07-20",
        publisherSource: "C",
        text: LONG,
      }),
    ]);
    expect(detection.groups).toEqual([]);
    expect(detection.refusedPairs).toEqual([]);
    expect(plain(detection)).toMatchObject({
      refusedGroups: [
        { clusterIds: ["1", "2", "3"], reason: "not-every-pair-matches" },
      ],
    });
  });

  test("more copies than CourtListener plausibly holds are refused", () => {
    const detection = detectCourtListenerTwins(
      ["U", "R", "C", "L"].map((publisherSource, index) =>
        cluster(String(index + 1), { publisherSource, text: LONG }),
      ),
    );
    expect(detection.groups).toEqual([]);
    expect(detection.refusedGroups).toMatchObject([
      { reason: "group-too-large" },
    ]);
  });

  test("two order-list copies of one caption are refused, not merged", () => {
    // Two Harvard denials under one caption and one court copy: the court
    // copy matches both, the Harvard pair cannot, so nothing merges.
    const detection = detectCourtListenerTwins(
      ["U", "U", "R"].map((publisherSource, index) =>
        cluster(String(index + 1), {
          caseName: "Smith v. United States",
          courtFamily: "scotus",
          publisherSource,
          text: "Smith. Petition for writ of certiorari denied.",
        }),
      ),
    );
    expect(detection.groups).toEqual([]);
    expect(plain(detection)).toMatchObject({
      refusedGroups: [
        { clusterIds: ["1", "2", "3"], reason: "not-every-pair-matches" },
      ],
    });
  });

  test("an order-list page without docket numbers is not compared pair by pair", () => {
    const ids = Array.from(
      { length: TWIN_THRESHOLDS.maxBlockSize + 1 },
      (_, index) => String(index + 1),
    );
    const detection = detectCourtListenerTwins(
      ids.map((id) =>
        cluster(id, {
          caseName: `Petitioner ${id} v. United States`,
          citationKeys: ["429us908"],
          courtFamily: "scotus",
          docketNumber: null,
          text: "Certiorari denied.",
        }),
      ),
    );
    expect(detection.refusedBlocks).toEqual([
      {
        citationKey: "429us908",
        clusterIds: ids,
        courtFamily: "scotus",
        docketNumber: null,
        size: TWIN_THRESHOLDS.maxBlockSize + 1,
      },
    ]);
    expect(detection.refusedPairs).toEqual([]);
    expect(detection.groups).toEqual([]);
  });

  test("a page of orders under one docket gets one verdict, not one per pair", () => {
    const size = TWIN_THRESHOLDS.maxBlockSize + 1;
    for (const docketNumber of ["No. 12", "September Term 1997"]) {
      let checks = 0;
      const orders = Array.from({ length: size }, (_, at) =>
        cluster(String(at + 1), {
          citationKeys: ["540us960"],
          docketNumber,
          publisherSource: at % 2 === 0 ? "U" : "R",
          text: "Certiorari denied.",
        }),
      );
      const detection = detectWith(orders, shinglesOf, () => {
        checks += 1;
      });
      expect(detection.refusedBlocks).toMatchObject([{ size }]);
      expect(detection.refusedPairs).toEqual([]);
      expect(detection.groups).toEqual([]);
      expect(checks).toBe(size);
    }
  });

  test("an order-list page is split by docket number, not refused", () => {
    // More orders than a set may hold, each under its own number, and a
    // second publisher's copy of one of them.
    const name = (index: number) =>
      `Greater Peoria Aviation Company ${String(index)} v. Civil Aeronautics Board`;
    const order = (index: number) =>
      `Greater Peoria Aviation Company ${String(index)}. Petition for writ of certiorari denied.`;
    const orders = Array.from(
      { length: TWIN_THRESHOLDS.maxBlockSize + 1 },
      (_, index) =>
        cluster(String(index + 1), {
          caseName: name(index + 1),
          citationKeys: ["540us960"],
          courtFamily: "scotus",
          docketNumber: `No. 03-${String(1000 + index)}`,
          text: order(index + 1),
        }),
    );
    const copy = cluster("9001", {
      caseName: name(7),
      citationKeys: ["540us960"],
      courtFamily: "scotus",
      docketNumber: "03-1006",
      publisherSource: "U",
      text: order(7),
    });
    const detection = detectCourtListenerTwins([...orders, copy]);
    expect(detection.refusedBlocks).toEqual([]);
    expect(detection.refusedPairs).toEqual([]);
    expect(plain(detection)).toMatchObject({
      groups: [{ canonicalClusterId: "9001", retiredClusterIds: ["7"] }],
    });
  });

  test("a series too large to join hides no equal dockets, in it or beside it", () => {
    const size = TWIN_THRESHOLDS.maxBlockSize + 1;
    const copyOf = (clusterId: string, docketNumber: string, at: number) =>
      cluster(clusterId, {
        caseName: `Greater Peoria Aviation Company ${at} v. Civil Aeronautics Board`,
        citationKeys: ["540us960"],
        courtFamily: "scotus",
        docketNumber,
        publisherSource: clusterId.startsWith("9") ? "U" : "R",
        text: `Greater Peoria Aviation Company ${at}. Petition for writ of certiorari denied.`,
      });
    const series = Array.from({ length: size }, (_, at) =>
      copyOf(String(at + 1), `No. 12 (Port ${at + 1})`, at + 1),
    );
    const clusters = [
      ...series,
      // A second copy of one of the series, and two of another docket.
      copyOf("9001", "12 (Port 7)", 7),
      copyOf("8002", "No. 99", 2000),
      copyOf("9002", "99", 2000),
    ];
    const detection = detectCourtListenerTwins(clusters);
    expect(plain(detection).groups).toMatchObject([
      { canonicalClusterId: "9001", retiredClusterIds: ["7"] },
      { canonicalClusterId: "9002", retiredClusterIds: ["8002"] },
    ]);
    expect(detection.refusedBlocks).toEqual([
      {
        citationKey: "540us960",
        clusterIds: [...series.map(({ clusterId }) => clusterId), "9001"],
        courtFamily: "scotus",
        docketNumber: "12",
        size: size + 1,
      },
    ]);
    // The component alone gives the sets and the block the edition gives.
    const [component] = detection.refusedBlocks;
    const alone = twinCandidatesOf(
      clusters.filter(({ clusterId }) =>
        component?.clusterIds.includes(clusterId),
      ),
    );
    const whole = twinCandidatesOf(clusters);
    expect(alone.oversized).toEqual(whole.oversized);
    expect(alone.sets).toEqual(
      whole.sets.filter(({ docketNumber }) => docketNumber === "12"),
    );
  });

  test("orders under different docket numbers are never compared", () => {
    // The U.S. and S. Ct. pages of one list hold different orders; only the
    // docket number tells them apart.
    const name = "Greater Peoria Aviation Company v. Civil Aeronautics Board";
    const detection = detectCourtListenerTwins([
      cluster("1", {
        caseName: name,
        citationKeys: ["540us960", "124sct1001"],
        courtFamily: "scotus",
        docketNumber: "No. 03-1001",
        publisherSource: "U",
        text: DENIED,
      }),
      cluster("2", {
        caseName: name,
        citationKeys: ["124sct1001"],
        courtFamily: "scotus",
        docketNumber: "03-1001",
        text: DENIED,
      }),
      cluster("3", {
        caseName: name,
        citationKeys: ["540us960", "124sct1001"],
        courtFamily: "scotus",
        docketNumber: "No. 03-1002",
        text: DENIED,
      }),
    ]);
    expect(detection.refusedPairs).toEqual([]);
    expect(plain(detection)).toMatchObject({
      groups: [{ canonicalClusterId: "1", retiredClusterIds: ["2"] }],
    });
  });

  test("a checkpoint can stop one detection while its pairs are compared", () => {
    const clusters = Array.from({ length: 6 }, (_, at) =>
      cluster(String(at + 1), { text: opinion(at + 1, 300) }),
    );
    let calls = 0;
    const detect = (stopAt: number) =>
      detectWith(
        clusters,
        (input) => shinglesOf(input),
        () => {
          calls += 1;
          if (calls === stopAt) {
            throw new RangeError("stop");
          }
        },
      );
    // Once per cluster read, then once per cluster compared.
    expect(detect(0).refusedPairs).not.toEqual([]);
    expect(calls).toBeGreaterThanOrEqual(2 * clusters.length);
    calls = 0;
    expect(() => detect(clusters.length + 3)).toThrow("stop");
  });

  test("a cluster passed twice stops the run", () => {
    expect(() =>
      detectCourtListenerTwins([
        cluster("1", { text: LONG }),
        cluster("1", { publisherSource: "U", text: LONG }),
      ]),
    ).toThrow("appears twice");
  });

  test("the whole result does not depend on input order", () => {
    const inputs = [
      cluster("10", { publisherSource: "U", text: republished(LONG) }),
      cluster("11", { text: LONG }),
      cluster("12", { caseName: "Roe v. Smith", text: OTHER }),
      cluster("13", { citationKeys: ["1f2"], text: OTHER }),
      cluster("14", {
        citationKeys: ["1f2"],
        publisherSource: "U",
        text: OTHER,
      }),
    ];
    const expected = plain(detectCourtListenerTwins(inputs));
    expect(expected).toMatchObject({
      groups: [
        { canonicalClusterId: "10", retiredClusterIds: ["11"] },
        { canonicalClusterId: "14", retiredClusterIds: ["13"] },
      ],
      refusedPairs: [
        { left: "10", reason: "name-differs", right: "12" },
        { left: "11", reason: "name-differs", right: "12" },
      ],
    });
    expect(plain(detectCourtListenerTwins(inputs.toReversed()))).toEqual(
      expected,
    );
    expect(
      plain(
        detectCourtListenerTwins([...inputs.slice(2), ...inputs.slice(0, 2)]),
      ),
    ).toEqual(expected);
  });
});
