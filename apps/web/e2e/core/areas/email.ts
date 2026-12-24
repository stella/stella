import * as v from "valibot";

import type { WorkflowArea } from "./area";

const tags = { emailFiling: "@core-email-filing" } as const;

// Only a message read from an uploaded file names one.
const message = v.object({ sourceEntityId: v.nullish(v.string(), null) });
const messageList = v.object({ items: v.array(message) });
const openedMessage = v.object({ record: message });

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
      accepts: ({ value, targets }) => {
        const list = v.safeParse(messageList, value);
        return (
          list.success &&
          list.output.items.some(
            ({ sourceEntityId }) => sourceEntityId === targets.get("entityId"),
          )
        );
      },
    },
    correspondence: {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/(?!address$|drops$)(?<correspondenceId>[^/]+)$/u,
      accepts: ({ value, targets }) => {
        const opened = v.safeParse(openedMessage, value);
        return (
          opened.success &&
          opened.output.record.sourceEntityId === targets.get("entityId")
        );
      },
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
