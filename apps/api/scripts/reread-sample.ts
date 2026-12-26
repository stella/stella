/** Offline replay. Supply the directory containing rows*.json, raw/*.html and ast/*.zst, then a seed. */
import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import {
  type Block,
  hasInlineChildren,
  type Inline,
  type ParagraphBlock,
  parseDocumentAst,
  type TableBlock,
} from "@stll/legal-ast/document-ast";

import { czNsAdapter } from "../src/handlers/case-law/ingestion/adapters/cz-ns";
import { metadataUrlSchemaForAdapter } from "../src/handlers/case-law/ingestion/metadata-url-schemas";
import { planDecisionProjection } from "../src/handlers/case-law/ingestion/pipeline/decision-projection";
import { languageIdentityForAdapter } from "../src/handlers/case-law/ingestion/pipeline/source-contract";
import { toSafeId } from "../src/lib/branded-types";
import { preserveStoredTextAfterParseFailure } from "../src/lib/case-law/decision-text";
import {
  evaluateRereadGate,
  type EvaluateRereadGateInput,
} from "../src/lib/case-law/reread-gate";
import { extractRereadOriginal } from "../src/lib/case-law/reread-original-extract";
import { zstdDecompressToString } from "../src/lib/compression";

const replay =
  czNsAdapter.reparseStoredRaw ?? panic("Reader has no replay path");
const [directory, seedArg] = Bun.argv.slice(2);
const seed = Number(seedArg);
if (!directory || !Number.isSafeInteger(seed)) {
  panic("Expected archive directory and integer seed");
}
let state = seed;
function pick<T>(items: readonly T[]) {
  state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
  return items.at(state % items.length);
}
const optional = v.nullable(v.string());
const schema = v.array(
  v.object({
    id: v.pipe(v.string(), v.uuid()),
    case_number: v.string(),
    court: v.string(),
    language: v.string(),
    decision_date: optional,
    decision_type: optional,
    ecli: optional,
    source_document_id: optional,
    source_raw_s3_key: v.optional(optional),
    source_raw_content_type: optional,
    metadata: v.nullable(v.record(v.string(), v.unknown())),
    source_url: optional,
    document_url: optional,
  }),
);
const manifest = new Map(
  readdirSync(directory)
    .filter((name) => /^rows\d*\.json$/u.test(name))
    .toSorted()
    .flatMap((name) => {
      const parsed = v.safeParse(
        schema,
        JSON.parse(readFileSync(path.join(directory, name), "utf-8")),
      );
      if (!parsed.success) {
        return panic("Invalid row manifest");
      }
      return parsed.output.map((row) => [row.id, row] as const);
    }),
);
const text = (value: string): Inline => ({ type: "text", text: value });
const p = (plainText: string, id: string): ParagraphBlock => ({
  type: "paragraph",
  id,
  anchorId: id,
  plainText,
  inlines: [text(plainText)],
});
function unlink(nodes: Inline[]): Inline[] | undefined {
  for (const [i, node] of nodes.entries()) {
    if (node.type === "link") {
      return [...nodes.slice(0, i), ...node.children, ...nodes.slice(i + 1)];
    }
    if (hasInlineChildren(node)) {
      const flat = unlink(node.children);
      if (flat) {
        return nodes.with(i, { ...node, children: flat });
      }
    }
  }
  return undefined;
}

