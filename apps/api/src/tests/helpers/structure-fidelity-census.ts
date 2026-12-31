/**
 * Structure-fidelity findings over every adapter's recorded fixtures.
 *
 * The fixtures are the ones the parser-output harness already replays through
 * each adapter's current parser (`scripts/parser-output-fixtures.ts`), so the
 * census reads exactly what ingestion would store from them. The guard test
 * holds the census to a shrink-only baseline;
 * `apps/api/scripts/update-structure-fidelity-baseline.ts` writes it.
 */

import { fileURLToPath } from "node:url";

import { plKisDocumentRules } from "@stll/case-law-adapters/pl-kis";
import {
  type StructureFidelityDocument,
  structureFidelityIn,
} from "@stll/case-law-parsers/structure-fidelity";
import { isDocumentAst } from "@stll/legal-ast/document-ast";

import { isRecord } from "@/api/lib/type-guards";
import type { StructureFidelityCensus } from "@/api/tests/helpers/structure-fidelity-baseline";

import {
  CONFORMANCE_FIXTURE,
  visitParserOutputs,
} from "../../../../../scripts/parser-output-fixtures.ts";

export type StructureFidelityCensusResult = {
  census: StructureFidelityCensus;
  replayedSources: readonly string[];
  /** Adapters with at least one recorded fixture that yields a document. */
  documentedAdapters: ReadonlySet<string>;
};

export const structureFidelityRepositoryRoot = (moduleUrl: string) =>
  fileURLToPath(new URL("../../../../../", moduleUrl));

const REPOSITORY_ROOT = structureFidelityRepositoryRoot(import.meta.url);

/** The persisted decision of an output: a decision, or a supplement's document. */
const decisionOf = (output: unknown): Record<string, unknown> | null => {
  if (!isRecord(output)) {
    return null;
  }
  const document = output["document"];
  return isRecord(document) ? document : output;
};

/**
 * What a source's documents are, where a source publishes more than
 * decisions; every other source's documents are decisions.
 */
const DOCUMENT_OF: Readonly<
  Partial<
    Record<
      string,
      (decision: Record<string, unknown>) => StructureFidelityDocument
    >
  >
> = {
  "pl-kis": ({ decisionType }) =>
    plKisDocumentRules(
      typeof decisionType === "string" ? decisionType : undefined,
    )
      ? "decision"
      : "other",
};

const findingsOf = (
  adapter: string,
  decision: Record<string, unknown>,
): StructureFidelityCensus[string][string] | null => {
  const { documentAst, fulltext, language } = decision;
  if (!isDocumentAst(documentAst)) {
    return typeof fulltext === "string" && fulltext.trim().length > 0
      ? [
          {
            rule: "ast-missing",
            anchorId: "document",
            excerpt: fulltext.slice(0, 120),
          },
        ]
      : null;
  }
  return structureFidelityIn(
    documentAst.blocks,
    typeof language === "string" ? language : undefined,
    DOCUMENT_OF[adapter]?.(decision) ?? "decision",
  );
};

export const collectStructureFidelityCensus =
  async (): Promise<StructureFidelityCensusResult> => {
    const replayedSources: string[] = [];
    // Preserve the harness's first-seen adapter order in baseline updates.
    const byAdapter = new Map<string, StructureFidelityCensus[string]>();
    const documentedAdapters = new Set<string>();
    await visitParserOutputs(
      REPOSITORY_ROOT,
      ({ adapter, fixture, output }) => {
        if (fixture === CONFORMANCE_FIXTURE) {
          replayedSources.push(adapter);
        }
        const rows = byAdapter.get(adapter) ?? {};
        byAdapter.set(adapter, rows);
        const decision = decisionOf(output);
        const findings =
          decision === null ? null : findingsOf(adapter, decision);
        if (findings === null) {
          return;
        }
        documentedAdapters.add(adapter);
        if (findings.length === 0) {
          return;
        }
        rows[fixture] = findings;
      },
    );
    const census = Object.fromEntries(
      [...byAdapter].filter(([, rows]) => Object.keys(rows).length > 0),
    );
    return { census, documentedAdapters, replayedSources };
  };
