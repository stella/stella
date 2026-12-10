/**
 * One canonical row's projection under one generation, decided the same way
 * on every path that derives one: the material read, the desired-state
 * writers, the source batch derivation and the bootstrap seed.
 *
 * The order is the rule. An erasure is decided first, from fields no shape
 * check reads, so a row always leaves an index it should leave. Only an
 * upsert then asks whether the row can become projection input: an anomaly
 * the batch read found in it (`groupCaseLawIdentifiersByDecision`), or a
 * panic deriving its input or descriptor, is that row's own outcome. Every
 * lookup in a batch-wide read is resolved before a row is built, and what
 * the manifest answers for the row's jurisdiction before its input is
 * derived (`corpusIndexProjectionTarget`), both outside this rule, so a lost
 * lookup or a jurisdiction the manifest cannot place still fails the batch.
 */
import { Panic, panic, Result } from "better-result";

import {
  corpusIndexIdFromManifest,
  type CorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type { CorpusProjectionCanonicalInvalid } from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  type CorpusIndexProjectionDescriptor,
  corpusIndexProjectionErases,
  type CorpusIndexProjectionErasureGate,
  type CorpusIndexProjectionInput,
  corpusIndexProjectionTarget,
  deriveCorpusIndexProjectionDescriptor,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";

type RowPart<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Run one row's own derivation. A panic is an invariant the row breaks, so it
 * is the row's outcome; any other error is not the row's to answer and fails
 * the caller, carried as the cause of a new panic.
 */
const rowPart = <T>(derive: () => T): RowPart<T> => {
  // Boxed so the result is never taken for a promise, whatever `T` is.
  const derived = Result.try({
    try: () => ({ derived: derive() }),
    catch: (error: unknown) => error,
  });
  if (derived.isOk()) {
    return { ok: true, value: derived.value.derived };
  }
  if (Panic.is(derived.error)) {
    return { ok: false, reason: derived.error.message };
  }
  return panic("Corpus projection derivation failed", derived.error);
};

const once = <T>(derive: () => T): (() => RowPart<T>) => {
  let part: RowPart<T> | undefined;
  return () => {
    part ??= rowPart(derive);
    return part;
  };
};

/** A canonical row with every batch lookup it needs already resolved. */
export type CorpusProjectionRow<TInput extends CorpusIndexProjectionInput> = {
  family: TInput["family"];
  /** Read for scope coverage, which no derivation decides. */
  jurisdiction: string;
  gate: () => RowPart<CorpusIndexProjectionErasureGate>;
  anomaly: CorpusProjectionCanonicalInvalid | undefined;
  input: () => RowPart<TInput>;
};

/**
 * A row whose erasure fields and input are each derived at most once, however
 * many generations ask, and only when one does.
 */
export const corpusProjectionRow = <TInput extends CorpusIndexProjectionInput>({
  family,
  jurisdiction,
  anomaly,
  gate,
  input,
}: {
  family: TInput["family"];
  jurisdiction: string;
  anomaly?: CorpusProjectionCanonicalInvalid | undefined;
  gate: () => CorpusIndexProjectionErasureGate;
  input: () => TInput;
}): CorpusProjectionRow<TInput> => ({
  family,
  jurisdiction,
  anomaly,
  gate: once(gate),
  input: once(input),
});

export type CorpusProjectionRowOutcome<
  TInput extends CorpusIndexProjectionInput,
> =
  | { type: "erase" }
  | {
      type: "upsert";
      descriptor: Extract<
        CorpusIndexProjectionDescriptor,
        { action: "upsert" }
      >;
      input: TInput;
    }
  | { type: "invalid"; invalid: CorpusProjectionCanonicalInvalid };

const derivationPanic = (reason: string) =>
  ({
    type: "invalid",
    invalid: { code: "derivation_panic", reason },
  }) as const;

/** What `manifest`'s generation is owed for `row`. */
export const deriveCorpusProjectionRow = <
  TInput extends CorpusIndexProjectionInput,
>(
  manifest: CorpusIndexManifest,
  row: CorpusProjectionRow<TInput>,
): CorpusProjectionRowOutcome<TInput> => {
  if (manifest.family !== row.family) {
    return panic(
      `Corpus projection family mismatch: ${manifest.family}/${row.family}`,
    );
  }
  const gate = row.gate();
  if (!gate.ok) {
    return derivationPanic(gate.reason);
  }
  if (corpusIndexProjectionErases(manifest, gate.value)) {
    return { type: "erase" };
  }
  // The manifest's answers for the row's jurisdiction, outside the row's own
  // derivation: a generation that cannot place the row is misconfigured, and
  // that fails the caller rather than quarantining a healthy row.
  const target = corpusIndexProjectionTarget(manifest, row.jurisdiction);
  if (row.anomaly !== undefined) {
    return { type: "invalid", invalid: row.anomaly };
  }
  const input = row.input();
  if (!input.ok) {
    return derivationPanic(input.reason);
  }
  if (input.value.jurisdiction !== row.jurisdiction) {
    return panic(
      `Corpus projection input left its row's jurisdiction: ${row.jurisdiction}/${input.value.jurisdiction}`,
    );
  }
  const descriptor = rowPart(() =>
    deriveCorpusIndexProjectionDescriptor(manifest, input.value, target),
  );
  if (!descriptor.ok) {
    return derivationPanic(descriptor.reason);
  }
  const derived = descriptor.value;
  return derived.action === "erase"
    ? { type: "erase" }
    : { type: "upsert", descriptor: derived, input: input.value };
};

/**
 * The fingerprint a seed records for a row it quarantines. No derivation
 * produces it, so the state never holds what the row derives once the row
 * can become input again, and the first writer to derive it rewrites it.
 */
const QUARANTINED_SEED_FINGERPRINT = "0".repeat(64);

/**
 * The index a row of `jurisdiction` routes to in the manifest's generation,
 * from the manifest and the jurisdiction alone, as `deriveCorpusProjectionRow`
 * resolves it. A writer compares a held copy's index with it to tell a copy
 * left under another route.
 */
export const corpusProjectionRowIndexId = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): string => corpusIndexIdFromManifest(manifest, jurisdiction);

