import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";

import { CASE_LAW_NORMALIZER_REVISION } from "@stll/legal-ast/case-law-normalizer-revision";
import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { planBlockLineWrap } from "@stll/legal-ast/line-wrap";
import {
  captureReferenceCoordinateSnapshot,
  createDecisionReferenceBlob,
  REFERENCE_BLOB_MAX_BYTES,
  type ReferenceCoordinateSnapshot,
} from "@stll/legal-atlas/reference-blob";

import { wrappedParagraphRuns } from "./decision-text.logic";
import {
  projectDecisionReferenceCoordinates,
  REFERENCE_READER_COORDINATE_REVISION,
} from "./reference-blob-coordinates.logic";
import type { ReferenceReaderInput } from "./reference-blob-projection.logic";
import { projectReferenceReaderPieces } from "./reference-blob-projection.logic";

const ast = (): DocumentAst => ({
  version: 1,
  source: {
    system: "cz-nss",
    documentId: "2-as-12-2026",
    webUrl: "https://nssoud.cz",
    printUrl: "https://nssoud.cz",
  },
  metadata: {
    caseNumber: "2 As 12/2026",
    court: "Nejvyšší správní soud",
    decisionDate: "2026-01-01",
    decisionType: null,
    ecli: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      type: "heading",
      id: "h1",
      anchorId: "anchor-h1",
      level: 2,
      plainText: "Odůvodnění:",
      inlines: [{ type: "text", text: "Odůvodnění:" }],
    },
    {
      type: "paragraph",
      id: "p1",
      anchorId: "anchor-p1",
      plainText: "VII. Vlastní přezkum",
      inlines: [{ type: "text", text: "VII. Vlastní přezkum" }],
    },
    {
      type: "paragraph",
      id: "p2",
      anchorId: "anchor-p2",
      plainText: "😀 Soud použil § 3 zákona.",
      inlines: [{ type: "text", text: "😀 Soud použil § 3 zákona." }],
    },
  ],
});
const absent = { type: "absent", reason: "not_published" } as const;
const decision = (): ReferenceReaderInput => ({
  documentAst: ast(),
  caseNumberType: "case-number",
  fulltext: null,
  textFields: {
    legalSentence: { type: "present", text: "Právní věta odkazuje na § 1." },
    abstract: { type: "present", text: "Shrnutí rozhodnutí." },
    headnote: absent,
    summary: absent,
  },
});
const displayOf = (
  value: ReferenceReaderInput = decision(),
  decisionDate: string | null = "2026-01-01",
) => {
  const result = projectDecisionReferenceCoordinates({
    decision: value,
    decisionDate,
  });
  return result.isOk()
    ? result.value
    : panic(`Display rejected: ${result.error.reason}`);
};

const digestOf = async (
  coordinates: ReferenceCoordinateSnapshot,
): Promise<string> => {
  const result = await createDecisionReferenceBlob({
    coordinates,
    scope: "piece-local",
    strings: [],
    spans: [],
    identities: [],
    occurrences: [],
    coverage: coordinates.pieces.map(() => ({ type: "scanned" })),
    identity: {
      decisionId: "decision-1",
      sourceId: "cz-nss",
      country: "CZE",
      language: "cs",
      context: coordinates.context,
      content: { type: "served-input", sha256: "1".repeat(64) },
      extraction: { revision: "local/1", codeFingerprint: "2".repeat(64) },
      provenance: { type: "unavailable" },
    },
  });
  return result.isOk()
    ? result.value.coordinates.coordinateSpaceSha256
    : panic("Expected valid coordinate blob");
};

test("blob coordinates use the normalized dark piece-local projection", () => {
  const input = decision();
  const normalized =
    parseCaseLawDecisionAst(input.documentAst) ??
    panic("Missing normalized AST");
  expect(normalized.blocks.at(1)?.type).toBe("heading");
  const display = displayOf(input);
  expect(display.normalizerRevision).toBe(CASE_LAW_NORMALIZER_REVISION);
  expect(display.displayRevision).toBe(REFERENCE_READER_COORDINATE_REVISION);
  expect(display.pieces).toEqual(
    projectReferenceReaderPieces({ ...input, documentAst: normalized })
      .unwrap()
      .map(({ field, anchorId, text }) => ({ field, pieceId: anchorId, text })),
  );
  expect(display.pieces.at(-1)?.pieceId).toBe("anchor-p2");
  expect(display.pieces.at(-1)?.text.length).toBe(
    "😀 Soud použil § 3 zákona.".length,
  );
});

