import type { WorkflowArea } from "./area";

const tags = {
  emailFiling: "@core-email-filing",
  emailIn: "@core-email-in",
} as const;

export const emailArea = {
  tags,
  required: {
    [tags.emailFiling]: [
      "upload",
      "navigation",
      "correspondence-list",
      "correspondence",
      "entity",
      "download",
      "navigation",
    ],
    [tags.emailIn]: [
      "create-mail-address",
      "mail-address",
      "navigation",
      "correspondence-list",
      "correspondence",
      "entity",
      "download",
      "rejected-mail",
    ],
  },
  writes: {
    "create-mail-address": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/address$/u,
      domain: "matters",
    },
  },
  asks: {},
  reads: {
    "correspondence-list": {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence$/u,
    },
    "mail-address": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/address$/u,
    },
    "rejected-mail": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/drops$/u,
    },
    correspondence: {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/(?!address$|drops$)(?<correspondenceId>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
