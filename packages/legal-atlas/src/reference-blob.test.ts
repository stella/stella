import { Err, Ok, panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import pathApi from "node:path";
import { pathToFileURL } from "node:url";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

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
  REFERENCE_BLOB_LIMITS,
  REFERENCE_BLOB_MAX_BYTES,
} from "./reference-blob";
import type {
  DecisionReferenceBlob,
  ReferenceBlobIdentity,
  ReferenceBlobInput,
  ReferenceBlobRead,
  ReferenceCoordinatePiece,
  ReferenceIdentity,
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
    scope: "piece-local",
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

const read = async (
  blob: unknown,
  coordinates?: unknown,
): Promise<ReferenceBlobRead> => {
  const canonical = canonicalReferenceJson(blob);
  if (canonical.isErr()) {
    return Result.err(canonical.error);
  }
  return await decodeDecisionReferenceBlob(canonical.value, coordinates);
};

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

test("array metadata retains canonical in-range indices without numeric coercion", () => {
  const values = Array.from({ length: 12 }, (_, position) => String(position));
  expect(valueOf(canonicalReferenceJson(values))).toBe(JSON.stringify(values));
  for (const key of ["01", "1e0", "-1", "4294967295"]) {
    const array = ["value"];
    Object.defineProperty(array, key, {
      enumerable: true,
      value: "metadata",
    });
    expect(canonicalReferenceJson(array).isErr()).toBe(true);
  }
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
        f.span(0, 0, text.length);
        const occurrence = f.occurrence(0, 0, text.length);
        occurrence.tokens = [];
        f.input.occurrences.push(occurrence);
        const blob = await built(f.input);
        const span =
          blob.spans.find(
            (item) => item[0] === 0 && item[1] === 0 && item[2] === text.length,
          ) ?? panic("Missing span");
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

test("piece-local scope refuses cross-piece mentions and metadata-to-body evidence", async () => {
  for (const field of ["body", "supplement-abstract"] as const) {
    const f = await fixture([
      { field, pieceId: "p1", text: "naří" },
      { field: "body", pieceId: "p2", text: "zení" },
    ]);
    const refs = [f.span(0, 0, 4), f.span(1, 0, 4)];
    f.input.occurrences.push({
      mention: refs,
      tokens: refs,
      targets: [{ ...f.target(), kind: "instrument", path: { type: "none" } }],
      recognition: { type: "reference" },
      expansion: { type: "complete" },
    });
    expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
    f.input.occurrences[0] = {
      ...f.occurrence(1, 0, 4),
      targets: [
        {
          ...f.target(),
          binding: {
            type: "number",
            spanRefs: [refs.at(0) ?? panic("Missing proof")],
          },
        },
      ],
    };
    expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  }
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

test("binding antecedents reject self, future tails, foreign pieces and incompatible identities", async () => {
  const text = [printed, printed, printed].join("\n");
  const f = await fixture([
    { field: "body", pieceId: "p1", text },
    { field: "supplement-abstract", pieceId: "other", text: printed },
  ]);
  const previous = f.occurrence(0, 0, printed.length);
  const current = f.occurrence(0, printed.length + 1, 2 * printed.length + 1);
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
  previous.mention.push(f.span(0, 2 * (printed.length + 1), text.length));
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  previous.mention.pop();
  target.binding.spanRefs = [f.span(1, 0, printed.length)];
  expect((await createDecisionReferenceBlob(f.input)).isErr()).toBe(true);
  target.binding.spanRefs = [...previous.mention];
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
  f.string("?".repeat(printed.length));
  f.string("p1");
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
  const mention =
    wrongQuote.spans.find(
      (span) => span[0] === 0 && span[1] === 0 && span[2] === printed.length,
    ) ?? panic("Missing mention");
  mention[3] = wrongQuote.strings.indexOf("?".repeat(printed.length));
  expect((await read(wrongQuote)).isOk()).toBe(true);
  expect((await read(wrongQuote, f.coordinates)).isErr()).toBe(true);
  const legacyId = structuredClone(blob);
  const piece = legacyId.pieces.at(0) ?? panic("Missing piece");
  piece.id = legacyId.strings.indexOf("p1");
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

test("ordered containment handles many piece-local fragments with a linear pointer", async () => {
  const count = 200;
  const word = "nařízení";
  const text = Array.from({ length: count }, () => word).join(" ");
  const f = await fixture([{ field: "body", pieceId: "fragmented", text }]);
  const refs = Array.from({ length: count }, (_, position) =>
    f.span(
      0,
      position * (word.length + 1),
      position * (word.length + 1) + word.length,
    ),
  );
  f.input.occurrences.push({
    mention: refs,
    tokens: refs,
    targets: [{ ...f.target(), kind: "instrument", path: { type: "none" } }],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.mention.length).toBe(count);
  expect((await read(blob, f.coordinates)).isOk()).toBe(true);
});

type DateWindowIdentity = Extract<
  ReferenceTarget["identity"],
  { type: "date-window" }
>;
type IdentityEvidenceTables = {
  strings: string[];
  identities: ReferenceIdentity[];
  spans: ReferenceSpan[];
};
const workIdentifierAt = (
  tables: IdentityEvidenceTables,
  ref: number,
): string => {
  const identity = tables.identities.at(ref);
  return identity
    ? (tables.strings.at(identity.identifier) ??
        panic("Missing work identifier"))
    : panic("Missing identity");
};
const canonicalWorkRef = (
  blob: DecisionReferenceBlob,
  identifier: string,
): number => {
  const ref = blob.identities.findIndex(
    (identity) =>
      identity.type === "instrument" &&
      blob.strings.at(identity.identifier) === identifier,
  );
  return ref === -1 ? panic("Missing canonical work") : ref;
};
const dateMeaning = (
  tables: IdentityEvidenceTables,
  identity: DateWindowIdentity,
) => ({
  type: identity.type,
  manner: identity.manner,
  name: tables.strings.at(identity.printedName),
  evidence: identity.printedSpanRefs.map((ref) => {
    const span = tables.spans.at(ref) ?? panic("Missing printed span");
    return [span[0], span[1], span[2], tables.strings.at(span[3])];
  }),
  candidates: identity.candidates.map((candidate) => [
    workIdentifierAt(tables, candidate.ref),
    candidate.citedFrom ?? null,
    candidate.citedUntil ?? null,
  ]),
  selection: identity.selection,
  singletonReason: identity.singletonReason,
});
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
  if (
    identity?.type !== "date-window" ||
    f.target.identity.type !== "date-window"
  ) {
    panic("Expected date-window identity");
  }
  expect(dateMeaning(blob, identity)).toEqual(
    dateMeaning(f.input, f.target.identity),
  );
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
  const withDefault: DateWindowIdentity["candidates"] = [
    { ref: 0 },
    { ref: 2, citedFrom: "2014-01-01" },
  ];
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
    ["2005-01-01", withDefault, "default", selectedOld, true],
    ["2026-01-01", withDefault, "default", selectedOld, false],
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
    const canonicalCandidates = candidates.map((candidate) => ({
      ...candidate,
      ref: canonicalWorkRef(blob, workIdentifierAt(f.input, candidate.ref)),
    }));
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
          identity: {
            ...target.identity,
            manner,
            candidates: canonicalCandidates,
            selection,
          },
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
      expect(blob.strings.at(identity.printedName)).toBe(f.name);
      expect(
        identity.printedSpanRefs.map((ref) => blob.spans.at(ref)?.slice(0, 3)),
      ).toEqual(
        f.target.identity.printedSpanRefs.map((ref) =>
          f.input.spans.at(ref)?.slice(0, 3),
        ),
      );
      expect(
        identity.candidates.map((candidate) => [
          workIdentifierAt(blob, candidate.ref),
          candidate.citedFrom ?? null,
          candidate.citedUntil ?? null,
        ]),
      ).toEqual(
        candidates.map((candidate) => [
          workIdentifierAt(f.input, candidate.ref),
          candidate.citedFrom ?? null,
          candidate.citedUntil ?? null,
        ]),
      );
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
  const canonicalIdentity = blob.occurrences.at(0)?.targets.at(0)?.identity;
  if (canonicalIdentity?.type !== "date-window") {
    panic("Missing default receipt");
  }
  expect(dateMeaning(blob, canonicalIdentity)).toEqual(
    dateMeaning(f.input, f.target.identity),
  );
  const encoded = valueOf(await encodeDecisionReferenceBlob(blob));
  const decoded = valueOf(
    await decodeDecisionReferenceBlob(encoded.canonicalJson, f.coordinates),
  );
  expect(decoded.model.occurrences.at(0)?.targets.at(0)?.identity).toEqual(
    canonicalIdentity,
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
  f.target.identity.candidates[0] = {
    ref: 0,
    citedFrom: "2000-01-01",
    citedUntil: "2014-01-01",
  };
  f.target.identity.candidates.push({
    ref: 0,
    citedFrom: "1900-01-01",
    citedUntil: "1999-01-01",
  });
  // The same act can have distinct windows; precedence is the owner's receipt.
  expect((await createDecisionReferenceBlob(f.input)).isOk()).toBe(true);
});

test("date-window evidence cannot cross pieces even when all individual quotes are valid", async () => {
  const split = await fixture([
    { field: "body", pieceId: "first", text: "občanského" },
    { field: "body", pieceId: "second", text: "zákoníku" },
  ]);
  split.input.identities.push({
    type: "instrument",
    namespace: split.string("celex"),
    identifier: split.string("32018R1725"),
  });
  const refs = [
    split.span(0, 0, "občanského".length),
    split.span(1, 0, "zákoníku".length),
  ];
  split.input.occurrences.push({
    mention: [refs.at(0) ?? panic("Missing mention")],
    tokens: [],
    targets: [
      {
        ...split.target(),
        kind: "instrument",
        path: { type: "none" },
        identity: {
          type: "date-window",
          manner: "default",
          printedName: split.string("občanského\nzákoníku"),
          printedSpanRefs: refs,
          candidates: [{ ref: 0 }, { ref: 2, citedUntil: "2000-01-01" }],
          selection: { type: "selected", candidate: 0 },
        },
      },
    ],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  expect((await createDecisionReferenceBlob(split.input)).isErr()).toBe(true);
});

test("piece-local printed names retain whole source whitespace and reject skipped nonwhitespace", async () => {
  for (const [source, name, quotes, positions, valid] of [
    [
      "A B",
      "A B",
      ["A", "B"],
      [
        [0, 1],
        [2, 3],
      ],
      true,
    ],
    [
      "A\nB",
      "A\nB",
      ["A", "B"],
      [
        [0, 1],
        [2, 3],
      ],
      true,
    ],
    [
      "A X B",
      "A B",
      ["A", "B"],
      [
        [0, 1],
        [4, 5],
      ],
      false,
    ],
    [
      "A X B",
      "A X B",
      ["A", "B"],
      [
        [0, 1],
        [4, 5],
      ],
      false,
    ],
    [
      "A  B",
      "A B",
      ["A", "B"],
      [
        [0, 1],
        [3, 4],
      ],
      false,
    ],
    [
      "A  ",
      "A  ",
      ["A", " "],
      [
        [0, 1],
        [2, 3],
      ],
      true,
    ],
    [
      "   ",
      "   ",
      [" ", " "],
      [
        [0, 1],
        [2, 3],
      ],
      true,
    ],
    [
      "abc",
      "abc",
      ["abc", "bc"],
      [
        [0, 3],
        [1, 3],
      ],
      false,
    ],
  ] as const) {
    const f = await fixture([{ field: "body", pieceId: "name", text: source }]);
    f.input.identities.push({
      type: "instrument",
      namespace: f.string("celex"),
      identifier: f.string("32018R1725"),
    });
    const refs = positions.map(([start, end], position) => {
      expect(source.slice(start, end)).toBe(
        quotes.at(position) ?? panic("Missing quote"),
      );
      return f.span(0, start, end);
    });
    f.input.occurrences.push({
      mention: [f.span(0, 0, source.length)],
      tokens: [],
      targets: [
        {
          ...f.target(),
          kind: "instrument",
          path: { type: "none" },
          identity: {
            type: "date-window",
            printedName: f.string(name),
            printedSpanRefs: refs,
            candidates: [{ ref: 0 }, { ref: 2, citedUntil: "2000-01-01" }],
            manner: "default",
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
      expect((await read(created.value, f.coordinates)).isOk()).toBe(true);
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
    candidateRefs: [
      canonicalWorkRef(blob, "32016R0679"),
      canonicalWorkRef(blob, "32018R1725"),
    ],
    reason: "ambiguous-title",
    evidenceSpanRefs:
      blob.occurrences.at(0)?.mention ?? panic("Missing mention"),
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
    { type: "future-path", version: 2 },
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
    const canonical = valueOf(canonicalReferenceJson(raw));
    const originalJson =
      path.type === "future-path"
        ? canonical.replace(
            '"path":{"type":"future-path","version":2}',
            '"path":{"opaque":1.5,"type":"future-path","version":2}',
          )
        : canonical;
    const decoded = valueOf(
      await decodeDecisionReferenceBlob(originalJson, f.coordinates),
    );
    expect(decoded.originalJson).toBe(originalJson);
    if (path.type === "future-path") {
      const noncanonicalNumber = await decodeDecisionReferenceBlob(
        originalJson.replace('"opaque":1.5', '"opaque":1.50'),
      );
      expect(
        noncanonicalNumber.isErr() ? noncanonicalNumber.error.reason : null,
      ).toBe("canonical");
    }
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

test("national paths store only exact owner envelopes and preserve target-local outcomes with canonical tables", async () => {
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
  const cases = [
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
  ] as const;
  const f = await fixture();
  for (const [wire] of cases) {
    f.string(wire);
  }
  const occurrence = f.occurrence(0, 0, printed.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  target.path = { type: "national", wire: f.string(canonicalWire) };
  occurrence.targets.push({
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const blob = await built(f.input);
  const canonicalPath = blob.occurrences.at(0)?.targets.at(0)?.path;
  if (canonicalPath?.type !== "national") {
    panic("Missing national wire");
  }
  expect(blob.strings.at(canonicalPath.wire)).toBe(canonicalWire);
  const valid = valueOf(await read(blob, f.coordinates));
  expect(valid.degradations).toEqual([]);
  expect(valid.model.occurrences.at(0)?.targets.at(0)?.path).toEqual(
    canonicalPath,
  );
  for (const [wire, ownerReason, limitation] of cases) {
    expect(wire).not.toBe(canonicalWire);
    const owner = decodeProvisionSelectionWire(wire);
    expect(owner.isErr() ? owner.error.reason : null).toBe(ownerReason);
    const changed = {
      ...blob,
      occurrences: blob.occurrences.map((entry) => ({
        ...entry,
        targets: entry.targets.map((item, ordinal) =>
          ordinal === 0
            ? {
                ...item,
                path: { type: "national", wire: blob.strings.indexOf(wire) },
              }
            : item,
        ),
      })),
    };
    const originalJson = valueOf(canonicalReferenceJson(changed));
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
    expect(await writerRefuses(encodeDecisionReferenceBlob, changed)).toBe(
      true,
    );
    expect(
      await writerRefuses(encodeDecisionReferenceBlob, decoded.model),
    ).toBe(true);
    const input = {
      ...f.input,
      occurrences: f.input.occurrences.map((entry) => ({
        ...entry,
        targets: entry.targets.map((item, ordinal) =>
          ordinal === 0
            ? {
                ...item,
                path: { type: "national", wire: f.input.strings.indexOf(wire) },
              }
            : item,
        ),
      })),
    };
    expect(await writerRefuses(createDecisionReferenceBlob, input)).toBe(true);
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

test("duplicate members at every depth and noncanonical bytes refuse before any reference is discarded", async () => {
  const f = await fixture();
  f.input.occurrences.push(f.occurrence(0, 0, printed.length));
  const blob = await built(f.input);
  const canonical = valueOf(
    await encodeDecisionReferenceBlob(blob),
  ).canonicalJson;
  const unordered = JSON.stringify(blob);
  expect(unordered).not.toBe(canonical);
  for (const text of [
    canonical.replace(
      '"formatVersion":1',
      '"formatVersion":2,"formatVersion":1',
    ),
    `${canonical.slice(0, -1)},"occurrences":[]}`,
    canonical.replace('"country":"CZE"', '"country":"CZE","country":"CZE"'),
    canonical.replace(
      '"country":"CZE"',
      () => String.raw`"country":"CZE","co\u0075ntry":"CZE"`,
    ),
    canonical.replace(
      '"scope":"piece-local"',
      () => String.raw`"scope":"piece\u002dlocal"`,
    ),
    ` ${canonical}`,
    `${canonical}\n`,
    unordered,
  ]) {
    expect(text).not.toBe(canonical);
    const result = await decodeDecisionReferenceBlob(text, f.coordinates);
    expect(result.isErr() ? result.error.reason : null).toBe("canonical");
  }
  for (const version of [2, 3]) {
    const result = await read(
      { ...blob, formatVersion: version },
      f.coordinates,
    );
    expect(result.isErr() ? result.error.reason : null).toBe(
      "format-version-unknown",
    );
  }
});

test("unknown scopes and semantic variants refuse the whole blob without widening path tolerance", async () => {
  const f = await dateWindowFixture();
  const blob = await built(f.input);
  for (const scope of ["document", "joined-body", "future-scope"]) {
    const result = await read({ ...blob, scope }, f.coordinates);
    expect(result.isErr() ? result.error.reason : null).toBe("scope-unknown");
    expect(
      await writerRefuses(createDecisionReferenceBlob, { ...f.input, scope }),
    ).toBe(true);
  }
  const unknownKind = {
    ...blob,
    occurrences: blob.occurrences.map((entry) => ({
      ...entry,
      targets: entry.targets.map((target) => ({
        ...target,
        kind: "future-kind",
      })),
    })),
  };
  const unknownManner = {
    ...blob,
    occurrences: blob.occurrences.map((entry) => ({
      ...entry,
      targets: entry.targets.map((target) => ({
        ...target,
        identity: { ...target.identity, manner: "future-manner" },
      })),
    })),
  };
  const unknownField = {
    ...blob,
    occurrences: blob.occurrences.map((entry) => ({
      ...entry,
      futureField: true,
    })),
  };
  for (const raw of [unknownKind, unknownManner, unknownField]) {
    const result = await read(raw, f.coordinates);
    expect(result.isErr() ? result.error.reason : null).toBe("shape");
  }
});

test("a bounded singleton requires its explicit observable reason and never permits a singleton default", async () => {
  for (const [
    decisionDate,
    candidates,
    singletonReason,
    manner,
    selection,
    valid,
  ] of [
    [
      "2026-01-01",
      [{ ref: 0, citedFrom: "1996-07-01" }],
      "single-bounded-candidate",
      "window",
      { type: "selected", candidate: 0 },
      true,
    ],
    [
      null,
      [{ ref: 0, citedFrom: "1996-07-01" }],
      "single-bounded-candidate",
      null,
      { type: "unselected" },
      true,
    ],
    [
      "2026-01-01",
      [{ ref: 0, citedFrom: "1996-07-01" }],
      undefined,
      "window",
      { type: "selected", candidate: 0 },
      false,
    ],
    [
      "2026-01-01",
      [{ ref: 0 }],
      "single-bounded-candidate",
      "default",
      { type: "selected", candidate: 0 },
      false,
    ],
    [
      null,
      [{ ref: 0 }],
      "single-bounded-candidate",
      "default-undated",
      { type: "selected", candidate: 0 },
      false,
    ],
  ] as const) {
    const f = await dateWindowFixture();
    const blob = await built(f.input);
    const canonicalCandidates = candidates.map((candidate) => ({
      ...candidate,
      ref: canonicalWorkRef(blob, workIdentifierAt(f.input, candidate.ref)),
    }));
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
          identity: {
            ...target.identity,
            candidates: canonicalCandidates,
            ...(singletonReason === undefined ? {} : { singletonReason }),
            manner,
            selection,
          },
        })),
      })),
    };
    const coordinates = {
      ...f.coordinates,
      context: { ...f.coordinates.context, decisionDate },
    };
    expect((await read(raw, coordinates)).isOk()).toBe(valid);
  }
});

test("overlapping bounded families, multiple defaults and default-over-bounded selections refuse", async () => {
  const f = await dateWindowFixture();
  const blob = await built(f.input);
  const oldRef = canonicalWorkRef(blob, "40/1964 Sb.");
  const newRef = canonicalWorkRef(blob, "89/2012 Sb.");
  for (const [candidates, manner, selected, singletonReason] of [
    [
      [
        { ref: oldRef, citedFrom: "2000-01-01", citedUntil: "2030-01-01" },
        { ref: newRef, citedFrom: "2010-01-01", citedUntil: "2040-01-01" },
      ],
      "window",
      0,
      undefined,
    ],
    [[{ ref: oldRef }, { ref: newRef }], "default", 0, undefined],
    [
      [{ ref: oldRef }, { ref: newRef, citedFrom: "2014-01-01" }],
      "default",
      0,
      undefined,
    ],
    [
      [
        { ref: oldRef, citedUntil: "2014-01-01" },
        { ref: newRef, citedFrom: "2014-01-01" },
      ],
      "window",
      1,
      "single-bounded-candidate",
    ],
  ] as const) {
    const raw = {
      ...blob,
      occurrences: blob.occurrences.map((entry) => ({
        ...entry,
        targets: entry.targets.map((target) => ({
          ...target,
          identity: {
            ...target.identity,
            candidates,
            manner,
            selection: { type: "selected", candidate: selected },
            ...(singletonReason === undefined ? {} : { singletonReason }),
          },
        })),
      })),
    };
    expect((await read(raw, f.coordinates)).isErr()).toBe(true);
  }
});

const splitNameFixture = async (text: string, name: string) => {
  const f = await fixture([{ field: "body", pieceId: "gap", text }]);
  f.input.identities.push({
    type: "instrument",
    namespace: f.string("celex"),
    identifier: f.string("32018R1725"),
  });
  const first = f.span(0, 0, 1);
  const last = f.span(0, text.length - 1, text.length);
  const target: ReferenceTarget = {
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
    identity: {
      type: "date-window",
      manner: "default",
      printedName: f.string(name),
      printedSpanRefs: [first, last],
      candidates: [{ ref: 0 }, { ref: 2, citedUntil: "2000-01-01" }],
      selection: { type: "selected", candidate: 0 },
    },
  };
  f.input.occurrences.push({
    mention: [first, last],
    tokens: [],
    targets: [target],
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  return { ...f, target };
};

test("anchored verification refuses A X B source gaps even when all individual quotes and the digest agree", async () => {
  const f = await splitNameFixture("A B", "A B");
  const valid = await built(f.input);
  const actual = valueOf(
    captureReferenceCoordinateSnapshot({
      ...f.coordinates,
      pieces: [{ field: "body", pieceId: "gap", text: "A X B" }],
    }),
  );
  const digestBlob = await built({
    ...f.input,
    coordinates: actual,
    strings: [],
    spans: [],
    identities: [],
    occurrences: [],
  });
  const forged = structuredClone(valid);
  forged.coordinates = digestBlob.coordinates;
  const piece = forged.pieces.at(0) ?? panic("Missing piece");
  piece.utf16Length = 5;
  const last =
    forged.spans.find((span) => forged.strings.at(span[3]) === "B") ??
    panic("Missing B quote");
  last[1] = 4;
  last[2] = 5;
  expect((await read(forged)).isOk()).toBe(true);
  const verified = await read(forged, actual);
  expect(verified.isErr() ? verified.error.reason : null).toBe("span");
  const direct = await splitNameFixture("A X B", "A B");
  expect((await createDecisionReferenceBlob(direct.input)).isErr()).toBe(true);
});

test("shared large names stay under the cumulative work budget through memoized evidence", async () => {
  const name = `A${" ".repeat(128 * 1024)}B`;
  const f = await splitNameFixture(name, name);
  const occurrence = f.input.occurrences.at(0) ?? panic("Missing occurrence");
  occurrence.targets = Array.from({ length: 512 }, () => f.target);
  const blob = await built(f.input);
  expect(blob.occurrences.at(0)?.targets.length).toBe(512);
  expect((await read(blob, f.coordinates)).isOk()).toBe(true);
  const excessive = {
    ...f.input,
    occurrences: [
      {
        ...occurrence,
        targets: Array.from(
          { length: REFERENCE_BLOB_LIMITS.targetsPerOccurrence + 1 },
          () => f.target,
        ),
      },
    ],
  };
  expect(await writerRefuses(createDecisionReferenceBlob, excessive)).toBe(
    true,
  );
});

test("raw scanner refuses oversized arrays before native parsing allocates their members", async () => {
  for (const [key, maximum] of [
    ["strings", REFERENCE_BLOB_LIMITS.strings],
    ["pieces", REFERENCE_BLOB_LIMITS.pieces],
    ["spans", REFERENCE_BLOB_LIMITS.spans],
    ["identities", REFERENCE_BLOB_LIMITS.identities],
    ["occurrences", REFERENCE_BLOB_LIMITS.occurrences],
    ["targets", REFERENCE_BLOB_LIMITS.targetsPerOccurrence],
    ["candidates", REFERENCE_BLOB_LIMITS.candidates],
    ["candidateRefs", REFERENCE_BLOB_LIMITS.candidates],
    ["mention", REFERENCE_BLOB_LIMITS.fragments],
    ["printedSpanRefs", REFERENCE_BLOB_LIMITS.fragments],
  ] as const) {
    const array = `[${Array.from({ length: maximum + 1 }, () => "0").join(",")}]`;
    const field = `"${key}":${array}`;
    let text = `{${field}}`;
    switch (key) {
      case "targets":
      case "mention":
        text = `{"occurrences":[{${field}}]}`;
        break;
      case "candidates":
      case "candidateRefs":
        text = `{"occurrences":[{"targets":[{"identity":{${field}}}]}]}`;
        break;
      case "identities":
      case "occurrences":
      case "pieces":
      case "spans":
      case "strings":
        break;
      case "printedSpanRefs":
        text = `{"occurrences":[{"targets":[{"path":{${field},"reason":"path-unsupported","type":"unsupported"}}]}]}`;
        break;
    }
    text = `{"formatVersion":1,${text.slice(1, -1)},"scope":"piece-local"}`;
    expect(text.length).toBeLessThan(REFERENCE_BLOB_MAX_BYTES);
    const parsing = spyOn(JSON, "parse");
    try {
      const result = await decodeDecisionReferenceBlob(text);
      expect(result.isErr() ? result.error.reason : null).toBe("oversized");
      expect(
        parsing.mock.calls.every(
          (args) =>
            typeof args.at(0) === "string" &&
            !String(args.at(0)).startsWith("{"),
        ),
      ).toBe(true);
    } finally {
      parsing.mockRestore();
    }
  }
});

test("writer node accounting includes object keys before constructing a container", async () => {
  const f = await fixture([
    { field: "body", pieceId: "node-limit", text: "x".repeat(40) },
  ]);
  const target: ReferenceTarget = {
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  };
  f.input.occurrences = Array.from({ length: 40 }, (_, ordinal) => ({
    mention: [f.span(0, ordinal, ordinal + 1)],
    tokens: [],
    targets: Array.from({ length: 1000 }, () => target),
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  }));
  expect(new TextEncoder().encode(JSON.stringify(f.input)).length).toBeLessThan(
    REFERENCE_BLOB_MAX_BYTES,
  );
  const result = await createDecisionReferenceBlob(f.input);
  expect(result.isErr() ? result.error.reason : null).toBe("oversized");
  const under = await fixture();
  under.input.occurrences.push(under.occurrence(0, 0, printed.length));
  const valid = await built(under.input);
  const encoded = valueOf(await encodeDecisionReferenceBlob(valid));
  expect(
    (
      await decodeDecisionReferenceBlob(
        encoded.canonicalJson,
        under.coordinates,
      )
    ).isOk(),
  ).toBe(true);
});

test("prospective piece and string nodes refuse before coordinate hashing", async () => {
  const pieces: ReferenceCoordinatePiece[] = Array.from(
    { length: 16_000 },
    (_, position) => ({
      field: "body",
      pieceId: `node-piece-${position}`,
      text: position === 0 ? "x".repeat(30) : "",
    }),
  );
  const f = await fixture(pieces);
  const target: ReferenceTarget = {
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  };
  f.input.occurrences = Array.from({ length: 30 }, (_, ordinal) => ({
    mention: [f.span(0, ordinal, ordinal + 1)],
    tokens: [],
    targets: Array.from({ length: 1000 }, () => target),
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  }));
  const hashing = spyOn(crypto.subtle, "digest");
  try {
    const result = await createDecisionReferenceBlob(f.input);
    expect(result.isErr() ? result.error.reason : null).toBe("oversized");
    expect(hashing).toHaveBeenCalledTimes(0);
  } finally {
    hashing.mockRestore();
  }
});

test("imported EU schema transforms cannot change known wire data during decoding", async () => {
  const f = await fixture();
  f.input.occurrences.push(f.occurrence(0, 0, printed.length));
  const known = await built(f.input);
  for (const futureSibling of [false, true]) {
    const raw = structuredClone(known);
    const occurrence = raw.occurrences.at(0) ?? panic("Missing occurrence");
    const target = occurrence.targets.at(0) ?? panic("Missing target");
    if (target.path.type !== "eu") {
      panic("Expected EU path");
    }
    target.path.reference.letter = "e\u0301";
    if (futureSibling) {
      occurrence.targets.push({
        ...target,
        path: { type: "none" },
        kind: "instrument",
      });
    }
    const canonical = valueOf(canonicalReferenceJson(raw));
    const wire = futureSibling
      ? canonical.replace(
          '"path":{"type":"none"}',
          '"path":{"type":"future-path","version":2}',
        )
      : canonical;
    const decoded = await decodeDecisionReferenceBlob(wire);
    expect(decoded.isErr() ? decoded.error.reason : null).toBe("canonical");
    target.path.reference.letter = "é";
    const normalized = valueOf(canonicalReferenceJson(raw));
    const acceptedWire = futureSibling
      ? normalized.replace(
          '"path":{"type":"none"}',
          '"path":{"type":"future-path","version":2}',
        )
      : normalized;
    const accepted = valueOf(await decodeDecisionReferenceBlob(acceptedWire));
    expect(accepted.originalJson).toBe(acceptedWire);
    expect(accepted.degradations.length).toBe(futureSibling ? 1 : 0);
  }
});

const workBoundaryBlob = async (spaces: number, evidenceVariants: number) => {
  const smallName = `A${" ".repeat(evidenceVariants)}B`;
  const f = await fixture([
    { field: "body", pieceId: "work-boundary", text: smallName },
  ]);
  const first = f.span(0, 0, 1);
  const last = f.span(0, smallName.length - 1, smallName.length);
  const name = f.string(smallName);
  const targets: ReferenceTarget[] = Array.from(
    { length: evidenceVariants },
    (_, variant) => ({
      ...f.target(),
      kind: "instrument",
      path: { type: "none" },
      identity: {
        type: "date-window",
        manner: "window",
        printedName: name,
        printedSpanRefs: [first, f.span(0, 1, variant + 2), last],
        candidates: [{ ref: 0, citedFrom: "2000-01-01" }],
        singletonReason: "single-bounded-candidate",
        selection: { type: "selected", candidate: 0 },
      },
    }),
  );
  f.input.occurrences.push({
    mention: [first],
    tokens: [],
    targets,
    recognition: { type: "reference" },
    expansion: { type: "complete" },
  });
  const blob = await built(f.input);
  const target = blob.occurrences.at(0)?.targets.at(0);
  if (target?.identity.type !== "date-window") {
    panic("Expected date-window target");
  }
  const fullName = `A${" ".repeat(spaces)}B`;
  blob.strings[target.identity.printedName] = fullName;
  const piece = blob.pieces.at(0) ?? panic("Missing piece");
  piece.utf16Length = fullName.length;
  const lastSpan =
    blob.spans.find((span) => blob.strings.at(span[3]) === "B") ??
    panic("Missing last quote");
  lastSpan[1] = fullName.length - 1;
  lastSpan[2] = fullName.length;
  const actual = await fixture([
    { field: "body", pieceId: "work-boundary", text: fullName },
  ]);
  const actualHeader = await built(actual.input);
  blob.coordinates = actualHeader.coordinates;
  return { blob, coordinates: actual.coordinates };
};

const inputFor = (
  blob: DecisionReferenceBlob,
  coordinates: ReferenceBlobInput["coordinates"],
): ReferenceBlobInput => ({
  identity: blob.identity,
  scope: blob.scope,
  strings: blob.strings,
  spans: blob.spans,
  identities: blob.identities,
  occurrences: blob.occurrences,
  coverage: blob.coverage,
  coordinates,
});
const assertExactWireCapCells = async () => {
  for (const normalize of [false, true]) {
    const text = normalize ? printed : "X";
    const f = await fixture([{ field: "body", pieceId: "0", text }]);
    if (normalize) {
      const occurrence = f.occurrence(0, 0, text.length);
      const target = occurrence.targets.at(0) ?? panic("Missing target");
      if (target.path.type !== "eu") {
        panic("Missing EU path");
      }
      target.path.reference.letter = "é";
      f.input.occurrences.push(occurrence);
    } else {
      f.input.strings = [];
      f.input.identities = [];
    }
    const baseline = await built(f.input);
    const pieceId = baseline.pieces.at(0)?.id;
    if (!normalize) {
      expect(pieceId).toBe(0);
    }
    expect(
      pieceId === undefined ? undefined : baseline.strings.at(pieceId),
    ).toBe("0");
    expect(baseline.pieces.at(0)?.utf16Length).toBe(text.length);
    // Keep the padding after every existing interned value; readers check order.
    const paddingPrefix = "\uffff";
    expect(baseline.strings.every((value) => value < paddingPrefix)).toBe(true);
    const seed = {
      ...baseline,
      strings: [...baseline.strings, `${paddingPrefix}z`],
    };
    const overhead =
      new TextEncoder().encode(valueOf(canonicalReferenceJson(seed))).length -
      1;
    for (const delta of [-1, 0, 1]) {
      const blob = {
        ...seed,
        strings: [
          ...baseline.strings,
          `${paddingPrefix}${"z".repeat(REFERENCE_BLOB_MAX_BYTES - overhead + delta)}`,
        ],
      };
      const canonical = canonicalReferenceJson(blob);
      if (canonical.isErr()) {
        expect(canonical.error.reason).toBe("oversized");
      }
      const wire = canonical.isOk() ? canonical.value : JSON.stringify(blob);
      expect(new TextEncoder().encode(wire).length).toBe(
        REFERENCE_BLOB_MAX_BYTES + delta,
      );
      const writer = normalize
        ? {
            ...blob,
            occurrences: blob.occurrences.map((entry) => ({
              ...entry,
              targets: entry.targets.map((target) =>
                target.path.type === "eu"
                  ? {
                      ...target,
                      path: {
                        ...target.path,
                        reference: {
                          ...target.path.reference,
                          letter: "e\u0301",
                        },
                      },
                    }
                  : target,
              ),
            })),
          }
        : blob;
      if (normalize) {
        expect(valueOf(canonicalReferenceJson({ letter: "e\u0301" }))).not.toBe(
          valueOf(canonicalReferenceJson({ letter: "é" })),
        );
      }
      const created = await createDecisionReferenceBlob(
        inputFor(writer, f.coordinates),
      );
      const encoded = await encodeDecisionReferenceBlob(writer);
      const structural = await decodeDecisionReferenceBlob(wire);
      const verified = await decodeDecisionReferenceBlob(wire, f.coordinates);
      const expected = delta <= 0 ? "accepted" : "oversized";
      expect(
        [created, encoded, structural, verified].map((result) =>
          result.isOk() ? "accepted" : result.error.reason,
        ),
      ).toEqual([expected, expected, expected, expected]);
      if (created.isOk() && encoded.isOk()) {
        expect(valueOf(canonicalReferenceJson(created.value))).toBe(wire);
        expect(encoded.value.canonicalJson).toBe(wire);
      }
    }
  }
};

// timeout: The 12 MiB fixture exercises several bounded serialization and validation passes.
test("writer and both reader modes reserve the same source work at the name boundary", async () => {
  const { blob, coordinates } = await workBoundaryBlob(12 * 1024 * 1024, 4);
  const encoded = await encodeDecisionReferenceBlob(blob);
  expect(encoded.isErr() ? encoded.error.reason : null).toBe("oversized");
  const canonical = valueOf(canonicalReferenceJson(blob));
  for (const actual of [undefined, coordinates]) {
    const decoded = await decodeDecisionReferenceBlob(canonical, actual);
    expect(decoded.isErr() ? decoded.error.reason : null).toBe("oversized");
  }
}, 30_000);

// timeout: The property steps multi-megabyte models across the work boundary in all four modes.
test(
  "creation encoding and both readers agree across the charged-work boundary",
  async () => {
    await assertProperty(
      "creation encoding and both readers agree across the charged-work boundary",
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: -4096, max: 4096 }),
        async (variants, jitter) => {
          // One string scan plus matching and two reserved source passes per
          // evidence variant determine the large-name boundary; fixed overhead
          // falls within the one-MiB steps on either side.
          const boundary = Math.floor(
            REFERENCE_BLOB_LIMITS.workUnits / (1 + 3 * variants),
          );
          let accepted = false;
          let refused = false;
          for (const step of [-2, -1, 0, 1]) {
            const spaces = boundary + step * 1024 * 1024 + jitter;
            const { blob, coordinates } = await workBoundaryBlob(
              spaces,
              variants,
            );
            const canonical = canonicalReferenceJson(blob);
            if (canonical.isErr()) {
              expect(canonical.error.reason).toBe("oversized");
            }
            // Oversized cases still exercise decoder admission on actual bytes.
            const wire = canonical.isOk()
              ? canonical.value
              : JSON.stringify(blob);
            const created = await createDecisionReferenceBlob(
              inputFor(blob, coordinates),
            );
            const encoded = await encodeDecisionReferenceBlob(blob);
            const structural = await decodeDecisionReferenceBlob(wire);
            const verified = await decodeDecisionReferenceBlob(
              wire,
              coordinates,
            );
            const outcomes = [created, encoded, structural, verified].map(
              (result) => (result.isOk() ? "accepted" : result.error.reason),
            );
            const answer = encoded.isOk() ? "accepted" : "oversized";
            expect(outcomes).toEqual([answer, answer, answer, answer]);
            accepted ||= encoded.isOk();
            refused ||= encoded.isErr();
            if (created.isOk() && encoded.isOk()) {
              expect(valueOf(canonicalReferenceJson(created.value))).toBe(
                encoded.value.canonicalJson,
              );
            }
          }
          expect(accepted).toBe(true);
          expect(refused).toBe(true);
          // This pinned generated cell exercises exact byte-cap boundaries too.
          if (variants === 1 && jitter === 0) {
            await assertExactWireCapCells();
          }
        },
      ),
      {
        numRuns: 3,
        examples: [
          [1, 0],
          [2, 0],
          [4, 0],
        ],
      },
    );
  },
  propertyTestTimeout(60_000),
);

test("calendar dates reject nonexistent days at every reference date boundary without normalization", async () => {
  const f = await dateWindowFixture();
  if (f.target.identity.type !== "date-window") {
    panic("Expected date-window identity");
  }
  const old =
    f.target.identity.candidates.at(0) ?? panic("Missing old candidate");
  const current =
    f.target.identity.candidates.at(1) ?? panic("Missing current candidate");
  old.citedUntil = "1900-01-01";
  current.citedFrom = "1900-01-01";
  const baseline = await built(f.input);
  const setDates: ((blob: DecisionReferenceBlob, date: string) => void)[] = [
    (blob, date) => {
      blob.identity.context.decisionDate = date;
    },
    (blob, date) => {
      const identity = blob.identities.find(
        (entry) => entry.type === "decision",
      );
      if (identity === undefined) {
        panic("Missing decision identity");
      }
      identity.date = date;
    },
    (blob, date) => {
      const identity = blob.occurrences.at(0)?.targets.at(0)?.identity;
      if (identity?.type !== "date-window") {
        panic("Expected date-window identity");
      }
      const candidate =
        identity.candidates.at(1) ?? panic("Missing current candidate");
      blob.identity.context.decisionDate = "2101-01-01";
      candidate.citedFrom = date;
    },
    (blob, date) => {
      const identity = blob.occurrences.at(0)?.targets.at(0)?.identity;
      if (identity?.type !== "date-window") {
        panic("Expected date-window identity");
      }
      const candidate =
        identity.candidates.at(1) ?? panic("Missing current candidate");
      blob.identity.context.decisionDate = "1900-01-01";
      candidate.citedUntil = date;
    },
    (blob, date) => {
      const occurrence = blob.occurrences.at(0) ?? panic("Missing occurrence");
      const target = occurrence.targets.at(0) ?? panic("Missing target");
      target.appliedVersion = {
        type: "stated_date",
        date,
        relation: "on",
        evidenceSpanRefs: occurrence.mention,
      };
    },
  ];
  for (const [date, exists] of [
    ["2026-06-31", false],
    ["2026-02-29", false],
    ["1900-02-29", false],
    ["2100-02-29", false],
    ["2000-02-29", true],
    ["2024-02-29", true],
  ] as const) {
    for (const setDate of setDates) {
      const blob = structuredClone(baseline);
      setDate(blob, date);
      const encoded = await encodeDecisionReferenceBlob(blob);
      expect(encoded.isOk()).toBe(exists);
      const originalJson = valueOf(canonicalReferenceJson(blob));
      const decoded = await decodeDecisionReferenceBlob(originalJson);
      expect(decoded.isOk()).toBe(exists);
      if (!exists) {
        expect(encoded.isErr() ? encoded.error.reason : null).toBe("shape");
        expect(decoded.isErr() ? decoded.error.reason : null).toBe("shape");
      } else {
        expect(valueOf(decoded).originalJson).toBe(originalJson);
        expect(originalJson).toContain(date);
      }
    }
  }
});

test("opaque future paths retain their siblings without borrowing known-array caps", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  occurrence.targets.push({
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const known = await built(f.input);
  const first =
    known.occurrences.at(0)?.targets.at(0) ?? panic("Missing target");
  const original = valueOf(canonicalReferenceJson(known));
  const path = valueOf(canonicalReferenceJson(first.path));
  // External future-writer JSON is canonical; its nested names are opaque here.
  const future = {
    candidates: Array.from(
      { length: REFERENCE_BLOB_LIMITS.candidates + 1 },
      () => 0,
    ),
    nested: {
      mention: Array.from(
        { length: REFERENCE_BLOB_LIMITS.fragments + 1 },
        () => 0,
      ),
      targets: Array.from(
        { length: REFERENCE_BLOB_LIMITS.targetsPerOccurrence + 1 },
        () => null,
      ),
    },
    printedSpanRefs: Array.from(
      { length: REFERENCE_BLOB_LIMITS.fragments + 1 },
      () => 0,
    ),
    type: "future-path",
    version: 2,
  };
  const wire = original.replace(
    `"path":${path}`,
    () => `"path":${JSON.stringify(future)}`,
  );
  expect(wire).not.toBe(original);
  for (const coordinates of [undefined, f.coordinates]) {
    const decoded = valueOf(
      await decodeDecisionReferenceBlob(wire, coordinates),
    );
    expect(decoded.originalJson).toBe(wire);
    expect(decoded.degradations).toEqual([
      { occurrence: 0, target: 0, reason: "path-variant-unknown" },
    ]);
    expect(decoded.model.occurrences.at(0)?.targets.at(1)).toEqual(
      known.occurrences.at(0)?.targets.at(1),
    );
  }
  expect(valueOf(canonicalReferenceJson(JSON.parse(wire)))).toBe(wire);
  let nested: object = {};
  for (let depth = 0; depth <= REFERENCE_BLOB_LIMITS.depth; depth += 1) {
    nested = { nested };
  }
  const deep = original.replace(
    `"path":${path}`,
    () =>
      `"path":${JSON.stringify({ nested, type: "future-path", version: 2 })}`,
  );
  const refused = await decodeDecisionReferenceBlob(deep);
  expect(refused.isErr() ? refused.error.reason : null).toBe("oversized");
});

const capRefusalFixtures = async () => {
  const f = await dateWindowFixture();
  const known = await built(f.input);
  const occurrence = known.occurrences.at(0) ?? panic("Missing occurrence");
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  if (target.identity.type !== "date-window") {
    panic("Missing date-window family");
  }
  const candidate =
    target.identity.candidates.at(0) ?? panic("Missing candidate");
  const span = occurrence.mention.at(0) ?? panic("Missing span");
  const entries: ReferenceOccurrence[] = [
    {
      ...occurrence,
      targets: [
        {
          ...target,
          identity: {
            ...target.identity,
            candidates: Array.from(
              { length: REFERENCE_BLOB_LIMITS.candidates + 1 },
              () => candidate,
            ),
          },
        },
      ],
    },
    {
      ...occurrence,
      mention: Array.from(
        { length: REFERENCE_BLOB_LIMITS.fragments + 1 },
        () => span,
      ),
    },
    {
      ...occurrence,
      targets: [
        {
          ...target,
          binding: {
            type: "number",
            spanRefs: Array.from(
              { length: REFERENCE_BLOB_LIMITS.fragments + 1 },
              () => span,
            ),
          },
        },
      ],
    },
  ];
  return {
    control: known,
    inputs: entries.map((entry) => ({ ...known, occurrences: [entry] })),
  };
};
type CapEncoder = (input: DecisionReferenceBlob) => Promise<unknown>;
const capWriterReason = async (
  writer: CapEncoder,
  input: DecisionReferenceBlob,
): Promise<string> => {
  const result = await writer(input);
  if (result instanceof Ok) {
    return "accepted";
  }
  if (!(result instanceof Err)) {
    panic("Expected an encoder Result");
  }
  const error: unknown = result.error;
  if (
    typeof error !== "object" ||
    error === null ||
    !("reason" in error) ||
    typeof error.reason !== "string"
  ) {
    panic("Expected a typed encoder refusal");
  }
  return error.reason;
};
const capWriterOutcomes = async (
  writer: CapEncoder,
  inputs: DecisionReferenceBlob[],
): Promise<string[]> => {
  const outcomes: string[] = [];
  for (const input of inputs) {
    outcomes.push(await capWriterReason(writer, input));
  }
  return outcomes;
};
const assertOversizedCapOutcome = (outcome: string | undefined): void => {
  expect(outcome).toBe("oversized");
};

test("known candidate and fragment locations retain their own array limits", async () => {
  const { inputs } = await capRefusalFixtures();
  const writerOutcomes = await capWriterOutcomes(
    encodeDecisionReferenceBlob,
    inputs,
  );
  const decoderOutcomes: string[] = [];
  for (const raw of inputs) {
    const decoded = await decodeDecisionReferenceBlob(JSON.stringify(raw));
    decoderOutcomes.push(decoded.isErr() ? decoded.error.reason : "accepted");
  }
  expect(writerOutcomes).toHaveLength(3);
  for (const outcome of writerOutcomes) {
    assertOversizedCapOutcome(outcome);
  }
  expect(decoderOutcomes).toEqual(["oversized", "oversized", "oversized"]);
});

test("known path-kind compatibility is unchanged by selector validity", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  occurrence.targets.push({
    ...f.target(),
    kind: "instrument",
    path: { type: "none" },
  });
  f.input.occurrences.push(occurrence);
  const known = await built(f.input);
  const decision = known.identities.findIndex(
    (entry) => entry.type === "decision",
  );
  const first =
    known.occurrences.at(0)?.targets.at(0) ?? panic("Missing target");
  if (decision === -1 || first.identity.type !== "determined") {
    panic("Missing identities");
  }
  const instrument = first.identity.ref;
  for (const kind of ["provision", "instrument", "decision"] as const) {
    for (const selector of [article, { ...article, unit: "recital" }]) {
      const target = {
        ...first,
        kind,
        identity: {
          type: "determined",
          ref: kind === "decision" ? decision : instrument,
        },
        path: { type: "eu", version: 1, reference: selector },
      };
      const raw = {
        ...known,
        occurrences: known.occurrences.map((entry) => ({
          ...entry,
          targets: [target, ...entry.targets.slice(1)],
        })),
      };
      const decoded = await decodeDecisionReferenceBlob(
        valueOf(canonicalReferenceJson(raw)),
        f.coordinates,
      );
      if (kind === "provision") {
        expect(decoded.isOk()).toBe(true);
        const decodedBlob = valueOf(decoded);
        expect(decodedBlob.degradations.length).toBe(
          selector.unit === "article" ? 0 : 1,
        );
        expect(decodedBlob.model.occurrences.at(0)?.targets.at(1)).toEqual(
          known.occurrences.at(0)?.targets.at(1),
        );
      } else {
        expect(decoded.isErr() ? decoded.error.reason : null).toBe("target");
        const allowed = {
          ...raw,
          occurrences: raw.occurrences.map((entry) => ({
            ...entry,
            targets: [
              { ...target, path: { type: "none" } },
              ...entry.targets.slice(1),
            ],
          })),
        };
        expect(
          (
            await decodeDecisionReferenceBlob(
              valueOf(canonicalReferenceJson(allowed)),
              f.coordinates,
            )
          ).isOk(),
        ).toBe(true);
      }
    }
  }
});

test("root version and scope dispatch precede owned fragment caps while global limits remain first", async () => {
  const f = await fixture();
  const occurrence = f.occurrence(0, 0, printed.length);
  const target = occurrence.targets.at(0) ?? panic("Missing target");
  target.kind = "instrument";
  target.path = {
    type: "unsupported",
    reason: "path-unsupported",
    printedSpanRefs: occurrence.mention,
  };
  f.input.occurrences.push(occurrence);
  const known = await built(f.input);
  const path = known.occurrences.at(0)?.targets.at(0)?.path;
  if (path?.type !== "unsupported") {
    panic("Missing unsupported path");
  }
  const fragment = path.printedSpanRefs.at(0) ?? panic("Missing fragment");
  const original = valueOf(canonicalReferenceJson(known));
  const excessive = valueOf(
    canonicalReferenceJson({
      ...path,
      printedSpanRefs: Array.from(
        { length: REFERENCE_BLOB_LIMITS.fragments + 1 },
        () => fragment,
      ),
    }),
  );
  const wire = original.replace(
    `"path":${valueOf(canonicalReferenceJson(path))}`,
    () => `"path":${excessive}`,
  );
  expect(wire).not.toBe(original);
  const futureVersion = wire.replace('"formatVersion":1', '"formatVersion":2');
  const joinedScope = wire.replace(
    '"scope":"piece-local"',
    '"scope":"joined-body"',
  );
  expect(futureVersion).not.toBe(wire);
  expect(joinedScope).not.toBe(wire);
  for (const coordinates of [undefined, f.coordinates]) {
    for (const [text, expected] of [
      [futureVersion, "format-version-unknown"],
      [joinedScope, "scope-unknown"],
      [wire, "oversized"],
    ] as const) {
      const decoded = await decodeDecisionReferenceBlob(text, coordinates);
      expect(decoded.isErr() ? decoded.error.reason : "accepted").toBe(
        expected,
      );
    }
  }
  const excessiveNodes = `[${"null,".repeat(REFERENCE_BLOB_LIMITS.nodes)}null]`;
  for (const text of [futureVersion, joinedScope]) {
    const byteLimited = await decodeDecisionReferenceBlob(
      `${text}${" ".repeat(REFERENCE_BLOB_MAX_BYTES)}`,
    );
    expect(byteLimited.isErr() ? byteLimited.error.reason : null).toBe(
      "oversized",
    );
    const nodeLimited = await decodeDecisionReferenceBlob(
      text.replace(`"path":${excessive}`, () => `"path":${excessiveNodes}`),
    );
    expect(nodeLimited.isErr() ? nodeLimited.error.reason : null).toBe(
      "oversized",
    );
    const duplicate = text.replace(
      '"formatVersion":',
      '"formatVersion":2,"formatVersion":',
    );
    const refusedDuplicate = await decodeDecisionReferenceBlob(duplicate);
    expect(
      refusedDuplicate.isErr() ? refusedDuplicate.error.reason : null,
    ).toBe("canonical");
    let nested: object = {};
    for (let at = 0; at <= REFERENCE_BLOB_LIMITS.depth; at += 1) {
      nested = { nested };
    }
    const deep = text.replace(
      `"path":${excessive}`,
      () => `"path":${JSON.stringify(nested)}`,
    );
    const refusedDepth = await decodeDecisionReferenceBlob(deep);
    expect(refusedDepth.isErr() ? refusedDepth.error.reason : null).toBe(
      "oversized",
    );
  }
});

// Fragment caps are shared by mention and binding spans. Each fragment variant
// removes both enforcement sites, retaining the independent candidate/global caps.
const FRAGMENT_CAP_REMOVALS = [
  [
    "return REFERENCE_BLOB_LIMITS.fragments;",
    "return REFERENCE_BLOB_LIMITS.nodes;",
  ],
  [
    "(frame.pathFragments ?? 0) > REFERENCE_BLOB_LIMITS.fragments",
    "(frame.pathFragments ?? 0) > REFERENCE_BLOB_LIMITS.nodes",
  ],
] as const;
const CAP_MUTANTS = [
  {
    name: "candidates",
    limit: "candidates",
    index: 0,
    replacements: [
      [
        "return REFERENCE_BLOB_LIMITS.candidates;",
        "return REFERENCE_BLOB_LIMITS.nodes;",
      ],
      [
        "          REFERENCE_BLOB_LIMITS.candidates,",
        "          REFERENCE_BLOB_LIMITS.nodes,",
      ],
    ],
  },
  {
    name: "mention",
    limit: "fragments",
    index: 1,
    replacements: FRAGMENT_CAP_REMOVALS,
  },
  {
    name: "binding",
    limit: "fragments",
    index: 2,
    replacements: FRAGMENT_CAP_REMOVALS,
  },
] as const;

const isolatedMutantSource = (source: string): string => {
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "bun" });
  let compiled = transpiler.transformSync(source);
  for (const specifier of new Set(
    transpiler.scanImports(compiled).map(({ path }) => path),
  )) {
    const literal = JSON.stringify(specifier);
    expect(compiled).toContain(literal);
    const resolved =
      specifier.startsWith("node:") || specifier === "bun"
        ? specifier
        : pathToFileURL(Bun.resolveSync(specifier, import.meta.dir)).href;
    compiled = compiled.replaceAll(literal, () => JSON.stringify(resolved));
  }
  expect(
    transpiler
      .scanImports(compiled)
      .every(
        ({ path }) =>
          path.startsWith("file:") ||
          path.startsWith("node:") ||
          path === "bun",
      ),
  ).toBe(true);
  return compiled;
};

const isolatedCapEncoder = async (
  source: string,
  scratch: string,
  name: string,
): Promise<CapEncoder> => {
  const file = pathApi.join(scratch, `${name}.mjs`);
  await writeFile(file, isolatedMutantSource(source));
  const namespace: unknown = await import(pathToFileURL(file).href);
  if (
    typeof namespace !== "object" ||
    namespace === null ||
    !("encodeDecisionReferenceBlob" in namespace) ||
    typeof namespace.encodeDecisionReferenceBlob !== "function"
  ) {
    panic("Expected the isolated encoder export");
  }
  const encode = namespace.encodeDecisionReferenceBlob;
  return async (input: DecisionReferenceBlob): Promise<unknown> => {
    const result: unknown = await Reflect.apply(encode, undefined, [input]);
    return result;
  };
};

test.each(CAP_MUTANTS)(
  "complete $name cap removal fails the writer guard",
  async (mutant) => {
    const original = await readFile(
      new URL("reference-blob.ts", import.meta.url),
      "utf-8",
    );
    let source = original;
    for (const [needle, replacement] of mutant.replacements) {
      expect(source.split(needle)).toHaveLength(2);
      source = source.replace(needle, () => replacement);
    }
    expect(source).not.toContain(`REFERENCE_BLOB_LIMITS.${mutant.limit}`);
    const scratch = await mkdtemp(
      pathApi.join(tmpdir(), "stella-reference-cap-"),
    );
    try {
      const encode = await isolatedCapEncoder(source, scratch, mutant.name);
      const { control, inputs } = await capRefusalFixtures();
      expect(await capWriterReason(encode, control)).toBe("accepted");
      const outcomes = await capWriterOutcomes(encode, inputs);
      expect(outcomes).toHaveLength(3);
      for (const [index, outcome] of outcomes.entries()) {
        const removed = mutant.limit === "fragments" ? index > 0 : index === 0;
        if (removed) {
          expect(outcome).not.toBe("oversized");
        } else {
          expect(outcome).toBe("oversized");
        }
      }
      // This is the same assertion the normal cap test runs, not a second oracle.
      expect(() => {
        assertOversizedCapOutcome(outcomes[mutant.index]);
      }).toThrow(/oversized/u);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
