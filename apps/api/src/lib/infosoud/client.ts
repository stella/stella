import { panic, Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type { AgentInputRefusalReason } from "@stll/agent-input";
import { readPrintedCourt } from "@stll/api-contract/court-identity";
import {
  EXTRA_COURTS,
  InfoSoudAPIError,
  InfoSoudClient,
  InfoSoudError,
  isPragueDistrictCourtsGroup,
  resolveCourtCode,
  resolveCourtCodeAlias,
  SPIS_ZN_WITHOUT_COURT_PATTERN,
} from "@stll/infosoud";
import type { CourtMap } from "@stll/infosoud";

import { mapInfoSoudResult } from "./result";

export const getKnownInfoSoudCourtName = (code: string) => EXTRA_COURTS[code];

let sharedClient: InfoSoudClient | undefined;

/**
 * One process-wide InfoSoud client, created lazily on first use.
 *
 * A single instance is required for the client's politeness throttle to pace
 * concurrent callers, since the throttle is per-instance; a per-request client
 * would defeat it. Caching is enabled only for the courts list (its default
 * 24h TTL), which is identical for every workspace and rarely changes.
 * Per-case reads keep a 0ms TTL so lookups and the tracked-case sync always
 * see live registry data.
 */
export const getInfoSoudClient = (): InfoSoudClient => {
  sharedClient ??= new InfoSoudClient({
    cache: {
      caseTtlMs: 0,
      eventDetailTtlMs: 0,
      hearingsTtlMs: 0,
    },
  });
  return sharedClient;
};

export const infoSoudFileNumberSchema = v.config(
  v.pipe(
    v.string(),
    v.maxLength(64),
    v.regex(
      SPIS_ZN_WITHOUT_COURT_PATTERN,
      "Enter a spisová značka such as 21 C 123/2024. Put the court in its own field.",
    ),
    v.description(
      "Spisová značka, such as '21 C 123/2024', without a court suffix.",
    ),
  ),
  // A text over the length is refused before its form is read.
  { abortPipeEarly: true },
);

/** The longest court input read: a full court name with its branch. */
export const COURT_INPUT_MAX_CHARS = 160;

export const infoSoudCourtSchema = v.pipe(
  v.string(),
  v.maxLength(COURT_INPUT_MAX_CHARS),
  v.regex(/\S/u, "Enter a court code or the full Czech court name."),
  v.description(
    "Court code ('NS') or full Czech court name ('Nejvyšší soud').",
  ),
);

const LOOKUP_TIMEOUT_MS = 30_000;

type LookupFailure =
  | {
      code: "validation_error";
      message: string;
      hint: string;
      /** Why the court was refused; the court is the only input checked. */
      reason: AgentInputRefusalReason;
    }
  | { code: "not_found"; message: string; hint: string }
  | {
      code: "upstream_unavailable";
      message: string;
      hint: string;
      retryable: true;
    };

type InfoSoudCourtReading =
  | { type: "court"; code: string }
  /** No court InfoSoud lists answers to the input. */
  | { type: "unknown" }
  /** The input answers to more than one court. */
  | { type: "ambiguous" };

/**
 * The InfoSoud code of the one court a code or a printed name identifies.
 *
 * InfoSoud labels a court with its seat in the nominative ("Městský soud
 * Praha"), while the court's official name, which documents print, declines
 * it ("Městský soud v Praze"). Both spellings are read onto the court
 * directory and compared there. A court the directory does not list, such as
 * a closed one, is matched against InfoSoud's own label.
 */
export const readInfoSoudCourt = (
  court: string,
  courts: CourtMap,
): InfoSoudCourtReading => {
  const code = resolveCourtCodeAlias(court);
  if (Object.hasOwn(courts, code)) {
    return { type: "court", code };
  }

  const named = readPrintedCourt("CZE", court);
  switch (named.type) {
    case "ambiguous":
      return { type: "ambiguous" };
    case "unknown": {
      const labelled = resolveCourtCode(court, courts, { match: "exact" });
      return labelled === null
        ? { type: "unknown" }
        : { type: "court", code: labelled };
    }
    case "court":
      break;
    default:
      named satisfies never;
      return panic("Unhandled printed court reading");
  }

  const codes = new Set<string>();
  for (const [labelCode, label] of Object.entries(courts)) {
    const labelled = readPrintedCourt("CZE", label);
    if (labelled.type === "court" && labelled.court.id === named.court.id) {
      codes.add(resolveCourtCodeAlias(labelCode));
    }
  }
  const [only, ...others] = codes;
  if (only === undefined) {
    return { type: "unknown" };
  }
  return others.length === 0
    ? { type: "court", code: only }
    : { type: "ambiguous" };
};

export const lookupInfoSoudCase = async (
  {
    court,
    spisZn,
    signal,
  }: { court: string; spisZn: string; signal?: AbortSignal | undefined },
  client: Pick<
    InfoSoudClient,
    "buildCourtMap" | "searchCaseWithHearings"
  > = getInfoSoudClient(),
) => {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const result = await Result.tryPromise({
    try: async () => {
      const courts = await client.buildCourtMap({ signal: lookupSignal });
      const reading = readInfoSoudCourt(court, courts);
      if (
        reading.type !== "court" ||
        isPragueDistrictCourtsGroup(reading.code)
      ) {
        return Result.err({
          code: "validation_error",
          message: "InfoSoud could not identify a single court",
          hint: "Repeat the lookup using the official court code or the full Czech court name, including its branch or district. If InfoSoud does not list the branch, use its main court.",
          reason:
            reading.type === "unknown"
              ? AGENT_INPUT_REFUSAL_REASON.unrecognized
              : AGENT_INPUT_REFUSAL_REASON.ambiguous,
        } satisfies LookupFailure);
      }
      const courtCode = reading.code;
      const lookupResult = await client.searchCaseWithHearings({
        courtCode,
        signal: lookupSignal,
        spisZn,
      });
      return Result.ok(
        mapInfoSoudResult({ lookupResult, selectedCourtCode: courtCode }),
      );
    },
    catch: (error): LookupFailure => {
      if (
        error instanceof InfoSoudAPIError &&
        error.status === 400 &&
        error.path === "/rizeni/vyhledej"
      ) {
        return {
          code: "not_found",
          message:
            "InfoSoud found no proceeding for this court and file number",
          hint: "Verify the court and spisová značka on the court document, then repeat the lookup with the corrected values.",
        };
      }
      if (!(error instanceof InfoSoudError) && !lookupSignal.aborted) {
        return panic("Unexpected InfoSoud lookup failure", error);
      }
      return {
        code: "upstream_unavailable",
        message: "InfoSoud could not complete the lookup",
        hint: "Retry the same lookup later.",
        retryable: true,
      };
    },
  });
  return result.isOk() ? result.value : Result.err(result.error);
};
