import { and, eq, inArray } from "drizzle-orm";

import type { GrantableBuiltInChatToolName } from "@stll/api-contract/chat-tool-grants";
import { isOwnKey } from "@stll/api-contract/own-key";
import type { ToggleableNativeToolBackendSlug } from "@stll/catalogue";

import type { Transaction } from "@/api/db/root";
import { mcpConnectorAuthorizationReviews } from "@/api/db/schema";
import type { StoredChatToolGrant } from "@/api/handlers/chat/tools/chat-tool-grants";
import {
  capabilityEnabled,
  SHAREPOINT_POLICY_COLUMNS,
} from "@/api/lib/auth/microsoft365/capabilities";
import type { SafeId } from "@/api/lib/branded-types";
import { getDisabledNativeToolSlugsFromSettingsRow } from "@/api/lib/mcp-connectors/catalog-metadata";

/** The organization setting that decides whether AI has a step at all. */
type OrganizationSwitch =
  | { type: "native-tool"; slug: ToggleableNativeToolBackendSlug }
  | { type: "calendar" };

const BOE = { type: "native-tool", slug: "boe" } as const;
const CALENDAR = { type: "calendar" } as const;
const CZECH_REGISTER = { type: "native-tool", slug: "ares" } as const;
const NORMATTIVA = { type: "native-tool", slug: "normattiva" } as const;
const WEB_SEARCH = { type: "native-tool", slug: "web-search" } as const;

/** `null` where no single setting takes the step away: the register search
 *  goes on with the registers that are left. */
export const STEP_ORGANIZATION_SWITCH = {
  add_comment: null,
  add_matter_member: null,
  boe_find_related_laws: BOE,
  boe_get_law: BOE,
  boe_get_law_block: BOE,
  boe_get_law_structure: BOE,
  boe_search_legislation: BOE,
  borme_get_summary: BOE,
  business_registry_lookup: null,
  calendar_free_busy: CALENDAR,
  calendar_list_events: CALENDAR,
  counterparty_check: null,
  "create-current-skill-resource": null,
  create_matter_document: null,
  create_reader_annotation: null,
  fetch_url: WEB_SEARCH,
  fill_template: null,
  list_business_registry_filings: CZECH_REGISTER,
  lookup_court_proceeding: { type: "native-tool", slug: "infosoud" },
  normattiva_get_act: NORMATTIVA,
  normattiva_list_act_types: NORMATTIVA,
  normattiva_search_legislation: NORMATTIVA,
  read_business_registry_filing: CZECH_REGISTER,
  reformat_into_template: null,
  reply_comment: null,
  resolve_comment: null,
  run_document_review: null,
  save_skill_package: null,
  "search-all-past-chats": null,
  "update-current-skill-body": null,
  "update-current-skill-resource": null,
  "update-entity-fields": null,
  web_search: WEB_SEARCH,
} as const satisfies Record<
  GrantableBuiltInChatToolName,
  OrganizationSwitch | null
>;

/**
 * Says of each grant whether the organization keeps it from having any effect
 * now: it turned the step off, or holds the service until an administrator
 * approves it. The grant stays stored and applies again afterwards.
 */
export const withOrganizationSwitches = async ({
  grants,
  organizationId,
  tx,
}: {
  grants: readonly StoredChatToolGrant[];
  organizationId: SafeId<"organization">;
  tx: Transaction;
}) => {
  if (grants.length === 0) {
    return [];
  }
  const settings = await tx.query.organizationSettings.findFirst({
    where: { organizationId: { eq: organizationId } },
    columns: {
      ...SHAREPOINT_POLICY_COLUMNS,
      nativeToolOverrides: true,
      practiceJurisdictions: true,
    },
  });
  const disabledSlugs = getDisabledNativeToolSlugsFromSettingsRow(settings);
  const connectorIds = grants.flatMap(({ mcpConnectorId }) =>
    mcpConnectorId === null ? [] : [mcpConnectorId],
  );
  const heldConnectors =
    connectorIds.length === 0
      ? []
      : await tx
          .select({ id: mcpConnectorAuthorizationReviews.connectorId })
          .from(mcpConnectorAuthorizationReviews)
          .where(
            and(
              eq(
                mcpConnectorAuthorizationReviews.organizationId,
                organizationId,
              ),
              eq(mcpConnectorAuthorizationReviews.status, "needs_reapproval"),
              inArray(
                mcpConnectorAuthorizationReviews.connectorId,
                connectorIds,
              ),
            ),
          )
          .limit(connectorIds.length);
  const heldConnectorIds = new Set(heldConnectors.map(({ id }) => id));

  const isOff = (grant: StoredChatToolGrant): boolean => {
    if (grant.mcpConnectorId !== null) {
      return heldConnectorIds.has(grant.mcpConnectorId);
    }
    const decides: OrganizationSwitch | null = isOwnKey(
      STEP_ORGANIZATION_SWITCH,
      grant.toolName,
    )
      ? STEP_ORGANIZATION_SWITCH[grant.toolName]
      : null;
    if (decides === null) {
      return false;
    }
    return decides.type === "calendar"
      ? !capabilityEnabled(settings, "calendar.read")
      : disabledSlugs.includes(decides.slug);
  };
  return grants.map((grant) => ({
    ...grant,
    offByOrganization: isOff(grant),
  }));
};
