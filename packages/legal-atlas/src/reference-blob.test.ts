import { Err, panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  decodeProvisionSelectionWire,
  encodeProvisionSelectionWire,
  MAX_STORED_SELECTION_BYTES,
} from "./provision-path-schema";
import {
  canonicalReferenceJson,
  captureReferenceCoordinateSnapshot,
  createDecisionReferenceBlob,
  decodeDecisionReferenceBlob,
  encodeDecisionReferenceBlob,
  REFERENCE_BLOB_MAX_BYTES,
} from "./reference-blob";
import type {
  DecisionReferenceBlob,
  ReferenceBlobIdentity,
  ReferenceBlobInput,
  ReferenceCoordinatePiece,
  ReferenceOccurrence,
  ReferenceSpan,
  ReferenceTarget,
} from "./reference-blob";

const valueOf = <T>(result: Result<T, unknown>): T =>
  result.isOk() ? result.value : panic("Expected valid reference data");
const article = {
  unit: "article",
  section: 3,
  sectionSuffix: null,
  subsection: null,
  letter: null,
  point: null,
  sentence: null,
  openEnded: false,
} as const;
const printed = "Podle čl. 3 nařízení (EU) 2016/679 a rozsudku 1 As 2/2026.";
const fixture = async (
  pieces: ReferenceCoordinatePiece[] = [
    { field: "body", pieceId: "anchor-p1", text: printed },
  ],
) => {
  const coordinates = valueOf(
    captureReferenceCoordinateSnapshot({
      normalizerRevision: 1,
      displayRevision: 1,
      context: { decisionDate: "2026-01-01", caseNumberType: "case-number" },
      pieces,
    }),
  );
  const strings: string[] = [];
  const stringRefs = new Map<string, number>();
  const string = (text: string): number => {
    const existing = stringRefs.get(text);
    if (existing !== undefined) {
      return existing;
    }
    const ref = strings.length;
    strings.push(text);
    stringRefs.set(text, ref);
    return ref;
  };
  const spans: ReferenceSpan[] = [];
  const spanRefs = new Map<string, number>();
  const span = (piece: number, start: number, end: number): number => {
    const source = pieces.at(piece) ?? panic("Missing piece");
    const key = JSON.stringify([piece, start, end]);
    const existing = spanRefs.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const ref = spans.length;
    spans.push([piece, start, end, string(source.text.slice(start, end))]);
    spanRefs.set(key, ref);
    return ref;
  };
  const identity: ReferenceBlobIdentity = {
    decisionId: "decision-1",
    sourceId: "cz-nss",
    country: "CZE",
    language: "cs",
    content: { type: "served-input", sha256: "1".repeat(64) },
    context: coordinates.context,
    extraction: { revision: "local/1", codeFingerprint: "2".repeat(64) },
    provenance: { type: "unavailable" },
  };
  const input: ReferenceBlobInput = {
    identity,
    coordinates,
    scope: "document",
    strings,
    spans,
    identities: [
      {
        type: "instrument",
        namespace: string("celex"),
        identifier: string("32016R0679"),
      },
      {
        type: "decision",
        namespace: string("cz-docket"),
        identifier: string("1 As 2/2026"),
        court: string("Nejvyšší správní soud"),
        docket: string("1 As 2/2026"),
        date: null,
      },
    ],
    occurrences: [],
    coverage: pieces.map(() => ({ type: "scanned" })),
  };
  const target = (): ReferenceTarget => ({
    kind: "provision",
    identity: { type: "determined", ref: 0 },
    path: { type: "eu", version: 1, reference: { ...article } },
    binding: { type: "unavailable", reason: "exporter-evidence-missing" },
    appliedVersion: { type: "not_stated" },
    placement: { type: "unavailable", reason: "token-evidence-missing" },
  });
  const occurrence = (
    piece: number,
    start: number,
    end: number,
  ): ReferenceOccurrence => {
    const text = pieces.at(piece)?.text ?? panic("Missing piece");
    const mention = span(piece, start, end);
    const tokens = [...text.slice(start, end).matchAll(/\S+/gu)].map((match) =>
      span(piece, start + match.index, start + match.index + match[0].length),
    );
    return {
      mention: [mention],
      tokens,
      targets: [target()],
      recognition: { type: "reference" },
      expansion: { type: "complete" },
    };
  };
  return { input, coordinates, string, span, target, occurrence };
};
const built = async (
  input: ReferenceBlobInput,
): Promise<DecisionReferenceBlob> =>
  valueOf(await createDecisionReferenceBlob(input));

const read = async (blob: unknown, coordinates?: unknown) =>
  decodeDecisionReferenceBlob(JSON.stringify(blob), coordinates);

const writerRefuses = async (
  writer:
    typeof encodeDecisionReferenceBlob | typeof createDecisionReferenceBlob,
  input: unknown,
): Promise<boolean> => {
  const result: unknown = await Reflect.apply(writer, undefined, [input]);
  return result instanceof Err && Result.isError(result);
};