const kinds = [
  "delete",
  "double",
  "swap",
  "join",
  "split",
  "moveBoundary",
  "case",
  "moveCell",
  "demote",
  "renumber",
  "exposeHidden",
  "loseLink",
] as const;
type Kind = (typeof kinds)[number];
type Mutation = { kind: Kind; blocks: Block[]; rawBytes?: Uint8Array };
function* damage(input: EvaluateRereadGateInput): Generator<Mutation> {
  const blocks = [...input.newDoc.blocks];
  const choices = blocks.flatMap((b, i) =>
    b.type === "paragraph" && /\p{L} \p{L}/u.test(b.plainText)
      ? [{ b, i }]
      : [],
  );
  const selected = pick(choices);
  if (!selected) {
    panic("Missing paragraph for damage");
  }
  const { b, i } = selected;
  const value = b.plainText;
  const change = (s: string) =>
    blocks.with(i, { ...b, plainText: s, inlines: [text(s)] });
  const split = value.search(/ (?=\p{L})/u);
  const target = pick([...value.matchAll(/[A-Za-z]/gu)]);
  if (!target) {
    panic("Missing cased letter");
  }
  const letter = target[0];
  const toggled =
    letter === letter.toLowerCase()
      ? letter.toUpperCase()
      : letter.toLowerCase();
  yield {
    kind: "case",
    blocks: change(
      value.slice(0, target.index) + toggled + value.slice(target.index + 1),
    ),
  };
  yield { kind: "delete", blocks: blocks.toSpliced(i, 1) };
  yield { kind: "double", blocks: blocks.toSpliced(i, 0, b) };
  yield {
    kind: "split",
    blocks: blocks.toSpliced(
      i,
      1,
      p(value.slice(0, split), b.id),
      p(value.slice(split + 1), "split"),
    ),
  };
  const pair = pick(
    blocks.flatMap((left, index) => {
      if (
        (left.type !== "paragraph" && left.type !== "heading") ||
        !left.plainText.includes(" ")
      ) {
        return [];
      }
      const right = blocks.at(index + 1);
      return (right?.type === "paragraph" || right?.type === "heading") &&
        right.plainText !== left.plainText
        ? [{ left, right, index }]
        : [];
    }),
  );
  if (pair) {
    const { left, right, index } = pair;
    yield { kind: "swap", blocks: blocks.toSpliced(index, 2, right, left) };
    yield {
      kind: "join",
      blocks: blocks.toSpliced(
        index,
        2,
        p(`${left.plainText} ${right.plainText}`, left.id),
      ),
    };
    const edge = left.plainText.indexOf(" ");
    yield {
      kind: "moveBoundary",
      blocks: blocks.toSpliced(
        index,
        2,
        p(left.plainText.slice(0, edge), left.id),
        p(`${left.plainText.slice(edge + 1)} ${right.plainText}`, right.id),
      ),
    };
  }
  const header = pick(
    blocks.flatMap((block, index) =>
      block.type === "heading" ? [{ block, index }] : [],
    ),
  );
  if (header) {
    yield {
      kind: "demote",
      blocks: blocks.with(
        header.index,
        p(header.block.plainText, header.block.id),
      ),
    };
  }
  const number =
    pick(choices.filter(({ b: block }) => block.number !== undefined)) ??
    selected;
  yield {
    kind: "renumber",
    blocks: blocks.with(number.i, {
      ...number.b,
      number: (number.b.number ?? 0) + 1,
    }),
  };
  for (const [index, block] of blocks.entries()) {
    if (block.type !== "table") {
      continue;
    }
    const rowIndex = block.rows.findIndex((row) =>
      row.some((cell) => cell.plainText !== row[0]?.plainText),
    );
    const row = block.rows.at(rowIndex);
    if (!row || rowIndex === -1) {
      continue;
    }
    const rows = block.rows.with(rowIndex, [
      ...row.slice(1),
      ...row.slice(0, 1),
    ]);
    yield {
      kind: "moveCell",
      blocks: blocks.with(index, {
        ...block,
        rows,
        plainText: rows
          .map((r) => r.map((c) => c.plainText).join("\t"))
          .join("\n"),
      }),
    };
    break;
  }
  for (const [index, block] of blocks.entries()) {
    if (block.type !== "heading" && block.type !== "paragraph") {
      continue;
    }
    const inlines = unlink(block.inlines);
    if (!inlines) {
      continue;
    }
    yield {
      kind: "loseLink",
      blocks: blocks.with(index, { ...block, inlines }),
    };
    break;
  }
  const raw = new TextDecoder().decode(input.rawBytes);
  const hidden = raw.replace(/<body\b[^<>]*>/giu, "$&<span hidden>VOID</span>");
  if (raw === hidden) {
    panic("No body to plant hidden text in");
  }
  yield {
    kind: "exposeHidden",
    rawBytes: new TextEncoder().encode(hidden),
    blocks: change(`VOID ${value}`),
  };
}

