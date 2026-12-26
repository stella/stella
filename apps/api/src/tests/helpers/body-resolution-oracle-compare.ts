import { readerSelectionMatches } from "@stll/legal-ast/case-law-reader";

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
  paragraphs: value.paragraphs.map(
    (p) =>
      [
        p.id,
        p.anchorId,
        p.type,
        p.role,
        oracleTextToken(p.text),
        oracleTextToken(canonicalOracleJson(p.inlines)),
      ] as const,
  ),
  pieces: value.pieces.map(
    (p) => [p.anchorId, oracleTextToken(p.text)] as const,
  ),
  citations: value.citations.map(
    (c) => [c.blockId, c.start, c.end, c.text] as const,
  ),
  selectors: value.selectors.map(
    (s) =>
      [
        s.anchorId,
        s.start,
        s.end,
        s.quote,
        oracleTextToken(s.pieceText),
      ] as const,
  ),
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
      before.pieces.filter((piece) => piece[0] === selector[0]).length !== 1
    ) {
      continue;
    }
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

const mobileIdentityIssues = (
  mobile: NonNullable<RawSnapshot["mobile"]>,
  phase: "stored" | "hydrated",
): string[] => {
  const failures: string[] = [];
  const identities = mobile.owners.map(({ id }) => id);
  if (new Set(identities).size !== identities.length) {
    failures.push(`${phase}:mobile-duplicate-identity`);
  }
  for (const owner of mobile.owners) {
    if (
      mobile.owners.filter(
        (candidate) =>
          candidate.id === owner.id && candidate.text === owner.text,
      ).length !== 1
    ) {
      failures.push(`${phase}:mobile-selector-owner`);
    }
  }
  if ((mobile.page.headnote?.text ?? null) !== mobile.wireHeadnote) {
    failures.push(`${phase}:mobile-headnote`);
  }
  return failures;
};

/** Identity ownership on actual rendered surfaces, independent of a recording. */
const bodyIdentityIssues = (
  raw: RawSnapshot,
  phase: "stored" | "hydrated",
): string[] => {
  if ("supplementDiagnostic" in raw && raw.supplementDiagnostic !== null) {
    return [];
  }
  const failures: string[] = [];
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
    if (!raw.fullSelectionMatches) {
      failures.push(`${phase}:full-selection-owner`);
    }
    if (!raw.savedSelectionMatches) {
      failures.push(`${phase}:saved-selection-owner`);
    }
  }
  if ("web" in raw) {
    const owners = raw.web.owners;
    if (!unique(owners.map(({ anchorId }) => anchorId))) {
      failures.push(`${phase}:web-duplicate-anchor`);
    }
    for (const piece of raw.pieces) {
      const matches = owners.filter(
        (owner) => owner.anchorId === piece.anchorId,
      );
      if (matches.length !== 1 || matches[0]?.text !== piece.text) {
        failures.push(`${phase}:web-selector-owner`);
      }
    }
  }
  if (
    "app" in raw &&
    raw.app !== null &&
    (!unique(raw.app.identities.map(({ id }) => id)) ||
      !unique(raw.app.identities.map(({ anchorId }) => anchorId)))
  ) {
    failures.push(`${phase}:app-duplicate-identity`);
  }
  if (
    "app" in raw &&
    raw.app !== null &&
    !equal(raw.app.identities, raw.app.secondPassIdentities)
  ) {
    failures.push(`${phase}:app-second-projection`);
  }
  if ("mcp" in raw) {
    const owners = raw.mcp.owners;
    if (
      new Set(owners.map(({ position }) => position)).size !== owners.length
    ) {
      failures.push(`${phase}:mcp-duplicate-position`);
    }
    for (const owner of owners) {
      if (
        owners.filter(
          (candidate) =>
            candidate.position === owner.position &&
            candidate.text === owner.text,
        ).length !== 1 ||
        !raw.mcp.text?.includes(owner.text)
      ) {
        failures.push(`${phase}:mcp-selector-owner`);
      }
    }
  }
  if (raw.mobile !== null) {
    failures.push(...mobileIdentityIssues(raw.mobile, phase));
  }
  return failures;
};

export const bodyResolutionIdentityIssues = (
  row: BodyResolutionOracleRow,
): string[] =>
  (["stored", "hydrated"] as const).flatMap((phase) =>
    bodyIdentityIssues(row.result[phase], phase),
  );

/**
 * What the court printed as its case number is the decision's text: each
 * surface shows it once, though the record states the same number beside it.
 * The recorded inputs print none, so no recording can notice its loss.
 */
export const printedCaseNumberIssues = (
  row: BodyResolutionOracleRow,
  printed: string,
): string[] =>
  (["stored", "hydrated"] as const).flatMap((phase) => {
    const result = row.result[phase];
    if (result.status !== "read") {
      return [`${phase}:printed-number-not-read`];
    }
    const { mcp, mobile, web } = result;
    const shown = {
      mcp: (mcp.text?.split(printed).length ?? 1) - 1,
      mobile: mobile?.owners.filter(({ text }) => text === printed).length ?? 0,
      web: web.owners.filter(({ text }) => text === printed).length,
    };
    return Object.entries(shown).flatMap(([surface, times]) =>
      times === 1 ? [] : [`${phase}:printed-number-${surface}`],
    );
  });

const historicalOwnershipIssues = (
  before: CompactOracleSnapshot,
  raw: RawSnapshot,
): string[] => {
  const issues: string[] = [];
  for (const [anchorId, textToken] of before.pieces) {
    const oldOwners = before.pieces.filter(([anchor]) => anchor === anchorId);
    const owners = raw.pieces.filter((piece) => piece.anchorId === anchorId);
    if (
      owners.length !== oldOwners.length ||
      !owners.some((owner) => equal(oracleTextToken(owner.text), textToken))
    ) {
      issues.push("historical-piece-owner");
    }
  }
  for (const [anchorId, startOffset, endOffset, quote] of before.selectors) {
    // Existing ambiguous MAIN outputs are preserved, not repaired by supplementation.
    if (before.pieces.filter(([anchor]) => anchor === anchorId).length !== 1) {
      continue;
    }
    if (
      !readerSelectionMatches(raw.pieces, [
        { anchorId, startOffset, endOffset, quote },
      ])
    ) {
      issues.push("historical-selector-owner");
    }
  }
  return issues;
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
  const failures = bodyResolutionIdentityIssues(row);
  if (before.hydrationStarts !== result.replacements) {
    failures.push("hydration-start");
  }
  for (const phase of ["stored", "hydrated"] as const) {
    const raw = result[phase];
    const after = compactOracleSnapshot(raw);
    failures.push(
      ...historicalOwnershipIssues(before[phase], raw).map(
        (failure) => `${phase}:${failure}`,
      ),
      ...compareSnapshot(before[phase], after).map(
        (failure) => `${phase}:${failure}`,
      ),
    );
    if (
      "supplementDiagnostic" in raw &&
      raw.supplementDiagnostic !== null &&
      !equal(before[phase], after)
    ) {
      failures.push(`${phase}:withheld-main-output`);
    }
    const mobile = row.result[phase].mobile;
    if (mobile !== null) {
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
