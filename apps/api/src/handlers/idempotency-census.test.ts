import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { collectIdempotentCreateRoutes } from "@stll/scripts/src/idempotent-create-routes";
import {
  type Expression,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";
import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { apiRoutes } from "@/api/api-routes";
import { hasRootReplayAuthorization } from "@/api/lib/api-handlers";

import { mountedCreateRouteCensus } from "../../scripts/idempotent-create-routes";

const NON_REPLAY_REASONS = {
  "authorization-in-handler":
    "Authorization in handler; convert via pre-replay authorize.",
  "current-state":
    "The operation evaluates current resource state rather than replaying a retained response.",
  read: "The operation computes a current read result and retains no mutation response.",
  stream:
    "The operation returns a live stream or participates in a streamed execution.",
  "external-effect":
    "The operation owns external effects or durable worker handoff outside a response receipt.",
  credential:
    "The operation handles credentials or expiring authorization state that is not retained in receipts.",
  "unstored-answer":
    "The operation stores nothing and returns what a model wrote; a repeat asks the model again.",
  lifecycle:
    "The operation owns a multi-step lifecycle whose result is not represented by its create response.",
} as const;

type RootMutationDisposition =
  | { type: "replay" }
  | { type: "non-replay"; reason: keyof typeof NON_REPLAY_REASONS };

const ROOT_MUTATION_DISPOSITIONS = {
  "DELETE /v1/case/research/columns/:columnId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/tool-grants/:grantId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/library/collections/:collectionId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/library/editions/:editionId/annotations/:annotationId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/library/works/:workId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/library/collections/:collectionId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/library/editions/:editionId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/library/editions/:editionId/annotations/:annotationId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/invoice-reports/monthly/export": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/library/collections": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/library/editions/:editionId/readings": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/library/editions/:editionId/sections/:sectionId/annotations": {
    type: "replay",
  },
  "POST /v1/library/imports/commit": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/library/imports/inspect": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/library/imports/uploads": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/library/imports/uploads/commit": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/library/imports/uploads/inspect": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/library/title-pages/extract": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/library/works/:workId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/library/works/:workId/editions": {
    type: "non-replay",
    reason: "external-effect",
  },
  "PUT /v1/inbox/later": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/inbox/passed-on": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/inbox/seen": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/library/editions/:editionId/coverages": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/library/works": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/library/works/:workId/collections": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/agent-permissions/:permissionId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/browser-site-grants/:grantId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/browser-site-notes/:noteId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/browser-site-notes/sites": {
    type: "non-replay",
    reason: "current-state",
  },
  // Setting a limit reminder again is a no-op and cancelling one removes
  // whatever is set, so a repeat answers the current state.
  "DELETE /v1/chat/threads/:threadId/limit-reminder": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/firm-billing-codes": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/rate-cards": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/rate-cards/:rateTableId/entries": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/firm-billing-codes": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/rate-cards": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/rate-cards/:rateTableId/entries": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/chat/threads/:threadId/limit-reminder": {
    type: "non-replay",
    reason: "current-state",
  },
  // Reads whose input outgrew a URL; a repeat reads again.
  "POST /v1/chat/link-icons/exact": {
    type: "non-replay",
    reason: "read",
  },
  // Reads whose input outgrew a URL; a repeat reads again.
  "POST /v1/chat/skill-availability": {
    type: "non-replay",
    reason: "read",
  },
  // A queued message's id is its client-minted idempotency key: a repeated
  // enqueue answers the stored row or "already sent". A replacement names the
  // revision it read, and the queue's other changes answer its current state.
  "POST /v1/chat/threads/:threadId/queue": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/chat/threads/:threadId/queue/:messageId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/queue/:messageId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/queue/:messageId/move": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/queue/:messageId/send-now": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/chat/threads/:threadId/queue/hold": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/queue/hold": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/clause-categories/:categoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/clauses/:clauseId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/clauses/:clauseId/variants/:variantId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/contacts": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/contacts/:contactId": {
    type: "non-replay",
    reason: "current-state",
  },
  // Deleting what dictation learned names the generation it deletes; a
  // repeat finds a newer one and changes nothing.
  "DELETE /v1/dictation/learned-fixes": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/document-types/:documentTypeId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/entity-views/:viewId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/mcp/connections/:connectionId": {
    type: "non-replay",
    reason: "credential",
  },
  "DELETE /v1/mcp/connectors/:slug": {
    type: "non-replay",
    reason: "credential",
  },
  "DELETE /v1/me/push-devices/:token": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/me/timer-activity-devices/:deviceId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/memories/:memoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/ai-config": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/auto-connect/issuers/:issuerId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/business-registry-credentials": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/correspondence/allowed-senders/:senderId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/correspondence/allowed-senders/:senderId/scope":
    {
      type: "non-replay",
      reason: "current-state",
    },
  "DELETE /v1/organization-settings/correspondence/data-boxes/:boxId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/dictation-vocabulary": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/document-designs": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/letterhead": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/deepl": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/sso/domains/:domainId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/sso/providers/:providerId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/feature-enrolments/:featureId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/web-search-key": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/playbooks/:playbookId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/reader/annotations/:annotationId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/reader/answers/:answerId": {
    type: "non-replay",
    reason: "stream",
  },
  "DELETE /v1/saved-searches/:savedSearchId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/saved-time-narratives/:id": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/search-history": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/search-history/:entryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/seller-profiles/:sellerProfileId/logo": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/sharepoint/connection": {
    type: "non-replay",
    reason: "credential",
  },
  "DELETE /v1/skill-blind-tests/:testId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/skills/:skillId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/skills/:skillId/comments/:commentId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/skills/:skillId/draft": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/skills/:skillId/proposals/:proposalId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/skills/:skillId/resources": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/style-sets/:styleSetId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "DELETE /v1/template-categories/:categoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/template-recipes/:recipeId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/templates/:templateId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "DELETE /v1/templates/:templateId/clauses/:linkId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "DELETE /v1/templates/lookup-formats/:formatId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "DELETE /v1/time-timers/:id": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/usage/assignments": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/case/research/columns/:columnId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/chat/threads/:threadId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/chat/threads/:threadId/model": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/chat/threads/:threadId/pin-state": {
    type: "non-replay",
    reason: "current-state",
  },
  // A repeated share answers that the thread is already shared; a repeated
  // removal or leave answers that the share is gone; setting the matter
  // share again changes nothing.
  "POST /v1/chat/threads/:threadId/shares": {
    type: "non-replay",
    reason: "current-state",
  },
  // Setting the role a share already holds changes nothing.
  "PATCH /v1/chat/threads/:threadId/shares/members/:userId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/shares/members/:userId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/chat/threads/:threadId/shares/matter": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/shares/matter": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/shares/me": {
    type: "non-replay",
    reason: "current-state",
  },
  // The body and the people named are replaced whole; a repeat names nobody
  // new. A repeated delete answers that the comment is gone.
  "PATCH /v1/chat/threads/:threadId/comments/:commentId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/chat/threads/:threadId/comments/:commentId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/chat/threads/:threadId/read-state": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/chat/threads/:threadId/title": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/document-types/:documentTypeId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/entity-views/:viewId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/mcp/connections/:connectionId": {
    type: "non-replay",
    reason: "credential",
  },
  "PATCH /v1/mcp/native-tools/:slug": {
    type: "non-replay",
    reason: "credential",
  },
  // Sets one cell to a named value under the account row lock and answers
  // with the matrix as stored: a repeat changes nothing, and a retained
  // answer would show cells another device has since changed.
  "PATCH /v1/me/notification-preferences": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/memories/:memoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/notifications/:notificationId/read": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/number-series/:numberSeriesId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/reader/annotations/:annotationId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/reader/answers/:answerId": {
    type: "non-replay",
    reason: "stream",
  },
  "PATCH /v1/saved-searches/:savedSearchId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/saved-time-narratives/:id": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/seller-profiles/:sellerProfileId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/skill-builds/:skillBuildId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/skills/:skillId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/skills/:skillId/comments/:commentId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/skills/:skillId/proposals/:proposalId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/skills/:skillId/resources": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/templates/:templateId/clauses/:linkId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "PATCH /v1/time-timers/:id": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/vat-rates/:vatRateId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /agent/identity/confirm": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/ai-autocomplete/stream": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/ai/ask-email": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/ai/draft-email": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/ai/summarize": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/api-keys": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/personal": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/personal/organization/revoke": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/personal/policy": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/personal/revoke": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/personal/rotate": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/revoke": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/api-keys/rotate": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/case/citations/check": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/case/decisions/search/expand": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/case/decisions/search/refine": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/case/research/answers/lookup": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/case/research/answers/run": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/case/research/columns": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/case/research/columns/suggest-prompt": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/catalogue/install-skill": { type: "replay" },
  "POST /v1/chat": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/improve-prompt": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/table-chart": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/template-thread": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/template-thread/rotate": {
    type: "non-replay",
    reason: "stream",
  },
  // Filing the same bytes again names the document the matter already holds.
  "POST /v1/chat/threads/:threadId/browser-downloads": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/connectors/:toolCallId": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/chat/threads/:threadId/export": {
    type: "non-replay",
    reason: "stream",
  },
  // Saving the file again answers with the document it already has.
  "POST /v1/chat/threads/:threadId/files/:fileId/document": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/fork": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/threads/:threadId/messages/:messageId/revisions": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/threads/:threadId/messages/:messageId/revisions/:revision/revert":
    {
      type: "non-replay",
      reason: "stream",
    },
  "POST /v1/chat/threads/:threadId/messages/:messageId/span-edit": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/chat/threads/:threadId/recap": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/threads/:threadId/mcp-apps/:toolCallId/call": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/chat/threads/:threadId/secrets/:toolCallId": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/chat/threads/:threadId/suggested-prompts": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/threads/:threadId/title/suggest": {
    type: "non-replay",
    reason: "stream",
  },
  // A repeat within the time a stop has to be answered asks nothing new.
  "POST /v1/chat/threads/:threadId/background-tasks/stop": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/turns/:turnId/cancel": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/threads/:threadId/turns/:turnId/steer": {
    type: "non-replay",
    reason: "stream",
  },
  // Keyed by the page's claim: a repeat gets the same call, or is told taken.
  "POST /v1/chat/threads/:threadId/document-calls/:callId/claim": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/threads/:threadId/document-calls/:callId/answer": {
    type: "non-replay",
    reason: "current-state",
  },
  // An answer is keyed by its request: a repeat replays its receipt.
  "POST /v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer": {
    type: "non-replay",
    reason: "stream",
  },
  // A repeat answers the undo of the same checkpoint that is queued, sent or done.
  "POST /v1/chat/threads/:threadId/messages/:messageId/local-files/undo": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/chat/tool-grants": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/chat/agent-permissions": { type: "replay" },
  "POST /v1/chat/browser-site-grants": { type: "replay" },
  "POST /v1/clause-categories/:categoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/clauses/:clauseId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/clauses/:clauseId/variants/:variantId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/clauses/:clauseId/versions/:versionId/restore": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/clauses/:clauseId/versions/:versionId/summarize": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/clauses/ai-rewrite": {
    type: "non-replay",
    reason: "current-state",
  },
  // Reads whose input outgrew a URL; a repeat reads again.
  "POST /v1/clauses/export": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/clauses/import": {
    type: "non-replay",
    reason: "external-effect",
  },
  // Each run screens the firm's records as they stand; a retained response
  // could disclose matters the caller may no longer open.
  "POST /v1/conflict-checks": { type: "non-replay", reason: "current-state" },
  "POST /v1/conflict-checks/:checkId/decision": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/:contactId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/:contactId/sanctions/monitoring": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/:contactId/sanctions/reviews": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/business-registries/checks": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/contacts/business-registries/filings/deliveries": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/contacts/extract-from-procuracao": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/import/inspect": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/contacts/import/preview": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/contacts/import/validate": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/contacts/procuracao-upload": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/contacts/selection/export": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/data-exports": { type: "replay" },
  "POST /v1/data-exports/:exportId/download": { type: "replay" },
  "POST /v1/desktop-registry/grant": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/dev/clean": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/dev/clear-cache": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/dev/public-law-connection": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/dev/rebuild-search": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/dev/seed": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/dev/seed-firm-knowledge": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/document-reviews/passages": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/document-types": {
    type: "replay",
  },
  "POST /v1/document-types/reorder": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/entity-views/query-window": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/entity-views/reorder": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/dictation/cleanup": {
    type: "non-replay",
    reason: "current-state",
  },
  // Each change carries its device's next number and is applied once, so a
  // repeat answers the current fixes.
  "POST /v1/dictation/learned-fixes": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/dictation/recording-cleanup": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/dictation/transcribe": {
    type: "non-replay",
    reason: "external-effect",
  },
  // Reads whose input outgrew a URL; a repeat reads again.
  "POST /v1/external-preview": {
    type: "non-replay",
    reason: "read",
  },
  // Reads whose input outgrew a URL; a repeat reads again.
  "POST /v1/external-preview/file": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/feedback": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/legislation/corpus/search": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/mcp/connections": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/mcp/connectors": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/mcp/connectors/:slug/approve-authorization": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/mcp/connectors/:slug/connect": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/mcp/connectors/probe": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/memories": {
    type: "non-replay",
    reason: "authorization-in-handler",
  },
  "POST /v1/memories/:memoryId/use-everywhere": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/memories/bulk": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/memories/firm": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/notifications/announcements": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/notifications/read-all": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/number-series": { type: "replay" },
  "POST /v1/number-series/:numberSeriesId/archive": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/number-series/:numberSeriesId/default": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/ai-config": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/ai-config/defaults-preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/organization-settings/billing-drafts": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/business-registry-credentials": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/correspondence/allowed-senders": {
    type: "non-replay",
    reason: "authorization-in-handler",
  },
  "POST /v1/organization-settings/correspondence/allowed-senders/:senderId/scope":
    {
      type: "non-replay",
      reason: "current-state",
    },
  "POST /v1/organization-settings/correspondence/data-boxes": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/dictation-vocabulary": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/dictation-vocabulary/check": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/document-designs": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/document-designs/letterheads": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/letterhead": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/deepl": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/desktop-ai-actions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/groups": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/organization-settings/anonymization-blacklist": {
    type: "non-replay",
    reason: "current-state",
  },
  "PATCH /v1/organization-settings/groups/:groupId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/groups/:groupId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/groups/:groupId/members/:userId": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/groups/:groupId/members/:userId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/law-suggestions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/local-runs": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/local-runs/network": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/my-chat-run-on": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/my-citation-style": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/my-law-suggestions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/my-law-suggestions/stop": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/practice-jurisdictions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/organization-settings/sanctions-monitoring": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/domains": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/domains/:domainId/verify": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/pending-members/:pendingId/approve": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/scim-tokens": {
    type: "non-replay",
    reason: "current-state",
  },
  "DELETE /v1/organization-settings/sso/scim-tokens/:tokenId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/pending-members/:pendingId/reject": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/providers": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/providers/saml": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/providers/test": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/two-factor/policy": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/ai-clients/policy": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/ai-clients/members/:memberId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/two-factor/members/:memberId/reset": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/organization-settings/auto-connect/issuers": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/sso/saml/parse-metadata": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/verification-decision-model": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organization-settings/web-search-key": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/outbound-actions/:actionId/confirm": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/outbound-actions/:actionId/discard": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organizations/audit-export": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organizations/leave": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/organizations/slug": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/playbooks": { type: "replay" },
  "POST /v1/playbooks/:playbookId/approve": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/playbooks/:playbookId/versions/:version/restore": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/playbooks/from-run": { type: "replay" },
  "POST /v1/playbooks/from-starter": {
    type: "non-replay",
    reason: "authorization-in-handler",
  },
  "POST /v1/reader/annotations": {
    type: "replay",
  },
  "POST /v1/reader/answers": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/reader/answers/:answerId/messages": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/reader/answers/:answerId/regenerate": {
    type: "non-replay",
    reason: "stream",
  },
  "POST /v1/saved-searches": { type: "replay" },
  "POST /v1/saved-time-narratives": {
    type: "replay",
  },
  "POST /v1/search": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search/aggregations": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search/hits": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search-history": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search-history/import": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/search/case-law": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/search/facets": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search/preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/search/refine": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search/summary": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/search/summary/chat": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/seller-profiles": {
    type: "replay",
  },
  "POST /v1/seller-profiles/:sellerProfileId/accounts": {
    type: "replay",
  },
  "POST /v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/archive":
    {
      type: "non-replay",
      reason: "current-state",
    },
  "POST /v1/seller-profiles/:sellerProfileId/accounts/:settlementAccountId/default":
    {
      type: "non-replay",
      reason: "current-state",
    },
  "POST /v1/seller-profiles/:sellerProfileId/archive": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/seller-profiles/:sellerProfileId/default": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/seller-profiles/:sellerProfileId/logo/uploads": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/sharepoint/connect": {
    type: "non-replay",
    reason: "credential",
  },
  "POST /v1/signals/:signalId/acceptances": { type: "replay" },
  "POST /v1/signals/:signalId/assignments": { type: "replay" },
  "POST /v1/signals/:signalId/dismissals": { type: "replay" },
  "POST /v1/signals/:signalId/reopenings": { type: "replay" },
  "POST /v1/signals/:signalId/snoozes": { type: "replay" },
  "POST /v1/signals/requests": {
    type: "non-replay",
    reason: "authorization-in-handler",
  },
  "POST /v1/skill-blind-tests": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skill-blind-tests/:testId/decisions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skill-blind-tests/:testId/run-again": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skill-blind-tests/:testId/stop": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skill-builds": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skill-builds/skills/:skillId/citation-review": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills": { type: "replay" },
  "POST /v1/chat/threads/:threadId/messages/:messageId/comments": {
    type: "replay",
  },
  "POST /v1/chat/threads/:threadId/shares/messages/:messageId/comments": {
    type: "replay",
  },
  "POST /v1/skills/:skillId/comments": { type: "replay" },
  "POST /v1/skills/:skillId/proposals": { type: "replay" },
  "POST /v1/skills/:skillId/proposals/:proposalId/review": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/proposals/from-comments": { type: "replay" },
  "POST /v1/skills/:skillId/proposals/suggest-improvements": { type: "replay" },
  "POST /v1/skills/:skillId/publish": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/resources": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/resources/archive": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/skills/:skillId/resources/changes": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/resources/rename": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/resources/rewrite": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/:skillId/resources/upload": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/skills/:skillId/share": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/access/remove": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/access/set": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/discover-url": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/skills/from-blueprint": { type: "replay" },
  "POST /v1/skills/from-chat": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/skills/generate-draft": {
    type: "non-replay",
    reason: "unstored-answer",
  },
  "POST /v1/skills/import-url": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/skills/import-urls": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/skills/save-draft": { type: "replay" },
  "POST /v1/skills/upload": { type: "replay" },
  "POST /v1/style-sets/:styleSetId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/style-sets/:styleSetId/editor": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/style-sets/:styleSetId/source": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/style-sets/editor/preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/style-sets/preview-design": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/template-categories/:categoryId": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/template-packs/:packId/install": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/template-packs/visibility": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/clauses/:linkId/sync": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/clauses/sync": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/decide-conditions": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/templates/:templateId/document": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/fill": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/fill-preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/templates/:templateId/prefill": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/:templateId/versions/:versionId/summarize": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/discover": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/templates/fill": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/lookup-formats": {
    type: "replay",
  },
  "POST /v1/templates/lookup-formats/default": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/lookup-formats/my-default": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/lookup-preview": {
    type: "non-replay",
    reason: "read",
  },
  "POST /v1/templates/prepare": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/templates/suggest-fields": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "POST /v1/time-entries/approval-queue/return": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-entries/approve": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-entries/internal": {
    type: "replay",
  },
  "POST /v1/time-entries/me/submissions": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/:id/confirm": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/:id/pause": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/:id/resume": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/admin/:id/stop": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/quick": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/time-timers/start": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/usage/assignments": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/usage/hosted/management": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/usage/hosted/setup": {
    type: "non-replay",
    reason: "external-effect",
  },
  "POST /v1/vat-rates": {
    type: "replay",
  },
  "POST /v1/vat-rates/:vatRateId/archive": {
    type: "non-replay",
    reason: "current-state",
  },
  "POST /v1/vat-rates/apply-preset": {
    type: "replay",
  },
  "PUT /v1/case/research/columns/order": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/chat/local-runners/:desktopId/folders/:linkId/approval": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/clause-categories": { type: "replay" },
  "PUT /v1/clauses": { type: "replay" },
  "PUT /v1/clauses/:clauseId/variants": { type: "replay" },
  "PUT /v1/clauses/import": {
    type: "non-replay",
    reason: "external-effect",
  },
  "PUT /v1/client-invoices/:clientId": {
    type: "replay",
  },
  "PUT /v1/conflict-checks/:checkId/matter/:workspaceId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/contacts": {
    type: "replay",
  },
  "PUT /v1/contacts/import": {
    type: "non-replay",
    reason: "lifecycle",
  },
  // Each update carries a monotonic updatedAt timestamp, so a repeat returns
  // the winning preferences without duplicating state.
  "PUT /v1/dictation/preferences": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/entity-views": {
    type: "replay",
  },
  "PUT /v1/firm-billing-codes": {
    type: "replay",
  },
  "PUT /v1/me/push-devices": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/me/timer-activity-devices/:deviceId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/feature-enrolments/:featureId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/sso/policy": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/organization-settings/members/:memberId/billing": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/playbooks/:playbookId": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/rate-cards": {
    type: "replay",
  },
  "PUT /v1/rate-cards/:rateTableId/entries": {
    type: "replay",
  },
  "PUT /v1/seller-profiles/:sellerProfileId/logo": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/sharepoint/access-policy": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/sharepoint/capabilities": {
    type: "non-replay",
    reason: "credential",
  },
  "PUT /v1/sharepoint/enablement": {
    type: "non-replay",
    reason: "credential",
  },
  "PUT /v1/skill-blind-tests/:testId/points": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/skills/:skillId/proposals/:proposalId/base": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/style-sets": { type: "replay" },
  "PUT /v1/style-sets/editor": { type: "replay" },
  "PUT /v1/template-categories": { type: "replay" },
  "PUT /v1/template-recipes": {
    type: "replay",
  },
  "PUT /v1/templates": { type: "replay" },
  "PUT /v1/templates/:templateId/clauses": { type: "replay" },
  "PUT /v1/templates/blank": { type: "replay" },
  "PUT /v1/templates/style-set": { type: "replay" },
  "PUT /v1/templates/styles": {
    type: "non-replay",
    reason: "lifecycle",
  },
  "PUT /v1/time-entries/me/daily-target": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/time-entries/members/:userId/daily-target": {
    type: "non-replay",
    reason: "current-state",
  },
  "PUT /v1/workspaces": {
    type: "replay",
  },
} as const satisfies Record<string, RootMutationDisposition>;

