/**
 * Replay-safety conformance for every registered crawling adapter.
 *
 * The fixture and adapter maps are both total over the registry. Adding an
 * adapter therefore enrolls it here without another hand-maintained list.
 */
import { describe, expect, test } from "bun:test";

import { TEXT_FIELD_TYPE } from "@stll/api-contract/case-law-text-field";
import {
  adapterHasStoredRawReader,
  ADAPTERS_WITHOUT_STORED_RAW_READER,
  type AdapterWithoutStoredRawReader,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
  type StoredRawReparseRejection,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  headMatterPrecedesBody,
  withUniqueBlockIdentities,
} from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import { listAdapters } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { loadParserFingerprint } from "@/api/handlers/case-law/ingestion/adapters/replay-parser-fingerprints";
import { commitReplaySafeIngestionBatch } from "@/api/lib/replay-safe-ingestion";
import type { IngestionTransactionRunner } from "@/api/lib/replay-safe-ingestion";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  buildCaseLawFixture,
  replayParsedOutput as parsedOutput,
  replayParserFingerprint as fingerprint,
} from "@/api/tests/helpers/case-law-parity";

const compareCodeUnits = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

type DurableRow = {
  readonly id: string;
  readonly output: string;
};

type State = {
  checkpoint: string | null;
  rows: Map<string, DurableRow>;
};

type Transaction = { state: State };

const identityOf = (decision: IngestionResult): string =>
  decision.sourceDocumentId ??
  `${decision.sourceUrl ?? "(no source URL)"}\u0000${decision.caseNumber}`;

const transactionRunner =
  (state: State): IngestionTransactionRunner<Transaction> =>
  async (work) => {
    const pending: State = {
      checkpoint: state.checkpoint,
      rows: new Map(state.rows),
    };
    const result = await work({ state: pending });
    state.checkpoint = pending.checkpoint;
    state.rows = pending.rows;
    return result;
  };

const persistItems = (
  transaction: Transaction,
  decisions: readonly IngestionResult[],
): void => {
  for (const decision of decisions) {
    const id = identityOf(decision);
    transaction.state.rows.set(id, { id, output: parsedOutput(decision) });
  }
};

const persistCheckpoint = (
  transaction: Transaction,
  checkpoint: string,
): void => {
  transaction.state.checkpoint = checkpoint;
};

const snapshotOf = (state: State) => ({
  checkpoint: state.checkpoint,
  rows: [...state.rows.values()].toSorted((left, right) =>
    compareCodeUnits(left.id, right.id),
  ),
});

const commit = async (
  state: State,
  checkpoint: string,
  items: readonly IngestionResult[],
  failCheckpoint = false,
) =>
  await commitReplaySafeIngestionBatch({
    checkpoint,
    items,
    persistCheckpoint: async (transaction, nextCheckpoint) => {
      if (failCheckpoint) {
        throw new Error("injected failure before checkpoint persistence");
      }
      persistCheckpoint(transaction, nextCheckpoint);
    },
    persistItems,
    runInTransaction: transactionRunner(state),
  });

const emptyState = (): State => ({ checkpoint: null, rows: new Map() });

