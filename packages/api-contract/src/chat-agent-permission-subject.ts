import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunHarness,
} from "./chat-run-target";

/**
 * What a member lets one agent do without asking, in every conversation. A
 * subject names the action exactly, from what the harness itself says about a
 * call, never from words the agent wrote.
 *
 * - `web_search`: the agent's own web search, whatever it searches for.
 *   Opening a page and a connected server's search are other actions, except
 *   that Codex's search opens pages itself: there it includes the pages its
 *   search index knows, and no other address.
 */
export const chatAgentPermissionSubjectSchema = v.variant("type", [
  v.strictObject({ type: v.literal("web_search") }),
]);
export type ChatAgentPermissionSubject = v.InferOutput<
  typeof chatAgentPermissionSubjectSchema
>;
export type ChatAgentPermissionSubjectType = ChatAgentPermissionSubject["type"];

/** Native tool names, not the normalized name of the step in chat.
 * Codex reports a completed search without a named session grant. */
export const WEB_SEARCH_TOOL_BY_HARNESS = {
  antigravity: "search_web",
  "claude-code": "WebSearch",
  codex: null,
} as const satisfies Record<ChatLocalRunHarness, string | null>;

/** The complete permission a card can store, named by the turn that asked. */
export const chatStandingPermissionSchema = v.strictObject({
  harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
  subject: chatAgentPermissionSubjectSchema,
});
export type ChatStandingPermission = v.InferOutput<
  typeof chatStandingPermissionSchema
>;

export const CHAT_AGENT_PERMISSION_SUBJECT_TYPES = [
  "web_search",
] as const satisfies readonly ChatAgentPermissionSubjectType[];

/** The most standing permissions one member keeps in an organization. */
export const CHAT_AGENT_PERMISSIONS_MAX = 100;

/** Longest stored text of what a subject names within its type. */
export const CHAT_AGENT_PERMISSION_SUBJECT_KEY_CHARS = 512;

/** A subject as it is stored: equal subjects have equal columns. */
export type StoredChatAgentPermissionSubject = {
  subjectType: ChatAgentPermissionSubjectType;
  /** What the subject names within its type; empty where it names nothing. */
  subjectKey: string;
};

type SubjectOfType<TType extends ChatAgentPermissionSubjectType> = Extract<
  ChatAgentPermissionSubject,
  { type: TType }
>;

/** What each kind of subject stores as its key, and how it is read back. */
const SUBJECT_KEYS: {
  readonly [TType in ChatAgentPermissionSubjectType]: {
    keyOf: (subject: SubjectOfType<TType>) => string;
    subjectOf: (subjectKey: string) => SubjectOfType<TType>;
  };
} = {
  web_search: { keyOf: () => "", subjectOf: () => ({ type: "web_search" }) },
};

export const storedAgentPermissionSubject = (
  subject: ChatAgentPermissionSubject,
): StoredChatAgentPermissionSubject => ({
  subjectType: subject.type,
  subjectKey: SUBJECT_KEYS[subject.type].keyOf(subject),
});

export const agentPermissionSubjectOf = ({
  subjectKey,
  subjectType,
}: StoredChatAgentPermissionSubject): ChatAgentPermissionSubject =>
  SUBJECT_KEYS[subjectType].subjectOf(subjectKey);

const subjectListSchema = v.pipe(
  v.array(chatAgentPermissionSubjectSchema),
  v.maxLength(CHAT_AGENT_PERMISSIONS_MAX),
);

/**
 * The standing permissions a run on the member's computer carries, as stored
 * when it starts. Absent on a run whose computer or API predates them: none.
 */
export const runAgentPermissionsSchema = v.strictObject({
  /** What the run's agent does without asking. */
  granted: subjectListSchema,
  /**
   * The kinds an approval of this run may be made lasting for. Empty where
   * the organization's limits leave a stored permission without effect, so
   * no answer is offered that would do nothing.
   */
  offered: v.pipe(
    v.array(v.picklist(CHAT_AGENT_PERMISSION_SUBJECT_TYPES)),
    v.maxLength(CHAT_AGENT_PERMISSION_SUBJECT_TYPES.length),
  ),
});
export type RunAgentPermissions = v.InferOutput<
  typeof runAgentPermissionsSchema
>;

export const NO_RUN_AGENT_PERMISSIONS = {
  granted: [],
  offered: [],
} as const satisfies RunAgentPermissions;
