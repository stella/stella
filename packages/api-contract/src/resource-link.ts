import { panic } from "better-result";

import {
  RESOURCE_TYPE,
  type ResourceRef,
  resourceRef,
  type ResourceType,
} from "./resource-ref";
import { encodeRfc3986Component } from "./rfc3986";
import { isSafeIdValue, toSafeId } from "./safe-id";

export const CHAT_RESOURCE_HREF_PREFIX = {
  [RESOURCE_TYPE.CASE_LAW_DECISION]: "#stella-decision=",
  [RESOURCE_TYPE.ENTITY]: "#stella-entity=",
  [RESOURCE_TYPE.USER]: "#stella-user=",
  [RESOURCE_TYPE.WORKSPACE]: "#stella-workspace=",
} as const;

/**
 * The decision link as a prompt shows it: the placeholder stands where the
 * model puts the decisionId a tool returned.
 */
export const CHAT_DECISION_HREF_TEMPLATE = `${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}<decisionId>`;

/**
 * The person link as a prompt shows it: the placeholder stands where the
 * model puts the `userId` a tool returned. A user id is a non-tenant handle
 * tools already pass through verbatim, so, like a decision, it needs no
 * per-turn ref. The web renders a person chip only for people the viewer's
 * own organization lists, and plain text otherwise.
 */
export const CHAT_USER_HREF_TEMPLATE = `${CHAT_RESOURCE_HREF_PREFIX.user}<userId>`;

/**
 * The document and matter links as a prompt shows them to an agent whose
 * tools return ids: the placeholders stand where it puts those ids.
 */
export const CHAT_ENTITY_HREF_TEMPLATE = `${CHAT_RESOURCE_HREF_PREFIX.entity}<matter id>:<document id>`;
export const CHAT_WORKSPACE_HREF_TEMPLATE = `${CHAT_RESOURCE_HREF_PREFIX.workspace}<matter id>`;

type ChatResourceLinkDisposition =
  | {
      type: "supported";
      location: "none" | "workspace";
      mention: "generated_reference" | "selectable";
    }
  | { type: "unsupported" };

/**
 * Total policy for durable resource links and mention rendering in chat.
 * Identity does not imply navigability or mention eligibility; each new
 * resource kind must explicitly choose both behaviors.
 */
