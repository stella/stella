import { Result } from "better-result";
import * as v from "valibot";

import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import {
  ECJ_FIRST_MONTH,
  ECJ_LANGUAGES,
  type EcjCelexVariant,
  ecjListingIdentity,
  isValidCelex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";

export const tipVariantSchema = v.strictObject({
  celex: v.pipe(v.string(), v.check(isValidCelex)),
  language: v.picklist(ECJ_LANGUAGES),
});

export const MAX_TIP_VARIANTS = 500;

export const tipWindowSchema = v.strictObject({
  dateFrom: v.pipe(v.string(), v.isoDate()),
  dateTo: v.pipe(v.string(), v.isoDate()),
});

export const tipPlanSchema = v.strictObject({
  version: v.literal(1),
  window: tipWindowSchema,
  identityDigest: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  listed: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  candidates: v.pipe(v.array(tipVariantSchema), v.maxLength(MAX_TIP_VARIANTS)),
});

export type TipPlan = v.InferOutput<typeof tipPlanSchema>;
type TipWindow = TipPlan["window"];

export const isClosedTipWindow = (
  { dateFrom, dateTo }: TipWindow,
  today: string,
): boolean => {
  const dates = Result.try(() => [
    Temporal.PlainDate.from(dateFrom),
    Temporal.PlainDate.from(dateTo),
  ]);
  return (
    dates.isOk() &&
    dates.value[0]?.toString() === dateFrom &&
    dates.value[1]?.toString() === dateTo &&
    dateFrom >= `${ECJ_FIRST_MONTH}-01` &&
    dateFrom <= dateTo &&
    dateTo < today &&
    dateFrom.slice(0, 7) === dateTo.slice(0, 7)
  );
};

export type TipWriteOutcome =
  | { type: "processed" }
  | { type: "unavailable" }
  | { type: "rejected"; reason: string }
  | { type: "pipeline-failed"; reason: string }
  | {
      type: "publisher-server-error";
      status: number;
      retryAfter: string | null;
    };

type TipOptions = {
  window: TipWindow;
  maxVariants: number;
  signal: AbortSignal;
  list: (window: TipWindow) => Promise<readonly EcjCelexVariant[]>;
  held: (variants: readonly EcjCelexVariant[]) => Promise<ReadonlySet<string>>;
} & (
  | { mode: "plan" }
  | {
      mode: "apply";
      plan: TipPlan;
      ingest: (variant: EcjCelexVariant) => Promise<TipWriteOutcome>;
      recordProof: (
        reading: 1 | 2,
        digest: string,
        listed: number,
      ) => Promise<void>;
      recordHeld: (variants: readonly EcjCelexVariant[]) => Promise<void>;
    }
);

const keyOf = (variant: EcjCelexVariant) =>
  listingIdentityKey(ecjListingIdentity(variant));

const keyedVariants = (variants: readonly EcjCelexVariant[]) => {
  const keyed = new Map<string, EcjCelexVariant>();
  for (const variant of variants) {
    const key = keyOf(variant);
    if (key !== null) {
      keyed.set(key, variant);
    }
  }
  return keyed;
};

export const runTipWindow = async (options: TipOptions) => {
  const { window, signal, maxVariants } = options;
  signal.throwIfAborted();
  const first = keyedVariants(await options.list(window));
  const keys = [...first.keys()].toSorted();
  const identityDigest = sha256Hex(JSON.stringify(keys));
  if (options.mode === "apply") {
    await options.recordProof(1, identityDigest, first.size);
  }
  signal.throwIfAborted();
  const second = keyedVariants(await options.list(window));
  if (options.mode === "apply") {
    const secondDigest = sha256Hex(
      JSON.stringify([...second.keys()].toSorted()),
    );
    await options.recordProof(2, secondDigest, second.size);
  }
  if (first.size !== second.size || keys.some((key) => !second.has(key))) {
    return {
      type: "listing-changed",
      first: first.size,
      second: second.size,
    } as const;
  }
  if (
    options.mode === "apply" &&
    options.plan.identityDigest !== identityDigest
  ) {
    return { type: "plan-changed" } as const;
  }

  if (options.mode === "plan") {
    signal.throwIfAborted();
    const held = await options.held([...first.values()]);
    const candidates = keys
      .flatMap((key) => {
        const variant = first.get(key);
        return variant === undefined || held.has(key) ? [] : [variant];
      })
      .slice(0, maxVariants);
    return {
      type: "planned",
      plan: {
        version: 1,
        window,
        identityDigest,
        listed: first.size,
        candidates,
      },
    } as const;
  }

  const candidates = keyedVariants(options.plan.candidates);
  if ([...candidates.keys()].some((key) => !first.has(key))) {
    return { type: "plan-changed" } as const;
  }
  signal.throwIfAborted();
  const held = await options.held([...candidates.values()]);
  await options.recordHeld(
    [...candidates].flatMap(([key, variant]) =>
      held.has(key) ? [variant] : [],
    ),
  );
  let attempted = 0;
  for (const [key, variant] of candidates) {
    if (held.has(key)) {
      continue;
    }
    if (attempted >= maxVariants) {
      return { type: "variant-budget", attempted } as const;
    }
    signal.throwIfAborted();
    attempted++;
    const outcome = await options.ingest(variant);
    if (outcome.type === "pipeline-failed") {
      return {
        type: "failed",
        step: "process-decision",
        variant,
        reason: outcome.reason,
        attempted,
      } as const;
    }
  }
  return { type: "complete", attempted } as const;
};
