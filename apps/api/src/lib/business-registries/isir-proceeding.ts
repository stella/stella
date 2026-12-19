import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { BoundedLruCache } from "@stll/collation";
import { Temporal } from "@stll/time";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

import {
  CZ_INSOLVENCY_PHASES,
  lookupIsirProceeding,
  parseIsirFileNumber,
} from "./entity-checks";
import {
  DOCKET_CACHE_MS,
  invalidFilingsCursor,
  ISIR_DOCKET_OUTPUT,
  listIsirDocket,
  readFilingsCursor,
} from "./isir-docket";

export const ISIR_PROCEEDING_OUTPUT = v.strictObject({
  fileNumber: v.string(),
  court: v.string(),
  courtCode: v.string(),
  phase: v.picklist(CZ_INSOLVENCY_PHASES),
  stateCode: v.nullable(v.string()),
  insolvencyDeclaredOn: v.nullable(v.string()),
  insolvencyEndedOn: v.nullable(v.string()),
  sourceDataAsOf: v.nullable(v.string()),
  source_url: v.nullable(v.string()),
  docket: ISIR_DOCKET_OUTPUT,
});

const STATE_CACHE_ENTRIES = 64;

type ProceedingLookup = Awaited<ReturnType<typeof lookupIsirProceeding>>;
type ProceedingState = Extract<ProceedingLookup, { status: "ok" }>["value"];

type IsirLookupOptions = {
  fileNumber: string;
  courtCode?: string | undefined;
  /** A cursor an earlier answer returned, for older filings. */
  cursor?: string | undefined;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

type IsirLookupDependencies = {
  lookupProceeding: typeof lookupIsirProceeding;
  listDocket: typeof listIsirDocket;
  now: () => number;
};

/**
 * Looks up an insolvency proceeding with its docket. The state is asked from
 * the register on every new lookup; a cursor continues one, so it reuses the
 * state that lookup answered and spends nothing more on it.
 */
export const createIsirLookup = ({
  lookupProceeding,
  listDocket,
  now,
}: IsirLookupDependencies) => {
  const states = new BoundedLruCache<
    string,
    { state: ProceedingState; expiresAtMs: number }
  >(STATE_CACHE_ENTRIES);

  return async ({
    fileNumber: printed,
    courtCode,
    cursor,
    permit,
    observer,
    signal,
  }: IsirLookupOptions) => {
    const parsed = parseIsirFileNumber({ fileNumber: printed, courtCode });
    if (parsed.status === "error") {
      return Result.err(parsed.error);
    }
    if (cursor !== undefined && readFilingsCursor(cursor) === null) {
      return invalidFilingsCursor(AGENT_INPUT_REFUSAL_REASON.malformedCursor);
    }
    const fileNumber = parsed.value;
    const key = `${fileNumber.courtCode} ${fileNumber.senate} INS ${fileNumber.serial}/${fileNumber.year}`;
    const answered = cursor === undefined ? undefined : states.get(key);
    const proceeding: ProceedingLookup =
      answered !== undefined && answered.expiresAtMs > now()
        ? Result.ok(answered.state)
        : await lookupProceeding({ fileNumber, observer, signal });
    if (proceeding.status === "error") {
      return Result.err(proceeding.error);
    }
    const state = proceeding.value;
    if (answered?.state !== state) {
      states.set(key, { state, expiresAtMs: now() + DOCKET_CACHE_MS });
    }
    const docket = await listDocket({
      fileNumber,
      sourceUrl: state.source_url,
      cursor,
      permit,
      observer,
      signal,
    });
    return docket.status === "error"
      ? Result.err(docket.error)
      : Result.ok({ ...state, docket: docket.value });
  };
};

export type IsirLookup = ReturnType<typeof createIsirLookup>;

let sharedLookup: IsirLookup | undefined;

export const lookupIsirWithDocket: IsirLookup = async (options) => {
  sharedLookup ??= createIsirLookup({
    lookupProceeding: lookupIsirProceeding,
    listDocket: listIsirDocket,
    now: () => Temporal.Now.instant().epochMilliseconds,
  });
  return await sharedLookup(options);
};