const CREATE_MUTATION_DISPOSITIONS = {
  "src/handlers/invoices/sends/create.ts": {
    type: "non-replay",
    reason:
      "SMTP and SES delivery cannot roll back with a JSON response receipt: the send commits pending state before transport and records delivery in a separate transaction. The send row is the receipt: a repeated requestId answers from it and starts no transport.",
  },
  "src/handlers/entities/comment-mentions/create.ts": {
    type: "non-replay",
    reason:
      "A repeat replaces what the same author's comment already waits with, and each person is stored once per comment, so it converges without a receipt.",
  },
  "src/handlers/lists/verifications/claim-rechecks/bulk/create.ts": {
    type: "non-replay",
    reason:
      "Each claim's receipt is the request key recorded on its review event and checked under the claim's lock, so a repeat reports that claim replayed; the model calls run between two transactions, outside one scoped request receipt.",
  },
  "src/handlers/lists/verifications/claim-rechecks/create.ts": {
    type: "non-replay",
    reason:
      "The re-check's own receipt is the request key recorded on its review event and checked under the claim's lock, so a repeat returns the first outcome; the model call runs between two transactions, outside one scoped request receipt.",
  },
  "src/handlers/sharepoint/imports/create.ts": {
    type: "non-replay",
    reason:
      "Each file is re-read from SharePoint and converges on its stored content digest, so a repeat is a no-op without a receipt; the object writes and Graph reads sit outside a scoped replay receipt.",
  },
} as const satisfies Record<string, { type: "non-replay"; reason: string }>;