test("moving a headnote below the ruling changes the display digest", async () => {
  const text = "Právní věta z dokumentu.";
  const headnote = {
    type: "paragraph",
    id: "headnote",
    anchorId: "anchor-headnote",
    role: "headnotes",
    inlines: [{ type: "text", text }],
    plainText: text,
  } satisfies DocumentAst["blocks"][number];
  const first = ast();
  first.blocks.unshift(headnote);
  const last = ast();
  last.blocks.push(headnote);
  const a = displayOf({ ...decision(), documentAst: first });
  const b = displayOf({ ...decision(), documentAst: last });
  expect(a.pieces.at(0)?.pieceId).toBe("anchor-headnote");
  expect(b.pieces.at(-1)?.pieceId).toBe("anchor-headnote");
  expect(await digestOf(a)).not.toBe(await digestOf(b));
});

test("metadata and body order invalidate display while date only changes context", async () => {
  const input = decision();
  const original = displayOf(input);
  const reordered = {
    ...input,
    textFields: {
      summary: input.textFields.summary,
      headnote: input.textFields.headnote,
      abstract: input.textFields.abstract,
      legalSentence: input.textFields.legalSentence,
    },
  };
  expect(displayOf(reordered).context).toEqual(original.context);
  const changed = decision();
  changed.textFields = {
    ...changed.textFields,
    legalSentence: { type: "present", text: "Právní věta odkazuje na § 2." },
  };
  expect(await digestOf(displayOf(changed))).not.toBe(await digestOf(original));
  const date = displayOf(input, "2026-01-02");
  expect(await digestOf(date)).toBe(await digestOf(original));
  expect(date.context).not.toEqual(original.context);
  const reversed = ast();
  reversed.blocks.reverse();
  expect(
    await digestOf(displayOf({ ...input, documentAst: reversed })),
  ).not.toBe(await digestOf(original));
  const source = ast();
  const metadata = { ...source.metadata, unrelatedNumericMetadata: 1.5 };
  expect(
    await digestOf(
      displayOf({ ...input, documentAst: { ...source, metadata } }),
    ),
  ).toBe(await digestOf(original));
  expect(
    projectDecisionReferenceCoordinates({
      decision: input,
      decisionDate: "2026-99-99",
    }).isErr(),
  ).toBe(true);
});

test("fallback and legal-only displays are valid while metadata-only and collisions are unavailable", () => {
  const input = {
    ...decision(),
    documentAst: null,
    textFields: {
      abstract: absent,
      headnote: absent,
      legalSentence: absent,
      summary: absent,
    },
  };
  const empty = projectDecisionReferenceCoordinates({
    decision: input,
    decisionDate: null,
  });
  expect(empty.isErr() ? empty.error.reason : null).toBe("no_anchored_pieces");
  const fallback = displayOf(
    { ...input, fulltext: "Výrok soudu.\n\nOdůvodnění rozhodnutí." },
    null,
  );
  expect(fallback.pieces.map(({ pieceId }) => pieceId)).toEqual([
    "fulltext:0",
    "fulltext:1",
  ]);
  const legalOnly = displayOf(
    {
      ...input,
      textFields: {
        ...input.textFields,
        legalSentence: { type: "present", text: "Právní věta soudu." },
      },
    },
    null,
  );
  expect(legalOnly.pieces.map(({ field }) => field)).toEqual([
    "supplement-legal-sentence",
  ]);
  const collided = ast();
  const block = collided.blocks.at(-1) ?? panic("Missing block");
  block.anchorId = "supplement-legal-sentence:0";
  const collision = projectDecisionReferenceCoordinates({
    decision: { ...decision(), documentAst: collided },
    decisionDate: null,
  });
  expect(collision.isErr() ? collision.error.reason : null).toBe(
    "duplicate_piece",
  );
});

