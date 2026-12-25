import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const tags = {
  visibility: "@core-matter-visibility",
  taskName: "@core-task-name-on-close",
  overviewTask: "@core-overview-create",
  listItem: "@core-list-item",
  searchTask: "@core-search-task",
  matterLifecycle: "@core-matter-lifecycle",
  taskInbox: "@core-task-inbox",
  deadline: "@core-deadline",
  matterReport: "@core-matter-report",
  firmSetup: "@core-firm-setup",
  stylesApplied: "@core-styles-applied",
  matterParties: "@core-matter-parties",
  factList: "@core-fact-list",
  listBuild: "@core-list-build",
  listVerify: "@core-list-verify",
  listDates: "@core-list-dates",
  columnReview: "@core-column-review",
  workHandover: "@core-work-handover",
  inboxSignals: "@core-inbox-signals",
  boardPreset: "@core-board-preset",
  inboxViews: "@core-inbox-views",
  hiddenNames: "@core-hidden-names",
  workflowLibrary: "@core-workflow-library",
  reportCopy: "@core-report-copy",
} as const;

const task = ["update-task", "task", "navigation"] as const;

const onlyTask = v.object({
  nextCursor: v.null(),
  items: v.strictTuple([v.object({ id: v.string() })]),
});

const showsOnlyTask = (value: unknown, taskId: string | undefined) => {
  const page = v.safeParse(onlyTask, value);
  return page.success && page.output.items[0].id === taskId;
};

const listedFacts = v.object({ items: v.array(v.object({ id: v.string() })) });

const showsFact = (value: unknown, factId: string) => {
  const page = v.safeParse(listedFacts, value);
  return page.success && page.output.items.some(({ id }) => id === factId);
};

const listedMatters = v.object({
  workspaces: v.array(v.object({ id: v.string() })),
});