const ROOT_MUTATION_DISPOSITIONS_ENTRIES = new Map<
  string,
  RootMutationDisposition
>(Object.entries(ROOT_MUTATION_DISPOSITIONS));

const apiRoot = path.resolve(import.meta.dir, "../..");

// These lifecycle boundaries cannot retain a scoped JSON replay receipt.
const IDEMPOTENCY_EXCEPTIONS = {
  "src/handlers/account-exports/create.ts":
    "Retains native account-scoped request serialization and durable queue handoff.",
  "src/handlers/api-keys/create.ts":
    "The one-time response contains credential material that must not be retained.",
  "src/handlers/api-keys/personal/create.ts":
    "The one-time response contains credential material that must not be retained.",
  "src/handlers/chat/export/create.ts":
    "Writes an export object to S3 outside the database transaction.",
  "src/handlers/chat/fork/create.ts":
    "Copies S3 objects and retains its native fork deduplication and cleanup lifecycle.",
  "src/handlers/chat/tool-grants/create.ts":
    "Retains native grant deduplication by subject and scope.",
  "src/handlers/entities/bilingual/create.ts":
    "Creates stored document bytes through the durable upload lifecycle.",
  "src/handlers/entities/from-legal-source/create.ts":
    "Creates stored document bytes through the durable upload lifecycle.",
  "src/handlers/entities/ocr/create.ts":
    "Retains native processing-run deduplication by source version.",
  "src/handlers/feedback/create.ts":
    "Submits to the detached feedback store outside the organization transaction.",
  "src/handlers/lists/sample-case/create.ts":
    "Retains its native sample deduplication and durable document upload lifecycle.",
  "src/handlers/lists/verifications/create.ts":
    "Retains durable run admission and queue handoff outside the request transaction.",
  "src/handlers/template-packs/installs/create.ts":
    "Retains native install deduplication while storing templates through durable uploads.",
  "src/handlers/templates/from-styles/create.ts":
    "Stores generated template bytes through the durable upload lifecycle.",
  "src/handlers/desktop-time-entries/create.ts":
    "Public desktop authentication establishes its organization inside the handler.",
  "src/handlers/legal-reader/answers/create.ts":
    "The response is a realtime stream, not a JSON document.",
  "src/handlers/uploads/create.ts":
    "Creates expiring entity-create or entity-version upload intents; signed URLs expire and abort removes the intent, while resource identity is established by finalization.",
  "src/handlers/workspaces/correspondence/address/create.ts":
    "Rotates an inbound address containing a generated credential that must not be retained in replay receipts.",
} as const satisfies Record<string, string>;