// Independent positive controls keep each mutation observable even if the
// archived page shape itself cannot be admitted or lacks a table or link.
function control(input: EvaluateRereadGateInput): EvaluateRereadGateInput {
  const tokens = input.oldRow.blocks.flatMap((block) =>
    block.type === "paragraph"
      ? (block.plainText.match(/\p{L}{4,}/gu) ?? [])
      : [],
  );
  const word = pick(tokens) ?? panic("No witness word");
  const cell = (plainText: string) => ({
    plainText,
    inlines: [text(plainText)],
  });
  const table: TableBlock = {
    id: "t",
    anchorId: "t",
    type: "table",
    rows: [[cell("A"), cell("B")]],
    plainText: "A\tB",
  };
  const blocks: Block[] = [
    {
      type: "heading",
      id: "h",
      anchorId: "h",
      level: 2,
      plainText: word,
      inlines: [text(word)],
    },
    { ...p(`Order ${word}`, "p"), number: 1 },
    p("Claim paid", "q"),
    {
      ...p("Act", "link"),
      inlines: [{ type: "link", href: "#a", children: [text("Act")] }],
    },
    table,
  ];
  const raw = `<body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr></table><h2>${word}</h2><p>1. Order ${word}</p><p>Claim paid</p><p><a href="#a">Act</a></p><table><tr><td>A</td><td>B</td></tr></table></body>`;
  return {
    ...input,
    rawBytes: new TextEncoder().encode(raw),
    oldRow: { ...input.oldRow, blocks },
    newDoc: { ...input.newDoc, blocks },
  };
}
function counters() {
  return new Map(
    kinds.map((kind) => [kind, { total: 0, refused: 0, cleanBaseline: 0 }]),
  );
}
const samples = counters();
const controls = counters();
function check(
  input: EvaluateRereadGateInput,
  counts: ReturnType<typeof counters>,
) {
  const evaluated = evaluateRereadGate(input);
  const valid = evaluated.type !== "refuse";
  if (counts === samples) {
    const reason =
      evaluated.type === "refuse" ? evaluated.reason : evaluated.type;
    baseline.set(reason, (baseline.get(reason) ?? 0) + 1);
    if (extractRereadOriginal(input.rawBytes)) {
      extracted++;
    }
  }
  if (!valid && counts === controls) {
    panic("Positive control refused");
  }
  for (const { kind, blocks, rawBytes } of damage(input)) {
    if (Bun.deepEquals(blocks, input.newDoc.blocks)) {
      panic("Mutation left blocks unchanged");
    }
    const count = counts.get(kind) ?? panic("Unknown mutation");
    count.total++;
    const changed = { ...input, rawBytes: rawBytes ?? input.rawBytes };
    if (valid && (!rawBytes || evaluateRereadGate(changed).type !== "refuse")) {
      count.cleanBaseline++;
    }
    if (
      evaluateRereadGate({ ...changed, newDoc: { ...input.newDoc, blocks } })
        .type === "refuse"
    ) {
      count.refused++;
    }
  }
}
function judge(metadata: Record<string, unknown> | null) {
  const value = metadata?.["judge"] ?? null;
  if (value !== null && typeof value !== "string") {
    return panic("Invalid judge field");
  }
  return value;
}
const outcomes = new Map<string, number>();
const baseline = new Map<string, number>();
const missing = new Map<string, number>();
let extracted = 0;
const files = readdirSync(path.join(directory, "raw"))
  .filter((name) => name.endsWith(".html"))
  .toSorted();
