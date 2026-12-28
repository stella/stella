import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isCodeToolName } from "@stll/api-contract/chat-code-step";
import { readChatStepLedger } from "@stll/api-contract/chat-step-ledger";
import {
  SHOW_APP_LIMITS,
  SHOW_APP_TOOL_NAME,
  showAppInputSchema,
  showAppOutputSchema,
} from "@stll/api-contract/stella-mcp-app";
import type {
  ShowAppOutput,
  StellaMcpAppCall,
  StellaMcpAppPart,
} from "@stll/api-contract/stella-mcp-app";

import type { ChatScriptReadRunner } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { isRegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import type { ChatPart } from "@/api/handlers/chat/types";
import { arrayOrEmpty } from "@/api/lib/array";
import { chatMcpAppForTool } from "@/api/lib/chat/mcp-app-catalog";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";

const APP_ID_PREFIX = "app_";

/** A read this turn ran for a tool a chat app presents. */
export type TurnAppRead = {
  toolName: string;
  call: StellaMcpAppCall;
};

/** `input` is null for a read whose input was too long to store. */
type StoredRead = { toolName: string; input: Record<string, unknown> | null };

/** A read an earlier request of the turn named, as the answer stores it. */
export type StoredTurnApp = StoredRead & { appId: string; shown: boolean };

type LedgerEntry = { shown: boolean } & (
  { type: "held"; read: TurnAppRead } | { type: "stored"; read: StoredRead }
);

type CreateTurnAppLedgerOptions = {
  stored: readonly StoredTurnApp[];
  /** Runs a stored read as the turn's scripts do, with the same checks. */
  readAgain: (read: StoredRead) => Promise<Result<TurnAppRead, ChatToolError>>;
};

const appNumber = (appId: string): number =>
  parseIntegerToken(appId.slice(APP_ID_PREFIX.length), {
    sign: "unsigned",
  }).unwrap("An app id ends in its number");

/**
 * The reads of one chat turn that an app can show, by the id the turn gave
 * each one. The ledger lives on the turn: an id from another turn, an id
 * the turn never gave, and an id already shown are all refused. Only the
 * server writes it, from the reads it ran. A turn that waited for the member
 * goes on in another request, which holds no result of the reads before: it
 * runs one again when it is shown, so the member sees what they can open
 * then.
 */
export const createTurnAppLedger = ({
  stored,
  readAgain,
}: CreateTurnAppLedgerOptions) => {
  const entries = new Map<string, LedgerEntry>(
    stored.map(({ appId, input, shown, toolName }) => [
      appId,
      { type: "stored", read: { input, toolName }, shown },
    ]),
  );
  let lastNumber = 0;
  for (const { appId } of stored) {
    lastNumber = Math.max(lastNumber, appNumber(appId));
  }
  return {
    /** Keep a read and name it, or `undefined` once the turn is full. */
    record: (read: TurnAppRead): string | undefined => {
      if (
        chatMcpAppForTool(read.toolName) === undefined ||
        entries.size >= SHOW_APP_LIMITS.appsPerTurn
      ) {
        return undefined;
      }
      lastNumber += 1;
      const appId = `${APP_ID_PREFIX}${String(lastNumber)}`;
      entries.set(appId, { type: "held", read, shown: false });
      return appId;
    },
    /** Hands a read to `present`, once: what it fails to show stays free. */
    show: async <T>(
      appId: string,
      present: (read: TurnAppRead) => Result<T, ChatToolError>,
    ): Promise<Result<T, ChatToolError>> => {
      const entry = entries.get(appId);
      if (entry === undefined) {
        return Result.err(
          new ChatToolError({
            kind: "invalid-input",
            message: `No read of this turn has the app id ${appId}. Pass the appId a read of this turn returned.`,
          }),
        );
      }
      if (entry.shown) {
        return Result.err(
          new ChatToolError({
            kind: "invalid-input",
            message: `The app ${appId} is already shown in this answer.`,
          }),
        );
      }
      // Set before the read runs, so two calls never show one app twice.
      entry.shown = true;
      let presented = false;
      try {
        const read =
          entry.type === "held"
            ? Result.ok(entry.read)
            : await readAgain(entry.read);
        const shown = read.andThen(present);
        presented = Result.isOk(shown);
        return shown;
      } finally {
        entry.shown = presented;
      }
    },
  };
};

export type TurnAppLedger = ReturnType<typeof createTurnAppLedger>;

/**
 * The reads an answer named before this request, from its stored parts: what
 * its steps kept, and which of them it has shown.
 */
export const storedTurnApps = (parts: readonly ChatPart[]): StoredTurnApp[] => {
  const calls = parts.filter((part) => part.type === "tool-call");
  const shown = new Set(
    calls.flatMap(({ input, name, output }) => {
      const parsed = v.safeParse(showAppInputSchema, input);
      return name === SHOW_APP_TOOL_NAME &&
        parsed.success &&
        v.is(showAppOutputSchema, output)
        ? [parsed.output.app_id]
        : [];
    }),
  );
  return calls.flatMap(({ name, output }) =>
    isCodeToolName(name)
      ? arrayOrEmpty(readChatStepLedger(output)?.apps).map(
          ({ appId, input, tool }) => ({
            appId,
            input,
            shown: shown.has(appId),
            toolName: tool,
          }),
        )
      : [],
  );
};

/** Runs a stored read again through `runRead`, the turn's own reads. */
export const readForApp = async (
  { input, toolName }: StoredRead,
  runRead: ChatScriptReadRunner,
): Promise<Result<TurnAppRead, ChatToolError>> => {
  const unavailable = () =>
    Result.err(
      new ChatToolError({
        kind: "unavailable",
        message:
          "This read can no longer be shown; answer from its result instead.",
      }),
    );
  if (
    input === null ||
    !isRegistryReadToolName(toolName) ||
    chatMcpAppForTool(toolName) === undefined
  ) {
    return unavailable();
  }
  const kept: TurnAppRead[] = [];
  const ran = await runRead({
    toolName,
    args: input,
    recordAppRead: (read) => {
      kept.push(read);
      return undefined;
    },
  });
  if (Result.isError(ran)) {
    return Result.err(ran.error);
  }
  const read = kept.at(0);
  return read === undefined ? unavailable() : Result.ok(read);
};

const SHOW_APP_DESCRIPTION =
  "Show the member one of stella's interactive views for a read you already ran in this turn: " +
  "case-law results (search_case_law), a decision's citations (read_case_law_citations) " +
  "or a provision's history (read_provision_history). " +
  "Each such read returns an appId; return it from your script and pass it as app_id. " +
  "Show a view when the member wants to look through the results or the document themselves, " +
  "for example a decision or a statute they asked to see; answer in text as usual. " +
  "Show each read at most once, and only reads of this turn.";

/**
 * Every app chat shows presents a public-law read, so a deployment without
 * the public corpus offers no `show_app`.
 */
export const SHOW_APP_DEPLOYMENT_FEATURE = "FEATURE_PUBLIC_LAW";

/** What the turn's resource origin offers the tool: minting an app part. */
type AppPartIssuer = {
  issueMcpApp: (options: {
    call: StellaMcpAppCall;
    toolCallId: string;
    toolName: string;
  }) => Result<StellaMcpAppPart, string>;
};

type CreateShowAppToolOptions = {
  ledger: TurnAppLedger;
  origin: AppPartIssuer;
};

export const createShowAppTool = ({
  ledger,
  origin,
}: CreateShowAppToolOptions) => ({
  [SHOW_APP_TOOL_NAME]: toolDefinition({
    name: SHOW_APP_TOOL_NAME,
    description: SHOW_APP_DESCRIPTION,
    inputSchema: toTanStackToolSchema(showAppInputSchema),
    outputSchema: toTanStackToolSchema(showAppOutputSchema),
  }).server(async (input, context): Promise<ShowAppOutput> => {
    if (!context?.toolCallId) {
      return panic("The app tool requires its server execution context");
    }
    const parsed = v.safeParse(showAppInputSchema, input);
    if (!parsed.success) {
      return raiseChatToolError(
        new ChatToolError({
          kind: "invalid-input",
          message: "Pass the app_id a read of this turn returned, like app_1.",
        }),
      );
    }
    const { emitCustomEvent, toolCallId } = context;
    const shown = await ledger.show(
      parsed.output.app_id,
      ({ call, toolName }): Result<ShowAppOutput, ChatToolError> => {
        const part = origin.issueMcpApp({ call, toolCallId, toolName });
        if (Result.isError(part)) {
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message:
                "This read is too large to show; answer from its result instead.",
            }),
          );
        }
        emitCustomEvent("ui-resource", part.value);
        return Result.ok({ shown: true, tool: toolName });
      },
    );
    return Result.isError(shown)
      ? raiseChatToolError(shown.error)
      : shown.value;
  }),
});
