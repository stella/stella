// parser-output-unchanged: [case-law-citations] graph admission carries its lock mode; extracted citations are unchanged.
import { panic } from "better-result";
import type { SQL } from "drizzle-orm";

import {
  lockCitationGraphGate,
  tryLockCitationGraphGate,
} from "@/api/lib/db/aggregate-lock";
import { isLocalTestRun } from "@/api/runtime-mode";

type CitationGraphExecutor = {
  execute: (query: SQL) => Promise<unknown>;
};

const CITATION_GRAPH_HELD = Symbol("citation-graph-held");

type CitationGraphGateMode = "shared" | "exclusive";
let graphGateMode: CitationGraphGateMode = "exclusive";

/**
 * Admits ordinary graph writers shared for the rest of a test and returns
 * the restore function, so race tests can prove a protocol that does not
 * lean on the exclusive gate. Processes outside a test run keep it exclusive.
 */
export const setCitationGraphGateModeForTesting = (
  mode: CitationGraphGateMode,
): (() => void) => {
  if (!isLocalTestRun()) {
    panic(
      "setCitationGraphGateModeForTesting is only available to local test runs.",
    );
  }
  const previous = graphGateMode;
  graphGateMode = mode;
  return () => {
    graphGateMode = previous;
  };
};

/**
 * A transaction admitted before any decision, identifier or citation row
 * lock. Its mode is what the admission guarantees: an ordinary writer's is
 * either, so only an exclusive admission satisfies an exclusive parameter.
 */
export type CitationGraphTransaction<
  TTx extends CitationGraphExecutor = CitationGraphExecutor,
  Mode extends CitationGraphGateMode = CitationGraphGateMode,
> = TTx & { readonly [CITATION_GRAPH_HELD]: Mode };

type GraphTransactionRunner<TTx extends CitationGraphExecutor> = <T>(
  run: (tx: TTx) => Promise<T>,
) => Promise<T>;

/**
 * Admit graph work before any domain row lock. Scoped and root factories begin
 * a transaction here. Adaptive maintenance may adapt its existing transaction
 * after admission/checkpoint work, provided it has touched no decision,
 * identifier or citation rows; those control rows are outside the graph.
 */
export const runCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: GraphTransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx>) => Promise<T>,
): Promise<T> =>
  await transact(async (tx) => {
    const mode = graphGateMode;
    await lockCitationGraphGate({ tx, mode });
    return await run(Object.assign(tx, { [CITATION_GRAPH_HELD]: mode }));
  });

/**
 * Admit graph work that no other graph transaction may run beside, whatever
 * mode ordinary writers take: a writer that decides from the absence of rows
 * another writer could be inserting.
 */
export const runExclusiveCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: GraphTransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
): Promise<T> =>
  await transact(async (tx) => {
    await lockCitationGraphGate({ tx, mode: "exclusive" });
    return await run(
      Object.assign(tx, { [CITATION_GRAPH_HELD]: "exclusive" } as const),
    );
  });

/** A busy graph declines the standing walk before it reads or writes rows. */
export const tryCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: GraphTransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
): Promise<T | null> =>
  await transact(async (tx) => {
    if (!(await tryLockCitationGraphGate(tx))) {
      return null;
    }
    return await run(
      Object.assign(tx, { [CITATION_GRAPH_HELD]: "exclusive" } as const),
    );
  });