if (!files.length) {
  panic("Empty archive");
}
for (const file of files) {
  const id = file.slice(0, -5);
  const row = manifest.get(id) ?? panic("Raw page with no manifest entry");
  const rawBytes = readFileSync(path.join(directory, "raw", file));
  const ast = parseDocumentAst(
    JSON.parse(
      zstdDecompressToString(
        readFileSync(path.join(directory, "ast", `${id}.zst`)),
      ),
    ),
  );
  if (!ast) {
    panic("Stored AST unreadable");
  }
  const rawKey = row.source_raw_s3_key ?? "offline/raw";
  const identity = {
    caseNumber: row.case_number,
    court: row.court,
    language: row.language,
    ecli: row.ecli,
    decisionDate: row.decision_date,
    decisionType: row.decision_type,
    sourceDocumentId: row.source_document_id,
    metadata: row.metadata,
    country: "CZE",
    courtId: null,
    judge: judge(row.metadata),
    sheetNumber: null,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  };
  const input = {
    source: "cz-ns",
    rawKey,
    rawBytes,
    oldRow: {
      ...identity,
      id,
      blocks: ast.blocks,
      sourceRawS3Key: rawKey,
      contentHash: "stored",
      textS3Key: "offline/text",
      astS3Key: "offline/ast",
      normalizedS3Key: "offline/normalized",
      withdrawnAt: null,
      retiredAt: null,
      redactedAt: null,
    },
    newDoc: { ...identity, blocks: ast.blocks, contentHash: "stored" },
  } satisfies EvaluateRereadGateInput;
  check(input, samples);
  check(control(input), controls);
  const outcome = await replay({
    ...identity,
    raw: rawBytes,
    metadata: row.metadata ?? {},
    contentType: row.source_raw_content_type,
    sourceUrl: row.source_url,
    documentUrl: row.document_url,
  });
  if (outcome.type !== "parsed") {
    panic("Reader returned no decision");
  }
  const projection = planDecisionProjection({
    languageIdentity: languageIdentityForAdapter(czNsAdapter.key),
    metadataUrlSchema: metadataUrlSchemaForAdapter(czNsAdapter.key),
    result: outcome.result,
    sourceId: toSafeId<"caseLawSource">("019dcda4-2bbf-7000-922a-4e059831e92c"),
  });
  if (projection.isErr()) {
    panic("Writer rejected projection");
  }
  const {
    preparedResult: doc,
    preparedMetadata,
    docketColumns,
  } = projection.value;
  const metadata = preserveStoredTextAfterParseFailure({
    incomingMetadata: preparedMetadata,
    storedMetadata: row.metadata,
    textFields: doc.textFields,
  });
  for (const key of Object.keys(row.metadata ?? {})) {
    if (!Object.hasOwn(metadata, key)) {
      missing.set(key, (missing.get(key) ?? 0) + 1);
    }
  }
  const gate = evaluateRereadGate({
    ...input,
    newDoc: {
      ...identity,
      contentHash: "candidate",
      blocks: doc.documentAst.blocks,
      metadata,
      judge: judge(metadata),
      caseNumber: docketColumns.caseNumber,
      court: doc.court,
      language: doc.language,
      country: doc.country,
      decisionDate: doc.decisionDate ?? null,
      decisionType: doc.decisionType ?? null,
      ecli: doc.ecli ?? null,
      sourceDocumentId: doc.sourceDocumentId ?? null,
      caseNumberType: docketColumns.caseNumberType,
      sheetNumber: doc.sheetNumber ?? null,
    },
  });
  const key = gate.type === "refuse" ? gate.reason : gate.type;
  outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
}
process.stdout.write(
  `${JSON.stringify({
    seed,
    pages: files.length,
    samples: Object.fromEntries(samples),
    controls: Object.fromEntries(controls),
    extracted,
    baseline: Object.fromEntries(baseline),
    missing: Object.fromEntries(missing),
    reader: Object.fromEntries(outcomes),
  })}\n`,
);
if (
  [...samples.values(), ...controls.values()].some(
    (entry) => entry.total !== entry.refused,
  ) ||
  [...controls.values()].some((entry) => entry.cleanBaseline !== files.length)
) {
  panic("Mutation coverage incomplete");
}
