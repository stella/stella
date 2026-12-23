import { Result } from "better-result";
import { and, eq, inArray, isNull, or } from "drizzle-orm";

import {
  type CatalogueCost,
  type CatalogueSetup,
  filterCatalogueByKind,
  loadCatalogue,
  type LoadedCatalogueEntry,
  recommendedSlugsForJurisdictions,
} from "@stll/catalogue";
import { catalogueSkillIcon } from "@stll/ui/skill-icon";
import type { SkillIconName } from "@stll/ui/skill-icon";

import {
  agentSkills,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import type {
  AgentSkillInvocation,
  McpConnectorAuthType,
} from "@/api/db/schema";
import {
  type CatalogueInstallState,
  computeCatalogueInstallState,
} from "@/api/handlers/catalogue/install-state";
import {
  canOpenPublishedSkillChat,
  canReadActiveSkillBody,
} from "@/api/lib/agent-skills/access";
import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";
import { EDITABLE_AGENT_SKILL_ORIGINS } from "@/api/lib/agent-skills/origin";
import {
  type CallerSkillTier,
  callerSkillTier,
  managesTeamSkills,
  mayWriteSkill,
} from "@/api/lib/agent-skills/skill-tier";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { isBusinessRegistryNativeToolDeployAvailable } from "@/api/lib/business-registries/dispatch";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { LIMITS } from "@/api/lib/limits";
import { NATIVE_TOOL_SLUGS } from "@/api/lib/mcp-connectors/catalog-metadata";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { resolveWebSearchProvidersFromOrgSettingsRow } from "@/api/lib/web-search/load-org-keys";

import { ownSkillOf, resolveCatalogueSkillHandleMaps } from "./skill-handles";

const CUSTOM_SKILL_LIST_LIMIT =
  LIMITS.agentSkillsPerUser + LIMITS.agentSkillsTeamPerOrganization;

const MCP_CONNECTOR_SETUP = {
  bearer: "api-key",
  none: "none",
  oauth2: "account",
} as const satisfies Record<McpConnectorAuthType, CatalogueSetup>;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the tool catalogue for the signed-in user's organization: curated " +
    "skills, MCP connectors, and native tools, plus the organization's own " +
    "custom skills and custom MCP connectors as synthetic entries. Each " +
    "entry reports its install state, whether it is enabled, whether it is " +
    "locked (a baseline capability that cannot be toggled), whether it is " +
    "recommended for the organization's practice jurisdictions, and the " +
    "handles the uninstall paths need. The practice jurisdictions behind " +
    "those recommendations are returned alongside.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  access: "read",
} satisfies HandlerConfig;

/**
 * Distributes over the `LoadedCatalogueEntry` union so the per-member
 * `Omit` keeps each kind's discriminated fields (url/authType, entryPath,
 * backendSlug) intact while widening license/cost to nullable
 * and narrowing the icon to the set a skill can carry.
 */
