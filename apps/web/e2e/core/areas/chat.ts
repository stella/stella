import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  template: "@core-template-authoring",
  templateAiEdit: "@core-template-ai-edit",
  teamSkill: "@core-team-skill",
  chat: "@core-chat-rename",
  newThread: "@core-chat-new-thread",
  sendAfterStop: "@core-chat-send-after-stop",
  chatAboutDocument: "@core-chat-about-document",
  chatShare: "@core-chat-share",
  chatCreatesDocument: "@core-chat-creates-document",
  templateFill: "@core-template-fill",
  clauseToTemplate: "@core-clause-to-template",
  playbookReview: "@core-playbook-review",
  workflowRun: "@core-workflow-run",
  skillProposal: "@core-skill-proposal",
  tableReview: "@core-table-review",
  aiSettings: "@core-ai-settings",
  memory: "@core-memory",
} as const;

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

export const chatArea = {
  tags,
  required: {
    [tags.template]: savedTemplate,
    [tags.templateAiEdit]: ["send", ...savedTemplate],
    // agent-skills.spec.ts commits description and name via PATCH, then
    // publishes via POST /publish (no third PATCH).
    [tags.teamSkill]: [
      "update-skill",
      "update-skill",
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
    [tags.chatAboutDocument]: ["send", "navigation", "messages"],
    [tags.chatShare]: [
      "send",
      "share-chat",
      "chat-shares",
      "unshare-chat",
      "navigation",
      "chat-shares",
    ],
    [tags.chatCreatesDocument]: [
      "send",
      "create-document",
      "tree",
      "entity",
      "download",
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
    [tags.workflowRun]: [
      "start-flow",
      "approve-flow",
      "flow-run",
      "tree",
      "navigation",
      "flow-run",
    ],
    [tags.skillProposal]: [
      "review-skill-proposal",
      "skill",
      "navigation",
      "send",
      "skill-access",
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
    [tags.aiSettings]: [
      "update-anonymization-blacklist",
      "navigation",
      "anonymization-blacklist",
      "send",
      "navigation",
      "messages",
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
  },
  writes: {
    "update-skill": {
      pattern: /^PATCH \/v1\/skills\/(?<skillId>[^/]+)$/u,
      domain: "skills",
    },
    "review-skill-proposal": {
      pattern:
        /^POST \/v1\/skills\/(?<skillId>[^/]+)\/proposals\/[^/]+\/review$/u,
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
    "save-template": {
      pattern: /^POST \/v1\/templates\/(?<templateId>[^/]+)\/document$/u,
      domain: "templates",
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
      pattern: /^POST \/v1\/clauses\/(?<clauseId>[^/]+)$/u,
      domain: "clauses",
    },
    "sync-template-clauses": {
      pattern:
        /^POST \/v1\/templates\/(?<templateId>[^/]+)\/clauses(?:\/[^/]+)?\/sync$/u,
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
    "start-table-run": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/workflow\/start$/u,
      domain: "matters",
    },
    "update-field": {
      pattern: /^POST \/v1\/fields\/(?<workspaceId>[^/]+)$/u,
      domain: "fields",
    },
    "update-anonymization-blacklist": {
      pattern: /^PATCH \/v1\/organization-settings\/anonymization-blacklist$/u,
      domain: "organization-settings",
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
  },
  reads: {
    skill: {
      pattern: /^GET \/v1\/skills\/(?<skillId>[^/]+)$/u,
      accepts: ({ value, targets }) => {
        const skill = v.safeParse(storedTeamSkill, value);
        return skill.success && skill.output.id === targets.get("skillId");
      },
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
    title: {
      pattern: /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u,
    },
    "chat-shares": {
      pattern: /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/shares$/u,
    },
    messages: { pattern: /^GET \/v1\/chat\/threads\/([^/]+)\/messages$/u },
    "anonymization-blacklist": {
      pattern: /^GET \/v1\/organization-settings\/anonymization-blacklist$/u,
    },
    memories: { pattern: /^GET \/v1\/memories$/u },
  },
  asks: {},
} as const satisfies WorkflowArea<typeof tags>;