export const CHAT_RESOURCE_LINK_DISPOSITION = {
  [RESOURCE_TYPE.AGENT_SKILL]: { type: "unsupported" },
  [RESOURCE_TYPE.AGENT_SKILL_COMMENT]: { type: "unsupported" },
  [RESOURCE_TYPE.AGENT_SKILL_PROPOSAL]: { type: "unsupported" },
  [RESOURCE_TYPE.AGENT_SKILL_RESOURCE]: { type: "unsupported" },
  [RESOURCE_TYPE.AGENT_SKILL_REVISION]: { type: "unsupported" },
  [RESOURCE_TYPE.AI_MEMORY]: { type: "unsupported" },
  [RESOURCE_TYPE.BILLING_CODE]: { type: "unsupported" },
  [RESOURCE_TYPE.CASE_LAW_DECISION]: {
    type: "supported",
    location: "none",
    mention: "generated_reference",
  },
  [RESOURCE_TYPE.CASE_LAW_SOURCE]: { type: "unsupported" },
  [RESOURCE_TYPE.CHAT_MESSAGE]: { type: "unsupported" },
  [RESOURCE_TYPE.CHAT_THREAD]: { type: "unsupported" },
  [RESOURCE_TYPE.CLAUSE]: { type: "unsupported" },
  [RESOURCE_TYPE.CLAUSE_CATEGORY]: { type: "unsupported" },
  [RESOURCE_TYPE.CLAUSE_VARIANT]: { type: "unsupported" },
  [RESOURCE_TYPE.CLAUSE_VERSION]: { type: "unsupported" },
  [RESOURCE_TYPE.CONTACT]: { type: "unsupported" },
  [RESOURCE_TYPE.CORRESPONDENCE]: { type: "unsupported" },
  [RESOURCE_TYPE.DOCUMENT_TYPE]: { type: "unsupported" },
  [RESOURCE_TYPE.ENTITY]: {
    type: "supported",
    location: "workspace",
    mention: "selectable",
  },
  [RESOURCE_TYPE.ENTITY_VERSION]: { type: "unsupported" },
  [RESOURCE_TYPE.EXPENSE]: { type: "unsupported" },
  [RESOURCE_TYPE.FIELD]: { type: "unsupported" },
  [RESOURCE_TYPE.FLOW_DEFINITION]: { type: "unsupported" },
  [RESOURCE_TYPE.FLOW_RUN]: { type: "unsupported" },
  [RESOURCE_TYPE.INVOICE]: { type: "unsupported" },
  [RESOURCE_TYPE.LEGAL_LIST]: { type: "unsupported" },
  [RESOURCE_TYPE.LEGAL_LIST_VERIFICATION]: { type: "unsupported" },
  [RESOURCE_TYPE.LEGAL_READER_ANNOTATION]: { type: "unsupported" },
  [RESOURCE_TYPE.LEGISLATION_DOCUMENT]: { type: "unsupported" },
  [RESOURCE_TYPE.LEGISLATION_SOURCE]: { type: "unsupported" },
  [RESOURCE_TYPE.MCP_CONNECTOR]: { type: "unsupported" },
  [RESOURCE_TYPE.ORGANIZATION]: { type: "unsupported" },
  [RESOURCE_TYPE.PLAYBOOK]: { type: "unsupported" },
  [RESOURCE_TYPE.PLAYBOOK_VERSION]: { type: "unsupported" },
  [RESOURCE_TYPE.PROPERTY]: { type: "unsupported" },
  [RESOURCE_TYPE.RATE_ENTRY]: { type: "unsupported" },
  [RESOURCE_TYPE.RATE_TABLE]: { type: "unsupported" },
  [RESOURCE_TYPE.REPORT_EXPORT]: { type: "unsupported" },
  [RESOURCE_TYPE.SAVED_SEARCH]: { type: "unsupported" },
  [RESOURCE_TYPE.SELLER_PROFILE]: { type: "unsupported" },
  [RESOURCE_TYPE.SETTLEMENT_ACCOUNT]: { type: "unsupported" },
  [RESOURCE_TYPE.SAVED_TIME_NARRATIVE]: { type: "unsupported" },
  [RESOURCE_TYPE.NUMBER_SERIES]: { type: "unsupported" },
  [RESOURCE_TYPE.VAT_RATE]: { type: "unsupported" },
  [RESOURCE_TYPE.SIGNAL]: { type: "unsupported" },
  [RESOURCE_TYPE.STYLE_SET]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE_CATEGORY]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE_CLAUSE]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE_RECIPE]: { type: "unsupported" },
  [RESOURCE_TYPE.TEMPLATE_VERSION]: { type: "unsupported" },
  [RESOURCE_TYPE.TIME_ENTRY]: { type: "unsupported" },
  [RESOURCE_TYPE.TIME_TIMER]: { type: "unsupported" },
  [RESOURCE_TYPE.USER]: {
    type: "supported",
    location: "none",
    mention: "generated_reference",
  },
  [RESOURCE_TYPE.USER_FILE]: { type: "unsupported" },
  [RESOURCE_TYPE.WORKSPACE]: {
    type: "supported",
    location: "none",
    mention: "selectable",
  },
  [RESOURCE_TYPE.WORKSPACE_VIEW]: { type: "unsupported" },
  [RESOURCE_TYPE.WORKSPACE_VIEW_TEMPLATE]: { type: "unsupported" },
} as const satisfies Record<ResourceType, ChatResourceLinkDisposition>;

type ChatResourceLinkTargetFor<TType extends ResourceType> =
  (typeof CHAT_RESOURCE_LINK_DISPOSITION)[TType] extends {
    type: "supported";
    location: "workspace";
  }
    ? {
        type: TType;
        resource: ResourceRef<TType>;
        location:
          | {
              type: "workspace";
              workspace: ResourceRef<"workspace">;
            }
          | { type: "render_context" };
      }
    : (typeof CHAT_RESOURCE_LINK_DISPOSITION)[TType] extends {
          type: "supported";
        }
      ? { type: TType; resource: ResourceRef<TType> }
      : never;

export type ChatResourceLinkTarget = {
  [TType in ResourceType]: ChatResourceLinkTargetFor<TType>;
}[ResourceType];

export type ChatResourceHref =
  `${(typeof CHAT_RESOURCE_HREF_PREFIX)[keyof typeof CHAT_RESOURCE_HREF_PREFIX]}${string}`;

type ChatMentionableResourceType = {
  [
    TType in ResourceType
  ]: (typeof CHAT_RESOURCE_LINK_DISPOSITION)[TType] extends {
    mention: "selectable";
  }
    ? TType
    : never;
}[ResourceType];

export type ChatMentionResourceLinkTarget = Extract<
  ChatResourceLinkTarget,
  { type: ChatMentionableResourceType }
>;