test("canonicalization rejects unsupported data as values rather than panics", () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  const sparse: unknown[] = [];
  sparse.length = 1;
  let getterRead = false;
  const accessor = Object.defineProperty({}, "secret", {
    enumerable: true,
    get: () => {
      getterRead = true;
      return "unread";
    },
  });
  for (const value of [
    cyclic,
    accessor,
    new Date(0),
    Infinity,
    Number.NaN,
    1.5,
    undefined,
    [undefined],
    sparse,
  ]) {
    expect(canonicalReferenceJson(value).isErr()).toBe(true);
  }
  expect(getterRead).toBe(false);
  expect(valueOf(canonicalReferenceJson({ z: 1, a: { y: 2, x: 3 } }))).toBe(
    valueOf(canonicalReferenceJson({ a: { x: 3, y: 2 }, z: 1 })),
  );
  expect(valueOf(canonicalReferenceJson("\ud800"))).not.toBe(
    valueOf(canonicalReferenceJson("�")),
  );
});

test("compact span quotes preserve arbitrary raw UTF-16", async () => {
  await assertProperty(
    "compact span quotes preserve arbitrary raw UTF-16",
    fc.asyncProperty(
      fc.array(fc.constantFrom("ě", "😀", "e\u0301", "\ud800", "\n"), {
        minLength: 1,
        maxLength: 15,
      }),
      async (parts) => {
        const text = parts.join("");
        const f = await fixture([{ field: "body", pieceId: "unicode", text }]);
        const ref = f.span(0, 0, text.length);
        const occurrence = f.occurrence(0, 0, text.length);
        occurrence.tokens = [];
        f.input.occurrences.push(occurrence);
        const blob = await built(f.input);
        const span = blob.spans.at(ref) ?? panic("Missing span");
        expect(blob.strings.at(span[3])).toBe(text);
        expect(span[2]).toBe(text.length);
        expect(
          valueOf(await read(blob, f.coordinates)).coordinateVerification,
        ).toBe("anchored-coordinates-verified");
      },
    ),
    { numRuns: 20 },
  );
});

test("one mixed mention keeps target-specific instrument and structured decision evidence", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  const numberStart = printed.indexOf("2016/679");
  const docketStart = printed.indexOf("1 As 2/2026");
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  target.binding = {
    type: "number",
    spanRefs: [f.span(0, numberStart, numberStart + "2016/679".length)],
  };
  occurrence.targets.push({
    ...f.target(),
    kind: "decision",
    identity: { type: "determined", ref: 1 },
    path: { type: "none" },
    binding: {
      type: "decision-identity",
      courtSpanRefs: [],
      docketSpanRefs: [
        f.span(0, docketStart, docketStart + "1 As 2/2026".length),
      ],
      dateSpanRefs: [],
    },
  });
  f.input.occurrences.push(occurrence);
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.targets.map(({ kind }) => kind)).toEqual([
    "provision",
    "decision",
  ]);
  expect(
    blob.occurrences.at(0)?.targets.map(({ binding }) => binding.type),
  ).toEqual(["number", "decision-identity"]);
});