test("the blob byte cap does not cap the reader's displayed body", async () => {
  const text = "a".repeat(REFERENCE_BLOB_MAX_BYTES + 1);
  const result = captureReferenceCoordinateSnapshot({
    normalizerRevision: 1,
    displayRevision: 1,
    context: { decisionDate: null, caseNumberType: "case-number" },
    pieces: [{ field: "body", pieceId: "large", text }],
  });
  const display = result.isOk()
    ? result.value
    : panic("Large reader display must remain valid");
  expect(display.pieces.at(0)?.text.length).toBeGreaterThan(
    REFERENCE_BLOB_MAX_BYTES,
  );
  const blob = await createDecisionReferenceBlob({
    coordinates: display,
    scope: "piece-local",
    strings: [],
    spans: [],
    identities: [],
    occurrences: [],
    coverage: [{ type: "scanned" }],
    identity: {
      decisionId: "decision-1",
      sourceId: "cz-nss",
      country: "CZE",
      language: "cs",
      content: { type: "served-input", sha256: "1".repeat(64) },
      context: display.context,
      extraction: { revision: "local/1", codeFingerprint: "2".repeat(64) },
      provenance: { type: "unavailable" },
    },
  });
  expect(blob.isOk()).toBe(true);
});

test("wrapped separators can change outside the identical anchored coordinate space", async () => {
  const text = "soud posoudil obsah podání a dospěl k právnímu závěru";
  const first = ast();
  first.blocks = Array.from({ length: 8 }, (_, position) => ({
    type: "paragraph",
    id: `p${String(position)}`,
    anchorId: `a${String(position)}`,
    plainText: text,
    inlines: [{ type: "text", text }],
  }));
  const second = structuredClone(first);
  const quote = second.blocks.at(0) ?? panic("Missing paragraph");
  if (quote.type !== "paragraph") {
    panic("Expected paragraph");
  }
  quote.role = "quote";
  expect(planBlockLineWrap(first.blocks).classification.type).toBe(
    "fixed-width-wrapped",
  );
  expect(planBlockLineWrap(second.blocks).classification.type).toBe(
    "unwrapped",
  );
  expect(
    wrappedParagraphRuns(first.blocks).byHeadId.get("p0")?.separators,
  ).toEqual(Array.from({ length: 7 }, () => " "));
  expect(wrappedParagraphRuns(second.blocks).byHeadId.size).toBe(0);
  const a = displayOf({ ...decision(), documentAst: first });
  const b = displayOf({ ...decision(), documentAst: second });
  expect(a.pieces).toEqual(b.pieces);
  expect(await digestOf(a)).toBe(await digestOf(b));
});

test("each owned coordinate component invalidates its digest", async () => {
  const coordinates = displayOf();
  const digest = await digestOf(coordinates);
  for (const change of [
    (value: ReferenceCoordinateSnapshot) => {
      value.normalizerRevision += 1;
    },
    (value: ReferenceCoordinateSnapshot) => {
      value.displayRevision += 1;
    },
    (value: ReferenceCoordinateSnapshot) => {
      value.pieces.reverse();
    },
    (value: ReferenceCoordinateSnapshot) => {
      const piece = value.pieces.at(-1) ?? panic("Missing piece");
      piece.text += "!";
    },
    (value: ReferenceCoordinateSnapshot) => {
      const piece = value.pieces.at(-1) ?? panic("Missing piece");
      piece.pieceId += "-new";
    },
    (value: ReferenceCoordinateSnapshot) => {
      const piece = value.pieces.at(-1) ?? panic("Missing piece");
      piece.field = "supplement-summary";
    },
  ]) {
    const changed = structuredClone(coordinates);
    change(changed);
    expect(await digestOf(changed)).not.toBe(digest);
  }
});

test("all reader property access remains within the typed refusal boundary", () => {
  const throwing = () => {
    throw new Error("Unavailable input");
  };
  const proxy = new Proxy({}, { get: throwing, ownKeys: throwing });
  const input = decision();
  for (const value of [
    null,
    undefined,
    proxy,
    Object.defineProperty({}, "decision", { get: throwing }),
    { decision: null, decisionDate: null },
    { decision: proxy, decisionDate: null },
    { decision: { ...input, textFields: proxy }, decisionDate: null },
    { decision: { ...input, documentAst: proxy }, decisionDate: null },
    {
      decision: input,
      get decisionDate() {
        return throwing();
      },
    },
  ]) {
    expect(projectDecisionReferenceCoordinates(value).isErr()).toBe(true);
  }
});

test("projection performs zero hashes before the single creator verification hash", async () => {
  const digest = spyOn(crypto.subtle, "digest");
  try {
    const result = projectDecisionReferenceCoordinates({
      decision: decision(),
      decisionDate: "2026-01-01",
    });
    const coordinates = result.isOk()
      ? result.value
      : panic("Expected anchored coordinates");
    expect(digest).toHaveBeenCalledTimes(0);
    await digestOf(coordinates);
    expect(digest).toHaveBeenCalledTimes(1);
  } finally {
    digest.mockRestore();
  }
});
