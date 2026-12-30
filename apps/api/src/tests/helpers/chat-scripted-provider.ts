import { DISCOVERY_TOOL_NAME, EventType } from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  AnyTextAdapter,
  ModelMessage,
} from "@tanstack/ai";

import { stableStringify } from "@stll/stable-stringify";

import { mockStructuredData } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import type { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { arrayOrEmpty } from "@/api/lib/array";
import { toJsonValue } from "@/api/lib/json-value";
import { registerTanStackMockTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import {
  createPromptPrefixLedger,
  promptBlocksOf,
} from "@/api/tests/helpers/chat-prompt-prefix";
import type { PromptPrefixLedger } from "@/api/tests/helpers/chat-prompt-prefix";
import {
  scriptedAdapterBase,
  ScriptedProviderError,
  scriptedTurnChunks,
} from "@/api/tests/helpers/chat-round-trip";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import type {
  ProducedStep,
  ProviderRequest,
} from "@/api/tests/helpers/provider-request-transcript";

// The scripted model behind the production chat pipeline. It registers
// through the same seam the local mock model uses
// (`registerTanStackMockTextAdapterFactory`), so a request runs through the
// real `streamChat`: model resolution, the third-party boundary, the `chat()`
// loop, persistence and the client-visible stream. Scripts are scoped to a
// thread and consumed one per request (one run id), in order; a request with
// no script left, or a script no request consumed, is a finding. Calls made
// outside a scripted thread (the thread title) are side calls and answered
// generically.
//
// Model resolution keeps the adapter it built, so there is one adapter per
// process, and each scripted thread keeps its own queue.

export type ScriptedRun = readonly ScriptedTurn[];

type ScriptedProviderFindings = {
  /** Tool results a model call was handed that differ from the one an
   *  earlier call of the thread was handed for the same tool call. */
  changedToolResults: unknown[];
  /** Provider calls for a scripted thread after its scripts ran out. */
  unscriptedCalls: string[];
  /** Scripts no request consumed. */
  unconsumedScripts: string[];
  /** Requests whose tools were not the ones their turn may store a call of. */
  offerMismatches: OfferMismatch[];
};

/** How a request's tools differ from what its turn may store a call of. */
type OfferMismatch = {
  storableButNotOffered: string[];
  offeredButNotStorable: string[];
};

const SIDE_CALL_TEXT = "Scripted side answer";

type ThreadScripts = {
  /** See `ScriptedProviderFindings`. */
  changedToolResults: unknown[];
  /** The model each of the thread's scripted calls asked, not yet taken by
   *  `takeModels`. */
  models: string[];
  /** The provider options of every model call the thread made, in order. */
  modelOptions: unknown[];
  /** Resolves the current `stalled` promise and arms the next one. */
  onStall: () => void;
  /** The prompt of every scripted model call, in order, as blocks
   *  (`chat.provider.prefix-stable`). */
  promptLedger: PromptPrefixLedger;
  /** What each of the thread's model calls produced, in order. */
  produced: ProducedStep[];
  /** The prompt of every model call the thread made, in order. */
  prompts: string[][];
  /** Every model call as serialized JSON, its system prompt included. */
  handedOver: string[];
  /** The names of the tools each model call offers. */
  offeredTools: string[][];
  queue: ScriptedRun[];
  /** The model calls not yet taken by `takeRequests`, as handed to the
   *  provider. */
  requests: ProviderRequest[];
  /** Resolves once a request on the thread reaches a stalling turn. */
  stalled: Promise<undefined>;
  /** What the thread's running turn offers; null before its first. */
  offer: ChatTurnOffer | null;
  /** Per tool call id: the result the first model call that held one was
   *  handed. */
  toolResults: Map<string, string>;
  unscriptedCalls: string[];
  /** See `ScriptedProviderFindings`. */
  offerMismatches: OfferMismatch[];
};

const newThreadScripts = (): ThreadScripts => {
  const scripts: ThreadScripts = {
    changedToolResults: [],
    models: [],
    modelOptions: [],
    onStall: () => undefined,
    promptLedger: createPromptPrefixLedger(),
    produced: [],
    prompts: [],
    handedOver: [],
    offeredTools: [],
    queue: [],
    requests: [],
    stalled: Promise.resolve(undefined),
    offer: null,
    toolResults: new Map(),
    unscriptedCalls: [],
    offerMismatches: [],
  };
  const arm = () => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    scripts.stalled = promise;
    scripts.onStall = () => {
      resolve(undefined);
      arm();
    };
  };
  arm();
  return scripts;
};

/**
 * A tool result's content as the model reads it: text exactly as handed over
 * (its JSON keys are sorted before any request, so a stored result reads the
 * same as the live one), parts with their keys in canonical order, since the
 * provider adapter writes their fields itself.
 */
const resultIdentity = (content: ModelMessage["content"]): string =>
  typeof content === "string"
    ? JSON.stringify(content)
    : stableStringify(toJsonValue(content));

/**
 * Records each tool result of an earlier turn that `messages` hands the
 * model, and a finding for one that differs from what an earlier model call
 * of the thread was handed: once a turn is over, every later request shows
 * the model its calls the same way. The current turn's own calls, after the
 * latest user message, are left out: a run may hand the model a result it
 * then fails to store, and the thread keeps what it stored.
 */
const recordToolResults = (
  scripts: ThreadScripts,
  messages: readonly ModelMessage[],
): void => {
  const currentTurn = messages.findLastIndex(({ role }) => role === "user");
  for (const message of messages.slice(0, Math.max(currentTurn, 0))) {
    if (message.role !== "tool" || message.toolCallId === undefined) {
      continue;
    }
    const handed = resultIdentity(message.content);
    const first = scripts.toolResults.get(message.toolCallId);
    if (first === undefined) {
      scripts.toolResults.set(message.toolCallId, handed);
    } else if (first !== handed) {
      scripts.changedToolResults.push({
        first,
        later: handed,
        toolCallId: message.toolCallId,
      });
    }
  }
};

/**
 * A model call's prompt as the provider reads it, one entry per message: no
 * ids or timestamps beyond the tool-call ids the provider pairs results by,
 * and each tool result up to key order, as `resultIdentity` reads it.
 */
const promptOf = (messages: readonly ModelMessage[]): string[] =>
  messages.map((message) =>
    stableStringify(
      toJsonValue({
        content:
          message.role === "tool"
            ? resultIdentity(message.content)
            : message.content,
        role: message.role,
        toolCallId: message.toolCallId,
        toolCalls: message.toolCalls?.map((call) => ({
          arguments: call.function.arguments,
          id: call.id,
          name: call.function.name,
        })),
      }),
    ),
  );

const threads = new Map<string, ThreadScripts>();
/** Per run: the script it took and the next iteration to answer. */
const runs = new Map<string, { index: number; run: ScriptedRun }>();

/**
 * Passes `chunks` through, recording into `step` the signed thinking and the
 * tool calls they produce.
 *
 * @yields Each chunk of `chunks`, unchanged.
 */
async function* recordingProduced(
  chunks: AsyncIterable<AdapterYieldChunk>,
  step: { signatures: string[]; toolCallIds: string[] },
): AsyncGenerator<AdapterYieldChunk> {
  for await (const chunk of chunks) {
    if (chunk.type === EventType.REASONING_ENCRYPTED_VALUE) {
      step.signatures.push(chunk.encryptedValue);
    }
    if (chunk.type === EventType.TOOL_CALL_START) {
      step.toolCallIds.push(chunk.toolCallId);
    }
    yield chunk;
  }
}

const namesOf = (tools: readonly { name: string }[]): string[] =>
  tools.map(({ name }) => name);

/** Compares both ways; no mismatch until a turn states its offer. */
const offerMismatchesOf = (
  requested: readonly { name: string }[],
  offer: ChatTurnOffer | null,
): OfferMismatch[] => {
  if (offer === null) {
    return [];
  }
  const offered = new Set(namesOf(requested));
  const storable = Object.keys(offer.callable());
  // Two kinds of call are storable before or after a request offers them:
  // a connector tool the model has still to find, and, once it has found
  // each one, the tool it finds them with.
  const unfound = Object.keys(offer.connectors?.tools ?? {}).filter(
    (name) => !offered.has(name),
  );
  const mayBeMissing = new Set(
    unfound.length === 0 ? [DISCOVERY_TOOL_NAME] : unfound,
  );
  const mismatch = {
    offeredButNotStorable: [...offered].filter(
      (name) => !storable.includes(name),
    ),
    storableButNotOffered: storable.filter(
      (name) => !offered.has(name) && !mayBeMissing.has(name),
    ),
  };
  return Object.values(mismatch).some((names) => names.length > 0)
    ? [mismatch]
    : [];
};

const adapter: AnyTextAdapter = {
  ...scriptedAdapterBase,
  async *chatStream({
    messages,
    model,
    modelOptions,
    request,
    runId,
    systemPrompts,
    threadId,
    tools,
  }) {
    const scripts = threads.get(threadId);
    scripts?.modelOptions.push(modelOptions);
    scripts?.requests.push({
      earlierSteps: [...scripts.produced],
      format: "model-messages",
      // As handed over: the engine goes on to change its own list.
      messages: structuredClone(messages),
    });
    if (scripts !== undefined) {
      recordToolResults(scripts, messages);
      scripts.prompts.push(promptOf(messages));
      scripts.handedOver.push(JSON.stringify({ messages, systemPrompts }));
      scripts.offeredTools.push(namesOf(arrayOrEmpty(tools)));
      scripts.offerMismatches.push(
        ...offerMismatchesOf(arrayOrEmpty(tools), scripts.offer),
      );
    }
    if (runId === undefined || scripts === undefined) {
      yield* scriptedTurnChunks(
        { finishReason: "stop", text: SIDE_CALL_TEXT, type: "text" },
        {
          index: 0,
          model,
          runId: runId ?? "side-run",
          threadId,
        },
      );
      return;
    }
    let active = runs.get(runId);
    if (active === undefined) {
      const next = scripts.queue.shift();
      if (next === undefined) {
        scripts.unscriptedCalls.push(runId);
        throw new ScriptedProviderError({
          message: "The scripted provider has no run left for this thread",
        });
      }
      active = { index: 0, run: next };
      runs.set(runId, active);
    }
    scripts.models.push(model);
    // Read now: the engine keeps building on the arrays it hands over.
    scripts.promptLedger.record(
      promptBlocksOf({ messages, systemPrompts, tools }),
    );
    const index = active.index;
    active.index += 1;
    const turn = active.run.at(index);
    if (turn === undefined) {
      scripts.unscriptedCalls.push(`${runId}#${String(index)}`);
      throw new ScriptedProviderError({
        message: "The scripted run has no iteration left",
      });
    }
    if (turn.type === "stall") {
      scripts.onStall();
    }
    const produced = { signatures: [], toolCallIds: [] };
    scripts.produced.push(produced);
    yield* recordingProduced(
      scriptedTurnChunks(turn, {
        index,
        model,
        runId,
        // The engine hands the provider its run's signal on the request.
        signal: request?.signal ?? undefined,
        threadId,
      }),
      produced,
    );
  },
  structuredOutput: async ({ outputSchema }) => {
    await Promise.resolve();
    const data = mockStructuredData(outputSchema);
    return {
      data,
      rawText: JSON.stringify(data),
      usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
    };
  },
};

let registered = false;

type Installation = {
  status: "closed" | "open";
  /** The open installation this one took over from. */
  previous: Installation | undefined;
  previousMockAI: (typeof env)["USE_MOCK_AI"];
  textAdapterFactory: ScriptedProviderOptions["textAdapterFactory"];
};

/** The caller's fixture or scope, which undoes its writes at a test's end. */
export type ScriptedProviderTestState = {
  setConfig: (key: "USE_MOCK_AI", value: (typeof env)["USE_MOCK_AI"]) => void;
  forConfig: (installation: Installation) => {
    setConfig: (key: "status", value: Installation["status"]) => void;
  };
};

type ScriptedProviderOptions = {
  testState: ScriptedProviderTestState;
  textAdapterFactory?: ((modelId: string) => AnyTextAdapter) | undefined;
};
let latestInstallation: Installation | undefined;

/** The installation that serves model calls: the latest one still open. */
const servingInstallation = (): Installation | undefined => {
  let installation = latestInstallation;
  while (installation?.status === "closed") {
    installation = installation.previous;
  }
  return installation;
};

/**
 * Serves every chat model call from scripts until `restore`. The mock-model
 * flag is the switch the model seam reads, so restoring it hands resolution
 * back to the configured providers. At the end of the test or setup that
 * installed the provider, `testState` restores the flag and closes the
 * installation, whether `restore` runs before, later or never.
 */
export const installScriptedProvider = ({
  testState,
  textAdapterFactory,
}: ScriptedProviderOptions) => {
  if (!registered) {
    registerTanStackMockTextAdapterFactory(
      (modelId) =>
        servingInstallation()?.textAdapterFactory?.(modelId) ?? {
          ...adapter,
          model: modelId,
        },
    );
    registered = true;
  }
  const installation: Installation = {
    status: "closed",
    previous: servingInstallation(),
    previousMockAI: env.USE_MOCK_AI,
    textAdapterFactory,
  };
  testState.forConfig(installation).setConfig("status", "open");
  latestInstallation = installation;
  // "force": the scripts answer even a request made with an organization key.
  testState.setConfig("USE_MOCK_AI", "force");
  const owned = new Set<string>();

  const scriptsOf = (threadId: string): ThreadScripts => {
    const existing = threads.get(threadId);
    if (existing !== undefined) {
      return existing;
    }
    const created = newThreadScripts();
    threads.set(threadId, created);
    owned.add(threadId);
    return created;
  };

  return {
    /** What `threadId`'s turn offers its model, before it asks one. */
    startTurn: (threadId: string, offer: ChatTurnOffer) => {
      const scripts = threads.get(threadId);
      if (scripts !== undefined) {
        scripts.offer = offer;
      }
    },
    /** Queues the runs `threadId`'s next requests answer, one per request. */
    script: (threadId: string, ...scripted: readonly ScriptedRun[]) => {
      scriptsOf(threadId).queue.push(...scripted);
    },
    /** The prompts of `threadId`'s scripted model calls
     *  (`chat.provider.prefix-stable`). */
    promptLedgerOf: (threadId: string): PromptPrefixLedger =>
      scriptsOf(threadId).promptLedger,
    /** Resolves once `threadId`'s next request reaches a stalling turn. */
    stalled: async (threadId: string): Promise<void> => {
      await scriptsOf(threadId).stalled;
    },
    /** `threadId`'s findings since the last call, cleared on read, so the next
     *  step starts clean. */
    /** The provider options of `threadId`'s model calls so far. */
    modelOptionsOf: (threadId: string): readonly unknown[] =>
      scriptsOf(threadId).modelOptions,
    /** The prompt of each of `threadId`'s model calls so far, one entry per
     *  message. */
    promptsOf: (threadId: string): readonly (readonly string[])[] =>
      scriptsOf(threadId).prompts,
    /** Each of `threadId`'s model calls so far as serialized JSON, its system
     *  prompt included. */
    handedOverTo: (threadId: string): readonly string[] =>
      scriptsOf(threadId).handedOver,
    /** The names of the tools each of `threadId`'s model calls so far offered. */
    toolsOfferedTo: (threadId: string): readonly (readonly string[])[] =>
      scriptsOf(threadId).offeredTools,
    /** The model each of `threadId`'s scripted calls asked since the last
     *  call, cleared on read. */
    takeModels: (threadId: string): string[] =>
      scriptsOf(threadId).models.splice(0),
    /** `threadId`'s model calls since the last call, as handed to the
     *  provider, cleared on read. */
    takeRequests: (threadId: string): ProviderRequest[] =>
      scriptsOf(threadId).requests.splice(0),
    takeFindings: (threadId: string): ScriptedProviderFindings => {
      const scripts = scriptsOf(threadId);
      const unconsumedScripts = scripts.queue
        .splice(0)
        .map((run) => JSON.stringify(run));
      return {
        changedToolResults: scripts.changedToolResults.splice(0),
        unconsumedScripts,
        unscriptedCalls: scripts.unscriptedCalls.splice(0),
        offerMismatches: scripts.offerMismatches.splice(0),
      };
    },
    restore: () => {
      for (const threadId of owned) {
        threads.delete(threadId);
      }
      // A test that ran into its time limit restores during a later one, whose
      // flag is not its own.
      if (installation.status === "closed") {
        return;
      }
      const serving = servingInstallation() === installation;
      installation.status = "closed";
      if (!serving) {
        return;
      }
      // One below that closed first left putting its flag back to this one.
      let { previous, previousMockAI } = installation;
      while (previous?.status === "closed") {
        ({ previous, previousMockAI } = previous);
      }
      testState.setConfig("USE_MOCK_AI", previousMockAI);
    },
  };
};
