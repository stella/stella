import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const tags = {
  close: "@core-docx-close",
  aiEdit: "@core-docx-ai-edit",
  aiAccept: "@core-docx-ai-accept",
  aiAcceptReplay: "@core-docx-ai-accept-replay",
  aiAcceptUnsaved: "@core-docx-ai-accept-unsaved",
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
  compareVersion: "@core-docx-compare",
  upload: "@core-file-drop",
  rename: "@core-file-rename",
  organizeFiles: "@core-file-organize",
  scanToText: "@core-scan-to-text",
  filePdfCopy: "@core-file-pdf-copy",
  signPdf: "@core-pdf-sign",
  translateDocument: "@core-document-translate",
  playbookLibrary: "@core-playbook-library",
  playbookCatalogue: "@core-playbook-catalogue",
  newDocument: "@core-document-new",
  markdownSave: "@core-markdown-save",
  editTogether: "@core-docx-together",
  bilingualColumns: "@core-document-bilingual",
  clauseRestore: "@core-clause-restore",
  clauseLibrary: "@core-clause-library",
  templateNew: "@core-template-new",
  templateParts: "@core-template-parts",
  houseTemplates: "@core-house-templates",
  fileNewDocuments: "@core-file-new-documents",
  companyText: "@core-company-text",
  knowledgeStart: "@core-knowledge-start",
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

export const documentsArea = {
  tags,
  covers: {
    [tags.knowledgeStart]: { screens: ["/knowledge"] },
    [tags.companyText]: {
      screens: ["/knowledge/company-formats/$registry/$companyId"],
    },
    [tags.translateDocument]: {
      screens: ["/workspaces/$workspaceId/$viewId/document"],
      queues: ["document-translation-runs"],
    },
    [tags.playbookLibrary]: { screens: ["/knowledge/playbooks"] },
    [tags.playbookCatalogue]: { screens: ["/knowledge/playbooks/catalogue"] },
    [tags.organizeFiles]: { queues: ["entity-deletion-cleanup"] },
    [tags.scanToText]: { queues: ["document-processing"] },
    [tags.filePdfCopy]: { queues: ["file-derivatives"] },
    [tags.fileNewDocuments]: {
      queues: ["document-naming", "document-descriptions"],
    },
    [tags.clauseRestore]: {
      screens: ["/knowledge/clauses", "/knowledge/templates"],
    },
    [tags.houseTemplates]: {
      screens: [
        "/knowledge/templates/catalogue",
        "/knowledge/templates/catalogue/$packId/$templateId",
      ],
    },
  },
  required: {
    [tags.knowledgeStart]: ["create-clause", "navigation", "clause"],
    // The reply to the first save is lost on purpose; the repeated one counts.
    [tags.companyText]: [
      "save-company-text",
      "share-company-text",
      "save-company-text",
      "choose-own-company-text",
      "navigation",
      "company-texts",
      "choose-own-company-text",
      "navigation",
      "company-texts",
    ],
    // The reply to the first start is lost on purpose; the repeated one counts.
    [tags.playbookLibrary]: [
      "start-playbook",
      "playbooks",
      "approve-playbook",
      "change-playbook",
      "restore-playbook",
      "playbook",
      "save-review-as-playbook",
      "playbooks",
      "run-applicable-playbooks",
      "columns",
      "table-rows",
      "navigation",
      "playbook",
      "table-rows",
    ],
    // The reply to the first start is lost on purpose; the repeated one counts.
    [tags.playbookCatalogue]: [
      "start-playbook",
      "playbooks",
      "playbook",
      "navigation",
      "playbook",
      "navigation",
      "playbooks",
    ],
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
    [tags.aiAcceptUnsaved]: [
      "send",
      "propose",
      "pending-suggestions",
      "resolve-proposal",
      "navigation",
      "pending-suggestions",
      "versions",
      "entity",
      "download",
    ],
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
    // The first replies to the upload and to the kept comparison are lost on
    // purpose; the repeated ones count.
    [tags.compareVersion]: [
      "upload-version",
      "versions",
      "label-version",
      "save-comparison",
      "versions",
      "navigation",
      "versions",
      "download",
      "download",
    ],
    [tags.upload]: ["upload", "tree", "entity", "download", "navigation"],
    [tags.rename]: ["rename-file", "navigation", "entity"],
    // The first copy reply is lost on purpose; the repeated one counts.
    [tags.organizeFiles]: [
      "upload-folder",
      "store-folder",
      "tree",
      "move-file",
      "tree",
      "copy-file",
      "delete-file",
      "tree",
      "download",
      "group-files",
      "tree",
      "navigation",
      "tree",
      "download",
    ],
    // The reply to the first suggestions is lost on purpose; the repeated one
    // counts.
    [tags.fileNewDocuments]: [
      "update-org-settings",
      "org-settings",
      "navigation",
      "update-matter",
      "matter",
      "upload",
      "tree",
      "suggest-placements",
      "tree",
      "navigation",
      "tree",
    ],
    [tags.filePdfCopy]: [
      "upload",
      "navigation",
      "tree",
      "entity",
      "navigation",
      "entity",
      "download",
    ],
    [tags.scanToText]: [
      "read-scan",
      "navigation",
      "read-scan",
      "search",
      "navigation",
      "versions",
      "download",
    ],
    // The signature itself comes from the computer, not from the page.
    [tags.signPdf]: [
      "mark-document",
      "marks",
      "upload-version",
      "start-signing",
      "versions",
      "navigation",
      "versions",
      "marks",
      "download",
    ],
    [tags.editTogether]: [
      "publish-together",
      "versions",
      "navigation",
      "versions",
      "download",
      "download",
    ],
    // The reply to the first start is lost on purpose; the repeated one counts.
    [tags.bilingualColumns]: [
      "translate",
      "translation",
      "navigation",
      "tree",
      "versions",
      "download",
      "download",
    ],
    [tags.translateDocument]: [
      "translate",
      "translation",
      "navigation",
      "tree",
      "versions",
      "download",
      "download",
    ],
    [tags.newDocument]: [
      "create-blank-document",
      "navigation",
      "tree",
      "entity",
      "versions",
      "download",
    ],
    [tags.markdownSave]: [
      "save-text",
      "navigation",
      "versions",
      "download",
      "download",
    ],
    // The first restore request is cut on purpose; the repeated one counts.
    [tags.clauseRestore]: [
      "restore-clause",
      "clause",
      "navigation",
      "sync-outdated-clauses",
      "navigation",
      "template-clauses",
      "download",
    ],
    [tags.clauseLibrary]: [
      "create-clause-category",
      "create-clause",
      "clause",
      "create-clause-variant",
      "clause",
      "navigation",
      "delete-clause-category",
      "navigation",
      "clause-categories",
      "clause",
    ],
    [tags.templateNew]: [
      "create-blank-template",
      "save-template",
      "template",
      "download",
      "create-template-category",
      "update-template",
      "navigation",
      "template-categories",
      "templates",
      "download",
    ],
    // The reply to the first change of the clause slot is lost on purpose.
    [tags.templateParts]: [
      "suggest-template-field",
      "create-template-recipe",
      "save-template",
      "rename-clause-slot",
      "navigation",
      "template",
      "template-clauses",
      "summarize-template-version",
      "download",
      "navigation",
      "template-recipes",
    ],
    // The reply to the first copy from the catalogue is lost on purpose.
    [tags.houseTemplates]: [
      "create-edited-style-set",
      "change-style-set",
      "navigation",
      "style-set-settings",
      "create-styled-template",
      "template",
      "download",
      "install-pack-template",
      "navigation",
      "templates",
    ],
  },
  writes: {
    "save-company-text": {
      pattern: /^POST \/v1\/templates\/lookup-formats$/u,
      domain: "templates",
    },
    "share-company-text": {
      pattern: /^POST \/v1\/templates\/lookup-formats\/default$/u,
      domain: "templates",
    },
    "choose-own-company-text": {
      pattern: /^POST \/v1\/templates\/lookup-formats\/my-default$/u,
      domain: "templates",
    },
    "create-edited-style-set": {
      pattern: /^PUT \/v1\/style-sets\/editor$/u,
      domain: "style-sets",
      creates: {
        target: "styleSetId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/style-sets/editor", "put">,
        ),
      },
    },
    "change-style-set": {
      pattern: /^POST \/v1\/style-sets\/(?<styleSetId>[^/]+)\/editor$/u,
      domain: "style-sets",
    },
    "create-styled-template": {
      pattern: /^PUT \/v1\/templates\/style-set$/u,
      domain: "templates",
      creates: {
        target: "templateId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/templates/style-set", "put">,
        ),
      },
    },
    "install-pack-template": {
      pattern: /^POST \/v1\/template-packs\/[^/]+\/install$/u,
      domain: "template-packs",
    },
    "suggest-template-field": {
      pattern: /^POST \/v1\/templates\/suggest-fields$/u,
      domain: "templates",
    },
    "create-template-recipe": {
      pattern: /^PUT \/v1\/template-recipes$/u,
      domain: "template-recipes",
      creates: {
        target: "templateRecipeId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/template-recipes", "put">,
        ),
      },
    },
    "rename-clause-slot": {
      pattern: /^PATCH \/v1\/templates\/(?<templateId>[^/]+)\/clauses\/[^/]+$/u,
      domain: "templates",
    },
    "summarize-template-version": {
      pattern:
        /^POST \/v1\/templates\/(?<templateId>[^/]+)\/versions\/[^/]+\/summarize$/u,
      domain: "templates",
    },
    "restore-clause": {
      pattern:
        /^POST \/v1\/clauses\/(?<clauseId>[^/]+)\/versions\/[^/]+\/restore$/u,
      domain: "clauses",
    },
    "sync-outdated-clauses": {
      pattern: /^POST \/v1\/templates\/(?<templateId>[^/]+)\/clauses\/sync$/u,
      domain: "templates",
    },
    "create-clause": {
      pattern: /^PUT \/v1\/clauses$/u,
      domain: "clauses",
      creates: {
        target: "clauseId",
        id: responseId("id" satisfies keyof ApiOk<"v1/clauses", "put">),
      },
    },
    "create-clause-category": {
      pattern: /^PUT \/v1\/clause-categories$/u,
      domain: "clauses",
      creates: {
        target: "clauseCategoryId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/clause-categories", "put">,
        ),
      },
    },
    "delete-clause-category": {
      pattern: /^DELETE \/v1\/clause-categories\/(?<clauseCategoryId>[^/]+)$/u,
      domain: "clauses",
    },
    "create-clause-variant": {
      pattern: /^PUT \/v1\/clauses\/(?<clauseId>[^/]+)\/variants$/u,
      domain: "clauses",
    },
    "create-blank-template": {
      pattern: /^PUT \/v1\/templates\/blank$/u,
      domain: "templates",
      creates: {
        target: "templateId",
        id: responseId("id" satisfies keyof ApiOk<"v1/templates/blank", "put">),
      },
    },
    "create-template-category": {
      pattern: /^PUT \/v1\/template-categories$/u,
      domain: "templates",
      creates: {
        target: "templateCategoryId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/template-categories", "put">,
        ),
      },
    },
    "update-template": {
      pattern: /^POST \/v1\/templates\/(?<templateId>[0-9a-f-]{36})$/u,
      domain: "templates",
    },
    "start-playbook": {
      pattern: /^POST \/v1\/playbooks\/from-starter$/u,
      domain: "playbooks",
      creates: {
        target: "playbookId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/playbooks/from-starter", "post">,
        ),
      },
    },
    "approve-playbook": {
      pattern: /^POST \/v1\/playbooks\/(?<playbookId>[^/]+)\/approve$/u,
      domain: "playbooks",
    },
    "change-playbook": {
      pattern: /^PUT \/v1\/playbooks\/(?<playbookId>[^/]+)$/u,
      domain: "playbooks",
    },
    "restore-playbook": {
      pattern:
        /^POST \/v1\/playbooks\/(?<playbookId>[^/]+)\/versions\/[^/]+\/restore$/u,
      domain: "playbooks",
    },
    "save-review-as-playbook": {
      pattern: /^POST \/v1\/playbooks\/from-run$/u,
      domain: "playbooks",
    },
    "run-applicable-playbooks": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/playbooks\/auto-run$/u,
      domain: "playbooks",
    },
    // The form body names the document; the reply names the stored version.
    "save-text": {
      pattern: /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/upload-version$/u,
      domain: "entities",
      creates: {
        target: "versionId",
        id: responseId(
          "versionId" satisfies keyof ApiOk<
            "v1/entities/:workspaceId/upload-version",
            "post"
          >,
        ),
      },
    },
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
    "upload-folder": {
      pattern:
        /^POST \/v1\/uploads\/(?<workspaceId>[^/]+)\/entity-create\/tree$/u,
      domain: "uploads",
    },
    // `evidence.ts` reads what was stored: a document, a version, which counts
    // as `upload-version`, or a folder's last file, which counts as
    // `store-folder`.
    upload: {
      pattern:
        /^POST \/v1\/uploads\/(?<workspaceId>[^/]+)\/([^/]+)\/finalize$/u,
      domain: "uploads",
    },
    restore: {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions\/[^/]+\/restore$/u,
      domain: "entities",
    },
    "label-version": {
      pattern:
        /^PATCH \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions\/[^/]+\/label$/u,
      domain: "entities",
    },
    "mark-document": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/field\/[^/]+\/annotations$/u,
      domain: "entities",
    },
    "publish-together": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/folio-collab-rooms\/publish-version$/u,
      domain: "entities",
    },
    translate: {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/document-translations\/runs$/u,
      domain: "document-translations",
      body: v.object({ entityId: identifier }),
      creates: { target: "translationRunId", id: responseId("runId") },
    },
    "start-signing": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/pdf-signing-handoffs$/u,
      domain: "entities",
      body: v.object({ entityId: identifier }),
    },
    "read-scan": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/ocr$/u,
      domain: "entities",
    },
    // A preview goes to the same address and keeps nothing.
    "save-comparison": {
      pattern:
        /^POST \/v1\/documents\/(?<workspaceId>[^/]+)\/document\/(?<entityId>[^/]+)\/compare$/u,
      domain: "documents",
      body: v.pipe(
        v.object({ output: v.object({ type: v.literal("version") }) }),
        v.transform(() => ({})),
      ),
    },
    "suggest-placements": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/organize-suggestions$/u,
      domain: "entities",
    },
    "move-file": {
      pattern: /^PATCH \/v1\/entities\/(?<workspaceId>[^/]+)\/move$/u,
      domain: "entities",
      body: v.object({ entityId: identifier }),
    },
    "copy-file": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/copy-to-workspace$/u,
      domain: "entities",
      body: v.object({ entityId: identifier }),
    },
    "group-files": {
      pattern:
        /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/folder-from-selection$/u,
      domain: "entities",
    },
    // Counts a deletion of exactly one file: a request that names several
    // proves nothing about the one the journey follows.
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
    "company-texts": { pattern: /^GET \/v1\/templates\/lookup-formats$/u },
    playbooks: { pattern: /^GET \/v1\/playbooks$/u },
    playbook: { pattern: /^GET \/v1\/playbooks\/(?<playbookId>[^/]+)$/u },
    "clause-categories": { pattern: /^GET \/v1\/clause-categories$/u },
    templates: { pattern: /^GET \/v1\/templates$/u },
    "template-recipes": { pattern: /^GET \/v1\/template-recipes$/u },
    "style-set-settings": {
      pattern: /^GET \/v1\/style-sets\/(?<styleSetId>[^/]+)\/editor$/u,
    },
    "template-categories": { pattern: /^GET \/v1\/template-categories$/u },
    translation: {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/document-translations\/runs\/(?<translationRunId>[^/]+)$/u,
    },
    versions: {
      pattern:
        /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions$/u,
    },
    entity: {
      pattern:
        /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u,
    },
    marks: {
      pattern:
        /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/field\/[^/]+\/annotations$/u,
    },
    tree: {
      pattern: /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/filesystem-tree$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