const parse = (source: string) => parseSource("fixture.ts", source).program;

const stringLiteralValue = (node: Node | null | undefined) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

const resolveImport = (file: string, specifier: string) => {
  if (specifier.startsWith("@/api/")) {
    return `src/${specifier.slice("@/api/".length)}.ts`;
  }
  if (specifier.startsWith(".")) {
    return path.posix.normalize(
      path.posix.join(path.posix.dirname(file), `${specifier}.ts`),
    );
  }
  return undefined;
};

const collectCreateCapabilities = (source: string) => {
  const tree = parse(source);
  const handlers = new Set<string>();
  walk(tree, (node) => {
    if (
      node.type !== "Property" ||
      node.kind !== "init" ||
      node.method ||
      node.computed ||
      !stringLiteralValue(node.key)?.endsWith(".create")
    ) {
      return;
    }
    walk(node.value, (child) => {
      if (child.type !== "ImportExpression") {
        return;
      }
      const target = stringLiteralValue(child.source);
      if (target !== undefined) {
        const resolved = resolveImport("", target);
        if (resolved) {
          handlers.add(resolved);
        }
      }
    });
  });
  return handlers;
};

const property = (object: ObjectExpression, name: string) =>
  object.properties.find(
    (entry): entry is ObjectProperty =>
      entry.type === "Property" &&
      entry.kind === "init" &&
      !entry.method &&
      !entry.shorthand &&
      !entry.computed &&
      (entry.key.type === "Identifier"
        ? entry.key.name
        : stringLiteralValue(entry.key)) === name,
  )?.value;

