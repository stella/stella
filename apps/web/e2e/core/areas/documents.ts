import * as v from "valibot";

import { identifier, type WorkflowArea } from "./area";

const tags = {
  close: "@core-docx-close",
  aiEdit: "@core-docx-ai-edit",
  aiAccept: "@core-docx-ai-accept",
  aiAcceptReplay: "@core-docx-ai-accept-replay",
  aiReview: "@core-docx-ai-review",
  allMarkup: "@core-docx-all-markup",
  simpleMarkup: "@core-docx-simple-markup",
  noMarkup: "@core-docx-no-markup",
  originalMarkup: "@core-docx-original-markup",
  fullscreen: "@core-docx-fullscreen",
  handoff: "@core-docx-handoff",
  switchFile: "@core-docx-switch",
  pageExit: "@core-docx-page-exit",
  resume: "@core-docx-resume",
  checkpoints: "@core-docx-checkpoints",
  lostAutosave: "@core-docx-autosave-replay",
  lostFinish: "@core-docx-finish-replay",
  unchanged: "@core-docx-unchanged",
  restore: "@core-docx-restore",
  upload: "@core-file-drop",
  rename: "@core-file-rename",
} as const;

const published = ["finalize", "versions", "download", "navigation"] as const;
const display = [...published, "versions"] as const;
const acceptedDecision = [
  "send",
  "propose",
  "pending-suggestions",
  "resolve-proposal",
  "finalize",
  "versions",
  "navigation",
  "pending-suggestions",
  "versions",
  "entity",
  "download",
] as const;
const approved = ["send", "entity", "download", "versions"] as const;
const createdUpload = v.pipe(
  v.object({
    finalizedResult: v.object({
      type: v.literal("entity_create"),
      entityId: identifier,
    }),
  }),
  v.transform(({ finalizedResult }) => finalizedResult.entityId),
);

export const documentsArea = {
  tags,
  required: {
    [tags.close]: published,
    [tags.fullscreen]: published,
    [tags.handoff]: published,
    [tags.switchFile]: [...published, "download"],
    // Chromium can finish a keepalive after the page stops observing responses.
    [tags.pageExit]: [
      "checkpoint",
      "entity",
      "versions",
      "download",
      "navigation",
      "versions",
    ],
    [tags.resume]: [
      "checkpoint",
      "versions",
      "navigation",
      "versions",
      ...published,
      "versions",
    ],
    [tags.checkpoints]: [
      "checkpoint",
      "versions",
      "checkpoint",
      "versions",
      ...published,
      "versions",
    ],
    [tags.lostAutosave]: ["checkpoint", "versions", ...published, "versions"],
    [tags.lostFinish]: [...published, "versions"],
    [tags.unchanged]: ["finalize", "versions", "entity", "download"],
    [tags.aiAccept]: acceptedDecision,
    [tags.aiAcceptReplay]: acceptedDecision,
    [tags.aiReview]: [
      "send",
      "propose",
      "pending-suggestions",
      "resolve-proposal",
      "navigation",
      "pending-suggestions",
      "rejected-suggestions",
      "versions",
      "download",
    ],
    [tags.aiEdit]: [
      ...approved,
      ...approved,
      "navigation",
      "entity",
      "versions",
    ],
    [tags.allMarkup]: display,
    [tags.simpleMarkup]: display,
    [tags.noMarkup]: display,
    [tags.originalMarkup]: display,
    [tags.restore]: [
      "restore",
      "navigation",
      "versions",
      "entity",
      "download",
      "download",
      "download",
    ],
    [tags.upload]: ["upload", "tree", "entity", "download", "navigation"],
    [tags.rename]: ["rename-file", "navigation", "entity"],
  },
  writes: {
    propose: {
      pattern:
        /^PUT \/v1\/docx-suggestions\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u,
      domain: "docx-suggestions",
    },
    "resolve-proposal": {
      pattern:
        /^PATCH \/v1\/docx-suggestions\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/suggestion\/[^/]+\/resolve$/u,
      domain: "docx-suggestions",
    },
    checkpoint: {
      pattern:
        /^POST \/v1\/desktop-edit-sessions\/(?<sessionId>[^/]+)\/checkpoint$/u,
      domain: "entities",
    },
    finalize: {
      pattern:
        /^POST \/v1\/desktop-edit-sessions\/(?<sessionId>[^/]+)\/finalize$/u,
      domain: "entities",
    },
    upload: {
      pattern: /^POST \/v1\/uploads\/(?<workspaceId>[^/]+)\/[^/]+\/finalize$/u,
      domain: "uploads",
      creates: { target: "entityId", id: createdUpload },
    },
    restore: {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions\/[^/]+\/restore$/u,
      domain: "entities",
    },
    "delete-file": {
      pattern: /^DELETE \/v1\/entities\/(?<workspaceId>[^/]+)$/u,
      domain: "entities",
      body: v.pipe(
        v.object({ entityIds: v.strictTuple([identifier]) }),
        v.transform(({ entityIds: [entityId] }) => ({ entityId })),
      ),
    },
    "rename-file": {
      pattern: /^PATCH \/v1\/entities\/(?<workspaceId>[^/]+)\/rename$/u,
      domain: "entities",
      body: v.object({ entityId: identifier }),
    },
  },
  asks: {},
  reads: {
    versions: {
      pattern:
        /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions$/u,
    },
    entity: {
      pattern:
        /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u,
    },
    tree: {
      pattern: /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/filesystem-tree$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
