import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { statements } from "@stll/permissions";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import type { AccountAccess } from "@/api/lib/api-handlers";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

import { discoverSafeHandlers } from "../../../scripts/lib/enumerate-safe-handlers";

const testState = createTestState({ file: import.meta.path, config: env });

const configSchema = v.object({
  permissions: v.optional(v.record(v.string(), v.array(v.string()))),
  accountAccess: v.picklist(Object.values(ACCOUNT_ACCESS)),
});

// The least access a handler may declare when it grants a non-read action on
// the resource: organization administration stays with standard accounts.
const RESOURCE_WRITE_ACCOUNT_ACCESS = {
  organization: ACCOUNT_ACCESS.standard,
  member: ACCOUNT_ACCESS.standard,
  invitation: ACCOUNT_ACCESS.standard,
  team: ACCOUNT_ACCESS.standard,
  ac: ACCOUNT_ACCESS.standard,
  workspace: ACCOUNT_ACCESS.sandbox,
  organizationSettings: ACCOUNT_ACCESS.standard,
  organizationGroup: ACCOUNT_ACCESS.standard,
  integration: ACCOUNT_ACCESS.standard,
  contact: ACCOUNT_ACCESS.sandbox,
  billing: ACCOUNT_ACCESS.sandbox,
  invoice: ACCOUNT_ACCESS.sandbox,
  template: ACCOUNT_ACCESS.sandbox,
  styleSet: ACCOUNT_ACCESS.sandbox,
  clause: ACCOUNT_ACCESS.sandbox,
  comment: ACCOUNT_ACCESS.sandbox,
  entity: ACCOUNT_ACCESS.sandbox,
  timeEntry: ACCOUNT_ACCESS.sandbox,
  expense: ACCOUNT_ACCESS.sandbox,
  view: ACCOUNT_ACCESS.sandbox,
  property: ACCOUNT_ACCESS.sandbox,
  playbook: ACCOUNT_ACCESS.sandbox,
  signal: ACCOUNT_ACCESS.sandbox,
  billingCode: ACCOUNT_ACCESS.sandbox,
  rate: ACCOUNT_ACCESS.sandbox,
  chat: ACCOUNT_ACCESS.sandbox,
  auditLog: ACCOUNT_ACCESS.sandbox,
  dataExport: ACCOUNT_ACCESS.standard,
  agentSkill: ACCOUNT_ACCESS.sandbox,
  firmMemory: ACCOUNT_ACCESS.sandbox,
  caseLawResearch: ACCOUNT_ACCESS.sandbox,
  legalHold: ACCOUNT_ACCESS.standard,
  legalReaderAnnotation: ACCOUNT_ACCESS.sandbox,
  savedSearch: ACCOUNT_ACCESS.sandbox,
  searchHistory: ACCOUNT_ACCESS.sandbox,
  dictationLearnedFix: ACCOUNT_ACCESS.sandbox,
  conflictCheck: ACCOUNT_ACCESS.sandbox,
  libraryWork: ACCOUNT_ACCESS.sandbox,
} as const satisfies Record<keyof typeof statements, AccountAccess>;

const requiresStandardResourceWrite = (permissions: Record<string, string[]>) =>
  Object.entries(RESOURCE_WRITE_ACCOUNT_ACCESS).some(
    ([resource, access]) =>
      access === ACCOUNT_ACCESS.standard &&
      (permissions[resource] ?? []).some((action) => action !== "read"),
  );

