import { expectTypeOf } from "bun:test";

import type { markChatCompactionDue } from "@/api/handlers/chat/send-message-compaction";
import type {
  ChatTurnFailureResponse,
  streamChat,
  StreamChatOutcome,
} from "@/api/handlers/chat/stream-chat";
import type {
  ChatCloudModels,
  ChatSideModels,
  ChatTurnPlace,
  CloudSideModels,
} from "@/api/handlers/chat/turn-place";
import type {
  ChatConsultParticipants,
  ChatStreamPlace,
} from "@/api/handlers/chat/turn-stream-place";
import type { LocalRunAttachment } from "@/api/lib/desktop-runner/control";

type RefusedOutcome = Extract<StreamChatOutcome, { type: "refused" }>;

expectTypeOf<
  Awaited<ReturnType<typeof streamChat>>
>().toEqualTypeOf<StreamChatOutcome>();
expectTypeOf<
  RefusedOutcome["response"]
>().toEqualTypeOf<ChatTurnFailureResponse>();

export const invalidRefusal = {
  type: "refused",
  // @ts-expect-error A refusal must carry its turn failure code and retryability.
  response: new Response(),
} satisfies RefusedOutcome;

/** What a turn on a computer holds is written out: no model, no model setting. */
expectTypeOf<
  keyof Extract<ChatTurnPlace, { type: "computer" }>
>().toEqualTypeOf<"type" | "sideModels">();
expectTypeOf<
  keyof Extract<ChatTurnPlace, { type: "local_consult" }>
>().toEqualTypeOf<"type" | "consult" | "sideModels">();
expectTypeOf<
  keyof Extract<ChatStreamPlace, { type: "computer" }>
>().toEqualTypeOf<"type" | "run">();
expectTypeOf<
  keyof Extract<ChatStreamPlace, { type: "local_consult" }>
>().toEqualTypeOf<"type" | "consult" | "participants">();

/** Nor does it hold one for the work beside it. */
expectTypeOf<
  Extract<ChatTurnPlace, { type: "computer" | "local_consult" }>["sideModels"]
>().toEqualTypeOf<Extract<ChatSideModels, { type: "unavailable" }>>();
expectTypeOf<
  Parameters<typeof markChatCompactionDue>[0]["sideModels"]
>().toEqualTypeOf<CloudSideModels>();

/** A place's models are read only once it is the cloud. */
expectTypeOf<Extract<keyof ChatTurnPlace, "models">>().toEqualTypeOf<never>();

export const unbudgetedSideModels = (
  models: ChatCloudModels,
  // @ts-expect-error Models no budget admitted are not the ones beside a turn.
): ChatSideModels => ({ type: "available", models, modelId: undefined });

export const consultWithOpenDocument = (
  runFiles: readonly LocalRunAttachment[],
): Pick<ChatConsultParticipants, "attachments"> => ({
  // @ts-expect-error A run's files hold the open document; a consult's do not.
  attachments: runFiles,
});
