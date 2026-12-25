import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import {
  CHAT_TURN_INTENT,
  type ChatTurnIntent,
} from "@stll/api-contract/chat-turn-request";

import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  template: "@core-template-authoring",
  templateAiEdit: "@core-template-ai-edit",
  teamSkill: "@core-team-skill",
  chat: "@core-chat-rename",
  newThread: "@core-chat-new-thread",
  sendAfterStop: "@core-chat-send-after-stop",
  answerAgain: "@core-chat-answer-again",
  editMessage: "@core-chat-edit-message",
  regenerate: "@core-chat-regenerate",
  chatShare: "@core-chat-share",
  chatAboutDocument: "@core-chat-about-document",
  chatCreatesDocument: "@core-chat-creates-document",
  memory: "@core-memory",
  aiSettings: "@core-ai-settings",
  skillProposal: "@core-skill-proposal",
  templateFill: "@core-template-fill",
  clauseToTemplate: "@core-clause-to-template",
  playbookReview: "@core-playbook-review",
  tableReview: "@core-table-review",
  workflowRun: "@core-workflow-run",
  chatHistory: "@core-chat-history",
  skillNotes: "@core-skill-notes",
  skillFiles: "@core-skill-files",
  skillBlindTest: "@core-skill-blind-test",
  recording: "@core-recording-transcript",
  catalogueSkill: "@core-catalogue-skill",
} as const;

/**
 * The journey that takes each rewrite of stored chat history from the page to
 * the server and back. A new way to rewrite it does not compile without one.
 */
export const CHAT_REWRITE_JOURNEY = {
  [CHAT_TURN_INTENT.answerAgain]: tags.answerAgain,
  [CHAT_TURN_INTENT.edit]: tags.editMessage,
  [CHAT_TURN_INTENT.regenerate]: tags.regenerate,
} as const satisfies Record<ChatTurnIntent, (typeof tags)[keyof typeof tags]>;

const savedTemplate = [
  "save-template",
  "template",
  "download",
  "navigation",
] as const;

const storedTeamSkill = v.object({
  id: v.string(),
  scope: v.literal("team"),
  enabled: v.literal(true),
});

const catalogueEntries = v.object({
  entries: v.array(v.object({ installState: v.string(), slug: v.string() })),
});
const blindTestList = v.object({
  tests: v.array(v.object({ id: v.string() })),
});
const skillAccess = v.object({
  nextCursor: v.null(),
  items: v.strictTuple([
    v.object({
      action: v.literal(AUDIT_ACTION.ACCESS),
      resourceType: v.literal(AUDIT_RESOURCE_TYPE.AGENT_SKILL),
      resourceId: v.string(),
    }),
  ]),
});

const completedTranscription = v.object({
  run: v.object({
    status: v.literal("completed"),
    outputEntityId: v.string(),
  }),
});