type CatalogueEntryResponse = LoadedCatalogueEntry extends infer Entry
  ? Entry extends LoadedCatalogueEntry
    ? Omit<Entry, "license" | "cost" | "skillIcon"> & {
        /**
         * License and cost are unknown for user-added custom MCP
         * connectors — the MCP spec exposes neither — so we surface null
         * instead of fabricating a value. Curated entries always set both.
         */
        license: string | null;
        cost: CatalogueCost | null;
        /**
         * Version the server reports during the MCP `initialize`
         * handshake. Only populated for custom MCP entries, once the
         * connector has been connected at least once.
         */
        serverVersion?: string | null;
        isRecommendedForOrg: boolean;
        installState: CatalogueInstallState;
        /**
         * True when the entry is a system capability the user cannot toggle
         * (non-toggleable pinned native-tools). UI hides install/uninstall
         * controls and renders the entry in the "Baseline" section.
         */
        isLocked: boolean;
        /**
         * Per-installation identifiers used by the uninstall path. Set only
         * when the entry is installed; `null` otherwise. Native-tools
         * uninstall via `backendSlug` so they don't need a handle here.
         */
        installedSkillId: string | null;
        /** Skill id for a caller who may change the skill, if not delete it. */
        editableSkillId: string | null;
        /**
         * Skill id that is safe to pass as active chat context, also for a
         * caller who may neither change nor delete the skill.
         */
        chatSkillId: string | null;
        installedConnectorSlug: string | null;
        /**
         * Whether the installed entry is currently enabled (turned on for
         * use in chat). Only meaningful when `installState === "installed"`.
         * For skills this mirrors `agentSkills.enabled`; for native-tools it
         * is always `true` when installed (install-state already encodes the
         * jurisdiction/override decision); for MCP entries this is `null`
         * because the user connection lives on a separate row and is
         * surfaced via the dedicated MCP detail flow.
         */
        enabled: boolean | null;
        /**
         * Whether the assistant may use an installed skill on its own
         * (`auto`) or only when the user invokes it (`manual`); `null` for
         * any entry that is not an installed skill.
         */
        invocation: AgentSkillInvocation | null;
        /**
         * What an installed skill is bound to: one matter, one client, or
         * nothing (`null`, also for entries that are not installed skills).
         */
        binding: CatalogueSkillBinding | null;
        /**
         * Set for a skill the organization or the caller wrote or imported,
         * null for one that comes with stella and for every other tool.
         */
        ownSkill: { published: boolean } | null;
        /** The icon a skill is shown with; null for any other tool. */
        skillIcon: SkillIconName | null;
      }
    : never
  : never;