describe("every case-law adapter is replay safe", () => {
  for (const adapter of listAdapters()) {
    test(`${adapter.key}: fixture output and transactional replay conform`, async () => {
      const fixture = CASE_LAW_CONFORMANCE_FIXTURES[adapter.key];
      const originalFetch = globalThis.fetch;
      const first = await buildCaseLawFixture(fixture());
      const replay = await buildCaseLawFixture(fixture());
      for (const decision of [first, replay]) {
        if ("blocks" in decision.documentAst) {
          expect(
            headMatterPrecedesBody(decision.documentAst.blocks),
            `${adapter.key}: head matter follows the decision body`,
          ).toBe(true);
        }
      }
      expect(globalThis.fetch).toBe(originalFetch);

      expect(identityOf(replay), "replay changed the durable identity").toBe(
        identityOf(first),
      );
      expect(parsedOutput(replay), "replay changed the parsed row").toBe(
        parsedOutput(first),
      );

      const replayed = emptyState();
      await commit(replayed, "fixture:1", [first]);
      const fixedPoint = snapshotOf(replayed);
      await commit(replayed, "fixture:1", [replay]);
      expect(snapshotOf(replayed)).toEqual(fixedPoint);

      const uninterrupted = emptyState();
      await commit(uninterrupted, "fixture:1", [first]);
      const interrupted = emptyState();
      expect(
        await rejectionOf(commit(interrupted, "fixture:1", [first], true)),
      ).toMatchObject({
        message: "injected failure before checkpoint persistence",
      });
      expect(snapshotOf(interrupted)).toEqual({ checkpoint: null, rows: [] });
      await commit(interrupted, "fixture:1", [replay]);
      expect(snapshotOf(interrupted)).toEqual(snapshotOf(uninterrupted));

      const second = {
        ...first,
        sourceDocumentId: `${identityOf(first)}:next-batch`,
      };
      expect(
        await rejectionOf(commit(interrupted, "fixture:2", [second], true)),
      ).toMatchObject({
        message: "injected failure before checkpoint persistence",
      });
      expect(snapshotOf(interrupted)).toEqual(snapshotOf(uninterrupted));

      // A parser's own output repeats no block identity. Where one can (the
      // Slovak parsers read a title set over two lines as two title
      // headings), `sanitizeResult` re-keys the repeat before storage and the
      // parser's version says so; any other parser repeating one here would
      // need the same version decision.
      const blocks =
        "blocks" in first.documentAst ? first.documentAst.blocks : [];
      expect(
        withUniqueBlockIdentities(blocks),
        "parser output repeats a block identity",
      ).toEqual(blocks);

      const parserSnapshot = await loadParserFingerprint(adapter.key);

      expect(parserSnapshot).toEqual({
        version: PARSER_VERSIONS[adapter.key],
        fingerprint: fingerprint(first),
      });

      for (const [field, value] of Object.entries(first.textFields)) {
        switch (value.type) {
          case TEXT_FIELD_TYPE.ABSENT:
            expect(
              value.reason.length,
              `${field} has an empty absence reason`,
            ).toBeGreaterThan(0);
            break;
          case TEXT_FIELD_TYPE.PRESENT:
            expect(
              value.text.trim().length,
              `${field} uses an empty string for absence`,
            ).toBeGreaterThan(0);
            break;
          default:
            value satisfies never;
        }
      }
    });
  }
});

type NullIdExceptionBehavior =
  | { readonly kind: "rejected"; readonly rejection: StoredRawReparseRejection }
  | { readonly kind: "undeclared-parse" }
  | { readonly kind: "parses-without-id" }
  | { readonly kind: "object-reader-required" };

type NullIdConformanceClass =
  | { readonly kind: "declares-adoption" }
  | {
      readonly kind: "exception";
      readonly behavior: NullIdExceptionBehavior;
      readonly reason: string;
    }
  | { readonly kind: "no-stored-raw-reader"; readonly reason: string }
  | { readonly kind: "id-not-derivable"; readonly reason: string };

type ConformanceClassFor<TKey extends AdapterKey> =
  TKey extends AdapterWithoutStoredRawReader
    ? NullIdConformanceClass
    : Exclude<
        NullIdConformanceClass,
        { readonly kind: "no-stored-raw-reader" }
      >;

/**
 * Closed shrinking set of adapters still allowed to omit `reparseStoredRaw`.
 * A new source classified as `no-stored-raw-reader` fails both typecheck and
 * the test below; entries are only deleted once their reader lands.
 */
const ALLOWED_NO_STORED_RAW_READER = new Set<AdapterKey>([
  ADAPTER_KEYS.AT_FINDOK,
]);

/**
 * Total classification over every registered crawling adapter for null-id
 * stored-raw replay. Adding a new adapter to `ADAPTER_KEYS` fails to compile
 * until it is classified here; no adapter is silently skipped.
 */