// Every endpoint refused to the demo account; a change here is a policy change.
const REVIEWED_STANDARD_OPERATIONS = [
  "apps/api/src/handlers/account-exports/create.ts",
  "apps/api/src/handlers/account-exports/download.ts",
  "apps/api/src/handlers/account-exports/download/get.ts",
  "apps/api/src/handlers/account-exports/get.ts",
  "apps/api/src/handlers/account-exports/status/get.ts",
  "apps/api/src/handlers/agent-auth/confirm.ts",
  "apps/api/src/handlers/ai-config/validate-provider.ts",
  "apps/api/src/handlers/api-keys/create.ts",
  "apps/api/src/handlers/api-keys/list.ts",
  "apps/api/src/handlers/api-keys/personal/create.ts",
  "apps/api/src/handlers/api-keys/personal/list.ts",
  "apps/api/src/handlers/api-keys/personal/policy.ts",
  "apps/api/src/handlers/api-keys/personal/revoke-organization.ts",
  "apps/api/src/handlers/api-keys/personal/revoke.ts",
  "apps/api/src/handlers/api-keys/personal/rotate.ts",
  "apps/api/src/handlers/api-keys/revoke.ts",
  "apps/api/src/handlers/api-keys/rotate.ts",
  "apps/api/src/handlers/audit-logs/export.ts",
  "apps/api/src/handlers/billing-codes/firm/create.ts",
  "apps/api/src/handlers/billing-codes/firm/delete.ts",
  "apps/api/src/handlers/billing-codes/firm/update.ts",
  "apps/api/src/handlers/chat/export/create.ts",
  "apps/api/src/handlers/clauses/export.ts",
  "apps/api/src/handlers/contacts/export.ts",
  "apps/api/src/handlers/contacts/selection/export.ts",
  "apps/api/src/handlers/data-exports/create.ts",
  "apps/api/src/handlers/data-exports/download.ts",
  "apps/api/src/handlers/dictation/transcribe.ts",
  "apps/api/src/handlers/document-reviews/export-run.ts",
  "apps/api/src/handlers/document-types/create.ts",
  "apps/api/src/handlers/document-types/delete.ts",
  "apps/api/src/handlers/document-types/reorder.ts",
  "apps/api/src/handlers/document-types/update.ts",
  "apps/api/src/handlers/entities/legal-holds/place.ts",
  "apps/api/src/handlers/entities/legal-holds/release.ts",
  "apps/api/src/handlers/entities/recovery-drafts/download.ts",
  "apps/api/src/handlers/entities/recovery-drafts/list.ts",
  "apps/api/src/handlers/entities/recovery-drafts/matter/download.ts",
  "apps/api/src/handlers/entities/recovery-drafts/matter/list.ts",
  "apps/api/src/handlers/entities/zip/download.ts",
  "apps/api/src/handlers/feedback/create.ts",
  "apps/api/src/handlers/files/document-mask.ts#documentMaskEndpoint",
  "apps/api/src/handlers/files/routes.ts#ocrExportEndpoint",
  "apps/api/src/handlers/files/routes.ts#printPdfEndpoint",
  "apps/api/src/handlers/files/routes.ts#scrubbedDownloadEndpoint",
  "apps/api/src/handlers/files/routes.ts#stampedDownloadEndpoint",
  "apps/api/src/handlers/invoices/sends/create.ts",
  "apps/api/src/handlers/mcp-connectors/approve-authorization.ts",
  "apps/api/src/handlers/mcp-connectors/connect.ts",
  "apps/api/src/handlers/mcp-connectors/create-connection.ts",
  "apps/api/src/handlers/mcp-connectors/create-connector.ts",
  "apps/api/src/handlers/mcp-connectors/delete-connection.ts",
  "apps/api/src/handlers/mcp-connectors/delete-connector.ts",
  "apps/api/src/handlers/mcp-connectors/oauth-callback.ts",
  "apps/api/src/handlers/mcp-connectors/probe-connector.ts",
  "apps/api/src/handlers/mcp-connectors/update-connection.ts",
  "apps/api/src/handlers/mcp-connectors/update-native-tool.ts",
  "apps/api/src/handlers/me/disconnect-oauth-connection.ts",
  "apps/api/src/handlers/me/verify-delete.ts",
  "apps/api/src/handlers/number-series/archive.ts",
  "apps/api/src/handlers/number-series/create.ts",
  "apps/api/src/handlers/number-series/default/update.ts",
  "apps/api/src/handlers/number-series/draft/preview.ts",
  "apps/api/src/handlers/number-series/get.ts",
  "apps/api/src/handlers/number-series/list.ts",
  "apps/api/src/handlers/number-series/preview.ts",
  "apps/api/src/handlers/number-series/update.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/get.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/members/update.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/update-policy.ts",
  "apps/api/src/handlers/organization-settings/ai-config/defaults/preview.ts",
  "apps/api/src/handlers/organization-settings/anonymization-blacklist/get.ts",
  "apps/api/src/handlers/organization-settings/anonymization-blacklist/update.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/get.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/issuers/create.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/issuers/delete.ts",
  "apps/api/src/handlers/organization-settings/billing-drafts.ts#listBillingKnowledgeFiles",
  "apps/api/src/handlers/organization-settings/billing-drafts.ts#readBillingKnowledgeFile",
  "apps/api/src/handlers/organization-settings/billing-drafts/get.ts",
  "apps/api/src/handlers/organization-settings/billing-drafts/update.ts",
  "apps/api/src/handlers/organization-settings/business-registry-credentials.ts#deleteBusinessRegistryCredential",
  "apps/api/src/handlers/organization-settings/business-registry-credentials.ts#saveBusinessRegistryCredential",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/create.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/delete.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/list.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/scope/add.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/scope/remove.ts",
  "apps/api/src/handlers/organization-settings/correspondence/data-boxes/create.ts",
  "apps/api/src/handlers/organization-settings/correspondence/data-boxes/delete.ts",
  "apps/api/src/handlers/organization-settings/delete-ai-config.ts",
  "apps/api/src/handlers/organization-settings/delete-deepl-key.ts",
  "apps/api/src/handlers/organization-settings/delete-web-search-key.ts",
  "apps/api/src/handlers/organization-settings/desktop-ai-actions/update.ts",
  "apps/api/src/handlers/organization-settings/dictation-vocabulary/add.ts",
  "apps/api/src/handlers/organization-settings/dictation-vocabulary/check.ts",
  "apps/api/src/handlers/organization-settings/dictation-vocabulary/delete.ts",
  "apps/api/src/handlers/organization-settings/dictation-vocabulary/export.ts",
  "apps/api/src/handlers/organization-settings/dictation-vocabulary/list.ts",
  "apps/api/src/handlers/organization-settings/document-designs/get.ts",
  "apps/api/src/handlers/organization-settings/document-designs/remove.ts",
  "apps/api/src/handlers/organization-settings/document-designs/save.ts",
  "apps/api/src/handlers/organization-settings/document-designs/upload.ts",
  "apps/api/src/handlers/organization-settings/groups/create.ts",
  "apps/api/src/handlers/organization-settings/groups/delete.ts",
  "apps/api/src/handlers/organization-settings/groups/list.ts",
  "apps/api/src/handlers/organization-settings/groups/members/add.ts",
  "apps/api/src/handlers/organization-settings/groups/members/remove.ts",
  "apps/api/src/handlers/organization-settings/groups/update.ts",
  "apps/api/src/handlers/organization-settings/law-suggestions/update.ts",
  "apps/api/src/handlers/organization-settings/letterhead/content/get.ts",
  "apps/api/src/handlers/organization-settings/letterhead/delete.ts",
  "apps/api/src/handlers/organization-settings/letterhead/get.ts",
  "apps/api/src/handlers/organization-settings/letterhead/update.ts",
  "apps/api/src/handlers/organization-settings/local-runs/network/update.ts",
  "apps/api/src/handlers/organization-settings/local-runs/update.ts",
  "apps/api/src/handlers/organization-settings/members/billing-access/update.ts",
  "apps/api/src/handlers/organization-settings/my-law-suggestions/get.ts",
  "apps/api/src/handlers/organization-settings/my-law-suggestions/stop/create.ts",
  "apps/api/src/handlers/organization-settings/my-law-suggestions/update.ts",
  "apps/api/src/handlers/organization-settings/practice-jurisdictions/update.ts",
  "apps/api/src/handlers/organization-settings/preview.ts",
  "apps/api/src/handlers/organization-settings/read-ai-config.ts",
  "apps/api/src/handlers/organization-settings/read-deepl-config.ts",
  "apps/api/src/handlers/organization-settings/read-tool-services.ts",
  "apps/api/src/handlers/organization-settings/read-web-search-config.ts",
  "apps/api/src/handlers/organization-settings/sanctions-monitoring/update.ts",
  "apps/api/src/handlers/organization-settings/sso/approve-pending-member.ts",
  "apps/api/src/handlers/organization-settings/sso/create-domain.ts",
  "apps/api/src/handlers/organization-settings/sso/create-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/create-saml-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/create-scim-token.ts",
  "apps/api/src/handlers/organization-settings/sso/delete-domain.ts",
  "apps/api/src/handlers/organization-settings/sso/delete-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/get.ts",
  "apps/api/src/handlers/organization-settings/sso/parse-saml-metadata.ts",
  "apps/api/src/handlers/organization-settings/sso/reject-pending-member.ts",
  "apps/api/src/handlers/organization-settings/sso/revoke-scim-token.ts",
  "apps/api/src/handlers/organization-settings/sso/test-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/update-policy.ts",
  "apps/api/src/handlers/organization-settings/sso/verify-domain.ts",
  "apps/api/src/handlers/organization-settings/two-factor/get.ts",
  "apps/api/src/handlers/organization-settings/two-factor/reset-member.ts",
  "apps/api/src/handlers/organization-settings/two-factor/update-policy.ts",
  "apps/api/src/handlers/organization-settings/update-ai-config.ts",
  "apps/api/src/handlers/organization-settings/update-deepl-key.ts",
  "apps/api/src/handlers/organization-settings/update-web-search-key.ts",
  "apps/api/src/handlers/organization-settings/update.ts",
  "apps/api/src/handlers/organization-settings/verification-decision-model/update.ts",
  "apps/api/src/handlers/organizations/audit-export/create.ts",
  "apps/api/src/handlers/organizations/audit-export/get.ts",
  "apps/api/src/handlers/organizations/create.ts",
  "apps/api/src/handlers/organizations/leave.ts",
  "apps/api/src/handlers/organizations/slug/update.ts",
  "apps/api/src/handlers/outbound-actions/confirm.ts",
  "apps/api/src/handlers/outbound-actions/discard.ts",
  "apps/api/src/handlers/outbound-actions/read.ts",
  "apps/api/src/handlers/recording-transcriptions/runs/create.ts",
  "apps/api/src/handlers/reports/exports/get.ts",
  "apps/api/src/handlers/reports/views/export.ts",
  "apps/api/src/handlers/seller-profiles/accounts/archive.ts",
  "apps/api/src/handlers/seller-profiles/accounts/create.ts",
  "apps/api/src/handlers/seller-profiles/accounts/default/update.ts",
  "apps/api/src/handlers/seller-profiles/accounts/list.ts",
  "apps/api/src/handlers/seller-profiles/accounts/update.ts",
  "apps/api/src/handlers/seller-profiles/archive.ts",
  "apps/api/src/handlers/seller-profiles/create.ts",
  "apps/api/src/handlers/seller-profiles/default/update.ts",
  "apps/api/src/handlers/seller-profiles/get.ts",
  "apps/api/src/handlers/seller-profiles/list.ts",
  "apps/api/src/handlers/seller-profiles/logo/delete.ts",
  "apps/api/src/handlers/seller-profiles/logo/update.ts",
  "apps/api/src/handlers/seller-profiles/logo/uploads/create.ts",
  "apps/api/src/handlers/seller-profiles/update.ts",
  "apps/api/src/handlers/sharepoint/connect.ts",
  "apps/api/src/handlers/sharepoint/disconnect.ts",
  "apps/api/src/handlers/sharepoint/oauth-callback.ts",
  "apps/api/src/handlers/sharepoint/set-access-policy.ts",
  "apps/api/src/handlers/sharepoint/set-capabilities.ts",
  "apps/api/src/handlers/sharepoint/set-enablement.ts",
  "apps/api/src/handlers/style-sets/download.ts",
  "apps/api/src/handlers/style-sets/preview-design.ts",
  "apps/api/src/handlers/template-packs/visibility/update.ts",
  "apps/api/src/handlers/templates/fill.ts",
  "apps/api/src/handlers/templates/fills/download.ts",
  "apps/api/src/handlers/time-entries/csv/export.ts",
  "apps/api/src/handlers/time-entries/ledes/export.ts",
  "apps/api/src/handlers/time-entries/members/daily-target/update.ts",
  "apps/api/src/handlers/time-entries/pdf/export.ts",
  "apps/api/src/handlers/usage/assign-seat.ts",
  "apps/api/src/handlers/usage/create-hosted-management.ts",
  "apps/api/src/handlers/usage/create-hosted-setup.ts",
  "apps/api/src/handlers/usage/entitlement/get.ts",
  "apps/api/src/handlers/usage/list-policies.ts",
  "apps/api/src/handlers/usage/list-seat-assignments.ts",
  "apps/api/src/handlers/usage/monthly-activity.ts#getOrganizationActivity",
  "apps/api/src/handlers/usage/monthly-activity.ts#getOwnActivity",
  "apps/api/src/handlers/usage/unassign-seat.ts",
  "apps/api/src/handlers/vat-rates/archive.ts",
  "apps/api/src/handlers/vat-rates/create.ts",
  "apps/api/src/handlers/vat-rates/list.ts",
  "apps/api/src/handlers/vat-rates/presets/create.ts",
  "apps/api/src/handlers/vat-rates/update.ts",
  "apps/api/src/handlers/views/table/export.ts",
  "apps/api/src/handlers/workspaces/correspondence/address/create.ts",
  "apps/api/src/handlers/workspaces/correspondence/address/delete.ts",
  "apps/api/src/handlers/workspaces/duplicate.ts",
  "apps/api/src/handlers/workspaces/export-overview-activity.ts",
  "apps/api/src/handlers/workspaces/legal-holds/place.ts",
  "apps/api/src/handlers/workspaces/legal-holds/release.ts",
  "apps/api/src/handlers/workspaces/members/add.ts",
  "apps/api/src/handlers/workspaces/members/remove.ts",
] as const;