export const mattersArea = {
  tags,
  required: {
    [tags.reportCopy]: [
      "copy-report-template",
      "navigation",
      "export-report",
      "navigation",
      "report-export",
    ],
    // The reply to the first save is lost on purpose; the repeated one counts.
    [tags.workflowLibrary]: [
      "create-workflow",
      "change-workflow",
      "navigation",
      "workflow",
      "delete-workflow",
      "navigation",
      "workflows",
    ],
    // The reply to the first term is lost on purpose; the repeated one counts.
    [tags.hiddenNames]: [
      "hide-name",
      "keep-name-readable",
      "hidden-names",
      "readable-names",
      "navigation",
      "take-back-exception",
      "take-back-name",
      "navigation",
      "hidden-names",
      "readable-names",
    ],
    // The reply to the first view is lost on purpose; the repeated one counts.
    [tags.inboxViews]: [
      "add-inbox-view",
      "name-inbox-view",
      "order-inbox-views",
      "navigation",
      "inbox-views",
    ],
    // The reply to the first save is lost on purpose; the repeated one counts.
    [tags.boardPreset]: [
      "place-card",
      "navigation",
      "table-rows",
      "save-view-preset",
      "create-view",
      "navigation",
      "columns",
      "views",
      "view-presets",
    ],
    [tags.visibility]: [
      "update-matter",
      "matter",
      "update-matter",
      "matter",
      "update-matter",
      "matter",
      "navigation",
    ],
    [tags.taskName]: task,
    [tags.searchTask]: ["create-task", ...task, "tasks"],
    [tags.overviewTask]: ["create-task", "navigation", "tasks"],
    [tags.listItem]: [
      "create-list",
      "create-task",
      "navigation",
      "lists",
      "list-items",
    ],
    [tags.matterLifecycle]: [
      "create-matter",
      "matter",
      "update-matter",
      "matter",
      "archive-matter",
      "matter",
      "unarchive-matter",
      "navigation",
      "matter",
      "delete-matter",
      "matter-list",
      "matters",
      "search",
    ],
    [tags.taskInbox]: [
      "assign-task",
      "task",
      "notifications",
      "update-task",
      "navigation",
      "task",
    ],
    [tags.deadline]: [
      "assign-task",
      "task",
      "calendar-tasks",
      "navigation",
      "deadlines",
    ],
    [tags.matterReport]: [
      "create-view",
      "views",
      "export-report",
      "report-export",
      "download",
      "navigation",
      "report-export",
    ],
    [tags.firmSetup]: [
      "update-org-settings",
      "org-settings",
      "apply-vat-preset",
      "vat-rates",
      "create-seller-profile",
      "seller-profiles",
      "create-document-type",
      "navigation",
      "document-types",
      "matter",
      "invoice",
    ],
    [tags.stylesApplied]: [
      "create-style-set",
      "style-sets",
      "upload-letterhead",
      "document-designs",
      "create-styled-document",
      "navigation",
      "entity",
      "download",
    ],
    // The reply to the handover itself is lost on purpose; the changed
    // deadline counts.
    [tags.workHandover]: [
      "update-work",
      "task",
      "acknowledge-work",
      "navigation",
      "task",
    ],
    // The replies to the first start and the first acceptance are lost on
    // purpose; the later ones count.
    [tags.factList]: [
      "start-fact-extraction",
      "navigation",
      "fact-proposals",
      "accept-fact",
      "decline-fact",
      "navigation",
      "list-items",
      "update-fact-details",
      "navigation",
      "list-items",
    ],
    // The replies to the first category and the first source are lost on
    // purpose; the repeated ones count.
    [tags.listBuild]: [
      "create-list",
      "add-list-section",
      "add-list-column",
      "create-task",
      "add-item-source",
      "accept-item-source",
      "review-item",
      "navigation",
      "list",
      "list-items",
      "item-sources",
    ],
    // The reply to the first corrected day is lost on purpose; the second
    // one counts.
    [tags.listDates]: ["date-list-item", "navigation", "list-items"],
    // The replies to the first sample and the first repeated check are lost on
    // purpose; the later ones count.
    [tags.listVerify]: [
      "load-sample-case",
      "lists",
      "set-source-kind",
      "start-verification",
      "navigation",
      "verification",
      "create-claim-review",
      "recheck-claim",
      "claim-history",
      "comment-claim",
      "accept-routine-claims",
      "verification",
      "update-fact-details",
      "recheck-claims",
      "navigation",
      "verification",
      "claim-history",
      "claim-comments",
      "source-kinds",
    ],
    // The reply to the first new columns is lost on purpose; the repeated one
    // counts. The column is marked as reviewed and then the mark is undone.
    [tags.columnReview]: [
      "suggest-column-prompt",
      "add-columns",
      "navigation",
      "columns",
      "table-rows",
      "translate-answers",
      "flag-answer",
      "flag-column",
      "table-rows",
      "flag-column",
      "table-rows",
      "change-column",
      "navigation",
      "columns",
      "table-rows",
    ],
    // The reply to the accepted deadline is lost on purpose; the request that
    // is put off, assigned and accepted counts.
    [tags.inboxSignals]: [
      "snooze-signal",
      "navigation",
      "signal",
      "assign-signal",
      "accept-signal",
      "dismiss-signal",
      "navigation",
      "signal",
    ],
    // The reply to the first request is lost on purpose; the repeated one
    // counts.
    [tags.matterParties]: [
      "add-party",
      "parties",
      "navigation",
      "parties",
      "remove-party",
      "parties",
      "navigation",
      "parties",
    ],
  },
  covers: {
    [tags.reportCopy]: {
      screens: ["/workspaces/$workspaceId/reports/$exportId"],
    },
    [tags.workflowLibrary]: { screens: ["/knowledge/workflows"] },
    [tags.taskName]: {
      screens: ["/workspaces/$workspaceId", "/workspaces/$workspaceId/$viewId"],
    },
    [tags.matterLifecycle]: { screens: ["/workspaces"] },
    [tags.taskInbox]: { screens: ["/inbox"] },
    [tags.matterReport]: { queues: ["report-exports"] },
    [tags.firmSetup]: { screens: ["/settings/organization/billing"] },
    [tags.factList]: { queues: ["legal-list-generation-runs"] },
    [tags.listBuild]: { screens: ["/workspaces/$workspaceId/lists"] },
    [tags.listVerify]: { queues: ["legal-list-verification-runs"] },
    [tags.stylesApplied]: { screens: ["/knowledge/styles"] },
    [tags.inboxSignals]: { queues: ["document-deadline-scouts"] },
  },
  writes: {
    "copy-report-template": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/reports\/templates\/clone-builtin$/u,
      domain: "reports",
    },
    "create-workflow": {
      pattern: /^POST \/v1\/flows$/u,
      domain: "flows",
      creates: {
        target: "flowId",
        id: responseId("id" satisfies keyof ApiOk<"v1/flows", "post">),
      },
    },
    "change-workflow": {
      pattern: /^PUT \/v1\/flows\/(?<flowId>[^/]+)$/u,
      domain: "flows",
    },
    "delete-workflow": {
      pattern: /^DELETE \/v1\/flows\/(?<flowId>[^/]+)$/u,
      domain: "flows",
    },
    "hide-name": {
      pattern:
        /^PUT \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-terms$/u,
      domain: "matters",
    },
    "take-back-name": {
      pattern:
        /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-terms\/[^/]+$/u,
      domain: "matters",
    },
    "keep-name-readable": {
      pattern:
        /^PUT \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-allowlist$/u,
      domain: "matters",
    },
    "take-back-exception": {
      pattern:
        /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-allowlist\/[^/]+$/u,
      domain: "matters",
    },
    "add-inbox-view": {
      pattern: /^PUT \/v1\/entity-views$/u,
      domain: "entity-views",
      creates: {
        target: "inboxViewId",
        id: responseId("id" satisfies keyof ApiOk<"v1/entity-views", "put">),
      },
    },
    "name-inbox-view": {
      pattern: /^PATCH \/v1\/entity-views\/(?<inboxViewId>[^/]+)$/u,
      domain: "entity-views",
    },
    "order-inbox-views": {
      pattern: /^POST \/v1\/entity-views\/reorder$/u,
      domain: "entity-views",
    },
    // The board's matter; the preset then opens in another one, which the
    // view made there names for the reads that follow.
    "place-card": {
      pattern: /^PATCH \/v1\/fields\/[^/]+\/kanban-placement$/u,
      domain: "fields",
    },
    "save-view-preset": {
      pattern: /^PUT \/v1\/view-templates\/[^/]+$/u,
      domain: "view-templates",
    },
    "snooze-signal": {
      pattern: /^POST \/v1\/signals\/(?<signalId>[^/]+)\/snoozes$/u,
      domain: "signals",
    },
    "assign-signal": {
      pattern: /^POST \/v1\/signals\/(?<signalId>[^/]+)\/assignments$/u,
      domain: "signals",
    },
    "accept-signal": {
      pattern: /^POST \/v1\/signals\/(?<signalId>[^/]+)\/acceptances$/u,
      domain: "signals",
    },
    // Another suggestion than the one the writes above are about.
    "dismiss-signal": {
      pattern: /^POST \/v1\/signals\/[^/]+\/dismissals$/u,
      domain: "signals",
    },
    "update-work": {
      pattern:
        /^PATCH \/v1\/work-obligations\/(?<workspaceId>[^/]+)\/(?<taskId>[^/]+)$/u,
      domain: "work-obligations",
    },
    "acknowledge-work": {
      pattern:
        /^POST \/v1\/work-obligations\/(?<workspaceId>[^/]+)\/(?<taskId>[^/]+)\/acknowledge$/u,
      domain: "work-obligations",
    },
    "start-fact-extraction": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/fact-extractions$/u,
      domain: "lists",
      creates: {
        target: "runId",
        id: responseId(
          "runId" satisfies keyof ApiOk<
            "v1/lists/:workspaceId/fact-extractions",
            "post"
          >,
        ),
      },
    },
    "accept-fact": {
      pattern:
        /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/generation-candidates\/accept$/u,
      domain: "lists",
      creates: {
        target: "factId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<
            "v1/lists/:workspaceId/generation-candidates/accept",
            "post"
          >,
        ),
      },
    },
    "decline-fact": {
      pattern:
        /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/generation-candidates\/reject$/u,
      domain: "lists",
    },
    "date-list-item": {
      pattern: /^PATCH \/v1\/lists\/(?<workspaceId>[^/]+)\/items$/u,
      domain: "lists",
      body: v.pipe(
        v.object({ listId: identifier, itemEntityId: identifier }),
        v.transform(({ listId, itemEntityId }) => ({
          listId,
          factId: itemEntityId,
        })),
      ),
    },
    "update-fact-details": {
      pattern: /^PUT \/v1\/lists\/(?<workspaceId>[^/]+)\/item-fact-details$/u,
      domain: "lists",
    },
    "add-list-section": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/sections$/u,
      domain: "lists",
    },
    "add-list-column": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/columns$/u,
      domain: "lists",
    },
    "add-item-source": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/item-sources$/u,
      domain: "lists",
      body: v.object({ listId: identifier }),
    },
    "accept-item-source": {
      pattern: /^PATCH \/v1\/lists\/(?<workspaceId>[^/]+)\/item-sources$/u,
      domain: "lists",
      body: v.object({ listId: identifier }),
    },
    "review-item": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/item-reviews$/u,
      domain: "lists",
      body: v.object({ listId: identifier }),
    },
    "load-sample-case": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/sample-case$/u,
      domain: "lists",
      creates: {
        target: "listId",
        id: responseId(
          "listId" satisfies keyof ApiOk<
            "v1/lists/:workspaceId/sample-case",
            "post"
          >,
        ),
      },
    },
    "set-source-kind": {
      pattern: /^PATCH \/v1\/lists\/(?<workspaceId>[^/]+)\/source-documents$/u,
      domain: "lists",
      body: v.object({ listId: identifier }),
    },
    "recheck-claim": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-rechecks$/u,
      domain: "lists",
    },
    "recheck-claims": {
      pattern:
        /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-rechecks\/bulk$/u,
      domain: "lists",
    },
    "accept-routine-claims": {
      pattern:
        /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-reviews\/bulk$/u,
      domain: "lists",
    },
    "comment-claim": {
      pattern: /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-comments$/u,
      domain: "lists",
    },
    "suggest-column-prompt": {
      pattern:
        /^POST \/v1\/properties\/(?<workspaceId>[^/]+)\/suggest-prompt$/u,
      domain: "properties",
    },
    "add-columns": {
      pattern: /^PUT \/v1\/properties\/(?<workspaceId>[^/]+)\/batch$/u,
      domain: "properties",
    },
    "change-column": {
      pattern:
        /^POST \/v1\/properties\/(?<workspaceId>[^/]+)\/property\/[^/]+$/u,
      domain: "properties",
    },
    "translate-answers": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/cells\/translate$/u,
      domain: "matters",
    },
    "flag-answer": {
      pattern: /^PATCH \/v1\/fields\/(?<workspaceId>[^/]+)\/metadata$/u,
      domain: "fields",
    },
    "flag-column": {
      pattern: /^PATCH \/v1\/fields\/(?<workspaceId>[^/]+)\/metadata-batch$/u,
      domain: "fields",
    },
    "add-party": {
      pattern: /^PUT \/v1\/workspaces\/(?<workspaceId>[^/]+)\/contacts$/u,
      domain: "matters",
      creates: {
        target: "partyId",
        id: responseId(
          "id" satisfies keyof ApiOk<
            "v1/workspaces/:workspaceId/contacts",
            "put"
          >,
        ),
      },
    },
    "remove-party": {
      pattern:
        /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)\/contacts\/(?<partyId>[^/]+)$/u,
      domain: "matters",
    },
    "update-matter": {
      pattern: /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u,
      domain: "matters",
    },
    "create-matter": {
      pattern: /^PUT \/v1\/workspaces$/u,
      domain: "matters",
      creates: {
        target: "workspaceId",
        id: responseId("id" satisfies keyof ApiOk<"v1/workspaces", "put">),
      },
    },
    "archive-matter": {
      pattern: /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/archive$/u,
      domain: "matters",
    },
    "unarchive-matter": {
      pattern: /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/unarchive$/u,
      domain: "matters",
    },
    "delete-matter": {
      pattern: /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u,
      domain: "matters",
    },
    "create-list": {
      pattern: /^PUT \/v1\/lists\/(?<workspaceId>[^/]+)$/u,
      domain: "lists",
      creates: {
        target: "listId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/lists/:workspaceId", "put">,
        ),
      },
    },
    "create-task": {
      pattern: /^PUT \/v1\/tasks\/(?<workspaceId>[^/]+)$/u,
      domain: "tasks",
      body: v.object({ listId: v.optional(identifier) }),
      creates: {
        target: "taskId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<"v1/tasks/:workspaceId", "put">,
        ),
      },
    },
    "update-task": {
      pattern: /^PATCH \/v1\/tasks\/(?<workspaceId>[^/]+)$/u,
      domain: "tasks",
      body: v.object({ taskId: identifier }),
    },
    "assign-task": {
      pattern: /^POST \/v1\/tasks\/(?<workspaceId>[^/]+)\/assignees$/u,
      domain: "tasks",
      body: v.object({ taskId: identifier }),
    },
    "create-view": {
      pattern: /^PUT \/v1\/views\/(?<workspaceId>[^/]+)$/u,
      domain: "views",
      creates: {
        target: "viewId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/views/:workspaceId", "put">,
        ),
      },
    },
    "export-report": {
      pattern:
        /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/reports\/export$/u,
      domain: "reports",
      creates: {
        target: "exportId",
        id: responseId(
          "exportId" satisfies keyof ApiOk<
            "v1/workspaces/:workspaceId/reports/export",
            "post"
          >,
        ),
      },
    },
    "update-org-settings": {
      pattern: /^POST \/v1\/organization-settings$/u,
      domain: "organization-settings",
    },
    "apply-vat-preset": {
      pattern: /^POST \/v1\/vat-rates\/apply-preset$/u,
      domain: "vat-rates",
    },
    "create-seller-profile": {
      pattern: /^POST \/v1\/seller-profiles$/u,
      domain: "seller-profiles",
    },
    "create-document-type": {
      pattern: /^POST \/v1\/document-types$/u,
      domain: "document-types",
    },
    "create-style-set": {
      pattern: /^PUT \/v1\/style-sets$/u,
      domain: "style-sets",
    },
    "upload-letterhead": {
      pattern:
        /^POST \/v1\/organization-settings\/document-designs\/letterheads$/u,
      domain: "organization-settings",
    },
    "create-styled-document": {
      pattern:
        /^PUT \/v1\/entities\/(?<workspaceId>[^/]+)\/blank-document-from-style-set$/u,
      domain: "entities",
      creates: {
        target: "entityId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<
            "v1/entities/:workspaceId/blank-document-from-style-set",
            "put"
          >,
        ),
      },
    },
  },
  asks: {},
  reads: {
    workflows: { pattern: /^GET \/v1\/flows$/u },
    workflow: { pattern: /^GET \/v1\/flows\/(?<flowId>[^/]+)$/u },
    "hidden-names": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-terms$/u,
    },
    "readable-names": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/anonymization-allowlist$/u,
    },
    "inbox-views": { pattern: /^GET \/v1\/entity-views$/u },
    // Presets belong to the person; the matter only opens the list.
    "view-presets": { pattern: /^GET \/v1\/view-templates\/[^/]+$/u },
    signal: { pattern: /^GET \/v1\/signals\/(?<signalId>[^/]+)$/u },
    columns: { pattern: /^GET \/v1\/properties\/(?<workspaceId>[^/]+)$/u },
    "table-rows": {
      pattern: /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/query$/u,
    },
    parties: {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/contacts$/u,
    },
    matter: { pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u },
    task: {
      pattern: /^GET \/v1\/tasks\/(?<workspaceId>[^/]+)\/(?<taskId>[^/]+)$/u,
    },
    // A filtered agenda can hide a duplicate task. Require the whole matter,
    // including completed tasks and other assignees.
    tasks: {
      pattern: /^GET \/v1\/tasks$/u,
      accepts: ({ value, query, targets }) =>
        showsOnlyTask(value, targets.get("taskId")) &&
        query.size === 3 &&
        query.get("matterId") === targets.get("workspaceId") &&
        query.get("assignee") === "any" &&
        query.get("openOnly") === "false",
    },
    lists: { pattern: /^GET \/v1\/lists\/(?<workspaceId>[^/]+)$/u },
    "claim-history": {
      pattern: /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-reviews$/u,
    },
    "claim-comments": {
      pattern: /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/claim-comments$/u,
    },
    "source-kinds": {
      pattern:
        /^POST \/v1\/lists\/(?<workspaceId>[^/]+)\/source-documents\/kinds$/u,
    },
    // After the kinds above, whose addresses have the same shape.
    list: {
      pattern: /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/(?<listId>[^/]+)$/u,
    },
    "item-sources": {
      pattern:
        /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/(?<listId>[^/]+)\/items\/(?<taskId>[^/]+)\/sources$/u,
    },
    "list-items": {
      pattern:
        /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/(?<listId>[^/]+)\/items$/u,
      accepts: ({ value, targets }) => {
        const factId = targets.get("factId");
        return factId === undefined
          ? showsOnlyTask(value, targets.get("taskId")) && targets.has("listId")
          : showsFact(value, factId);
      },
    },
    "fact-proposals": {
      pattern:
        /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/[^/]+\/generations\/(?<runId>[^/]+)\/candidates$/u,
    },
    // Counts only when the matter the journey deleted is no longer listed.
    matters: {
      pattern: /^GET \/v1\/workspaces$/u,
      accepts: ({ value, targets }) => {
        const list = v.safeParse(listedMatters, value);
        const deleted = targets.get("workspaceId");
        return (
          list.success &&
          deleted !== undefined &&
          !list.output.workspaces.some(({ id }) => id === deleted)
        );
      },
    },
    search: { pattern: /^POST \/v1\/search$/u },
    notifications: { pattern: /^GET \/v1\/notifications$/u },
    "calendar-tasks": {
      pattern: /^POST \/v1\/tasks\/(?<workspaceId>[^/]+)\/calendar$/u,
    },
    deadlines: {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/deadlines$/u,
    },
    views: { pattern: /^GET \/v1\/views\/(?<workspaceId>[^/]+)$/u },
    "report-export": {
      pattern:
        /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/reports\/(?<exportId>[^/]+)$/u,
    },
    "org-settings": { pattern: /^GET \/v1\/organization-settings$/u },
    "vat-rates": { pattern: /^GET \/v1\/vat-rates$/u },
    "seller-profiles": { pattern: /^GET \/v1\/seller-profiles$/u },
    "document-types": { pattern: /^GET \/v1\/document-types$/u },
    "style-sets": { pattern: /^GET \/v1\/style-sets$/u },
    "document-designs": {
      pattern: /^GET \/v1\/organization-settings\/document-designs$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