/**
 * The desired upsert a writer records for a generation whose upsert the row
 * cannot become (`QUARANTINED_SEED_FINGERPRINT`, on the row's index). Every
 * writer that must account for such a generation writes this one descriptor:
 * the seeder, and the canonical writers that quarantine a generation whose
 * state is missing, desires an erasure the row no longer owes, or desires an
 * upsert derived from an earlier row. The index is resolved from the manifest
 * and the jurisdiction alone, as `deriveCorpusProjectionRow` resolves it
 * before it judges the row, so a jurisdiction the manifest cannot place has
 * already failed the caller.
 */
export const corpusProjectionQuarantineSeed = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): Extract<CorpusIndexProjectionDescriptor, { action: "upsert" }> => ({
  action: "upsert",
  fingerprint: QUARANTINED_SEED_FINGERPRINT,
  indexId: corpusProjectionRowIndexId(manifest, jurisdiction),
});

/**
 * What a seeder (the bootstrap page) writes for a row it must account for.
 * A row that cannot become input is seeded on its index under
 * `QUARANTINED_SEED_FINGERPRINT`, and `invalid` says why, for the seeder to
 * quarantine it once written. The index comes from the manifest and the
 * jurisdiction alone, outside the row's own derivation, as
 * `deriveCorpusProjectionRow` resolves it: a jurisdiction the manifest
 * cannot place fails the seeder, whatever the row's own outcome.
 */
export const corpusProjectionSeedDescriptor = (
  manifest: CorpusIndexManifest,
  row: CorpusProjectionRow<CorpusIndexProjectionInput>,
): {
  descriptor: CorpusIndexProjectionDescriptor;
  invalid: CorpusProjectionCanonicalInvalid | undefined;
} => {
  const outcome = deriveCorpusProjectionRow(manifest, row);
  switch (outcome.type) {
    case "erase":
      return { descriptor: { action: "erase" }, invalid: undefined };
    case "upsert":
      return { descriptor: outcome.descriptor, invalid: undefined };
    case "invalid":
      return {
        descriptor: corpusProjectionQuarantineSeed(manifest, row.jurisdiction),
        invalid: outcome.invalid,
      };
    default:
      outcome satisfies never;
      return panic(`Unhandled row outcome: ${String(outcome)}`);
  }
};