const listCatalogue = createSafeRootHandler(
  config,
  async function* ({ memberRole, safeDb, session, user }) {
    const entries = loadCatalogue().filter(
      (entry) =>
        isDeploymentFeatureEnabled("FEATURE_PUBLIC_TOOLS") ||
        entry.kind !== "skill" ||
        entry.source !== "github",
    );
    const skillSlugs: string[] = [];
    for (const entry of entries) {
      if (entry.kind === "skill") {
        skillSlugs.push(entry.slug);
      }
    }
    const mcpUrls = filterCatalogueByKind("mcp").map((entry) => entry.url);

    // One shared scoped transaction for the catalogue's read-only sequence:
    // org settings (jurisdictions, tool overrides, and web-search BYOK keys
    // in one widened select), the visible/authored agent-skill rows, the
    // installed curated MCP connectors, and the org's custom MCP
    // connectors. All reads share the same RLS scope (organizationId), so
    // one transaction is semantically identical to the independent
    // transactions this replaced, while paying for a single `set_config`.
    const reads = yield* Result.await(
      safeDb(async (tx) => {
        // Widened to also cover the web-search BYOK key columns, so this
        // one row read serves both the native-tool-override computation
        // below and web-search provider resolution — replacing a second,
        // independent read of the same organizationSettings row.
        const settings = await tx.query.organizationSettings.findFirst({
          where: {
            organizationId: { eq: session.activeOrganizationId },
          },
          columns: {
            practiceJurisdictions: true,
            nativeToolOverrides: true,
            webSearchApiKeyEncrypted: true,
            webSearchApiKeyIv: true,
            urlFetchApiKeyEncrypted: true,
            urlFetchApiKeyIv: true,
          },
        });

        const visibleSkillRows =
          skillSlugs.length === 0
            ? []
            : await tx
                .select({
                  id: agentSkills.id,
                  slug: agentSkills.slug,
                  scope: agentSkills.scope,
                  enabled: agentSkills.enabled,
                  invocation: agentSkills.invocation,
                  origin: agentSkills.origin,
                  publication: agentSkills.publication,
                  icon: agentSkills.icon,
                  userId: agentSkills.userId,
                  boundWorkspaceId: agentSkills.boundWorkspaceId,
                  boundClientId: agentSkills.boundClientId,
                  tier: callerSkillTier,
                })
                .from(agentSkills)
                .where(
                  and(
                    eq(
                      agentSkills.organizationId,
                      session.activeOrganizationId,
                    ),
                    inArray(agentSkills.slug, skillSlugs),
                    or(
                      eq(agentSkills.scope, "team"),
                      eq(agentSkills.userId, user.id),
                    ),
                  ),
                );

        // User-created, uploaded, and URL-imported skills have no curated
        // catalogue entry. Append synthetic entries so the unified Tools
        // page can manage them after creation.
        const customSkillRows = await tx
          .select({
            id: agentSkills.id,
            slug: agentSkills.slug,
            scope: agentSkills.scope,
            enabled: agentSkills.enabled,
            invocation: agentSkills.invocation,
            icon: agentSkills.icon,
            boundWorkspaceId: agentSkills.boundWorkspaceId,
            boundClientId: agentSkills.boundClientId,
            userId: agentSkills.userId,
            origin: agentSkills.origin,
            publication: agentSkills.publication,
            name: agentSkills.name,
            description: agentSkills.description,
            license: agentSkills.license,
            tier: callerSkillTier,
          })
          .from(agentSkills)
          .where(
            and(
              eq(agentSkills.organizationId, session.activeOrganizationId),
              inArray(agentSkills.origin, EDITABLE_AGENT_SKILL_ORIGINS),
              or(
                eq(agentSkills.scope, "team"),
                eq(agentSkills.userId, user.id),
              ),
            ),
          )
          .orderBy(agentSkills.name, agentSkills.id)
          .limit(CUSTOM_SKILL_LIST_LIMIT);

        const installedMcps =
          mcpUrls.length === 0
            ? []
            : await tx
                .select({
                  url: mcpConnectors.url,
                  slug: mcpConnectors.slug,
                  organizationId: mcpConnectors.organizationId,
                })
                .from(mcpConnectors)
                .where(
                  and(
                    or(
                      isNull(mcpConnectors.organizationId),
                      eq(
                        mcpConnectors.organizationId,
                        session.activeOrganizationId,
                      ),
                    ),
                    inArray(mcpConnectors.url, mcpUrls),
                  ),
                );

        // Org-owned MCP connectors that don't match any curated catalogue
        // entry URL. These are "custom" connectors the organization added;
        // they show up in /knowledge/tools so the user can manage them.
        // Capped to match /mcp/connectors so a large org can't turn this
        // endpoint into an unbounded read.
        const orgCustomMcps = await tx
          .select({
            id: mcpConnectors.id,
            slug: mcpConnectors.slug,
            displayName: mcpConnectors.displayName,
            description: mcpConnectors.description,
            url: mcpConnectors.url,
            authType: mcpConnectors.authType,
            isCurated: mcpConnectors.isCurated,
            oauthRequestedScopes: mcpConnectors.oauthRequestedScopes,
            allowedTools: mcpConnectors.allowedTools,
            documentationUrl: mcpConnectors.documentationUrl,
            tokenHelpUrl: mcpConnectors.tokenHelpUrl,
            iconUrl: mcpConnectors.iconUrl,
            oauthIssuer: mcpConnectors.oauthIssuer,
            // Server-reported metadata is per-user; read the caller's own
            // connection so one member's account-specific text never
            // leaks to another.
            instructions: mcpUserConnections.instructions,
            serverVersion: mcpUserConnections.serverVersion,
          })
          .from(mcpConnectors)
          .leftJoin(
            mcpUserConnections,
            and(
              eq(mcpUserConnections.connectorId, mcpConnectors.id),
              eq(mcpUserConnections.userId, user.id),
            ),
          )
          .where(
            and(
              eq(mcpConnectors.organizationId, session.activeOrganizationId),
              eq(mcpConnectors.isCurated, false),
            ),
          )
          .orderBy(mcpConnectors.displayName, mcpConnectors.id)
          .limit(LIMITS.mcpConnectorsPageSizeMax);

        return {
          settings,
          visibleSkillRows,
          customSkillRows,
          installedMcps,
          orgCustomMcps,
        };
      }),
    );
    const {
      settings,
      visibleSkillRows,
      customSkillRows,
      installedMcps,
      orgCustomMcps,
    } = reads;
    const curatedMcpUrlSet = new Set(mcpUrls);

    const practiceJurisdictions = arrayOrEmpty(settings?.practiceJurisdictions);
    const nativeToolOverrides = settings?.nativeToolOverrides ?? {};
    const practiceCountryCodes = new Set(
      practiceJurisdictions.map((jurisdiction) =>
        jurisdiction.countryCode.toUpperCase(),
      ),
    );
    const recommendedSlugs =
      recommendedSlugsForJurisdictions(practiceCountryCodes);
    const installedSkillSlugs = new Set(
      visibleSkillRows.map((row) => row.slug),
    );
    const installedMcpUrls = new Set(installedMcps.map((row) => row.url));

    // Per-installation uninstall handles. We only surface a handle the
    // caller is actually allowed to delete:
    //
    // - Skills: each row spends its canonical delete permission. When both
    //   scopes are visible, managers prefer the team row.
    // - MCP connectors: `DELETE /mcp/connectors/:slug` only deletes
    //   org-owned rows, so globally-curated connectors (organizationId
    //   = null) never produce a usable slug.
    const skillHandles = resolveCatalogueSkillHandleMaps({
      memberRole,
      rows: visibleSkillRows,
      userId: user.id,
    });
    const connectorSlugByUrl = new Map<string, string>();
    for (const row of installedMcps) {
      if (row.organizationId !== session.activeOrganizationId) {
        continue;
      }
      connectorSlugByUrl.set(row.url, row.slug);
    }
    const nativeToolBackendSet = new Set(NATIVE_TOOL_SLUGS);
    // Org-aware: available when the deploy supplies a key or the org
    // has its own BYOK key (org-level enable/disable is applied
    // separately below via nativeToolOverrides).
    const { webSearchProvider } =
      await resolveWebSearchProvidersFromOrgSettingsRow(
        session.activeOrganizationId,
        settings,
      );
    const webSearchDeployAvailable = webSearchProvider !== null;

    const response: CatalogueEntryResponse[] = [];
    for (const entry of entries) {
      // "Locked" means non-toggleable: pinned AND not in the
      // implemented-toggleable slug set. Pinned + toggleable (today:
      // web-search) still respects the org's enable/disable override
      // via computeInstallState below.
      const isLocked =
        entry.kind === "native-tool" &&
        entry.pinned &&
        !nativeToolBackendSet.has(entry.backendSlug);
      const installState = isLocked
        ? ("installed" as const)
        : computeCatalogueInstallState({
            entry,
            installedSkillSlugs,
            installedMcpUrls,
            nativeToolBackendSet,
            nativeToolDeployAvailable:
              isBusinessRegistryNativeToolDeployAvailable,
            nativeToolOverrides,
            practiceJurisdictions,
            webSearchDeployAvailable,
          });
      const installedSkillId =
        entry.kind === "skill" && installState === "installed"
          ? (skillHandles.installedSkillIdBySlug.get(entry.slug) ?? null)
          : null;
      const editableSkillId =
        entry.kind === "skill" && installState === "installed"
          ? (skillHandles.editableSkillIdBySlug.get(entry.slug) ?? null)
          : null;
      const chatSkillId =
        entry.kind === "skill" && installState === "installed"
          ? (skillHandles.chatSkillIdBySlug.get(entry.slug) ?? null)
          : null;
      const installedConnectorSlug =
        entry.kind === "mcp" && installState === "installed"
          ? (connectorSlugByUrl.get(entry.url) ?? null)
          : null;
      let enabled: boolean | null = null;
      let invocation: AgentSkillInvocation | null = null;
      if (installState === "installed") {
        if (entry.kind === "skill") {
          enabled = skillHandles.enabledBySlug.get(entry.slug) ?? null;
          invocation = skillHandles.invocationBySlug.get(entry.slug) ?? null;
        } else if (entry.kind === "native-tool") {
          // Native-tools encode the enabled decision into install-state
          // already (jurisdiction default + overrides). Installed ⇒ on.
          enabled = true;
        }
      }
      response.push({
        ...entry,
        isLocked,
        isRecommendedForOrg:
          installState !== "unavailable" && recommendedSlugs.has(entry.slug),
        installState,
        installedSkillId,
        editableSkillId,
        chatSkillId,
        installedConnectorSlug,
        enabled,
        invocation,
        // Catalogue installs are never bound; only authored skills are.
        binding: null,
        ...(entry.kind === "skill"
          ? (skillHandles.displayBySlug.get(entry.slug) ?? {
              ownSkill: null,
              skillIcon: catalogueSkillIcon(entry),
            })
          : { ownSkill: null, skillIcon: null }),
      });
    }

    // Append synthetic catalogue entries for the org's custom MCP
    // connectors that aren't represented by a curated catalogue entry.
    // The user already installed these directly, so install state is
    // always "installed" and the slug routes to the existing DELETE
    // /mcp/connectors/:slug uninstall handler.
    appendCustomMcpEntries({
      response,
      connectors: orgCustomMcps,
      curatedMcpUrls: curatedMcpUrlSet,
    });

    appendCustomSkillEntries({
      response,
      skills: customSkillRows,
      curatedSlugs: new Set(skillSlugs),
      memberRole,
      organizationId: session.activeOrganizationId,
      userId: user.id,
    });

    return Result.ok({
      entries: response,
      practiceJurisdictions,
    });
  },
);

