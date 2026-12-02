import {
  canonicalOracleJson,
  normalizedOracleIdentity,
  oracleTextToken,
} from "./body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "./body-resolution-oracle-worker";
import { asTestRaw } from "./test-tool-set";

type RawSnapshot = BodyResolutionOracleRow["result"]["stored"];

const compactOracleSnapshot = (value: RawSnapshot) => ({
  status: value.status,
  body: value.bodyNonempty,
  flags:
    value.flags === null
      ? null
      : [
          value.flags.hasDocument,
          value.flags.documentPending,
          value.flags.documentReadFailed,
          value.flags.documentUnavailable,
        ],
  selected:
    value.selected === null
      ? null
      : {
          source: value.selected.astSource,
          fulltext:
            value.selected.fulltext === null
              ? null
              : oracleTextToken(value.selected.fulltext),
          bodySource: value.selected.bodySource,
          digest: value.selected.projectionDigest,
        },
  paragraphs: value.paragraphs.map((p) => [
    p.id,
    p.anchorId,
    p.type,
    p.role,
    oracleTextToken(p.text),
    oracleTextToken(canonicalOracleJson(p.inlines)),
  ]),
  pieces: value.pieces.map((p) => [p.anchorId, oracleTextToken(p.text)]),
  citations: value.citations.map((c) => [c.blockId, c.start, c.end, c.text]),
  selectors: value.selectors.map((s) => [
    s.anchorId,
    s.start,
    s.end,
    s.quote,
    oracleTextToken(s.pieceText),
  ]),
  ...("tag" in value ? { tag: value.tag, message: value.message } : {}),
});

export type CompactOracleSnapshot = ReturnType<typeof compactOracleSnapshot>;

export type RecordedBodyOracle = {
  schemaVersion: number;
  coordinatesSHA256: string;
  appendedCoordinatesSHA256: string;
  cells: number[];
  inputs: string[];
  states: {
    normalization: string;
    stored: number;
    hydrated: number;
    hydrationStarts: number;
  }[];
  snapshots: CompactOracleSnapshot[];
};

const equal = (before: unknown, after: unknown): boolean =>
  canonicalOracleJson(before) === canonicalOracleJson(after);

const orderedWithin = (
  before: readonly unknown[],
  after: readonly unknown[],
): boolean => {
  let position = 0;
  for (const item of after) {
    if (position < before.length && equal(before[position], item)) {
      position += 1;
    }
  }
  return position === before.length;
};

const compareSnapshot = (
  before: CompactOracleSnapshot,
  after: CompactOracleSnapshot,
): string[] => {
  const failures: string[] = [];
  if (before.status !== after.status) {
    failures.push("response-status");
  }
  if (!equal(before.flags, after.flags)) {
    failures.push("legacy-flags");
  }
  if (before.body) {
    if (!after.body) {
      failures.push("lost-body");
    }
    for (const field of [
      "selected",
      "paragraphs",
      "pieces",
      "citations",
    ] as const) {
      if (!equal(before[field], after[field])) {
        failures.push(field);
      }
    }
  } else {
    for (const field of ["paragraphs", "pieces", "citations"] as const) {
      if (!orderedWithin(before[field], after[field])) {
        failures.push(`lost-${field}`);
      }
    }
    if (
      before.pieces.length > 0 &&
      !equal(before.selected?.source, after.selected?.source)
    ) {
      failures.push("lost-document-source");
    }
  }
  for (const selector of before.selectors) {
    if (
      after.selectors.filter((candidate) => equal(selector, candidate))
        .length !== 1 ||
      after.pieces.filter((piece) => piece[0] === selector[0]).length !== 1
    ) {
      failures.push("saved-selector");
    }
  }
  if (
    "tag" in before &&
    (!equal(before.tag, "tag" in after ? after.tag : null) ||
      !equal(before.message, "message" in after ? after.message : null))
  ) {
    failures.push("error-disposition");
  }
  return failures;
};

export const compareBodyResolutionOracleRow = (
  before: {
    stored: CompactOracleSnapshot;
    hydrated: CompactOracleSnapshot;
    hydrationStarts: number;
  },
  row: BodyResolutionOracleRow,
): string[] => {
  const result = asTestRaw<BodyResolutionOracleRow["result"]>(
    normalizedOracleIdentity(row.result, row.inputReceipt.id),
  );
  const failures: string[] = [];
  if (before.hydrationStarts !== result.fetchStarts) {
    failures.push("hydration-start");
  }
  for (const phase of ["stored", "hydrated"] as const) {
    const raw = result[phase];
    const after = compactOracleSnapshot(raw);
    const unique = (values: readonly string[]) =>
      new Set(values).size === values.length;
    if (
      !unique(raw.paragraphs.map(({ id }) => id)) ||
      !unique(raw.paragraphs.map(({ anchorId }) => anchorId))
    ) {
      failures.push(`${phase}:duplicate-stored-identity`);
    }
    if (!unique(raw.pieces.map(({ anchorId }) => anchorId))) {
      failures.push(`${phase}:duplicate-piece-anchor`);
    }
    if ("drawnIdentities" in raw) {
      if (
        !unique(raw.drawnIdentities.map(({ id }) => id)) ||
        !unique(raw.drawnIdentities.map(({ anchorId }) => anchorId))
      ) {
        failures.push(`${phase}:duplicate-drawn-identity`);
      }
      if (!raw.savedSelectionMatches) {
        failures.push(`${phase}:saved-selection-owner`);
      }
    }
    failures.push(
      ...compareSnapshot(before[phase], after).map(
        (failure) => `${phase}:${failure}`,
      ),
    );
    const mobile = row.result[phase].mobile;
    if (mobile !== null) {
      if (mobile.page.bodyUnavailable !== !after.body) {
        failures.push(`${phase}:mobile-body-state`);
      }
      if (
        before[phase].body &&
        !equal(mobile.page.blocks, mobile.previousBlocks)
      ) {
        failures.push(`${phase}:mobile-legacy-blocks`);
      }
      if (!orderedWithin(mobile.previousBlocks, mobile.page.blocks)) {
        failures.push(`${phase}:mobile-lost-blocks`);
      }
    }
  }
  return failures;
};
