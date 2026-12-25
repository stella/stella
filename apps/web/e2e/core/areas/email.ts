import * as v from "valibot";

import type { WorkflowArea } from "./area";

const tags = {
  emailFiling: "@core-email-filing",
  emailIn: "@core-email-in",
  emailHandling: "@core-email-handling",
  emailUnsubscribe: "@core-email-unsubscribe",
} as const;

// A message read from an uploaded file names it; a delivered one names none.
const message = v.object({ sourceEntityId: v.nullish(v.string(), null) });
const messageList = v.object({ items: v.array(message) });
const openedMessage = v.object({ record: message });
const expectedSource = (targets: ReadonlyMap<string, string>) =>
  targets.get("entityId") ?? null;

export const emailArea = {
  tags,
  covers: {
    [tags.emailFiling]: {
      screens: ["/workspaces/$workspaceId/correspondence/$correspondenceId"],
      queues: ["uploaded-mail-correspondence"],
    },
    [tags.emailUnsubscribe]: { screens: ["/unsubscribe"] },
  },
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
    [tags.emailHandling]: [
      "update-correspondence",
      "correspondence",
      "update-correspondence",
      "navigation",
      "correspondence",
    ],
    [tags.emailUnsubscribe]: [
      "unsubscribe",
      "navigation",
      "notification-preferences",
    ],
  },
  writes: {
    "create-mail-address": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/address$/u,
      domain: "matters",
    },
    "update-correspondence": {
      pattern:
        /^PATCH \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence\/(?<correspondenceId>[^/]+)$/u,
      domain: "matters",
    },
    // The link names the person and the kind of email; no session is involved.
    unsubscribe: {
      pattern: /^POST \/v1\/public\/email-unsubscribe\/[^/]+$/u,
      domain: null,
    },
  },
  asks: {},
  reads: {
    "notification-preferences": {
      pattern: /^GET \/v1\/me\/notification-preferences$/u,
    },
    "correspondence-list": {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/correspondence$/u,
      accepts: ({ value, targets }) => {
        const list = v.safeParse(messageList, value);
        return (
          list.success &&
          list.output.items.some(
            ({ sourceEntityId }) => sourceEntityId === expectedSource(targets),
          )
        );
      },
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
      accepts: ({ value, targets }) => {
        const opened = v.safeParse(openedMessage, value);
        return (
          opened.success &&
          opened.output.record.sourceEntityId === expectedSource(targets)
        );
      },
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