export type ChatMentionResourceHref =
  | `${typeof CHAT_RESOURCE_HREF_PREFIX.entity}${string}`
  | `${typeof CHAT_RESOURCE_HREF_PREFIX.workspace}${string}`;

// Canonical IDs are RFC 3986 components with `.`, `!`, `'`, `(`, `)`, and `*`
// encoded by `encodeChatResourceId`. Keep the scanner ASCII-only so Unicode
// punctuation terminates a bare link instead of becoming part of its ID.
const CANONICAL_COMPONENT = "(?:[A-Za-z0-9_~-]|%[0-9A-Fa-f]{2})+";
const CANONICAL_HREF_BOUNDARY =
  "(?=$|[\\s()!\"',.;?`*>\\[\\]{}]|(?=(?![\\x00-\\x7F])\\p{P}))";
const CHAT_RESOURCE_HREF_CANDIDATE_REGEX = new RegExp(
  `(?:${CHAT_RESOURCE_HREF_PREFIX.entity}${CANONICAL_COMPONENT}(?::${CANONICAL_COMPONENT})?|${CHAT_RESOURCE_HREF_PREFIX.workspace}${CANONICAL_COMPONENT}|${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${CANONICAL_COMPONENT}|${CHAT_RESOURCE_HREF_PREFIX.user}${CANONICAL_COMPONENT})${CANONICAL_HREF_BOUNDARY}`,
  "gu",
);

const UUID_SHAPED_ID = "[0-9a-fA-F-]{36}";

/**
 * A mention link with UUID ids, as regex source that JavaScript and
 * PostgreSQL both accept: `#stella-entity=<matter>:<entity>` or
 * `#stella-workspace=<matter>`. Group 1 is the entity id of an entity link,
 * group 2 the matter id of a matter link; the other is unset. Fixed-width ids
 * keep matching linear.
 */
export const CHAT_MENTION_UUID_HREF_PATTERN = `${CHAT_RESOURCE_HREF_PREFIX.entity}${UUID_SHAPED_ID}:(${UUID_SHAPED_ID})|${CHAT_RESOURCE_HREF_PREFIX.workspace}(${UUID_SHAPED_ID})`;

/**
 * A literal dot is legal in an RFC 3986 component, but it is ambiguous at
 * the end of a bare link in prose. Encoding it keeps opaque IDs distinct from
 * sentence punctuation while retaining the existing UUID wire format.
 */
const encodeChatResourceId = (value: string): string =>
  encodeRfc3986Component(value).replaceAll(".", "%2E");

const decodeChatResourceId = (value: string): string | null => {
  try {
    const id = decodeURIComponent(value);
    return isSafeIdValue(id) ? id : null;
  } catch {
    return null;
  }
};

export const toChatMentionResourceHref = (
  target: ChatMentionResourceLinkTarget,
): ChatMentionResourceHref => {
  switch (target.type) {
    case RESOURCE_TYPE.ENTITY: {
      const entityId = encodeChatResourceId(target.resource.id);
      if (target.location.type === "render_context") {
        return `${CHAT_RESOURCE_HREF_PREFIX.entity}${entityId}`;
      }
      const workspaceId = encodeChatResourceId(target.location.workspace.id);
      return `${CHAT_RESOURCE_HREF_PREFIX.entity}${workspaceId}:${entityId}`;
    }
    case RESOURCE_TYPE.WORKSPACE:
      return `${CHAT_RESOURCE_HREF_PREFIX.workspace}${encodeChatResourceId(target.resource.id)}`;
    default:
      target satisfies never;
      return panic(`Unhandled target: ${String(target)}`);
  }
};

export const toChatResourceHref = (
  target: ChatResourceLinkTarget,
): ChatResourceHref => {
  switch (target.type) {
    case RESOURCE_TYPE.CASE_LAW_DECISION:
      return `${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${encodeChatResourceId(target.resource.id)}`;
    case RESOURCE_TYPE.USER:
      return `${CHAT_RESOURCE_HREF_PREFIX.user}${encodeChatResourceId(target.resource.id)}`;
    case RESOURCE_TYPE.ENTITY:
    case RESOURCE_TYPE.WORKSPACE:
      return toChatMentionResourceHref(target);
    default:
      target satisfies never;
      return panic(`Unhandled target: ${String(target)}`);
  }
};