const NULL_ID_CONFORMANCE_CLASS: {
  readonly [TKey in AdapterKey]: ConformanceClassFor<TKey>;
} = {
  [ADAPTER_KEYS.CZ_NS]: { kind: "declares-adoption" },
  [ADAPTER_KEYS.CZ_US]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
    },
    reason:
      "cz-us reparseStoredRaw still requires stored.sourceDocumentId directly",
  },
  [ADAPTER_KEYS.UK_FCL]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
    },
    reason:
      "uk-fcl reparseStoredRaw still requires stored.sourceDocumentId directly",
  },
  [ADAPTER_KEYS.SK_US]: {
    kind: "exception",
    behavior: { kind: "object-reader-required" },
    reason:
      "sk-us reparseStoredRaw reads its external capture before checking stored.sourceDocumentId",
  },
  [ADAPTER_KEYS.SK_COURTS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
    },
    reason:
      "sk-courts fixture requires a stored PDF capture before identity checks",
  },
  [ADAPTER_KEYS.EU_ECJ]: {
    kind: "exception",
    behavior: { kind: "undeclared-parse" },
    reason:
      "eu-ecj reconstructs its composite celex:language id from metadata without declaring adoptedSourceDocumentId yet",
  },
  [ADAPTER_KEYS.CZ_NSS]: {
    kind: "exception",
    behavior: { kind: "parses-without-id" },
    reason:
      "cz-nss reparseStoredRaw leaves sourceDocumentId undefined when stored.sourceDocumentId is null",
  },
  [ADAPTER_KEYS.CZ_REGIONAL]: {
    kind: "exception",
    behavior: { kind: "undeclared-parse" },
    reason:
      "cz-regional parses from stored envelope without declaring adoptedSourceDocumentId yet",
  },
  [ADAPTER_KEYS.PL_COURTS]: {
    kind: "exception",
    behavior: { kind: "undeclared-parse" },
    reason:
      "pl-courts parses from stored payload without declaring adoptedSourceDocumentId yet",
  },
  [ADAPTER_KEYS.BR_TJDFT]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.BR_TST]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.COE_ECHR]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason:
      "HUDOC replay requires stored sourceDocumentId to match the listing",
  },
  [ADAPTER_KEYS.CZ_ISIR]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.CZ_UOHS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.ES_TC_BOE]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.HU_BHGY]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_KIO]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_KIS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_NCOURT]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_NSA]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_SN]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_TK]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_UODO]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.PL_UOKIK]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_ASYLGH]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_BKS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_BVWG]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_COURTS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_FINDOK]: {
    kind: "no-stored-raw-reader",
    reason: "FINDOK adapter has no reparseStoredRaw reader yet",
  },
  [ADAPTER_KEYS.AT_LVWG]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_UBAS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_UMSE]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_UVS]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_VERG]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_VFGH]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
  [ADAPTER_KEYS.AT_VWGH]: {
    kind: "exception",
    behavior: {
      kind: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
    },
    reason: "envelope-strict adapter rejects a missing sourceDocumentId column",
  },
};

const storedInputFrom = (
  decision: IngestionResult,
  overrides: Partial<StoredRawReparseInput> = {},
): StoredRawReparseInput => ({
  raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
  contentType: decision.sourceRawContentType ?? null,
  caseNumber: decision.caseNumber,
  sourceDocumentId: decision.sourceDocumentId ?? null,
  language: decision.language,
  court: decision.court,
  ecli: decision.ecli ?? null,
  decisionDate: decision.decisionDate ?? null,
  decisionType: decision.decisionType ?? null,
  sourceUrl: decision.sourceUrl ?? null,
  documentUrl: decision.documentUrl ?? null,
  metadata: decision.metadata,
  ...overrides,
});

const alternateIdOfSameShape = (id: string): string => {
  const hexDigits = "0123456789abcdef";
  const upperHexDigits = "0123456789ABCDEF";
  const candidate = id.replaceAll(/[0-9a-fA-F]/gu, (character) => {
    const lowerIndex = hexDigits.indexOf(character);
    if (lowerIndex !== -1) {
      return hexDigits.at((lowerIndex + 1) % hexDigits.length) ?? character;
    }
    const upperIndex = upperHexDigits.indexOf(character);
    if (upperIndex !== -1) {
      return (
        upperHexDigits.at((upperIndex + 1) % upperHexDigits.length) ?? character
      );
    }
    return character;
  });
  return candidate === id ? `${id}-alt` : candidate;
};

