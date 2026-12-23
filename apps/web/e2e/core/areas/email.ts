import type { WorkflowArea } from "./area";

const tags = { emailFiling: "@core-email-filing" } as const;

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
  },
  writes: {},
  asks: {},
  reads: {
    "correspondence-list": {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence$/u,
    },
    correspondence: {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/(?!address$|drops$)(?<correspondenceId>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