const parseEntityTarget = (value: string): ChatResourceLinkTarget | null => {
  const separatorIndex = value.indexOf(":");
  if (value.length === 0) {
    return null;
  }

  if (separatorIndex === -1) {
    const entityId = decodeChatResourceId(value);
    if (entityId === null) {
      return null;
    }
    return {
      type: RESOURCE_TYPE.ENTITY,
      resource: resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: toSafeId<"entity">(entityId),
      }),
      location: { type: "render_context" },
    };
  }

  const workspaceId = decodeChatResourceId(value.slice(0, separatorIndex));
  const entityId = decodeChatResourceId(value.slice(separatorIndex + 1));
  if (workspaceId === null || entityId === null) {
    return null;
  }
  return {
    type: RESOURCE_TYPE.ENTITY,
    resource: resourceRef({
      type: RESOURCE_TYPE.ENTITY,
      id: toSafeId<"entity">(entityId),
    }),
    location: {
      type: "workspace",
      workspace: resourceRef({
        type: RESOURCE_TYPE.WORKSPACE,
        id: toSafeId<"workspace">(workspaceId),
      }),
    },
  };
};

/** Parse persisted chat links into identity plus separate route context. */
export const parseChatResourceHref = (
  href: string,
): ChatResourceLinkTarget | null => {
  if (href.startsWith(CHAT_RESOURCE_HREF_PREFIX.entity)) {
    return parseEntityTarget(
      href.slice(CHAT_RESOURCE_HREF_PREFIX.entity.length),
    );
  }

  if (href.startsWith(CHAT_RESOURCE_HREF_PREFIX.workspace)) {
    const id = decodeChatResourceId(
      href.slice(CHAT_RESOURCE_HREF_PREFIX.workspace.length),
    );
    return id !== null
      ? {
          type: RESOURCE_TYPE.WORKSPACE,
          resource: resourceRef({
            type: RESOURCE_TYPE.WORKSPACE,
            id: toSafeId<"workspace">(id),
          }),
        }
      : null;
  }

  if (href.startsWith(CHAT_RESOURCE_HREF_PREFIX.case_law_decision)) {
    const id = decodeChatResourceId(
      href.slice(CHAT_RESOURCE_HREF_PREFIX.case_law_decision.length),
    );
    return id !== null
      ? {
          type: RESOURCE_TYPE.CASE_LAW_DECISION,
          resource: resourceRef({
            type: RESOURCE_TYPE.CASE_LAW_DECISION,
            id: toSafeId<"caseLawDecision">(id),
          }),
        }
      : null;
  }

  if (href.startsWith(CHAT_RESOURCE_HREF_PREFIX.user)) {
    const id = decodeChatResourceId(
      href.slice(CHAT_RESOURCE_HREF_PREFIX.user.length),
    );
    return id !== null
      ? {
          type: RESOURCE_TYPE.USER,
          resource: resourceRef({
            type: RESOURCE_TYPE.USER,
            id: toSafeId<"user">(id),
          }),
        }
      : null;
  }

  return null;
};

/** Parse only hrefs emitted exactly by the canonical chat-link serializer. */
export const parseCanonicalChatResourceHref = (
  href: string,
): ChatResourceLinkTarget | null => {
  const target = parseChatResourceHref(href);
  if (target === null || toChatResourceHref(target) !== href) {
    return null;
  }

  return target;
};

export type CanonicalChatResourceHrefMatch = {
  readonly href: ChatResourceHref;
  readonly index: number;
  readonly target: ChatResourceLinkTarget;
};

const parseCanonicalChatResourceHrefCandidate = (
  candidate: string,
): Omit<CanonicalChatResourceHrefMatch, "index"> | null => {
  const target = parseCanonicalChatResourceHref(candidate);
  if (target !== null) {
    return { href: toChatResourceHref(target), target };
  }

  return null;
};

/** Find complete canonical hrefs without absorbing adjacent prose punctuation. */
export const findCanonicalChatResourceHrefs = (
  text: string,
): CanonicalChatResourceHrefMatch[] => {
  const matches: CanonicalChatResourceHrefMatch[] = [];

  for (const candidate of text.matchAll(CHAT_RESOURCE_HREF_CANDIDATE_REGEX)) {
    const parsed = parseCanonicalChatResourceHrefCandidate(candidate[0]);
    if (parsed === null) {
      continue;
    }
    matches.push({ ...parsed, index: candidate.index });
  }

  return matches;
};

export const replaceCanonicalChatResourceHrefs = (
  text: string,
  replace: (match: CanonicalChatResourceHrefMatch) => string,
): string => {
  const matches = findCanonicalChatResourceHrefs(text);
  if (matches.length === 0) {
    return text;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const match of matches) {
    parts.push(text.slice(cursor, match.index), replace(match));
    cursor = match.index + match.href.length;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
};
