import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";

import type { CapabilityId } from "@/lib/api-contract";

/**
 * API client request options that declare the catalog capability a write
 * runs. The API refuses the request when the declared capability does not own the route,
 * so browser writes and the capability catalog behind MCP and the CLI cannot
 * drift apart.
 */
export type CapabilityRequest = {
  readonly headers: { readonly [CAPABILITY_REQUEST_HEADER]: CapabilityId };
};

export const capabilityRequest = (
  capability: CapabilityId,
): CapabilityRequest => ({
  headers: { [CAPABILITY_REQUEST_HEADER]: capability },
});

/**
 * Runs one browser write as the named capability. Forward `request` as the
 * API client call's options (`{ ...request, query }` when the route takes a
 * query).
 */
export const invokeCapability = async <TResult>(
  capability: CapabilityId,
  call: (request: CapabilityRequest) => Promise<TResult>,
): Promise<TResult> => await call(capabilityRequest(capability));

export type AppOnlyWriteId =
  | "account.delete.send-otp"
  | "account.delete.verify"
  | "auth.sso.discover.post"
  | "organization-settings.ai-clients.members.put"
  | "organization-settings.ai-clients.policy.put"
  | "organization-settings.sso.domains.delete"
  | "organization-settings.sso.domains.post"
  | "organization-settings.sso.domains.verify.post"
  | "organization-settings.sso.pending-members.approve.post"
  | "organization-settings.sso.pending-members.reject.post"
  | "organization-settings.sso.policy.put"
  | "organization-settings.sso.providers.delete"
  | "organization-settings.sso.providers.post"
  | "organization-settings.sso.providers.saml.post"
  | "organization-settings.sso.providers.test.post"
  | "organization-settings.sso.saml.parse-metadata.post"
  | "organization-settings.sso.scim-tokens.post"
  | "organization-settings.sso.scim-tokens.delete"
  | "organization-settings.two-factor.members.reset.post"
  | "organization-settings.two-factor.policy.put"
  | "case-law.anchor-redirects.read"
  | "case-law.citations.check"
  | "case-law.citing-decisions.read"
  | "case-law.search.facets.read"
  | "chat.agent-permissions.create"
  | "chat.agent-permissions.delete"
  | "chat.background-tasks.stop"
  | "chat.browser-site-grants.create"
  | "chat.browser-site-grants.delete"
  | "chat.browser-site-notes.delete"
  | "chat.browser-site-notes.sites.delete"
  | "chat.document-calls.answer"
  | "chat.document-calls.claim"
  | "chat.link-icons.exact.read"
  | "chat.local-runners.folder-approval.update"
  | "chat.mcp-apps.call"
  | "chat.queue.create"
  | "chat.queue.delete"
  | "chat.queue.hold.delete"
  | "chat.queue.hold.set"
  | "chat.queue.move"
  | "chat.queue.send-now"
  | "chat.skill-availability.read"
  | "chat.threads.browser-downloads.create"
  | "chat.threads.comments.create"
  | "chat.threads.comments.delete"
  | "chat.threads.comments.update"
  | "chat.threads.files.document.create"
  | "chat.threads.limit-reminder.cancel"
  | "chat.threads.limit-reminder.set"
  | "chat.threads.model.update"
  | "chat.threads.shares.create"
  | "chat.threads.shares.leave"
  | "chat.threads.shares.matter.delete"
  | "chat.threads.shares.matter.set"
  | "chat.threads.shares.members.delete"
  | "chat.threads.shares.members.update"
  | "chat.tool-grants.delete"
  | "chat.turns.request.answer"
  | "chat.turns.steer"
  | "clauses.export.read"
  | "contacts.import.inspect"
  | "contacts.import.preview"
  | "external-preview.read"
  | "files.document-properties.update"
  | "files.part.save"
  | "folio-collaboration.join"
  | "folio-collaboration.refresh-token"
  | "folio-collaboration.seed.acknowledge"
  | "invoices.ai-activity.read"
  | "law.statutes.search.read"
  | "library.title-pages.extract"
  | "mcp.connections.write-policy.update"
  | "me.notification-preferences.update"
  | "organization-settings.auto-connect.issuers.delete"
  | "organization-settings.auto-connect.issuers.post"
  | "organization-settings.desktop-ai-actions.update"
  | "organization-settings.document-designs.save"
  | "organization-settings.document-designs.remove"
  | "organization-settings.document-designs.upload"
  | "style-sets.preview-design"
  | "organization-settings.law-suggestions.update"
  | "organization-settings.local-runs.update"
  | "organization-settings.my-chat-run-on.update"
  | "organization-settings.my-citation-style.update"
  | "organization-settings.my-law-suggestions.stop.create"
  | "organization-settings.my-law-suggestions.update"
  | "organization-settings.verification-decision-model.update"
  | "organizations.audit-export.create"
  | "organizations.leave"
  | "search.aggregations.list"
  | "search.case-law-section.list"
  | "search.hits.list"
  | "sharepoint.access-policy.update"
  | "sharepoint.capabilities.update"
  | "entities.comment-mentions.create"
  | "entities.ending-text.read"
  | "sharepoint.connect"
  | "sharepoint.connection.delete"
  | "sharepoint.enablement.update"
  | "sharepoint.imports.create"
  | "skill-blind-tests.create"
  | "skill-blind-tests.confirm-points"
  | "skill-blind-tests.decide"
  | "skill-blind-tests.delete"
  | "skill-blind-tests.run-again"
  | "skill-blind-tests.stop"
  | "skill-builds.create"
  | "skill-builds.skills.citation-review.create"
  | "skill-builds.update"
  | "skills.from-chat.read"
  | "skills.save-draft.create"
  | "skills.share.create"
  | "uploads.entity-create.preflight"
  | "usage.hosted.management.create"
  | "workspaces.bounding-boxes.create"
  | "workspaces.infosoud.agenda.import"
  | "documents.edit-session.open"
  | "documents.edit-session.checkpoint"
  | "documents.edit-session.finalize"
  | "documents.unsaved-copies.keep"
  | "documents.unsaved-copies.delete"
  | "memories.bulk"
  | "memories.use-everywhere"
  | "workspaces.infosoud.lookup";

/** Declares an app-only write that deliberately has no automation capability. */
export const invokeAppOnlyWrite = async <TResult>(
  _id: AppOnlyWriteId,
  call: () => Promise<TResult>,
): Promise<TResult> => await call();
