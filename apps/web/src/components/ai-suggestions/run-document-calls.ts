import { panic } from "better-result";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS,
  type ChatLocalRunDocument,
  type ChatLocalRunDocumentCallAnswerRequest,
  type ChatLocalRunDocumentCallClaimOutcome,
  type ChatLocalRunDocumentCallClaimRequest,
  type ChatLocalRunDocumentCallDecline,
  chatLocalRunDocumentCallEventSchema,
} from "@stll/api-contract/chat-local-run-document-call";

/** What the page shows when a run asks for a change to its document. */
export type ShownRunDocument =
  | { type: "editable" }
  /** The run's document, its editor not there yet. */
  | { type: "opening" }
  /** No saved document at all. */
  | { type: "none" }
  | { type: "refused"; reason: ChatLocalRunDocumentCallDecline };

export type SuggestChangesInput = { operations: unknown[] };

export type SuggestChangesRun = {
  /** What the editor returned for the call. */
  output: Record<string, unknown>;
  /** The stored suggestions the call placed, once they are stored. */
  stored: Promise<readonly string[]>;
};

type HeardCall = {
  document: ChatLocalRunDocument;
  /** When its event last came. */
  heardAtMs: number;
};

type RunDocumentCallsOptions = {
  shown: (document: ChatLocalRunDocument) => ShownRunDocument;
  /** Null when the server could not be asked, so that asking again may help. */
  claim: (
    callId: string,
    request: ChatLocalRunDocumentCallClaimRequest,
  ) => Promise<ChatLocalRunDocumentCallClaimOutcome | null>;
  /** Whether the server is done with the call; false when it was not reached. */
  answer: (
    callId: string,
    request: ChatLocalRunDocumentCallAnswerRequest,
  ) => Promise<boolean>;
  /** Makes one call in the live editor, as a cloud chat's call is made. */
  run: (toolName: string, input: Record<string, unknown>) => SuggestChangesRun;
  createId: () => string;
  nowMs: () => number;
  wait: (ms: number) => Promise<void>;
};

/** The pauses between tries, the last one repeated. */
const RETRY_DELAYS_MS = [250, 500, 1000, 2000] as const;
/** A late answer still counts, so it is tried for longer than a claim. */
const ANSWER_TRIES = 8;

const retryDelayMs = (failures: number): number =>
  RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1] ??
  RETRY_DELAYS_MS[0];

const DOCUMENT_LEFT =
  "The document was closed, or can no longer be changed here, before the change was made. Nothing was suggested.";
const TOO_LATE =
  "The page was held back before it could make the change. Nothing was suggested.";

const notMade = (reason: string): SuggestChangesRun => ({
  output: { ok: false, error: reason },
  stored: Promise.resolve([]),
});

/**
 * Makes the changes a run on the member's computer asks for in the document
 * open beside its chat. A call is first claimed the moment its event arrives,
 * with no timer, frame or render in between, because a browser holds those
 * back in a tab nobody looks at. Each call is made at most once by this page:
 * its event may come again when the page rejoins the turn.
 *
 * A call this page cannot make now (the editor is opening, the document is
 * another or for reading only, the server is out of reach) is kept, and tried
 * again when its event or a new state of the editor comes.
 */
export const createRunDocumentCalls = ({
  answer,
  claim,
  createId,
  nowMs,
  run,
  shown,
  wait,
}: RunDocumentCallsOptions) => {
  /** Being made here, made here, or taken by another page. */
  const settled = new Set<string>();
  /** Calls to try again, by id. */
  const waiting = new Map<string, HeardCall>();

  /** Null when the server was out of reach for as long as a claim may take. */
  const claimCall = async (
    callId: string,
    request: ChatLocalRunDocumentCallClaimRequest,
    deadlineMs: number,
  ) => {
    for (let failures = 1; ; failures += 1) {
      const outcome = await claim(callId, request);
      const delay = retryDelayMs(failures);
      if (outcome !== null || nowMs() + delay >= deadlineMs) {
        return outcome;
      }
      await wait(delay);
    }
  };

  const make = async (callId: string, heard: HeardCall) => {
    const { document } = heard;
    // Fixed before the first try, so it ends before the server gives the call
    // up as left behind, whichever try the server took.
    const deadlineMs = nowMs() + CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS;
    // The claim id makes a repeat of a claim whose answer was lost the same.
    const claimId = createId();
    const outcome = await claimCall(
      callId,
      { type: "claim", claimId, document },
      deadlineMs,
    );
    if (outcome === null) {
      settled.delete(callId);
      waiting.set(callId, heard);
      return;
    }
    if (outcome.type !== "claimed") {
      return;
    }
    const place = () => {
      if (nowMs() >= deadlineMs) {
        return notMade(TOO_LATE);
      }
      return shown(document).type === "editable"
        ? run(outcome.toolName, outcome.input)
        : notMade(DOCUMENT_LEFT);
    };
    const { output, stored } = place();
    const request = {
      claimId,
      result: output,
      suggestionIds: [...(await stored)],
    };
    for (let failures = 1; !(await answer(callId, request)); failures += 1) {
      if (failures >= ANSWER_TRIES) {
        return;
      }
      await wait(retryDelayMs(failures));
    }
  };

  const take = async (callId: string, heard: HeardCall) => {
    if (settled.has(callId)) {
      return;
    }
    const state = shown(heard.document);
    switch (state.type) {
      case "none":
      case "opening":
        waiting.set(callId, heard);
        return;
      case "refused":
        waiting.set(callId, heard);
        await claim(callId, { type: "decline", reason: state.reason });
        return;
      case "editable":
        waiting.delete(callId);
        settled.add(callId);
        await make(callId, heard);
        return;
      default:
        state satisfies never;
        panic("Unhandled shown document");
    }
  };

  return {
    /** For the value of a `CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT`. */
    onEvent: async (value: unknown): Promise<void> => {
      const event = v.safeParse(chatLocalRunDocumentCallEventSchema, value);
      if (event.success) {
        await take(event.output.callId, {
          document: event.output.document,
          heardAtMs: nowMs(),
        });
      }
    },
    /** What the page shows changed: take what could not be made before. */
    onShownChange: async (): Promise<void> => {
      const kept = [...waiting];
      waiting.clear();
      await Promise.all(
        kept.map(async ([callId, heard]) => {
          // After this time the server hands the call to no page.
          if (
            nowMs() - heard.heardAtMs <
            CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS
          ) {
            await take(callId, heard);
          }
        }),
      );
    },
  };
};
