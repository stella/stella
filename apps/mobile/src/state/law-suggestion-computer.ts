import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  isLawSuggestionChangeStored,
  LAW_SUGGESTION_COMPUTER_AGENTS,
} from "@stll/api-contract/law-suggestion-computer";
import type { LawSuggestionChange } from "@stll/api-contract/law-suggestion-computer";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { needsConsent, requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

const ANSWER_PATH = "/v1/organization-settings/my-law-suggestions";
const HTTP_NOT_FOUND = 404;

const stateSchema = v.object({
  // Both left out by a server that does not say them yet.
  organization: v.optional(v.picklist(["on", "off"])),
  agentsOnComputer: v.optional(v.picklist(LAW_SUGGESTION_COMPUTER_AGENTS)),
  answer: v.picklist(["never_asked", "agreed", "declined"]),
  pausedUntil: v.nullable(v.string()),
  running: v.picklist(["running", "idle"]),
  revision: v.nullable(v.string()),
});

/** Whether the person agreed, and what their computer does with it now. */
export type LawSuggestionComputerState = v.InferOutput<typeof stateSchema>;

export type LawSuggestionComputerView =
  | { readonly status: "loading" }
  /** The server does not offer it, so nothing is shown. */
  | { readonly status: "absent" }
  | { readonly status: "failed"; readonly error: ApiError }
  | {
      readonly status: "ready";
      readonly state: LawSuggestionComputerState;
      readonly saving: "saving" | "idle";
      /** Why the last change was not saved. */
      readonly refusal: ApiError | null;
    };

type Connection = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
};

/**
 * The server has no such route, or does not open it to the phone yet. Every
 * sign-in may read, so signing in again would not help with the latter.
 */
const isAbsent = (error: ApiError) =>
  needsConsent(error) ||
  (error._tag === "ApiRequestError" && error.status === HTTP_NOT_FOUND);

/** The answer changed since it was read, in the browser or on another phone. */
const isAnswerChanged = (error: ApiError) =>
  error._tag === "ApiRequestError" &&
  error.code === API_VERSION_CONFLICT_ERROR_CODE;

type FailedChange = {
  readonly change: LawSuggestionChange;
  readonly error: ApiError;
};

const sendChange = async (
  connection: Connection,
  change: LawSuggestionChange,
  revision: string | null,
): Promise<Result<LawSuggestionComputerState, ApiError>> => {
  const request = {
    ...connection,
    method: "POST",
    schema: stateSchema,
  } as const;
  switch (change) {
    case "agree":
      return await requestApi({
        ...request,
        body: { answer: "agreed", revision },
        path: ANSWER_PATH,
      });
    case "decline":
      return await requestApi({
        ...request,
        body: { answer: "declined" },
        path: ANSWER_PATH,
      });
    case "stop":
      return await requestApi({ ...request, path: `${ANSWER_PATH}/stop` });
    default:
      change satisfies never;
      return panic("Unknown law suggestion change");
  }
};

/**
 * Whether the person's own computer writes law change suggestions, for one
 * sign-in. A change shows once the server stored it; one that was refused or
 * got no answer is read back, so the switch never shows a guess.
 */
export const createLawSuggestionComputerStore = (connection: Connection) => {
  let view: LawSuggestionComputerView = { status: "loading" };
  const listeners = new Set<() => void>();
  /** Counts reads and changes; a read answers only while it is the newest. */
  let latest = 0;
  /** Something changed during a save, whose answer may be from before it. */
  let missed = false;

  const publish = (next: LawSuggestionComputerView) => {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  };

  /** `failed`: the change that failed before this read, unless it is stored. */
  const read = async (failed: FailedChange | null): Promise<void> => {
    latest += 1;
    const asked = latest;
    const answer = await requestApi({
      ...connection,
      path: ANSWER_PATH,
      schema: stateSchema,
    });
    if (asked !== latest) {
      return;
    }
    if (Result.isOk(answer)) {
      publish({
        status: "ready",
        state: answer.value,
        saving: "idle",
        // A change whose answer was lost may be stored after all.
        refusal:
          failed === null ||
          isLawSuggestionChangeStored(failed.change, answer.value)
            ? null
            : failed.error,
      });
      return;
    }
    if (isAbsent(answer.error)) {
      publish({ status: "absent" });
      return;
    }
    publish(
      view.status === "ready"
        ? {
            status: "ready",
            state: view.state,
            saving: "idle",
            refusal: failed?.error ?? null,
          }
        : { status: "failed", error: answer.error },
    );
  };

  const refresh = async (): Promise<void> => {
    if (view.status === "ready" && view.saving === "saving") {
      missed = true;
      return;
    }
    await read(null);
  };

  /** Reads what the save missed, once; what failed is still said. */
  const catchUp = async (failed: FailedChange | null): Promise<void> => {
    if (missed) {
      missed = false;
      await read(failed);
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (): LawSuggestionComputerView => view,
    refresh,
    /** After a failed read: shows loading again and reads. */
    retry: async (): Promise<void> => {
      publish({ status: "loading" });
      await read(null);
    },
    change: async (change: LawSuggestionChange): Promise<void> => {
      if (view.status !== "ready" || view.saving === "saving") {
        return;
      }
      const { state } = view;
      latest += 1;
      publish({
        status: "ready",
        state,
        saving: "saving",
        refusal: null,
      });
      const saved = await sendChange(connection, change, state.revision);
      if (Result.isOk(saved)) {
        publish({
          status: "ready",
          state: saved.value,
          saving: "idle",
          refusal: null,
        });
        await catchUp(null);
        return;
      }
      const failed = isAnswerChanged(saved.error)
        ? null
        : { change, error: saved.error };
      // This read begins after whatever the save missed.
      missed = false;
      await read(failed);
      await catchUp(failed);
    },
  };
};

export type LawSuggestionComputerStore = ReturnType<
  typeof createLawSuggestionComputerStore
>;

// One store per sign-in, so a change keeps going after the screen closes.
const stores = new WeakMap<AccessTokenSource, LawSuggestionComputerStore>();

/** The store of the person signed in through `source`. */
export const lawSuggestionComputerFor = (
  source: AccessTokenSource,
): LawSuggestionComputerStore => {
  const existing = stores.get(source);
  if (existing !== undefined) {
    return existing;
  }
  const created = createLawSuggestionComputerStore({ fetch, source });
  stores.set(source, created);
  return created;
};
