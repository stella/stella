import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import type { WorkflowArea } from "./area";

const tags = {
  template: "@core-template-authoring",
  templateAiEdit: "@core-template-ai-edit",
  teamSkill: "@core-team-skill",
  chat: "@core-chat-rename",
  newThread: "@core-chat-new-thread",
  sendAfterStop: "@core-chat-send-after-stop",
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
  },
  writes: {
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
    "save-template": {
      pattern: /^POST \/v1\/templates\/(?<templateId>[^/]+)\/document$/u,
      domain: "templates",
    },
  },
  asks: {},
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
    title: {
      pattern: /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u,
    },
    messages: { pattern: /^GET \/v1\/chat\/threads\/([^/]+)\/messages$/u },
  },
} as const satisfies WorkflowArea<typeof tags>;