// Endpoints the restricted review account is refused as well (a subset of the
// list above); a change here is a policy change.
const REVIEWED_ACCOUNT_CONTROL_OPERATIONS = [
  "apps/api/src/handlers/account-exports/create.ts",
  "apps/api/src/handlers/account-exports/download.ts",
  "apps/api/src/handlers/account-exports/download/get.ts",
  "apps/api/src/handlers/account-exports/get.ts",
  "apps/api/src/handlers/account-exports/status/get.ts",
  "apps/api/src/handlers/agent-auth/confirm.ts",
  "apps/api/src/handlers/ai-config/validate-provider.ts",
  "apps/api/src/handlers/api-keys/create.ts",
  "apps/api/src/handlers/api-keys/list.ts",
  "apps/api/src/handlers/api-keys/personal/create.ts",
  "apps/api/src/handlers/api-keys/personal/list.ts",
  "apps/api/src/handlers/api-keys/personal/policy.ts",
  "apps/api/src/handlers/api-keys/personal/revoke-organization.ts",
  "apps/api/src/handlers/api-keys/personal/revoke.ts",
  "apps/api/src/handlers/api-keys/personal/rotate.ts",
  "apps/api/src/handlers/api-keys/revoke.ts",
  "apps/api/src/handlers/api-keys/rotate.ts",
  "apps/api/src/handlers/invoices/sends/create.ts",
  "apps/api/src/handlers/mcp-connectors/approve-authorization.ts",
  "apps/api/src/handlers/mcp-connectors/connect.ts",
  "apps/api/src/handlers/mcp-connectors/create-connection.ts",
  "apps/api/src/handlers/mcp-connectors/create-connector.ts",
  "apps/api/src/handlers/mcp-connectors/delete-connection.ts",
  "apps/api/src/handlers/mcp-connectors/delete-connector.ts",
  "apps/api/src/handlers/mcp-connectors/oauth-callback.ts",
  "apps/api/src/handlers/mcp-connectors/probe-connector.ts",
  "apps/api/src/handlers/mcp-connectors/update-connection.ts",
  "apps/api/src/handlers/mcp-connectors/update-native-tool.ts",
  "apps/api/src/handlers/me/disconnect-oauth-connection.ts",
  "apps/api/src/handlers/me/verify-delete.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/get.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/members/update.ts",
  "apps/api/src/handlers/organization-settings/ai-clients/update-policy.ts",
  "apps/api/src/handlers/organization-settings/ai-config/defaults/preview.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/get.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/issuers/create.ts",
  "apps/api/src/handlers/organization-settings/auto-connect/issuers/delete.ts",
  "apps/api/src/handlers/organization-settings/billing-drafts.ts#listBillingKnowledgeFiles",
  "apps/api/src/handlers/organization-settings/billing-drafts.ts#readBillingKnowledgeFile",
  "apps/api/src/handlers/organization-settings/billing-drafts/get.ts",
  "apps/api/src/handlers/organization-settings/billing-drafts/update.ts",
  "apps/api/src/handlers/organization-settings/business-registry-credentials.ts#deleteBusinessRegistryCredential",
  "apps/api/src/handlers/organization-settings/business-registry-credentials.ts#saveBusinessRegistryCredential",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/create.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/delete.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/list.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/scope/add.ts",
  "apps/api/src/handlers/organization-settings/correspondence/allowed-senders/scope/remove.ts",
  "apps/api/src/handlers/organization-settings/delete-ai-config.ts",
  "apps/api/src/handlers/organization-settings/delete-deepl-key.ts",
  "apps/api/src/handlers/organization-settings/delete-web-search-key.ts",
  "apps/api/src/handlers/organization-settings/desktop-ai-actions/update.ts",
  "apps/api/src/handlers/organization-settings/law-suggestions/update.ts",
  "apps/api/src/handlers/organization-settings/local-runs/network/update.ts",
  "apps/api/src/handlers/organization-settings/local-runs/update.ts",
  "apps/api/src/handlers/organization-settings/read-ai-config.ts",
  "apps/api/src/handlers/organization-settings/read-deepl-config.ts",
  "apps/api/src/handlers/organization-settings/read-tool-services.ts",
  "apps/api/src/handlers/organization-settings/read-web-search-config.ts",
  "apps/api/src/handlers/organization-settings/sanctions-monitoring/update.ts",
  "apps/api/src/handlers/organization-settings/sso/approve-pending-member.ts",
  "apps/api/src/handlers/organization-settings/sso/create-domain.ts",
  "apps/api/src/handlers/organization-settings/sso/create-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/create-saml-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/create-scim-token.ts",
  "apps/api/src/handlers/organization-settings/sso/delete-domain.ts",
  "apps/api/src/handlers/organization-settings/sso/delete-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/get.ts",
  "apps/api/src/handlers/organization-settings/sso/parse-saml-metadata.ts",
  "apps/api/src/handlers/organization-settings/sso/reject-pending-member.ts",
  "apps/api/src/handlers/organization-settings/sso/revoke-scim-token.ts",
  "apps/api/src/handlers/organization-settings/sso/test-provider.ts",
  "apps/api/src/handlers/organization-settings/sso/update-policy.ts",
  "apps/api/src/handlers/organization-settings/sso/verify-domain.ts",
  "apps/api/src/handlers/organization-settings/two-factor/get.ts",
  "apps/api/src/handlers/organization-settings/two-factor/reset-member.ts",
  "apps/api/src/handlers/organization-settings/two-factor/update-policy.ts",
  "apps/api/src/handlers/organization-settings/update-ai-config.ts",
  "apps/api/src/handlers/organization-settings/update-deepl-key.ts",
  "apps/api/src/handlers/organization-settings/update-web-search-key.ts",
  "apps/api/src/handlers/organization-settings/update.ts",
  "apps/api/src/handlers/organization-settings/verification-decision-model/update.ts",
  "apps/api/src/handlers/organizations/audit-export/create.ts",
  "apps/api/src/handlers/organizations/audit-export/get.ts",
  "apps/api/src/handlers/organizations/create.ts",
  "apps/api/src/handlers/organizations/leave.ts",
  "apps/api/src/handlers/organizations/slug/update.ts",
  "apps/api/src/handlers/outbound-actions/confirm.ts",
  "apps/api/src/handlers/outbound-actions/discard.ts",
  "apps/api/src/handlers/outbound-actions/read.ts",
  "apps/api/src/handlers/sharepoint/connect.ts",
  "apps/api/src/handlers/sharepoint/disconnect.ts",
  "apps/api/src/handlers/sharepoint/oauth-callback.ts",
  "apps/api/src/handlers/sharepoint/set-access-policy.ts",
  "apps/api/src/handlers/sharepoint/set-capabilities.ts",
  "apps/api/src/handlers/sharepoint/set-enablement.ts",
  "apps/api/src/handlers/usage/assign-seat.ts",
  "apps/api/src/handlers/usage/create-hosted-management.ts",
  "apps/api/src/handlers/usage/create-hosted-setup.ts",
  "apps/api/src/handlers/usage/unassign-seat.ts",
] as const;