const unwrapExpression = (expression: Expression): Expression =>
  expression.type === "TSSatisfiesExpression" ||
  expression.type === "TSAsExpression" ||
  expression.type === "ParenthesizedExpression"
    ? unwrapExpression(expression.expression)
    : expression;

const hasReplayConfig = (source: string) => {
  const tree = parse(source);
  const declarations = new Map<string, Expression>();
  walk(tree, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      declarations.set(node.id.name, node.init);
    }
  });
  const resolve = (
    node: Node,
    seen = new Set<string>(),
  ): ObjectExpression | undefined => {
    if (node.type === "ObjectExpression") {
      return node;
    }
    if (
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "ParenthesizedExpression"
    ) {
      return resolve(unwrapExpression(node), seen);
    }
    if (node.type !== "Identifier" || seen.has(node.name)) {
      return undefined;
    }
    seen.add(node.name);
    const initializer = declarations.get(node.name);
    return initializer ? resolve(initializer, seen) : undefined;
  };
  const nonJsonConstructs: Node[] = [];
  walk(tree, (node) => {
    if (
      node.type === "NewExpression" &&
      node.callee.type === "Identifier" &&
      ["Response", "ReadableStream", "Blob", "File"].includes(node.callee.name)
    ) {
      nonJsonConstructs.push(node);
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "stream"
    ) {
      nonJsonConstructs.push(node);
    }
  });
  const eligible: boolean[] = [];
  walk(tree, (node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      !/^createSafe(?:Root|Session)?Handler$/u.test(node.callee.name)
    ) {
      return;
    }
    const configExpression = node.arguments.at(0);
    const config = configExpression ? resolve(configExpression) : undefined;
    const idempotency = config ? property(config, "idempotency") : undefined;
    const replay = idempotency ? resolve(idempotency) : undefined;
    const type = replay ? property(replay, "type") : undefined;
    const declaresReplay = stringLiteralValue(type) === "replay";
    const mcpExpression = config ? property(config, "mcp") : undefined;
    const mcp = mcpExpression ? resolve(mcpExpression) : undefined;
    const reason = mcp ? property(mcp, "reason") : undefined;
    if (declaresReplay && stringLiteralValue(reason) === "provider_secret") {
      throw new TypeError(
        "Credential-bearing handlers cannot retain replay receipts",
      );
    }
    eligible.push(declaresReplay);
  });
  return (
    nonJsonConstructs.length === 0 &&
    eligible.length > 0 &&
    eligible.every(Boolean)
  );
};

