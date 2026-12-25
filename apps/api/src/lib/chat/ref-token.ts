import { panic } from "better-result";

import {
  type ChatSourceCitationHref,
  isResourceRef,
  parseCanonicalChatSourceCitationHref,
  RESOURCE_TYPE,
  type ResourceRef,
} from "@stll/api-contract";
import {
  CHAT_REF_TOKEN_PREFIX,
  type ChatRefTokenKind,
} from "@stll/api-contract/chat-ref-token";

import { isRecord } from "@/api/lib/type-guards";

// The model-facing spellings (`CHAT_REF_TOKEN_PREFIX`) are declared in the
// contract. Persisted IDs may have the same text; the protocol stage, not a
// reserved string namespace, distinguishes them.

export const CHAT_REF_ENCODING = {
  PERSISTED_RESOURCE_IDS_V1: "persisted-resource-ids-v1",
  PERSISTED_RESOURCE_REFS_V2: "persisted-resource-refs-v2",
} as const;

export type ChatRefEncoding =
  (typeof CHAT_REF_ENCODING)[keyof typeof CHAT_REF_ENCODING];

/** Runtime guard for persisted metadata crossing back into chat hydration. */
export const isChatRefEncoding = (value: unknown): value is ChatRefEncoding =>
  typeof value === "string" &&
  Object.values(CHAT_REF_ENCODING).some((encoding) => encoding === value);

export const CHAT_REF_INPUT_STATE = {
  LEGACY_UUID_IDS: "legacy-uuid-ids",
  PERSISTED_RESOURCE_IDS_V1: CHAT_REF_ENCODING.PERSISTED_RESOURCE_IDS_V1,
  PERSISTED_RESOURCE_REFS_V2: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
} as const;

export type ChatRefInputState =
  (typeof CHAT_REF_INPUT_STATE)[keyof typeof CHAT_REF_INPUT_STATE];

const CHAT_REF_INPUT_STATE_BY_ENCODING = {
  [CHAT_REF_ENCODING.PERSISTED_RESOURCE_IDS_V1]:
    CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_IDS_V1,
  [CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2]:
    CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_REFS_V2,
} as const satisfies Record<ChatRefEncoding, ChatRefInputState>;

export type ChatEntityRefContext = {
  entity: ResourceRef<"entity">;
  toolCallId: string;
  workspace: ResourceRef<"workspace">;
};

export type ChatUnresolvedInputRefContext = {
  kind: ChatRefTokenKind;
  param: string;
  ref: string;
  toolCallId: string;
};

/** Prefix of the model-facing source-citation ref (`src_N`). */
export const CHAT_SOURCE_REF_PREFIX = "src";

/**
 * The target a model-facing ref was bound to when a message was persisted.
 * A ref can sit anywhere the model sees it (a code-mode result, script
 * source, prose), not only at a declared tool path that is resolved back to
 * an id, so the binding itself is what lets a later request resolve it.
 */
export type ChatRefBinding =
  | { kind: "contact"; ref: string; contact: ResourceRef<"contact"> }
  | {
      kind: "entity";
      ref: string;
      entity: ResourceRef<"entity">;
      workspace: ResourceRef<"workspace">;
    }
  | { kind: "matter"; ref: string; workspace: ResourceRef<"workspace"> }
  | { kind: "property"; ref: string; property: ResourceRef<"property"> }
  | { kind: "source"; ref: string; href: ChatSourceCitationHref };

type ChatRefContextFields = {
  entities: ChatEntityRefContext[];
  unresolvedInputs: ChatUnresolvedInputRefContext[];
  workspaceScope: ResourceRef<"workspace">[];
};

/**
 * Version 1 predates ref bindings and stays readable for messages persisted
 * before them. Their raw refs cannot be restored, so a thread retires their
 * spellings (`retired-ref` names). Remove once
 * `chat.thread_names.legacy_refs_retired` is no longer logged.
 * `joinChatRefContexts` gives it to parts stored without any context, which
 * are read the same way.
 */
export type ChatRefContext =
  | (ChatRefContextFields & { version: 1 })
  | (ChatRefContextFields & { version: 2; refs: ChatRefBinding[] });

