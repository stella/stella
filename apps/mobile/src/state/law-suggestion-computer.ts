import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { computerAgents } from "@stll/api-contract/law-suggestion-computer";
import type { ComputerAgents } from "@stll/api-contract/law-suggestion-computer";
import { CHAT_TURN_ON_COMPUTER } from "@stll/api-contract/organization-ai-availability";
import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

const SETTINGS_PATH = "/v1/organization-settings";
const ANSWER_PATH = `${SETTINGS_PATH}/my-law-suggestions`;
const HTTP_NOT_FOUND = 404;

const stateSchema = v.object({
  // Left out by a server that does not say it yet.
  organization: v.optional(v.picklist(["on", "off"])),
  answer: v.picklist(["never_asked", "agreed", "declined"]),
  pausedUntil: v.nullable(v.string()),
  running: v.picklist(["running", "idle"]),
  revision: v.nullable(v.string()),
});

/** Whether the person agreed, and what their computer does with it now. */
export type LawSuggestionComputerState = v.InferOutput<typeof stateSchema>;

const enrolmentsSchema = v.object({
  features: v.array(v.object({ featureId: v.string(), enrolled: v.boolean() })),
});

const availabilitySchema = v.object({
  computer: v.optional(v.object({ status: v.string() })),
});

// A newer server may name a state this build does not know.
const isComputerStatus = (
  status: string,
): status is ComputerAIAvailability["status"] =>
  Object.hasOwn(CHAT_TURN_ON_COMPUTER, status);

export type LawSuggestionComputerChange = "agree" | "decline" | "stop";

export type LawSuggestionComputerView =
  | { readonly status: "loading" }
  /** The server does not offer it, so nothing is shown. */
  | { readonly status: "absent" }
  | { readonly status: "failed"; readonly error: ApiError }
  | {
      readonly status: "ready";
      readonly state: LawSuggestionComputerState;
      readonly agents: ComputerAgents;
      readonly saving: "saving" | "idle";
      /** Why the last change was not saved. */
      readonly refusal: ApiError | null;
    };

type Connection = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
};

const isAbsent = (error: ApiError) =>
  error._tag === "ApiRequestError" && error.status === HTTP_NOT_FOUND;

/** The answer changed since it was read, in the browser or on another phone. */
const isAnswerChanged = (error: ApiError) =>
  error._tag === "ApiRequestError" &&
  error.code === API_VERSION_CONFLICT_ERROR_CODE;

/** What cannot be read of the computers is unknown, and stops nothing. */
const readComputerAgents = async (
  connection: Connection,
): Promise<ComputerAgents> => {
  const [enrolments, availability] = await Promise.all([
    requestApi({
      ...connection,
      path: `${SETTINGS_PATH}/feature-enrolments`,
      schema: enrolmentsSchema,
    }),
    requestApi({
      ...connection,
      path: `${SETTINGS_PATH}/ai-availability`,
      schema: availabilitySchema,
    }),
  ]);
  const status = Result.isOk(availability)
    ? availability.value.computer?.status
    : undefined;
  return computerAgents({
    enrolled: Result.isOk(enrolments)
      ? enrolments.value.features.some(
          ({ featureId, enrolled }) => featureId === "local-agents" && enrolled,
        )
      : undefined,
    computer:
      status !== undefined && isComputerStatus(status) ? status : undefined,
  });
};

const sendChange = async (
  connection: Connection,
  change: LawSuggestionComputerChange,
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

  const publish = (next: LawSuggestionComputerView) => {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const read = async (refusal: ApiError | null): Promise<void> => {
    latest += 1;
    const asked = latest;
    const [answer, agents] = await Promise.all([
      requestApi({ ...connection, path: ANSWER_PATH, schema: stateSchema }),
      readComputerAgents(connection),
    ]);
    if (asked !== latest) {
      return;
    }
    if (Result.isOk(answer)) {
      publish({
        status: "ready",
        state: answer.value,
        agents,
        saving: "idle",
        refusal,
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
            agents,
            saving: "idle",
            refusal,
          }
        : { status: "failed", error: answer.error },
    );
  };

  const refresh = async (): Promise<void> => {
    // A change on its way reads what it stored itself.
    if (view.status !== "ready" || view.saving === "idle") {
      await read(null);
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
    change: async (change: LawSuggestionComputerChange): Promise<void> => {
      if (view.status !== "ready" || view.saving === "saving") {
        return;
      }
      const { agents, state } = view;
      latest += 1;
      publish({
        status: "ready",
        state,
        agents,
        saving: "saving",
        refusal: null,
      });
      const saved = await sendChange(connection, change, state.revision);
      if (Result.isOk(saved)) {
        publish({
          status: "ready",
          state: saved.value,
          agents,
          saving: "idle",
          refusal: null,
        });
        return;
      }
      await read(isAnswerChanged(saved.error) ? null : saved.error);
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