test("document scope retains cross-piece mention and lexical fragments without synthetic characters", async () => {
  const f = await fixture([
    { field: "body", pieceId: "p1", text: "naří" },
    { field: "body", pieceId: "p2", text: "zení" },
  ]);
  const refs = [f.span(0, 0, 4), f.span(1, 0, 4)];
  f.input.occurrences.push({
    mention: refs,
    tokens: refs,
    targets: [
      {
        ...f.target(),
        kind: "instrument",
        path: { type: "none" },
        placement: { type: "exact", tokenRefs: [0, 1] },
      },
    ],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  const blob = await built(f.input);
  expect(blob.spans.map((span) => blob.strings.at(span[3]))).toEqual([
    "naří",
    "zení",
  ]);
  expect(
    (
      await createDecisionReferenceBlob({ ...f.input, scope: "piece-local" })
    ).isErr(),
  ).toBe(true);
  const backwards = structuredClone(blob);
  const occurrence = backwards.occurrences.at(0) ?? panic("Missing occurrence");
  occurrence.mention.reverse();
  expect((await read(backwards, f.coordinates)).isErr()).toBe(true);
});

test("empty display is unavailable while scanned-zero and unavailable coverage remain distinct", async () => {
  expect(
    captureReferenceCoordinateSnapshot({
      normalizerRevision: 1,
      displayRevision: 1,
      context: { decisionDate: null, caseNumberType: "case-number" },
      pieces: [],
    }).isErr(),
  ).toBe(true);
  const f = await fixture([
    {
      field: "supplement-legal-sentence",
      pieceId: "supplement-legal-sentence:0",
      text: "Právní věta soudu.",
    },
  ]);
  const zero = await built(f.input);
  expect(zero.occurrences).toEqual([]);
  const unavailable = await built({
    ...f.input,
    coverage: [{ type: "unavailable", reason: "unsupported-language" }],
  });
  expect(unavailable.coverage).not.toEqual(zero.coverage);
  expect(
    valueOf(await encodeDecisionReferenceBlob(unavailable)).blobSha256,
  ).not.toBe(valueOf(await encodeDecisionReferenceBlob(zero)).blobSha256);
});

test("binding antecedents reject self, future tails and incompatible identities", async () => {
  const f = await fixture(
    [0, 1, 2].map((position) => ({
      field: "body",
      pieceId: `p${String(position)}`,
      text: printed,
    })),
  );
  const previous = f.occurrence(0, 0, printed.length);
  const current = f.occurrence(1, 0, printed.length);
  const target = current.targets.at(0) ?? panic("Missing current target");
  target.binding = {
    type: "carry-over",
    spanRefs: [...previous.mention],
    antecedent: { occurrence: 0, target: 0 },
  };
  f.input.occurrences = [previous, current];
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
  for (const occurrence of [1, 2]) {
    target.binding = {
      type: "carry-over",
      spanRefs: [...previous.mention],
      antecedent: { occurrence, target: 0 },
    };
    expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  }
  target.binding = {
    type: "carry-over",
    spanRefs: [...previous.mention],
    antecedent: { occurrence: 0, target: 0 },
  };
  previous.mention.push(f.span(2, 0, printed.length));
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  previous.mention.pop();
  const earlierTarget =
    previous.targets.at(0) ?? panic("Missing antecedent target");
  earlierTarget.identity = { type: "determined", ref: 1 };
  earlierTarget.kind = "decision";
  earlierTarget.path = { type: "none" };
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
});

test("applied temporal evidence remains target-specific and never becomes inferred decision date", async () => {
  const text = `${printed} ve znění ke dni 2020-01-01 a od 2021-01-01.`;
  const f = await fixture([{ field: "body", pieceId: "p1", text }]);
  const occurrence = f.occurrence(0, 0, printed.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  const evidence = ["2020-01-01", "2021-01-01"].map((date) => {
    const start = text.indexOf(date);
    return f.span(0, start, start + date.length);
  });
  const first = evidence.at(0) ?? panic("Missing date proof");
  const second = evidence.at(1) ?? panic("Missing date proof");
  target.appliedVersion = {
    type: "ambiguous_statements",
    statements: [
      {
        type: "stated_date",
        date: "2020-01-01",
        relation: "on",
        evidenceSpanRefs: [first],
      },
      {
        type: "stated_date",
        date: "2021-01-01",
        relation: "from",
        evidenceSpanRefs: [second],
      },
    ],
  };
  f.input.occurrences.push(occurrence);
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
  target.appliedVersion = {
    type: "stated_version",
    amendmentWorkIdentifier: f.string("89/2012 Sb."),
    evidenceSpanRefs: [first],
  };
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
  target.appliedVersion = {
    type: "stated_version",
    amendmentWorkIdentifier: 99_999,
    evidenceSpanRefs: [first],
  };
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  target.appliedVersion = { type: "unavailable", reason: "not-extracted" };
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
  target.appliedVersion = { type: "not_stated" };
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.targets.at(0)?.appliedVersion).toEqual({
    type: "not_stated",
  });
});

test("wire byte bounds precede parsing, and malformed coordinates or quotes are refused", async () => {
  const oversized = await decodeDecisionReferenceBlob(
    " ".repeat(REFERENCE_BLOB_MAX_BYTES + 1),
  );
  expect(oversized.isErr() ? oversized.error.reason : null).toBe("oversized");
  const multibyte = await decodeDecisionReferenceBlob(
    `"${"é".repeat(REFERENCE_BLOB_MAX_BYTES / 2)}"`,
  );
  expect(multibyte.isErr() ? multibyte.error.reason : null).toBe("oversized");
  expect(
    (await decodeDecisionReferenceBlob(new Uint8Array([0xff]))).isErr(),
  ).toBe(true);
  const f = await fixture();
  f.input.occurrences.push(f.occurrence(0, 0, printed.length));
  const blob = await built(f.input);
  const encoded = valueOf(await encodeDecisionReferenceBlob(blob));
  expect(
    (
      await decodeDecisionReferenceBlob(encoded.canonicalJson, f.coordinates)
    ).isOk(),
  ).toBe(true);
  for (const invalid of [
    { ...blob, coverage: [] },
    { ...blob, strings: [...blob.strings, ...blob.strings] },
    { ...blob, spans: [...blob.spans, ...blob.spans] },
    { ...blob, spans: [[0, 0, Infinity, 0]] },
    { ...blob, spans: [[0, 0, printed.length, 99_999]] },
    { ...blob, spans: [[0, 0, printed.length, 0, 1]] },
  ]) {
    expect((await read(invalid, f.coordinates)).isErr()).toBe(true);
  }
  const wrongQuote = structuredClone(blob);
  const mention = wrongQuote.spans.at(0) ?? panic("Missing mention");
  mention[3] = wrongQuote.strings.length;
  wrongQuote.strings.push("?".repeat(mention[2] - mention[1]));
  expect((await read(wrongQuote)).isOk()).toBe(true);
  expect((await read(wrongQuote, f.coordinates)).isErr()).toBe(true);
  const legacyId = structuredClone(blob);
  const piece = legacyId.pieces.at(0) ?? panic("Missing piece");
  piece.id = legacyId.strings.length;
  legacyId.strings.push("p1");
  expect((await read(legacyId, f.coordinates)).isErr()).toBe(true);
  const mutable = structuredClone(f.coordinates);
  const mutablePiece = mutable.pieces.at(0) ?? panic("Missing piece");
  mutablePiece.text = mutablePiece.text.replace("čl.", "§§§");
  expect((await read(blob, mutable)).isErr()).toBe(true);
});

test("reader verification has constant hash count at ten and one hundred mentions", async () => {
  const counts: number[] = [];
  for (const count of [10, 100]) {
    const text = Array.from({ length: count }, () => printed).join(" ");
    const f = await fixture([{ field: "body", pieceId: "p1", text }]);
    for (let position = 0; position < count; position += 1) {
      const start = position * (printed.length + 1);
      f.input.occurrences.push(f.occurrence(0, start, start + printed.length));
    }
    const blob = await built(f.input);
    const digestSpy = spyOn(crypto.subtle, "digest");
    try {
      expect((await read(blob, f.coordinates)).isOk()).toBe(true);
      counts.push(digestSpy.mock.calls.length);
    } finally {
      digestSpy.mockRestore();
    }
  }
  expect(counts).toEqual([1, 1]);
});

test("ordered containment handles large cross-piece fragmented mentions without synthetic joins", async () => {
  const pieces = Array.from({ length: 1000 }, (_, position) => ({
    field: "body" as const,
    pieceId: `fragment-${String(position)}`,
    text: "nařízení",
  }));
  const f = await fixture(pieces);
  const refs = pieces.map((piece, position) =>
    f.span(position, 0, piece.text.length),
  );
  f.input.occurrences.push({
    mention: refs,
    tokens: refs,
    targets: [{ ...f.target(), kind: "instrument", path: { type: "none" } }],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.mention.length).toBe(1000);
  expect((await read(blob, f.coordinates)).isOk()).toBe(true);
});

type DateWindowIdentity = Extract<
  ReferenceTarget["identity"],
  { type: "date-window" }
>;
const dateWindowFixture = async () => {
  const name = "občanského zákoníku";
  const text = `Podle § 3 ${name}.`;
  const f = await fixture([{ field: "body", pieceId: "civil", text }]);
  f.input.identities.splice(0, 1, {
    type: "instrument",
    namespace: f.string("CZE"),
    identifier: f.string("40/1964 Sb."),
  });
  f.input.identities.push({
    type: "instrument",
    namespace: f.string("CZE"),
    identifier: f.string("89/2012 Sb."),
  });
  const occurrence = f.occurrence(0, 0, text.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  const start = text.indexOf(name);
  target.identity = {
    type: "date-window",
    manner: "window",
    printedName: f.string(name),
    printedSpanRefs: [f.span(0, start, start + name.length)],
    candidates: [
      { ref: 0, citedUntil: "2014-01-01" },
      { ref: 2, citedFrom: "2014-01-01" },
    ],
    selection: { type: "selected", candidate: 1 },
  };
  target.path = {
    type: "national",
    wire: f.string(
      valueOf(
        encodeProvisionSelectionWire({
          unit: "section",
          section: 3,
          sectionSuffix: null,
          subsection: null,
          letter: null,
          point: null,
          sentence: null,
          openEnded: false,
        }),
      ),
    ),
  };
  target.binding = { type: "unavailable", reason: "identity-undetermined" };
  target.appliedVersion = { type: "unavailable", reason: "not-extracted" };
  f.input.occurrences.push(occurrence);
  return { ...f, target, name, text };
};

test("date-window identity retains the printed name, full candidate family and actual selection separately from edition", async () => {
  const f = await dateWindowFixture();
  const blob = await built(f.input);
  const identity = blob.occurrences.at(0)?.targets.at(0)?.identity;
  expect(identity).toEqual(f.target.identity);
  expect(identity?.type).toBe("date-window");
  expect(blob.occurrences.at(0)?.targets.at(0)?.appliedVersion).toEqual({
    type: "unavailable",
    reason: "not-extracted",
  });
  const encoded = valueOf(await encodeDecisionReferenceBlob(blob));
  const decoded = valueOf(
    await decodeDecisionReferenceBlob(encoded.canonicalJson, f.coordinates),
  );
  expect(decoded.model.occurrences.at(0)?.targets.at(0)?.identity).toEqual(
    identity,
  );
});

test("date-window manners bind the actual selection to context and window or open-default bounds", async () => {
  const bounded: DateWindowIdentity["candidates"] = [
    { ref: 0, citedUntil: "2014-01-01" },
    { ref: 2, citedFrom: "2014-01-01" },
  ];
  const withDefault = [{ ref: 0 }, { ref: 2, citedFrom: "2014-01-01" }];
  const selectedOld = { type: "selected", candidate: 0 } as const;
  const selectedNew = { type: "selected", candidate: 1 } as const;
  const unselected = { type: "unselected" } as const;
  for (const [decisionDate, candidates, manner, selection, valid] of [
    ["2013-12-31", bounded, "window", selectedOld, true],
    ["2014-01-01", bounded, "window", selectedOld, false],
    ["2013-12-31", bounded, "window", selectedNew, false],
    ["2014-01-01", bounded, "window", selectedNew, true],
    [null, bounded, "window", selectedNew, false],
    [null, bounded, null, unselected, true],
    ["2026-01-01", bounded, null, unselected, false],
    ["2026-01-01", withDefault, "default", selectedOld, true],
    [null, withDefault, "default", selectedOld, false],
    [null, withDefault, "default-undated", selectedOld, true],
    ["2026-01-01", withDefault, "default-undated", selectedOld, false],
    ["2026-01-01", withDefault, "window", selectedOld, false],
    ["2026-01-01", bounded, "default", selectedNew, false],
    [null, bounded, "default-undated", selectedNew, false],
    [null, withDefault, null, unselected, false],
    [null, bounded, "window", unselected, false],
    ["2026-01-01", withDefault, "default", unselected, false],
    [null, withDefault, "default-undated", unselected, false],
    [null, bounded, null, selectedOld, false],
    [
      "2026-01-01",
      bounded,
      "window",
      { type: "selected", candidate: 99_999 },
      false,
    ],
  ] as const) {
    const f = await dateWindowFixture();
    const blob = await built(f.input);
    const coordinates = {
      ...f.coordinates,
      context: { ...f.coordinates.context, decisionDate },
    };
    const raw = {
      ...blob,
      identity: {
        ...blob.identity,
        context: { ...blob.identity.context, decisionDate },
      },
      occurrences: blob.occurrences.map((entry) => ({
        ...entry,
        targets: entry.targets.map((target) => ({
          ...target,
          identity: { ...target.identity, manner, candidates, selection },
        })),
      })),
    };
    const result = await read(raw, coordinates);
    expect(result.isOk()).toBe(valid);
    if (result.isOk()) {
      const identity = result.value.model.occurrences
        .at(0)
        ?.targets.at(0)?.identity;
      if (
        identity?.type !== "date-window" ||
        f.target.identity.type !== "date-window"
      ) {
        panic("Expected date-window basis");
      }
      expect(identity.printedName).toBe(f.target.identity.printedName);
      expect(identity.printedSpanRefs).toEqual(
        f.target.identity.printedSpanRefs,
      );
      expect(identity.candidates).toEqual(candidates);
      expect(identity.manner).toBe(manner);
      expect(identity.selection).toEqual(selection);
    }
  }
});

test("an undated owner default remains selected and missing manner has no compatibility alias", async () => {
  const f = await dateWindowFixture();
  if (f.target.identity.type !== "date-window") {
    panic("Expected date-window basis");
  }
  f.target.identity = {
    type: "date-window",
    printedName: f.target.identity.printedName,
    printedSpanRefs: f.target.identity.printedSpanRefs,
    candidates: [{ ref: 0 }, { ref: 2, citedFrom: "2014-01-01" }],
    manner: "default-undated",
    selection: { type: "selected", candidate: 0 },
  };
  f.input.identity.context = {
    ...f.input.identity.context,
    decisionDate: null,
  };
  f.coordinates.context = { ...f.coordinates.context, decisionDate: null };
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.targets.at(0)?.identity).toEqual(
    f.target.identity,
  );
  const encoded = valueOf(await encodeDecisionReferenceBlob(blob));
  const decoded = valueOf(
    await decodeDecisionReferenceBlob(encoded.canonicalJson, f.coordinates),
  );
  expect(decoded.model.occurrences.at(0)?.targets.at(0)?.identity).toEqual(
    f.target.identity,
  );
  const withoutManner = encoded.canonicalJson.replace(
    '"manner":"default-undated",',
    "",
  );
  expect(withoutManner).not.toBe(encoded.canonicalJson);
  expect(
    (await decodeDecisionReferenceBlob(withoutManner, f.coordinates)).isErr(),
  ).toBe(true);
});

test("date-window receipts refuse missing identity or quote evidence, duplicate windows and invalid selections", async () => {
  for (const change of [
    (identity: DateWindowIdentity) => {
      identity.printedName = 99_999;
    },
    (identity: DateWindowIdentity) => {
      identity.printedSpanRefs = [99_999];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates.push({
        ...(identity.candidates.at(0) ?? panic("Missing candidate")),
      });
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [{ ref: 1 }];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [{ ref: 99_999 }];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [
        { ref: 0, citedFrom: "2014-01-01", citedUntil: "2014-01-01" },
      ];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [
        { ref: 0, citedFrom: "2015-01-01", citedUntil: "2014-01-01" },
      ];
    },
    (identity: DateWindowIdentity) => {
      identity.candidates = [{ ref: 0, citedFrom: "2014-99-99" }];
    },
    (identity: DateWindowIdentity) => {
      identity.selection = { type: "selected", candidate: 99_999 };
    },
  ]) {
    const f = await dateWindowFixture();
    if (f.target.identity.type !== "date-window") {
      panic("Expected date-window basis");
    }
    change(f.target.identity);
    expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  }
  const f = await dateWindowFixture();
  if (f.target.identity.type !== "date-window") {
    panic("Expected date-window basis");
  }
  f.target.identity.printedName = f.string("občanský zákoník");
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  f.target.identity.printedName = f.string(f.name);
  f.target.identity.candidates.push({
    ref: 0,
    citedFrom: "2000-01-01",
    citedUntil: "2010-01-01",
  });
  // The same act can have distinct windows; precedence is the owner's receipt.
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
});

test("date-window printed evidence supports cross-piece raw fragments without fabricated separators", async () => {
  const first = "Podle § 3 občanského";
  const second = "zákoníku.";
  const split = await fixture([
    { field: "body", pieceId: "first", text: first },
    { field: "body", pieceId: "second", text: second },
  ]);
  split.input.identities = [
    {
      type: "instrument",
      namespace: split.string("CZE"),
      identifier: split.string("40/1964 Sb."),
    },
    {
      type: "instrument",
      namespace: split.string("CZE"),
      identifier: split.string("89/2012 Sb."),
    },
  ];
  const refs = [
    split.span(0, 0, first.length),
    split.span(1, 0, second.length),
  ];
  const nameSpans = [
    split.span(0, first.indexOf("občanského"), first.length),
    split.span(1, 0, "zákoníku".length),
  ];
  split.input.occurrences.push({
    mention: refs,
    tokens: [],
    targets: [
      {
        ...split.target(),
        kind: "instrument",
        path: { type: "none" },
        identity: {
          type: "date-window",
          manner: "window",
          printedName: split.string("občanského\nzákoníku"),
          printedSpanRefs: nameSpans,
          candidates: [
            { ref: 0, citedUntil: "2014-01-01" },
            { ref: 1, citedFrom: "2014-01-01" },
          ],
          selection: { type: "selected", candidate: 1 },
        },
      },
    ],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  const blob = await built(split.input);
  expect((await read(blob, split.coordinates)).isOk()).toBe(true);
  expect(
    (
      await createDecisionReferenceBlob({
        ...split.input,
        scope: "piece-local",
      })
    ).isErr(),
  ).toBe(true);
  const target =
    split.input.occurrences.at(0)?.targets.at(0) ?? panic("Missing target");
  if (target.identity.type !== "date-window") {
    panic("Expected date-window basis");
  }
  target.identity.printedName = split.string("občanského x zákoníku");
  expect((await createDecisionReferenceBlob(split.input)).isErr()).toBe(true);
});

test("cross-piece printed names preserve literal fragments and only permit whitespace in outside-anchor gaps", async () => {
  for (const [quotes, name, valid] of [
    [["občanského", "zákoníku"], "občanského zákoníku", true],
    [["občanského", "zákoníku"], "občanského\nzákoníku", true],
    [["občanského", "zákoníku"], "občanskéhozákoníku", true],
    [["občanského", "zákoníku"], "občanského x zákoníku", false],
    [["občanského", "zá", "koníku"], "občanského zá koníku", true],
    [["občanského", "zá", "koníku"], "občanského koníku", false],
    [["abc", "bc"], "abc", false],
    [["a", " "], "a  ", true],
    [["a", " "], " a ", false],
    [[" ", "a"], "  a", true],
    [[" ", "a"], "a", false],
    [[" ", " "], "   ", true],
    [[" ", " "], " ", false],
    [["a", " ", "b"], "a \nb", true],
    [["a", " ", "b"], "a\nb", false],
    [["a", " b", " "], "a b  ", true],
  ] as const) {
    const f = await fixture(
      quotes.map((text, position) => ({
        field: "body" as const,
        pieceId: `name-${String(position)}`,
        text,
      })),
    );
    const refs = quotes.map((text, position) =>
      f.span(position, 0, text.length),
    );
    f.input.occurrences.push({
      mention: refs,
      tokens: [],
      targets: [
        {
          ...f.target(),
          kind: "instrument",
          path: { type: "none" },
          identity: {
            type: "date-window",
            manner: "default",
            printedName: f.string(name),
            printedSpanRefs: refs,
            candidates: [{ ref: 0 }],
            selection: { type: "selected", candidate: 0 },
          },
        },
      ],
      recognition: { type: "reference" },
      expansion: { type: "complete" },
    });
    const created = await createDecisionReferenceBlob(f.input);
    expect(created.isOk()).toBe(valid);
    if (created.isOk()) {
      const target = created.value.occurrences.at(0)?.targets.at(0);
      if (target?.identity.type !== "date-window") {
        panic("Missing date-window name");
      }
      expect(created.value.strings.at(target.identity.printedName)).toBe(name);
    }
  }
});

test("shared range tokens do not fabricate a span for the interior target or hide truncation", async () => {
  const text = "čl. 3 až 5";
  const f = await fixture([{ field: "body", pieceId: "range", text }]);
  const occurrence = f.occurrence(0, 0, text.length);
  occurrence.targets = [3, 4, 5].map((section, position) => ({
    ...f.target(),
    path: { type: "eu", version: 1, reference: { ...article, section } },
    placement:
      position === 1
        ? { type: "unprinted", reason: "range-interior" }
        : { type: "shared", tokenRefs: [0, position === 0 ? 1 : 3] },
  }));
  f.input.occurrences.push(occurrence);
  const full = await built(f.input);
  expect(full.occurrences.at(0)?.targets.at(1)?.placement).toEqual({
    type: "unprinted",
    reason: "range-interior",
  });
  occurrence.targets = occurrence.targets.slice(0, 1);
  occurrence.expansion = { type: "truncated", reason: "range-cap" };
  expect((await built(f.input)).occurrences.at(0)?.expansion).toEqual({
    type: "truncated",
    reason: "range-cap",
  });
});

test("recognition and coverage reasons remain finite while nonreferences retain evidence", async () => {
  const text = "3. Odůvodnění";
  const f = await fixture([{ field: "body", pieceId: "heading", text }]);
  const mention = f.span(0, 0, text.length);
  f.input.occurrences.push({
    mention: [mention],
    tokens: [],
    targets: [],
    recognition: {
      type: "not-a-reference",
      reason: "structural-label",
      ruleId: f.string("section-outline-label"),
      evidenceSpanRefs: [mention],
    },
    expansion: { type: "complete" },
  });
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.recognition.type).toBe("not-a-reference");
  const invalid = {
    ...blob,
    occurrences: blob.occurrences.map((occurrence) => ({
      ...occurrence,
      recognition: {
        type: "unsupported",
        reason: "arbitrary-label",
        printedSpanRefs: [mention],
      },
    })),
  };
  expect((await read(invalid, f.coordinates)).isErr()).toBe(true);
  expect(
    (
      await read(
        {
          ...blob,
          coverage: [{ type: "unavailable", reason: "arbitrary-label" }],
        },
        f.coordinates,
      )
    ).isErr(),
  ).toBe(true);
});

test("ambiguous printed titles retain candidates without an admitted guessed identity", async () => {
  const text = "Podle čl. 3 nařízení o ochraně osobních údajů.";
  const f = await fixture([{ field: "body", pieceId: "title", text }]);
  f.input.identities.push({
    type: "instrument",
    namespace: f.string("celex"),
    identifier: f.string("32018R1725"),
  });
  const occurrence = f.occurrence(0, 0, text.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  target.identity = {
    type: "ambiguous",
    candidateRefs: [0, 2],
    reason: "ambiguous-title",
    evidenceSpanRefs: [...occurrence.mention],
  };
  target.binding = { type: "unavailable", reason: "identity-undetermined" };
  f.input.occurrences.push(occurrence);
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.targets.at(0)?.identity).toEqual({
    type: "ambiguous",
    candidateRefs: [0, 2],
    reason: "ambiguous-title",
    evidenceSpanRefs: [...occurrence.mention],
  });
});

test("unknown path variants and owner selectors degrade one target while preserving original wire data", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  occurrence.targets.push({
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const known = await built(f.input);
  for (const path of [
    { type: "future-path", version: 2, opaque: 1.5 },
    { type: "eu", version: 2, reference: { ...article } },
    { type: "eu", version: 1, reference: { ...article, annex: "II" } },
    { type: "eu", version: 1, reference: { ...article, unit: "recital" } },
  ]) {
    const raw = {
      ...known,
      occurrences: known.occurrences.map((entry) => ({
        ...entry,
        targets: entry.targets.map((target, ordinal) =>
          ordinal === 0 ? { ...target, path } : target,
        ),
      })),
    };
    const originalJson = JSON.stringify(raw).replace(
      '"opaque":1.5',
      '"opaque":1.50',
    );
    const decoded = valueOf(
      await decodeDecisionReferenceBlob(originalJson, f.coordinates),
    );
    expect(decoded.originalJson).toBe(originalJson);
    expect(decoded.degradations).toEqual([
      { occurrence: 0, target: 0, reason: "path-variant-unknown" },
    ]);
    expect(decoded.model.occurrences.at(0)?.targets.at(0)?.path).toEqual({
      type: "unavailable",
      reason: "path-variant-unknown",
    });
    expect(decoded.model.occurrences.at(0)?.targets.at(0)?.kind).toBe(
      "instrument",
    );
    expect(decoded.model.occurrences.at(0)?.targets.at(1)).toEqual(
      known.occurrences.at(0)?.targets.at(1),
    );
    expect(
      await writerRefuses(encodeDecisionReferenceBlob, decoded.model),
    ).toBe(true);
    expect(await writerRefuses(encodeDecisionReferenceBlob, raw)).toBe(true);
  }
  const future = await read({ ...known, formatVersion: 2 }, f.coordinates);
  expect(future.isErr() ? future.error.reason : null).toBe(
    "format-version-unknown",
  );
});

test("national paths store only the exact owner envelope and preserve target-local decoder outcomes", async () => {
  const selection = {
    unit: "section",
    section: 3,
    sectionSuffix: null,
    subsection: null,
    letter: null,
    point: null,
    sentence: null,
    openEnded: false,
  } as const;
  const canonicalWire = valueOf(encodeProvisionSelectionWire(selection));
  expect(valueOf(decodeProvisionSelectionWire(canonicalWire))).toEqual(
    selection,
  );
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  const wireRef = f.string(canonicalWire);
  target.path = { type: "national", wire: wireRef };
  occurrence.targets.push({
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const blob = await built(f.input);
  const valid = valueOf(await read(blob, f.coordinates));
  expect(valid.degradations).toEqual([]);
  expect(valid.model.occurrences.at(0)?.targets.at(0)?.path).toEqual({
    type: "national",
    wire: wireRef,
  });
  expect(blob.strings.at(wireRef)).toBe(canonicalWire);
  for (const [wire, ownerReason, limitation] of [
    [
      canonicalWire.replace('"version":1', '"version":2'),
      "unknown-variant",
      "path-variant-unknown",
    ],
    [
      canonicalWire.replace('"kind":"section-path"', '"kind":"future-path"'),
      "unknown-variant",
      "path-variant-unknown",
    ],
    [
      canonicalWire
        .replace('"version":1', '"version":2')
        .replace('"openEnded":false', '"openEnded":false,"opaque":1.50'),
      "unknown-variant",
      "path-variant-unknown",
    ],
    [canonicalWire.replace('"section":3,', ""), "malformed", "path-malformed"],
    [
      canonicalWire.replace(
        '"openEnded":false',
        '"openEnded":false,"futureSelector":1.5',
      ),
      "malformed",
      "path-malformed",
    ],
    [
      canonicalWire.replace('"version":1,', '"version":1,"version":1,'),
      "malformed",
      "path-malformed",
    ],
    [` ${canonicalWire}`, "malformed", "path-malformed"],
    ["{", "malformed", "path-malformed"],
    ["x".repeat(MAX_STORED_SELECTION_BYTES + 1), "malformed", "path-malformed"],
  ] as const) {
    expect(wire).not.toBe(canonicalWire);
    const owner = decodeProvisionSelectionWire(wire);
    expect(owner.isErr() ? owner.error.reason : null).toBe(ownerReason);
    const changed = {
      ...blob,
      strings: blob.strings.map((value, ref) =>
        ref === wireRef ? wire : value,
      ),
    };
    const originalJson = JSON.stringify(changed);
    const decoded = valueOf(
      await decodeDecisionReferenceBlob(originalJson, f.coordinates),
    );
    expect(decoded.originalJson).toBe(originalJson);
    expect(decoded.degradations).toEqual([
      { occurrence: 0, target: 0, reason: limitation },
    ]);
    expect(decoded.model.occurrences.at(0)?.targets.at(0)?.path).toEqual({
      type: "unavailable",
      reason: limitation,
    });
    expect(decoded.model.occurrences.at(0)?.targets.at(1)).toEqual(
      blob.occurrences.at(0)?.targets.at(1),
    );
    expect((await encodeDecisionReferenceBlob(changed)).isErr()).toBe(true);
    expect(
      await writerRefuses(encodeDecisionReferenceBlob, decoded.model),
    ).toBe(true);
    const input = {
      ...f.input,
      strings: f.input.strings.map((value, ref) =>
        ref === wireRef ? wire : value,
      ),
    };
    expect((await createDecisionReferenceBlob(input)).isErr()).toBe(true);
  }
  const badRef = {
    ...blob,
    occurrences: blob.occurrences.map((entry) => ({
      ...entry,
      targets: entry.targets.map((item, ordinal) =>
        ordinal === 0
          ? { ...item, path: { type: "national", wire: 99_999 } }
          : item,
      ),
    })),
  };
  expect((await read(badRef, f.coordinates)).isErr()).toBe(true);
});

test("public entry boundaries return typed refusals for null and throwing property access", async () => {
  const hostile = new Proxy(
    {},
    {
      get: () => {
        throw new Error("unavailable property");
      },
      ownKeys: () => {
        throw new Error("unavailable keys");
      },
    },
  );
  const getter = Object.defineProperty({}, "coordinates", {
    get: () => {
      throw new Error("unavailable coordinates");
    },
  });
  for (const value of [null, hostile, getter]) {
    expect(captureReferenceCoordinateSnapshot(value).isErr()).toBe(true);
    expect(await writerRefuses(createDecisionReferenceBlob, value)).toBe(true);
    expect(await writerRefuses(encodeDecisionReferenceBlob, value)).toBe(true);
    expect((await decodeDecisionReferenceBlob(value)).isErr()).toBe(true);
  }
});

test("verification owns coordinate primitives before the asynchronous hash", async () => {
  const f = await fixture();
  f.input.occurrences.push(f.occurrence(0, 0, printed.length));
  const blob = await built(f.input);
  const external = structuredClone(f.coordinates);
  const operation = read(blob, external);
  const piece = external.pieces.at(0) ?? panic("Missing piece");
  piece.text = "x".repeat(piece.text.length);
  expect((await operation).isOk()).toBe(true);
  expect((await read(blob, external)).isErr()).toBe(true);
});

test("known outer integrity and context failures still refuse a blob containing a future path", async () => {
  const f = await fixture();
  f.input.occurrences.push(f.occurrence(0, 0, printed.length));
  const blob = await built(f.input);
  const raw = {
    ...blob,
    occurrences: blob.occurrences.map((entry) => ({
      ...entry,
      targets: entry.targets.map((target) => ({
        ...target,
        path: { type: "future", version: 3 },
      })),
    })),
  };
  const future = valueOf(await read(raw, f.coordinates));
  expect(future.degradations).toHaveLength(1);
  for (const invalid of [
    {
      ...raw,
      coordinates: {
        ...raw.coordinates,
        coordinateSpaceSha256: "0".repeat(64),
      },
    },
    { ...raw, spans: [[0, 0, printed.length + 1, 0]] },
    {
      ...raw,
      identities: [
        { type: "instrument", namespace: 99_999, identifier: 99_999 },
      ],
    },
    {
      ...raw,
      identity: {
        ...raw.identity,
        context: { ...raw.identity.context, decisionDate: "2025-01-01" },
      },
    },
  ]) {
    expect((await read(invalid, f.coordinates)).isErr()).toBe(true);
  }
});

test("an unknown decision passage remains decision-level without affecting another target", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  occurrence.targets.push({
    ...f.target(),
    kind: "decision",
    identity: { type: "determined", ref: 1 },
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const known = await built(f.input);
  const raw = {
    ...known,
    occurrences: known.occurrences.map((entry) => ({
      ...entry,
      targets: entry.targets.map((target, ordinal) =>
        ordinal === 1
          ? {
              ...target,
              path: { type: "decision-passage", version: 1, paragraph: 7 },
            }
          : target,
      ),
    })),
  };
  const decoded = valueOf(await read(raw, f.coordinates));
  expect(decoded.model.occurrences.at(0)?.targets.at(0)).toEqual(
    known.occurrences.at(0)?.targets.at(0),
  );
  expect(decoded.model.occurrences.at(0)?.targets.at(1)?.kind).toBe("decision");
  expect(decoded.model.occurrences.at(0)?.targets.at(1)?.path).toEqual({
    type: "unavailable",
    reason: "path-variant-unknown",
  });
});
