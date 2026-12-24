import { expectTypeOf } from "bun:test";

import type {
  ChatTurnFailureResponse,
  streamChat,
  StreamChatOutcome,
} from "@/api/handlers/chat/stream-chat";
import type {
  ChatCloudModels,
  ChatSideModels,
  ChatTurnPlace,
} from "@/api/handlers/chat/turn-place";
import type { ChatStreamPlace } from "@/api/handlers/chat/turn-stream-place";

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

// @ts-expect-error A place's models are read only once it is the cloud.
export const modelsOfAnyPlace = (place: ChatTurnPlace) => place.models;

export const unbudgetedSideModels = (
  models: ChatCloudModels,
  // @ts-expect-error Models no budget admitted are not the ones beside a turn.
): ChatSideModels => ({ type: "available", models, modelId: undefined });