export const chatArea = {
  tags,
  covers: {
    [tags.chatShare]: { screens: ["/chat", "/chat/$threadId"] },
    [tags.chatAboutDocument]: {
      screens: ["/chat/workspaces/$workspaceId/$threadId"],
    },
    [tags.memory]: { screens: ["/settings/account/memory"] },
    [tags.aiSettings]: { screens: ["/settings/organization/anonymization"] },
    [tags.skillProposal]: { screens: ["/knowledge/tools/skills/$skillId"] },
    [tags.skillFiles]: {
      screens: [
        "/knowledge/tools/skills/new",
        "/knowledge/tools/skills/$skillId/changes",
      ],
    },
    [tags.skillBlindTest]: { queues: ["skill-blind-tests"] },
    [tags.clauseToTemplate]: {
      screens: ["/knowledge/clauses", "/knowledge/templates"],
    },
    [tags.playbookReview]: { queues: ["document-review-runs-v2"] },
    [tags.tableReview]: { queues: ["workflow"] },
    [tags.workflowRun]: {
      screens: ["/workspaces/$workspaceId/workflows"],
      queues: ["flow-run"],
    },
    [tags.chatHistory]: { screens: ["/chat/history"] },
    [tags.recording]: { queues: ["recording-transcriptions"] },
  },
  required: {
    [tags.recording]: [
      "transcribe-recording",
      "transcription-run",
      "dictate",
      "send",
      "navigation",
      "messages",
    ],
    [tags.chatShare]: [
      "send",
      "share-chat",
      "chat-shares",
      "unshare-chat",
      "navigation",
      "chat-shares",
    ],
    [tags.template]: savedTemplate,
    [tags.templateAiEdit]: ["send", ...savedTemplate],
    [tags.catalogueSkill]: ["add-catalogue-skill", "navigation", "catalogue"],
    [tags.teamSkill]: [
      "update-skill",
      "update-skill",
      "publish-skill",
      "skill",
      "navigation",
      "send",
      "skill-access",
      "skill",
    ],
    [tags.chat]: ["rename-chat", "title"],
    [tags.newThread]: [
      "send",
      "send-second-thread",
      "second-thread-messages",
      "messages",
      "navigation",
    ],
    [tags.sendAfterStop]: [
      "send",
      "send",
      "send",
      "messages",
      "navigation",
      "messages",
    ],
    [tags.answerAgain]: [
      "send",
      "send-answer-again",
      "messages",
      "send",
      "send-answer-again",
      "messages",
      "navigation",
      "messages",
    ],
    [tags.editMessage]: [
      "send",
      "send",
      "send",
      "send-edit",
      "messages",
      "navigation",
      "messages",
    ],
    [tags.regenerate]: [
      "send",
      "send",
      "send-regenerate",
      "messages",
      "navigation",
      "messages",
    ],
    [tags.chatAboutDocument]: ["send", "navigation", "messages"],
    [tags.chatCreatesDocument]: [
      "send",
      "create-document",
      "tree",
      "entity",
      "download",
      "navigation",
    ],
    [tags.memory]: [
      "create-memory",
      "navigation",
      "memories",
      "send",
      "delete-memory",
      "navigation",
      "memories",
      "send-second-thread",
      "second-thread-messages",
    ],
    [tags.aiSettings]: [
      "update-anonymization-blacklist",
      "navigation",
      "anonymization-blacklist",
      "send",
      "navigation",
      "messages",
    ],
    [tags.skillProposal]: [
      "update-skill-proposal-base",
      "review-skill-proposal",
      "skill",
      "navigation",
      "send",
      "skill-access",
    ],
    [tags.skillNotes]: [
      "note-skill",
      "skill-notes",
      "settle-skill-note",
      "navigation",
      "skill-notes",
      "propose-from-skill-notes",
      "suggest-skill-improvements",
      "navigation",
      "skill-proposals",
    ],
    [tags.skillFiles]: [
      "start-skill",
      "publish-skill",
      "update-skill",
      "skill",
      "add-skill-file",
      "rename-skill-file",
      "navigation",
      "change-skill-files",
      "skill",
      "navigation",
      "publish-skill",
      "skill",
      "remove-skill-file",
      "skill",
      "discard-skill-draft",
      "navigation",
      "skill",
    ],
    [tags.skillBlindTest]: [
      "start-skill-blind-test",
      "skill-blind-test",
      "navigation",
      "skill-blind-test",
      "judge-skill-blind-test",
      "navigation",
      "skill-blind-test",
      "delete-skill-blind-test",
      "skill-blind-tests",
      "navigation",
    ],
    [tags.templateFill]: [
      "fill-template",
      "tree",
      "entity",
      "download",
      "navigation",
    ],
    [tags.clauseToTemplate]: [
      "update-clause",
      "clause",
      "sync-template-clauses",
      "navigation",
      "template-clauses",
      "download",
      "download",
    ],
    [tags.playbookReview]: [
      "start-review",
      "decide-finding",
      "decide-finding",
      "review-run",
      "navigation",
      "start-review",
      "review-run",
    ],
    [tags.tableReview]: [
      "start-table-run",
      "navigation",
      "update-field",
      "entity",
      "start-table-run",
      "navigation",
      "entity",
    ],
    [tags.workflowRun]: [
      "start-flow",
      "approve-flow",
      "flow-run",
      "tree",
      "navigation",
      "flow-run",
    ],
    [tags.chatHistory]: [
      "send",
      "send",
      "export-chat",
      "fork-chat",
      "pin-chat",
      "mark-chat-unread",
      "navigation",
      "chats",
    ],
  },
  writes: {
    "transcribe-recording": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/recording-transcriptions\/runs$/u,
      domain: "recording-transcriptions",
      creates: { target: "runId", id: responseId("runId") },
    },
    dictate: {
      pattern: /^POST \/v1\/dictation\/transcribe$/u,
      domain: "dictation",
    },
    "update-skill": {
      pattern: /^PATCH \/v1\/skills\/(?<skillId>[^/]+)$/u,
      domain: "skills",
    },
    "publish-skill": {
      pattern: /^POST \/v1\/skills\/(?<skillId>[^/]+)\/publish$/u,
      domain: "skills",
    },
    send: { pattern: /^POST \/v1\/chat$/u, domain: "chat" },
    "rename-chat": {
      pattern: /^PATCH \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u,
      domain: "chat",
    },
    "share-chat": {
      pattern: /^POST \/v1\/chat\/threads\/(?<threadId>[^/]+)\/shares$/u,
      domain: "chat",
    },
    "unshare-chat": {
      pattern:
        /^DELETE \/v1\/chat\/threads\/(?<threadId>[^/]+)\/shares\/members\/[^/]+$/u,
      domain: "chat",
    },
    "save-template": {
      pattern: /^POST \/v1\/templates\/(?<templateId>[^/]+)\/document$/u,
      domain: "templates",
    },
    "create-document": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/upload-generated-document$/u,
      domain: "entities",
      creates: {
        target: "entityId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<
            "v1/entities/:workspaceId/upload-generated-document",
            "post"
          >,
        ),
      },
    },
    "create-memory": {
      pattern: /^POST \/v1\/memories$/u,
      domain: "memories",
      creates: {
        target: "memoryId",
        id: responseId("id" satisfies keyof ApiOk<"v1/memories", "post">),
      },
    },
    "delete-memory": {
      pattern: /^DELETE \/v1\/memories\/(?<memoryId>[^/]+)$/u,
      domain: "memories",
    },
    "update-anonymization-blacklist": {
      pattern: /^PATCH \/v1\/organization-settings\/anonymization-blacklist$/u,
      domain: "organization-settings",
    },
    "update-skill-proposal-base": {
      pattern: /^PUT \/v1\/skills\/(?<skillId>[^/]+)\/proposals\/[^/]+\/base$/u,
      domain: "skills",
    },
    "review-skill-proposal": {
      pattern:
        /^POST \/v1\/skills\/(?<skillId>[^/]+)\/proposals\/[^/]+\/review$/u,
      domain: "skills",
    },
    "add-catalogue-skill": {
      pattern: /^POST \/v1\/catalogue\/install-skill$/u,
      domain: "catalogue",
      creates: {
        target: "skillSlug",
        id: responseId(
          "slug" satisfies keyof ApiOk<"v1/catalogue/install-skill", "post">,
        ),
      },
    },
    "start-skill": {
      pattern: /^POST \/v1\/skills\/from-blueprint$/u,
      domain: "skills",
      creates: {
        target: "skillId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/skills/from-blueprint", "post">,
        ),
      },
    },
    "add-skill-file": {
      pattern: /^POST \/v1\/skills\/(?<skillId>[^/]+)\/resources$/u,
      domain: "skills",
    },
    "rename-skill-file": {
      pattern: /^POST \/v1\/skills\/(?<skillId>[^/]+)\/resources\/rename$/u,
      domain: "skills",
    },
    "change-skill-files": {
      pattern: /^POST \/v1\/skills\/(?<skillId>[^/]+)\/resources\/changes$/u,
      domain: "skills",
    },
    "remove-skill-file": {
      pattern: /^DELETE \/v1\/skills\/(?<skillId>[^/]+)\/resources$/u,
      domain: "skills",
    },
    "discard-skill-draft": {
      pattern: /^DELETE \/v1\/skills\/(?<skillId>[^/]+)\/draft$/u,
      domain: "skills",
    },
    // A test is private to its author and belongs to no capability domain.
    "start-skill-blind-test": {
      pattern: /^POST \/v1\/skill-blind-tests$/u,
      domain: null,
      // A refused start answers without an id and binds nothing.
      creates: { target: "testId", id: responseId("id") },
    },
    "judge-skill-blind-test": {
      pattern: /^POST \/v1\/skill-blind-tests\/(?<testId>[^/]+)\/decisions$/u,
      domain: null,
    },
    "delete-skill-blind-test": {
      pattern: /^DELETE \/v1\/skill-blind-tests\/(?<testId>[^/]+)$/u,
      domain: null,
    },
    "note-skill": {
      pattern: /^POST \/v1\/skills\/(?<skillId>[^/]+)\/comments$/u,
      domain: "skills",
    },
    "settle-skill-note": {
      pattern: /^PATCH \/v1\/skills\/(?<skillId>[^/]+)\/comments\/[^/]+$/u,
      domain: "skills",
    },
    "propose-from-skill-notes": {
      pattern:
        /^POST \/v1\/skills\/(?<skillId>[^/]+)\/proposals\/from-comments$/u,
      domain: "skills",
    },
    "suggest-skill-improvements": {
      pattern:
        /^POST \/v1\/skills\/(?<skillId>[^/]+)\/proposals\/suggest-improvements$/u,
      domain: "skills",
    },
    "fill-template": {
      pattern:
        /^POST \/v1\/templates\/(?<templateId>[^/]+)\/fill-to\/(?<workspaceId>[^/]+)$/u,
      domain: "templates",
      creates: {
        target: "entityId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<
            "v1/templates/:templateId/fill-to/:workspaceId",
            "post"
          >,
        ),
      },
    },
    "update-clause": {
      pattern: /^POST \/v1\/clauses\/(?<clauseId>[0-9a-f-]{36})$/u,
      domain: "clauses",
    },
    "sync-template-clauses": {
      pattern:
        /^POST \/v1\/templates\/(?<templateId>[^/]+)\/clauses\/[^/]+\/sync$/u,
      domain: "templates",
    },
    "start-review": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/document-reviews\/runs$/u,
      domain: "playbooks",
    },
    "decide-finding": {
      pattern:
        /^PATCH \/v1\/workspaces\/(?<workspaceId>[^/]+)\/document-reviews\/findings\/[^/]+$/u,
      domain: "playbooks",
    },
    "start-table-run": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/workflow\/start$/u,
      domain: "matters",
    },
    "update-field": {
      pattern: /^POST \/v1\/fields\/(?<workspaceId>[^/]+)$/u,
      domain: "fields",
    },
    "start-flow": {
      pattern: /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/flows\/runs$/u,
      domain: "flows",
      creates: {
        target: "runId",
        id: responseId(
          "runId" satisfies keyof ApiOk<
            "v1/workspaces/:workspaceId/flows/runs",
            "post"
          >,
        ),
      },
    },
    "approve-flow": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/flows\/runs\/(?<runId>[^/]+)\/review$/u,
      domain: "flows",
    },
    "export-chat": {
      pattern: /^POST \/v1\/chat\/threads\/(?<threadId>[^/]+)\/export$/u,
      domain: "chat",
    },
    "fork-chat": {
      pattern: /^POST \/v1\/chat\/threads\/(?<threadId>[^/]+)\/fork$/u,
      domain: "chat",
    },
    "pin-chat": {
      pattern: /^PATCH \/v1\/chat\/threads\/(?<threadId>[^/]+)\/pin-state$/u,
      domain: "chat",
    },
    "mark-chat-unread": {
      pattern: /^PATCH \/v1\/chat\/threads\/[^/]+\/read-state$/u,
      domain: "chat",
    },
  },
  asks: {},
  reads: {
    // Counts only once the transcript is saved.
    "transcription-run": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/recording-transcriptions\/runs\/(?<runId>[^/]+)$/u,
      accepts: ({ value }) => v.is(completedTranscription, value),
    },
    skill: {
      pattern: /^GET \/v1\/skills\/(?<skillId>[^/]+)$/u,
      accepts: ({ value, targets }) => {
        const skill = v.safeParse(storedTeamSkill, value);
        return skill.success && skill.output.id === targets.get("skillId");
      },
    },
    // Counts only once the catalogue names the added skill as installed.
    catalogue: {
      pattern: /^GET \/v1\/catalogue$/u,
      accepts: ({ value, targets }) => {
        const listed = v.safeParse(catalogueEntries, value);
        return (
          listed.success &&
          listed.output.entries.some(
            ({ installState, slug }) =>
              installState === "installed" && slug === targets.get("skillSlug"),
          )
        );
      },
    },
    "skill-blind-test": {
      pattern: /^GET \/v1\/skill-blind-tests\/(?<testId>[^/]+)$/u,
    },
    // Proves a delete: it counts only once the list no longer names the test.
    "skill-blind-tests": {
      pattern: /^GET \/v1\/skill-blind-tests\/skills\/(?<skillId>[^/]+)$/u,
      accepts: ({ value, targets }) => {
        const listed = v.safeParse(blindTestList, value);
        return (
          listed.success &&
          !listed.output.tests.some(({ id }) => id === targets.get("testId"))
        );
      },
    },
    "skill-notes": {
      pattern: /^GET \/v1\/skills\/(?<skillId>[^/]+)\/comments$/u,
    },
    "skill-proposals": {
      pattern: /^GET \/v1\/skills\/(?<skillId>[^/]+)\/proposals$/u,
    },
    "skill-access": {
      pattern: /^GET \/v1\/audit-logs$/u,
      accepts: ({ value, query, targets }) => {
        const skillId = targets.get("skillId");
        const audit = v.safeParse(skillAccess, value);
        return (
          query.size === 3 &&
          query.get("action") === AUDIT_ACTION.ACCESS &&
          query.get("resourceType") === AUDIT_RESOURCE_TYPE.AGENT_SKILL &&
          query.get("resourceId") === skillId &&
          audit.success &&
          audit.output.items[0].resourceId === skillId
        );
      },
    },
    template: { pattern: /^GET \/v1\/templates\/(?<templateId>[^/]+)$/u },
    title: {
      pattern: /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u,
    },
    "chat-shares": {
      pattern: /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/shares$/u,
    },
    messages: { pattern: /^GET \/v1\/chat\/threads\/([^/]+)\/messages$/u },
    memories: { pattern: /^GET \/v1\/memories$/u },
    "anonymization-blacklist": {
      pattern: /^GET \/v1\/organization-settings\/anonymization-blacklist$/u,
    },
    clause: { pattern: /^GET \/v1\/clauses\/(?<clauseId>[^/]+)$/u },
    "template-clauses": {
      pattern: /^GET \/v1\/templates\/(?<templateId>[^/]+)\/clauses$/u,
    },
    "review-run": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/document-reviews\/runs\/[^/]+$/u,
    },
    "flow-run": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/flows\/runs\/(?<runId>[^/]+)$/u,
    },
    chats: { pattern: /^GET \/v1\/chat\/threads$/u },
  },
} as const satisfies WorkflowArea<typeof tags>;