/**
 * The ref context of an answer two runs wrote. The answer draws on every
 * matter either run read, so those join. Refs, entities and unresolved inputs
 * say how to read the stored parts, so they are those of `ofParts`: the
 * context that came with the parts. Parts that came without one claim none,
 * whatever the other run's say.
 */
export const joinChatRefContexts = ({
  ofParts,
  other,
}: {
  ofParts: ChatRefContext | undefined;
  other: ChatRefContext | undefined;
}): ChatRefContext | undefined => {
  if (other === undefined) {
    return ofParts;
  }
  const context: ChatRefContext = ofParts ?? {
    version: 1,
    entities: [],
    unresolvedInputs: [],
    workspaceScope: [],
  };
  const matters = new Map(
    [...context.workspaceScope, ...other.workspaceScope].map((matter) => [
      matter.id,
      matter,
    ]),
  );
  return { ...context, workspaceScope: [...matters.values()] };
};

const isResourceRefOfType = <TType extends ResourceRef["type"]>(
  value: unknown,
  type: TType,
): value is ResourceRef<TType> => isResourceRef(value) && value.type === type;

export const isChatRefBinding = (value: unknown): value is ChatRefBinding => {
  if (!isRecord(value) || typeof value["ref"] !== "string") {
    return false;
  }
  switch (value["kind"]) {
    case "contact":
      return isResourceRefOfType(value["contact"], RESOURCE_TYPE.CONTACT);
    case "entity":
      return (
        isResourceRefOfType(value["entity"], RESOURCE_TYPE.ENTITY) &&
        isResourceRefOfType(value["workspace"], RESOURCE_TYPE.WORKSPACE)
      );
    case "matter":
      return isResourceRefOfType(value["workspace"], RESOURCE_TYPE.WORKSPACE);
    case "property":
      return isResourceRefOfType(value["property"], RESOURCE_TYPE.PROPERTY);
    case "source":
      return (
        typeof value["href"] === "string" &&
        parseCanonicalChatSourceCitationHref(value["href"]) !== null
      );
    default:
      return false;
  }
};

/** Bindings a stored context carries; version 1 predates them. */
export const getChatRefBindings = (
  context: ChatRefContext,
): readonly ChatRefBinding[] => {
  switch (context.version) {
    case 1:
      return [];
    case 2:
      return context.refs;
    default:
      context satisfies never;
      return panic("Unhandled chat ref context version");
  }
};

const isChatEntityRefContext = (
  value: unknown,
): value is ChatEntityRefContext =>
  isRecord(value) &&
  typeof value["toolCallId"] === "string" &&
  isResourceRef(value["entity"]) &&
  value["entity"].type === RESOURCE_TYPE.ENTITY &&
  isResourceRef(value["workspace"]) &&
  value["workspace"].type === RESOURCE_TYPE.WORKSPACE;

const isChatUnresolvedInputRefContext = (
  value: unknown,
): value is ChatUnresolvedInputRefContext =>
  isRecord(value) &&
  typeof value["toolCallId"] === "string" &&
  typeof value["param"] === "string" &&
  typeof value["ref"] === "string" &&
  Object.keys(CHAT_REF_TOKEN_PREFIX).some((kind) => kind === value["kind"]);

export const isChatRefContext = (value: unknown): value is ChatRefContext =>
  isRecord(value) &&
  (value["version"] === 1 ||
    (value["version"] === 2 &&
      Array.isArray(value["refs"]) &&
      value["refs"].every(isChatRefBinding))) &&
  Array.isArray(value["entities"]) &&
  value["entities"].every(isChatEntityRefContext) &&
  Array.isArray(value["unresolvedInputs"]) &&
  value["unresolvedInputs"].every(isChatUnresolvedInputRefContext) &&
  Array.isArray(value["workspaceScope"]) &&
  value["workspaceScope"].every(
    (resource) =>
      isResourceRef(resource) && resource.type === RESOURCE_TYPE.WORKSPACE,
  );

/** Classify persisted message metadata before it controls ref hydration. */
export const resolveChatRefInputState = (
  encoding: unknown,
): ChatRefInputState => {
  if (encoding === undefined) {
    return CHAT_REF_INPUT_STATE.LEGACY_UUID_IDS;
  }
  if (!isChatRefEncoding(encoding)) {
    return panic("Unknown persisted chat ref encoding");
  }
  return CHAT_REF_INPUT_STATE_BY_ENCODING[encoding];
};