type OrgCustomMcpRow = {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  url: string;
  authType: "none" | "bearer" | "oauth2";
  oauthRequestedScopes: string[] | null;
  allowedTools: string[] | null;
  documentationUrl: string | null;
  tokenHelpUrl: string | null;
  iconUrl: string | null;
  instructions: string | null;
  serverVersion: string | null;
  oauthIssuer: string | null;
};

type AppendCustomMcpArgs = {
  response: CatalogueEntryResponse[];
  connectors: readonly OrgCustomMcpRow[];
  curatedMcpUrls: ReadonlySet<string>;
};

const appendCustomMcpEntries = ({
  response,
  connectors,
  curatedMcpUrls,
}: AppendCustomMcpArgs): void => {
  for (const connector of connectors) {
    if (curatedMcpUrls.has(connector.url)) {
      continue;
    }
    response.push(buildCustomMcpCatalogueEntry(connector));
  }
};

/**
 * Vendor shown as the "author" of a custom MCP connector: the OAuth
 * issuer host for oauth2 servers, otherwise the server URL host. Both
 * the connector URL (normalized at create) and the issuer (an OAuth
 * metadata URL) are absolute, so parsing fails only for genuinely
 * malformed data, where we fall back to the raw string.
 */
const connectorVendor = (
  connector: OrgCustomMcpRow,
): { label: string; url: string | undefined } => {
  const source = connector.oauthIssuer ?? connector.url;
  const parsed = Result.try(() => new URL(source)).unwrapOr(null);
  if (!parsed) {
    return { label: source, url: undefined };
  }
  return { label: parsed.host, url: parsed.origin };
};

