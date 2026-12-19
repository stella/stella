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
  ISIR_DOCKET_LISTED,
  listIsirDocket,
} from "./isir-docket";
import {
  DOCUMENT_CACHE_MS,
  ISIR_DOCUMENT_READ,
  isIsirDocumentUrl,
  notAListedDocument,
  readIsirDocument,
} from "./isir-document";
import {
  invalidIsirCursor,
  ISIR_READ_FAILURES,
  readIsirCursor,
} from "./isir-read";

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
  docket: v.variant("status", [
    ISIR_DOCKET_LISTED,
    ISIR_DOCUMENT_READ,
    v.strictObject({
      status: v.literal("unavailable"),
      reason: v.picklist(Object.values(ISIR_READ_FAILURES)),
      hint: v.string(),
    }),
  ]),
});

const STATE_CACHE_ENTRIES = 64;
/** The longest one lookup takes; what it was reading is kept for the next. */
const LOOKUP_DEADLINE_MS = 45_000;

type ProceedingLookup = Awaited<ReturnType<typeof lookupIsirProceeding>>;
type ProceedingState = Extract<ProceedingLookup, { status: "ok" }>["value"];
type DocumentAnswer = v.InferOutput<typeof ISIR_DOCUMENT_READ>;

type IsirLookupOptions = {
  fileNumber: string;
  courtCode?: string | undefined;
  /** A document the docket lists, to read instead of the docket. */
  documentUrl?: string | undefined;
  /** A cursor an earlier answer returned: older filings, or more text. */
  cursor?: string | undefined;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

type IsirLookupDependencies = {
  lookupProceeding: typeof lookupIsirProceeding;
  listDocket: typeof listIsirDocket;
  readDocument: typeof readIsirDocument;
  now: () => number;
};

/**
 * Looks up an insolvency proceeding with its docket, or with the text of one
 * document the docket lists. The state is asked from the register on every
 * new lookup; a cursor or a document continues one, so it reuses the state
 * that lookup answered and spends nothing more on it. A document once found on
 * the docket is read to its end for as long as its text is kept.
 */
export const createIsirLookup = ({
  lookupProceeding,
  listDocket,
  readDocument,
  now,
}: IsirLookupDependencies) => {
  const states = new BoundedLruCache<
    string,
    { state: ProceedingState; expiresAtMs: number }
  >(STATE_CACHE_ENTRIES);
  const opened = new BoundedLruCache<
    string,
    {
      state: ProceedingState;
      filing: DocumentAnswer["filing"];
      expiresAtMs: number;
    }
  >(STATE_CACHE_ENTRIES);
  const unexpired = <T extends { expiresAtMs: number }>(
    entry: T | undefined,
  ) => (entry !== undefined && entry.expiresAtMs > now() ? entry : undefined);

  return async ({
    fileNumber: printed,
    courtCode,
    documentUrl,
    cursor,
    permit,
    observer,
    signal: asked,
  }: IsirLookupOptions) => {
    const signal = AbortSignal.any([
      AbortSignal.timeout(LOOKUP_DEADLINE_MS),
      ...(asked === undefined ? [] : [asked]),
    ]);
    const parsed = parseIsirFileNumber({ fileNumber: printed, courtCode });
    if (parsed.status === "error") {
      return Result.err(parsed.error);
    }
    if (cursor !== undefined && readIsirCursor(cursor) === null) {
      return invalidIsirCursor(AGENT_INPUT_REFUSAL_REASON.malformedCursor);
    }
    if (documentUrl !== undefined && !isIsirDocumentUrl(documentUrl)) {
      return notAListedDocument();
    }
    const fileNumber = parsed.value;
    const key = `${fileNumber.courtCode} ${fileNumber.senate} INS ${fileNumber.serial}/${fileNumber.year}`;
    const openedKey = `${key} ${documentUrl ?? ""}`;
    const open =
      cursor === undefined ? undefined : unexpired(opened.get(openedKey));
    const answered =
      cursor === undefined && documentUrl === undefined
        ? undefined
        : (open ?? unexpired(states.get(key)));
    const proceeding: ProceedingLookup =
      answered === undefined
        ? await lookupProceeding({ fileNumber, observer, signal })
        : Result.ok(answered.state);
    if (proceeding.status === "error") {
      return Result.err(proceeding.error);
    }
    const state = proceeding.value;
    if (answered === undefined) {
      states.set(key, { state, expiresAtMs: now() + DOCKET_CACHE_MS });
    }
    const request = {
      fileNumber,
      sourceUrl: state.source_url,
      cursor,
      permit,
      observer,
      signal,
    };
    if (documentUrl === undefined) {
      const docket = await listDocket(request);
      return docket.status === "error"
        ? Result.err(docket.error)
        : Result.ok({ ...state, docket: docket.value });
    }
    const read = await readDocument({
      ...request,
      documentUrl,
      listedAs: open?.filing,
    });
    if (read.status === "error") {
      return Result.err(read.error);
    }
    if (open === undefined && read.value.status === "document") {
      opened.set(openedKey, {
        state,
        filing: read.value.filing,
        expiresAtMs: now() + DOCUMENT_CACHE_MS,
      });
    }
    return Result.ok({ ...state, docket: read.value });
  };
};

export type IsirLookup = ReturnType<typeof createIsirLookup>;

let sharedLookup: IsirLookup | undefined;

export const lookupIsirWithDocket: IsirLookup = async (options) => {
  sharedLookup ??= createIsirLookup({
    lookupProceeding: lookupIsirProceeding,
    listDocket: listIsirDocket,
    readDocument: readIsirDocument,
    now: () => Temporal.Now.instant().epochMilliseconds,
  });
  return await sharedLookup(options);
};
