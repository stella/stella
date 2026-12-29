import type { CatalogueCost, CatalogueSetup } from "@stll/catalogue";
import type { SkillIconName } from "@stll/ui/skill-icon";

type CatalogueInstallState = "installed" | "available" | "unavailable";

type CommonFields = {
  slug: string;
  displayName: string;
  description: string;
  author: string;
  authorUrl?: string | undefined;
  // null when unknown — custom MCP connectors expose neither license nor
  // cost (the MCP spec carries no such metadata), so we omit rather than
  // fabricate. Curated entries always provide both.
  license: string | null;
  cost: CatalogueCost | null;
  setup: CatalogueSetup;
  homepage?: string | undefined;
  iconUrl?: string | undefined;
  /** Bundled icon — data URL (PNG/ICO base64) or inline SVG text. */
  icon: string | null;
  tags: string[];
  jurisdictions: string[];
  isRecommendedForOrg: boolean;
  installState: CatalogueInstallState;
  isLocked: boolean;
  /**
   * Per-installation identifiers used by the uninstall path. Populated
   * only when `installState === "installed"` and the kind matches; null
   * otherwise. Native-tools uninstall via `backendSlug` so they don't
   * need a separate handle here.
   */
  installedSkillId: string | null;
  /** Editors can open the skill without permission to uninstall it. */
  editableSkillId: string | null;
  /** Chat availability is independent of permission to edit or uninstall. */
  chatSkillId: string | null;
  installedConnectorSlug: string | null;
  /**
   * Whether the installed entry is currently enabled for use in chat.
   * Meaningful only when `installState === "installed"`. `null` when
   * the concept does not apply at the catalogue layer (today: MCP,
   * whose enabled state lives on the user connection row and is
   * surfaced via the MCP detail flow).
   */
  enabled: boolean | null;
  /**
   * Whether the assistant may pick an installed skill by itself (`auto`) or
   * only when the user invokes it (`manual`). `null` for entries that are not
   * installed skills.
   */
  invocation: "auto" | "manual" | null;
  /**
   * What an installed skill is bound to: one matter, one client, or nothing
   * (`null`, also for entries that are not installed skills). A bound skill is
   * visible and usable only there.
   */
  binding: "matter" | "client" | null;
  /** Set for a skill written or imported here, null for one from stella. */
  ownSkill: { published: boolean } | null;
  /** The icon a skill is shown with; null for any other tool. */
  skillIcon: SkillIconName | null;
};

export type CatalogueSkill = CommonFields & {
  kind: "skill";
};

export type CatalogueMcp = CommonFields & {
  kind: "mcp";
  url: string;
  authType: "none" | "bearer" | "oauth";
  oauthRequestedScopes: string[];
  allowedTools: string[];
  documentationUrl?: string | undefined;
  tokenHelpUrl?: string | undefined;
  /** Version the server reports during `initialize`; null until connected. */
  serverVersion?: string | null | undefined;
};

export type CatalogueNativeTool = CommonFields & {
  kind: "native-tool";
  backendSlug: string;
  pinned: boolean;
  url?: string | undefined;
  documentationUrl?: string | undefined;
};

export type CatalogueDisplayEntry =
  CatalogueSkill | CatalogueMcp | CatalogueNativeTool;

/**
 * Binary "is this tool in use" check.
 *
 * Native tools stay catalogued even when the user removes them — the
 * "remove" path flips `enabled` to false instead of deleting a row.
 * From the user's standpoint they're not installed, so we surface
 * them as such (Přidat button instead of Odstranit).
 *
 * MCP and skill entries fully drop from `installState === "installed"`
 * on remove, so the simple state check is enough.
 */
export const isEffectivelyInstalled = (
  entry: CatalogueDisplayEntry,
): boolean => {
  if (entry.installState !== "installed") {
    return false;
  }
  if (entry.kind === "native-tool" && entry.enabled === false) {
    return false;
  }
  return true;
};

export const getEditableSkillId = (
  entry: CatalogueDisplayEntry,
): string | null =>
  entry.kind === "skill" && isEffectivelyInstalled(entry)
    ? entry.editableSkillId
    : null;