const buildCustomMcpCatalogueEntry = (
  connector: OrgCustomMcpRow,
): CatalogueEntryResponse => {
  // DB stores `oauth2`; the curated catalogue schema uses `oauth`.
  // The auth flow is the same; only the literal differs.
  const catalogueAuthType =
    connector.authType === "oauth2" ? "oauth" : connector.authType;
  const vendor = connectorVendor(connector);
  return {
    kind: "mcp",
    slug: connector.slug,
    displayName: connector.displayName,
    // The user's own description wins; otherwise fall back to the
    // server-reported `instructions` from the initialize handshake.
    description: connector.description || connector.instructions || "",
    author: vendor.label,
    ...(vendor.url !== undefined ? { authorUrl: vendor.url } : {}),
    // License and cost are not part of the MCP spec; leave them unknown
    // for custom connectors rather than asserting a value we don't have.
    license: null,
    cost: null,
    serverVersion: connector.serverVersion,
    setup: MCP_CONNECTOR_SETUP[connector.authType],
    tags: [],
    jurisdictions: [],
    url: connector.url,
    authType: catalogueAuthType,
    oauthRequestedScopes: arrayOrEmpty(connector.oauthRequestedScopes),
    allowedTools: arrayOrEmpty(connector.allowedTools),
    ...(connector.documentationUrl !== null
      ? { documentationUrl: connector.documentationUrl }
      : {}),
    ...(connector.tokenHelpUrl !== null
      ? { tokenHelpUrl: connector.tokenHelpUrl }
      : {}),
    ...(connector.iconUrl !== null ? { iconUrl: connector.iconUrl } : {}),
    icon: null,
    isLocked: false,
    isRecommendedForOrg: false,
    installState: "installed",
    installedSkillId: null,
    editableSkillId: null,
    chatSkillId: null,
    installedConnectorSlug: connector.slug,
    enabled: null,
    invocation: null,
    binding: null,
    ownSkill: null,
    skillIcon: null,
  };
};

