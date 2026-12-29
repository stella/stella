import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type {
  ParagraphNote,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";

import {
  areDocketCandidates,
  twinDocketOf,
} from "@/api/lib/case-law/courtlistener-twin-dockets";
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
    const counted =
      twinShingles(NEAR, NEAR) ?? panic("Expected counted shingles");
    // A proxy can expose every public member but lacks the private brand.
    const forged = new Proxy(counted, {
      get: (target, key): unknown => {
        const member: unknown = Reflect.get(target, key);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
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
      ["State v. John Roe", "John"],
      ["State v. Doe", "Doe"],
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
      "Doe",
      "Jane Roe",
      "John Roe & another",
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

  test("a caption of sovereigns, offices, agencies and unnamed parties never proves its case", async () => {
    await assertProperty(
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

  test("a private party beside a generic one is evidence only where the other body names it", async () => {
    await assertProperty(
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

  test("one long text under dockets that differ is two cases", () => {
    const pair = (left: string, right: string, text = LONG) =>
      compareTwinCandidates(
        cluster("1", { docketNumber: left, text }),
        cluster("2", {
          docketNumber: right,
          publisherSource: "U",
          text: republished(text),
        }),
      );
    // Companion dockets: the opinion names its party, the dockets differ.
    for (const [left, right] of [
      ["No. 96-5612", "No. 96-5613"],
      ["No. 45, September Term, 1997", "No. 46, September Term, 1997"],
      ["No. 18,935", "No. 18,936"],
      ["96-cv-123", "96-cr-123"],
      ["Nos. 96-5612, 96-5613", "Nos. 96-5614, 96-5615"],
      ["No. 45, September Term, 1997", "No. 45, September Term, 1998"],
      // Outside the docket grammar the digits alone keep them apart, also
      // where a year, term, office, division or calendar number is shared.
      ["No. 96 C 5612", "No. 96 C 5613"],
      ["1:96-cv-01234", "1:96-cv-01235"],
      ["1:96-cv-01234", "2:96-cv-01234"],
      // One calendar number, two dockets: the dockets decide.
      ["No. 160, Docket 30630", "No. 160, Docket 30631"],
      ["No. 160, Docket 30630", "No. 30630, Docket 30631"],
      ["No. 12, Docket 101", "No. 12, Docket 102"],
      // One number more in one copy hides no conflict, and is one itself.
      ["No. 12, Docket 101", "No. 12, Docket 102, Calendar 101"],
      ["No. 45, Spring Term, 1997", "No. 45, Fall Term, 1997, Docket 333"],
      ["No. 123, Div. A", "No. 123, Div. B, Docket 456"],
      // A calendar number is given out anew, so it proves no docket.
      ["No. 160, Docket 30630", "No. 160"],
      ["No. 160, Docket 30630", "160_1"],
      // A number of four digits, not the year 1996.
      ["No. 0096-1", "No. 1996-1"],
      // Separate series under one number.
      ["CR 96-123", "CA 96-123"],
      ["1:96-cr-00123", "1:96-cv-00123"],
      // The same numbers and words, and two dockets.
      ["Calendar 12, Docket 101", "Docket 12, Calendar 101"],
      ["No. 123, Div. A", "No. 123, Div. B, Panel A"],
      ["No. 96 Calendar 123", "No. 1996 Calendar 123"],
      // No decision of 1997 is of the term of 2096.
      ["No. 123, 2096", "No. 123"],
      // Two printings that may be one docket, and nothing shows it.
      ["No. 96-5612 (GK)", "No. 96-5612"],
      ["No. CV-96-123", "No. 96-123-ABC"],
      ["CR 96-123", "No. 96-123"],
      ["1896-1207", "96-1207"],
      ["96-1821", "96-1821"],
      ["1997", "1997"],
      ["1234", "1234"],
      // Numbers 21 and 1821 of 1996, not a year and its short form.
      ["96-21 (GK)", "96-1821 (GK)"],
      // Two counters of one number.
      ["16374_1", "16374_2"],
      ["96-5612_1 (GK)", "No. 96-5612_2"],
    ] as const) {
      expect([left, right, pair(left, right)]).toMatchObject([
        left,
        right,
        { reason: "docket-differs" },
      ]);
    }
    // Dockets that prove one case merge also a text that names no party.
    const unnamed = opinion(5, 900).replace("metropolitan ", "");
    for (const [left, right] of [
      ["Nos. 96-5612, 96-5613", "96-5613"],
      ["Nos. 96-5612 and 96-5613", "No. 96-5612"],
      ["Docket No. 96-05612", "96-5612"],
      ["No. 160, Docket 30630", "30630"],
      // Decided in 1997, so "96" is 1996.
      ["1996-1207", "96-1207"],
      ["Nos. 12 and 13 (CON)", "Nos. 12 and 13 (CON)"],
      // Number 2034 of 1996: no decision of 1997 cites the year 2034.
      ["96-2034", "96-2034"],
    ] as const) {
      expect([left, right, pair(left, right).kind]).toEqual([
        left,
        right,
        "twin",
      ]);
      const alone = compareTwinCandidates(
        cluster("1", { docketNumber: left, text: unnamed }),
        cluster("2", {
          docketNumber: right,
          publisherSource: "U",
          text: unnamed,
        }),
      );
      expect([left, right, alone.kind]).toEqual([left, right, "twin"]);
    }
  });

  test("no evidence merges companion cases that print different numbers", async () => {
    // One opinion naming its party, and one order, each under two dockets.
    const order =
      "Metropolitan Haulage. Petition for writ of certiorari denied.";
    const texts = [LONG, order].map((text) => {
      const fingerprint = twinTextFingerprint(text, text);
      const shingles = twinShingles(text, text);
      return (one: string, other: string) => {
        const pair = [
          cluster("1", { docketNumber: one, text: fingerprint }),
          cluster("2", {
            docketNumber: other,
            publisherSource: "U",
            text: fingerprint,
          }),
        ] as const;
        return {
          groups: detectWith(pair, () => shingles).groups.length,
          verdict: compareWith(...pair, () => shingles),
        };
      };
    });
    const number = fc.integer({ max: 99_999, min: 1 });
    const numbers = fc
      .tuple(number, number, number)
      .filter((all) => new Set(all).size === all.length);
    // Two companions that share a number and differ in another, or in letters.
    const companions = fc.constantFrom<
      (shared: number, one: number, other: number) => readonly [string, string]
    >(
      (s, n, m) => [`No. ${s}, Docket ${n}`, `No. ${s}, Docket ${m}`],
      (s, n, m) => [`No. ${s}, Docket ${n}`, `No. ${n}, Docket ${m}`],
      (s, n) => [`No. ${s}, Docket ${n}`, `No. ${n}, Docket ${s}`],
      (s, n, m) => [`${n}:96-cv-${s}`, `${m}:96-cv-${s}`],
      (s, n, m) => [`1:96-cv-${n} (${s})`, `1:96-cv-${m} (${s})`],
      (s, n, m) => [`Nos. ${s} and ${n}`, `Nos. ${s} and ${m}`],
      (s, n) => [`Nos. ${s} and ${s}`, `Nos. ${s} and ${n}`],
      (s, n) => [
        `Motion No. ${s} and No. ${n}`,
        `Motion No. ${s} and No. ${n}`,
      ],
      (s, n, m) => [`No. ${s} (CR ${n})`, `No. ${s} (CR ${m})`],
      (s, n, m) => [`Civil ${n}, Part ${s}`, `Civil ${m}, Part ${s}`],
      (s) => [`CR 96-${s}`, `CA 96-${s}`],
      (s) => [`1:96-cr-${s}`, `1:96-cv-${s}`],
      (s) => [`Civil No. ${s}`, `Criminal No. ${s}`],
      (s, n) => [`No. ${s} (CR), ${n}`, `No. ${s} (CA), ${n}`],
      (s, n) => [`No. ${s}, Docket CR ${n}`, `Docket CA ${n}`],
      (s, n, m) => [
        `No. ${s}, Docket ${n}`,
        `No. ${s}, Docket ${m}, Calendar ${n}`,
      ],
      (s, n) => [
        `No. ${s}, Spring Term, 1997`,
        `No. ${s}, Fall Term, 1997, Docket ${n}`,
      ],
      (s, n) => [`No. ${s}, Div. A`, `No. ${s}, Div. B, Docket ${n}`],
      (s, n) => [`No. ${s}, Docket ${n}`, `No. ${s}`],
      (s) => [`No. 0096-${s}`, `No. 1996-${s}`],
      // The same numbers, and words that change places or hide each other.
      (s, n) => [`Calendar ${s}, Docket ${n}`, `Docket ${s}, Calendar ${n}`],
      (s) => [`No. ${s}, Div. A`, `No. ${s}, Div. B, Panel A`],
      (s) => [`No. 96 Calendar ${s}`, `No. 1996 Calendar ${s}`],
      (s) => [`No. ${s}, 2096`, `No. ${s}`],
      // Words without a number, and a label attached to its number.
      (s) => ["Div. A", `Div. B, No. ${s}`],
      (s, n) => [`No${n}, CV-${s}`, `CV-${s}`],
      (s, n) => [`No${n} and Calendar-${s}`, `Calendar-${s}`],
      // A heading, also abbreviated, beside a docket or before its label.
      (s, n) => [`Cal-${s}, CV-${n}`, `Cal-${s}`],
      (s, n) => [`Pg-${s}, 96-${n}`, `No. Pg-${s}`],
      (s) => [`Journal ${s}, No. 12`, `Journal ${s}, No. 12`],
      (s) => [`Slip Opinion 2020, No. ${s}`, `Slip Opinion 2020, No. ${s}`],
    );
    await assertProperty(
      "no evidence merges companion cases that print different numbers",
      fc.property(companions, numbers, (print, [shared, one, other]) => {
        const [left, right] = print(shared, one, other);
        for (const judge of texts) {
          const { groups, verdict } = judge(left, right);
          expect([left, right, groups, verdict]).toMatchObject([
            left,
            right,
            0,
            { kind: "refused", reason: "docket-differs" },
          ]);
          // Under one docket the same two copies are a twin.
          const proven = `No. ${shared}`;
          expect([proven, judge(proven, proven)]).toMatchObject([
            proven,
            { groups: 1, verdict: { kind: "twin" } },
          ]);
        }
      }),
      { numRuns: 300 },
    );
  });

  describe("two decisions under one docket", () => {
    /** A later decision of the case: it quotes the first one, then goes on in words of its own. */
    const laterDecision = (
      first: string,
      { quoted, words }: { quoted: number; words: number },
    ) =>
      `metropolitan ${firstWords(first, quoted)} ${opinion(91, words - quoted)
        .split(" ")
        .map((word) => `${word}b`)
        .join(" ")}`;
    /** Everything but the text is as alike as two copies can be. */
    const decisionsOf = (
      texts: readonly [string, string],
      {
        dates = ["1997-11-05", "1997-11-05"],
        dockets = ["No. 96-5612", "No. 96-5612"],
        sources = ["R", "U"],
      }: {
        dates?: readonly [string, string];
        dockets?: readonly [string, string];
        sources?: readonly [string, string];
      },
    ) =>
      [
        cluster("1", {
          dateFiled: dates[0],
          docketNumber: dockets[0],
          publisherSource: sources[0],
          text: texts[0],
        }),
        cluster("2", {
          dateFiled: dates[1],
          docketNumber: dockets[1],
          publisherSource: sources[1],
          text: texts[1],
        }),
      ] as const;

    for (const [shape, first, second, later] of [
      ["a panel opinion and the order vacating it", 900, 120, "1998-02-15"],
      ["a panel opinion and an en banc order", 700, 60, "1998-03-26"],
      ["opinions of two panels", 800, 900, "1998-04-30"],
      ["an order and the contempt order after it", 300, 250, "1998-04-01"],
      ["an opinion and its errata sheet", 900, 30, "1998-01-03"],
      ["a preliminary order and the full opinion", 80, 900, "1998-01-25"],
      ["an opinion and the one on reargument", 900, 600, "1998-01-04"],
      ["an order on counsel and one on fees", 500, 700, "1998-04-30"],
      ["two orders on motions", 90, 70, "1998-01-21"],
      ["a panel opinion and an order of mootness", 800, 200, "1998-04-30"],
      ["two orders on argument and briefs", 40, 45, "1998-04-30"],
      ["a panel opinion and the en banc opinion", 900, 850, "1998-04-30"],
      ["a summary order and the published opinion", 450, 900, "1997-12-06"],
      ["an affirmance and the opinion on remand", 200, 350, "1998-04-30"],
    ] as const) {
      test(`${shape} never merge`, () => {
        const opinionText = opinion(7, first);
        const texts = [
          opinionText,
          laterDecision(opinionText, {
            quoted: Math.floor(Math.min(first, second) / 3),
            words: second,
          }),
        ] as const;
        // As filed, and entered on one day, where only the text is left.
        for (const dateFiled of [later, "1997-11-05"]) {
          const pair = decisionsOf(texts, {
            dates: ["1997-11-05", dateFiled],
          });
          expect(compareTwinCandidates(...pair).kind).toBe("refused");
          expect(detectCourtListenerTwins(pair).groups).toEqual([]);
        }
      });
    }

    test("equal dockets never merge two texts", async () => {
      const size = fc.integer({ max: 900, min: 10 });
      await assertProperty(
        "equal dockets never merge two texts",
        fc.property(
          fc.record({
            dates: fc.tuple(
              fc.constant("1997-11-05"),
              fc.constantFrom("1997-11-05", "1997-12-05", "1998-04-30"),
            ),
            dockets: fc.constantFrom<readonly [string, string]>(
              ["No. 96-5612", "No. 96-5612"],
              ["No. 96-5612", "96-5612"],
              ["Nos. 96-5612, 96-5613", "No. 96-5613"],
              ["No. 45, September Term, 1997", "No. 45"],
              ["No. 96-5612 (CON)", "No. 96-5612 (CON)"],
              ["12345", "12345"],
            ),
            sources: fc.tuple(
              fc.constantFrom("R", "C"),
              fc.constantFrom("U", "R"),
            ),
          }),
          size,
          size,
          // Up to 70 % of the shorter text may be quoted from the other.
          fc.integer({ max: 70, min: 0 }),
          (alike, first, second, percent) => {
            const firstText = opinion(7, first);
            const secondText = laterDecision(firstText, {
              quoted: Math.floor((Math.min(first, second) * percent) / 100),
              words: second,
            });
            const pair = decisionsOf([firstText, secondText], alike);
            const verdict = compareTwinCandidates(...pair);
            expect(verdict.kind).toBe("refused");
            // The docket is not what keeps them apart.
            expect(verdict).not.toMatchObject({ reason: "docket-differs" });
            expect(detectCourtListenerTwins(pair).groups).toEqual([]);
            // With one text in both places the same two are a twin.
            const copies = decisionsOf([firstText, firstText], {
              dockets: alike.dockets,
            });
            expect(compareTwinCandidates(...copies).kind).toBe("twin");
          },
        ),
        { numRuns: 200 },
      );
    });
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
      "September Term",
      "None",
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
        // A term is docket text, and proves no case.
        { kind: "refused", reason: "docket-differs" },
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

  test("a copy without a docket number never bridges two numbered dockets", () => {
    const citation = { citationKeys: ["10 Pa. 1"] };
    for (const [one, other] of [
      ["No. 1839", "No. 1840"],
      // Outside the docket grammar, so nothing but their numbers parts them.
      ["1:96-cv-01234", "1:96-cv-01235"],
      ["No. 45 (CR)", "No. 46 (CR)"],
    ] as const) {
      const detection = detectCourtListenerTwins([
        cluster("1", {
          ...citation,
          docketNumber: null,
          publisherSource: "U",
          text: LONG,
        }),
        cluster("2", {
          ...citation,
          docketNumber: one,
          publisherSource: "C",
          text: republished(LONG),
        }),
        cluster("3", {
          ...citation,
          docketNumber: other,
          publisherSource: "R",
          text: LONG,
        }),
      ]);
      expect(detection.groups).toEqual([]);
      // 2 and 3 are no candidate pair, so the group they share is refused.
      expect(detection.refusedPairs).toEqual([]);
      expect(plain(detection)).toMatchObject({
        refusedGroups: [
          { clusterIds: ["1", "2", "3"], reason: "not-every-pair-matches" },
        ],
      });
    }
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
      // Marks alone are no docket.
      ["-", "No. 96-5612"],
      ["", "None"],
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

  test("generated copy pairs mostly reach the shingle count", async () => {
    // Guards the property below against a domain that the screen refuses outright.
    const reached = (
      await fc.sample(copyPair, { numRuns: 60, seed: 20_261_209 })
    ).filter(
      (pair) => compareCopy(pair).verdict.evidence.containmentExact !== null,
    );
    expect(reached.length).toBeGreaterThanOrEqual(15);
  });

  test("the counted containment is the share of the smaller copy's shingles in the larger", async () => {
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
    await assertProperty(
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
  ) => ({
    citationKeys,
    clusterId,
    courtFamily,
    dateFiled: "2003-11-05",
    docketNumber,
  });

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
        docketNumber: "1001",
      },
      {
        citationKey: "540us960",
        clusterIds: ["3", "4"],
        courtFamily: "scotus",
        docketNumber: "1002",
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
    // Before and after the years that the dockets print.
    dateFiled: fc.constantFrom("1980-03-02", "1997-11-05", "1997-11-12"),
    docketNumber: fc.constantFrom(
      null,
      "October Term, 1997",
      "No. 1996-1",
      "No. 96-1",
      "No. 1, 1999",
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
  /** Each pair judged by itself, where a block is judged through its numbers. */
  const areKeptApart = (left: TwinClusterInput, right: TwinClusterInput) => {
    const [one, other] = [left, right].map(({ dateFiled, docketNumber }) =>
      twinDocketOf(
        docketNumber,
        dateFiled === null ? null : Temporal.PlainDate.from(dateFiled).year,
      ),
    );
    return !areDocketCandidates(one ?? null, other ?? null);
  };

  test("no pair of a block leaves it without a line, a group or a count", async () => {
    await assertProperty(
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
          const isApart = areKeptApart(left, right);
          expect(isNamed || isApart).toBe(true);
          counted += isApart ? shared : 0;
          // No group holds two dockets that are kept apart.
          expect(
            isApart &&
              detection.groups.some((group) =>
                [left, right].every(
                  ({ clusterId }) =>
                    clusterId === group.canonicalClusterId ||
                    group.retiredClusterIds.includes(clusterId),
                ),
              ),
          ).toBe(false);
        }
        expect(twinCandidatesOf(inputs).docketSplitPairs.total).toBe(counted);
      }),
      { numRuns: 300 },
    );
  });

  test("no chain of copies joins two dockets that differ", async () => {
    // Printings of number `n`, inside the docket grammar and outside it.
    const printing = fc.constantFrom<(n: number) => string>(
      (n) => `No. 96-${n}`,
      (n) => `96-${n}`,
      (n) => `1:96-cv-0${n}`,
      (n) => `No. 96-${n} (CR)`,
      (n) => `96-${n}, Part I`,
    );
    // What a copy between them prints: no number, or all that both print.
    const bridge = fc.constantFrom<
      (one: string, other: string) => string | null
    >(
      () => null,
      () => "",
      () => "-",
      (one, other) => `${one}; ${other}`,
      (one, other) => `${one} and ${other}`,
      // A plain list, which proves one docket with each end it may name.
      (one, other) =>
        `Nos. ${[one, other].map((end) => end.replace(/^No\. /u, "")).join(", ")}`,
      // The number without its label, which may be of either series.
      (one) => one.replace(/^[^0-9]+/u, ""),
    );
    const number = fc.integer({ max: 9999, min: 100 });
    const ends = fc.oneof(
      fc
        .tuple(number, number, printing, printing)
        .filter(([one, other]) => one !== other)
        .map(([one, other, printOne, printOther]) => [
          printOne(one),
          printOther(other),
        ]),
      // Companions that share all numbers but one.
      fc.constantFrom(
        ["1:96-cv-01234", "2:96-cv-01234"],
        ["No. 160, Docket 30630", "No. 160, Docket 30631"],
        ["No. 160, Docket 30630", "No. 30630, Docket 30631"],
        // Two series of one court, each with its own number 3268.
        ["Civ. No. 3268", "Crim. No. 3268"],
      ),
    );
    const chain = fc.record({
      bridges: fc.oneof(
        { arbitrary: fc.tuple(bridge), weight: 4 },
        {
          arbitrary: fc.array(bridge, { maxLength: 3, minLength: 2 }),
          weight: 1,
        },
      ),
      ends,
      // The ends share a citation, or only the copies between them do.
      endsShareCitation: fc.boolean(),
      order: fc.array(fc.nat(), { maxLength: 5, minLength: 5 }),
      sources: fc.array(fc.constantFrom("R", "U", "C"), {
        maxLength: 5,
        minLength: 5,
      }),
    });
    await assertProperty(
      "no chain of copies joins two dockets that differ",
      fc.property(
        chain,
        ({
          bridges,
          ends: [one = "", other = ""],
          endsShareCitation,
          order,
          sources,
        }) => {
          /** The ids that share a group with both ends of a chain. */
          const groupsOf = (
            [first, last]: readonly [string, string],
            between: readonly (string | null)[],
          ) => {
            const rows = [
              { at: "1", citationKeys: ["k1"], docketNumber: first },
              {
                at: "2",
                citationKeys: [endsShareCitation ? "k1" : "k2"],
                docketNumber: last,
              },
              ...between.map((docketNumber, index) => ({
                at: String(index + 3),
                citationKeys: ["k1", "k2"],
                docketNumber,
              })),
            ];
            const inputs = rows.map(({ at, ...fields }, index) =>
              cluster(at, {
                ...fields,
                publisherSource: sources[index] ?? "R",
                text: sharedText,
              }),
            );
            const shuffled = inputs
              .map((each, index) => ({ each, rank: order[index] ?? 0 }))
              .toSorted((left, right) => left.rank - right.rank)
              .map(({ each }) => each);
            return detectWith(shuffled, () => sharedShingles)
              .groups.map((group) => [
                group.canonicalClusterId,
                ...group.retiredClusterIds,
              ])
              .filter((ids) => ids.includes("1") && ids.includes("2"));
          };
          expect(
            groupsOf(
              [one, other],
              bridges.map((print) => print(one, other)),
            ),
          ).toEqual([]);
          // The same chain between two copies of one proven docket is one
          // group, so nothing but the dockets keeps the ends apart above. A
          // copy between them that prints a number prints that docket.
          if (bridges.length === 1) {
            const proven = "No. 96-777";
            const joined = groupsOf(
              [proven, proven],
              bridges.map((print) => {
                const printed = print(one, other);
                return /[0-9]/u.test(printed ?? "") ? proven : printed;
              }),
            );
            expect(joined.map((ids) => ids.toSorted())).toEqual([
              ["1", "2", "3"],
            ]);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("the split count is every pair of a block whose dockets keep it apart", async () => {
    await assertProperty(
      "the split count is every pair of a block whose dockets keep it apart",
      fc.property(blockClusters, (inputs) => {
        const expected = new Map<string, number>();
        for (const { left, right, shared } of blockPairsOf(inputs)) {
          if (areKeptApart(left, right)) {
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

  test("a block's dockets are compared in linear work", async () => {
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
    await assertProperty(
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
      `${at % 2 === 0 ? "No. " : ""}${"0".repeat(at % 50)}123${at % 3 === 0 ? "." : ""}`;
    expect(blockOf(limit, printings)).toEqual({
      compared: 0,
      oversized: [],
      sets: [{ docketNumber: "123", size: limit }],
      split: 0,
    });
    // More than the limit under one docket, one number or none.
    for (const [docketNumber, print] of [
      ["123", printings],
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
    // At the limit every pair is compared: 400 ports may be one docket, 400
    // lists with a number of their own are not.
    const pairs = (limit * (limit - 1)) / 2;
    expect(blockOf(limit, (at) => `No. 12 (Port ${at})`)).toEqual({
      compared: pairs,
      oversized: [],
      sets: [{ docketNumber: "12", size: limit }],
      split: 0,
    });
    expect(blockOf(limit, (at) => `Nos. 12, ${at + 1000}`)).toEqual({
      compared: pairs,
      oversized: [],
      sets: [],
      split: pairs,
    });
  });

  test("equal dockets are candidates however many others their block holds", async () => {
    const limit = TWIN_THRESHOLDS.maxBlockSize;
    const series = fc.constantFrom<(at: number) => string | null>(
      (at) => `No. 12 (Port ${at})`,
      (at) => `No. ${at + 1000}, September Term, ${1700 + at}`,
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
    await assertProperty(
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

  test("a component's candidate sets are the edition's sets inside it", async () => {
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
    await assertProperty(
      "a component's candidate sets are the edition's sets inside it",
      fc.property(fc.array(row, { minLength: 2, maxLength: 14 }), (rows) => {
        const inputs = rows.map((fields, index) => ({
          ...fields,
          clusterId: String(index + 1),
          dateFiled: "1997-11-05",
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
      copyOf(String(at + 1), `No. 12, Docket ${at + 1}`, at + 1),
    );
    const clusters = [
      ...series,
      // A second copy of one of the series, and two of another docket.
      copyOf("9001", "NO. 12, Docket 7", 7),
      copyOf("8002", "No. 99999", 2000),
      copyOf("9002", "99999", 2000),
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