test("every create route and capability declares JSON request replay or a reasoned exception", async () => {
  const mounted = await mountedCreateRouteCensus();
  expect(mounted.length).toBeGreaterThan(75);
  const served = new Set(
    apiRoutes.map(({ method, path: routePath }) => `${method} ${routePath}`),
  );
  for (const route of mounted) {
    expect(served.has(`${route.method} ${route.path}`)).toBe(true);
  }
  expect(mounted).toContainEqual({
    method: "POST",
    path: "/v1/api-keys",
    file: "src/handlers/api-keys/create.ts",
    replay: false,
  });
  expect(mounted).toContainEqual({
    method: "POST",
    path: "/v1/organizations",
    file: "src/handlers/organizations/create.ts",
    replay: true,
  });
  const creates = new Set(mounted.map(({ file }) => file));
  for (const file of new Bun.Glob(
    "src/mcp/generated/capability-dispatch/*.ts",
  ).scanSync({
    cwd: apiRoot,
  })) {
    for (const handler of collectCreateCapabilities(
      readFileSync(path.join(apiRoot, file), "utf-8"),
    )) {
      creates.add(handler);
    }
  }
  expect(creates.size).toBeGreaterThan(80);
  const withoutReplay = [...creates]
    .filter(
      (file) =>
        !hasReplayConfig(readFileSync(path.join(apiRoot, file), "utf-8")),
    )
    .toSorted();
  const rootNonReplayFiles = new Set(
    mounted
      .filter(
        ({ method, path: routePath }) =>
          ROOT_MUTATION_DISPOSITIONS_ENTRIES.get(`${method} ${routePath}`)
            ?.type === "non-replay",
      )
      .map(({ file }) => file),
  );
  expect(
    withoutReplay.filter(
      (file) =>
        !rootNonReplayFiles.has(file) &&
        !Object.hasOwn(CREATE_MUTATION_DISPOSITIONS, file),
    ),
  ).toEqual(
    Object.keys(IDEMPOTENCY_EXCEPTIONS)
      .filter(
        (file) =>
          !rootNonReplayFiles.has(file) &&
          !Object.hasOwn(CREATE_MUTATION_DISPOSITIONS, file),
      )
      .toSorted(),
  );
  for (const [file, disposition] of Object.entries(
    CREATE_MUTATION_DISPOSITIONS,
  )) {
    expect(creates.has(file)).toBe(true);
    expect(withoutReplay).toContain(file);
    expect(disposition.reason.length).toBeGreaterThan(20);
  }
  for (const reason of Object.values(IDEMPOTENCY_EXCEPTIONS)) {
    expect(reason.length).toBeGreaterThan(20);
  }
});