type CustomSkillRow = Pick<
  typeof agentSkills.$inferSelect,
  | "id"
  | "slug"
  | "scope"
  | "enabled"
  | "invocation"
  | "icon"
  | "boundWorkspaceId"
  | "boundClientId"
  | "userId"
  | "origin"
  | "publication"
  | "name"
  | "description"
  | "license"
> & { tier: CallerSkillTier };

type CatalogueSkillBinding = "matter" | "client";

const catalogueSkillBinding = ({
  boundClientId,
  boundWorkspaceId,
}: Pick<
  CustomSkillRow,
  "boundClientId" | "boundWorkspaceId"
>): CatalogueSkillBinding | null => {
  if (boundWorkspaceId !== null) {
    return "matter";
  }
  return boundClientId === null ? null : "client";
};

type AppendCustomSkillsArgs = {
  response: CatalogueEntryResponse[];
  skills: readonly CustomSkillRow[];
  curatedSlugs: ReadonlySet<string>;
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

export const appendCustomSkillEntries = ({
  response,
  skills,
  curatedSlugs,
  memberRole,
  organizationId,
  userId,
}: AppendCustomSkillsArgs): void => {
  // De-dupe by slug. A team-scope row and a private-scope row can
  // coexist (different uniqueness gates), but the catalogue surface
  // is keyed by slug. Management role ranks visible team rows first;
  // row permissions independently decide visibility and handles.
  const preferTeam = managesTeamSkills(memberRole, "delete");
  const bySlug = new Map<string, CustomSkillRow>();
  for (const row of skills) {
    if (
      curatedSlugs.has(row.slug) ||
      (!canReadActiveSkillBody({ memberRole, skill: row, userId }) &&
        !mayWriteSkill({ memberRole, skill: row, write: "delete" }))
    ) {
      continue;
    }
    const existing = bySlug.get(row.slug);
    if (
      !existing ||
      (existing.scope !== row.scope &&
        (preferTeam ? row.scope === "team" : row.scope === "private"))
    ) {
      bySlug.set(row.slug, row);
    }
  }
  for (const row of bySlug.values()) {
    response.push(
      buildCustomSkillCatalogueEntry({
        memberRole,
        organizationId,
        skill: row,
        userId,
      }),
    );
  }
};

const buildCustomSkillCatalogueEntry = ({
  memberRole,
  organizationId,
  skill,
  userId,
}: {
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  skill: CustomSkillRow;
  userId: SafeId<"user">;
}): CatalogueEntryResponse => ({
  kind: "skill",
  source: "in-tree",
  slug: skill.slug,
  displayName: skill.name,
  description: skill.description,
  author: organizationId,
  license: skill.license,
  cost: "free",
  setup: "none",
  tags: [],
  jurisdictions: [],
  entryPath: "",
  resources: [],
  icon: null,
  isLocked: false,
  isRecommendedForOrg: false,
  installState: "installed",
  installedSkillId: mayWriteSkill({ memberRole, skill, write: "delete" })
    ? skill.id
    : null,
  editableSkillId: mayWriteSkill({ memberRole, skill, write: "edit" })
    ? skill.id
    : null,
  chatSkillId: canOpenPublishedSkillChat({ memberRole, skill, userId })
    ? skill.id
    : null,
  installedConnectorSlug: null,
  enabled: skill.enabled,
  invocation: skill.invocation,
  binding: catalogueSkillBinding(skill),
  // The starter skills stella adds to an organization can be edited there too.
  ownSkill: ownSkillOf(skill),
  skillIcon: skillIconOf(skill),
});

export default listCatalogue;
