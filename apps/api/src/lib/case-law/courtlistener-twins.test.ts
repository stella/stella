import { describe, expect, test } from "bun:test";

import {
  compareTwinCandidates,
  detectCourtListenerTwins,
  TWIN_DETECTOR_VERSION,
  TWIN_THRESHOLDS,
  type TwinClusterInput,
  type TwinDetection,
  type TwinTextFingerprint,
  twinTextFingerprint,
} from "@/api/lib/case-law/courtlistener-twins";
import { SIGNATURE_LENGTH } from "@/api/lib/uploads/near-duplicates/minhash";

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

/** Deterministic pseudo-opinion text: the same seed gives the same text. */
const opinion = (seed: number, words: number): string => {
  let state = seed;
  const out: string[] = [];
  for (let index = 0; index < words; index++) {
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

const cluster = (
  clusterId: string,
  overrides: Partial<Omit<TwinClusterInput, "text">> & {
    text: string | TwinTextFingerprint;
  },
): TwinClusterInput => ({
  caseName: "Doe Manufacturing Company of Tennessee v. Metropolitan Board",
  citationKeys: ["130f3d731"],
  clusterId,
  courtFamily: "ca6",
  dateFiled: "1997-11-05",
  publisherSource: "R",
  ...overrides,
  text:
    typeof overrides.text === "string"
      ? twinTextFingerprint(overrides.text)
      : overrides.text,
});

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
    { kind: "long", shingleCount: 1000, signature: left },
    { kind: "long", shingleCount: 1000, signature: right },
  ];
};

const LONG = opinion(7, 900);
const OTHER = opinion(11, 900);
const DENIED = "Petition for writ of certiorari denied.";

describe("compareTwinCandidates", () => {
  test("one opinion under two publishers' captions is a twin", () => {
    const verdict = compareTwinCandidates(
      cluster("748783", { text: LONG }),
      cluster("7056021", {
        caseName: "Doe Mfg. Co. of Tennessee v. Metropolitan Bd.",
        publisherSource: "U",
        text: republished(LONG),
      }),
    );
    expect(verdict.kind).toBe("twin");
    expect(verdict.evidence.containmentLowerBound ?? 0).toBeGreaterThanOrEqual(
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

  test("the point estimate alone never proves containment", () => {
    // 108 of 128 slots: the estimate reads 0.915, its lower bound 0.87.
    const [left, right] = signaturePair(108);
    const verdict = compareTwinCandidates(
      cluster("1", { text: left }),
      cluster("2", { publisherSource: "U", text: right }),
    );
    expect(verdict.evidence.containment ?? 0).toBeGreaterThan(
      TWIN_THRESHOLDS.containment,
    );
    expect(verdict).toMatchObject({ kind: "refused", reason: "distinct-text" });
  });

  test("one publisher's two clusters need closer text than two publishers' copies", () => {
    // 120 of 128 slots: a lower bound between the two thresholds.
    const [left, right] = signaturePair(120);
    const across = compareTwinCandidates(
      cluster("1", { text: left }),
      cluster("2", { publisherSource: "U", text: right }),
    );
    expect(across.kind).toBe("twin");
    expect(across.evidence.containmentLowerBound ?? 1).toBeLessThan(
      TWIN_THRESHOLDS.sameSourceContainment,
    );
    expect(
      compareTwinCandidates(
        cluster("1", { text: left }),
        cluster("2", { text: right }),
      ),
    ).toMatchObject({
      evidence: { sameSource: true },
      reason: "distinct-text",
    });
    expect(
      compareTwinCandidates(
        cluster("1", { text: left }),
        cluster("2", { text: left }),
      ).kind,
    ).toBe("twin");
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
    const name = "Greater Peoria Airport Authority v. Civil Aeronautics Board";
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
            "Greater Rockford Airport Authority v. Civil Aeronautics Board",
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
        cluster("1", { caseName: "Harlan v. Okafor", text: LONG }),
        cluster("2", {
          caseName: "Chidi Okafor v. Ruth Harlan",
          publisherSource: "U",
          text: LONG,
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
          text: DENIED,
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

  test("an order-list page is not compared pair by pair", () => {
    const detection = detectCourtListenerTwins(
      Array.from({ length: TWIN_THRESHOLDS.maxBlockSize + 1 }, (_, index) =>
        cluster(String(index + 1), {
          caseName: `Petitioner ${String(index)} v. United States`,
          citationKeys: ["429us908"],
          courtFamily: "scotus",
          text: "Certiorari denied.",
        }),
      ),
    );
    expect(detection.refusedBlocks).toEqual([
      {
        citationKey: "429us908",
        courtFamily: "scotus",
        size: TWIN_THRESHOLDS.maxBlockSize + 1,
      },
    ]);
    expect(detection.refusedPairs).toEqual([]);
    expect(detection.groups).toEqual([]);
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