test("the create census follows mounted handler identities and capability owners", () => {
  const create = { config: { idempotency: { type: "replay" } } };
  const update = { config: {} };
  const decision = { config: { idempotency: { type: "replay" } } };
  expect(
    collectIdempotentCreateRoutes({
      routes: [
        { method: "POST", path: "/v1/items", definition: create },
        { method: "PUT", path: "/v1/items/new", definition: create },
        { method: "PATCH", path: "/v1/items/:id", definition: update },
        { method: "PATCH", path: "/v1/items/:id/decide", definition: decision },
        { method: "GET", path: "/v1/items", definition: create },
        { method: "POST", path: "/v1/items/update", definition: update },
      ],
      endpoints: [
        {
          file: "src/handlers/items/decide.ts",
          definition: decision,
          create: false,
        },
        {
          file: "src/handlers/items/create.ts",
          definition: create,
          create: true,
        },
        {
          file: "src/handlers/items/update.ts",
          definition: update,
          create: false,
        },
      ],
    }),
  ).toEqual([
    {
      method: "POST",
      path: "/v1/items",
      file: "src/handlers/items/create.ts",
      replay: true,
    },
    {
      method: "PUT",
      path: "/v1/items/new",
      file: "src/handlers/items/create.ts",
      replay: true,
    },
    {
      method: "PATCH",
      path: "/v1/items/:id/decide",
      file: "src/handlers/items/decide.ts",
      replay: true,
    },
  ]);
  expect([
    ...collectCreateCapabilities(`
    export const dispatch = {
      "example.create": { load: () => import("@/api/handlers/example/save") },
      "example.update": { load: () => import("@/api/handlers/example/update") }
    };
  `),
  ]).toEqual(["src/handlers/example/save.ts"]);
});

test("the create census rejects missing, unrelated and disabled replay declarations", () => {
  for (const config of ["{}", '{ idempotency: { type: "disabled" } }']) {
    expect(
      hasReplayConfig(`
      const unrelated = { idempotency: { type: "replay" } };
      createSafeHandler(${config}, handler);
    `),
    ).toBe(false);
  }
  expect(
    hasReplayConfig(`
    const config = { effect: "read", idempotency: { type: "replay" } } satisfies HandlerConfig;
    createSafeRootHandler(config, handler);
  `),
  ).toBe(true);
});

test("the create census rejects direct response and stream replay", () => {
  for (const result of [
    "new Response(body)",
    "new ReadableStream()",
    "request.stream(body)",
  ]) {
    expect(
      hasReplayConfig(`
      createSafeRootHandler({ effect: "read", idempotency: { type: "replay" } }, () => ${result});
    `),
    ).toBe(false);
  }
});

test("the create census rejects replay of generated credentials", () => {
  for (const handler of ["createSafeHandler", "createSafeRootHandler"]) {
    expect(() =>
      hasReplayConfig(`
      const access = { type: "internal", reason: "provider_secret" };
      const config = { effect: "read",
        idempotency: { type: "replay" },
        mcp: access,
      } satisfies HandlerConfig;
      ${handler}(config, () => Result.ok({ credential: "generated" }));
    `),
    ).toThrow("Credential-bearing handlers cannot retain replay receipts");
  }
});

const inventoryEntries = (source: string, inventory: string) => {
  let entries: { key: string; value: Expression }[] | undefined;
  walk(parse(source), (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      node.id.name !== inventory ||
      !node.init
    ) {
      return;
    }
    let object = node.init;
    while (
      object.type === "TSSatisfiesExpression" ||
      object.type === "TSAsExpression"
    ) {
      object = object.expression;
    }
    if (object.type !== "ObjectExpression") {
      return;
    }
    entries = object.properties.flatMap((entry) => {
      if (
        entry.type !== "Property" ||
        entry.kind !== "init" ||
        entry.method ||
        entry.computed
      ) {
        return [];
      }
      const key = stringLiteralValue(entry.key);
      return key === undefined ? [] : [{ key, value: entry.value }];
    });
  });
  if (entries === undefined) {
    throw new TypeError("Base idempotency exception inventory is missing");
  }
  return entries;
};