describe("every registered adapter is explicitly classified for null sourceDocumentId replay", () => {
  test("no-stored-raw-reader exceptions may only shrink and match the manifest", () => {
    const declaredWithoutReader = listAdapters()
      .filter(
        ({ key }) =>
          NULL_ID_CONFORMANCE_CLASS[key].kind === "no-stored-raw-reader",
      )
      .map(({ key }) => key);
    for (const key of declaredWithoutReader) {
      expect(
        ALLOWED_NO_STORED_RAW_READER.has(key),
        `${key} may not be added without a stored-raw reader`,
      ).toBe(true);
    }
    const expectedWithoutReader: readonly string[] = [
      ...ADAPTERS_WITHOUT_STORED_RAW_READER,
    ].toSorted();
    expect(expectedWithoutReader).toEqual(declaredWithoutReader.toSorted());
    for (const adapter of listAdapters()) {
      expect(
        adapterHasStoredRawReader(adapter.key),
        `${adapter.key}: manifest storedRawReader disagrees with adapter.reparseStoredRaw`,
      ).toBe(adapter.reparseStoredRaw !== undefined);
    }
  });

  for (const adapter of listAdapters()) {
    test(`${adapter.key}: null sourceDocumentId conformance`, async () => {
      const classification: NullIdConformanceClass =
        NULL_ID_CONFORMANCE_CLASS[adapter.key];
      if (classification.kind === "no-stored-raw-reader") {
        expect(adapter.reparseStoredRaw).toBeUndefined();
        return;
      }

      const reparse = adapter.reparseStoredRaw;
      expect(reparse).toBeDefined();
      if (reparse === undefined) {
        return;
      }

      const fixture = CASE_LAW_CONFORMANCE_FIXTURES[adapter.key];
      const crawled = await buildCaseLawFixture(fixture());
      const documentId = crawled.sourceDocumentId;
      expect(documentId).toBeDefined();
      expect(crawled.sourceRaw).toBeDefined();
      if (documentId === undefined || crawled.sourceRaw === undefined) {
        return;
      }

      if (classification.kind === "id-not-derivable") {
        const outcome = await reparse(
          storedInputFrom(crawled, { sourceDocumentId: null }),
        );
        expect(outcome.type).toBe("rejected");
        return;
      }

      if (classification.kind === "exception") {
        const { behavior } = classification;
        if (behavior.kind === "object-reader-required") {
          expect(
            await rejectionOf(
              Promise.resolve().then(
                async () =>
                  await reparse(
                    storedInputFrom(crawled, { sourceDocumentId: null }),
                  ),
              ),
            ),
          ).toMatchObject({
            message: "Stored document replay requires an object reader",
          });
          return;
        }
        const outcome = await reparse(
          storedInputFrom(crawled, { sourceDocumentId: null }),
        );
        if (behavior.kind === "rejected") {
          expect(outcome).toMatchObject({
            type: "rejected",
            rejection: behavior.rejection,
          });
        } else if (behavior.kind === "parses-without-id") {
          expect(outcome.type).toBe("parsed");
          expect(
            outcome.type === "parsed" ? outcome.result.sourceDocumentId : null,
          ).toBeUndefined();
        } else {
          expect(outcome).toMatchObject({
            type: "parsed",
            result: { sourceDocumentId: documentId },
          });
          expect("adoptedSourceDocumentId" in outcome).toBe(false);
        }
        return;
      }

      // `declares-adoption`: verify enveloped (or primary) form and plain form.
      const outcome = await reparse(
        storedInputFrom(crawled, { sourceDocumentId: null }),
      );
      expect(outcome).toMatchObject({
        type: "parsed",
        adoptedSourceDocumentId: documentId,
        result: { sourceDocumentId: documentId },
      });

      const otherId = alternateIdOfSameShape(documentId);
      expect(
        await reparse(storedInputFrom(crawled, { sourceDocumentId: otherId })),
      ).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      });

      const contradictedSourceUrl =
        crawled.sourceUrl?.replace(documentId, () => otherId) ?? null;
      if (
        contradictedSourceUrl !== null &&
        contradictedSourceUrl !== crawled.sourceUrl
      ) {
        expect(
          await reparse(
            storedInputFrom(crawled, {
              sourceDocumentId: null,
              sourceUrl: contradictedSourceUrl,
            }),
          ),
        ).toMatchObject({
          type: "rejected",
          rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        });
      }

      // Exercise the non-enveloped plain form (including "no id anywhere").
      const plainInput =
        crawled.sourceRawContentType === SOURCE_RAW_ENVELOPE_CONTENT_TYPE
          ? (() => {
              const parts = decodeSourceRawEnvelope(crawled.sourceRaw);
              if (
                parts?.["detail"] === undefined ||
                parts["print"] === undefined
              ) {
                throw new TypeError(
                  `Expected detail and print parts in ${adapter.key} envelope`,
                );
              }
              return storedInputFrom(crawled, {
                raw: new TextEncoder().encode(
                  JSON.stringify({
                    webHtml: parts["detail"],
                    printHtml: parts["print"],
                  }),
                ),
                contentType: "text/html",
              });
            })()
          : storedInputFrom(crawled);

      expect(
        await reparse({ ...plainInput, sourceDocumentId: null }),
      ).toMatchObject({
        type: "parsed",
        adoptedSourceDocumentId: documentId,
        result: { sourceDocumentId: documentId },
      });

      expect(
        await reparse({
          ...plainInput,
          sourceDocumentId: null,
          sourceUrl: contradictedSourceUrl,
        }),
      ).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      });

      expect(
        await reparse({
          ...plainInput,
          sourceDocumentId: null,
          sourceUrl: null,
          documentUrl: null,
          metadata: {},
        }),
      ).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      });
    });
  }
});