describe("handler account policy census", () => {
  test("every endpoint declares its account access", async () => {
    const discovery = await discoverSafeHandlers();
    expect(discovery.importErrors).toEqual([]);
    expect(discovery.endpoints.length).toBeGreaterThan(0);
    const undeclared: string[] = [];
    const sandboxResourceWrites: string[] = [];
    const standardOperations: string[] = [];
    const accountControlOperations: string[] = [];
    for (const endpoint of discovery.endpoints) {
      const parsed = v.safeParse(configSchema, endpoint.config);
      if (!parsed.success) {
        undeclared.push(endpoint.id);
        continue;
      }
      const { accountAccess, permissions = {} } = parsed.output;
      if (accountAccess === ACCOUNT_ACCESS.accountControl) {
        accountControlOperations.push(endpoint.id);
      }
      if (accountAccess !== ACCOUNT_ACCESS.sandbox) {
        standardOperations.push(endpoint.id);
        continue;
      }
      if (requiresStandardResourceWrite(permissions)) {
        sandboxResourceWrites.push(endpoint.id);
      }
    }
    expect(undeclared).toEqual([]);
    expect(sandboxResourceWrites).toEqual([]);
    expect(standardOperations.toSorted()).toEqual([
      ...REVIEWED_STANDARD_OPERATIONS,
    ]);
    expect(accountControlOperations.toSorted()).toEqual(
      [...REVIEWED_ACCOUNT_CONTROL_OPERATIONS].toSorted(),
    );
  });

  test.each([
    {
      account: "demo",
      email: "demo@example.test",
      operations: REVIEWED_STANDARD_OPERATIONS,
    },
    {
      account: "review",
      email: "review@example.test",
      operations: REVIEWED_ACCOUNT_CONTROL_OPERATIONS,
    },
  ])(
    "$account operations apply account access before their implementation",
    async ({ email, operations }) => {
      const context = createTestHandlerContext({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        user: { email },
      });
      testState.patchConfig({
        DEMO_ACCOUNT_EMAIL: "demo@example.test",
        APP_REVIEW_ACCOUNT_EMAIL: "review@example.test",
        APP_REVIEW_ORGANIZATION_ID: context.session.activeOrganizationId,
      });
      const definitionSchema = v.object({ handler: v.function() });
      for (const endpoint of (await discoverSafeHandlers()).endpoints) {
        if (!operations.some((id) => id === endpoint.id)) {
          continue;
        }
        const module = v.parse(
          v.record(v.string(), v.unknown()),
          await import(
            new URL(`../../../../../${endpoint.file}`, import.meta.url).href
          ),
        );
        const { handler } = v.parse(
          definitionSchema,
          module[endpoint.exportName ?? "default"],
        );
        // Feature-gated operations admit the enrolled caller, so the account
        // check is what refuses them.
        const response = await handler({
          ...context,
          featureAccessSnapshot: enrolledTimeBillingSnapshot({
            userId: context.user.id,
            organizationId: context.session.activeOrganizationId,
          }),
        });
        expect(response, endpoint.id).toMatchObject({
          code: 403,
          response: { code: "account_access_unavailable" },
        });
      }
    },
  );
});