const addedExceptions = (base: string, current: readonly string[]) => {
  const previous = new Set(
    inventoryEntries(base, "IDEMPOTENCY_EXCEPTIONS").map(({ key }) => key),
  );
  return current.filter((key) => !previous.has(key));
};

/** The reason that names work still to do rather than another safeguard. */
const PENDING_CONVERSION = "authorization-in-handler";

const pendingConversions = (
  dispositions: Readonly<Record<string, RootMutationDisposition>>,
) =>
  Object.entries(dispositions).flatMap(([route, disposition]) =>
    disposition.type === "non-replay" &&
    disposition.reason === PENDING_CONVERSION
      ? [route]
      : [],
  );

const addedPendingConversions = (base: string, current: readonly string[]) => {
  const previous = new Set(
    inventoryEntries(base, "ROOT_MUTATION_DISPOSITIONS").flatMap(
      ({ key, value }) =>
        value.type === "ObjectExpression" &&
        stringLiteralValue(property(value, "reason")) === PENDING_CONVERSION
          ? [key]
          : [],
    ),
  );
  return current.filter((route) => !previous.has(route));
};

// Compare one pinned tree rather than walking commit history. The first guard
// lands with the explicitly reasoned inventory above; subsequent changes shrink it.
test("the create replay exception inventory only shrinks", () => {
  const git = (args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: path.resolve(apiRoot, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
  const sha = treeBaseRevision({ repoRoot: path.resolve(apiRoot, "../..") });
  const file = "apps/api/src/handlers/idempotency-census.test.ts";
  const exists = git(["ls-tree", "--name-only", sha, "--", file]);
  expect(exists.exitCode).toBe(0);
  if (exists.stdout.toString().trim() === "") {
    return;
  }
  const previous = git(["show", `${sha}:${file}`]);
  expect(previous.exitCode).toBe(0);
  expect(
    addedExceptions(
      previous.stdout.toString(),
      Object.keys(IDEMPOTENCY_EXCEPTIONS),
    ),
  ).toEqual([]);
  expect(
    addedPendingConversions(
      previous.stdout.toString(),
      pendingConversions(ROOT_MUTATION_DISPOSITIONS),
    ),
    "a new root write declares replay or the safeguard it has instead",
  ).toEqual([]);
});

test("the exception shrink guard detects new and substituted handlers", () => {
  const base =
    'const IDEMPOTENCY_EXCEPTIONS = { "one": "Written reason" } as const satisfies Record<string, string>;';
  expect(addedExceptions(base, [])).toEqual([]);
  expect(addedExceptions(base, ["one"])).toEqual([]);
  expect(addedExceptions(base, ["one", "two"])).toEqual(["two"]);
  expect(addedExceptions(base, ["two"])).toEqual(["two"]);
  expect(() => addedExceptions("export {};", [])).toThrow(
    "Base idempotency exception inventory is missing",
  );
});

test("the pending conversion guard detects new and downgraded routes", () => {
  const base = `const ROOT_MUTATION_DISPOSITIONS = {
    "PUT /v1/one": { type: "non-replay", reason: "authorization-in-handler" },
    "PUT /v1/two": { type: "non-replay", reason: "lifecycle" },
    "PUT /v1/three": { type: "replay" },
  } as const satisfies Record<string, RootMutationDisposition>;`;
  expect(addedPendingConversions(base, [])).toEqual([]);
  expect(addedPendingConversions(base, ["PUT /v1/one"])).toEqual([]);
  const added = ["PUT /v1/two", "PUT /v1/three", "PUT /v1/four"];
  expect(addedPendingConversions(base, ["PUT /v1/one", ...added])).toEqual(
    added,
  );
  expect(() => addedPendingConversions("export {};", [])).toThrow(
    "Base idempotency exception inventory is missing",
  );
});

test("every mounted root mutation has an explicit replay disposition", () => {
  const mutations = apiRoutes.filter(
    ({ method, definition }) =>
      definition.access === "member" &&
      method !== "GET" &&
      method !== "OPTIONS",
  );
  expect(mutations.length).toBeGreaterThan(0);
  expect(
    mutations
      .map(({ method, path: routePath }) => `${method} ${routePath}`)
      .toSorted(),
  ).toEqual(Object.keys(ROOT_MUTATION_DISPOSITIONS).toSorted());
  const dispositions = ROOT_MUTATION_DISPOSITIONS_ENTRIES;
  for (const { method, path: routePath, definition } of mutations) {
    const disposition = dispositions.get(`${method} ${routePath}`);
    expect(disposition).toBeDefined();
    expect(disposition?.type === "replay").toBe(
      definition.config["idempotency"] !== undefined,
    );
  }
});

test("replay-enabled root routes have a pre-replay authorization callback", () => {
  for (const { definition } of apiRoutes) {
    if (
      definition.access !== "member" ||
      definition.config["idempotency"] === undefined
    ) {
      continue;
    }
    expect(hasRootReplayAuthorization(definition)).toBe(true);
  }
});
